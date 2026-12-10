import {
  type AgentBlockReason,
  type AgentStallKind,
  type AgentState,
  type AttentionClass,
  type CanvasEdge,
  type CanvasNode,
  type WorkItemDelivery,
  type WorkItemStage,
  attentionClass,
  attentionRank,
} from "@armadra/shared";

import type { StatusTone } from "@/ui/status-pill";
import {
  INTAKE_PAGE_SIZE,
  type IntakeSource,
  type SaveSourceInput,
  type DispatchTask,
  type IntegrationRun,
  type ModelChange,
} from "./api";

/**
 * 分派抽屉的数据（设计系统 §5.4）：一个协调者、它分派出去的成员、汇总便签。
 *
 * 纯函数，输入是三份已有的数据——画布文档（节点与边）、`workflow_task_runs`
 * 的任务行（契约 §15.7）、Agent 状态（与 `AgentActivityNode` 同一份 hook
 * 流）——不另造状态。
 *
 *   * 成员 = 这个协调者的任务行（同一个节点只取最新一行）∪ 它经 `supervises`
 *     线驱动、但没有任务行的终端节点（`canvas_team` 建的）。节点已经不在画布
 *     上的任务不列。
 *   * 汇总 = 来源是这个协调者（输出到画板）或与它连着线的便签。
 */

export interface DispatchStatus {
  readonly tone: StatusTone;
  /** i18n 键。 */
  readonly label: string;
}

/**
 * 交付校验徽标的状态；`unreported`（已升级）优先于其余（成员两次结束都没有报告），
 * `reminded`（core 已提醒一次、还在等补报）次之。
 */
export type DeliveryState =
  "passed" | "rejected" | "declared" | "unverified" | "reminded" | "unreported";

/** 成员行下面一排徽标与展开内容的数据（契约 #1120 / #1121）。 */
export interface MemberDelivery {
  /** 成员自己的 worktree 分支；没有为 `null`。 */
  readonly branch: string | null;
  readonly state: DeliveryState | null;
  /** 提醒的时刻（`state` 为 `reminded` 时有）。 */
  readonly remindedAt: string | null;
  /** 被拒的次数。 */
  readonly attempts: number;
  readonly checks: WorkItemDelivery["checks"];
  readonly warnings: WorkItemDelivery["warnings"];
  /** 在汇合里的状态（契约 §138）；没进过汇合为 `null`。 */
  readonly integration: {
    readonly runId: string;
    readonly state: "pending" | "merged" | "conflicted" | "skipped";
    readonly reason?: string;
  } | null;
  /** 校验是否通过；没有校验结果为 `null`。 */
  readonly accepted: boolean | null;
  /** 成员自己声明的失败或阻塞（交付里的 `declared`）。 */
  readonly declared: "failed" | "blocked" | null;
  /** 通过时的提交。 */
  readonly headOid: string | null;
}

/** 一次换模型：`by` 换成人话（`null` 是人自己，否则是节点名）。 */
export interface MemberModelChange extends Omit<ModelChange, "by"> {
  readonly by: string | null;
}

