import { availableAgentIds } from "../../agent/registry";
import { nodeCapability } from "../../agent/node-capability";
import {
  type AgentFacts,
  type Driver,
  agentFacts,
  preflightDeps,
  preflightVerdict,
} from "../../agent/preflight";
import {
  type TargetInstall,
  TargetProbeError,
  targetInstalls,
} from "../../agent/target-install";
import { modelMenu, otherAgents } from "../../models/suggest";
import type { Caller } from "../nodes";
import { type Args, Refusal, Refused } from "../refusals";
import type { CollabContext } from "../service";
import { type MemberHost, chooseHost } from "./cross-host";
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
export async function preflightAgent(
  context: CollabContext,
  agentId: string,
  input: PreflightInput,
  host?: MemberHost,
): Promise<string[]> {
  const away = host !== undefined && host.explicit && host.kind !== "local";
  const target = away
    ? await targetOf(context, host, [agentId], agentId)
    : undefined;
  const facts = agentFacts(
    { database: context.database, settings: context.settings },
    agentId,
    target,
  );
  const verdict = preflightVerdict(facts, {
    driver: input.driver,
    dispatch: input.dispatch,
    ...(input.model === undefined ? {} : { model: input.model }),
    ...(input.ignoreLimit === true ? { ignoreLimit: true } : {}),
  });
  const refusal = verdict.refusal;
  if (refusal === undefined) return [...verdict.warnings];
  const everywhere =
    away && target !== undefined
      ? await targetRoster(context, host)
      : undefined;
  const alternatives = otherAgents(
    context.database,
    everywhere === undefined
      ? suggestionDeps(context)
      : {
          ...suggestionDeps(context),
          installed: (id: string) =>
            everywhere.installs.get(id)?.installed === true,
          target: (id: string) => everywhere.installs.get(id),
          ids: everywhere.ids,
        },
    agentId,
    MAX_ALTERNATIVES,
  ).map((other) => ({
    agent: other.agent,
    label: other.label,
    login: other.login,
  }));
  const who = input.role === undefined ? "" : `（${input.role}）`;
  const reasonText =
    refusal.reason === "not_installed" && target !== undefined
      ? `机器「${target.hostName}」上没装`
      : (REASON_TEXT[refusal.reason] ?? refusal.reason);
  throw new Refused(
    refusal.status,
    refusal.code,
    `${agentId}${who}现在派不了：${reasonText}。` +
      (alternatives.length === 0
        ? ""
        : `可改用：${alternatives.map((alt) => alt.agent).join("、")}。`),
    {
      ...refusal.details,
      ...(target === undefined
        ? {}
        : { host: { id: target.hostId, name: target.hostName } }),
      ...(input.role === undefined ? {} : { role: input.role }),
      alternatives,
    },
  );
}

/** 目标机上这些 Agent 的安装事实；连不上换成动词的拒绝（`host_offline` 等）。 */
async function targetsOf(
  context: CollabContext,
  host: MemberHost,
  agentIds: readonly string[],
): Promise<Map<string, TargetInstall>> {
  try {
    return await targetInstalls(
      context.settings,
      { hostId: host.hostId, name: host.name },
      agentIds,
    );
  } catch (failure) {
    if (failure instanceof TargetProbeError) {
      throw new Refused(failure.status, failure.code, failure.message);
    }
    throw failure;
  }
}

/**
 * 目标机上可派发的名单：内置与自定义照列，目录条目要在目标机上找得到才列（本机的
 * `availableAgentIds` 按本机的 `PATH` 过滤，对目标机没有意义）。
 */
async function targetRoster(
  context: CollabContext,
  host: MemberHost,
): Promise<{ ids: string[]; installs: Map<string, TargetInstall> }> {
  const candidates = availableAgentIds(
    context.settings,
    process.env,
    () => true,
  );
  const installs = await targetsOf(context, host, candidates);
  const ids = candidates.filter(
    (id) => !id.startsWith("acp:") || installs.get(id)?.installed === true,
  );
  return { ids, installs };
}

async function targetOf(
  context: CollabContext,
  host: MemberHost,
  agentIds: readonly string[],
  agentId: string,
): Promise<TargetInstall> {
  const found = (await targetsOf(context, host, agentIds)).get(agentId);
  return found as TargetInstall;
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
  // `--host <机器>`：装没装、版本按那台机器答（契约 §155）；本机路径不变。
  const asked = args.text("host");
  const host =
    asked === undefined ? undefined : await chooseHost(asked, "terminal");
  const away = host !== undefined && host.kind !== "local" ? host : undefined;
  const roster =
    away === undefined ? undefined : await targetRoster(context, away);
  const ids = roster?.ids ?? availableAgentIds(context.settings);
  if (only !== undefined && !ids.includes(only)) {
    throw Refusal.badRequest(
      `不认识或不可用的 agent \`${only}\`；可用：${ids.join(" / ")}。`,
    );
  }
  const shown = only === undefined ? ids : [only];
  const targets = roster?.installs;
  const rows = [];
  for (const id of shown) {
    const facts = agentFacts(
      { database: context.database, settings: context.settings },
      id,
      targets?.get(id),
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
  const where = away === undefined ? "" : `（机器「${away.name}」上）`;
  return result(`${rows.length} 家 Agent${where}：\n${lines.join("\n")}`, {
    agents: rows,
    ...(away === undefined
      ? {}
      : { host: { id: away.hostId, name: away.name, kind: away.kind } }),
  });
}
