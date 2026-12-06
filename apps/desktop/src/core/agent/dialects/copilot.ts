import { ACP_MODE_TABLE } from "@armadra/shared";
import type { AgentDialect } from "./types";
import { STATE_SOURCE_HOOK } from "./state-sources";

/** copilot 的方言：copilot 在共享表里的全部特殊处理（Armadra#1094）。 */
export const COPILOT_DIALECT: AgentDialect = {
  id: "copilot",
  approvalKeys: {
    allow: "y\r",
    deny: "n\r",
  },
  screen: {
    dialogs: [
      {
        // 选项 2 会把目录记进用户配置。
        id: "copilot.folder-trust",
        pattern:
          /Confirm folder trust|Do you trust the files in this folder\?|Yes, and remember this folder for future sessions|Copilot may attempt to read, modify, and execute files/i,
        verified: false,
        source:
          "GitHub 官方文档《Using GitHub Copilot CLI》（2026-10 查阅），本机未安装",
      },
    ],
  },
  stateSource: STATE_SOURCE_HOOK,
  capabilities: { hooks: true, subagent: false },
  acp: {
    agentId: "copilot",
    support: "native",
    program: "copilot",
    args: ["--acp", "--stdio"],
    sessionId: "opaque",
    resume: "none",
    // 三条旗标在 `--acp` 下是否生效待真跑核实（G3-7）。
    modes: ACP_MODE_TABLE.copilot,
    injection: { mcp: true, mcpViaArgs: true, reuse: ["args", "env"] },
    expectedProcess: ["copilot"],
    canvasTools: "mcp",
  },
};
