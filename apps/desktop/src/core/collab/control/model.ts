import type { DatabaseSync } from "node:sqlite";
import { isLimitBlock } from "@armadra/shared";

import { canResume, canSelectModel } from "../../agent/launch";
import { hasCapability } from "../../agent/registry";
import { getAgentStatus, isAwaitingHuman } from "../../agent/status";
import { getContextLinks } from "../../canvas/context-links";
import { loadBoard, saveBoard } from "../../canvas/documents";
import { allows } from "../../identity/gate";
import { scope } from "../../identity/scopes";
import { DomainError } from "../../workspaces/support";
import {
  type TaskRun,
  publishTask,
  recordModelChange,
  taskRun,
} from "../../workflow/task-runs";
import { AddressError, loadHandles, resolveLink } from "../addressing";
import {
  type Caller,
  type NodeRef,
  loadNode,
  loadSession,
  workspaceRoot,
} from "../nodes";
import { type Args, Refused, collapseNewlines, nonce } from "../refusals";
import { deliverModelSwitchHint, recordModelChanged } from "../router-sources";
import type { CollabContext } from "../service";
import { supervises } from "../supervision";
import { type Outcome, result } from "./outcome";

/**
 * `model` — 就地换模型（契约 §135）。
 *
 * 一个成员被额度或限流打断，协调者（或它之上的主）可以让它换一个模型接着干，
 * 不重发任务、不换会话：终端驱动的借用休眠执行者的「退出命令 → 结束 → 同一行
 * 接回」，ACP 驱动的走会话自己的 `setModel`。
 *
 * 只有换模型，没有换 CLI：换 CLI 是另派一个成员，不是就地的事。
 *
 * 校验都在动任何东西之前；动了之后失败，先把 `agent.model` 写回旧值。
 */

const MAX_REASON_CHARS = 100;
const MAX_MODEL_CHARS = 120;

/** 谁换的：节点（协调者或更上层的主），或人。 */
export type SwitchedBy = NodeRef | "person";

export interface ModelSwitchRequest {
  readonly target: NodeRef;
  readonly model: string;
  readonly reason: string | null;
  readonly by: SwitchedBy;
  readonly dryRun?: boolean;
}

export interface ModelSwitchResult {
  readonly id: string;
  readonly title: string;
  readonly from: string | null;
  readonly to: string;
  readonly driver: "terminal" | "acp";
  readonly resumed: boolean;
  /** 被打断的那个进行中的工作项；没有就没有。 */
  readonly item?: string;
  readonly dryRun?: boolean;
  readonly unchanged?: boolean;
}

function fail(
  status: number,
  code: string,
  message: string,
  detail?: Record<string, unknown>,
): Refused {
  return new Refused(status, code, message, detail);
}

/** 模型串：1–120 个字符、一行、没有控制字符。 */
export function readModelName(value: string | undefined): string {
  const model = collapseNewlines(value ?? "");
  // eslint-disable-next-line no-control-regex
  if (
    model === "" ||
    model.length > MAX_MODEL_CHARS ||
    /[\u0000-\u001f]/.test(model)
  ) {
    throw fail(400, "bad_request", "--model 是 1–120 个字符的模型别名。");
  }
  return model;
}

export function readReason(value: string | undefined): string | null {
  if (value === undefined) return null;
  const reason = collapseNewlines(value);
  if (reason === "") return null;
  if ([...reason].length > MAX_REASON_CHARS) {
    throw fail(400, "bad_request", "--reason 最多 100 个字。");
  }
  return reason;
}

function driverOf(database: DatabaseSync, nodeId: string): "terminal" | "acp" {
  const sessionId = loadSession(database, nodeId)?.sessionId;
  if (sessionId === undefined) return "terminal";
  const row = database
    .prepare("SELECT backend_kind FROM terminal_sessions WHERE id = ?")
    .get(sessionId) as { backend_kind?: string } | undefined;
  return row?.backend_kind === "acp" ? "acp" : "terminal";
}

export function modelOf(data: Record<string, unknown>): string | null {
  const agent = data.agent;
  if (agent === null || typeof agent !== "object") return null;
  const model = (agent as Record<string, unknown>).model;
  return typeof model === "string" && model !== "" ? model : null;
}

