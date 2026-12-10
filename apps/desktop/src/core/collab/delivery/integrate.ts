import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { WorkItemDelivery } from "@armadra/shared";

import { invalidate } from "../../git/discovery";
import { gitService } from "../../git/index";
import type { MergeBranchOutcome } from "../../git/repository/merge-branch";
import { startOperation } from "../../git/repository/queue";
import { RepositoryService } from "../../git/repository/service";
import { isTerminal } from "../../git/repository/types";
import { worktreeRecords } from "../../git/repository/worktrees";
import { uuidV7 } from "../../workspaces/support";
import { canonicalize } from "../../workspaces/roots";
import { getWorkspace } from "../../workspaces/table";
import {
  type TaskRun,
  publishTask,
  reopenDelivered,
  runItems,
  taskRun,
} from "../../workflow/task-runs";
import { recordReport } from "../../workflow/work-items";
import { loadNode } from "../nodes";
import { Refused } from "../refusals";
import { enqueue } from "../send-queue";
import { type CollabContext, nowDate, nowSeconds } from "../service";
import { itemSlug } from "../control/worktree";
import {
  type ConflictInfo,
  type IntegrationCheck,
  type IntegrationItem,
  type IntegrationItemState,
  type IntegrationRun,
  type IntegrationStatus,
  createIntegrationRun,
  integrationItems,
  integrationRun,
  updateIntegrationRun,
  writeIntegrationItem,
} from "./integration-store";
import { recordDelivery } from "./checks";
import { runIntegrationCheck } from "./integrate-check";

/**
 * 汇合（Armadra#1122，设计稿 §4，契约 §138）：把一次运行里各成员分支按依赖顺序
 * 合进一条集成分支，合并发生在 core 自己的检出 `.worktrees/_integrate-<运行>`
 * 里。主检出的 HEAD、分支与工作区都不碰，也不推送、不开 PR。
 *
 * 状态全在 `integration_runs` / `integration_items` 里，每合一项落一次库；动词幂等：
 * 已合的跳过，跳过的重新判定，冲突的看成员是否重新交付。
 */

/** 集成检出的目录前缀。 */
export const INTEGRATE_DIR = ".worktrees/_integrate-";
export const INTEGRATE_BRANCH_PREFIX = "armadra/";

export interface IntegrateInput {
  readonly coordinatorNodeId: string;
  readonly runId: string;
  /** 集成分支；只在第一次建记录时取。 */
  readonly into?: string | undefined;
  /** 只合这些工作项；缺省是运行里的全部。 */
  readonly items?: readonly string[] | undefined;
  /** 冲突时交给这个节点解决，而不是该项自己的成员。 */
  readonly resolver?: string | undefined;
  readonly dryRun?: boolean | undefined;
  /** 合并后跑设置里配的检查命令（`--check`）。 */
  readonly check?: boolean | undefined;
  /** 测试用：检查命令的超时。 */
  readonly checkTimeoutMs?: number | undefined;
}

export interface IntegrateItemAnswer {
  readonly id: string;
  readonly branch?: string;
  readonly state: IntegrationItemState;
  readonly reason?: string;
  readonly mergeOid?: string;
  readonly files?: readonly string[];
  readonly resolver?: string;
  /** 冲突交回成员的投递结果：`queued`、`no-resolver`、`queue-full`。 */
  readonly delivered?: string;
}

export interface IntegrateWarning {
  readonly code: string;
  readonly item?: string;
  readonly detail?: string;
}

export interface IntegrateAnswer {
  readonly run: string;
  readonly branch: string;
  readonly worktree: string;
  readonly base: string;
  readonly head: string;
  readonly status: IntegrationStatus;
  readonly items: readonly IntegrateItemAnswer[];
  readonly check: IntegrationCheck | null;
  readonly warnings: readonly IntegrateWarning[];
  /** 派发时的未提交改动在快照提交里，集成分支也包含它（设计稿 R1）。 */
  readonly carried: boolean;
  readonly dryRun: boolean;
}

function refuse(
  status: number,
  code: string,
  message: string,
  detail?: Record<string, unknown>,
): Refused {
  return new Refused(status, code, message, detail);
}

