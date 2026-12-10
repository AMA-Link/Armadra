import type {
  FlowBadge,
  FlowEdgeState,
  FlowMark,
  FlowNodeKind,
  FlowTone,
} from "./model";

/**
 * 状态归一：只认事实（设计稿 §4.2）。两类来源（工作流运行、分派成员）各自把
 * 手里的数据整理成一组事实，再由 {@link flowStatus} 按同一张表自上而下取第一个
 * 命中。Agent 自述（报告）只能把状态往坏处改，不能改成完成；没有活动证据的
 * 进行中一律不画运行。
 */

export type FlowLifecycle =
  | "pending"
  | "running"
  | "waiting"
  | "done"
  | "failed"
  | "skipped"
  | "cancelled"
  | "stopped";

export type FlowReportState =
  "progress" | "waiting" | "ready" | "blocked" | "failed";

export interface FlowFacts {
  kind?: FlowNodeKind;
  /** 任务行或步骤行自己的状态。 */
  lifecycle: FlowLifecycle;
  /** 最近一条报告的状态。 */
  report?: FlowReportState | null;
  /** 交付里声明的失败或阻塞。 */
  declared?: "failed" | "blocked" | null;
  unreported?: { reminded: boolean; escalated: boolean } | null;
  delivery?: { accepted: boolean; attempts: number } | null;
  /** 声明了交付要求，而校验全部是「未核对」。 */
  deliveryUnchecked?: boolean;
  /** 关卡等人、验证升级等人、阶段 `person/*`、待决问题。 */
  needsPerson?: boolean;
  /** 等人时的细分文案键（缺省 `flow.status.needsYou`）。 */
  personKey?: string;
  blockReason?: "quota" | "rateLimit" | "auth" | null;
  /** 看门狗：无活动。 */
  stalled?: boolean;
  /** Agent 状态是否确为 working；没有状态、状态过期、节点不在画布上都是 undefined / false。 */
  working?: boolean;
  /** 汇合节点自己的事实。 */
  integration?: {
    status: "merged" | "partial" | "conflicted";
    check: "passed" | "failed" | "timeout" | null;
    waived?: boolean;
  } | null;
}

export interface FlowStatus {
  tone: FlowTone;
  statusKey: string;
  mark: FlowMark;
  quiet?: boolean;
  badges: FlowBadge[];
}

const MARK: Record<FlowTone, FlowMark> = {
  working: "spin",
  attention: "alert",
  failed: "cross",
  done: "check",
  paused: "pause",
  queued: "none",
  idle: "none",
};

function make(
  tone: FlowTone,
  statusKey: string,
  badges: FlowBadge[] = [],
  extra: Partial<FlowStatus> = {},
): FlowStatus {
  return { tone, statusKey, mark: MARK[tone], badges, ...extra };
}

export function flowStatus(facts: FlowFacts): FlowStatus {
  const { lifecycle, report, declared, unreported, delivery, integration } =
    facts;
  const live = lifecycle === "running" || lifecycle === "waiting";
  const badges: FlowBadge[] = [];

  // 9. 汇合节点有自己的事实：冲突、部分合入、检查失败。
  if (facts.kind === "integration" && integration) {
    if (integration.status === "conflicted") {
      return make("failed", "flow.status.conflicted");
    }
    if (integration.status === "partial") {
      return make(
        "attention",
        "flow.status.partial",
        integration.waived ? [{ key: "flow.badge.waived", tone: "warn" }] : [],
      );
    }
    if (integration.check === "failed" || integration.check === "timeout") {
      return make("attention", "flow.status.checkFailed");
    }
    return make("done", "flow.status.merged");
  }

  // 1. 失败，或交付未报告已升级。
  if (unreported?.escalated) return make("failed", "flow.status.unreported");
  if (lifecycle === "failed") return make("failed", "flow.status.failed");

  // 2. 报告失败 / 阻塞，即使任务行已结束；永远不画对勾。
  if (report === "failed" || declared === "failed") {
    return make("failed", "flow.status.reportFailed");
  }
  if (report === "blocked" || declared === "blocked") {
    return make("attention", "flow.status.reportBlocked");
  }

  // 3. 交付被拒。
  if (delivery && !delivery.accepted && delivery.attempts > 0) {
    return make("attention", "flow.status.rejected", [
      { key: "flow.badge.rejected", count: delivery.attempts, tone: "warn" },
    ]);
  }

  // 4. 等人。
  if (live && (lifecycle === "waiting" || facts.needsPerson)) {
    return make("attention", facts.personKey ?? "flow.status.needsYou");
  }
  // 5. 额度、限流、未登录。
  if (live && facts.blockReason) {
    const key =
      facts.blockReason === "quota"
        ? "flow.status.quota"
        : facts.blockReason === "rateLimit"
          ? "flow.status.rateLimit"
          : "flow.status.auth";
    return make("attention", key);
  }
  if (lifecycle === "running") {
    // 6. 进行中但没有活动：不转圈。
    if (facts.stalled || facts.working !== true) {
      return make("paused", "flow.status.quiet", badges, { quiet: true });
    }
    // 7. 已提醒未升级。
    if (unreported?.reminded) {
      return make("attention", "flow.status.reminded", [
        { key: "flow.badge.reminded", tone: "warn" },
      ]);
    }
    // 8. 进行中。
    return make("working", "flow.status.working");
  }

  if (lifecycle === "done") {
    // 10. 已完成；有交付校验时要通过。
    if (!delivery || delivery.accepted) {
      // 11. 声明了交付要求而校验是「未核对」。
      if (facts.deliveryUnchecked) {
        badges.push({ key: "flow.badge.unchecked" });
      }
      return make("done", "flow.status.done", badges);
    }
    // 校验没有通过又没有被拒记录：不算完成。
    return make("attention", "flow.status.deliveryOpen");
  }

  // 12. 等待中。
  if (lifecycle === "pending") return make("queued", "flow.status.queued");

  // 13. 已跳过 / 已取消 / 已停止。
  const key =
    lifecycle === "skipped"
      ? "flow.status.skipped"
      : lifecycle === "cancelled"
        ? "flow.status.cancelled"
        : "flow.status.stopped";
  return make("idle", key);
}

/** 依赖边的状态由两端的色调决定：上游完成且下游已开始 = 已走过。 */
export function edgeStateOf(up: FlowTone, down: FlowTone): FlowEdgeState {
  if (up === "done" && down !== "queued") return "taken";
  if (
    up === "failed" &&
    (down === "queued" || down === "idle" || down === "failed")
  ) {
    return "failed";
  }
  if (down === "queued" && up !== "done" && up !== "idle") return "waiting";
  return "idle";
}