export interface DispatchMember {
  /** 注意事项的类（契约 §139）与来源编号；抽屉按类排序。 */
  readonly attention: AttentionClass;
  readonly sourceRef: string | null;
  /** 最近一条报告与待决问题：点来源编号展开的内容。 */
  readonly report: DispatchTask["report"];
  readonly question: string | null;
  readonly nodeId: string;
  /** 帮手行：加它的成员的节点 id（缩进挂在那一行下面）；成员行没有（契约 §140）。 */
  readonly helperOf?: string;
  /** 帮手的角色（契约 §140）；成员行没有。 */
  readonly helperRole?: "verifier" | "writer";
  readonly title: string;
  readonly agentId: string;
  readonly status: DispatchStatus;
  /** 耗时（毫秒）；没有任务行时为 `null`。 */
  readonly elapsedMs: number | null;
  readonly taskId: string | null;
  readonly retryable: boolean;
  /** 由事实推出的阶段（契约 §90）；没有任务行时为 `null`。 */
  readonly stage: WorkItemStage | null;
  /** 进展看门狗的标记（契约 §91）；没有标记省略。 */
  readonly stalled?: AgentStallKind;
  /** 成员此刻停在额度 / 限流 / 未登录上（契约 §134）；没有就省略。 */
  readonly blockReason?: AgentBlockReason;
  /** 协调者说的最新一句话（契约 §101）；没有为 `null`。 */
  readonly reply: DispatchTask["reply"];
  /** 绑定的 PR（契约 §103）；没有为空数组。 */
  readonly pulls: DispatchTask["pulls"];
  /** 分支与交付校验；老行（没有 `expect` 与 `delivery`）为 `null`。 */
  readonly delivery: MemberDelivery | null;
  /** 就地换模型的记录（契约 §135），旧的在前；没换过为空数组。 */
  readonly modelChanges: readonly MemberModelChange[];
  /** 任务行自己的状态；没有任务行为 `null`（流程图的状态归一用）。 */
  readonly taskStatus: DispatchTask["status"] | null;
  /** Agent 状态确为 `working`（流程图只认这一条证据画「进行中」）。 */
  readonly working: boolean;
  /** 开始与结束的时刻（毫秒）；没有任务行或未结束为 `null`。 */
  readonly startedAt: number | null;
  readonly endedAt: number | null;
}

export interface DispatchSummary {
  readonly nodeId: string;
  readonly title: string;
}

export interface DispatchModel {
  readonly lead: {
    readonly nodeId: string;
    readonly title: string;
    readonly agentId: string;
    readonly status: DispatchStatus | null;
  } | null;
  readonly members: readonly DispatchMember[];
  readonly summaries: readonly DispatchSummary[];
  /** 这个协调者派出的各次运行的汇合记录（契约 §138.5）。 */
  readonly integrations: readonly DispatchIntegration[];
}

/** 一次运行的汇合摘要：集成分支 @ 短 oid、已合 n / m、检查结果。 */
export interface DispatchIntegration {
  readonly runId: string;
  readonly branch: string;
  readonly head: string;
  readonly status: "idle" | "merged" | "partial" | "conflicted";
  readonly merged: number;
  readonly total: number;
  readonly check: "passed" | "failed" | "timeout" | null;
}

export interface DispatchInput {
  readonly coordinatorId: string | null;
  readonly nodes: readonly CanvasNode[];
  readonly edges: readonly CanvasEdge[];
  readonly tasks: readonly DispatchTask[];
  readonly integrations?: readonly IntegrationRun[];
  readonly states: Readonly<Record<string, AgentState | undefined>>;
  /** 看门狗的标记，按节点 id；没有的节点省略。 */
  readonly stalled?: Readonly<Record<string, AgentStallKind | undefined>>;
  /** 状态行上的限流原因（契约 §134），按节点 id；任务行没带时用它。 */
  readonly limits?: Readonly<Record<string, AgentBlockReason | undefined>>;
  readonly now: number;
}

const STATUS = {
  working: { tone: "working", label: "coordinator.status.working" },
  attention: { tone: "attention", label: "coordinator.status.attention" },
  done: { tone: "done", label: "coordinator.status.done" },
  failed: { tone: "failed", label: "coordinator.status.failed" },
  stopped: { tone: "paused", label: "coordinator.status.stopped" },
  idle: { tone: "idle", label: "coordinator.status.idle" },
} as const satisfies Record<string, DispatchStatus>;

/**
 * 阶段 → 状态（契约 §90.2）。`working` 与 `idle` 沿用原有的文案；`person/*` 与
 * 排队是账本新增的几种。
 */