/** 节点此刻进行中的工作项（最近的一个）。 */
export function runningItemOf(
  database: DatabaseSync,
  nodeId: string,
): TaskRun | undefined {
  const row = database
    .prepare(
      "SELECT task_id FROM workflow_task_runs WHERE node_id = ? AND status = 'running' " +
        "ORDER BY started_at DESC, rowid DESC LIMIT 1",
    )
    .get(nodeId) as { task_id?: string } | undefined;
  return row?.task_id === undefined
    ? undefined
    : taskRun(database, row.task_id);
}

/**
 * 能不能动它（对应契约 §135 的三道状态门）：在回合里、停在审批上、人正握着驱动
 * 租约或输入框里有半截输入。带 `block_reason` 的 `blocked`、`done`、休眠中都放行。
 */
function checkState(context: CollabContext, target: NodeRef): void {
  const database = context.database;
  const status = getAgentStatus(database, target.id);
  const limited =
    status !== undefined &&
    isLimitBlock({
      ...(status.state === undefined ? {} : { state: status.state }),
      ...(status.pendingId === undefined
        ? {}
        : { pendingId: status.pendingId }),
      ...(status.blockReason === undefined
        ? {}
        : { blockReason: status.blockReason }),
    });
  if (!limited) {
    if (isAwaitingHuman(database, target.id)) {
      throw fail(
        409,
        "target_awaiting_human",
        `「${target.title}」停在一个等人回答的提示上，换模型会替人关掉它；先让人处理。`,
      );
    }
    if (status?.state === "working") {
      throw fail(
        409,
        "target_busy",
        `「${target.title}」正在一轮里，先用 canvas interrupt 打断它，再换模型。`,
      );
    }
  }
  const drive = context.terminals?.driveTarget?.(target.id);
  const sessionId = loadSession(database, target.id)?.sessionId;
  const pending =
    sessionId === undefined
      ? false
      : context.terminals?.observed?.(sessionId)?.pending === true;
  if ((drive !== undefined && drive.lease.state !== "free") || pending) {
    throw fail(
      409,
      "target_input_pending",
      `「${target.title}」的输入框里有人在打字或握着驱动权，换模型会丢掉它；等人松手。`,
    );
  }
}

/** 把节点数据里的 `agent.model` 写成 `model`（空 = 去掉），经画布保存并推帧。 */
function writeModel(
  context: CollabContext,
  target: NodeRef,
  model: string | null,
): void {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const document = loadBoard(
      context.database,
      target.workspaceId,
      target.boardId,
    );
    const nodes = document.nodes.map((node) => {
      if (node.id !== target.id) return node;
      const data = (
        node.data !== null && typeof node.data === "object" ? node.data : {}
      ) as Record<string, unknown>;
      const agent = {
        ...((data.agent ?? {}) as Record<string, unknown>),
      };
      if (model === null) delete agent.model;
      else agent.model = model;
      return { ...node, data: { ...data, agent } };
    });
    try {
      const saved = saveBoard(
        context.database,
        target.workspaceId,
        target.boardId,
        {
          expectedUpdatedAt: document.board.updatedAt,
          nodes,
          edges: document.edges,
          viewport: document.board.viewport,
        },
      );
      context.publish(target.workspaceId, {
        type: "board.changed",
        boardId: saved.board.id,
        updatedAt: saved.board.updatedAt,
      });
      return;
    } catch (error) {
      // 人刚好动了画布：重读再写，最多三次。
      if (error instanceof DomainError && error.status === 409 && attempt < 2) {
        continue;
      }
      if (error instanceof DomainError) {
        throw fail(
          error.status,
          error.status === 409 ? "conflict" : "bad_request",
          error.message,
        );
      }
      throw error;
    }
  }
}

function errorOf(error: unknown): {
  code: string;
  status: number;
  message: string;
} {
  const value = error as {
    code?: unknown;
    status?: unknown;
    message?: unknown;
  };
  return {
    code: typeof value?.code === "string" ? value.code : "internal_error",
    status: typeof value?.status === "number" ? value.status : 500,
    message: typeof value?.message === "string" ? value.message : String(error),
  };
}

