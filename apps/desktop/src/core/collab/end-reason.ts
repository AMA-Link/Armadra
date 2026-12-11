import type { DatabaseSync } from "node:sqlite";
import type { AgentStatus } from "../agent/status";
import { LAUNCH_FAILED_REASON } from "./send-queue";

/**
 * 子任务怎么结束的（Armadra#1091）。
 *
 * `done` / `failed` 分不清几种很不一样的结局：做完且回报了、做完没回报、模型出错、进程退出、
 * 失联、根本没起来、被停下。协调者对它们的处置不同——出错与退出可以重试一次，失联不能自动重试
 * （没有证据说明它已经退出，再起一个可能让两个成员改同一份东西），没回报的只需要去读输出。
 *
 * 全部从现有事实推出，不新增采集：结果 `post` 或 `ready` 报告、`agent_status` 的
 * `errored` / `interrupted` / `endedBy`、投递的结算原因（`launch_failed` 与门链拒绝码）。
 *
 * 失联（`lost`）只由「清扫判定这一轮没有信号了」（`endedBy = stale`）给出：看门狗的
 * `stalled` 只是提示，节点还在干活，不是失联。
 */

export const END_REASONS = [
  "reported",
  "unreported",
  "error",
  "exited",
  "lost",
  "start_failed",
  "stopped",
  "host_lost",
] as const;

export type EndReason = (typeof END_REASONS)[number];

export interface EndFacts {
  /** `wait` 的终态；child-done 一律是 `done`。 */
  readonly status: "done" | "failed";
  /** `wait` 的原因码（`turnFailed`、`turnInterrupted`、`launch_failed`、投递拒绝码……）。 */
  readonly reason?: string | undefined;
  /** 有结果 `post` 或 `ready` 报告。 */
  readonly reported: boolean;
  readonly agent?:
    | Pick<
        AgentStatus,
        "state" | "errored" | "interrupted" | "endedBy" | "hostLost"
      >
    | undefined;
}

/** 投递阶段就没成的原因：`launch_failed`、`deliveryCancelled` / `deliveryExpired` 与门链的大写拒绝码。 */
function startFailed(reason: string | undefined): boolean {
  if (reason === undefined) return false;
  return (
    reason === LAUNCH_FAILED_REASON ||
    reason === "deliveryCancelled" ||
    reason === "deliveryExpired" ||
    reason === "host_offline" ||
    /^[A-Z][A-Z0-9_]+$/.test(reason)
  );
}

export function classifyEnd(facts: EndFacts): EndReason {
  if (facts.reported) return "reported";
  // 声明了交付要求的成员两次结束都没有报告（`delivery/unreported.ts`）。
  if (facts.reason === "unreported") return "unreported";
  if (startFailed(facts.reason)) return "start_failed";
  const agent = facts.agent;
  if (agent?.endedBy === "stale") return "lost";
  // 目标机上已经没有这个会话（重启、被别处结束，契约 §153）：不是它自己退出，
  // 也没有证据说它没做完——协调者重新派活，不是原样重试。
  if (agent?.endedBy === "terminated" && agent.hostLost === true) {
    return "host_lost";
  }
  if (agent?.endedBy === "terminated") return "exited";
  if (
    agent?.endedBy === "modelError" ||
    agent?.errored === true ||
    agent?.state === "error"
  ) {
    return "error";
  }
  if (
    agent?.interrupted === true ||
    facts.reason === "turnInterrupted" ||
    facts.reason === "stopped" ||
    facts.reason === "nodeDeleted"
  ) {
    return "stopped";
  }
  return facts.status === "failed" ? "error" : "unreported";
}

/** 接在结果说明后面的一句固定英文；只有 error / exited / lost / host_lost 有。 */
export function endNote(reason: EndReason): string | undefined {
  switch (reason) {
    case "error":
    case "exited":
      return "You may retry once.";
    case "host_lost":
      return "The execution host no longer has its session; dispatch the work again.";
    case "lost":
      return "Not proven to have exited; do not retry automatically — check its output or ask the user.";
    default:
      return undefined;
  }
}

/**
 * 这一轮有没有交过结果：`since`（这一轮开始干活的时刻，秒）之后的 `task:<id>:result…`
 * `post`，或最近一个任务行的 `ready` 报告且那一行在这一轮里还没结束。不给 `since` 时不限时间。
 */
export function hasReported(
  database: DatabaseSync,
  nodeId: string,
  since?: number,
): boolean {
  const floor = since ?? 0;
  const posted = database
    .prepare(
      "SELECT 1 FROM agent_mailbox WHERE source_node_id = ? AND message_key GLOB 'task:*:result*' AND created_at >= ? LIMIT 1",
    )
    .get(nodeId, floor);
  if (posted !== undefined) return true;
  const row = database
    .prepare(
      "SELECT report_json FROM workflow_task_runs WHERE node_id = ? AND (ended_at IS NULL OR ended_at >= ?) ORDER BY started_at DESC LIMIT 1",
    )
    .get(nodeId, floor) as { report_json: string | null } | undefined;
  if (row?.report_json === null || row === undefined) return false;
  try {
    return (
      (JSON.parse(row.report_json) as { state?: unknown }).state === "ready"
    );
  } catch {
    return false;
  }
}
