import type { DatabaseSync } from "node:sqlite";
import { sessionModeDriver, sessionModeEnabled } from "@armadra/shared";

import { adapterFor } from "../acp/adapters";
import { isInjected } from "../hook/install/inject";
import {
  type AgentCapability,
  type AgentSettings,
  baseAgent,
  customAgent,
  definition,
  hasCapability,
  isAcpCustom,
} from "./registry";
import {
  type NodeChannelFacts,
  STATE_SOURCE_ACP,
  channelUnbound,
  nodeAckReady,
  nodeStateChannel,
} from "./state-source";

/**
 * 按节点此刻的驱动判能力（契约「按驱动判能力」）。
 *
 * 注册表里的 `capabilities` 是这家 CLI 的声明，与驱动无关；而同一家 Agent 以
 * 终端驱动还是 ACP 驱动，画布通道、状态通道都不一样（`agy` 终端里没有注入，ACP
 * 里有 MCP 工具）。这里把「家 × 驱动」判成一个纯函数，调用点不再各写各的。
 */

export type NodeDriver = "terminal" | "acp";

export interface DriverFacts {
  readonly agentId: string;
  readonly driver: NodeDriver;
  /** 会话在 SSH 主机上（只影响终端驱动的状态通道）。 */
  readonly remote?: boolean;
  /** 读取槽读不到这家 CLI 的会话记录（同上）。 */
  readonly unbound?: boolean;
  /** 读取槽已把这个节点的提交与回合对上的条件备齐（只对 grok 终端节点有意义）。 */
  readonly ackReady?: boolean;
}

export const CAPABILITY_DENIALS = [
  "undeclared", // 这家（或它的 base）没有这项能力
  "disabled", // 自定义条目关掉了
  "no_injection", // 终端驱动，而这家没有画布注入
  "no_canvas_tools", // ACP 驱动，而适配器不带画布工具
  "no_state_channel", // 这个节点上没有上报通道
] as const;
export type CapabilityDenial = (typeof CAPABILITY_DENIALS)[number];

/**
 * `structuredInputAck` 按节点成立、不进静态能力表的家（契约 §123 的补充）：
 * 终端驱动、本机、绑定成立，且读取槽报了两个会话文件可读。条件不备时照静态表答
 * （`undeclared`），不新增拒绝原因。
 */
const NODE_ACK_AGENTS: readonly string[] = ["grok"];

/** 走画布通道（技能 / MCP）才成立的两项能力。 */
const CANVAS_CHANNEL: readonly AgentCapability[] = ["contextLink", "browser"];

function declared(settings: AgentSettings, agentId: string): boolean {
  return definition(baseAgent(settings, agentId)) !== undefined;
}

/** 成立答 `undefined`，不成立答原因。纯函数。 */
export function capabilityOn(
  settings: AgentSettings,
  facts: DriverFacts,
  capability: AgentCapability,
): CapabilityDenial | undefined {
  if (
    capability === "structuredInputAck" &&
    facts.driver === "terminal" &&
    customAgent(settings, facts.agentId) === undefined &&
    NODE_ACK_AGENTS.includes(facts.agentId) &&
    facts.remote !== true &&
    facts.unbound !== true &&
    facts.ackReady === true
  ) {
    return undefined;
  }
  if (!hasCapability(settings, facts.agentId, capability)) {
    const custom = customAgent(settings, facts.agentId);
    // 自己说 ACP 的条目没有可继承的声明：没打开的位就是用户没开。
    if (isAcpCustom(custom)) return "disabled";
    if (
      custom !== undefined &&
      declared(settings, facts.agentId) &&
      definition(custom.baseAgent)?.capabilities.includes(capability) === true
    ) {
      return "disabled";
    }
    return "undeclared";
  }
  const base = baseAgent(settings, facts.agentId);
  if (CANVAS_CHANNEL.includes(capability)) {
    if (facts.driver === "terminal") {
      return isInjected(base) ? undefined : "no_injection";
    }
    const tools = adapterFor(settings, facts.agentId)?.canvasTools;
    return tools === undefined || tools === "none"
      ? "no_canvas_tools"
      : undefined;
  }
  if (capability === "resume" && facts.driver === "acp") {
    const adapter = adapterFor(settings, facts.agentId);
    return adapter !== undefined && adapter.resume !== "none"
      ? undefined
      : "undeclared";
  }
  return undefined;
}