export const STAGE_STATUS: Readonly<Record<WorkItemStage, DispatchStatus>> = {
  "person/delivery": { tone: "failed", label: "coordinator.stage.delivery" },
  "person/answer": { tone: "attention", label: "coordinator.stage.answer" },
  "person/review": { tone: "attention", label: "coordinator.stage.review" },
  "person/blocked": { tone: "attention", label: "coordinator.stage.blocked" },
  "person/failed": { tone: "failed", label: "coordinator.stage.failed" },
  "working/queued": { tone: "queued", label: "coordinator.stage.queued" },
  idle: STATUS.idle,
  working: STATUS.working,
  done: STATUS.done,
};

/** 要人处理的阶段排在前面。 */
export function isPersonStage(stage: WorkItemStage | null): boolean {
  return stage !== null && stage.startsWith("person/");
}

function agentOf(node: CanvasNode): string {
  return node.data.kind === "terminal" ? (node.data.agent?.id ?? "") : "";
}

/** 只看 Agent 状态：没有任务行的成员与协调者自己。 */
function liveStatus(state: AgentState | undefined): DispatchStatus {
  if (state === "working") return STATUS.working;
  if (state === "blocked" || state === "waiting") return STATUS.attention;
  return STATUS.idle;
}

/** 任务行为主，`running` 时再细分「需要你」。 */
function taskStatus(
  task: DispatchTask,
  state: AgentState | undefined,
): DispatchStatus {
  switch (task.status) {
    case "done":
      return STATUS.done;
    case "failed":
      return STATUS.failed;
    case "stopped":
      return STATUS.stopped;
    default:
      return state === "blocked" || state === "waiting"
        ? STATUS.attention
        : STATUS.working;
  }
}

/**
 * 一行任务的状态：要人处理的阶段永远优先；运行中的行再按阶段细分（排队、空
 * 闲），阶段是 `working` 或没有阶段时仍看 Agent 状态；已结束的行照任务行。
 */
function memberStatus(
  task: DispatchTask,
  state: AgentState | undefined,
): DispatchStatus {
  const stage = task.stage;
  if (stage !== null) {
    if (isPersonStage(stage)) return STAGE_STATUS[stage];
    if (task.status === "running" && stage !== "working") {
      return STAGE_STATUS[stage];
    }
  }
  return taskStatus(task, state);
}

export function deliveryOf(task: DispatchTask): MemberDelivery | null {
  const expect = task.expect ?? null;
  const delivery = task.delivery ?? null;
  const branch =
    expect?.worktree?.own === true && expect.branch ? expect.branch : null;
  const integration =
    task.integration === undefined
      ? null
      : {
          runId: task.integration.runId,
          state: task.integration.state,
          ...(task.integration.reason === undefined
            ? {}
            : { reason: task.integration.reason }),
        };
  if (delivery === null) {
    return branch === null
      ? null
      : {
          branch,
          state: null,
          remindedAt: null,
          attempts: 0,
          checks: [],
          warnings: [],
          integration,
          accepted: null,
          declared: null,
          headOid: null,
        };
  }
  const { checks, warnings } = delivery;
  let state: DeliveryState | null = null;
  if (delivery.unreported?.escalatedAt !== undefined) state = "unreported";
  else if (delivery.unreported !== undefined) state = "reminded";
  else if (delivery.accepted) {
    if (checks.length > 0) {
      state = checks.every((check) => check.status === "skipped")
        ? "unverified"
        : "passed";
    }
  } else state = delivery.declared !== undefined ? "declared" : "rejected";
  return {
    branch,
    state,
    remindedAt:
      state === "reminded" ? (delivery.unreported?.remindedAt ?? null) : null,
    attempts: delivery.attempts,
    checks,
    warnings,
    integration,
    accepted: delivery.accepted,
    declared: delivery.declared ?? null,
    headOid: delivery.headOid,
  };
}

/** `person` 是人；其余是节点 id，认得出节点就用节点名，认不出原样给。 */
function changesOf(
  task: DispatchTask,
  byId: ReadonlyMap<string, CanvasNode>,
): MemberModelChange[] {
  return task.modelChanges.map((change) => ({
    ...change,
    by:
      change.by === "person"
        ? null
        : byId.get(change.by)?.title.trim() || change.by,
  }));
}

