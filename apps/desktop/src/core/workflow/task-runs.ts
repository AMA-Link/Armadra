import type { DatabaseSync } from "node:sqlite";
import type {
  AgentBlockReason,
  HelperMode,
  WorkItemDelivery,
  WorkItemExpect,
  WorkItemReportState,
  WorkItemStage,
} from "@armadra/shared";
import type { WorkspaceEvent } from "../bus";
import type { RouterReply } from "../collab/router-replies";

/**
 * `workflow_task_runs`：协调者的 `task(agent=…)` 经画布节点执行的记录（补全
 * 架构 §5.3）。这里只有存取；`wait` 动词与 runner 适配器由 G2-4 接上（契约
 * §15.5）。
 *
 * `task_id` 是幂等键：ama 崩溃重试同一个任务时，`start` 先查这里——已有一行且
 * 节点还在，就直接返回那个节点，不起第二个。
 */

export const TASK_RUN_STATUSES = [
  "running",
  "done",
  "failed",
  "stopped",
] as const;
export type TaskRunStatus = (typeof TASK_RUN_STATUSES)[number];

/** 来源（契约 §90.1）：`human` 是人在协调者终端里说的那一回合。 */
export const ITEM_ORIGIN_KINDS = [
  "human",
  "inbox",
  "schedule",
  "external",
] as const;
export interface WorkItemOrigin {
  readonly kind: (typeof ITEM_ORIGIN_KINDS)[number];
  readonly ref: string;
  readonly text?: string;
}

/** 授权：派发时写入，之后不可改。 */
export interface WorkItemMandate {
  readonly by: string;
  readonly basis: "asked" | "rule";
  readonly scope: string;
  readonly at: string;
}

export interface WorkItemReport {
  readonly state: WorkItemReportState;
  readonly summary: string;
  readonly at: string;
}

export interface WorkItemAttention {
  readonly question: string;
  readonly raisedAt: string;
}

export interface WorkItemHandback {
  readonly reason: string;
  readonly at: string;
}

/**
 * 工作项绑定的外部线程（契约 §103.1）。`pull` 是 PR：`repo` 是
 * `<主机>/<owner>/<名字>`（owner 可以是 GitLab 的多级子组），`own` 表示这个工作
 * 项自己开的 PR，`url` 是网页地址（只收 http(s)），`boundAt` 是绑定的毫秒时刻
 * （轮询游标的起点）。
 */
export interface PullThread {
  readonly kind: "pull";
  readonly repo: string;
  readonly number: number;
  readonly own: boolean;
  readonly url: string;
  readonly boundAt: number;
}

/**
 * 绑定的 issue（契约 §103.1，#830）：主动接单时绑上，只看不收尾，所以 `own`
 * 恒为 `false`。
 */
export interface IssueThread {
  readonly kind: "issue";
  readonly repo: string;
  readonly number: number;
  readonly own: false;
  readonly url: string;
  readonly boundAt: number;
}

export type Thread = PullThread | IssueThread;
export type ThreadKind = Thread["kind"];

/** 帮手的两种角色（契约 §140）：验证者只读快照，写者有自己的 worktree。 */
export const HELPER_ROLES = ["verifier", "writer"] as const;
export type HelperRole = (typeof HELPER_ROLES)[number];

/** 报告历史最多留多少条（含最近一次）。 */
export const MAX_REPORT_HISTORY = 20;
/** 标题上限（字）。 */
export const MAX_TITLE_CHARS = 80;

/** 一次就地换模型（迁移 0077，契约 §135）：`by` 是换的节点 id 或 `person`。 */
export interface ModelChange {
  readonly by: string;
  readonly from: string | null;
  readonly to: string;
  readonly reason: string | null;
  readonly at: string;
}

/** 模型变更最多留多少条（新的在后）。 */
export const MAX_MODEL_CHANGES = 10;

