import type { AgentDependency } from "@armadra/shared";

import { agentLabel } from "@/agent/launch";
import {
  edgeStateOf,
  flowStatus,
  type FlowFacts,
  type FlowLifecycle,
  type FlowReportState,
} from "@/flow/status";
import type {
  FlowBadge,
  FlowDetail,
  FlowEdge,
  FlowGraph,
  FlowNode,
  FlowTone,
} from "@/flow/model";
import {
  STAGE_STATUS,
  isPersonStage,
  type DispatchIntegration,
  type DispatchMember,
  type DispatchModel,
} from "./model";

/**
 * 分派到流程图（会话界面改版设计稿 §4.1「分派」）：成员是 `member` 节点，帮手是
 * `helper` 节点（多于 {@link HELPER_NODES} 个收成成员上的计数徽标），依赖是 `after`
 * 边，汇合是 `integration` 节点。协调者自己不成节点（抽屉头部已经是它）。纯函数；
 * 状态一律经 `flowStatus` 的同一张表，只认事实。
 */

/** 一个成员的帮手不多于这个数才单独成节点（设计稿 §9 Q5）。 */
export const HELPER_NODES = 2;

/** 依赖的最小形状：画图只要两端与状态。 */
export type DispatchDependency = Pick<
  AgentDependency,
  "upstreamNodeId" | "downstreamNodeId" | "state"
>;

export interface DispatchGraphOptions {
  /** 帮手全部单独成节点（放大后的图）。 */
  readonly expandHelpers?: boolean;
}

export function integrationNodeId(runId: string): string {
  return `integration:${runId}`;
}

function lifecycleOf(member: DispatchMember): FlowLifecycle {
  switch (member.taskStatus) {
    case "done":
      return "done";
    case "failed":
      return "failed";
    case "stopped":
      return "stopped";
    case "running":
      return member.stage === "working/queued" ? "pending" : "running";
    default:
      // 没有任务行：只有 Agent 确在干活才算进行中，其余是还没开始。
      return member.working || isPersonStage(member.stage)
        ? "running"
        : "pending";
  }
}

export function memberFacts(member: DispatchMember): FlowFacts {
  const delivery = member.delivery;
  const state = delivery?.state ?? null;
  return {
    kind: member.helperOf === undefined ? "member" : "helper",
    lifecycle: lifecycleOf(member),
    report: (member.report?.state ?? null) as FlowReportState | null,
    declared: delivery?.declared ?? null,
    unreported:
      state === "unreported"
        ? { reminded: true, escalated: true }
        : state === "reminded"
          ? { reminded: true, escalated: false }
          : null,
    delivery:
      delivery !== null && delivery.accepted !== null
        ? { accepted: delivery.accepted, attempts: delivery.attempts }
        : null,
    deliveryUnchecked: state === "unverified",
    needsPerson: isPersonStage(member.stage) || member.question !== null,
    ...(member.stage !== null && isPersonStage(member.stage)
      ? { personKey: STAGE_STATUS[member.stage].label }
      : {}),
    blockReason:
      member.blockReason === undefined
        ? null
        : member.blockReason === "rate_limited"
          ? "rateLimit"
          : member.blockReason,
    stalled: member.stalled !== undefined,
    working: member.working,
  };
}

function badgesOf(
  member: DispatchMember,
  base: readonly FlowBadge[],
  helpers: number,
): FlowBadge[] {
  const badges: FlowBadge[] = [...base];
  const delivery = member.delivery;
  if (delivery?.state === "passed") {
    badges.push({ key: "flow.badge.delivered", tone: "success" });
  }
  if (delivery !== null && delivery.warnings.length > 0) {
    badges.push({
      key: "flow.badge.warnings",
      count: delivery.warnings.length,
      tone: "warn",
    });
  }
  const integration = delivery?.integration ?? null;
  if (integration !== null && integration.state !== "pending") {
    badges.push({
      key: `flow.badge.integration.${integration.state}`,
      tone:
        integration.state === "conflicted"
          ? "danger"
          : integration.state === "merged"
            ? "success"
            : "neutral",
    });
  }
  const last = member.modelChanges.at(-1);
  if (last !== undefined) {
    badges.push({
      key: "flow.badge.modelChanged",
      hint: `${last.from ?? ""} → ${last.to}`.trim(),
    });
  }
  if (helpers > 0) badges.push({ key: "flow.badge.helpers", count: helpers });
  const pull = member.pulls[0];
  if (pull !== undefined) {
    badges.push({ key: "flow.badge.pull", count: pull.number });
  }
  return badges;
}

