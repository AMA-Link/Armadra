import { ACP_MODE_TABLE } from "@armadra/shared";
import type { AgentDialect } from "./types";
import { STATE_SOURCE_EXTENSION } from "./state-sources";

/** omp 的方言：omp 在共享表里的全部特殊处理（Armadra#1094）。 */
export const OMP_DIALECT: AgentDialect = {
  id: "omp",
  approvalKeys: {
    allow: "y\r",
    deny: "n\r",
  },
  screen: {
    dialogs: [
      {
        id: "omp.project-trust",
        pattern:
          /Trust project folder\?|Trust \(this session only\)|Do not trust \(this session only\)/,
        verified: false,
        source:
          "按同源的 Pi 1.0.0 推断；OMP 官方文档只提到 `omp setup`，本机未安装",
      },
    ],
  },
  stateSource: STATE_SOURCE_EXTENSION,
  capabilities: { hooks: true, subagent: false },
  acp: {
    agentId: "omp",
    support: "native",
    program: "omp",
    args: ["acp"],
    sessionId: "same",
    resume: "load",
    modes: ACP_MODE_TABLE.omp,
    injection: { mcp: true, reuse: ["args"] },
    expectedProcess: ["omp"],
    canvasTools: "mcp",
  },
};
