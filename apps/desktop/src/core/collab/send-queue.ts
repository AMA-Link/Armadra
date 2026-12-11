import type { DatabaseSync } from "node:sqlite";

/**
 * `agent_send_queue` —— 排在别人终端前面的那一队（设计 `agent-delivery.md` §4.6）。
 *
 * 这个模块只管表。门链在 `control/send.ts`，出队的时机在 `send-pump.ts`；把
 * SQL 单独放在这里的理由只有一条：**容量检查与插入必须是同一条语句**。分成
 * 「先数一数，再插一条」的两步，两个 Agent 同时投同一个目标就会双双通过，而
 * 16 这个上限存在的全部意义就是它不能被突破（§4.6 的容量一行，与
 * `mailbox.ts` 的条件插入同一手法）。
 *
 * 一条 `send` 不管投没投出去都在这张表里留一行：直接投出去的那些落 `done`，
 * 排队的落 `queued`。这不是记账癖——`--key` 的幂等要对**两种**结果都成立，
 * 而「已经投过了」的证据只能来自一张表。出队重跑门链时走的也是同一行，所以
 * 第一条任务与第二条任务真的是同一条路（§8.3 第 4 条）。
 */

/** 五分钟。五分钟前的指令投进去多半已经过时（契约 §5.7 第 9 条）。 */
export const SEND_QUEUE_TTL_SECONDS = 300;

/** 每个目标最多排这么多；满了回 `QUEUE_FULL`。 */
export const SEND_QUEUE_MAX_PER_TARGET = 16;

/** 三条入口，一条队列（§4.6、§5 第 1 条）。 */
export type QueueOrigin =
  | "send"
  | "mailbox-wake"
  | "first-task"
  | "run-task"
  // 子会话完成回流（Armadra#1062 S6，`child-done.ts`）。
  | "child-done"
  // worker 向上级提问与上级的回答（Armadra#1091，`control/ask.ts`）。
  | "ask"
  | "ask-reply"
  // 声明了交付要求的成员一轮干净结束却没有报告：core 提醒一次（`delivery/unreported.ts`）。
  | "delivery-nudge"
  // 汇合冲突交回成员（`delivery/integrate.ts`，契约 §138）。
  | "integrate-conflict";

export type QueueState =
  "queued" | "delivering" | "done" | "cancelled" | "expired";

/**
 * 终态是谁定的（迁移 0029，设计 `cli-collaboration.md` §4）。`''` 是投出去的
 * 行与 0029 之前的旧行；`source` 是发送方已经知道的那些——它自己取消的，或者
 * 发送当下就拿到了拒绝回执的。只有后三种要往发送方的收件箱写回执。
 */
export type SettledBy = "" | "source" | "target" | "gate" | "sweep";

/** 还在排的那些状态。容量只数这两个。 */
const PENDING: readonly QueueState[] = ["queued", "delivering"];

export interface QueueItem {
  readonly id: string;
  readonly workspaceId: string;
  readonly sourceNodeId: string | null;
  readonly sourceKind?: "controller";
  readonly controllerId?: string;
  readonly runId?: string;
  readonly taskId?: string;
  readonly targetNodeId: string;
  readonly origin: QueueOrigin;
  readonly messageKey?: string;
  readonly body: string;
  readonly hops: number;
  /** 来源节点 id 链，最近的一跳在前（§7）。 */
  readonly trail: readonly string[];
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly attempts: number;
  readonly state: QueueState;
  /** 上一次没投出去的 code。排队回执里的 `reason` 就是它。 */
  readonly lastReason?: string;
  readonly settledBy: SettledBy;
  /** 发送时给了 `--unverified`：出队时同样按它放行（没有状态通道的目标）。 */
  readonly unverified?: boolean;
  /** 终态回执写进发送方收件箱的时刻；还没写就没有。 */
  readonly notifiedAt?: number;
}

interface QueueRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly source_node_id: string | null;
  readonly source_kind: string;
  readonly controller_id: string | null;
  readonly run_id: string | null;
  readonly task_id: string | null;
  readonly target_node_id: string;
  readonly origin: string;
  readonly message_key: string | null;
  readonly body: string;
  readonly hops: number;
  readonly trail: string;
  readonly created_at: number;
  readonly expires_at: number;
  readonly attempts: number;
  readonly state: string;
  readonly last_reason: string | null;
  readonly settled_by: string;
  readonly notified_at: number | null;
  readonly unverified: number;
}