function detailOf(
  member: DispatchMember,
  runs: ReadonlyMap<string, DispatchIntegration>,
): FlowDetail {
  const detail: FlowDetail = {};
  if (member.helperRole !== undefined) detail.role = member.helperRole;
  const current = member.modelChanges.at(-1)?.to;
  if (current !== undefined) {
    detail.model = {
      current,
      changes: member.modelChanges.map((change) => {
        const at = Date.parse(change.at);
        return {
          from: change.from ?? "",
          to: change.to,
          ...(change.by === null ? {} : { by: change.by }),
          ...(change.reason === null ? {} : { reason: change.reason }),
          ...(Number.isFinite(at) ? { at } : {}),
        };
      }),
    };
  }
  if (member.report !== null) {
    const at = Date.parse(member.report.at);
    detail.report = {
      state: member.report.state,
      summary: member.report.summary,
      ...(Number.isFinite(at) ? { at } : {}),
    };
  }
  const delivery = member.delivery;
  if (delivery !== null) {
    if (
      delivery.branch !== null ||
      delivery.headOid !== null ||
      delivery.checks.length > 0 ||
      delivery.warnings.length > 0 ||
      delivery.attempts > 0
    ) {
      detail.delivery = {
        ...(delivery.branch === null ? {} : { branch: delivery.branch }),
        ...(delivery.headOid === null ? {} : { headOid: delivery.headOid }),
        checks: delivery.checks.map((check) => ({ ...check })),
        warnings: delivery.warnings.map((warning) => ({ ...warning })),
        ...(delivery.attempts > 0 ? { rejected: delivery.attempts } : {}),
      };
    }
    const integration = delivery.integration;
    if (integration !== null) {
      const run = runs.get(integration.runId);
      detail.integration = {
        branch: run?.branch ?? "",
        ...(run ? { head: run.head } : {}),
        state: integration.state,
        ...(integration.reason === undefined
          ? {}
          : { reason: integration.reason }),
      };
    }
  }
  if (member.question !== null) detail.note = member.question;
  return detail;
}