/* --------------------------------- 进程内锁 -------------------------------- */

const running = new Set<string>();

/** 这次运行此刻正在汇合（回收检出时要避开）。 */
export function integrateRunning(runId: string): boolean {
  return running.has(runId);
}

/** 测试用：清掉进程内的锁。 */
export function resetIntegrateLocks(): void {
  running.clear();
}

/* --------------------------------- Git 帮手 -------------------------------- */

let fallback: RepositoryService | undefined;

function service(): RepositoryService {
  return gitService() ?? (fallback ??= new RepositoryService());
}

const WAIT_MS = 120_000;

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
      if (state.state !== "succeeded") {
        throw new GitFailure(
          `${what}没有成功：${state.message ?? state.state}`,
        );
      }
      return entry;
    }
    if (Date.now() - started > WAIT_MS) throw new GitFailure(`${what}超时。`);
    await new Promise((done) => setTimeout(done, 25));
  }
}

class GitFailure extends Error {}

function slashed(path: string): string {
  return path.replace(/\\/g, "/");
}

interface Place {
  readonly workspaceId: string;
  readonly root: string;
  readonly git: RepositoryService;
}

function placeOf(context: CollabContext, workspaceId: string): Place {
  const workspace = getWorkspace(context.database, workspaceId);
  if (workspace.executionHostId !== undefined) {
    throw refuse(
      400,
      "integrate_unsupported",
      "这个工作区在远端执行主机上，汇合目前只支持本机工作区。",
    );
  }
  if (!workspace.permissions.write || !workspace.permissions.execute) {
    throw new Refused(
      403,
      "forbidden",
      "这个工作区没有写入与执行权限，不能汇合。",
    );
  }
  let root: string;
  try {
    root = canonicalize(workspace.rootPath);
  } catch {
    throw refuse(400, "integrate_unsupported", "工作区根目录不存在。");
  }
  return { workspaceId, root, git: service().withExecution(true) };
}

async function resolveBranch(
  git: RepositoryService,
  directory: string,
  branch: string,
): Promise<string | undefined> {
  try {
    return await git.resolve(directory, `refs/heads/${branch}`);
  } catch {
    return undefined;
  }
}

async function isAncestor(
  git: RepositoryService,
  directory: string,
  oid: string,
  of: string,
): Promise<boolean> {
  const output = await git.output(
    directory,
    ["merge-base", "--is-ancestor", oid, of],
    15_000,
  );
  return output.status === 0;
}

/* ---------------------------------- 排序 ---------------------------------- */

/**
 * 依赖拓扑（上游在前），同层按交付时刻升序再按工作项 id。节点之间的依赖边映射到
 * 各自的工作项；有环（不该有）时把剩下的按同层规则收尾。
 */
export function integrationOrder(
  database: DatabaseSync,
  items: readonly TaskRun[],
): TaskRun[] {
  const nodes = new Set(items.map((item) => item.nodeId));
  const upstreamOf = new Map<string, Set<string>>();
  if (nodes.size > 0) {
    const marks = [...nodes].map(() => "?").join(", ");
    const rows = database
      .prepare(
        `SELECT upstream_node_id AS up, downstream_node_id AS down FROM agent_dependencies ` +
          `WHERE downstream_node_id IN (${marks}) AND upstream_node_id IN (${marks})`,
      )
      .all(...nodes, ...nodes) as { up: string; down: string }[];
    for (const row of rows) {
      if (row.up === row.down) continue;
      const set = upstreamOf.get(row.down) ?? new Set<string>();
      set.add(row.up);
      upstreamOf.set(row.down, set);
    }
  }
  const stamp = (item: TaskRun): number => {
    const at = item.delivery?.at;
    const value = at === undefined ? Number.NaN : Date.parse(at);
    return Number.isNaN(value) ? Number.POSITIVE_INFINITY : value;
  };
  const compare = (left: TaskRun, right: TaskRun): number => {
    const a = stamp(left);
    const b = stamp(right);
    if (a !== b) return a < b ? -1 : 1;
    return left.taskId < right.taskId ? -1 : left.taskId > right.taskId ? 1 : 0;
  };
  const remaining = [...items].sort(compare);
  const placedNodes = new Set<string>();
  const ordered: TaskRun[] = [];
  while (remaining.length > 0) {
    const index = remaining.findIndex((item) => {
      const ups = upstreamOf.get(item.nodeId);
      if (ups === undefined) return true;
      for (const up of ups) {
        // 上游节点在这次运行里还有没排的工作项就先让它。
        if (
          !placedNodes.has(up) &&
          remaining.some((other) => other.nodeId === up && other !== item)
        ) {
          return false;
        }
      }
      return true;
    });
    const [picked] = remaining.splice(index === -1 ? 0 : index, 1);
    if (picked === undefined) break;
    ordered.push(picked);
    if (!remaining.some((other) => other.nodeId === picked.nodeId)) {
      placedNodes.add(picked.nodeId);
    }
  }
  return ordered;
}