/** 插入时写的那些。`settled_by` / `notified_at` 只在结束时由 UPDATE 写。 */
const INSERT_COLUMNS =
  "id, workspace_id, source_node_id, target_node_id, origin, message_key, body, " +
  "hops, trail, created_at, expires_at, attempts, state, last_reason, source_kind, controller_id, run_id, task_id, unverified";

const COLUMNS = `${INSERT_COLUMNS}, settled_by, notified_at`;

function itemOf(row: QueueRow): QueueItem {
  let trail: string[] = [];
  try {
    const parsed = JSON.parse(row.trail) as unknown;
    if (Array.isArray(parsed)) {
      trail = parsed.filter(
        (entry): entry is string => typeof entry === "string",
      );
    }
  } catch {
    trail = [];
  }
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    sourceNodeId: row.source_node_id,
    ...(row.source_kind === "controller"
      ? {
          sourceKind: "controller" as const,
          controllerId: row.controller_id!,
          runId: row.run_id!,
          taskId: row.task_id!,
        }
      : {}),
    targetNodeId: row.target_node_id,
    origin: row.origin as QueueOrigin,
    ...(row.message_key === null ? {} : { messageKey: row.message_key }),
    body: row.body,
    hops: Number(row.hops),
    trail,
    createdAt: Number(row.created_at),
    expiresAt: Number(row.expires_at),
    attempts: Number(row.attempts),
    state: row.state as QueueState,
    ...(row.last_reason === null ? {} : { lastReason: row.last_reason }),
    settledBy: row.settled_by as SettledBy,
    ...(Number(row.unverified) === 1 ? { unverified: true } : {}),
    ...(row.notified_at === null
      ? {}
      : { notifiedAt: Number(row.notified_at) }),
  };
}

export interface NewQueueItem {
  readonly id: string;
  readonly workspaceId: string;
  readonly sourceNodeId: string | null;
  readonly sourceKind?: "controller";
  readonly controllerId?: string;
  readonly runId?: string;
  readonly taskId?: string;
  readonly targetNodeId: string;
  readonly origin: QueueOrigin;
  readonly messageKey?: string | undefined;
  readonly body: string;
  readonly hops: number;
  readonly trail: readonly string[];
  readonly now: number;
  /** 直接投出去的那一条一落库就是 `done`；排队的是 `queued`。 */
  readonly state: Extract<QueueState, "queued" | "done">;
  readonly lastReason?: string | undefined;
  /** `send --unverified`：排队项出队时带回。 */
  readonly unverified?: boolean;
}

export type InsertOutcome =
  /** 新的一行。 */
  | { readonly kind: "inserted"; readonly item: QueueItem }
  /** 同源、同目标、同 key、同正文的重发：原来那一行原样答回去。 */
  | { readonly kind: "duplicate"; readonly item: QueueItem }
  /** 同 key 不同正文。 */
  | { readonly kind: "conflict"; readonly item: QueueItem }
  /** 目标排满了。 */
  | { readonly kind: "full" };

/**
 * 插入一条，容量检查与插入是同一条语句。
 *
 * `--key` 的幂等在这条语句**之前**回答，理由是幂等的窗口比「还在排队」宽：
 * 一条刚刚投出去的 `done` 行同样要挡住同 key 的重发，否则「重试是安全的」这
 * 句话在直接投递那条路上就不成立（§3.3）。
 */
