import type { DatabaseSync } from "node:sqlite";

import {
  type AgentSettings,
  availableAgentIds,
  baseAgent,
  definition,
  resolveCommand,
} from "../agent/registry";
import { type Login, agentFacts, preflightVerdict } from "../agent/preflight";
import type { TargetInstall } from "../agent/target-install";
import { loadNode } from "../collab/nodes";
import { nodeDriver } from "../agent/node-capability";
import { type AgentModel, menuFor } from "./agents";
import { emptyCatalog } from "./catalog";
import { modelsDomain } from "./index";
import { usageDomain } from "../usage";

/**
 * 模型建议（契约 §135）：一个被限流的成员可以换成什么。
 *
 * 卡片投递时现算，不落库：同一家 CLI 的其他模型取模型菜单（CLI 自报 > 目录 >
 * 内置，`agents.ts::menuFor`），ACP 驱动的节点取会话报的目录；「其他 CLI」取本机
 * 装了、没被人关掉、此刻没有节点停在额度问题上的那几家。登录态只有用量域能佐证
 * 三家（Claude、Codex、Copilot），其余如实标「未核实」——core 看不到别家登没登。
 */

/** 每一类最多给几条。 */
export const MAX_SUGGESTIONS = 3;

export interface OtherAgent {
  readonly agent: string;
  readonly label: string;
  /** `ok` 有佐证；`unknown` 是「未核实」，不是「没登录」（`required` 的已被预检挡掉，不出现）。 */
  readonly login: Login;
  /** `login === "ok"`，§135.1 里一直有的字段。 */
  readonly verifiedLogin: boolean;
}

export interface ModelSuggestion {
  readonly nodeId: string;
  readonly agentId: string;
  readonly driver: "terminal" | "acp";
  readonly current: string | null;
  /** 同一家的其他模型，最多 {@link MAX_SUGGESTIONS} 个。 */
  readonly models: readonly {
    readonly id: string;
    readonly label: string;
    readonly source: string;
  }[];
  /** 其他 CLI，最多 {@link MAX_SUGGESTIONS} 家。 */
  readonly others: readonly OtherAgent[];
}

/** 取数的几个口子，用例注入。 */
export interface SuggestDeps {
  readonly settings: AgentSettings;
  readonly menu: (agentId: string) => Promise<readonly AgentModel[]>;
  readonly acpModels: (nodeId: string) =>
    | {
        readonly currentModelId: string;
        readonly availableModels: readonly {
          readonly modelId: string;
          readonly name?: string;
        }[];
      }
    | undefined;
  readonly installed: (agentId: string) => boolean;
  readonly loggedIn: (agentId: string) => boolean;
}

/**
 * 换谁：本机装了、没被人关掉、并且过得了选前预检 state 档（契约「`canvas agents`
 * 与选前预检」）的其他家，最多 `limit` 个。次序是内置在前、目录家在后、各自按
 * 注册次序（`availableAgentIds` 的次序）；与 `exclude` 同一家 CLI 的不算。
 * 选前预检的拒绝答复（`alternatives`）与受限卡片的建议行读的是这一个函数。
 */
export function otherAgents(
  database: DatabaseSync,
  deps: Pick<SuggestDeps, "settings" | "installed" | "loggedIn"> & {
    /** 给了就按目标机的安装事实判（契约 §155），`installed` 也应是目标机的。 */
    readonly target?: (agentId: string) => TargetInstall | undefined;
    /** 候选名单；缺省是本机的 `availableAgentIds`。 */
    readonly ids?: readonly string[];
  },
  exclude: string,
  limit: number = MAX_SUGGESTIONS,
): OtherAgent[] {
  const ownBase = baseAgent(deps.settings, exclude);
  const others: OtherAgent[] = [];
  for (const id of deps.ids ?? availableAgentIds(deps.settings)) {
    if (others.length >= limit) break;
    if (id === exclude || baseAgent(deps.settings, id) === ownBase) continue;
    if (!deps.installed(id)) continue;
    const found = agentFacts(
      { database, settings: deps.settings },
      id,
      deps.target?.(id),
    );
    const facts = {
      ...found,
      installed: true,
      login:
        found.login === "unknown" && deps.loggedIn(id) ? "ok" : found.login,
    } as typeof found;
    const verdict = preflightVerdict(facts, {
      driver: facts.kind === "catalog" ? "acp" : "terminal",
      dispatch: false,
    });
    if (verdict.refusal !== undefined) continue;
    others.push({
      agent: id,
      label: facts.label,
      login: facts.login,
      verifiedLogin: facts.login === "ok",
    });
  }
  return others;
}

