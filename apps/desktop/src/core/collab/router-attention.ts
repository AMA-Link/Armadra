import type { DatabaseSync } from "node:sqlite";
import { type AttentionClass, attentionClass } from "@armadra/shared";
import { getAgentStatus } from "../agent/status";
import type { RouterEvent } from "./router-events";

/**
 * 事件的注意事项分类与来源编号（契约 §139）。分类用共享层的 `attentionClass`，
 * 与任务行、抽屉同一份规则；事实从事件本身（种类、id、一行内容）和库里读：
 * 报告事件看那条报告的状态，看门狗事件看原因，`task-done` 看成败。
 */
export interface EventAttention {
  readonly class: AttentionClass;
  /** 来源编号（不带 `#`）：报告 / 交回 / 工作项；没有为 `null`。 */
  readonly sourceRef: string | null;
}

/** 卡片上的一行：事件加分类与来源编号。 */
export interface CardEvent extends RouterEvent {
  readonly attention: EventAttention;
}

/** `report` / `attention` 事件一行内容末尾的 `#<工作项>:r<n>`。 */
const TRAILING_REF = /#([A-Za-z0-9._-]+:r\d+)\s*$/;

function stallReason(event: RouterEvent) {
  if (event.id.startsWith("all-waiting:")) return "allWaiting" as const;
  const reason = event.id.split(":")[2];
  return reason === "stalled" ||
    reason === "idleWaiting" ||
    reason === "needsHuman"
    ? reason
    : undefined;
}

export function eventAttention(
  database: DatabaseSync,
  event: RouterEvent,
): EventAttention {
  const ref = TRAILING_REF.exec(event.summary)?.[1] ?? null;
  let reportState: string | undefined;
  if (ref !== null) {
    const at = ref.lastIndexOf(":r");
    const row = database
      .prepare(
        "SELECT state FROM work_item_reports WHERE task_id = ? AND n = ?",
      )
      .get(ref.slice(0, at), Number(ref.slice(at + 2))) as
      { state: string } | undefined;
    reportState = row?.state;
  }
  const stalled = event.kind === "stalled" ? stallReason(event) : undefined;
  // 看门狗说「等人太久」时，成员停在额度上就是额度问题，不是要人决定的事。
  const blockReason =
    event.kind === "stalled" &&
    stalled === "needsHuman" &&
    event.sourceNodeId !== null
      ? (() => {
          const status = getAgentStatus(database, event.sourceNodeId);
          return status?.state === "blocked" ? status.blockReason : undefined;
        })()
      : undefined;
  const cls = attentionClass({
    eventKind: event.kind,
    reportState,
    taskStatus:
      event.kind === "task-done" && event.id.endsWith(":failed")
        ? "failed"
        : undefined,
    // 全员空等没有成员，只是「卡住」；其余看门狗事件按原因。
    stalled: stalled === "needsHuman" ? undefined : stalled,
    blockReason,
  });
  const sourceRef =
    ref ??
    (event.kind === "handback" && event.itemId !== null
      ? `${event.itemId}:h`
      : event.itemId);
  return { class: cls, sourceRef };
}
