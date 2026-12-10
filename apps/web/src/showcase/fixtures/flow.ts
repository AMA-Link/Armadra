import type {
  WorkflowDraft,
  WorkflowRunJson,
  WorkflowRunStepJson,
} from "@armadra/shared";

import { workflowGraph } from "@/flow/from-workflow";
import type {
  FlowBadge,
  FlowEdge,
  FlowGraph,
  FlowNode,
  FlowNodeKind,
} from "@/flow/model";
import { flowStatus, type FlowFacts } from "@/flow/status";

/**
 * `flow` 分区的假数据（设计稿 §7.2）：§4.2 的十三种状态、§4.5 的全部边型、
 * 一份带汇合与验证退回的工作流运行、紧凑与常规两档。纯对象，无副作用。
 */

export const NOW = Date.UTC(2026, 9, 3, 8, 0, 0);
const at = (minutesAgo: number) =>
  new Date(NOW - minutesAgo * 60_000).toISOString();

const AGENTS = ["claude", "codex", "ama", "gemini"] as const;

function make(
  id: string,
  title: string,
  facts: FlowFacts,
  options: {
    kind?: FlowNodeKind;
    badges?: FlowBadge[];
    agent?: number;
    minutes?: number;
  } = {},
): FlowNode {
  const status = flowStatus(facts);
  const kind = options.kind ?? "member";
  return {
    id,
    kind,
    title,
    actor:
      kind === "gate"
        ? { human: true }
        : kind === "integration"
          ? null
          : {
              agentId: AGENTS[(options.agent ?? 0) % AGENTS.length]!,
              label: title,
            },
    tone: status.tone,
    statusKey: status.statusKey,
    mark: status.mark,
    ...(status.quiet ? { quiet: true } : {}),
    badges: [...status.badges, ...(options.badges ?? [])],
    ...(options.minutes
      ? { startedAt: NOW - options.minutes * 60_000, endedAt: NOW }
      : {}),
    ref: { kind: "fixture", id },
  };
}

const edge = (
  from: string,
  to: string,
  kind: FlowEdge["kind"] = "after",
  state: FlowEdge["state"] = "idle",
  label?: FlowEdge["label"],
): FlowEdge => ({ from, to, kind, state, ...(label ? { label } : {}) });

/** §4.2 的十三行，两两连成链，边型覆盖已走过 / 等待 / 失败 / 空闲。 */
export const STATUS_GRAPH: FlowGraph = {
  nodes: [
    make("s1", "步骤一", { lifecycle: "failed" }, { agent: 0 }),
    make(
      "s1b",
      "步骤二",
      { lifecycle: "running", unreported: { reminded: true, escalated: true } },
      { agent: 1 },
    ),
    make("s2", "步骤三", { lifecycle: "done", report: "failed" }, { agent: 2 }),
    make(
      "s2b",
      "步骤四",
      { lifecycle: "done", report: "blocked" },
      { agent: 3 },
    ),
    make(
      "s3",
      "步骤五",
      { lifecycle: "running", delivery: { accepted: false, attempts: 2 } },
      { agent: 0 },
    ),
    make(
      "s4",
      "步骤六",
      { lifecycle: "waiting", needsPerson: true },
      { agent: 1 },
    ),
    make(
      "s5",
      "步骤七",
      { lifecycle: "running", blockReason: "quota" },
      { agent: 2 },
    ),
    make("s6", "步骤八", { lifecycle: "running" }, { agent: 3 }),
    make(
      "s7",
      "步骤九",
      {
        lifecycle: "running",
        working: true,
        unreported: { reminded: true, escalated: false },
      },
      { agent: 0 },
    ),
    make("s8", "步骤十", { lifecycle: "running", working: true }, { agent: 1 }),
    make(
      "s9",
      "汇合甲",
      {
        kind: "integration",
        lifecycle: "done",
        integration: { status: "conflicted", check: null },
      },
      { kind: "integration" },
    ),
    make(
      "s9b",
      "汇合乙",
      {
        kind: "integration",
        lifecycle: "done",
        integration: { status: "partial", check: null, waived: true },
      },
      { kind: "integration" },
    ),
    make("s10", "步骤十一", { lifecycle: "done" }, { agent: 2, minutes: 9 }),
    make(
      "s11",
      "步骤十二",
      { lifecycle: "done", deliveryUnchecked: true },
      { agent: 3, minutes: 4 },
    ),
    make("s12", "步骤十三", { lifecycle: "pending" }, { agent: 0 }),
    make("s13", "步骤十四", { lifecycle: "skipped" }, { agent: 1 }),
  ],
  edges: [
    edge("s1", "s1b", "after", "failed"),
    edge("s2", "s2b", "after", "taken"),
    edge("s3", "s4", "after", "waiting"),
    edge("s5", "s6", "after", "idle"),
    edge("s7", "s8", "after", "taken"),
    edge("s9", "s9b", "after", "idle"),
    edge("s10", "s11", "after", "taken"),
    edge("s12", "s13", "after", "waiting"),
  ],
};

