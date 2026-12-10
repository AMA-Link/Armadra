import type { DatabaseSync } from "node:sqlite";
import type { IntegrationRunWire } from "@armadra/shared";

/**
 * 汇合的两张表（迁移 0078，设计稿 §1.2）：`integration_runs` 一次运行一行，
 * `integration_items` 每个工作项一行。这里只有存取；合并本身在 `integrate.ts`。
 * 每合一项落一次库，进程死在两项之间时下一次调用从第一个没合的项继续。
 */

export const INTEGRATION_STATUSES = [
  "idle",
  "merged",
  "partial",
  "conflicted",
] as const;
export type IntegrationStatus = (typeof INTEGRATION_STATUSES)[number];

export const INTEGRATION_ITEM_STATES = [
  "pending",
  "merged",
  "conflicted",
  "skipped",
] as const;
export type IntegrationItemState = (typeof INTEGRATION_ITEM_STATES)[number];

/** 合并后检查命令的结果；不存输出（设计稿 D16）。 */
export interface IntegrationCheck {
  readonly exitCode: number | null;
  readonly durationMs: number;
  readonly timedOut: boolean;
  readonly headOid: string;
  readonly at: string;
}

export interface IntegrationRun {
  readonly runId: string;
  readonly workspaceId: string;
  readonly coordinatorNodeId: string;
  readonly branch: string;
  readonly worktreePath: string;
  readonly baseOid: string;
  readonly headOid: string;
  readonly status: IntegrationStatus;
  readonly check: IntegrationCheck | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface ConflictInfo {
  readonly files: readonly string[];
  readonly ours: { readonly branch: string; readonly oid: string };
  readonly theirs: { readonly branch: string; readonly oid: string };
  readonly resolverNodeId: string | null;
}

export interface IntegrationItem {
  readonly runId: string;
  readonly unitId: string;
  readonly position: number;
  readonly branch: string | null;
  readonly tipOid: string | null;
  readonly state: IntegrationItemState;
  readonly reason: string | null;
  readonly mergeOid: string | null;
  readonly conflict: ConflictInfo | null;
  readonly updatedAt: number;
}

interface RunRow {
  run_id: string;
  workspace_id: string;
  coordinator_node_id: string;
  branch: string;
  worktree_path: string;
  base_oid: string;
  head_oid: string;
  status: string;
  check_json: string | null;
  created_at: number;
  updated_at: number;
}

interface ItemRow {
  run_id: string;
  unit_id: string;
  position: number;
  branch: string | null;
  tip_oid: string | null;
  state: string;
  reason: string | null;
  merge_oid: string | null;
  conflict_json: string | null;
  updated_at: number;
}

function parsed<T>(text: string | null): T | null {
  if (text === null) return null;
  try {
    const value = JSON.parse(text) as unknown;
    return value !== null && typeof value === "object" ? (value as T) : null;
  } catch {
    return null;
  }
}

function runOf(row: RunRow): IntegrationRun {
  return {
    runId: row.run_id,
    workspaceId: row.workspace_id,
    coordinatorNodeId: row.coordinator_node_id,
    branch: row.branch,
    worktreePath: row.worktree_path,
    baseOid: row.base_oid,
    headOid: row.head_oid,
    status: row.status as IntegrationStatus,
    check: parsed<IntegrationCheck>(row.check_json),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function itemOf(row: ItemRow): IntegrationItem {
  return {
    runId: row.run_id,
    unitId: row.unit_id,
    position: Number(row.position),
    branch: row.branch,
    tipOid: row.tip_oid,
    state: row.state as IntegrationItemState,
    reason: row.reason,
    mergeOid: row.merge_oid,
    conflict: parsed<ConflictInfo>(row.conflict_json),
    updatedAt: Number(row.updated_at),
  };
}

const RUN_COLUMNS =
  "run_id, workspace_id, coordinator_node_id, branch, worktree_path, base_oid, head_oid, status, check_json, created_at, updated_at";
const ITEM_COLUMNS =
  "run_id, unit_id, position, branch, tip_oid, state, reason, merge_oid, conflict_json, updated_at";

export function integrationRun(
  database: DatabaseSync,
  runId: string,
): IntegrationRun | undefined {
  const row = database
    .prepare(`SELECT ${RUN_COLUMNS} FROM integration_runs WHERE run_id = ?`)
    .get(runId) as RunRow | undefined;
  return row === undefined ? undefined : runOf(row);
}

export function createIntegrationRun(
  database: DatabaseSync,
  input: Omit<IntegrationRun, "status" | "check" | "createdAt" | "updatedAt">,
  nowMs: number,
): IntegrationRun {
  database
    .prepare(
      `INSERT INTO integration_runs (${RUN_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, 'idle', NULL, ?, ?)`,
    )
    .run(
      input.runId,
      input.workspaceId,
      input.coordinatorNodeId,
      input.branch,
      input.worktreePath,
      input.baseOid,
      input.headOid,
      nowMs,
      nowMs,
    );
  return integrationRun(database, input.runId) as IntegrationRun;
}

export function updateIntegrationRun(
  database: DatabaseSync,
  runId: string,
  patch: {
    readonly headOid?: string;
    readonly status?: IntegrationStatus;
    readonly check?: IntegrationCheck | null;
    readonly worktreePath?: string;
  },
  nowMs: number,
): void {
  const sets: string[] = ["updated_at = ?"];
  const values: (string | number | null)[] = [nowMs];
  if (patch.headOid !== undefined) {
    sets.push("head_oid = ?");
    values.push(patch.headOid);
  }
  if (patch.status !== undefined) {
    sets.push("status = ?");
    values.push(patch.status);
  }
  if (patch.check !== undefined) {
    sets.push("check_json = ?");
    values.push(patch.check === null ? null : JSON.stringify(patch.check));
  }
  if (patch.worktreePath !== undefined) {
    sets.push("worktree_path = ?");
    values.push(patch.worktreePath);
  }
  database
    .prepare(`UPDATE integration_runs SET ${sets.join(", ")} WHERE run_id = ?`)
    .run(...values, runId);
}

export function integrationItems(
  database: DatabaseSync,
  runId: string,
): IntegrationItem[] {
  const rows = database
    .prepare(
      `SELECT ${ITEM_COLUMNS} FROM integration_items WHERE run_id = ? ORDER BY position, unit_id`,
    )
    .all(runId) as unknown as ItemRow[];
  return rows.map(itemOf);
}

export interface ItemWrite {
  readonly position: number;
  readonly branch: string | null;
  readonly tipOid: string | null;
  readonly state: IntegrationItemState;
  readonly reason?: string | null;
  readonly mergeOid?: string | null;
  readonly conflict?: ConflictInfo | null;
}

export function writeIntegrationItem(
  database: DatabaseSync,
  runId: string,
  unitId: string,
  write: ItemWrite,
  nowMs: number,
): void {
  database
    .prepare(
      `INSERT INTO integration_items (${ITEM_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ` +
        "ON CONFLICT(run_id, unit_id) DO UPDATE SET position = excluded.position, " +
        "branch = excluded.branch, tip_oid = excluded.tip_oid, state = excluded.state, " +
        "reason = excluded.reason, merge_oid = excluded.merge_oid, " +
        "conflict_json = excluded.conflict_json, updated_at = excluded.updated_at",
    )
    .run(
      runId,
      unitId,
      write.position,
      write.branch,
      write.tipOid,
      write.state,
      write.reason ?? null,
      write.mergeOid ?? null,
      write.conflict === undefined || write.conflict === null
        ? null
        : JSON.stringify(write.conflict),
      nowMs,
    );
}

/** 一个工作项所在的汇合行（页面的任务行用）；没进过汇合就是 undefined。 */
export function integrationOfItem(
  database: DatabaseSync,
  unitId: string,
):
  | { readonly run: IntegrationRun; readonly item: IntegrationItem }
  | undefined {
  const row = database
    .prepare(
      `SELECT ${ITEM_COLUMNS} FROM integration_items WHERE unit_id = ? ORDER BY updated_at DESC LIMIT 1`,
    )
    .get(unitId) as ItemRow | undefined;
  if (row === undefined) return undefined;
  const run = integrationRun(database, row.run_id);
  return run === undefined ? undefined : { run, item: itemOf(row) };
}

/** 一块画板上各次运行的汇合记录：协调者节点在这块画板上的那些。 */
export function integrationsForBoard(
  database: DatabaseSync,
  boardId: string,
): { run: IntegrationRun; items: IntegrationItem[] }[] {
  const rows = database
    .prepare(
      `SELECT ${RUN_COLUMNS.split(", ")
        .map((column) => `r.${column}`)
        .join(", ")} FROM integration_runs r ` +
        "JOIN nodes n ON n.id = r.coordinator_node_id WHERE n.board_id = ? ORDER BY r.updated_at DESC",
    )
    .all(boardId) as unknown as RunRow[];
  return rows.map((row) => ({
    run: runOf(row),
    items: integrationItems(database, row.run_id),
  }));
}

/** 一个节点作为协调者的汇合记录，新的在前。 */
export function integrationsOfCoordinator(
  database: DatabaseSync,
  nodeId: string,
): IntegrationRun[] {
  const rows = database
    .prepare(
      `SELECT ${RUN_COLUMNS} FROM integration_runs WHERE coordinator_node_id = ? ORDER BY updated_at DESC`,
    )
    .all(nodeId) as unknown as RunRow[];
  return rows.map(runOf);
}

/** 页面看到的一次运行的汇合记录（契约 §137.5）：不带冲突详情之外的任何正文。 */
export function integrationWire(
  run: IntegrationRun,
  items: readonly IntegrationItem[],
): IntegrationRunWire {
  return {
    runId: run.runId,
    branch: run.branch,
    worktree: run.worktreePath,
    baseOid: run.baseOid,
    headOid: run.headOid,
    status: run.status,
    check: run.check,
    updatedAt: new Date(run.updatedAt).toISOString(),
    items: items.map((item) => ({
      taskId: item.unitId,
      branch: item.branch,
      state: item.state,
      reason: item.reason,
      mergeOid: item.mergeOid,
      files: [...(item.conflict?.files ?? [])],
    })),
  };
}