export interface TaskRun {
  readonly taskId: string;
  readonly coordinatorNodeId: string;
  readonly runnerId: string;
  readonly nodeId: string;
  readonly status: TaskRunStatus;
  readonly startedAt: number;
  readonly endedAt: number | null;
  readonly result: unknown;
  /** 工作项账本（迁移 0058）。旧行这些列是空的。 */
  readonly title: string | null;
  readonly origin: WorkItemOrigin | null;
  readonly mandate: WorkItemMandate | null;
  readonly report: WorkItemReport | null;
  readonly reports: readonly WorkItemReport[];
  readonly attention: WorkItemAttention | null;
  readonly handback: WorkItemHandback | null;
  /** 阶段函数结果的缓存；以 `itemStage()` 为准。 */
  readonly stage: string | null;
  /** 绑定的外部线程（迁移 0063）；没绑是空数组。 */
  readonly threads: readonly Thread[];
  /** 同一次并行派发共用的运行 id（迁移 0075）；单成员任务是 null。 */
  readonly runId: string | null;
  /** 派发时写下的交付要求、归属、基线与 worktree（迁移 0075，之后不改）。 */
  readonly expect: WorkItemExpect | null;
  /** 交付校验的结果（迁移 0075）；重试时清空。 */
  readonly delivery: WorkItemDelivery | null;
  /** 就地换模型的记录（迁移 0077），旧的在前；没换过是空数组。 */
  readonly modelChanges: readonly ModelChange[];
  /** 这次任务允许成员加的帮手上限（迁移 0080）；空行是 `off`。 */
  readonly helpers: HelperMode;
  /** 这一行是帮手时的角色（迁移 0080）；成员行是 null。 */
  readonly helperRole: HelperRole | null;
  /** 帮手行指向加它的成员的那一行。 */
  readonly parentTaskId: string | null;
  /** 这次运行的根协调者节点；成员行为 null（取它的协调者）。 */
  readonly rootNodeId: string | null;
  /** 层级：成员 1，帮手 2。 */
  readonly depth: number;
}

interface TaskRunRecord {
  task_id: string;
  coordinator_node_id: string;
  runner_id: string;
  node_id: string;
  status: string;
  started_at: number;
  ended_at: number | null;
  result_json: string | null;
  title: string | null;
  origin_json: string | null;
  mandate_json: string | null;
  report_json: string | null;
  reports_json: string | null;
  attention_json: string | null;
  handback_json: string | null;
  stage: string | null;
  threads: string | null;
  run_id: string | null;
  expect_json: string | null;
  delivery_json: string | null;
  model_changes_json: string | null;
  helpers: string | null;
  helper_role: string | null;
  parent_task_id: string | null;
  root_node_id: string | null;
  depth: number;
}

const COLUMNS =
  "task_id, coordinator_node_id, runner_id, node_id, status, started_at, ended_at, result_json, " +
  "title, origin_json, mandate_json, report_json, reports_json, attention_json, handback_json, stage, threads, " +
  "run_id, expect_json, delivery_json, model_changes_json, helpers, helper_role, parent_task_id, root_node_id, depth";

function parsed<T>(text: string | null): T | null {
  if (text === null) return null;
  try {
    const value = JSON.parse(text) as unknown;
    return value !== null && typeof value === "object" ? (value as T) : null;
  } catch {
    return null;
  }
}

function taskRunOf(row: TaskRunRecord): TaskRun {
  let result: unknown = null;
  if (row.result_json !== null) {
    try {
      result = JSON.parse(row.result_json) as unknown;
    } catch {
      result = null;
    }
  }
  return {
    taskId: row.task_id,
    coordinatorNodeId: row.coordinator_node_id,
    runnerId: row.runner_id,
    nodeId: row.node_id,
    status: row.status as TaskRunStatus,
    startedAt: Number(row.started_at),
    endedAt: row.ended_at === null ? null : Number(row.ended_at),
    result,
    title: row.title,
    origin: parsed<WorkItemOrigin>(row.origin_json),
    mandate: parsed<WorkItemMandate>(row.mandate_json),
    report: parsed<WorkItemReport>(row.report_json),
    reports: (() => {
      if (row.reports_json === null) return [];
      try {
        const list = JSON.parse(row.reports_json) as unknown;
        return Array.isArray(list) ? (list as WorkItemReport[]) : [];
      } catch {
        return [];
      }
    })(),
    attention: parsed<WorkItemAttention>(row.attention_json),
    handback: parsed<WorkItemHandback>(row.handback_json),
    stage: row.stage,
    threads: threadsOf(row.threads),
    runId: row.run_id,
    expect: parsed<WorkItemExpect>(row.expect_json),
    delivery: parsed<WorkItemDelivery>(row.delivery_json),
    modelChanges: modelChangesOf(row.model_changes_json),
    helpers:
      row.helpers === "verifier" || row.helpers === "any" ? row.helpers : "off",
    helperRole:
      row.helper_role === "verifier" || row.helper_role === "writer"
        ? row.helper_role
        : null,
    parentTaskId: row.parent_task_id,
    rootNodeId: row.root_node_id,
    depth: Number(row.depth) || 1,
  };
}