/** §4.5 的全部边型：依赖、来源、帮手、汇合四态、退回（发生过与没发生过）。 */
export const EDGE_GRAPH: FlowGraph = {
  nodes: [
    make("a", "写者甲", { lifecycle: "done" }, { agent: 0, minutes: 12 }),
    make("b", "写者乙", { lifecycle: "done" }, { agent: 1, minutes: 11 }),
    make(
      "h",
      "验证者",
      { lifecycle: "running", working: true },
      { kind: "helper", agent: 2 },
    ),
    make("c", "写者丙", { lifecycle: "done" }, { agent: 3, minutes: 7 }),
    make("d", "写者丁", { lifecycle: "done" }, { agent: 0, minutes: 6 }),
    make(
      "i",
      "集成分支",
      {
        kind: "integration",
        lifecycle: "done",
        integration: { status: "conflicted", check: null },
      },
      { kind: "integration" },
    ),
    make(
      "k",
      "汇总",
      { lifecycle: "running", working: true },
      { kind: "collect", agent: 2 },
    ),
    make("g", "合并前确认", { lifecycle: "pending" }, { kind: "gate" }),
  ],
  edges: [
    edge("a", "i", "integrate", "taken"),
    edge("b", "i", "integrate", "idle"),
    edge("c", "i", "integrate", "failed"),
    edge("d", "i", "integrate", "waiting"),
    edge("a", "h", "helper"),
    edge("i", "k", "after", "taken"),
    edge("b", "k", "source", "taken"),
    edge("k", "g", "after", "waiting"),
    edge("k", "a", "back", "taken", {
      key: "flow.round",
      params: { round: 2 },
    }),
    edge("k", "b", "back", "idle"),
  ],
};

const FLOW_TEMPLATE: WorkflowDraft = {
  version: 2,
  title: "并行实现后汇合",
  params: [],
  roles: [
    { id: "writerA", agentId: "claude", title: "前端", model: "sonnet" },
    { id: "writerB", agentId: "codex", title: "后端" },
    { id: "lead", agentId: "ama", title: "汇总" },
  ],
  links: [],
  steps: [
    {
      id: "web",
      kind: "prompt",
      role: "writerA",
      prompt: "实现 apps/web 里的列表页，提交到自己的分支",
      after: [],
      expect: { commit: true },
    },
    {
      id: "core",
      kind: "prompt",
      role: "writerB",
      prompt: "实现 core 的列表接口，提交到自己的分支",
      after: [],
      expect: { commit: true },
    },
    {
      id: "summary",
      kind: "collect",
      role: "lead",
      from: ["web", "core"],
      prompt: "合并两份实现并跑检查",
      after: ["web", "core"],
      verify: { commands: ["pnpm test"] },
      maxRetries: 2,
      integrate: { into: "integration/list", check: true },
    },
    { id: "ship", kind: "gate", label: "合并前人工确认", after: ["summary"] },
  ],
};