export function dispatchGraph(
  model: DispatchModel,
  dependencies: readonly DispatchDependency[] = [],
  options: DispatchGraphOptions = {},
): FlowGraph {
  const helpersOf = new Map<string, DispatchMember[]>();
  for (const member of model.members) {
    if (member.helperOf === undefined) continue;
    const list = helpersOf.get(member.helperOf) ?? [];
    list.push(member);
    helpersOf.set(member.helperOf, list);
  }
  const collapsed = new Set<string>();
  if (options.expandHelpers !== true) {
    for (const [parent, list] of helpersOf) {
      if (list.length > HELPER_NODES) collapsed.add(parent);
    }
  }
  const shown = model.members.filter(
    (member) =>
      member.helperOf === undefined || !collapsed.has(member.helperOf),
  );
  const ids = new Set(shown.map((member) => member.nodeId));
  const runs = new Map(model.integrations.map((run) => [run.runId, run]));

  const nodes: FlowNode[] = [];
  const edges: FlowEdge[] = [];
  const tone = new Map<string, FlowTone>();

  // 依赖还没满足的下游才是「等待中」；已派发、在队里的与列表同一个词「排队中」。
  const blocked = new Set(
    dependencies
      .filter((dependency) => dependency.state === "waiting")
      .map((dependency) => dependency.downstreamNodeId),
  );
  for (const member of shown) {
    const base = flowStatus(memberFacts(member));
    const status =
      base.tone === "queued" &&
      member.stage === "working/queued" &&
      !blocked.has(member.nodeId)
        ? { ...base, statusKey: STAGE_STATUS["working/queued"].label }
        : base;
    tone.set(member.nodeId, status.tone);
    const model$ = member.modelChanges.at(-1)?.to;
    nodes.push({
      id: member.nodeId,
      kind: member.helperOf === undefined ? "member" : "helper",
      title: member.title,
      ...(member.title === "" ? { titleKey: "coordinator.untitled" } : {}),
      actor: {
        agentId: member.agentId,
        label: agentLabel(member.agentId),
        ...(model$ === undefined ? {} : { model: model$ }),
      },
      tone: status.tone,
      statusKey: status.statusKey,
      mark: status.mark,
      ...(status.quiet ? { quiet: true } : {}),
      badges: badgesOf(
        member,
        status.badges,
        collapsed.has(member.nodeId)
          ? (helpersOf.get(member.nodeId)?.length ?? 0)
          : 0,
      ),
      ...(member.startedAt === null ? {} : { startedAt: member.startedAt }),
      ...(member.endedAt === null ? {} : { endedAt: member.endedAt }),
      nodeId: member.nodeId,
      ref: { kind: "member", id: member.nodeId },
      detail: detailOf(member, runs),
      ...(status.tone === "failed" && member.taskId !== null && member.retryable
        ? { actions: { retry: true } }
        : {}),
    });
  }

  for (const member of shown) {
    if (member.helperOf !== undefined && ids.has(member.helperOf)) {
      edges.push({
        from: member.helperOf,
        to: member.nodeId,
        kind: "helper",
        state: "idle",
      });
    }
  }

  const seen = new Set<string>();
  for (const dependency of dependencies) {
    const { upstreamNodeId: from, downstreamNodeId: to } = dependency;
    const key = `${from}>${to}`;
    if (
      dependency.state === "cancelled" ||
      from === to ||
      !ids.has(from) ||
      !ids.has(to) ||
      seen.has(key)
    ) {
      continue;
    }
    seen.add(key);
    edges.push({
      from,
      to,
      kind: "after",
      state:
        dependency.state === "waiting"
          ? "waiting"
          : dependency.state === "satisfied"
            ? edgeStateOf(tone.get(from) ?? "queued", tone.get(to) ?? "queued")
            : "failed",
    });
  }

  for (const run of model.integrations) {
    const id = integrationNodeId(run.runId);
    const joined = shown.filter(
      (member) => member.delivery?.integration?.runId === run.runId,
    );
    if (joined.length === 0) continue;
    const status = flowStatus({
      kind: "integration",
      lifecycle: run.status === "idle" ? "pending" : "done",
      integration:
        run.status === "idle" ? null : { status: run.status, check: run.check },
    });
    tone.set(id, status.tone);
    nodes.push({
      id,
      kind: "integration",
      title: `${run.branch} @ ${run.head}`,
      actor: null,
      tone: status.tone,
      statusKey: status.statusKey,
      mark: status.mark,
      badges: [
        ...status.badges,
        { key: "flow.badge.merged", count: run.merged },
      ],
      ref: { kind: "integration", id: run.runId },
      detail: {
        integration: {
          branch: run.branch,
          head: run.head,
          ...(run.status === "idle" ? {} : { state: run.status }),
          merged: run.merged,
          total: run.total,
          ...(run.check === null ? {} : { check: run.check }),
        },
      },
    });
    for (const member of joined) {
      const state = member.delivery!.integration!.state;
      edges.push({
        from: member.nodeId,
        to: id,
        kind: "integrate",
        state:
          state === "merged"
            ? "taken"
            : state === "conflicted"
              ? "failed"
              : state === "skipped"
                ? "waiting"
                : "idle",
      });
    }
  }

  return { nodes, edges };
}

/** 抽屉里要不要出「列表 / 流程图」切换：成员多于 1 个且有依赖、帮手或汇合之一。 */
export function hasFlow(
  model: DispatchModel,
  dependencies: readonly DispatchDependency[] = [],
): boolean {
  if (model.members.length <= 1) return false;
  const ids = new Set(model.members.map((member) => member.nodeId));
  return (
    model.members.some(
      (member) =>
        member.helperOf !== undefined || member.delivery?.integration != null,
    ) ||
    dependencies.some(
      (dependency) =>
        dependency.state !== "cancelled" &&
        ids.has(dependency.upstreamNodeId) &&
        ids.has(dependency.downstreamNodeId),
    )
  );
}