/** 节点 → 它的上游节点们（只看这次运行里有工作项的）。 */
function upstreamNodes(
  database: DatabaseSync,
  items: readonly TaskRun[],
): Map<string, Set<string>> {
  const nodes = [...new Set(items.map((item) => item.nodeId))];
  const result = new Map<string, Set<string>>();
  if (nodes.length === 0) return result;
  const marks = nodes.map(() => "?").join(", ");
  const rows = database
    .prepare(
      `SELECT upstream_node_id AS up, downstream_node_id AS down FROM agent_dependencies ` +
        `WHERE downstream_node_id IN (${marks}) AND upstream_node_id IN (${marks})`,
    )
    .all(...nodes, ...nodes) as { up: string; down: string }[];
  for (const row of rows) {
    if (row.up === row.down) continue;
    const set = result.get(row.down) ?? new Set<string>();
    set.add(row.up);
    result.set(row.down, set);
  }
  return result;
}

/* ---------------------------------- 检出 ---------------------------------- */

interface Checkout {
  readonly relative: string;
  readonly absolute: string;
  readonly branch: string;
  readonly baseOid: string;
}

/**
 * 找到或建出集成检出（设计稿 §4.2）。分支已存在且被别的检出签出：409
 * `integrate_branch_busy`，这同时保证不会动人正在用的分支。
 */