/** 库里的 `model_changes_json` 列 → 合格的记录（坏的元素丢掉）。 */
export function modelChangesOf(text: string | null): ModelChange[] {
  if (text === null) return [];
  let list: unknown;
  try {
    list = JSON.parse(text);
  } catch {
    return [];
  }
  if (!Array.isArray(list)) return [];
  const out: ModelChange[] = [];
  for (const value of list as Record<string, unknown>[]) {
    if (
      value !== null &&
      typeof value === "object" &&
      typeof value.by === "string" &&
      typeof value.to === "string" &&
      typeof value.at === "string"
    ) {
      out.push({
        by: value.by,
        from: typeof value.from === "string" ? value.from : null,
        to: value.to,
        reason: typeof value.reason === "string" ? value.reason : null,
        at: value.at,
      });
    }
  }
  return out;
}

/**
 * 给一个工作项记一次换模型（迁移 0077）。最多留 {@link MAX_MODEL_CHANGES} 条，
 * 超出丢最旧的。工作项不存在就什么也不做。
 */
export function recordModelChange(
  database: DatabaseSync,
  taskId: string,
  change: ModelChange,
): void {
  const run = taskRun(database, taskId);
  if (run === undefined) return;
  const next = [...run.modelChanges, change].slice(-MAX_MODEL_CHANGES);
  database
    .prepare(
      "UPDATE workflow_task_runs SET model_changes_json = ? WHERE task_id = ?",
    )
    .run(JSON.stringify(next), taskId);
}

/** 库里的 `threads` 列 → 合格的线程（坏的元素丢掉，不让一行坏数据拖垮读取）。 */
export function threadsOf(text: string | null): Thread[] {
  if (text === null) return [];
  let list: unknown;
  try {
    list = JSON.parse(text);
  } catch {
    return [];
  }
  if (!Array.isArray(list)) return [];
  const out: Thread[] = [];
  for (const value of list as Record<string, unknown>[]) {
    if (
      value !== null &&
      typeof value === "object" &&
      (value.kind === "pull" || value.kind === "issue") &&
      typeof value.repo === "string" &&
      value.repo !== "" &&
      typeof value.number === "number" &&
      Number.isSafeInteger(value.number) &&
      value.number > 0
    ) {
      const url = typeof value.url === "string" ? value.url : "";
      const boundAt = typeof value.boundAt === "number" ? value.boundAt : 0;
      // 不认识的种类在上面就丢了；issue 不收尾，`own` 恒为 false。
      out.push(
        value.kind === "issue"
          ? {
              kind: "issue",
              repo: value.repo,
              number: value.number,
              own: false,
              url,
              boundAt,
            }
          : {
              kind: "pull",
              repo: value.repo,
              number: value.number,
              own: value.own === true,
              url,
              boundAt,
            },
      );
    }
  }
  return out;
}

/**
 * 记一次 `start`。同一个 `taskId` 已经有一行就原样答回去（`inserted: false`），
 * 调用方据此判断节点还在不在、要不要复用。
 */