export function enqueue(
  database: DatabaseSync,
  item: NewQueueItem,
): InsertOutcome {
  if (item.sourceKind === "controller") {
    if (
      item.sourceNodeId !== null ||
      !item.controllerId ||
      !item.runId ||
      !item.taskId
    )
      throw new Error(
        "Controller queue items require run ownership, never a node source",
      );
    const previous = database
      .prepare(
        `SELECT ${COLUMNS} FROM agent_send_queue WHERE source_kind = 'controller' AND controller_id = ? AND run_id = ? AND task_id = ?`,
      )
      .get(item.controllerId, item.runId, item.taskId) as QueueRow | undefined;
    if (previous)
      return previous.body === item.body
        ? { kind: "duplicate", item: itemOf(previous) }
        : { kind: "conflict", item: itemOf(previous) };
  } else if (item.messageKey !== undefined) {
    const existing = findByKey(
      database,
      item.sourceNodeId!,
      item.targetNodeId,
      item.messageKey,
      item.now,
    );
    if (existing !== undefined) {
      return existing.body === item.body
        ? { kind: "duplicate", item: existing }
        : { kind: "conflict", item: existing };
    }
  }
  const expiresAt = item.now + SEND_QUEUE_TTL_SECONDS;
  const changes = database
    .prepare(
      `INSERT OR IGNORE INTO agent_send_queue (${INSERT_COLUMNS}) ` +
        "SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ? WHERE " +
        "(SELECT COUNT(*) FROM agent_send_queue WHERE target_node_id = ? " +
        "AND state IN ('queued','delivering') AND expires_at > ?) < ?",
    )
    .run(
      item.id,
      item.workspaceId,
      item.sourceNodeId,
      item.targetNodeId,
      item.origin,
      item.messageKey ?? null,
      item.body,
      item.hops,
      JSON.stringify([...item.trail]),
      item.now,
      expiresAt,
      item.state,
      item.lastReason ?? null,
      item.sourceKind ?? "node",
      item.controllerId ?? null,
      item.runId ?? null,
      item.taskId ?? null,
      item.unverified === true ? 1 : 0,
      item.targetNodeId,
      item.now,
      SEND_QUEUE_MAX_PER_TARGET,
    );
  if (Number(changes.changes) === 0) return { kind: "full" };
  const stored = byId(database, item.id);
  return stored === undefined
    ? { kind: "full" }
    : { kind: "inserted", item: stored };
}

export function byId(
  database: DatabaseSync,
  id: string,
): QueueItem | undefined {
  const row = database
    .prepare(`SELECT ${COLUMNS} FROM agent_send_queue WHERE id = ?`)
    .get(id) as QueueRow | undefined;
  return row === undefined ? undefined : itemOf(row);
}

/** 同源、同目标、同 key 的最近一条，还在幂等窗口里的。 */
export function findByKey(
  database: DatabaseSync,
  sourceNodeId: string,
  targetNodeId: string,
  messageKey: string,
  now: number,
): QueueItem | undefined {
  const row = database
    .prepare(
      `SELECT ${COLUMNS} FROM agent_send_queue WHERE source_node_id = ? ` +
        "AND target_node_id = ? AND message_key = ? AND expires_at > ? " +
        "AND state IN ('queued','delivering','done') ORDER BY created_at DESC LIMIT 1",
    )
    .get(sourceNodeId, targetNodeId, messageKey, now) as QueueRow | undefined;
  return row === undefined ? undefined : itemOf(row);
}

/** 这个目标还排着的那些，最早的在前。 */
export function pendingFor(
  database: DatabaseSync,
  targetNodeId: string,
  now: number,
): QueueItem[] {
  const rows = database
    .prepare(
      `SELECT ${COLUMNS} FROM agent_send_queue WHERE target_node_id = ? ` +
        "AND state IN ('queued','delivering') AND expires_at > ? ORDER BY created_at, id",
    )
    .all(targetNodeId, now) as unknown as QueueRow[];
  return rows.map(itemOf);
}

/** 这个目标排着几条。节点头的「排队 N」用它。 */
export function pendingCountFor(
  database: DatabaseSync,
  targetNodeId: string,
  now: number,
): number {
  const row = database
    .prepare(
      "SELECT COUNT(*) AS total FROM agent_send_queue WHERE target_node_id = ? " +
        "AND state IN ('queued','delivering') AND expires_at > ?",
    )
    .get(targetNodeId, now) as { total: number };
  return Number(row.total);
}

/** 一条排队项在它那个目标的队伍里排第几（从 1 数）。 */
export function positionOf(
  database: DatabaseSync,
  item: QueueItem,
  now: number,
): number {
  const row = database
    .prepare(
      "SELECT COUNT(*) AS before FROM agent_send_queue WHERE target_node_id = ? " +
        "AND state IN ('queued','delivering') AND expires_at > ? " +
        "AND (created_at < ? OR (created_at = ? AND id <= ?))",
    )
    .get(item.targetNodeId, now, item.createdAt, item.createdAt, item.id) as {
    before: number;
  };
  return Math.max(1, Number(row.before));
}