async function ensureCheckout(
  place: Place,
  input: {
    readonly slug: string;
    readonly branch: string;
    readonly baseOid: string;
    readonly existing: IntegrationRun | undefined;
  },
): Promise<Checkout> {
  const { git, root } = place;
  let repository;
  try {
    repository = await git.context(root, ".");
  } catch {
    throw refuse(
      400,
      "integrate_unsupported",
      "工作区根目录不是 Git 仓库，没法汇合。",
    );
  }
  const relative = `${INTEGRATE_DIR}${input.slug}`;
  const absolute = join(root, relative);
  const records = (await worktreeRecords(git, repository)).filter(
    (record) => !record.bare && record.accessible,
  );
  const ours = records.find((record) => {
    try {
      return canonicalize(record.path) === canonicalize(absolute);
    } catch {
      return false;
    }
  });
  if (ours !== undefined) {
    return {
      relative,
      absolute: canonicalize(ours.path),
      branch: input.branch,
      baseOid: input.baseOid,
    };
  }
  const tip = await resolveBranch(git, repository.repository, input.branch);
  if (tip !== undefined) {
    const holder = records.find((record) => record.branch === input.branch);
    if (holder !== undefined) {
      throw refuse(
        409,
        "integrate_branch_busy",
        `分支 ${input.branch} 正被 ${slashed(holder.path)} 签出，不能当集成分支。`,
      );
    }
  }
  const head = await git.head(repository.repository);
  try {
    const snapshot = await startOperation(
      git,
      root,
      ".",
      tip === undefined
        ? {
            kind: "createWorktree",
            path: relative,
            branch: input.branch,
            createBranch: true,
            expectedOid: null,
            startPoint: input.baseOid,
          }
        : {
            kind: "createWorktree",
            path: relative,
            branch: input.branch,
            createBranch: false,
            expectedOid: tip,
            startPoint: null,
          },
      head,
    );
    await settled(git, snapshot.id, `建集成检出 ${relative}`);
  } catch (error) {
    if (error instanceof Refused) throw error;
    throw refuse(
      409,
      "integrate_failed",
      `建集成检出 ${relative}（分支 ${input.branch}）失败：${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  invalidate(place.workspaceId);
  return {
    relative,
    absolute: canonicalize(absolute),
    branch: input.branch,
    baseOid: input.baseOid,
  };
}

async function mergeInto(
  place: Place,
  checkout: Checkout,
  branch: string,
  tip: string,
): Promise<MergeBranchOutcome> {
  const { git, root } = place;
  const head = await git.head(checkout.absolute);
  const snapshot = await startOperation(
    git,
    root,
    checkout.relative,
    { kind: "mergeBranch", targetOid: tip, branch },
    head,
  );
  const entry = await settled(git, snapshot.id, `合并 ${branch}`);
  const outcome = entry.outcome as MergeBranchOutcome | undefined;
  if (outcome === undefined) throw new GitFailure(`合并 ${branch}没有结果。`);
  return outcome;
}

/* ---------------------------------- 主流程 --------------------------------- */

function earliestBaseline(items: readonly TaskRun[]): string | undefined {
  const sorted = [...items].sort((a, b) => a.startedAt - b.startedAt);
  for (const item of sorted) {
    const baseline = item.expect?.baseline;
    if (typeof baseline === "string" && baseline !== "") return baseline;
  }
  return undefined;
}

function shortOid(oid: string): string {
  return oid.slice(0, 7);
}

function ledgerBody(
  run: IntegrationRun,
  items: readonly IntegrationItem[],
): Record<string, unknown> {
  return {
    run: run.runId,
    branch: run.branch,
    worktree: run.worktreePath,
    status: run.status,
    head: run.headOid,
    items: items.map((item) => ({
      id: item.unitId,
      state: item.state,
      ...(item.reason === null ? {} : { reason: item.reason }),
    })),
  };
}

/** 一次汇合。动词与（以后的）工作流引擎共用。 */
export async function integrateRun(
  context: CollabContext,
  input: IntegrateInput,
): Promise<IntegrateAnswer> {
  const database = context.database;
  const dryRun = input.dryRun === true;
  const all = runItems(database, input.runId);
  const coordinator = loadNode(database, input.coordinatorNodeId);
  if (
    all.length === 0 ||
    coordinator === undefined ||
    all.some((item) => item.coordinatorNodeId !== input.coordinatorNodeId)
  ) {
    throw refuse(404, "run_not_found", `你没有派发过运行 \`${input.runId}\`。`);
  }

  // `--items` / `--resolver` 写错：在动任何东西之前拒绝。
  let selected = all;
  if (input.items !== undefined && input.items.length > 0) {
    const wanted = new Set(input.items);
    const known = new Set(all.map((item) => item.taskId));
    const unknown = [...wanted].filter((id) => !known.has(id));
    if (unknown.length > 0) {
      throw refuse(
        400,
        "item_not_in_run",
        `这些工作项不属于运行 ${input.runId}：${unknown.join("、")}。`,
      );
    }
    selected = all.filter((item) => wanted.has(item.taskId));
  }
  if (input.resolver !== undefined) {
    const dispatched = database
      .prepare(
        "SELECT 1 FROM workflow_task_runs WHERE coordinator_node_id = ? AND node_id = ? LIMIT 1",
      )
      .get(input.coordinatorNodeId, input.resolver);
    if (dispatched === undefined) {
      throw refuse(
        400,
        "item_not_in_run",
        `--resolver ${input.resolver} 不是你派出的成员。`,
      );
    }
  }

  const place = placeOf(context, coordinator.workspaceId);
  const slug = itemSlug(input.runId);
  const existing = integrationRun(database, input.runId);
  if (existing !== undefined) {
    if (input.into !== undefined && input.into !== existing.branch) {
      throw refuse(
        409,
        "integrate_branch_mismatch",
        `运行 ${input.runId} 的集成分支已经是 ${existing.branch}，不能改成 ${input.into}。`,
      );
    }
  }
  const baseOid = existing?.baseOid ?? earliestBaseline(all);
  if (baseOid === undefined) {
    throw refuse(
      400,
      "integrate_no_baseline",
      "这次运行里没有任何工作项记着基线提交（老数据），没法确定集成分支从哪起。",
    );
  }
  const branch =
    existing?.branch ?? input.into ?? `${INTEGRATE_BRANCH_PREFIX}${slug}`;

  if (!dryRun) {
    if (running.has(input.runId)) {
      const current = integrationRun(database, input.runId);
      throw refuse(
        409,
        "integrate_busy",
        `运行 ${input.runId} 正在汇合，等它结束再调。`,
        current === undefined
          ? undefined
          : ledgerBody(current, integrationItems(database, input.runId)),
      );
    }
    running.add(input.runId);
  }
  try {
    return await integrateLocked(context, {
      input,
      place,
      all,
      selected,
      slug,
      branch,
      baseOid,
      existing,
      dryRun,
    });
  } finally {
    if (!dryRun) running.delete(input.runId);
  }
}