export function recordTaskStart(
  database: DatabaseSync,
  task: {
    readonly taskId: string;
    readonly coordinatorNodeId: string;
    readonly runnerId: string;
    readonly nodeId: string;
    readonly now: number;
    /**
     * 第一条任务的正文（`--task`）。记在 `result_json.task`：分派抽屉的「重试」
     * 要把它再投一次（G5-09）；结束时写进的 `text` / `reason` 与它并存。
     */
    readonly task?: string | undefined;
    /** 标题（派发时给出，截到 {@link MAX_TITLE_CHARS} 字）。 */
    readonly title?: string | undefined;
    /** 来源；缺省是人在协调者终端里说的那一回合，原文是任务正文。 */
    readonly origin?: WorkItemOrigin | undefined;
    /**
     * 授权；缺省是 `asked / dispatch`（人让协调者派的）。主动接单写
     * `basis: "rule"`（契约 §104.5）。
     */
    readonly mandate?: Omit<WorkItemMandate, "at"> | undefined;
    /** 同一次并行派发共用的运行 id（迁移 0075）。 */
    readonly runId?: string | undefined;
    /** 交付要求、归属、基线与 worktree（迁移 0075）；派发时一次写入。 */
    readonly expect?: WorkItemExpect | undefined;
    /** 这次任务允许成员加的帮手上限（迁移 0080，之后不改）。 */
    readonly helpers?: HelperMode | undefined;
    /** 这次运行的根协调者节点（迁移 0080）；成员行记派发它的节点。 */
    readonly rootNodeId?: string | undefined;
    /** 帮手行：角色、加它的成员的行与层级（迁移 0080）。 */
    readonly helper?:
      | {
          readonly role: HelperRole;
          readonly parentTaskId: string;
          readonly depth: number;
        }
      | undefined;
  },
): { readonly inserted: boolean; readonly run: TaskRun } {
  const title = oneLine(task.title);
  const origin: WorkItemOrigin = task.origin ?? {
    kind: "human",
    ref: task.coordinatorNodeId,
    ...(task.task === undefined ? {} : { text: task.task }),
  };
  // 授权派发时写入，之后没有任何一条语句改它。
  const mandate: WorkItemMandate = {
    by: task.mandate?.by ?? task.coordinatorNodeId,
    basis: task.mandate?.basis ?? "asked",
    scope: task.mandate?.scope ?? "dispatch",
    at: new Date(task.now).toISOString(),
  };
  const changes = database
    .prepare(
      "INSERT OR IGNORE INTO workflow_task_runs (task_id, coordinator_node_id, runner_id, node_id, " +
        "status, started_at, ended_at, result_json, title, origin_json, mandate_json, run_id, expect_json, " +
        "helpers, helper_role, parent_task_id, root_node_id, depth) " +
        "VALUES (?, ?, ?, ?, 'running', ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .run(
      task.taskId,
      task.coordinatorNodeId,
      task.runnerId,
      task.nodeId,
      task.now,
      task.task === undefined ? null : JSON.stringify({ task: task.task }),
      title ?? null,
      JSON.stringify(origin),
      JSON.stringify(mandate),
      task.runId ?? null,
      task.expect === undefined ? null : JSON.stringify(task.expect),
      task.helpers === undefined || task.helpers === "off"
        ? null
        : task.helpers,
      task.helper?.role ?? null,
      task.helper?.parentTaskId ?? null,
      task.rootNodeId ?? null,
      task.helper?.depth ?? 1,
    );
  return {
    inserted: Number(changes.changes) > 0,
    run: taskRun(database, task.taskId) as TaskRun,
  };
}

/** 一行标题：折掉换行与多余空白，截到上限；空的当没有。 */
export function oneLine(
  text: string | undefined,
  limit = MAX_TITLE_CHARS,
): string | undefined {
  if (text === undefined) return undefined;
  const folded = text.replace(/\s+/g, " ").trim();
  if (folded === "") return undefined;
  return [...folded].slice(0, limit).join("");
}

export function taskRun(
  database: DatabaseSync,
  taskId: string,
): TaskRun | undefined {
  const row = database
    .prepare(`SELECT ${COLUMNS} FROM workflow_task_runs WHERE task_id = ?`)
    .get(taskId) as TaskRunRecord | undefined;
  return row === undefined ? undefined : taskRunOf(row);
}

/**
 * 同一次运行里的工作项（迁移 0075），新的在前。`runningOnly` 时只要还在跑的：
 * 归属重叠只和还在干活的成员比。
 */
export function runItems(
  database: DatabaseSync,
  runId: string,
  runningOnly = false,
): TaskRun[] {
  const rows = database
    .prepare(
      `SELECT ${COLUMNS} FROM workflow_task_runs WHERE run_id = ?` +
        (runningOnly ? " AND status = 'running'" : "") +
        " ORDER BY started_at DESC",
    )
    .all(runId) as unknown as TaskRunRecord[];
  return rows.map(taskRunOf);
}

