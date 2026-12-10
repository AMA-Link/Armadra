import type {
  WorkflowDraft,
  WorkflowRunJson,
  WorkflowRunStepJson,
} from "@armadra/shared";

import type {
  FlowBadge,
  FlowDetail,
  FlowEdge,
  FlowGraph,
  FlowNode,
  FlowTone,
} from "./model";
import {
  edgeStateOf,
  flowStatus,
  type FlowFacts,
  type FlowLifecycle,
} from "./status";

export interface WorkflowGraphOptions {
  /** 节点上的 Agent 是否确在工作；不给就当没有活动证据（不画运行中）。 */
  working?: (nodeId: string) => boolean | undefined;
}

const ms = (iso: string | null | undefined): number | undefined => {
  if (!iso) return undefined;
  const value = Date.parse(iso);
  return Number.isFinite(value) ? value : undefined;
};

export function integrationId(collectId: string): string {
  return `${collectId}:integrate`;
}

/**
 * 工作流模板（可带一次运行）到流程图（设计稿 §4.1）。没有 `run`（草案、模板）
 * 时所有节点排队、边空闲，只看结构。
 */
export function workflowGraph(
  template: WorkflowDraft,
  run?: WorkflowRunJson | null,
  options: WorkflowGraphOptions = {},
): FlowGraph {
  const roles = new Map(template.roles.map((role) => [role.id, role]));
  const runSteps = new Map<string, WorkflowRunStepJson>(
    (run?.steps ?? []).map((step) => [step.stepId, step]),
  );
  const nodes: FlowNode[] = [];
  const edges: FlowEdge[] = [];
  const tone = new Map<string, FlowTone>();
  const titleOf = new Map<string, string>(
    template.steps.map((step) => [
      step.id,
      step.kind === "gate" ? step.label : step.id,
    ]),
  );

  const qualifies = (id: string): boolean => {
    const step = template.steps.find((item) => item.id === id);
    if (!step || step.kind !== "prompt") return false;
    const runStep = runSteps.get(id);
    return run
      ? Boolean(runStep?.delivery?.headOid)
      : step.expect?.commit === true;
  };

  for (const step of template.steps) {
    const runStep = runSteps.get(step.id);
    const role = step.kind === "gate" ? undefined : roles.get(step.role);
    const lifecycle: FlowLifecycle = runStep?.status ?? "pending";
    const delivery = runStep?.delivery;
    const facts: FlowFacts = {
      kind: step.kind === "prompt" ? "step" : step.kind,
      lifecycle,
      needsPerson: lifecycle === "waiting",
      personKey:
        step.kind === "collect" && runStep?.verdict?.pass === false
          ? "flow.status.verifyEscalated"
          : undefined,
      unreported:
        runStep?.reason === "deliveryUnreported"
          ? { reminded: true, escalated: true }
          : null,
      delivery: delivery ? { accepted: true, attempts: 0 } : null,
      working: runStep?.nodeId ? options.working?.(runStep.nodeId) : undefined,
    };
    const status = flowStatus(facts);
    tone.set(step.id, status.tone);

    const badges: FlowBadge[] = [...status.badges];
    if (delivery && delivery.warnings > 0) {
      badges.push({
        key: "flow.badge.warnings",
        count: delivery.warnings,
        tone: "warn",
      });
    }
    if (runStep?.round) {
      badges.push({ key: "flow.badge.round", count: runStep.round + 1 });
    }

    const detail: FlowDetail = {};
    if (step.kind !== "gate") {
      detail.role = step.role;
      if (role?.permissionMode) detail.permission = role.permissionMode;
      if (role?.model) detail.model = { current: role.model };
      detail.prompt = step.prompt;
    }
    if (runStep?.verdict) detail.verdict = runStep.verdict;
    if (runStep && runStep.outputs.length > 0) {
      detail.outputs = runStep.outputs.map((output) => ({
        key: output.key,
        body: output.body,
      }));
    }
    if (delivery?.headOid) {
      detail.delivery = {
        headOid: delivery.headOid,
        checks: [],
        warnings: [],
      };
    }
    if (runStep?.decision) detail.decision = runStep.decision;
    if (runStep?.note) detail.note = runStep.note;
    if (status.tone === "queued" && run) {
      const waiting = step.after
        .filter((id) => tone.get(id) !== "done")
        .map((id) => titleOf.get(id) ?? id);
      if (waiting.length > 0) detail.waiting = waiting;
    }

    nodes.push({
      id: step.id,
      kind: step.kind === "prompt" ? "step" : step.kind,
      title: step.kind === "gate" ? step.label : step.id,
      actor:
        step.kind === "gate"
          ? { human: true }
          : role
            ? {
                agentId: role.agentId,
                label: role.title ?? role.id,
                ...(role.model ? { model: role.model } : {}),
              }
            : null,
      tone: status.tone,
      statusKey: status.statusKey,
      mark: status.mark,
      ...(status.quiet ? { quiet: true } : {}),
      badges,
      ...(ms(runStep?.startedAt) !== undefined
        ? { startedAt: ms(runStep?.startedAt)! }
        : {}),
      ...(ms(runStep?.endedAt) !== undefined
        ? { endedAt: ms(runStep?.endedAt)! }
        : {}),
      ...(runStep?.round ? { round: runStep.round } : {}),
      ...(runStep?.nodeId ? { nodeId: runStep.nodeId } : {}),
      ref: { kind: "step", id: step.id },
      detail,
      ...(status.tone === "attention" &&
      lifecycle === "waiting" &&
      (step.kind === "gate" || step.kind === "collect")
        ? { actions: { gate: true } }
        : {}),
    });
  }

  const nodeIndex = new Map(nodes.map((node, index) => [node.id, index]));
  const ordered: FlowNode[] = [];
  const push = (node: FlowNode) => ordered.push(node);

  const stateOf = (from: string, to: string) =>
    run
      ? edgeStateOf(tone.get(from) ?? "queued", tone.get(to) ?? "queued")
      : "idle";

  for (const step of template.steps) {
    const node = nodes[nodeIndex.get(step.id)!]!;
    const runStep = runSteps.get(step.id);
    const viaIntegration = new Set<string>();

    if (step.kind === "collect" && step.integrate) {
      const id = integrationId(step.id);
      const integration = runStep?.integration;
      let sources = step.from.filter(qualifies);
      if (sources.length === 0) {
        sources = step.from.filter(
          (from) =>
            template.steps.find((item) => item.id === from)?.kind === "prompt",
        );
      }
      sources.forEach((from) => viaIntegration.add(from));
      const status = flowStatus({
        kind: "integration",
        lifecycle: integration ? "done" : "pending",
        integration: integration
          ? {
              status: integration.status,
              check: integration.check
                ? integration.check.timedOut
                  ? "timeout"
                  : integration.check.exitCode === 0
                    ? "passed"
                    : "failed"
                : null,
              waived: integration.waived,
            }
          : null,
      });
      tone.set(id, status.tone);
      push({
        id,
        kind: "integration",
        title: integration
          ? `${integration.branch} @ ${integration.head.slice(0, 7)}`
          : (step.integrate.into ?? ""),
        ...(integration || step.integrate.into
          ? {}
          : { titleKey: "flow.integration" }),
        actor: null,
        tone: status.tone,
        statusKey: status.statusKey,
        mark: status.mark,
        badges: status.badges,
        ref: { kind: "integration", id },
        ...(integration
          ? {
              detail: {
                integration: {
                  branch: integration.branch,
                  head: integration.head,
                  state: integration.status,
                  merged: integration.merged,
                  total: integration.total,
                  ...(integration.check
                    ? {
                        check: integration.check.timedOut
                          ? ("timeout" as const)
                          : integration.check.exitCode === 0
                            ? ("passed" as const)
                            : ("failed" as const),
                      }
                    : {}),
                  waived: integration.waived,
                },
              },
            }
          : {}),
      });
      const edgeState = !integration
        ? ("idle" as const)
        : integration.status === "conflicted"
          ? ("failed" as const)
          : ("taken" as const);
      for (const from of sources) {
        edges.push({ from, to: id, kind: "integrate", state: edgeState });
      }
      edges.push({
        from: id,
        to: step.id,
        kind: "after",
        state: !integration
          ? "idle"
          : integration.status === "conflicted"
            ? "failed"
            : "taken",
      });
    }

    if (step.kind === "collect") {
      for (const from of step.from) {
        if (viaIntegration.has(from)) continue;
        edges.push({
          from,
          to: step.id,
          kind: "source",
          state: stateOf(from, step.id),
        });
      }
    }
    for (const from of step.after) {
      if (step.kind === "collect" && step.from.includes(from)) continue;
      edges.push({
        from,
        to: step.id,
        kind: "after",
        state: stateOf(from, step.id),
      });
    }
    push(node);

    if (step.kind === "collect" && step.verify && step.maxRetries !== 0) {
      const round = runStep?.round ?? 0;
      const named = new Set(
        (runStep?.verdict?.issues ?? [])
          .map((issue) => issue.role)
          .filter((role): role is string => role !== null),
      );
      for (const from of step.from) {
        const source = template.steps.find((item) => item.id === from);
        const hit =
          round > 0 &&
          (named.size === 0 ||
            (source?.kind !== "gate" && named.has(source?.role ?? "")));
        edges.push({
          from: step.id,
          to: from,
          kind: "back",
          state: hit ? "taken" : "idle",
          ...(hit
            ? { label: { key: "flow.round", params: { round: round + 1 } } }
            : {}),
        });
      }
    }
  }
  return { nodes: ordered, edges: dedupe(edges) };
}

const RANK: Record<FlowEdge["kind"], number> = {
  source: 0,
  integrate: 1,
  after: 2,
  helper: 3,
  back: 4,
};

/** 同一对节点只留一条：来源边优先于依赖边。 */
function dedupe(edges: FlowEdge[]): FlowEdge[] {
  const best = new Map<string, FlowEdge>();
  for (const edge of edges) {
    const key = `${edge.from}>${edge.to}${edge.kind === "back" ? ":back" : ""}`;
    const kept = best.get(key);
    if (!kept || RANK[edge.kind] < RANK[kept.kind]) best.set(key, edge);
  }
  return edges.filter(
    (edge) =>
      best.get(
        `${edge.from}>${edge.to}${edge.kind === "back" ? ":back" : ""}`,
      ) === edge,
  );
}
