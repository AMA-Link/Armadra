import type { DatabaseSync } from "node:sqlite";

import {
  type AgentSettings,
  availableAgentIds,
  baseAgent,
  definition,
  resolveCommand,
} from "../agent/registry";
import { loadNode, loadSession } from "../collab/nodes";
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
  /** 用量域能佐证这家有凭据；`false` 是「未核实」，不是「没登录」。 */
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

/** 此刻停在额度 / 限流 / 未登录上的节点，各是哪家 Agent。 */
function limitedAgents(database: DatabaseSync): Set<string> {
  const rows = database
    .prepare(
      "SELECT DISTINCT agent_id FROM agent_status WHERE block_reason IS NOT NULL",
    )
    .all() as { agent_id: string }[];
  return new Set(rows.map((row) => row.agent_id));
}

function driverOf(database: DatabaseSync, nodeId: string): "terminal" | "acp" {
  const sessionId = loadSession(database, nodeId)?.sessionId;
  if (sessionId === undefined) return "terminal";
  const row = database
    .prepare("SELECT backend_kind FROM terminal_sessions WHERE id = ?")
    .get(sessionId) as { backend_kind?: string } | undefined;
  return row?.backend_kind === "acp" ? "acp" : "terminal";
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
  const driver = driverOf(database, nodeId);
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

  const stuck = limitedAgents(database);
  const ownBase = baseAgent(deps.settings, agentId);
  const others: OtherAgent[] = [];
  for (const id of availableAgentIds(deps.settings)) {
    if (others.length >= MAX_SUGGESTIONS) break;
    if (id === agentId || baseAgent(deps.settings, id) === ownBase) continue;
    if (stuck.has(id) || !deps.installed(id)) continue;
    others.push({
      agent: id,
      label: definition(id)?.label ?? id,
      verifiedLogin: deps.loggedIn(id),
    });
  }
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
    menu: async (agentId) => {
      const base = baseAgent(settings, agentId);
      const launchCmd = definition(base)?.launchCmd;
      const menu = menuFor({
        baseAgent: base,
        ...(launchCmd === undefined ? {} : { launchCmd }),
        catalog: modelsDomain()?.catalog.current() ?? emptyCatalog(),
      });
      // 菜单第一次要起 `--help`，最多等几秒；等不到就只给「其他 CLI」。
      return Promise.race([
        menu,
        new Promise<AgentModel[]>((resolve) => {
          const timer = setTimeout(() => resolve([]), MENU_WAIT_MS);
          timer.unref?.();
        }),
      ]);
    },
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
            `${other.agent}${other.verifiedLogin ? "" : "（未核实登录）"}`,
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
