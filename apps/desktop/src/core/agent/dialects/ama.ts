import { ACP_MODE_TABLE } from "@armadra/shared";
import type { AgentDialect } from "./types";
import { STATE_SOURCE_EXTENSION } from "./state-sources";

/** ama 的方言：ama 在共享表里的全部特殊处理（Armadra#1094）。 */
export const AMA_DIALECT: AgentDialect = {
  id: "ama",
  approvalKeys: {
    allow: "y\r",
    deny: "n\r",
  },
  stateSource: STATE_SOURCE_EXTENSION,
  capabilities: { hooks: true, subagent: false },
  answersOnCanvas: true,
  acp: {
    agentId: "ama",
    support: "native",
    program: "ama",
    args: ["--mode", "acp"],
    profileFlag: "--profile",
    sessionId: "same",
    resume: "resume",
    // 模式 id 就是 ama 的权限模式（`@armadra/agent` docs/acp.md）。
    modes: ACP_MODE_TABLE.ama,
    injection: { mcp: false, reuse: [] },
    expectedProcess: ["ama", "ama.cjs"],
    canvasTools: "runners",
  },
};
