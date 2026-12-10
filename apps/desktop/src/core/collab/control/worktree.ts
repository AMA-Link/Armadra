import { existsSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";

import { WORKTREE_FRAME_SIZE } from "@armadra/shared";

import type { BoardDocument, CanvasNode } from "../../canvas/document-types";
import { invalidate } from "../../git/discovery";
import { gitService } from "../../git/index";
import { startOperation } from "../../git/repository/queue";
import { RepositoryService } from "../../git/repository/service";
import { type BaselineOutcome } from "../../git/repository/baseline";
import { isTerminal } from "../../git/repository/types";
import { worktreeRecords } from "../../git/repository/worktrees";
import { canonicalize, contains } from "../../workspaces/roots";
import { getWorkspace } from "../../workspaces/table";
import { type Caller, launchOf } from "../nodes";
import { Refusal } from "../refusals";
import type { CollabContext } from "../service";
import { newNode, placement } from "./board";

/**
 * `team --member "…|worktree=<名字或路径>"` 与 `open-agent --worktree`：让一个
 * 成员在自己的 worktree 里干活（G03 的 Frame 绑定，Git 工具窗口设计 §5）。
 *
 * 与页面上「新建 worktree 并建 Frame」是同一个结果：检出不存在就建（同一条
 * Git 写队列），画布上没有绑着它的 Frame 就建一个，成员放进 Frame 里，终端的
 * `cwd` 是 worktree 的绝对路径——与 `addNode` 在已绑定的 Frame 里建终端时
 * 继承的那一份相同。已经有 Frame 绑着这条检出就放进那一个，不建第二个：两个
 * Frame 绑同一个目录，「终端开在哪」就没有答案了。
 *
 * 写法：
 *   * 名字（不含 `/`）：先找分支名或目录名是它的现有 worktree；没有就在
 *     `.worktrees/<名字>` 新建，分支也叫这个名字，从当前 HEAD 起。
 *   * 路径（工作区内的相对路径，或落在工作区里的绝对路径）：那里已是一条
 *     worktree 就用它；没有就在那里新建，分支名取目录名。
 */

/** 新建检出时名字对应的目录。 */
export const WORKTREE_DIR = ".worktrees";

/** Frame 里第一个成员的落点（相对 Frame 左上角，让开徽章）。 */
const INSIDE = { x: 24, y: 72 };
const STEP = 36;

const WAIT_MS = 60_000;

/** 解析好的一条 worktree：画布上要的全部。 */
export interface WorktreeTarget {
  /** 工作区相对路径——`FrameBinding.worktreePath` 记的就是这一份。 */
  readonly relative: string;
  /** 终端的 `cwd`。 */
  readonly absolute: string;
  readonly branch: string;
  /** 这一次才建出来的检出。 */
  readonly created: boolean;
  /** 检出的起点提交（新建的是快照或 HEAD，已有的是它此刻的 HEAD）。 */
  readonly baseOid: string | null;
  /** 派发者未提交的改动是不是带进来了。 */
  readonly carried: boolean;
  /** 没带上的原因（`carried` 为假且是这次新建时）。 */
  readonly carryReason?: string;
}

/** 派发者检出的快照（设计稿 §3.3）；拍不成时 `oid` 退回 HEAD。 */
export interface BaselineSnapshot {
  readonly oid: string | null;
  readonly head: string | null;
  readonly carried: boolean;
  readonly reason?: string;
}

export interface WorktreeOptions {
  /** 新建检出时的起点：拍一次、多处共用；没给就从 HEAD 起，不带改动。 */
  readonly base?: () => Promise<BaselineSnapshot>;
  /** 新建时的分支名；缺省与目录同名。给了就在撞名时加 `-2`…后缀。 */
  readonly branch?: string;
}

/** 缺省 worktree 建不了时的原因（答复里的 `WORKTREE_SKIPPED`）。 */
export type WorktreeSkip = "REMOTE_HOST" | "NOT_GIT" | "NO_WRITE_PERMISSION";

/** 工作项 id → 目录名与分支名里用的一段（设计稿 §3.2）。 */
export function itemSlug(id: string): string {
  const slug = id
    .replace(/[^A-Za-z0-9._-]/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^[.-]+/, "")
    .slice(0, 64)
    .replace(/[.-]+$/, "");
  return slug === "" ? "item" : slug;
}

/** 缺省分支的前缀。 */
export const AUTO_BRANCH_PREFIX = "armadra/";

let fallback: RepositoryService | undefined;

function service(): RepositoryService {
  // 装配好的 core 一定有那一个；只有不装 Git 域的用例才走到后面。
  return gitService() ?? (fallback ??= new RepositoryService());
}

/** `worktree=` 的值：名字或路径，控制字符与 `..` 一律不收。 */
export function checkWorktreeSpec(raw: string, flag: string): string {
  const value = raw.trim();
  if (
    value === "" ||
    value.length > 1_024 ||
    // eslint-disable-next-line no-control-regex -- 有意匹配控制字符以拒绝或剥离它们
    /[\u0000-\u001f\u007f]/.test(value) ||
    value.split(/[/\\]/).includes("..")
  ) {
    throw Refusal.badRequest(
      `${flag} 的 worktree 是名字或工作区内的路径（不含 ..）。`,
    );
  }
  return value;
}

function slashed(path: string): string {
  return path.replace(/\\/g, "/");
}

/** 一个操作到终态：等它，不是终态的超时按失败。 */
async function settled(
  git: RepositoryService,
  id: string,
  what: string,
): Promise<NonNullable<ReturnType<RepositoryService["entry"]>>> {
  const started = Date.now();
  for (;;) {
    const entry = git.entry(id);
    const state = entry?.snapshot;
    if (entry !== undefined && state !== undefined && isTerminal(state.state)) {
      if (state.state !== "succeeded")
        throw Refusal.badRequest(
          `${what}没有成功：${state.message ?? state.state}`,
        );
      return entry;
    }
    if (Date.now() - started > WAIT_MS)
      throw Refusal.badRequest(`${what}超时。`);
    await new Promise((done) => setTimeout(done, 50));
  }
}

interface LocalWorkspace {
  readonly root: string;
  readonly git: RepositoryService;
}

/** 本机、有写入与执行权限的工作区根；不满足就按 `--worktree` 的老规矩拒绝。 */
function localWorkspace(
  context: CollabContext,
  caller: Caller,
): LocalWorkspace {
  const workspace = getWorkspace(context.database, caller.node.workspaceId);
  if (workspace.executionHostId !== undefined) {
    throw Refusal.badRequest(
      "这个工作区在远端执行主机上，--worktree 目前只支持本机工作区。",
    );
  }
  if (!workspace.permissions.write || !workspace.permissions.execute) {
    throw Refusal.forbidden(
      "这个工作区没有写入与执行权限，不能替成员建 worktree。",
    );
  }
  let root: string;
  try {
    root = canonicalize(workspace.rootPath);
  } catch {
    throw Refusal.badRequest("工作区根目录不存在。");
  }
  return { root, git: service().withExecution(true) };
}

/**
 * 缺省（`auto`）建不建得了：建不了答原因，由调用方退回同目录并在答复里写明，
 * 不拒绝派发。显式 `--worktree <名字>` 不走这里，照旧拒绝。
 */
export async function worktreeUnavailable(
  context: CollabContext,
  caller: Caller,
): Promise<WorktreeSkip | undefined> {
  const workspace = getWorkspace(context.database, caller.node.workspaceId);
  if (workspace.executionHostId !== undefined) return "REMOTE_HOST";
  if (!workspace.permissions.write || !workspace.permissions.execute)
    return "NO_WRITE_PERMISSION";
  let root: string;
  try {
    root = canonicalize(workspace.rootPath);
  } catch {
    return "NOT_GIT";
  }
  try {
    const git = service().withExecution(true);
    const repository = await git.context(root, ".");
    const head = await git.head(repository.repository);
    return head.headOid === null ? "NOT_GIT" : undefined;
  } catch {
    return "NOT_GIT";
  }
}

/** 派发者终端所在的目录（绝对路径）；读不到就是工作区根。 */
export function dispatcherCwd(context: CollabContext, caller: Caller): string {
  const workspace = getWorkspace(context.database, caller.node.workspaceId);
  const fromData = caller.node.data.cwd;
  const launched = launchOf(context.database, caller.node.id).cwd;
  const value =
    launched ??
    (typeof fromData === "string" && fromData !== "" ? fromData : undefined);
  const base = value ?? workspace.rootPath;
  try {
    return canonicalize(base);
  } catch {
    return base;
  }
}

/** 同目录成员的基线：派发时那个检出的 HEAD 与分支；不是 git 仓库、远端、没提交都答 null。 */
export async function sameDirectoryBaseline(
  context: CollabContext,
  caller: Caller,
  cwd: string,
): Promise<{ baseline: string | null; branch: string | null }> {
  const none = { baseline: null, branch: null };
  const workspace = getWorkspace(context.database, caller.node.workspaceId);
  if (workspace.executionHostId !== undefined) return none;
  try {
    const root = canonicalize(workspace.rootPath);
    const git = service().withExecution(true);
    const repository = await git.context(root, cwd);
    const head = await git.head(repository.repository);
    return { baseline: head.headOid, branch: head.branch };
  } catch {
    return none;
  }
}

/**
 * 给这次派发拍一次快照（设计稿 §3.3）：把派发者检出里已暂存、未暂存与未跟踪
 * 的改动拍成一个提交，新 worktree 从它起。`carry: false` 只记 HEAD。拍不成不
 * 拒绝：退回 HEAD，`reason` 写 `SNAPSHOT_FAILED`。
 */
export async function captureSnapshot(
  context: CollabContext,
  caller: Caller,
  input: {
    readonly slugs: readonly string[];
    readonly carry: boolean;
    readonly reuse?: readonly string[];
  },
): Promise<BaselineSnapshot> {
  const { root, git } = localWorkspace(context, caller);
  let repository;
  try {
    repository = await git.context(root, ".");
  } catch {
    throw Refusal.badRequest(
      "工作区根目录不是 Git 仓库，没法给成员建 worktree。",
    );
  }
  // 快照拍在派发者自己的检出上；它不在工作区这个仓库里（嵌套仓库）就退回根。
  let source = repository;
  try {
    const own = await git.context(root, dispatcherCwd(context, caller));
    if (own.commonDir === repository.commonDir) source = own;
  } catch {
    // 退回根
  }
  const head = await git.head(source.repository);
  try {
    const snapshot = await startOperation(
      git,
      root,
      source.repository,
      {
        kind: "captureBaseline",
        slugs: input.slugs,
        carry: input.carry,
        reuse: input.reuse ?? [],
      },
      head,
    );
    const entry = await settled(git, snapshot.id, "拍快照");
    const outcome = entry.outcome as BaselineOutcome | undefined;
    if (outcome !== undefined) {
      return {
        oid: outcome.oid,
        head: outcome.head,
        carried: outcome.carried,
        ...(outcome.reason === undefined ? {} : { reason: outcome.reason }),
      };
    }
  } catch {
    // 落到下面的退回
  }
  return {
    oid: head.headOid,
    head: head.headOid,
    carried: false,
    reason: "SNAPSHOT_FAILED",
  };
}

/**
 * 找到或建出一条 worktree。在建任何节点之前调：Git 拒绝（分支已存在、目录
 * 被占、不是仓库）就整个动词拒绝，不留下半个团。
 */
export async function ensureWorktree(
  context: CollabContext,
  caller: Caller,
  spec: string,
  options: WorktreeOptions = {},
): Promise<WorktreeTarget> {
  const { root, git } = localWorkspace(context, caller);
  let repository;
  try {
    repository = await git.context(root, ".");
  } catch {
    throw Refusal.badRequest(
      "工作区根目录不是 Git 仓库，没法给成员建 worktree。",
    );
  }
  const records = (await worktreeRecords(git, repository)).filter(
    (record) => !record.bare && record.accessible,
  );
  const named = !/[/\\]/.test(spec);
  const requested = named
    ? join(root, WORKTREE_DIR, spec)
    : isAbsolute(spec)
      ? spec
      : join(root, spec);
  const within = (path: string): string => slashed(relative(root, path)) || ".";
  const existing = records.find((record) => {
    let canonical: string;
    try {
      canonical = canonicalize(record.path);
    } catch {
      return false;
    }
    // 名字：分支名或目录名就是它（主检出不算——成员要的是自己的一份）。
    if (named)
      return (
        !record.isMain &&
        (record.branch === (options.branch ?? spec) ||
          slashed(canonical).split("/").pop() === spec)
      );
    try {
      return canonical === canonicalize(requested);
    } catch {
      return false;
    }
  });
  if (existing !== undefined) {
    const absolute = canonicalize(existing.path);
    if (!contains(root, absolute))
      throw Refusal.forbidden(`${spec} 这条 worktree 在工作区之外。`);
    return {
      relative: within(absolute),
      absolute,
      branch: existing.branch ?? within(absolute),
      created: false,
      // 复用已有检出：不拍快照，基线取它此刻的 HEAD。
      baseOid: existing.headOid ?? null,
      carried: false,
    };
  }
  if (!contains(root, requested))
    throw Refusal.badRequest(`${spec} 不在工作区里。`);
  let target = within(requested);
  let branch =
    options.branch ?? (named ? spec : (target.split("/").pop() ?? target));
  let location = requested;
  // 缺省名撞了（分支还在、检出已删，或目录被别的东西占了）：加 -2…-9 后缀。
  if (options.branch !== undefined && named) {
    const taken = async (name: string, ref: string): Promise<boolean> => {
      if (existsSync(join(root, WORKTREE_DIR, name))) return true;
      try {
        await git.resolve(repository.repository, `refs/heads/${ref}`);
        return true;
      } catch {
        return false;
      }
    };
    let suffix = 1;
    while (
      suffix < 10 &&
      (await taken(
        suffix === 1 ? spec : `${spec}-${suffix}`,
        suffix === 1 ? options.branch : `${options.branch}-${suffix}`,
      ))
    ) {
      suffix += 1;
    }
    if (suffix > 1) {
      location = join(root, WORKTREE_DIR, `${spec}-${suffix}`);
      target = within(location);
      branch = `${options.branch}-${suffix}`;
    }
  }
  const head = await git.head(repository.repository);
  const base = options.base === undefined ? undefined : await options.base();
  const startPoint = base?.oid ?? null;
  let snapshot;
  try {
    snapshot = await startOperation(
      git,
      root,
      ".",
      {
        kind: "createWorktree",
        path: target,
        branch,
        createBranch: true,
        expectedOid: null,
        startPoint,
      },
      head,
    );
  } catch (error) {
    throw Refusal.badRequest(
      `建 worktree ${target}（分支 ${branch}）失败：${error instanceof Error ? error.message : String(error)}`,
    );
  }
  await settled(git, snapshot.id, `建 worktree ${target}（分支 ${branch}）`);
  invalidate(caller.node.workspaceId);
  return {
    relative: target,
    absolute: canonicalize(location),
    branch,
    created: true,
    baseOid: base?.oid ?? head.headOid,
    carried: base?.carried ?? false,
    ...(base?.carried === false && base.reason !== undefined
      ? { carryReason: base.reason }
      : {}),
  };
}

function bindingOf(node: CanvasNode): { worktreePath?: unknown } | undefined {
  if (node.type !== "group") return undefined;
  const data = node.data as { binding?: { worktreePath?: unknown } } | null;
  return data?.binding ?? undefined;
}

/**
 * 画布上绑着这条检出的 Frame；没有就建一个（不进文档，由调用方一起存）。
 * 返回 Frame 以及它此刻已有几个子节点——新成员按这个数错开落点。
 */
export function frameFor(
  document: BoardDocument,
  caller: Caller,
  target: WorktreeTarget,
): { frame: CanvasNode; created: boolean; children: number } {
  const bound = document.nodes.find((node) => {
    const path = bindingOf(node)?.worktreePath;
    return (
      typeof path === "string" &&
      slashed(path).replace(/\/+$/, "").replace(/^\.\//, "") === target.relative
    );
  });
  if (bound !== undefined) {
    return {
      frame: bound,
      created: false,
      children: document.nodes.filter((node) => node.parentId === bound.id)
        .length,
    };
  }
  const frame: CanvasNode = {
    ...newNode(
      document.board.id,
      "group",
      target.branch,
      placement(document, caller.node.id),
      {
        kind: "group",
        binding: {
          worktreePath: target.relative,
          branch: target.branch,
          // 发现服务还没跑过时先用路径认这条检出，刷新之后由发现结果对齐
          // （与页面上的 `worktreeFrameBinding` 同一个口径）。
          repositoryId: target.relative,
          initScript: null,
          initScriptState: "none",
          initScriptNodeId: null,
        },
      },
    ),
    size: { ...WORKTREE_FRAME_SIZE },
  };
  return { frame, created: true, children: 0 };
}

/** 第 `index` 个放进这个 Frame 的成员，相对 Frame 左上角的落点。 */
export function insideFrame(index: number): { x: number; y: number } {
  return { x: INSIDE.x + index * STEP, y: INSIDE.y + index * STEP };
}