/** 发起者的待投列表（`canvas outbox`）。 */
export function outboxFor(
  database: DatabaseSync,
  sourceNodeId: string,
  targetNodeId: string | undefined,
  limit: number,
  now: number,
): QueueItem[] {
  const rows = database
    .prepare(
      `SELECT ${COLUMNS} FROM agent_send_queue WHERE source_node_id = ? ` +
        "AND state IN ('queued','delivering') AND expires_at > ? " +
        (targetNodeId === undefined ? "" : "AND target_node_id = ? ") +
        "ORDER BY created_at, id LIMIT ?",
    )
    .all(
      ...(targetNodeId === undefined
        ? [sourceNodeId, now, limit]
        : [sourceNodeId, now, targetNodeId, limit]),
    ) as unknown as QueueRow[];
  return rows.map(itemOf);
}

/**
 * `queued → delivering`，一条 SQL。
 *
 * 串行门就是这一条：同一目标同时只有一条 `delivering`，而「有没有别人正在投」
 * 这个问题不能由两次查询回答。返回 `false` 表示这一条已经被别人拿走了、取消
 * 了、或者过期了。
 */
export function claim(
  database: DatabaseSync,
  id: string,
  targetNodeId: string,
  now: number,
): QueueItem | undefined {
  const changes = database
    .prepare(
      "UPDATE agent_send_queue SET state = 'delivering', attempts = attempts + 1 " +
        "WHERE id = ? AND state = 'queued' AND expires_at > ? " +
        "AND NOT EXISTS (SELECT 1 FROM agent_send_queue other " +
        "WHERE other.target_node_id = ? AND other.state = 'delivering')",
    )
    .run(id, now, targetNodeId);
  return Number(changes.changes) === 0 ? undefined : byId(database, id);
}

/**
 * 投出去了 / 被取消了 / 过期了。`settledBy` 说的是这个终态是谁定的：出队时
 * 门链拒绝的那几处写 `gate`，它们要给发送方一条回执（§4）；投出去的不写。
 */
export function settle(
  database: DatabaseSync,
  id: string,
  state: QueueState,
  reason?: string,
  settledBy: SettledBy = "",
): void {
  database
    .prepare(
      "UPDATE agent_send_queue SET state = ?, last_reason = ?, settled_by = ? WHERE id = ?",
    )
    .run(state, reason ?? null, settledBy, id);
}

/** 没投成，退回队列，记下这一次的 code。 */
export function requeue(
  database: DatabaseSync,
  id: string,
  reason: string,
): void {
  database
    .prepare(
      "UPDATE agent_send_queue SET state = 'queued', last_reason = ? " +
        "WHERE id = ? AND state IN ('queued','delivering')",
    )
    .run(reason, id);
}

/**
 * 发起者取消自己的一条。只有还在排的才取消得掉——已经写进 PTY 的那条收不回来，
 * 说「取消了」就是撒谎。
 */
export function cancelOwn(
  database: DatabaseSync,
  sourceNodeId: string,
  id: string,
): boolean {
  const changes = database
    .prepare(
      "UPDATE agent_send_queue SET state = 'cancelled', settled_by = 'source' " +
        "WHERE id = ? AND source_node_id = ? AND state = 'queued'",
    )
    .run(id, sourceNodeId);
  return Number(changes.changes) > 0;
}

/**
 * 结束了、该给发送方一条回执、而回执还没写的那些（`cli-collaboration.md` §4）。
 * 最早结束的在前。
 */
export function settledUnnotified(database: DatabaseSync): QueueItem[] {
  const rows = database
    .prepare(
      `SELECT ${COLUMNS} FROM agent_send_queue WHERE state IN ('cancelled','expired') ` +
        "AND settled_by IN ('target','gate','sweep') AND notified_at IS NULL " +
        "ORDER BY created_at, id",
    )
    .all() as unknown as QueueRow[];
  return rows.map(itemOf);
}

/**
 * 认领一条回执：把 `notified_at` 写上，返回这一次是不是自己认领到的。先认领
 * 再写，回执就最多一条——两次清扫撞在一起时，后到的那一次在这里落空。
 */
export function markNotified(
  database: DatabaseSync,
  id: string,
  now: number,
): boolean {
  const changes = database
    .prepare(
      "UPDATE agent_send_queue SET notified_at = ? WHERE id = ? AND notified_at IS NULL",
    )
    .run(now, id);
  return Number(changes.changes) > 0;
}

