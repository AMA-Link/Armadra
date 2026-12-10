import { nodeCapability } from "../../agent/node-capability";
import { getContextLinks } from "../../canvas/context-links";
import { uuidV7 } from "../../workspaces/support";
import { ASK_KEY_PREFIX, TTL_SECONDS } from "../mailbox";
import { type Caller, type NodeRef, loadNode } from "../nodes";
import { type Args, Refused, nonce } from "../refusals";
import { checkRefs, grantRefs, revokeRefs, withExtraRefs } from "../refs";
import { enqueue } from "../send-queue";
import { type CollabContext, nowSeconds } from "../service";
import { type Outcome, raw } from "./outcome";
import { attempt, checkBody, displayName } from "./send";

/**
 * `ask` / `reply` —— worker 向上级提问，上级回答（Armadra#1091）。
 *
 * - `ask --question '…'`：沿 `main` 连线问上级。问题记成发问者自己的一行邮箱记录（键
 *   `ask:<id>`，`acknowledged_at` 为空就是还没人答），再以队列来源 `ask` 直接投给上级。
 *   这一条是发问者自己的话，署名是发问者；向上投递对 `ask` 放行（`send.ts::authorize` 的
 *   `allowUpward`），连线授权照查。来源链为空、跳数从零数起：它是一个问题，不是转来的指令，
 *   接上发问者的链的话，上级回头回答会被当成环（`LOOP_DETECTED`）。
 * - `reply --ask <id> --body '…'`：上级回答。记录标成已答，回答以来源 `ask-reply` 入队，
 *   不依赖收件箱的唤醒模式，发问者空闲就收到；重复回答被拒绝。
 *
 * 邮箱记录对收件箱不可见（`mailbox.ts` 的 `NOT_RECEIPT` 与 `inbox` 都排除 `ask:` 键）：
 * 它只是状态，不是一条要读的消息。
 */

/** 一个节点同时开着的问题上限：问题不该是刷屏的通道。 */
export const MAX_OPEN_ASKS = 4;

function refuse(status: number, code: string, message: string): Refused {
  return new Refused(status, code, message);
}

function requireAgent(context: CollabContext, caller: Caller): void {
  if (caller.node.nodeType !== "terminal" || caller.node.agentId === null) {
    throw refuse(403, "caller_not_agent", "只有终端 Agent 节点能用这个动词。");
  }
  const denied = nodeCapability(context, caller.node, "contextLink");
  if (denied !== undefined) {
    throw new Refused(
      403,
      "context_link_disabled",
      "这个 Agent 的节点连线能力被关掉了。",
      { reason: denied },
    );
  }
}

/** 这个节点的上级：协调者派的任务优先，其余按连线顺序取第一个终端。 */
function supervisorOf(
  context: CollabContext,
  worker: NodeRef,
): NodeRef | undefined {
  const mains = getContextLinks(context.database, worker.id)
    .links.filter((link) => link.role === "main")
    .map((link) => loadNode(context.database, link.id))
    .filter(
      (node): node is NodeRef =>
        node !== undefined &&
        node.nodeType === "terminal" &&
        node.workspaceId === worker.workspaceId,
    );
  if (mains.length <= 1) return mains[0];
  const coordinator = context.database
    .prepare(
      "SELECT coordinator_node_id FROM workflow_task_runs WHERE node_id = ? " +
        "ORDER BY started_at DESC LIMIT 1",
    )
    .get(worker.id) as { coordinator_node_id: string } | undefined;
  return (
    mains.find((node) => node.id === coordinator?.coordinator_node_id) ??
    mains[0]
  );
}

function openAsks(context: CollabContext, nodeId: string, now: number): number {
  const row = context.database
    .prepare(
      "SELECT COUNT(*) AS total FROM agent_mailbox WHERE source_node_id = ? AND target_node_id = ? " +
        "AND message_key LIKE 'ask:%' AND acknowledged_at IS NULL AND expires_at > ?",
    )
    .get(nodeId, nodeId, now) as { total: number };
  return Number(row.total);
}

function askBody(askId: string, name: string, question: string): string {
  return [
    `Question from ${name} (ask ${askId}):`,
    question,
    "",
    `Answer with \`armadra-hook canvas reply --ask ${askId} --body '<answer>'\` when the task or the user's instructions settle it; otherwise relay the question to a person verbatim and reply with their answer. Permission requests and a CLI's own questions go only to a person.`,
  ].join("\n");
}

