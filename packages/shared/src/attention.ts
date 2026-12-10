import type { WorkItemStage } from "./api/workflows.js";
import type {
  AgentBlockReason,
  AgentStallKind,
} from "./domain/agent-status.js";

/**
 * 注意事项分类（契约 §139）：任务行、协调者的事件卡片、`canvas items` 的列表与
 * 分派抽屉共用这一个函数，「先看哪一个」只有一份定义。
 * 次序：决定 > 失败 > 审阅 > 卡住 > 额度 > 其他。
 */
export const ATTENTION_CLASSES = [
  "decision",
  "failure",
  "review",
  "stuck",
  "limit",
  "other",
] as const;
export type AttentionClass = (typeof ATTENTION_CLASSES)[number];

/** 判定只读这几个事实；缺省都按「没有」算。 */
export interface AttentionFacts {
  readonly stage?: WorkItemStage | null | undefined;
  readonly blockReason?: AgentBlockReason | undefined;
  /** 进展看门狗的标记（§91）。 */
  readonly stalled?: AgentStallKind | undefined;
  /** 协调者事件的种类（`router_events.kind`）；任务行没有。 */
  readonly eventKind?: string | undefined;
  /** 有交回。 */
  readonly handback?: boolean | undefined;
  /** 任务行的状态（`failed` 算失败）；`task-done` 事件带上它的成败。 */
  readonly taskStatus?: string | undefined;
  /** `report` 事件对应的那条报告的状态。 */
  readonly reportState?: string | undefined;
  /** 回合因模型报错结束。 */
  readonly errored?: boolean | undefined;
}

/** 判定自上而下取第一个命中（设计稿 §4.5）。 */
export function attentionClass(facts: AttentionFacts): AttentionClass {
  const { stage, eventKind } = facts;
  const hasReason = facts.blockReason !== undefined;
  if (
    stage === "person/answer" ||
    facts.handback === true ||
    (facts.stalled === "needsHuman" && !hasReason) ||
    eventKind === "attention" ||
    eventKind === "handback" ||
    eventKind === "followup" ||
    eventKind === "intake"
  ) {
    return "decision";
  }
  // 交付被拒与「两次结束都没有报告」落成失败 / `person/delivery`，归这一类。
  if (
    stage === "person/failed" ||
    stage === "person/delivery" ||
    facts.taskStatus === "failed" ||
    eventKind === "interrupted" ||
    (eventKind === "report" && facts.reportState === "failed")
  ) {
    return "failure";
  }
  if (
    stage === "person/review" ||
    (eventKind === "report" && facts.reportState === "ready")
  ) {
    return "review";
  }
  if (
    (stage === "person/blocked" && !hasReason) ||
    (facts.stalled !== undefined && facts.stalled !== "needsHuman") ||
    (eventKind === "stalled" && !hasReason) ||
    (eventKind === "report" && facts.reportState === "blocked")
  ) {
    return "stuck";
  }
  if (hasReason || eventKind === "limited" || facts.errored === true) {
    return "limit";
  }
  return "other";
}

/** 排序用：越小越先看。 */
export function attentionRank(attentionClass: AttentionClass): number {
  return ATTENTION_CLASSES.indexOf(attentionClass);
}