/** 任务行里记着的第一条任务正文；没带 `--task` 起的任务没有。 */
export function taskPrompt(run: TaskRun): string | undefined {
  const result = run.result;
  if (result === null || typeof result !== "object") return undefined;
  const task = (result as { task?: unknown }).task;
  return typeof task === "string" && task !== "" ? task : undefined;
}

/** 只留下任务正文的 `result_json`（重开一次时用）。 */
function promptOnly(run: TaskRun | undefined): string | null {
  const task = run === undefined ? undefined : taskPrompt(run);
  return task === undefined ? null : JSON.stringify({ task });
}

/**
 * 重试时节点已经不在了：换成新起的那个节点，状态回到 `running`。重新开始一次，
 * 上一次的最近报告与待决问题作废（报告历史、授权、来源留着）。
 */
export function rebindTask(
  database: DatabaseSync,
  taskId: string,
  nodeId: string,
  now: number,
): void {
  database
    .prepare(
      "UPDATE workflow_task_runs SET node_id = ?, status = 'running', started_at = ?, " +
        "ended_at = NULL, result_json = ?, report_json = NULL, attention_json = NULL, " +
        "delivery_json = NULL WHERE task_id = ?",
    )
    .run(nodeId, now, promptOnly(taskRun(database, taskId)), taskId);
}

/**
 * 人从分派抽屉点「重试」：已结束的任务回到 `running`、重新计时，节点不变。
 * 只有 `failed` / `stopped` 的才改，答有没有改到。
 */
export function reopenTask(
  database: DatabaseSync,
  taskId: string,
  now: number,
): boolean {
  const changes = database
    .prepare(
      "UPDATE workflow_task_runs SET status = 'running', started_at = ?, ended_at = NULL, " +
        "result_json = ?, report_json = NULL, attention_json = NULL, delivery_json = NULL " +
        "WHERE task_id = ? AND status IN ('failed','stopped')",
    )
    .run(now, promptOnly(taskRun(database, taskId)), taskId);
  return Number(changes.changes) > 0;
}

/**
 * 一个节点名下还在跑的帮手行（它是这些行的协调者，行上有 `helper_role`）。
 */
export function runningHelpersOf(
  database: DatabaseSync,
  memberNodeId: string,
): TaskRun[] {
  const rows = database
    .prepare(
      `SELECT ${COLUMNS} FROM workflow_task_runs WHERE coordinator_node_id = ? ` +
        "AND helper_role IS NOT NULL AND status = 'running' ORDER BY started_at, rowid",
    )
    .all(memberNodeId) as unknown as TaskRunRecord[];
  return rows.map(taskRunOf);
}

/**
 * 一次运行里同时在跑的成员数（含帮手）：根协调者派出的成员行与它们的帮手行。
 * 旧行没有 `root_node_id`，按协调者算。
 */
export function runningUnderRoot(
  database: DatabaseSync,
  rootNodeId: string,
): number {
  const row = database
    .prepare(
      "SELECT COUNT(*) AS n FROM workflow_task_runs WHERE status = 'running' AND " +
        "(root_node_id = ? OR (root_node_id IS NULL AND helper_role IS NULL AND coordinator_node_id = ?))",
    )
    .get(rootNodeId, rootNodeId) as { n: number };
  return Number(row.n);
}

/** 根协调者看得到的帮手行（帮手行的 `root_node_id` 是它）。 */
export function helperRowsOfRoot(
  database: DatabaseSync,
  rootNodeId: string,
): TaskRun[] {
  const rows = database
    .prepare(
      `SELECT ${COLUMNS} FROM workflow_task_runs WHERE root_node_id = ? AND helper_role IS NOT NULL ` +
        "ORDER BY started_at DESC, rowid DESC",
    )
    .all(rootNodeId) as unknown as TaskRunRecord[];
  return rows.map(taskRunOf);
}

/** 刚被连带停掉、等着打断节点的帮手行；{@link takeStoppedHelpers} 取走。 */
const stoppedHelpers: TaskRun[] = [];