function elapsed(task: DispatchTask, now: number): number | null {
  const start = Date.parse(task.startedAt);
  if (!Number.isFinite(start)) return null;
  const end = task.endedAt === null ? now : Date.parse(task.endedAt);
  return Number.isFinite(end) ? Math.max(0, end - start) : null;
}

const stamp = (iso: string | null): number | null => {
  if (iso === null) return null;
  const value = Date.parse(iso);
  return Number.isFinite(value) ? value : null;
};

function stickyTitle(node: CanvasNode): string {
  if (node.title.trim() !== "") return node.title;
  const content = node.data.kind === "sticky" ? node.data.content : "";
  return (
    content
      .split("\n")
      .find((line) => line.trim() !== "")
      ?.trim() ?? ""
  );
}

/** 这个协调者派出的运行的汇合摘要，新的在前。 */
function integrationsOf(
  runs: readonly IntegrationRun[],
  mine: ReadonlySet<string>,
): DispatchIntegration[] {
  return runs
    .filter((run) => mine.has(run.runId))
    .map((run) => ({
      runId: run.runId,
      branch: run.branch,
      head: run.headOid.slice(0, 7),
      status: run.status,
      merged: run.items.filter((item) => item.state === "merged").length,
      total: run.items.length,
      check:
        run.check === null
          ? null
          : run.check.timedOut
            ? "timeout"
            : run.check.exitCode === 0
              ? "passed"
              : "failed",
    }));
}

