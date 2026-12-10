/**
 * 流程图的信息模型（会话界面改版设计稿 §4.1）。与数据来源无关：工作流运行、
 * 草案、分派成员都先各自归一成这一份结构，布局与绘制只认它。
 */

export type FlowTone =
  "queued" | "working" | "attention" | "failed" | "done" | "paused" | "idle";

export type FlowNodeKind =
  "step" | "collect" | "gate" | "member" | "helper" | "integration";

/** 状态的图形通道：与色调、文字并列的第三条，不同状态不共用同一组「色 + 图标」。 */
export type FlowMark = "spin" | "alert" | "cross" | "check" | "pause" | "none";

export type FlowActor =
  { agentId: string; label: string; model?: string } | { human: true };

export type FlowBadgeTone = "neutral" | "success" | "warn" | "danger";

export interface FlowBadge {
  /** i18n 键（`flow.badge.*`）。 */
  key: string;
  count?: number;
  tone?: FlowBadgeTone;
  /** 悬停给出的补充文字（已本地化无关的数据，例如「旧 → 新」）。 */
  hint?: string;
}

/** 选中后去哪里取详情：构造函数自己约定 `kind` 与 `id`。 */
export interface FlowRef {
  kind: string;
  id: string;
}

export interface FlowCheck {
  name: string;
  status: "passed" | "failed" | "skipped";
  code?: string;
  detail?: string;
  paths?: string[];
}

/** 检视面板的各段；空字段整段不出现。 */
export interface FlowDetail {
  role?: string;
  permission?: string;
  model?: {
    current?: string;
    changes?: {
      from: string;
      to: string;
      by?: string;
      reason?: string;
      at?: number;
    }[];
  };
  prompt?: string;
  report?: { state: string; summary: string; at?: number };
  delivery?: {
    branch?: string;
    headOid?: string;
    checks: FlowCheck[];
    warnings: { code: string; detail?: string; paths?: string[] }[];
    rejected?: number;
  };
  integration?: {
    branch: string;
    head?: string;
    state?: string;
    reason?: string;
    merged?: number;
    total?: number;
    check?: "passed" | "failed" | "timeout";
    waived?: boolean;
  };
  verdict?: { pass: boolean; issues: { role: string | null; text: string }[] };
  outputs?: { key: string; body: string }[];
  decision?: "approve" | "reject";
  note?: string;
  /** 还在等的上游标题（读屏描述与面板都用）。 */
  waiting?: string[];
}

export interface FlowNode {
  id: string;
  kind: FlowNodeKind;
  title: string;
  /** 没有现成标题时（模板里的汇合节点）用这个 i18n 键。 */
  titleKey?: string;
  actor: FlowActor | null;
  tone: FlowTone;
  /** i18n 键。 */
  statusKey: string;
  statusParams?: Record<string, string | number>;
  mark: FlowMark;
  /** 进行中但已无活动：不转圈、不画运行外环。 */
  quiet?: boolean;
  badges: FlowBadge[];
  startedAt?: number;
  endedAt?: number;
  /** 第几轮（退回重做后 > 0）。 */
  round?: number;
  /** 画布节点：打开会话用。 */
  nodeId?: string;
  ref: FlowRef;
  detail?: FlowDetail;
  /** 检视面板能给哪些操作（真正的处理函数由使用方传入）。 */
  actions?: { gate?: boolean; retry?: boolean };
}

export type FlowEdgeKind = "after" | "source" | "helper" | "integrate" | "back";
export type FlowEdgeState = "idle" | "taken" | "waiting" | "failed";

export interface FlowEdge {
  from: string;
  to: string;
  kind: FlowEdgeKind;
  state: FlowEdgeState;
  /** 只有退回边有：轮次。 */
  label?: { key: string; params: Record<string, string | number> };
}

export interface FlowGraph {
  nodes: FlowNode[];
  edges: FlowEdge[];
}