/**
 * 换一次模型。调用方已经判过「你有没有资格」（`canvas model` 看主从链，人的入口
 * 看 `terminal:drive`）；这里判的是「这个节点此刻能不能换」。
 */
export async function switchModel(
  context: CollabContext,
  request: ModelSwitchRequest,
): Promise<ModelSwitchResult> {
  const { target, model } = request;
  const database = context.database;
  const agentId = target.agentId;
  if (target.nodeType !== "terminal" || agentId === null) {
    throw fail(
      400,
      "target_not_terminal",
      `「${target.title}」不是带 Agent 的终端节点，没有可以换的模型。`,
    );
  }
  const driver = driverOf(database, target.id);
  const from = modelOf(target.data);
  const terminals = context.terminals;
  if (driver === "terminal") {
    if (!canSelectModel(context.settings, agentId)) {
      throw fail(
        400,
        "model_selection_unsupported",
        `${agentId} 不能指定模型，没法换。`,
      );
    }
    if (!canResume(context.settings, agentId)) {
      throw fail(
        400,
        "model_switch_unsupported",
        `${agentId} 的终端不能续接会话，换模型会丢掉这一轮；改用 ACP 驱动，或换人处理。`,
      );
    }
    if (target.data.ssh !== null && typeof target.data.ssh === "object") {
      throw fail(
        400,
        "model_switch_unsupported",
        "远程（SSH）节点暂不支持就地换模型；换人处理。",
      );
    }
    const providerSession = getAgentStatus(database, target.id)?.sessionId;
    if (providerSession === undefined || providerSession === "") {
      throw fail(
        409,
        "no_provider_session",
        `「${target.title}」还没有可续接的 CLI 会话，没法就地换模型。`,
      );
    }
  }
  const restart = terminals?.restartForModel?.bind(terminals);
  const setAcp = terminals?.setAcpModel?.bind(terminals);
  if ((driver === "terminal" ? restart : setAcp) === undefined) {
    throw fail(503, "internal_error", "终端域还没有装配好，无法换模型。");
  }
  checkState(context, target);

  const item = runningItemOf(database, target.id);
  const base: ModelSwitchResult = {
    id: target.id,
    title: target.title,
    from,
    to: model,
    driver,
    resumed: true,
    ...(item === undefined ? {} : { item: item.taskId }),
  };
  if (from === model) return { ...base, resumed: false, unchanged: true };
  if (request.dryRun === true) return { ...base, dryRun: true };

  if (driver === "acp") {
    // 先落进会话：目录里没有这个模型就当场 409，节点数据一笔不动。
    try {
      await setAcp?.(target.id, model);
    } catch (error) {
      const failure = errorOf(error);
      throw fail(failure.status, failure.code, failure.message);
    }
    writeModel(context, target, model);
  } else {
    writeModel(context, target, model);
    try {
      await restart?.(target.id);
    } catch (error) {
      const failure = errorOf(error);
      // 还没动手就失败的：只把数据写回去。
      if (
        failure.code === "switch_in_progress" ||
        failure.code === "not_running"
      ) {
        writeModel(context, target, from);
        throw fail(
          409,
          failure.code === "not_running" ? "target_gone" : failure.code,
          failure.message,
        );
      }
      writeModel(context, target, from);
      let rolledBack = false;
      try {
        await restart?.(target.id);
        rolledBack = true;
      } catch {
        rolledBack = false;
      }
      throw fail(
        409,
        "model_switch_failed",
        rolledBack
          ? `「${target.title}」没能用 ${model} 接回，已退回 ${from ?? "原来的模型"} 并接回。`
          : `「${target.title}」没能用 ${model} 接回，退回原模型后也没接回来；节点停在休眠，需要人处理。`,
        { rolledBack, model: from, detail: failure.message },
      );
    }
  }

  const atMs = (context.now?.() ?? new Date()).getTime();
  if (item !== undefined) {
    const by = request.by === "person" ? "person" : request.by.id;
    recordModelChange(database, item.taskId, {
      by,
      from,
      to: model,
      reason: request.reason,
      at: new Date(atMs).toISOString(),
    });
    publishTask(database, context.publish, item.taskId);
    // 不是协调者自己换的（人，或它之上的主）：协调者要知道成员现在跑的是什么。
    if (by !== item.coordinatorNodeId) {
      recordModelChanged(context, {
        coordinatorNodeId: item.coordinatorNodeId,
        memberNodeId: target.id,
        taskId: item.taskId,
        by,
        from,
        to: model,
        reason: request.reason,
        atMs,
      });
    }
    deliverModelSwitchHint(context, {
      run: item,
      model,
      reason: request.reason,
      version: atMs,
    });
  }
  return base;
}