export { FLOW_TEMPLATE };

function runStep(
  stepId: string,
  patch: Partial<WorkflowRunStepJson>,
): WorkflowRunStepJson {
  return {
    stepId,
    kind: "prompt",
    role: null,
    status: "pending",
    nodeId: null,
    startedAt: null,
    endedAt: null,
    reason: null,
    outputs: [],
    decision: null,
    note: null,
    ...patch,
  };
}

export const FLOW_RUN: WorkflowRunJson = {
  id: "run-flow",
  templateId: "tpl-flow",
  templateVersion: 2,
  title: FLOW_TEMPLATE.title,
  workspaceId: "ws",
  boardId: "board",
  frameId: null,
  params: {},
  status: "waiting",
  reason: null,
  roles: { writerA: "n-a", writerB: "n-b", lead: "n-l" },
  startedAt: at(30),
  endedAt: null,
  steps: [
    runStep("web", {
      role: "writerA",
      status: "done",
      nodeId: "n-a",
      startedAt: at(30),
      endedAt: at(18),
      round: 1,
      delivery: { item: "i-1", headOid: "3f9c2a7d10b4", warnings: 1 },
      outputs: [
        {
          key: "result",
          body: "列表页已完成，提交 3f9c2a7",
          at: at(18),
          target: "n-l",
        },
      ],
    }),
    runStep("core", {
      role: "writerB",
      status: "done",
      nodeId: "n-b",
      startedAt: at(30),
      endedAt: at(14),
      delivery: { item: "i-2", headOid: "8be01c44a2f9", warnings: 0 },
    }),
    runStep("summary", {
      kind: "collect",
      role: "lead",
      status: "waiting",
      nodeId: "n-l",
      startedAt: at(13),
      round: 1,
      verdict: {
        pass: false,
        issues: [{ role: "writerA", text: "列表页缺少空状态的处理" }],
      },
      integration: {
        run: "int-1",
        branch: "integration/list",
        head: "c0ffee12ab34",
        status: "partial",
        merged: 1,
        total: 2,
        check: { exitCode: 1, timedOut: false },
        waived: false,
      },
    }),
    runStep("ship", { kind: "gate", status: "pending" }),
  ],
};

/** 草案与模板：没有运行，只看结构。 */
export const FLOW_DRAFT_GRAPH: FlowGraph = workflowGraph(FLOW_TEMPLATE);
export const FLOW_RUN_GRAPH: FlowGraph = workflowGraph(
  FLOW_TEMPLATE,
  FLOW_RUN,
  {
    working: () => false,
  },
);

/** 检视面板样例：一个带着换模型、交付、验证、产出的成员。 */
export const INSPECT_NODE: FlowNode = {
  ...make("web", "前端", { lifecycle: "done" }, { agent: 0, minutes: 12 }),
  id: "web",
  badges: [{ key: "flow.badge.warnings", count: 1, tone: "warn" }],
  nodeId: "n-a",
  detail: {
    role: "writerA",
    permission: "acceptEdits",
    model: {
      current: "sonnet",
      changes: [
        {
          from: "opus",
          to: "sonnet",
          by: "ama",
          reason: "额度",
          at: NOW - 20 * 60_000,
        },
      ],
    },
    prompt: "实现 apps/web 里的列表页，提交到自己的分支",
    delivery: {
      branch: "armadra/web-list",
      headOid: "3f9c2a7d10b4",
      checks: [
        { name: "commit", status: "passed" },
        { name: "files", status: "skipped" },
      ],
      warnings: [{ code: "branch_changed", detail: "分支已变" }],
    },
    verdict: { pass: false, issues: [{ role: "writerA", text: "缺少空状态" }] },
    outputs: [{ key: "result", body: "列表页已完成" }],
  },
};

export const INSPECT_GRAPH: FlowGraph = {
  nodes: [INSPECT_NODE, ...EDGE_GRAPH.nodes.slice(1, 2)],
  edges: [],
};