export async function ask(
  context: CollabContext,
  caller: Caller,
  args: Args,
): Promise<Outcome> {
  requireAgent(context, caller);
  const raw_ = args.text("question");
  if (raw_ === undefined) {
    throw refuse(400, "bad_request", "ask 需要 --question <问题>。");
  }
  const question = checkBody(raw_, "--question");
  const worker = caller.node;
  const supervisor = supervisorOf(context, worker);
  if (supervisor === undefined) {
    throw refuse(
      409,
      "NO_SUPERVISOR",
      "这个节点没有上级可以问。要请人回答，用 `canvas report --state waiting --human-action '<问题>'`。",
    );
  }
  const now = nowSeconds(context);
  if (openAsks(context, worker.id, now) >= MAX_OPEN_ASKS) {
    throw refuse(
      429,
      "ASK_LIMIT",
      `已经有 ${MAX_OPEN_ASKS} 个问题没有得到回答，等回答再问。`,
    );
  }
  const askId = nonce(10).replace(/[^A-Za-z0-9]/g, "x");
  context.database
    .prepare(
      "INSERT INTO agent_mailbox (id, workspace_id, source_node_id, target_node_id, message_key, body, created_at, expires_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .run(
      uuidV7(),
      worker.workspaceId,
      worker.id,
      worker.id,
      `${ASK_KEY_PREFIX}${askId}`,
      question,
      now,
      now + TTL_SECONDS,
    );
  const inserted = enqueue(context.database, {
    id: uuidV7(),
    workspaceId: worker.workspaceId,
    sourceNodeId: worker.id,
    targetNodeId: supervisor.id,
    origin: "ask",
    messageKey: `${ASK_KEY_PREFIX}${askId}`,
    body: askBody(askId, displayName(worker, worker.id), question),
    hops: 0,
    trail: [],
    now,
    state: "queued",
  });
  if (inserted.kind !== "inserted") {
    forget(context, worker.id, askId);
    throw refuse(
      429,
      "QUEUE_FULL",
      `「${supervisor.title}」的待投队列已经满了，稍后再问。`,
    );
  }
  let delivered: Outcome;
  try {
    delivered = await attempt(context, inserted.item, { queue: true });
  } catch (error) {
    forget(context, worker.id, askId);
    throw error;
  }
  const reply = delivered.raw ?? {};
  const outcome = String((reply as { outcome?: unknown }).outcome ?? "queued");
  if (outcome === "queued") context.nudge?.(supervisor.id);
  return raw(
    {
      ok: true,
      askId,
      to: supervisor.id,
      title: supervisor.title,
      outcome,
      message: `已把问题交给「${supervisor.title}」（ask ${askId}）。回答会作为一条消息投回你的终端；先做别的，或结束这一轮等它。`,
    },
    "ask",
  );
}

function forget(context: CollabContext, nodeId: string, askId: string): void {
  context.database
    .prepare(
      "DELETE FROM agent_mailbox WHERE source_node_id = ? AND target_node_id = ? AND message_key = ?",
    )
    .run(nodeId, nodeId, `${ASK_KEY_PREFIX}${askId}`);
}

interface AskRow {
  readonly id: string;
  readonly source_node_id: string;
  readonly body: string;
  readonly acknowledged_at: number | null;
}

export async function reply(
  context: CollabContext,
  caller: Caller,
  args: Args,
): Promise<Outcome> {
  requireAgent(context, caller);
  const askId = args.text("ask");
  if (askId === undefined) {
    throw refuse(400, "bad_request", "reply 需要 --ask <问题 id>。");
  }
  const rawBody = args.text("body");
  if (rawBody === undefined) {
    throw refuse(400, "bad_request", "reply 需要 --body <回答>。");
  }
  const now = nowSeconds(context);
  // 引用编号（契约 §137.2）：先校验，再按正文或 `--ref` 补全。
  const checked = checkRefs(
    context.database,
    caller.node.id,
    rawBody,
    args.all("ref"),
    now,
  );
  const answer = checkBody(withExtraRefs(rawBody, checked.extra), "--body");
  const row = context.database
    .prepare(
      "SELECT id, source_node_id, body, acknowledged_at FROM agent_mailbox " +
        "WHERE workspace_id = ? AND source_node_id = target_node_id AND message_key = ? AND expires_at > ?",
    )
    .get(caller.node.workspaceId, `${ASK_KEY_PREFIX}${askId}`, now) as
    AskRow | undefined;
  const worker =
    row === undefined
      ? undefined
      : loadNode(context.database, row.source_node_id);
  // 只有这个问题的上级能回答；对别人一律当作没有这个问题。
  const isSupervisor =
    worker !== undefined &&
    getContextLinks(context.database, worker.id).links.some(
      (link) => link.id === caller.node.id && link.role === "main",
    );
  if (row === undefined || worker === undefined || !isSupervisor) {
    throw refuse(
      404,
      "ASK_NOT_FOUND",
      `没有 id 为 ${askId} 的未过期问题，或者它不是问你的。`,
    );
  }
  if (row.acknowledged_at !== null) {
    throw refuse(409, "ASK_ANSWERED", `问题 ${askId} 已经回答过了。`);
  }
  const marked = context.database
    .prepare(
      "UPDATE agent_mailbox SET acknowledged_at = ? WHERE id = ? AND acknowledged_at IS NULL",
    )
    .run(now, row.id);
  if (Number(marked.changes) === 0) {
    throw refuse(409, "ASK_ANSWERED", `问题 ${askId} 已经回答过了。`);
  }
  const reopen = (): void => {
    context.database
      .prepare("UPDATE agent_mailbox SET acknowledged_at = NULL WHERE id = ?")
      .run(row.id);
  };
  const granted = grantRefs(
    context.database,
    checked.refs,
    worker.id,
    caller.node.id,
    now,
  );
  const inserted = enqueue(context.database, {
    id: uuidV7(),
    workspaceId: caller.node.workspaceId,
    sourceNodeId: caller.node.id,
    targetNodeId: worker.id,
    origin: "ask-reply",
    messageKey: `ask-reply:${askId}`,
    body: `Answer to your question (ask ${askId}):\n${answer}`,
    hops: 0,
    trail: [],
    now,
    state: "queued",
  });
  if (inserted.kind !== "inserted") {
    revokeRefs(context.database, granted, worker.id);
    reopen();
    throw refuse(
      429,
      "QUEUE_FULL",
      `「${worker.title}」的待投队列已经满了，稍后再回答。`,
    );
  }
  let delivered: Outcome;
  try {
    delivered = await attempt(context, inserted.item, { queue: true });
  } catch (error) {
    reopen();
    throw error;
  }
  const outcome = String(
    (delivered.raw as { outcome?: unknown } | undefined)?.outcome ?? "queued",
  );
  if (outcome === "queued") context.nudge?.(worker.id);
  return raw(
    {
      ok: true,
      askId,
      to: worker.id,
      title: worker.title,
      outcome,
      message: `已把回答交给「${worker.title}」（ask ${askId}）。`,
    },
    "reply",
  );
}
