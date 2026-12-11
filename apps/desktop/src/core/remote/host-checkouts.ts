/**
 * 项目在哪台电脑上的位置，以及派活前的仓库就绪核对（契约 §152，设计 §3.6）。
 *
 * 不同步仓库：跨机派活只要三条成立——目标机上登记了这个项目的检出；两边的 remote 是
 * 同一个仓库；要用的提交已经推送。三条都在控制端核对，不满足就拒绝并给出原因，不
 * 自动 push、不自动 clone。worktree 在目标机上经它自己的 Git 队列建。
 *
 * Git 事实都经 `execute.ts` 的缝读写：本机（主机 id 为空串）直接查操作表，别的机器
 * 发给它的 Worker。所以同一份逻辑对 SSH 主机与配对电脑一样。
 */

import { execFile } from "node:child_process";
import type { DatabaseSync } from "node:sqlite";
import { posix, win32 } from "node:path";

import { chooseRemote, stripCredentials } from "../forge/remotes";
import { workspaceRepository } from "../forge/registry";
import { remoteSegments } from "../forge/service";
import {
  type BranchSnapshot,
  type ExpectedState,
  type HistoryPage,
  type OperationSnapshot,
  type RemoteRecord,
  type RepositoryAction,
  type WorktreeRecord,
  isTerminal,
} from "../git/repository/types";
import { DomainError } from "../workspaces/support";
import { getWorkspace } from "../workspaces/table";
import { executeOn, executeRemote } from "./execute";

/* --------------------------------- 登记表 --------------------------------- */

export interface Checkout {
  readonly workspaceId: string;
  readonly hostId: string;
  readonly rootPath: string;
  readonly repoKey: string;
  readonly updatedAtMs: number;
}

interface Row {
  workspace_id: string;
  host_id: string;
  root_path: string;
  repo_key: string;
  updated_at_ms: number;
}

const checkout = (row: Row): Checkout => ({
  workspaceId: row.workspace_id,
  hostId: row.host_id,
  rootPath: row.root_path,
  repoKey: row.repo_key,
  updatedAtMs: row.updated_at_ms,
});

export class HostCheckouts {
  constructor(
    private readonly database: DatabaseSync,
    private readonly now: () => number = Date.now,
  ) {}

  get(workspaceId: string, hostId: string): Checkout | undefined {
    const row = this.database
      .prepare(
        "SELECT * FROM host_checkouts WHERE workspace_id = ? AND host_id = ?",
      )
      .get(workspaceId, hostId) as unknown as Row | undefined;
    return row === undefined ? undefined : checkout(row);
  }

  list(workspaceId: string): Checkout[] {
    return (
      this.database
        .prepare(
          "SELECT * FROM host_checkouts WHERE workspace_id = ? ORDER BY host_id",
        )
        .all(workspaceId) as unknown as Row[]
    ).map(checkout);
  }

  put(
    workspaceId: string,
    hostId: string,
    rootPath: string,
    repoKey: string,
  ): Checkout {
    this.database
      .prepare(
        `INSERT INTO host_checkouts(workspace_id, host_id, root_path, repo_key, updated_at_ms)
         VALUES(?, ?, ?, ?, ?)
         ON CONFLICT(workspace_id, host_id) DO UPDATE SET
           root_path = excluded.root_path, repo_key = excluded.repo_key,
           updated_at_ms = excluded.updated_at_ms`,
      )
      .run(workspaceId, hostId, rootPath, repoKey, this.now());
    return this.get(workspaceId, hostId) as Checkout;
  }

  /** 机器删除或解除配对：它在所有工作空间名下的检出登记一并清掉。 */
  removeHost(hostId: string): void {
    this.database
      .prepare("DELETE FROM host_checkouts WHERE host_id = ?")
      .run(hostId);
  }

  remove(workspaceId: string, hostId: string): boolean {
    return (
      this.database
        .prepare(
          "DELETE FROM host_checkouts WHERE workspace_id = ? AND host_id = ?",
        )
        .run(workspaceId, hostId).changes > 0
    );
  }
}

/* --------------------------------- 仓库标识 -------------------------------- */

/**
 * remote 地址 → 规范化的仓库标识：去凭据、去 `.git`、主机名与路径小写，ssh 与 https
 * 两种写法指向同一个仓库时相同。认不出平台的地址（本地路径、`file://`）退回去尾斜杠
 * 与 `.git` 的整串。
 */
