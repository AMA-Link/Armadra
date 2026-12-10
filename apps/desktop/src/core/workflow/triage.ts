import type { DatabaseSync } from "node:sqlite";
import {
  type AttentionClass,
  type WorkItemStage,
  attentionClass,
} from "@armadra/shared";
import { getAgentStatus } from "../agent/status";
import type { TaskRun } from "./task-runs";

/**
 * 任务行的注意事项分类（契约 §139）：类用共享层的 `attentionClass`，来源编号是
 * 这一类背后的那条记录——交回 `<工作项>:h`，其余类取最近一条报告 `<工作项>:r<n>`，
 * 还没有报告就是工作项 id。`other` 没有来源编号。
 */
export interface Triage {
  readonly class: AttentionClass;
  readonly sourceRef: string | null;
}

/** 成员此刻停在额度 / 限流 / 未登录上：原因，否则 `undefined`。 */
export function blockReasonOf(database: DatabaseSync, nodeId: string) {
  const status = getAgentStatus(database, nodeId);
  return status?.state === "blocked" ? status.blockReason : undefined;
}

export function triageOf(
  database: DatabaseSync,
  run: TaskRun,
  stage: WorkItemStage,
): Triage {
  // 交回只在这一项还在进行时算「要决定」：结束之后它已经处理过了。
  const handback = run.handback !== null && run.status === "running";
  const cls = attentionClass({
    stage,
    blockReason: blockReasonOf(database, run.nodeId),
    handback,
    taskStatus: run.status,
  });
  if (cls === "other") return { class: cls, sourceRef: null };
  if (handback && cls === "decision") {
    return { class: cls, sourceRef: `${run.taskId}:h` };
  }
  const top = database
    .prepare("SELECT MAX(n) AS n FROM work_item_reports WHERE task_id = ?")
    .get(run.taskId) as { n: number | null } | undefined;
  return {
    class: cls,
    sourceRef:
      top?.n === null || top?.n === undefined
        ? run.taskId
        : `${run.taskId}:r${Number(top.n)}`,
  };
}
