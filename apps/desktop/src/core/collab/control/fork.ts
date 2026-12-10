import type { AgentDriver } from "@armadra/shared";

import { canFork } from "../../agent/launch";
import { baseAgent } from "../../agent/registry";
import { getAgentStatus } from "../../agent/status";
import { getContextLinks } from "../../canvas/context-links";
import { contextShare } from "../context-link";
import { type Caller, type NodeRef, loadNode } from "../nodes";
import { type Args, Refusal, Refused } from "../refusals";
import type { CollabContext } from "../service";

/**
 * `open-agent --fork self|<节点>`（契约 §141）：从一段已有的 CLI 会话分叉出一个新节点。
 *
 * 原生分叉要同时满足：同一家 CLI、注册表有 `fork` 行（只登记 `--help` 核实过的）、
 * 源节点报过 CLI 会话 id、新节点是终端驱动。其余一律自动退回「新节点（冷启动）+
 * 读取指针」，不经人确认——前提是调用者本来就读得到那段转录（见 {@link readFork}）。
 */

/** 回退的原因：答复里的 `reason`。 */
export const FORK_FALLBACK_REASONS = [
  "cross_cli",
  "fork_unsupported",
  "no_provider_session",
  "acp_driver",
] as const;
export type ForkFallbackReason = (typeof FORK_FALLBACK_REASONS)[number];

export type ForkPlan =
  | {
      readonly kind: "native";
      readonly source: NodeRef;
      /** 源节点的 CLI 会话 id。 */
      readonly sessionId: string;
      readonly mayLag: boolean;
    }
  | {
      readonly kind: "handoff";
      readonly source: NodeRef;
      readonly reason: ForkFallbackReason;
      readonly mayLag: boolean;
    };

/** CLI 的会话 id 形状，与 `--resume` 同一条。 */
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;

function reportedSession(data: Record<string, unknown>): string | undefined {
  const agent = data.agent;
  if (agent === null || typeof agent !== "object") return undefined;
  const id = (agent as Record<string, unknown>).sessionId;
  return typeof id === "string" && id !== "" ? id : undefined;
}

/**
 * 找到源节点并核对调用者读得到它：是调用者自己，或在调用者的链接文档里且对方的
 * `contextShare` 允许读转录（与 `context transcript` 同一个判定）。认不出的、读不到
 * 的一律 `403 fork_not_readable`，不泄露节点在不在。
 */
function readableSource(
  context: CollabContext,
  caller: Caller,
  wanted: string,
): NodeRef {
  const refuse = (): Refused =>
    new Refused(
      403,
      "fork_not_readable",
      `读不到「${wanted}」的会话：--fork 只能是 self，或你已连线、且对外开放转录的节点。`,
    );
  if (wanted === "self") return caller.node;
  const links = getContextLinks(context.database, caller.node.id).links;
  const link = links.find(
    (entry) => entry.id === wanted || entry.title === wanted,
  );
  if (link === undefined) throw refuse();
  const source = loadNode(context.database, link.id);
  if (
    source === undefined ||
    source.workspaceId !== caller.node.workspaceId ||
    source.boardId !== caller.node.boardId ||
    source.nodeType !== "terminal" ||
    source.agentId === null ||
    contextShare(source) !== "full"
  ) {
    throw refuse();
  }
  return source;
}

/**
 * 读 `--fork`：没给答 `undefined`。与 `--resume` 互斥（`400`）；读不到源
 * `403 fork_not_readable`。`surface` 是显式指定的新节点形态：要 ACP 驱动的新节点
 * 不能原生分叉（规范里的会话分叉还不稳定），退回读取指针。
 */
export function readFork(
  context: CollabContext,
  caller: Caller,
  args: Args,
  agentId: string,
  surface: AgentDriver | undefined,
): ForkPlan | undefined {
  const wanted = args.text("fork");
  if (wanted === undefined) return undefined;
  if (args.text("resume") !== undefined) {
    throw Refusal.badRequest("--fork 与 --resume 只能给一个。");
  }
  const source = readableSource(context, caller, wanted.trim());
  if (source.agentId === null) {
    throw new Refused(
      403,
      "fork_not_readable",
      "自己不是 Agent 节点，没有会话可以分叉。",
    );
  }
  const status = getAgentStatus(context.database, source.id);
  const mayLag = source.id === caller.node.id || status?.state === "working";
  const handoff = (reason: ForkFallbackReason): ForkPlan => ({
    kind: "handoff",
    source,
    reason,
    mayLag,
  });
  if (
    baseAgent(context.settings, source.agentId) !==
    baseAgent(context.settings, agentId)
  ) {
    return handoff("cross_cli");
  }
  if (!canFork(context.settings, agentId)) return handoff("fork_unsupported");
  const sessionId = status?.sessionId ?? reportedSession(source.data);
  if (sessionId === undefined || !SESSION_ID.test(sessionId)) {
    return handoff("no_provider_session");
  }
  if (surface === "acp") return handoff("acp_driver");
  return { kind: "native", source, sessionId, mayLag };
}

/** 回退时新节点第一条任务前的那一句读取指针（固定英文，给模型读）。 */
export function forkPointer(source: NodeRef): string {
  return (
    `You are a fork of "${source.title}" (node ${source.id}), started cold: ` +
    `read its conversation first with \`armadra-hook context transcript --node ${source.id}\` ` +
    `(or \`context summary\`), then continue from there.`
  );
}