interface Locked {
  readonly input: IntegrateInput;
  readonly place: Place;
  readonly all: readonly TaskRun[];
  readonly selected: readonly TaskRun[];
  readonly slug: string;
  readonly branch: string;
  readonly baseOid: string;
  readonly existing: IntegrationRun | undefined;
  readonly dryRun: boolean;
}

async function integrateLocked(
  context: CollabContext,
  locked: Locked,
): Promise<IntegrateAnswer> {
  const { input, place, all, selected, slug, branch, baseOid, dryRun } = locked;
  const database = context.database;
  const git = place.git;
  const nowMs = (): number => nowDate(context).getTime();

  try {
    await git.resolve(place.root, baseOid);
  } catch {
    throw refuse(
      400,
      "integrate_no_baseline",
      `基线提交 ${shortOid(baseOid)} 已经不在仓库里，没法确定集成分支从哪起。`,
    );
  }

  const warnings: IntegrateWarning[] = [];
  let checkout: Checkout | undefined;
  let record = locked.existing;
  if (!dryRun) {
    checkout = await ensureCheckout(place, {
      slug,
      branch,
      baseOid,
      existing: locked.existing,
    });
    if (record === undefined) {
      const head = await git.head(checkout.absolute);
      record = createIntegrationRun(
        database,
        {
          runId: input.runId,
          workspaceId: place.workspaceId,
          coordinatorNodeId: input.coordinatorNodeId,
          branch,
          worktreePath: checkout.relative,
          baseOid,
          headOid: head.headOid ?? baseOid,
        },
        nowMs(),
      );
    }
  }

  const stored = new Map(
    (record === undefined ? [] : integrationItems(database, input.runId)).map(
      (item) => [item.unitId, item] as const,
    ),
  );
  const ordered = integrationOrder(database, all);
  const selectedIds = new Set(selected.map((item) => item.taskId));
  const upstreams = upstreamNodes(database, all);
  const byNode = new Map<string, TaskRun[]>();
  for (const item of all) {
    const list = byNode.get(item.nodeId) ?? [];
    list.push(item);
    byNode.set(item.nodeId, list);
  }
  const mergeable = (item: TaskRun): boolean =>
    item.expect?.worktree?.own === true && item.expect.branch !== null;
  // 这一趟里各项的最新状态：上游判定看它。
  const state = new Map<string, IntegrationItemState>();
  for (const item of all) {
    state.set(item.taskId, stored.get(item.taskId)?.state ?? "pending");
  }

  const answers: IntegrateItemAnswer[] = [];
  let headOid = record?.headOid ?? baseOid;
  let stopped = false;
  let mergedSomething = false;

  const write = (
    item: TaskRun,
    position: number,
    write: {
      readonly tipOid: string | null;
      readonly state: IntegrationItemState;
      readonly reason?: string | null;
      readonly mergeOid?: string | null;
      readonly conflict?: ConflictInfo | null;
    },
  ): void => {
    state.set(item.taskId, write.state);
    if (dryRun) return;
    writeIntegrationItem(
      database,
      input.runId,
      item.taskId,
      {
        position,
        branch: item.expect?.branch ?? null,
        ...write,
      },
      nowMs(),
    );
  };

  for (let position = 0; position < ordered.length; position += 1) {
    const item = ordered[position] as TaskRun;
    if (!selectedIds.has(item.taskId)) continue;
    const row = stored.get(item.taskId);
    const itemBranch = item.expect?.branch ?? undefined;
    const base = {
      id: item.taskId,
      ...(itemBranch === undefined ? {} : { branch: itemBranch }),
    };

    // 已合的：账本说合了，分支却不再包含它（有人动了集成分支）就退回重判；成员
    // 合入之后又有了新的已通过交付（顶端不同，验证退回重做、冲突之外的补提交），
    // 也退回重判，把新的顶端再合一次（历史上多一个 merge commit）。
    if (row?.state === "merged") {
      const redelivered =
        item.delivery?.accepted === true &&
        item.delivery.declared === undefined &&
        item.delivery.headOid !== null &&
        item.delivery.headOid !== row.tipOid;
      const proof = row.mergeOid ?? row.tipOid;
      if (redelivered) {
        state.set(item.taskId, "pending");
      } else if (
        checkout === undefined ||
        proof === null ||
        (await isAncestor(git, checkout.absolute, proof, "HEAD"))
      ) {
        answers.push({
          ...base,
          state: "merged",
          ...(row.mergeOid === null ? {} : { mergeOid: row.mergeOid }),
          ...(row.reason === null ? {} : { reason: row.reason }),
        });
        continue;
      } else {
        warnings.push({
          code: "branch_rewritten",
          item: item.taskId,
          detail: "集成分支不再包含这一项，重新判定。",
        });
        state.set(item.taskId, "pending");
      }
    }

    if (stopped) {
      // 停在冲突或 Git 错误之后：后面的保持 pending。
      write(item, position, { tipOid: row?.tipOid ?? null, state: "pending" });
      answers.push({ ...base, state: "pending" });
      continue;
    }

    const delivery: WorkItemDelivery | null = item.delivery;
    const accepted =
      delivery?.accepted === true && delivery.declared === undefined;

    // 冲突已交回、成员还没重新交付：原样答，不重投，后面的保持 pending。
    if (
      row?.state === "conflicted" &&
      !(accepted && delivery?.headOid !== row.tipOid)
    ) {
      answers.push({
        ...base,
        state: "conflicted",
        files: row.conflict?.files ?? [],
        ...(row.conflict?.resolverNodeId == null
          ? {}
          : { resolver: row.conflict.resolverNodeId }),
      });
      stopped = true;
      continue;
    }

    const skip = (reason: string): void => {
      write(item, position, {
        tipOid: row?.tipOid ?? null,
        state: "skipped",
        reason,
      });
      answers.push({ ...base, state: "skipped", reason });
    };

    if (!accepted) {
      skip("not_accepted");
      continue;
    }
    if (!mergeable(item) || itemBranch === undefined) {
      skip("no_branch");
      continue;
    }
    const tip = await resolveBranch(git, place.root, itemBranch);
    if (tip === undefined) {
      skip("branch_missing");
      continue;
    }
    if (delivery?.headOid !== tip) {
      write(item, position, {
        tipOid: tip,
        state: "skipped",
        reason: "changed_since_accept",
      });
      answers.push({
        ...base,
        state: "skipped",
        reason: "changed_since_accept",
      });
      continue;
    }
    // 上游项还没合：不合（没有自己分支的上游不拦）。
    const blocked = [...(upstreams.get(item.nodeId) ?? [])].some((up) =>
      (byNode.get(up) ?? []).some(
        (other) =>
          other.taskId !== item.taskId &&
          mergeable(other) &&
          state.get(other.taskId) !== "merged",
      ),
    );
    if (blocked) {
      write(item, position, {
        tipOid: tip,
        state: "skipped",
        reason: "upstream_pending",
      });
      answers.push({ ...base, state: "skipped", reason: "upstream_pending" });
      continue;
    }
    if (dryRun || checkout === undefined) {
      write(item, position, { tipOid: tip, state: "pending" });
      answers.push({ ...base, state: "pending" });
      continue;
    }

    let outcome: MergeBranchOutcome;
    try {
      outcome = await mergeInto(place, checkout, itemBranch, tip);
    } catch (error) {
      const reason = "git_error";
      write(item, position, { tipOid: tip, state: "skipped", reason });
      answers.push({ ...base, state: "skipped", reason });
      warnings.push({
        code: "git_error",
        item: item.taskId,
        detail: error instanceof Error ? error.message : String(error),
      });
      stopped = true;
      continue;
    }
    if (outcome.state === "merged") {
      headOid = outcome.headOid;
      mergedSomething = true;
      write(item, position, {
        tipOid: tip,
        state: "merged",
        reason: outcome.contained ? "already_contained" : null,
        mergeOid: outcome.mergeOid,
      });
      updateIntegrationRun(database, input.runId, { headOid }, nowMs());
      answers.push({
        ...base,
        state: "merged",
        ...(outcome.mergeOid === null ? {} : { mergeOid: outcome.mergeOid }),
        ...(outcome.contained ? { reason: "already_contained" } : {}),
      });
      continue;
    }
    // 冲突：记下、交回成员、停。
    const resolverId = input.resolver ?? item.nodeId;
    const conflict: ConflictInfo = {
      files: outcome.files,
      ours: { branch: checkout.branch, oid: outcome.headOid },
      theirs: { branch: itemBranch, oid: tip },
      resolverNodeId: resolverId,
    };
    write(item, position, { tipOid: tip, state: "conflicted", conflict });
    const delivered = handBack(context, {
      item,
      integration: record as IntegrationRun,
      conflict,
      resolverId,
    });
    answers.push({
      ...base,
      state: "conflicted",
      files: outcome.files,
      resolver: resolverId,
      delivered,
    });
    stopped = true;
  }

  // 结果与账本。
  const rows = answers;
  const status: IntegrationStatus = rows.some(
    (row) => row.state === "conflicted",
  )
    ? "conflicted"
    : rows.length > 0 && rows.every((row) => row.state === "merged")
      ? "merged"
      : "partial";
  if (!dryRun && record !== undefined) {
    updateIntegrationRun(database, input.runId, { status, headOid }, nowMs());
    publishIntegration(context, record, status, headOid);
  }
  void mergedSomething;
  if (
    input.check === true &&
    !dryRun &&
    record !== undefined &&
    checkout !== undefined &&
    answers.some((row) => row.state === "merged")
  ) {
    const command = context.settings.integrateCheck?.(place.workspaceId);
    if (command === undefined) {
      warnings.push({
        code: "check_unconfigured",
        detail: "这个工作区没有配置检查命令（设置 collab.integrateChecks）。",
      });
    } else {
      const check = await runIntegrationCheck({
        command,
        cwd: checkout.absolute,
        headOid,
        now: () => nowDate(context),
        ...(input.checkTimeoutMs === undefined
          ? {}
          : { timeoutMs: input.checkTimeoutMs }),
      });
      updateIntegrationRun(database, input.runId, { check }, nowMs());
    }
  }
  const latest = integrationRun(database, input.runId);
  return {
    run: input.runId,
    branch,
    worktree: checkout?.relative ?? `${INTEGRATE_DIR}${slug}`,
    base: baseOid,
    head: headOid,
    status: dryRun ? (locked.existing?.status ?? "idle") : status,
    items: rows,
    check: latest?.check ?? null,
    warnings,
    carried: all.some((item) => item.expect?.worktree?.carried === true),
    dryRun,
  };
}