export function buildDispatch(input: DispatchInput): DispatchModel {
  const { coordinatorId, nodes, edges, tasks, states, now } = input;
  const marks = input.stalled ?? {};
  const limits = input.limits ?? {};
  /** 只在还在做的行上画标记：结束的任务行不再说「停滞」。 */
  const markOf = (nodeId: string, status: DispatchStatus) => {
    const stalled = marks[nodeId];
    return stalled === undefined ||
      status.tone === "done" ||
      status.tone === "failed" ||
      status.tone === "paused"
      ? {}
      : { stalled };
  };
  /** 结束的任务行不再说「额度用尽」，与标记同一条规矩。 */
  const limitOf = (
    reason: AgentBlockReason | undefined,
    status: DispatchStatus,
  ) =>
    reason === undefined ||
    status.tone === "done" ||
    status.tone === "failed" ||
    status.tone === "paused"
      ? {}
      : { blockReason: reason };
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const leadNode = coordinatorId ? byId.get(coordinatorId) : undefined;
  if (!coordinatorId || !leadNode) {
    return { lead: null, members: [], summaries: [], integrations: [] };
  }

  const members: DispatchMember[] = [];
  const seen = new Set<string>();
  // 任务行按开始时刻从早到晚：抽屉里是分派的先后。
  const own = tasks
    .filter((task) => task.coordinatorNodeId === coordinatorId)
    .sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
  const latest: DispatchTask[] = [];
  for (const task of own) {
    if (seen.has(task.nodeId)) continue;
    seen.add(task.nodeId);
    latest.push(task);
  }
  latest.reverse();
  for (const task of latest) {
    const node = byId.get(task.nodeId);
    if (!node) continue;
    const status = memberStatus(task, states[node.id]);
    const mark = markOf(node.id, status);
    const limit = limitOf(task.blockReason ?? limits[node.id], status);
    members.push({
      attention: attentionClass({
        stage: task.stage,
        blockReason: limit.blockReason,
        stalled: mark.stalled,
        handback: task.triage?.sourceRef?.endsWith(":h") === true,
        taskStatus: task.status,
      }),
      sourceRef: task.triage?.sourceRef ?? null,
      report: task.report,
      question: task.attention?.question ?? null,
      nodeId: node.id,
      title: node.title,
      agentId: agentOf(node) || task.runnerId,
      status,
      elapsedMs: elapsed(task, now),
      taskId: task.taskId,
      retryable: task.retryable && task.status !== "running",
      stage: task.stage,
      ...limitOf(task.blockReason ?? limits[node.id], status),
      reply: task.reply,
      pulls: task.pulls,
      delivery: deliveryOf(task),
      modelChanges: changesOf(task, byId),
      taskStatus: task.status,
      working: states[node.id] === "working",
      startedAt: stamp(task.startedAt),
      endedAt: stamp(task.endedAt),
      ...markOf(node.id, status),
    });
  }
  // 帮手行（契约 §140）：挂在加它的成员那一行下面，不参与按类排序。
  const helperRows: DispatchMember[] = [];
  const memberByTask = new Map(latest.map((task) => [task.taskId, task]));
  for (const task of tasks) {
    const parent =
      task.helper?.parentTaskId == null
        ? undefined
        : memberByTask.get(task.helper.parentTaskId);
    const node = byId.get(task.nodeId);
    if (parent === undefined || node === undefined) continue;
    seen.add(node.id);
    const status = memberStatus(task, states[node.id]);
    helperRows.push({
      attention: "other",
      sourceRef: task.triage?.sourceRef ?? null,
      report: task.report,
      question: task.attention?.question ?? null,
      nodeId: node.id,
      helperOf: parent.nodeId,
      helperRole: task.helper?.role ?? "writer",
      title: node.title,
      agentId: agentOf(node) || task.runnerId,
      status,
      elapsedMs: elapsed(task, now),
      taskId: task.taskId,
      retryable: false,
      stage: task.stage,
      reply: task.reply,
      pulls: task.pulls,
      delivery: deliveryOf(task),
      modelChanges: changesOf(task, byId),
      taskStatus: task.status,
      working: states[node.id] === "working",
      startedAt: stamp(task.startedAt),
      endedAt: stamp(task.endedAt),
    });
  }
  for (const edge of edges) {
    if (edge.source !== coordinatorId || edge.role !== "supervises") continue;
    if (seen.has(edge.target)) continue;
    const node = byId.get(edge.target);
    if (!node || node.type !== "terminal") continue;
    seen.add(node.id);
    const status = liveStatus(states[node.id]);
    const mark = markOf(node.id, status);
    const limit = limitOf(limits[node.id], status);
    members.push({
      attention: attentionClass({
        blockReason: limit.blockReason,
        stalled: mark.stalled,
      }),
      sourceRef: null,
      report: null,
      question: null,
      nodeId: node.id,
      title: node.title,
      agentId: agentOf(node),
      status,
      elapsedMs: null,
      taskId: null,
      retryable: false,
      stage: null,
      ...limitOf(limits[node.id], status),
      reply: null,
      pulls: [],
      delivery: null,
      modelChanges: [],
      taskStatus: null,
      working: states[node.id] === "working",
      startedAt: null,
      endedAt: null,
      ...markOf(node.id, status),
    });
  }

  // 先看哪一个（契约 §139）：决定 > 失败 > 审阅 > 卡住 > 额度 > 其他；同类保持
  // 分派的先后（排序是稳定的）。
  members.sort(
    (a, b) => attentionRank(a.attention) - attentionRank(b.attention),
  );

  for (const helperRow of helperRows) {
    const at = members.findIndex(
      (member) => member.nodeId === helperRow.helperOf,
    );
    if (at < 0) continue;
    let end = at + 1;
    while (members[end]?.helperOf === helperRow.helperOf) end += 1;
    members.splice(end, 0, helperRow);
  }

  const linked = new Set<string>();
  for (const edge of edges) {
    if (edge.source === coordinatorId) linked.add(edge.target);
    if (edge.target === coordinatorId) linked.add(edge.source);
  }
  const summaries: DispatchSummary[] = nodes
    .filter(
      (node) =>
        node.data.kind === "sticky" &&
        (node.data.source?.nodeId === coordinatorId || linked.has(node.id)),
    )
    .map((node) => ({ nodeId: node.id, title: stickyTitle(node) }));

  return {
    lead: {
      nodeId: leadNode.id,
      title: leadNode.title,
      agentId: agentOf(leadNode),
      status: states[leadNode.id] ? liveStatus(states[leadNode.id]) : null,
    },
    members,
    summaries,
    integrations: integrationsOf(
      input.integrations ?? [],
      new Set(
        own
          .map((task) => task.runId)
          .filter((id): id is string => typeof id === "string"),
      ),
    ),
  };
}

