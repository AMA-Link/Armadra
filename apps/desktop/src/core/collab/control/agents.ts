import { availableAgentIds } from "../../agent/registry";
import { nodeCapability } from "../../agent/node-capability";
import {
  type AgentFacts,
  type Driver,
  agentFacts,
  preflightDeps,
  preflightVerdict,
} from "../../agent/preflight";
import { modelMenu, otherAgents } from "../../models/suggest";
import type { Caller } from "../nodes";
import { type Args, Refusal, Refused } from "../refusals";
import type { CollabContext } from "../service";
import { type Outcome, result } from "./outcome";

/**
 * `canvas agents` 与选前预检（设计 `agent-catalog-acp.md` §7，契约「`canvas agents`
 * 与选前预检」）。
 *
 * `canvas agents` 只读：每家可用 Agent 的事实（装没装、版本、两种驱动各自能做什么、
 * 登录、限额），协调者派活前自己看；`preflightAgent` 是同一份事实在 `open-agent` /
 * `team` 建任何东西之前的一道门，state 档的事实拒绝，display 档的只带 `warnings`。
 */

/** `models[]` 最多给几个。 */
export const MAX_AGENT_MODELS = 8;
/** 拒绝答复里 `alternatives` 最多几家。 */
export const MAX_ALTERNATIVES = 3;

export interface PreflightInput {
  readonly driver: Driver;
  readonly model?: string | undefined;
  /** 带着任务派活。 */
  readonly dispatch: boolean;
  readonly ignoreLimit?: boolean;
  /** `team` 里被拒的是哪个角色，写进消息与 `details`。 */
  readonly role?: string;
}

/** 本机的安装与登录取数，同一份给 `otherAgents`。 */
function suggestionDeps(context: CollabContext) {
  return {
    settings: context.settings,
    installed: (agentId: string) =>
      preflightDeps().installed(context.settings, agentId),
    loggedIn: (agentId: string) =>
      preflightDeps().usageLogin(context.settings, agentId),
  };
}

const REASON_TEXT: Record<string, string> = {
  not_installed: "这台机器上没装",
  cli_outdated: "CLI 版本过旧",
  node_outdated: "Node 版本不满足",
  login_required: "还没登录",
  limited: "额度用尽或被限",
  dispatch_unsupported: "这种形态下不能带画布工具，派不了活",
};

/**
 * 派发前的预检。过了答 display 档的 `warnings`（词表，可能为空）；不过抛
 * {@link Refused}，`detail` 带 `reason`、`agent`、`alternatives`（至多三家，已过同
 * 一张表），不起任何进程。
 */
export function preflightAgent(
  context: CollabContext,
  agentId: string,
  input: PreflightInput,
): string[] {
  const facts = agentFacts(
    { database: context.database, settings: context.settings },
    agentId,
  );
  const verdict = preflightVerdict(facts, {
    driver: input.driver,
    dispatch: input.dispatch,
    ...(input.model === undefined ? {} : { model: input.model }),
    ...(input.ignoreLimit === true ? { ignoreLimit: true } : {}),
  });
  const refusal = verdict.refusal;
  if (refusal === undefined) return [...verdict.warnings];
  const alternatives = otherAgents(
    context.database,
    suggestionDeps(context),
    agentId,
    MAX_ALTERNATIVES,
  ).map((other) => ({
    agent: other.agent,
    label: other.label,
    login: other.login,
  }));
  const who = input.role === undefined ? "" : `（${input.role}）`;
  throw new Refused(
    refusal.status,
    refusal.code,
    `${agentId}${who}现在派不了：${REASON_TEXT[refusal.reason] ?? refusal.reason}。` +
      (alternatives.length === 0
        ? ""
        : `可改用：${alternatives.map((alt) => alt.agent).join("、")}。`),
    {
      ...refusal.details,
      ...(input.role === undefined ? {} : { role: input.role }),
      alternatives,
    },
  );
}

/* ------------------------------ canvas agents ------------------------------ */

function driverRow(fact: AgentFacts["drivers"]["terminal"], withAcp: boolean) {
  return {
    available: fact.available,
    reasons: [...fact.reasons],
    dispatch: fact.dispatch,
    ...(withAcp
      ? { resume: fact.resume === true, modes: [...(fact.modes ?? [])] }
      : {}),
  };
}

async function modelsOf(
  context: CollabContext,
  facts: AgentFacts,
): Promise<{ id: string; label: string; source: string }[]> {
  // 目录家没有活着的会话时没有目录可报（设计 §7.1）。
  if (facts.kind === "catalog") return [];
  try {
    return (await modelMenu(context.settings, facts.id))
      .slice(0, MAX_AGENT_MODELS)
      .map((model) => ({
        id: model.id,
        label: model.label,
        source: model.source,
      }));
  } catch {
    return [];
  }
}

export async function agents(
  context: CollabContext,
  caller: Caller,
  args: Args,
): Promise<Outcome> {
  const denied = nodeCapability(context, caller.node, "contextLink");
  if (denied !== undefined) {
    throw new Refused(
      403,
      "context_link_disabled",
      "这个 Agent 的节点连线能力被关掉了。",
      { reason: denied },
    );
  }
  const only = args.text("agent");
  const ids = availableAgentIds(context.settings);
  if (only !== undefined && !ids.includes(only)) {
    throw Refusal.badRequest(
      `不认识或不可用的 agent \`${only}\`；可用：${ids.join(" / ")}。`,
    );
  }
  const rows = [];
  for (const id of only === undefined ? ids : [only]) {
    const facts = agentFacts(
      { database: context.database, settings: context.settings },
      id,
    );
    rows.push({
      id,
      label: facts.label,
      kind: facts.kind,
      installed: facts.installed,
      version: facts.version,
      outdated: facts.outdated,
      drivers: {
        terminal: driverRow(facts.drivers.terminal, false),
        acp: driverRow(facts.drivers.acp, true),
      },
      login: facts.login,
      limit: facts.limit,
      suspect: facts.suspect,
      models: await modelsOf(context, facts),
    });
  }
  const lines = rows.map((row) => {
    const usable = row.drivers.terminal.dispatch || row.drivers.acp.dispatch;
    return (
      `- ${row.id}${row.installed ? "" : "（没装）"}` +
      `${usable ? "" : "（不能派活）"}` +
      `${row.limit === null ? "" : ` 受限=${row.limit.reason}`}` +
      `${row.login === "required" ? " 需登录" : ""}`
    );
  });
  return result(`${rows.length} 家 Agent：\n${lines.join("\n")}`, {
    agents: rows,
  });
}