/* --------------------------------- 冲突交回 --------------------------------- */

function conflictBody(input: { readonly conflict: ConflictInfo }): string {
  const { conflict } = input;
  const files = conflict.files.map((file) => `- ${file}`).join("\n");
  return [
    `Integration conflict: your branch ${conflict.theirs.branch} @ ${shortOid(conflict.theirs.oid)} conflicts with the integration branch ${conflict.ours.branch} @ ${shortOid(conflict.ours.oid)} in:`,
    files,
    `Resolve it in your own checkout: run \`git merge ${conflict.ours.branch}\`, fix the conflicts, commit, then report again: armadra-hook canvas report --state ready --summary '<what you did>'.`,
    "Do not change the integration branch.",
  ].join("\n");
}

/**
 * 冲突交回成员（设计稿 §4.4）：把该项的交付标成未通过、行放回进行中、写一条进度
 * 报告，再往解决者的投递队列投一条说明。同一顶端只投一次（键里带顶端前 8 位）。
 */
function handBack(
  context: CollabContext,
  input: {
    readonly item: TaskRun;
    readonly integration: IntegrationRun;
    readonly conflict: ConflictInfo;
    readonly resolverId: string;
  },
): string {
  const database = context.database;
  const fresh = taskRun(database, input.item.taskId) ?? input.item;
  const delivery = fresh.delivery;
  if (delivery !== null) {
    const { unreported: _unreported, ...rest } = delivery;
    void _unreported;
    recordDelivery(database, fresh.taskId, { ...rest, accepted: false });
  }
  reopenDelivered(database, fresh.taskId);
  recordReport(database, fresh.taskId, {
    state: "progress",
    summary: "汇合冲突，已交回成员解决。",
    attention: undefined,
    nowMs: nowDate(context).getTime(),
  });
  publishTask(database, context.publish, fresh.taskId);

  const resolver = loadNode(database, input.resolverId);
  const coordinator = loadNode(database, input.integration.coordinatorNodeId);
  if (resolver === undefined || coordinator === undefined) return "no-resolver";
  const outcome = enqueue(database, {
    id: uuidV7(),
    workspaceId: resolver.workspaceId,
    sourceNodeId: coordinator.id,
    targetNodeId: resolver.id,
    origin: "integrate-conflict",
    messageKey:
      `integrate:${input.conflict.theirs.oid.slice(0, 8)}:${fresh.taskId}`.slice(
        0,
        128,
      ),
    body: conflictBody(input),
    hops: 0,
    trail: [],
    now: nowSeconds(context),
    state: "queued",
  });
  if (outcome.kind === "full") return "queue-full";
  context.nudge?.(resolver.id);
  return "queued";
}