/** 节点头部「N 成员」的 N：与抽屉同一条规则，不读任务行时只数主从线。 */
export function memberCount(
  coordinatorId: string,
  nodes: readonly CanvasNode[],
  edges: readonly CanvasEdge[],
  tasks: readonly DispatchTask[] = [],
): number {
  return buildDispatch({
    coordinatorId,
    nodes,
    edges,
    tasks,
    states: {},
    now: 0,
  }).members.length;
}

/* ----------------------- 来源与候选（契约 §104.7） ----------------------- */

/** 规则文件对人确认过的那一份：已确认 / 已变更 / 还没确认 / 缺失。 */
export type RulesState = "confirmed" | "changed" | "unconfirmed" | "missing";

export function rulesState(
  source: Pick<IntakeSource, "rulesPresent" | "rulesHash" | "rulesCurrentHash">,
): RulesState {
  if (!source.rulesPresent) return "missing";
  if (source.rulesHash === "") return "unconfirmed";
  return source.rulesHash === source.rulesCurrentHash ? "confirmed" : "changed";
}

/** 允许名单输入框的文字 → 登录名列表：逗号、空白分隔，去掉 `@` 与重复。 */
export function parseAllow(text: string): string[] {
  const seen = new Set<string>();
  for (const part of text.split(/[\s,\uff0c]+/)) {
    const login = part.replace(/^@/, "").trim();
    if (login !== "") seen.add(login);
  }
  return [...seen];
}

/** 一个来源改一两项之后的保存入参（其余照旧）。 */
export function sourceInput(
  source: IntakeSource,
  patch: Partial<Omit<SaveSourceInput, "id" | "coordinatorNodeId">> = {},
): SaveSourceInput {
  return {
    id: source.id,
    coordinatorNodeId: source.coordinatorNodeId,
    repo: source.repo,
    kinds: source.kinds,
    mode: source.mode,
    allow: source.allow,
    enabled: source.enabled,
    ...patch,
  };
}

export interface CoordinatorOption {
  readonly nodeId: string;
  readonly title: string;
}

/** 这块画板上的协调者（ama 终端节点）。 */
export function coordinatorsOf(
  nodes: readonly CanvasNode[],
): CoordinatorOption[] {
  return nodes
    .filter(
      (node) => node.data.kind === "terminal" && node.data.agent?.id === "ama",
    )
    .map((node) => ({ nodeId: node.id, title: node.title }));
}

/** 候选的结果列：派发了、被拒了（带原因码）或还没有。 */
export function outcomeOf(
  outcome: string | null,
):
  | { readonly kind: "dispatched" }
  | { readonly kind: "refused"; readonly code: string }
  | null {
  if (outcome === "dispatched") return { kind: "dispatched" };
  if (outcome !== null && outcome.startsWith("refused:")) {
    return { kind: "refused", code: outcome.slice("refused:".length) };
  }
  return null;
}

/** 候选总数 → 页数（至少一页）。 */
export function pageCount(total: number): number {
  return Math.max(1, Math.ceil(total / INTAKE_PAGE_SIZE));
}

/** 工作项（任务）→ 成员节点，用来从「已派发」定位到画布上的节点。 */
export function nodeOfItem(
  tasks: readonly DispatchTask[],
  itemId: string | null,
): string | undefined {
  if (itemId === null) return undefined;
  return tasks.find((task) => task.taskId === itemId)?.nodeId;
}
