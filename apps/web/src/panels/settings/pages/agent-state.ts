import { catalogAgent, compareVersions, type AgentInfo } from "@armadra/shared";

import type { AgentMode } from "../../../app/preferences-store";
import type { AgentIntegration } from "./integration/types";

/**
 * 一家 CLI 在这台主机上的状态；`ready` 时主表上不画徽标。`loginNeeded` 与 `preview`
 * 只有目录行会有（契约 §145）。
 */
export type AgentState =
  | "ready"
  | "installNeeded"
  | "updateNeeded"
  | "loginNeeded"
  | "preview"
  | "disabled";

/** 内置家：不是目录行、不是用户自己的 `custom:` 条目（老 core 不报 `kind`，按内置）。 */
export function isBuiltinRow(agent: Pick<AgentInfo, "kind" | "baseAgent">) {
  return (
    !agent.baseAgent && (agent.kind === undefined || agent.kind === "builtin")
  );
}

/** 目录行（`acp:<名>`，契约 §145）。 */
export function isCatalogRow(agent: Pick<AgentInfo, "kind">): boolean {
  return agent.kind === "catalog";
}

/** 目录行读不到集成状态（`mode: "none"`），不替它们发这个请求。 */
export interface CatalogFacts {
  /** 最近一次 `session/new` 答了要登录（`settings.agents.probes[<id>].auth`）。 */
  readonly loginRequired?: boolean;
}

/**
 * 最近一次 `session/new` 是否答了要登录：读本机设置文档里的 `agents.probes[<id>].auth`
 * （契约 §145.3），core 看不到的如实当「不需要」。
 */
export function loginRequiredOf(settings: unknown, agentId: string): boolean {
  const agents = (
    settings as { agents?: { probes?: unknown } } | null | undefined
  )?.agents;
  const probes = agents?.probes as Record<string, unknown> | undefined;
  const auth = (
    probes?.[agentId] as { auth?: { required?: unknown } } | undefined
  )?.auth;
  return auth?.required === true;
}

/** 已装版本低于目录条目的 `cli.floor`；没有条目、没有版本、没有下限都不算过旧。 */
export function catalogOutdated(
  agent: Pick<AgentInfo, "id" | "probe">,
): boolean {
  const floor = catalogAgent(agent.id)?.cli.floor;
  const version = agent.probe?.version;
  return (
    floor !== undefined &&
    typeof version === "string" &&
    compareVersions(version, floor) < 0
  );
}

/**
 * 目录行的状态：禁用优先；`preview` 档没被打开就是「预览」；其次没装、过旧、要登录。
 */
function catalogState(
  agent: AgentInfo,
  mode: AgentMode,
  facts: CatalogFacts,
): AgentState {
  if (mode === "disabled") return "disabled";
  if (agent.stage === "preview" && agent.catalogEnabled !== true)
    return "preview";
  if (!agent.installed) return "installNeeded";
  if (catalogOutdated(agent)) return "updateNeeded";
  if (facts.loginRequired === true) return "loginNeeded";
  return "ready";
}

/**
 * 主表一行的状态（§2.5）：禁用优先，其次没装，再次注入产物要重新生成。
 * 集成状态还没读回来时按「可用」算，读回来再换。
 */
export function agentState(
  agent: AgentInfo,
  integration: AgentIntegration | null,
  mode: AgentMode,
  facts: CatalogFacts = {},
): AgentState {
  if (isCatalogRow(agent)) return catalogState(agent, mode, facts);
  if (mode === "disabled") return "disabled";
  if (!agent.installed) return "installNeeded";
  if (
    integration &&
    integration.mode !== "none" &&
    agent.capabilities.includes("hooks") &&
    (integration.stale ||
      !integration.hook.installed ||
      !integration.skill.installed)
  )
    return "updateNeeded";
  return "ready";
}