/* ---------------------------------- 事件 ---------------------------------- */

function publishIntegration(
  context: CollabContext,
  record: IntegrationRun,
  status: IntegrationStatus,
  headOid: string,
): void {
  if (context.publish === undefined) return;
  const node = loadNode(context.database, record.coordinatorNodeId);
  if (node === undefined) return;
  context.publish(node.workspaceId, {
    type: "workflow.integration",
    runId: record.runId,
    boardId: node.boardId,
    status,
    headOid,
  });
}

/** 动词答复的一句话：逐项一行。 */
export function integrateMessage(answer: IntegrateAnswer): string {
  const lines = answer.items.map((item) => {
    if (item.state === "merged") {
      return `${item.id}：已合入${item.mergeOid === undefined ? "" : `（${shortOid(item.mergeOid)}）`}`;
    }
    if (item.state === "conflicted") {
      const where =
        item.resolver === undefined ? "" : `，已交给 ${item.resolver} 解决`;
      return `${item.id}：冲突（${(item.files ?? []).join("、")}）${where}`;
    }
    if (item.state === "skipped") return `${item.id}：跳过（${item.reason}）`;
    return `${item.id}：${answer.dryRun ? "可合入" : "等待"}`;
  });
  const check =
    answer.check === null
      ? ""
      : `检查：${answer.check.timedOut ? "超时" : `退出码 ${answer.check.exitCode}`}（${answer.check.durationMs} ms）`;
  const head =
    `运行 ${answer.run} 的集成分支 ${answer.branch}（${shortOid(answer.head)}）：${answer.status}。` +
    (answer.dryRun ? "只检查，没有合并。" : "未推送。");
  const carried = answer.carried
    ? "集成分支已包含派发时的未提交改动（快照提交），合回自己的分支之前先提交或暂存。"
    : "";
  return [
    head,
    ...lines,
    ...(check === "" ? [] : [check]),
    ...(carried === "" ? [] : [carried]),
  ].join("\n");
}