/* --------------------------------- 动词 ---------------------------------- */

function resolveTarget(
  context: CollabContext,
  caller: Caller,
  wanted: string,
): NodeRef {
  const links = getContextLinks(context.database, caller.node.id).links;
  const handles = loadHandles(context.database, links);
  let id: string | undefined;
  try {
    id = resolveLink(links, handles, wanted).id;
  } catch (error) {
    if (!(error instanceof AddressError)) throw error;
    // 链上更远的成员（协调者 → 成员 → 帮手）没有直接连线：认节点 id 本身。
    if (error.code === "target_ambiguous") {
      throw new Refused(
        error.status,
        error.code,
        error.refusal("--to").message,
      );
    }
    id = wanted;
  }
  const target = loadNode(context.database, id);
  if (
    target === undefined ||
    target.workspaceId !== caller.node.workspaceId ||
    target.id === caller.node.id ||
    !supervises(context.database, caller.node.id, target.id)
  ) {
    throw fail(
      403,
      "target_not_supervised",
      "canvas model 只能用在你派出去的成员（主从连线的下游）上。",
    );
  }
  return target;
}

export async function model(
  context: CollabContext,
  caller: Caller,
  args: Args,
): Promise<Outcome> {
  const wanted = args.text("to") ?? args.text("node");
  if (wanted === undefined) {
    throw fail(
      400,
      "bad_request",
      "model 需要 --to <成员的 id、名字或标题>，以及 --model <模型> 或 --list。",
    );
  }
  if (
    caller.node.agentId !== null &&
    !hasCapability(context.settings, caller.node.agentId, "contextLink")
  ) {
    throw fail(403, "forbidden", "这个 Agent 的节点连线能力被关掉了。");
  }
  const target = resolveTarget(context, caller, wanted);
  if (!allows([scope("terminal:drive", target.workspaceId)])) {
    throw fail(
      403,
      "forbidden",
      "驱动这个工作空间的终端需要 terminal:drive 授权。",
    );
  }

  if (args.flag("list")) {
    const suggestion = await context.suggest?.(target.id);
    return result(
      suggestion === undefined
        ? `「${target.title}」不是带 Agent 的终端节点。`
        : `「${target.title}」现在用 ${suggestion.current ?? "默认模型"}，可换 ${suggestion.models.length} 个模型、${suggestion.others.length} 家其他 CLI。`,
      {
        id: target.id,
        title: target.title,
        current: suggestion?.current ?? null,
        driver: suggestion?.driver ?? null,
        models: suggestion?.models ?? [],
        others:
          suggestion?.others.map((other) => ({
            agent: other.agent,
            verifiedLogin: other.verifiedLogin,
          })) ?? [],
      },
    );
  }

  const name = readModelName(args.text("model"));
  const reason = readReason(args.text("reason"));
  const switched = await switchModel(context, {
    target,
    model: name,
    reason,
    by: caller.node,
    dryRun: args.flag("dry-run"),
  });
  if (args.flag("dry-run")) {
    return result(
      `（演练）会把「${target.title}」的模型由 ${switched.from ?? "默认"} 换成 ${name}。`,
      switched,
    );
  }
  // 留痕：与 `interrupt` 一样，替别人的节点动了手。
  context.boardLog.record(
    workspaceRoot(context.database, caller.node.workspaceId),
    {
      traceId: nonce(16),
      source: caller.node.id,
      target: target.id,
      outcome: "model-switched",
      receipt: name,
      bodyChars: 0,
    },
  );
  return result(
    switched.unchanged === true
      ? `「${target.title}」已经在用 ${name}。`
      : `已把「${target.title}」的模型由 ${switched.from ?? "默认"} 换成 ${name} 并接回，会话不变；它会收到一条续做提示。`,
    switched,
  );
}