/** 取走（并清空）刚被连带停掉的帮手行：调用方打断它们的节点。 */
export function takeStoppedHelpers(): TaskRun[] {
  return stoppedHelpers.splice(0, stoppedHelpers.length);
}

/**
 * 成员的行结束时，它名下还在跑的帮手行一并落 `stopped`（`result.result =
 * "parent_ended"`，契约 §140）。答被停的行，调用方据此打断它们的节点。
 */
export function stopHelpersOf(
  database: DatabaseSync,
  parentTaskId: string,
  now: number,
): TaskRun[] {
  const rows = database
    .prepare(
      `SELECT ${COLUMNS} FROM workflow_task_runs WHERE parent_task_id = ? AND status = 'running'`,
    )
    .all(parentTaskId) as unknown as TaskRunRecord[];
  const stopped: TaskRun[] = [];
  for (const row of rows) {
    const changes = database
      .prepare(
        "UPDATE workflow_task_runs SET status = 'stopped', ended_at = ?, result_json = ? " +
          "WHERE task_id = ? AND status = 'running'",
      )
      .run(now, JSON.stringify({ result: "parent_ended" }), row.task_id);
    if (Number(changes.changes) > 0) stopped.push(taskRunOf(row));
  }
  return stopped;
}

/**
 * 工作流步骤被验证退回、重新交付（契约 §142）：回到 `running`、重新计时，清掉
 * 最近报告、待决问题与交付结果，`expect_json` 不动——新一轮必须重新提交并报告。
 * 报告历史留着。不管行此刻是什么状态都改（来源步骤的工作项已经 `done`）。
 */
export function reopenRound(
  database: DatabaseSync,
  taskId: string,
  now: number,
): boolean {
  const changes = database
    .prepare(
      "UPDATE workflow_task_runs SET status = 'running', started_at = ?, ended_at = NULL, " +
        "result_json = ?, report_json = NULL, attention_json = NULL, delivery_json = NULL " +
        "WHERE task_id = ?",
    )
    .run(now, promptOnly(taskRun(database, taskId)), taskId);
  return Number(changes.changes) > 0;
}

/**
 * 任务行落到终态时通知谁（交付产物的回收，Armadra#1141）。一个进程一个听者，没有
 * 就不通知；听者自己异步干活，不拖结束这一步。
 */
let terminalListener: ((taskId: string) => void) | undefined;

export function setTaskTerminalListener(
  listener: ((taskId: string) => void) | undefined,
): void {
  terminalListener = listener;
}

/**
 * 协调者节点被删（画布保存丢掉了它）后，它名下的工作项在账里还在，但已经没有
 * 协调者可连：回收器据此即时清掉这些工作项的派发基线 ref（Armadra#1141）。
 */
let orphanedListener:
  ((workspaceId: string, taskIds: readonly string[]) => void) | undefined;

export function setWorkItemsOrphanedListener(
  listener:
    ((workspaceId: string, taskIds: readonly string[]) => void) | undefined,
): void {
  orphanedListener = listener;
}

/** 这些节点作为协调者派出去的工作项 id（删节点之前取）。 */
export function taskIdsOfCoordinators(
  database: DatabaseSync,
  nodeIds: readonly string[],
): string[] {
  if (nodeIds.length === 0) return [];
  const list = nodeIds.map(() => "?").join(",");
  return (
    database
      .prepare(
        `SELECT task_id FROM workflow_task_runs WHERE coordinator_node_id IN (${list})`,
      )
      .all(...nodeIds) as { task_id: string }[]
  ).map((row) => row.task_id);
}

export function notifyWorkItemsOrphaned(
  workspaceId: string,
  taskIds: readonly string[],
): void {
  if (taskIds.length === 0) return;
  try {
    orphanedListener?.(workspaceId, taskIds);
  } catch {
    // 回收是尽力而为，不影响画布保存。
  }
}

function notifyTerminal(taskId: string): void {
  try {
    terminalListener?.(taskId);
  } catch {
    // 回收是尽力而为，不影响任务结束。
  }
}