export function repoKeyOf(url: string): string {
  const clean = stripCredentials(url.trim());
  const parts = remoteSegments(clean);
  if (parts !== undefined) {
    return `${parts.host}/${parts.segments.join("/")}`.toLowerCase();
  }
  return clean
    .replace(/^file:\/\//, "")
    .replace(/\/+$/, "")
    .replace(/\.git$/, "");
}

/* --------------------------------- Git 事实 -------------------------------- */

function gitCall(
  hostId: string,
  root: string,
  operation: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  // 派活本身就是在那台机器上执行（起 Agent、建 worktree、fetch），所以读取也带
  // `execute`：不带的话 Git 面会拒绝 `remote`、`worktree list` 这类要跑仓库配置的查询。
  const withGrant = { ...args, execute: true };
  return hostId === ""
    ? executeOn({ rootPath: root }, operation, withGrant)
    : executeRemote(hostId, operation, root, withGrant);
}

/** 目标机上这个路径不是 Git 仓库或不存在，与主机不可达分开。 */
function notGit(failure: unknown): DomainError {
  if (failure instanceof DomainError && failure.status >= 500) return failure;
  if (failure instanceof DomainError && failure.code === "host_offline") {
    return failure;
  }
  const status = (failure as { status?: unknown } | null)?.status;
  if (status === 503 || status === 501 || status === 403) {
    const code = (failure as { code?: unknown }).code;
    return new DomainError(
      typeof status === "number" ? status : 503,
      typeof code === "string" ? code : "host_offline",
      failure instanceof Error ? failure.message : String(failure),
    );
  }
  return new DomainError(
    409,
    "not_git",
    "这个路径在那台电脑上不存在，或不是 Git 仓库。",
  );
}

async function remoteUrls(
  hostId: string,
  root: string,
): Promise<{ name: string; url: string }[]> {
  let records: RemoteRecord[];
  try {
    records = (await gitCall(hostId, root, "git.remotes", {
      path: ".",
    })) as RemoteRecord[];
  } catch (failure) {
    throw notGit(failure);
  }
  return records.map((record) => ({ name: record.name, url: record.fetchUrl }));
}

/** 一个检出的主 remote：名字与规范化标识；没有 remote 答 `undefined`。 */
async function mainRemote(
  hostId: string,
  root: string,
): Promise<{ name: string; key: string } | undefined> {
  const remotes = await remoteUrls(hostId, root);
  const chosen = chooseRemote(remotes, {});
  const url = remotes.find((entry) => entry.name === chosen?.name)?.url;
  return chosen === null || url === undefined
    ? undefined
    : { name: chosen.name, key: repoKeyOf(url) };
}

/**
 * 控制端工作空间的仓库标识：Git 面板里选中的 remote（与 PR 绑定同一个选法，
 * #947），没有仓库服务时直接读工作空间根的主 remote。
 */
async function workspaceRepoKey(
  database: DatabaseSync,
  workspaceId: string,
): Promise<string | undefined> {
  const selected = await workspaceRepository()?.selectedRemoteUrl(workspaceId);
  if (selected !== undefined) return repoKeyOf(selected);
  const workspace = getWorkspace(database, workspaceId);
  try {
    return (
      await mainRemote(workspace.executionHostId ?? "", workspace.rootPath)
    )?.key;
  } catch {
    return undefined;
  }
}

/** 登记一条检出：路径是目标机上的 Git 仓库，且主 remote 与工作空间是同一个仓库。 */
export async function registerCheckout(
  database: DatabaseSync,
  workspaceId: string,
  hostId: string,
  rootPath: string,
  deps: {
    now?: () => number;
    repoKey?: () => Promise<string | undefined>;
  } = {},
): Promise<Checkout> {
  const workspace = getWorkspace(database, workspaceId);
  if ((workspace.executionHostId ?? "") === hostId) {
    throw new DomainError(
      409,
      "conflict",
      "工作空间本身就在这台机器上，检出就是工作空间根，不需要登记。",
    );
  }
  // 入库的是目标机 Worker 证明过的规范路径（去尾斜杠、解符号链接、Windows 短名），
  // 否则之后按路径比较（复用 worktree、读分支）会对不上。
  let canonical: string;
  try {
    canonical = (
      (await executeRemote(hostId, "root.register", rootPath, {})) as {
        root: string;
      }
    ).root;
  } catch (failure) {
    throw notGit(failure);
  }
  const remote = await mainRemote(hostId, canonical);
  if (remote === undefined) {
    throw new DomainError(409, "repo_mismatch", "那个检出没有 remote。");
  }
  const mine = await (
    deps.repoKey ?? (() => workspaceRepoKey(database, workspaceId))
  )();
  if (mine === undefined || mine !== remote.key) {
    throw new DomainError(
      409,
      "repo_mismatch",
      `那个检出的 remote（${remote.key}）与工作空间的${mine === undefined ? "（没有 remote）" : `（${mine}）`}不是同一个仓库。`,
    );
  }
  return new HostCheckouts(database, deps.now).put(
    workspaceId,
    hostId,
    canonical,
    remote.key,
  );
}

/* ----------------------------- 起点（--at）与推送 ---------------------------- */

export interface RefFacts {
  /** 起点分支；游离 HEAD 或按提交给的是 `null`。 */
  readonly branch: string | null;
  readonly commit: string;
  readonly pushed: boolean;
}

function contains(cwd: string, commit: string): Promise<boolean | undefined> {
  return new Promise((resolve) => {
    execFile(
      "git",
      ["branch", "-r", "--contains", commit],
      { cwd, timeout: 15_000, windowsHide: true },
      (error, stdout) => {
        resolve(error === null ? stdout.trim() !== "" : undefined);
      },
    );
  });
}

function relativeTo(root: string, cwd: string): string {
  const slash = (path: string): string => path.replace(/\\/g, "/");
  const base = slash(root).replace(/\/+$/, "");
  const target = slash(cwd);
  if (target === base) return ".";
  return target.startsWith(`${base}/`) ? target.slice(base.length + 1) : ".";
}

/**
 * 发起者检出的起点：缺省取 `cwd` 所在检出的当前分支与它的 HEAD；`at` 给了分支名
 * （本地或 `origin/x`）或完整提交。`pushed`：这个提交已经在某个远端跟踪分支里。
 * 发起者在本机时用 `git branch -r --contains`；在别的机器上只认分支表（上游没有
 * 领先、或某个远端分支正好指向它）。
 */
async function resolveRef(
  initiator: { hostId: string; root: string; cwd: string },
  at: string | undefined,
): Promise<RefFacts> {
  let snapshot: BranchSnapshot;
  try {
    snapshot = (await gitCall(
      initiator.hostId,
      initiator.root,
      "git.branches",
      {
        path: relativeTo(initiator.root, initiator.cwd),
      },
    )) as BranchSnapshot;
  } catch (failure) {
    throw notGit(failure);
  }
  const named = at === undefined || at === "" ? undefined : at.trim();
  let commit: string | null = snapshot.head.headOid;
  let branch: string | null = snapshot.head.branch;
  if (named !== undefined) {
    const found =
      snapshot.branches.find(
        (entry) => !entry.remote && entry.name === named,
      ) ??
      snapshot.branches.find((entry) => entry.remote && entry.name === named);
    if (found !== undefined) {
      commit = found.oid;
      branch = found.remote ? named.slice(named.indexOf("/") + 1) : found.name;
    } else if (/^[0-9a-f]{40}$/u.test(named)) {
      commit = named;
      branch = null;
    } else {
      throw new DomainError(
        409,
        "ref_unavailable",
        `起点 \`${named}\` 在发起者的检出里不是分支，也不是完整的提交 id。`,
      );
    }
  }
  if (commit === null) {
    throw new DomainError(
      409,
      "ref_unavailable",
      "发起者的检出还没有任何提交。",
    );
  }
  let pushed: boolean | undefined;
  if (initiator.hostId === "") {
    pushed = await contains(initiator.cwd, commit);
  }
  if (pushed === undefined) {
    const sha = commit;
    pushed = snapshot.branches.some(
      (entry) =>
        (entry.remote && entry.oid === sha) ||
        (!entry.remote &&
          entry.upstream !== null &&
          entry.oid === sha &&
          entry.ahead === 0),
    );
  }
  return { branch, commit, pushed };
}

/* ----------------------------------- 目标机 -------------------------------- */

async function hasCommit(
  hostId: string,
  root: string,
  commit: string,
  path = ".",
): Promise<boolean> {
  try {
    const page = (await gitCall(hostId, root, "git.history", {
      path,
      request: { reference: commit, limit: 1, cursor: null, paths: [] },
    })) as HistoryPage;
    return page.commits.length > 0;
  } catch {
    return false;
  }
}

/** 目标机上一条操作最多等多久（毫秒）。 */
let OPERATION_TIMEOUT_MS = 120_000;

/** 只给测试：缩短等待。 */
export function setOperationTimeoutForTest(ms: number): void {
  OPERATION_TIMEOUT_MS = ms;
}

async function runOperation(
  hostId: string,
  root: string,
  action: RepositoryAction,
  expected: ExpectedState,
  what: string,
): Promise<void> {
  let snapshot: OperationSnapshot;
  try {
    snapshot = (await gitCall(hostId, root, "git.operationStart", {
      path: ".",
      action,
      expected,
      execute: true,
    })) as OperationSnapshot;
  } catch (failure) {
    throw new DomainError(
      409,
      "ref_unavailable",
      `${what}没有成功：${failure instanceof Error ? failure.message : String(failure)}`,
    );
  }
  const started = Date.now();
  // 超时或轮询失败时先取消目标机上的那条操作，再报错；取消本身失败不改变要报的错。
  const cancel = async (): Promise<void> => {
    try {
      await gitCall(hostId, "/", "git.operationCancel", { id: snapshot.id });
    } catch {
      // 目标机已经不可达：没有什么可取消的了。
    }
  };
  while (!isTerminal(snapshot.state)) {
    if (Date.now() - started > OPERATION_TIMEOUT_MS) {
      await cancel();
      throw new DomainError(409, "ref_unavailable", `${what}超时。`);
    }
    await new Promise((done) => setTimeout(done, 100));
    try {
      snapshot = (await gitCall(hostId, "/", "git.operationSnapshot", {
        id: snapshot.id,
      })) as OperationSnapshot;
    } catch (failure) {
      await cancel();
      throw failure;
    }
  }
  if (snapshot.state !== "succeeded") {
    throw new DomainError(
      409,
      "ref_unavailable",
      `${what}没有成功：${snapshot.message ?? snapshot.state}`,
    );
  }
}

async function head(hostId: string, root: string): Promise<ExpectedState> {
  const snapshot = (await gitCall(hostId, root, "git.branches", {
    path: ".",
  })) as BranchSnapshot;
  return snapshot.head;
}

/**
 * 目标机的检出里确认 `commit` 可达：已经有就不动网络；没有就经它的仓库队列 fetch
 * 主 remote 再确认，还没有答 `ref_unavailable`（原因原样、已脱敏）。
 */
async function ensureCommit(
  hostId: string,
  root: string,
  commit: string,
): Promise<void> {
  if (await hasCommit(hostId, root, commit)) return;
  const remote = await mainRemote(hostId, root);
  if (remote === undefined) {
    throw new DomainError(
      409,
      "ref_unavailable",
      "目标机的检出没有 remote，拉不到。",
    );
  }
  await runOperation(
    hostId,
    root,
    { kind: "fetch", remote: remote.name, prune: false },
    await head(hostId, root),
    "在目标机上 fetch",
  );
  if (!(await hasCommit(hostId, root, commit))) {
    throw new DomainError(
      409,
      "ref_unavailable",
      `提交 ${commit.slice(0, 12)} 在目标机上拉不到：先确认它已经推送，且那台电脑有这个仓库的访问权限。`,
    );
  }
}

/** 检出根此刻的 HEAD 是不是这个提交。 */
async function rootAt(
  hostId: string,
  root: string,
  commit: string,
): Promise<boolean> {
  return (await head(hostId, root)).headOid === commit;
}

export interface TargetWorktree {
  /** 目标机上的原生绝对路径。 */
  readonly absolute: string;
  /** 相对检出根。 */
  readonly relative: string;
  readonly branch: string;
  readonly created: boolean;
}

const isWindowsPath = (path: string): boolean =>
  /^[A-Za-z]:[\\/]/.test(path) || path.startsWith("\\\\");

/** worktree 的目录名：与本机 `worktree=` 的名字规则一致，只认不含分隔符的名字。 */
export const WORKTREE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/**
 * 在目标机检出的 `.worktrees/<名字>` 里从 `commit` 起分支 `<名字>`；已经有就复用，
 * 前提是它的 HEAD 包含这个提交，否则答 `worktree_conflict`。
 */
export async function ensureTargetWorktree(
  hostId: string,
  root: string,
  name: string,
  commit: string,
): Promise<TargetWorktree> {
  const flavor = isWindowsPath(root) ? win32 : posix;
  const relative = `.worktrees/${name}`;
  const absolute = flavor.join(root, ".worktrees", name);
  const same = (a: string, b: string): boolean =>
    flavor === win32
      ? a.replace(/\\/g, "/").toLowerCase() ===
        b.replace(/\\/g, "/").toLowerCase()
      : a === b;
  const list = async (): Promise<WorktreeRecord[]> =>
    (await gitCall(hostId, root, "git.worktrees", {
      path: ".",
    })) as WorktreeRecord[];
  const found = (await list()).find(
    (record) => !record.bare && !record.isMain && same(record.path, absolute),
  );
  if (found !== undefined) {
    const contained =
      found.headOid === commit ||
      (await hasCommitIn(hostId, root, relative, commit));
    if (!contained) {
      throw new DomainError(
        409,
        "worktree_conflict",
        `目标机上已有 worktree ${name}，它的 HEAD 不包含 ${commit.slice(0, 12)}，换一个名字或先处理它。`,
      );
    }
    return {
      absolute: found.path,
      relative,
      branch: found.branch ?? name,
      created: false,
    };
  }
  try {
    await runOperation(
      hostId,
      root,
      {
        kind: "createWorktree",
        path: relative,
        branch: name,
        createBranch: true,
        startPoint: commit,
        expectedOid: null,
      },
      await head(hostId, root),
      `在目标机上建 worktree ${name}`,
    );
  } catch (failure) {
    if (failure instanceof DomainError) {
      throw new DomainError(409, "worktree_conflict", failure.message);
    }
    throw failure;
  }
  const created = (await list()).find((record) => same(record.path, absolute));
  return {
    absolute: created?.path ?? absolute,
    relative,
    branch: name,
    created: true,
  };
}

/** worktree 的 HEAD 历史里（最近 200 个提交）有没有这个提交。 */
async function hasCommitIn(
  hostId: string,
  root: string,
  relative: string,
  commit: string,
): Promise<boolean> {
  try {
    const page = (await gitCall(hostId, root, "git.history", {
      path: relative,
      request: { reference: "HEAD", limit: 200, cursor: null, paths: [] },
    })) as HistoryPage;
    return page.commits.some((entry) => entry.oid === commit);
  } catch {
    return false;
  }
}

/**
 * 就绪核对的只读部分（设计 §3.6）：起点已推送；目标机是否已有这个提交（不 fetch）；
 * 不建 worktree 时检出根的 HEAD 必须就是起点。不满足答稳定码（409）。
 * `--dry-run`、设置页的「检查」和审批之前都只做这一段，不改目标机的任何状态。
 */
export async function inspectReadiness(
  from: { hostId: string; root: string; cwd: string },
  target: { hostId: string; name: string; root: string },
  at: string | undefined,
  worktree: boolean,
): Promise<RefFacts & { readonly present: boolean }> {
  const ref = await resolveRef(from, at);
  if (!ref.pushed) {
    throw new DomainError(
      409,
      "ref_not_pushed",
      `起点 ${ref.branch ?? "（无分支）"}@${ref.commit.slice(0, 12)} 还没有推送。先推送，或换一个已推送的起点（--at）。停下，用 ask 问人，不要自己 push。`,
    );
  }
  const present = await hasCommit(target.hostId, target.root, ref.commit);
  if (
    !worktree &&
    !(present && (await rootAt(target.hostId, target.root, ref.commit)))
  ) {
    throw new DomainError(
      409,
      "ref_mismatch",
      `「${target.name}」上检出根的 HEAD 不是 ${ref.commit.slice(0, 12)}。加 worktree=<名字> 在它旁边建一个，不替人切分支。`,
    );
  }
  return { ...ref, present };
}

/**
 * 审批之后、起节点之前：目标机缺这个提交就 fetch（会改目标机的远端跟踪分支），并复核
 * 起点没有在等待期间变化——发起者的起点仍是同一个提交、且仍已推送，不建 worktree 时
 * 检出根的 HEAD 仍是它。变了就按 §152.4 的码拒绝。
 */
export async function confirmReadiness(
  from: { hostId: string; root: string; cwd: string },
  target: { hostId: string; name: string; root: string },
  planned: { commit: string; at: string | undefined; present: boolean },
  worktree: boolean,
): Promise<void> {
  if (!planned.present) {
    await ensureCommit(target.hostId, target.root, planned.commit);
  }
  const now = await inspectReadiness(from, target, planned.at, worktree);
  if (now.commit !== planned.commit) {
    throw new DomainError(
      409,
      "ref_mismatch",
      `起点在等待期间从 ${planned.commit.slice(0, 12)} 变成了 ${now.commit.slice(0, 12)}，请重新派活。`,
    );
  }
}