/** 这个节点现在的状态通道：`acp` / `hook` / `extension` / `transcript`，没有答 `undefined`。 */
export function stateChannelOn(
  settings: AgentSettings,
  facts: DriverFacts,
): string | undefined {
  if (facts.driver === "acp") {
    return adapterFor(settings, facts.agentId) === undefined
      ? undefined
      : STATE_SOURCE_ACP;
  }
  const channel: NodeChannelFacts = {
    remote: facts.remote === true,
    ...(facts.unbound === true ? { unbound: true } : {}),
  };
  return nodeStateChannel(baseAgent(settings, facts.agentId), channel);
}

/* ------------------------------- 取节点的事实 ------------------------------ */

/** 节点的最小形状；`collab/nodes.ts::NodeRef` 满足它。 */
export interface DriverNode {
  readonly id: string;
  readonly agentId: string | null;
  readonly data: Record<string, unknown>;
}

/** 终端域对会话的观测，只取这里要的那一项。 */
export interface TerminalFacts {
  remote?(sessionId: string): boolean;
}

function dataDriver(data: Record<string, unknown>): NodeDriver {
  const agent = data.agent;
  if (agent === null || typeof agent !== "object") return "terminal";
  // 会话模式关着：存下来的 ACP 节点也按终端解析（Armadra#1208）。
  return sessionModeDriver(
    (agent as { driver?: unknown }).driver === "acp" ? "acp" : "terminal",
  );
}

/** 节点此刻活着（running）的会话 id 与后端；没有答 `undefined`。 */
function liveSession(
  database: DatabaseSync,
  nodeId: string,
): { readonly id: string; readonly backend: string } | undefined {
  const row = database
    .prepare(
      "SELECT id, backend_kind FROM terminal_sessions WHERE owner_node_id = ? AND status = 'running' " +
        "ORDER BY generation DESC, created_at DESC LIMIT 1",
    )
    .get(nodeId) as { id: string; backend_kind?: string } | undefined;
  return row === undefined
    ? undefined
    : { id: row.id, backend: String(row.backend_kind ?? "") };
}

/**
 * 节点此刻的驱动：有活着的会话取它的 `backend_kind`（`acp` → `acp`，其余 →
 * `terminal`）；没有会话取节点数据的 `agent.driver`，缺省 `terminal`。每次现读，
 * 不缓存，切驱动之后下一次调用就是新值。
 */
export function nodeDriver(
  database: DatabaseSync,
  node: Pick<DriverNode, "id" | "data">,
): NodeDriver {
  const live = liveSession(database, node.id);
  if (live !== undefined && sessionModeEnabled()) {
    return live.backend === "acp" ? "acp" : "terminal";
  }
  return dataDriver(node.data);
}

export interface NodeCapabilityContext {
  readonly database: DatabaseSync;
  readonly settings: AgentSettings;
  readonly terminals?: TerminalFacts | undefined;
}

/** 取节点的事实再问 {@link capabilityOn}；裸终端（没有 Agent）答 `undeclared`。 */
export function nodeFacts(
  context: NodeCapabilityContext,
  node: DriverNode,
  agentId: string | null = node.agentId,
): DriverFacts | undefined {
  if (agentId === null) return undefined;
  const live = liveSession(context.database, node.id);
  const driver: NodeDriver =
    live === undefined || !sessionModeEnabled()
      ? dataDriver(node.data)
      : live.backend === "acp"
        ? "acp"
        : "terminal";
  return {
    agentId,
    driver,
    remote:
      live === undefined
        ? false
        : (context.terminals?.remote?.(live.id) ?? false),
    unbound: channelUnbound(node.id),
    ackReady: nodeAckReady(node.id),
  };
}

export function nodeCapability(
  context: NodeCapabilityContext,
  node: DriverNode,
  capability: AgentCapability,
): CapabilityDenial | undefined {
  const facts = nodeFacts(context, node);
  if (facts === undefined) return "undeclared";
  return capabilityOn(context.settings, facts, capability);
}

/** `DRIVE_DENIED` 的消息：`who` 是「这个 Agent」或「<节点标题>」。 */
export function linkDeniedText(reason: CapabilityDenial, who: string): string {
  return reason === "no_injection"
    ? `${who}的终端里没有画布注入，节点连线不成立。`
    : `${who}的节点连线能力被关掉了。`;
}
