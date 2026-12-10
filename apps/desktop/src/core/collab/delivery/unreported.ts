import type { DatabaseSync } from "node:sqlite";
import type { WorkItemDelivery } from "@armadra/shared";
import { type TaskRun, taskRun } from "../../workflow/task-runs";
import { recordReport } from "../../workflow/work-items";
import { hasReported } from "../end-reason";
import { loadNode } from "../nodes";
import { ASK_KEY_PREFIX } from "../mailbox";
import { type CollabContext, nowDate, nowSeconds } from "../service";
import { enqueue } from "../send-queue";
import { uuidV7 } from "../../workspaces/support";
import { declaresDelivery } from "./checks";

/**
 * 「一轮干净结束但没报告」的状态机（设计稿 §2.5，契约 §135）。只对声明了交付要求
 * 的工作项生效：第一次干净结束没有报告 → core 提醒一次；再干净结束一次仍没有
 * → 行落 `failed`（原因 `unreported`），core 代写一条 `blocked` 报告，阶段是
 * `person/blocked`。没声明要求的工作项照旧答 `done` + `unreported`。
 */

export type UnreportedStep = "remind" | "escalate";

/** 升级时 core 代写的那条报告摘要。 */
export const UNREPORTED_SUMMARY = "未报告：成员两次结束都没有交付报告。";
export const UNREPORTED_REASON = "unreported";

function unansweredAsk(database: DatabaseSync, nodeId: string): boolean {
  const row = database
    .prepare(
      "SELECT 1 FROM agent_mailbox WHERE source_node_id = ? AND target_node_id = ? " +
        "AND message_key LIKE ? AND acknowledged_at IS NULL LIMIT 1",
    )
    .get(nodeId, nodeId, `${ASK_KEY_PREFIX}%`);
  return row !== undefined;
}

/**
 * 成员这一轮干净结束了，要不要动：`undefined` 是照旧（没声明要求，或成员已经
 * 交代过了：交了结果、报了 ready / blocked / failed / waiting、有待决问题、有
 * 未答的 ask——等的是人或上级）。只读。
 */
export function unreportedStep(
  database: DatabaseSync,
  run: TaskRun,
): UnreportedStep | undefined {
  if (!declaresDelivery(run)) return undefined;
  if (hasReported(database, run.nodeId, Math.floor(run.startedAt / 1000))) {
    return undefined;
  }
  const state = run.report?.state;
  if (state === "blocked" || state === "failed" || state === "waiting") {
    // 升级时 core 自己写的 blocked 也在这里：已经升级过，不再提醒。
    return run.delivery?.unreported?.escalatedAt === undefined
      ? undefined
      : "escalate";
  }
  if (run.attention !== null || unansweredAsk(database, run.nodeId)) {
    return undefined;
  }
  return run.delivery?.unreported === undefined ? "remind" : "escalate";
}

function emptyDelivery(now: string): WorkItemDelivery {
  return {
    accepted: false,
    at: now,
    via: "report",
    headOid: null,
    attempts: 0,
    checks: [],
    warnings: [],
  };
}

function setDelivery(
  database: DatabaseSync,
  taskId: string,
  delivery: WorkItemDelivery,
): void {
  database
    .prepare(
      "UPDATE workflow_task_runs SET delivery_json = ? WHERE task_id = ?",
    )
    .run(JSON.stringify(delivery), taskId);
}

/** 提醒正文：固定英文，说明要求是什么、先提交再用哪条命令报告。 */
export function nudgeBody(run: TaskRun): string {
  const expect = run.expect;
  const needs: string[] = [];
  if (expect?.commit === true) {
    needs.push("all changes committed and the worktree clean");
  }
  if ((expect?.files.length ?? 0) > 0) {
    needs.push(`these files exist: ${expect!.files.join(", ")}`);
  }
  if (expect?.note === true) {
    needs.push("a summary of what you did in the report");
  }
  return [
    "Your last turn ended without a delivery report.",
    `Delivery requires: ${needs.join("; ")}.`,
    "Commit first, then report: armadra-hook canvas report --state ready --summary '<what you did>'.",
    "If you cannot finish, report --state blocked or failed instead.",
  ].join("\n");
}

/**
 * 提醒一次。条件更新 `remindedAt`（原来为空才写），写成了才入队，所以 `wait`
 * 与 `task-watch` 同时看到也只投一条。答：`reminded`（刚投）、`already`（早已
 * 提醒过）、`no-coordinator`（协调者已不在，调用方直接升级）。
 */
export function remindUnreported(
  context: CollabContext,
  run: TaskRun,
): "reminded" | "already" | "no-coordinator" {
  const database = context.database;
  const fresh = taskRun(database, run.taskId) ?? run;
  if (fresh.delivery?.unreported !== undefined) return "already";
  const coordinator = loadNode(database, fresh.coordinatorNodeId);
  const member = loadNode(database, fresh.nodeId);
  if (coordinator === undefined || member === undefined) {
    return "no-coordinator";
  }
  const now = nowDate(context).toISOString();
  const base = fresh.delivery ?? emptyDelivery(now);
  setDelivery(database, fresh.taskId, {
    ...base,
    unreported: { remindedAt: now },
  });
  enqueue(database, {
    id: uuidV7(),
    workspaceId: member.workspaceId,
    sourceNodeId: coordinator.id,
    targetNodeId: member.id,
    origin: "delivery-nudge",
    messageKey: `delivery-nudge:${fresh.startedAt}:${fresh.taskId}`.slice(
      0,
      128,
    ),
    body: nudgeBody(fresh),
    hops: 0,
    trail: [],
    now: nowSeconds(context),
    state: "queued",
  });
  context.nudge?.(member.id);
  return "reminded";
}

/**
 * 升级：core 代写一条 `blocked` 报告并记 `escalatedAt`。阶段函数里 `blocked` 排在
 * 任务行 `failed` 前面，所以阶段是 `person/blocked`，不用改阶段函数。幂等。
 */
export function escalateUnreported(
  context: CollabContext,
  run: TaskRun,
): TaskRun {
  const database = context.database;
  const fresh = taskRun(database, run.taskId) ?? run;
  if (fresh.delivery?.unreported?.escalatedAt !== undefined) return fresh;
  const now = nowDate(context);
  const base = fresh.delivery ?? emptyDelivery(now.toISOString());
  setDelivery(database, fresh.taskId, {
    ...base,
    unreported: {
      remindedAt: base.unreported?.remindedAt ?? now.toISOString(),
      escalatedAt: now.toISOString(),
    },
  });
  return recordReport(database, fresh.taskId, {
    state: "blocked",
    summary: UNREPORTED_SUMMARY,
    attention: undefined,
    nowMs: now.getTime(),
  });
}
