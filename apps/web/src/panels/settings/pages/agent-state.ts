import type { AgentInfo } from "@armadra/shared";

import type { AgentMode } from "../../../app/preferences-store";
import type { AgentIntegration } from "./integration/types";

/** 一家 CLI 在这台主机上的状态；`ready` 时主表上不画徽标。 */
export type AgentState =
  "ready" | "installNeeded" | "updateNeeded" | "disabled";

/**
 * 主表一行的状态（§2.5）：禁用优先，其次没装，再次注入产物要重新生成。
 * 集成状态还没读回来时按「可用」算，读回来再换。
 */
export function agentState(
  agent: AgentInfo,
  integration: AgentIntegration | null,
  mode: AgentMode,
): AgentState {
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