/**
 * 过期清扫，三步：排过头的标 `expired`（`settled_by = 'sweep'`）→ `notify`
 * 写回执 → 终态里放够久的删掉。
 *
 * 删的只有两种：回执已经写过的，以及根本不需要回执的（`settled_by` 为空——投
 * 出去的与 0029 之前的旧行——或者 `source`）。回执没写成的那些留着，下一遍
 * 清扫再写，不会因为删得早而让发送方永远不知道。
 *
 * 不轮询队列本身（出队由 `agent.status` 驱动），这一遍只是让表不会无限长，
 * 并让「五分钟前那条指令」有一个明确的死亡时刻而不是永远等着（§4.6）。
 */
export function expireQueue(
  database: DatabaseSync,
  now: number,
  notify?: () => void,
): number {
  const expired = database
    .prepare(
      "UPDATE agent_send_queue SET state = 'expired', settled_by = 'sweep' " +
        "WHERE expires_at <= ? AND state IN ('queued','delivering')",
    )
    .run(now);
  notify?.();
  database
    .prepare(
      "DELETE FROM agent_send_queue WHERE state IN ('done','cancelled','expired') " +
        "AND expires_at <= ? AND (notified_at IS NOT NULL OR settled_by IN ('','source'))",
    )
    .run(now - SEND_QUEUE_TTL_SECONDS);
  return Number(expired.changes);
}

/**
 * 目标所在的电脑断着：把它还排着的项的原因记成 `host_offline`（契约 §153）。排队时
 * 的原因可能是别的（`TARGET_BUSY`），而排到过期时回执要说的是够不着。返回改了几条。
 */
export function markHostOffline(
  database: DatabaseSync,
  targetNodeId: string,
): number {
  const changes = database
    .prepare(
      "UPDATE agent_send_queue SET last_reason = 'host_offline' " +
        "WHERE target_node_id = ? AND state = 'queued' " +
        "AND COALESCE(last_reason, '') <> 'host_offline'",
    )
    .run(targetNodeId);
  return Number(changes.changes);
}

/** 节点没能启动时，排在它前面的那些结算成的原因码（契约 §52）。 */
export const LAUNCH_FAILED_REASON = "launch_failed";

/**
 * 目标节点自动重试一次之后仍然没起来（界面第二波 §8.3）：把还排着的结算掉，
 * 不让第一条任务与之后的 `send` 等满五分钟才过期。
 *
 * 终态是 `cancelled`、`settled_by = 'gate'`、原因 {@link LAUNCH_FAILED_REASON}：
 * 回执照常写回发送方，`wait --task` 据此答 `failed`。已经在投的那一条
 * （`delivering`）不动，它的结果由投递自己定。返回结算了几条。
 */
export function failLaunch(
  database: DatabaseSync,
  targetNodeId: string,
): number {
  const changes = database
    .prepare(
      "UPDATE agent_send_queue SET state = 'cancelled', settled_by = 'gate', last_reason = ? " +
        "WHERE target_node_id = ? AND state = 'queued'",
    )
    .run(LAUNCH_FAILED_REASON, targetNodeId);
  return Number(changes.changes);
}

/** 队列里当前有没有任何行（空闲清扫的零开销快路径）。 */
export function hasQueueRows(database: DatabaseSync): boolean {
  return (
    database.prepare("SELECT 1 FROM agent_send_queue LIMIT 1").get() !==
    undefined
  );
}

/** 还排着的目标，出队泵扫一遍时问它。 */
export function targetsWithPending(
  database: DatabaseSync,
  now: number,
): string[] {
  const rows = database
    .prepare(
      "SELECT DISTINCT target_node_id FROM agent_send_queue " +
        "WHERE state = 'queued' AND expires_at > ?",
    )
    .all(now) as unknown as { target_node_id: string }[];
  return rows.map((row) => row.target_node_id);
}

export { PENDING as QUEUE_PENDING_STATES };

/** Display/lease identity, never a synthetic node ID in persisted source columns. */
export function queueActorId(item: QueueItem): string {
  return item.sourceKind === "controller"
    ? item.controllerId!
    : item.sourceNodeId!;
}
export function queueActorFields(item: QueueItem) {
  return item.sourceKind === "controller"
    ? {
        sourceKind: "controller" as const,
        controllerId: item.controllerId!,
        runId: item.runId!,
        taskId: item.taskId!,
      }
    : {};
}