/** 结束一次任务。只有还在 `running` 的才改，答有没有改到。 */
export function finishTask(
  database: DatabaseSync,
  taskId: string,
  status: Exclude<TaskRunStatus, "running">,
  result: unknown,
  now: number,
): boolean {
  // 起任务时记下的正文（`task`）留着：结束写的是 `text` / `reason`，两者并存。
  const previous = taskRun(database, taskId);
  const task = previous === undefined ? undefined : taskPrompt(previous);
  const merged =
    task === undefined
      ? result
      : result !== null && typeof result === "object" && !Array.isArray(result)
        ? { ...(result as Record<string, unknown>), task }
        : { task };
  const changes = database
    .prepare(
      "UPDATE workflow_task_runs SET status = ?, ended_at = ?, result_json = ? " +
        "WHERE task_id = ? AND status = 'running'",
    )
    .run(
      status,
      now,
      merged === undefined || merged === null ? null : JSON.stringify(merged),
      taskId,
    );
  const done = Number(changes.changes) > 0;
  // 成员结束：它名下的帮手一并停（契约 §140）。
  if (done) {
    const stopped = stopHelpersOf(database, taskId, now);
    stoppedHelpers.push(...stopped);
    notifyTerminal(taskId);
    for (const row of stopped) notifyTerminal(row.taskId);
  }
  return done;
}

export function taskRunsFor(
  database: DatabaseSync,
  coordinatorNodeId: string,
): TaskRun[] {
  const rows = database
    .prepare(
      `SELECT ${COLUMNS} FROM workflow_task_runs WHERE coordinator_node_id = ? ORDER BY started_at DESC`,
    )
    .all(coordinatorNodeId) as unknown as TaskRunRecord[];
  return rows.map(taskRunOf);
}

/**
 * 一块画板上的任务行（分派抽屉，契约 §15.7）：协调者节点在这块板上的。新的在
 * 前，最多 `limit` 行。
 */
export function taskRunsForBoard(
  database: DatabaseSync,
  boardId: string,
  limit = 200,
): TaskRun[] {
  const rows = database
    .prepare(
      `SELECT ${COLUMNS} FROM workflow_task_runs WHERE coordinator_node_id IN ` +
        "(SELECT id FROM nodes WHERE board_id = ?) ORDER BY started_at DESC LIMIT ?",
    )
    .all(boardId, limit) as unknown as TaskRunRecord[];
  return rows.map(taskRunOf);
}

/** 任务行里的汇合状态（契约 §138）：该工作项在 `integration_items` 里的那一行。 */
export interface TaskIntegration {
  readonly runId: string;
  readonly branch: string;
  readonly state: "pending" | "merged" | "conflicted" | "skipped";
  readonly reason?: string;
  readonly mergeOid?: string;
}

/**
 * 页面看到的一行（契约 §15.7）。不带任务正文与成员的结果正文：抽屉只要状态、
 * 时刻与「能不能重试」，正文留在库里。
 */
export function taskRowJson(
  run: TaskRun,
  stage: WorkItemStage,
  reply: RouterReply | null = null,
  /** 成员此刻停在额度 / 限流 / 未登录上（§134）；没有就不带这个字段。 */
  blockReason: AgentBlockReason | null = null,
  /** 注意事项分类与来源编号（§139）；不带就没有 `triage` 字段。 */
  triage: { class: string; sourceRef: string | null } | null = null,
  /** 这个工作项在汇合里的那一行（契约 §138）；没进过汇合就不带这个字段。 */
  integration: TaskIntegration | null = null,
): Record<string, unknown> {
  const result = run.result as { reason?: unknown } | null;
  const reason =
    result !== null &&
    typeof result === "object" &&
    typeof result.reason === "string"
      ? result.reason
      : null;
  return {
    taskId: run.taskId,
    coordinatorNodeId: run.coordinatorNodeId,
    runnerId: run.runnerId,
    nodeId: run.nodeId,
    status: run.status,
    startedAt: new Date(run.startedAt).toISOString(),
    endedAt: run.endedAt === null ? null : new Date(run.endedAt).toISOString(),
    reason,
    retryable:
      (run.status === "failed" || run.status === "stopped") &&
      taskPrompt(run) !== undefined,
    title: run.title,
    stage,
    ...(blockReason === null ? {} : { blockReason }),
    ...(triage === null ? {} : { triage }),
    report: run.report,
    attention: run.attention,
    pulls: run.threads
      .filter((thread) => thread.kind === "pull")
      .map((thread) => ({
        repo: thread.repo,
        number: thread.number,
        own: thread.own,
        url: thread.url,
      })),
    reply:
      reply === null
        ? null
        : {
            purpose: reply.purpose,
            text: reply.text,
            at: new Date(reply.createdAt).toISOString(),
            read: reply.readAt !== null,
          },
    runId: run.runId,
    expect: run.expect,
    delivery: run.delivery,
    ...(integration === null ? {} : { integration }),
    ...(run.modelChanges.length === 0
      ? {}
      : { modelChanges: run.modelChanges }),
    ...(run.helperRole === null
      ? run.helpers === "off"
        ? {}
        : { helpers: run.helpers }
      : {
          helper: {
            role: run.helperRole,
            parentTaskId: run.parentTaskId,
            depth: run.depth,
          },
        }),
  };
}