function currentOf(data: Record<string, unknown>): string | null {
  const agent = data.agent;
  if (agent === null || typeof agent !== "object") return null;
  const model = (agent as Record<string, unknown>).model;
  return typeof model === "string" && model !== "" ? model : null;
}

/** 一个成员的建议；节点不在、不是 Agent 终端答 `undefined`。 */
export async function suggestFor(
  database: DatabaseSync,
  nodeId: string,
  deps: SuggestDeps,
): Promise<ModelSuggestion | undefined> {
  const node = loadNode(database, nodeId);
  if (node === undefined || node.nodeType !== "terminal") return undefined;
  const agentId = node.agentId;
  if (agentId === null) return undefined;
  const driver = nodeDriver(database, node);
  const acp = driver === "acp" ? deps.acpModels(nodeId) : undefined;
  const current = currentOf(node.data) ?? acp?.currentModelId ?? null;

  let models: { id: string; label: string; source: string }[] = [];
  if (acp !== undefined) {
    models = acp.availableModels.map((model) => ({
      id: model.modelId,
      label: model.name ?? model.modelId,
      source: "acp",
    }));
  } else if (driver === "terminal") {
    try {
      models = (await deps.menu(agentId)).map((model) => ({
        id: model.id,
        label: model.label,
        source: model.source,
      }));
    } catch {
      models = [];
    }
  }
  models = models
    .filter((model) => model.id !== current)
    .slice(0, MAX_SUGGESTIONS);

  const others = otherAgents(database, deps, agentId);
  return { nodeId, agentId, driver, current, models, others };
}

/** 装配里的取数：模型菜单、会话目录、本机装了没、用量域的凭据位置。 */
export function suggestDeps(
  settings: AgentSettings,
  acpModels: SuggestDeps["acpModels"],
): SuggestDeps {
  return {
    settings,
    acpModels,
    menu: (agentId) => modelMenu(settings, agentId),
    installed: (agentId) => {
      const command = definition(baseAgent(settings, agentId))?.launchCmd;
      return command !== undefined && resolveCommand(command) !== undefined;
    },
    loggedIn: (agentId) => {
      const provider = usageDomain()
        ?.service.snapshot()
        .providers.find((entry) => entry.id === baseAgent(settings, agentId));
      return provider !== undefined && provider.credentialSource !== "none";
    },
  };
}

const MENU_WAIT_MS = 3_000;

/** 一家 Agent 的模型菜单（CLI 自报 > 目录 > 内置）；最多等几秒，等不到答空表。 */
export async function modelMenu(
  settings: AgentSettings,
  agentId: string,
): Promise<AgentModel[]> {
  const base = baseAgent(settings, agentId);
  const launchCmd = definition(base)?.launchCmd;
  const menu = menuFor({
    baseAgent: base,
    ...(launchCmd === undefined ? {} : { launchCmd }),
    catalog: modelsDomain()?.catalog.current() ?? emptyCatalog(),
  });
  return Promise.race([
    menu,
    new Promise<AgentModel[]>((resolve) => {
      const timer = setTimeout(() => resolve([]), MENU_WAIT_MS);
      timer.unref?.();
    }),
  ]);
}

/**
 * 卡片里每个受限成员的一行建议（契约 §135）。固定句式，不带提供方原文：
 * `「X」可换：<模型…>；其他 CLI：<…>。就地换：canvas model --to <id> --model <模型>。`
 */
export function suggestionLine(
  title: string,
  suggestion: ModelSuggestion,
): string {
  const parts: string[] = [];
  if (suggestion.models.length > 0) {
    parts.push(
      `可换：${suggestion.models.map((model) => model.id).join("、")}`,
    );
  }
  if (suggestion.others.length > 0) {
    parts.push(
      `其他 CLI：${suggestion.others
        .map(
          (other) =>
            `${other.agent}${other.login === "ok" ? "" : "（未核实登录）"}`,
        )
        .join("、")}`,
    );
  }
  if (parts.length === 0) return "";
  return (
    `「${title}」${parts.join("；")}。` +
    (suggestion.models.length > 0
      ? `就地换：canvas model --to ${suggestion.nodeId} --model <模型>。`
      : "")
  );
}