/**
 * 汇合冲突交回成员时把行放回进行中（设计稿 §4.4）：只有已 `done` 的才动，只改
 * `status` 与 `ended_at`，结果与报告不碰。已经在跑或已失败的原样不动。
 */
export function reopenDelivered(
  database: DatabaseSync,
  taskId: string,
): TaskRun | undefined {
  database
    .prepare(
      "UPDATE workflow_task_runs SET status = 'running', ended_at = NULL " +
        "WHERE task_id = ? AND status = 'done'",
    )
    .run(taskId);
  return taskRun(database, taskId);
}

export function taskRunJson(run: TaskRun): Record<string, unknown> {
  return {
    taskId: run.taskId,
    coordinatorNodeId: run.coordinatorNodeId,
    runnerId: run.runnerId,
    nodeId: run.nodeId,
    status: run.status,
    startedAt: new Date(run.startedAt).toISOString(),
    endedAt: run.endedAt === null ? null : new Date(run.endedAt).toISOString(),
    result: run.result ?? null,
  };
}

/**
 * 任务行换了状态时推的那一帧（契约 §15.4 的 `workflow.task`）：分派抽屉据此重读
 * §15.7，帧里不带任务正文与结果。协调者节点已经不在（拿不到画板与工作空间）
 * 时答 `undefined`，不推。
 */
export function taskEvent(
  database: DatabaseSync,
  taskId: string,
):
  | {
      readonly workspaceId: string;
      readonly event: {
        readonly type: "workflow.task";
        readonly taskId: string;
        readonly boardId: string;
        readonly coordinatorNodeId: string;
        readonly nodeId: string;
        readonly status: TaskRunStatus;
      };
    }
  | undefined {
  const run = taskRun(database, taskId);
  if (run === undefined) return undefined;
  const place = database
    .prepare(
      "SELECT n.board_id AS board_id, b.workspace_id AS workspace_id " +
        "FROM nodes n JOIN boards b ON b.id = n.board_id WHERE n.id = ?",
    )
    .get(run.coordinatorNodeId) as
    { board_id?: unknown; workspace_id?: unknown } | undefined;
  if (
    typeof place?.board_id !== "string" ||
    typeof place.workspace_id !== "string"
  ) {
    return undefined;
  }
  return {
    workspaceId: place.workspace_id,
    event: {
      type: "workflow.task",
      taskId: run.taskId,
      boardId: place.board_id,
      coordinatorNodeId: run.coordinatorNodeId,
      nodeId: run.nodeId,
      status: run.status,
    },
  };
}

/** 有地方发就发一帧 {@link taskEvent}。 */
export function publishTask(
  database: DatabaseSync,
  publish: ((workspaceId: string, event: WorkspaceEvent) => void) | undefined,
  taskId: string,
): void {
  if (publish === undefined) return;
  const frame = taskEvent(database, taskId);
  if (frame !== undefined) publish(frame.workspaceId, frame.event);
}

/** 还在 `running` 的任务行（`task-watch.ts` 盯的那些），最早的在前。 */
export function runningTaskRuns(
  database: DatabaseSync,
  limit = 200,
): TaskRun[] {
  const rows = database
    .prepare(
      `SELECT ${COLUMNS} FROM workflow_task_runs WHERE status = 'running' ORDER BY started_at LIMIT ?`,
    )
    .all(limit) as unknown as TaskRunRecord[];
  return rows.map(taskRunOf);
}
