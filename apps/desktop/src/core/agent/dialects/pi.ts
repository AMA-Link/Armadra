import { ACP_MODE_TABLE } from "@armadra/shared";
import type { AgentDialect } from "./types";
import { STATE_SOURCE_EXTENSION } from "./state-sources";

/** pi 的方言：pi 在共享表里的全部特殊处理（Armadra#1094）。 */
export const PI_DIALECT: AgentDialect = {
  id: "pi",
  approvalKeys: {
    allow: "y\r",
    deny: "n\r",
  },
  screen: {
    dialogs: [
      {
        // 目录里有 `.pi` 配置或 `.agents/skills` 且缺省信任为 `ask` 时启动就问；
        // 缺省选项「Trust」会把决定存进用户的信任文件。
        id: "pi.project-trust",
        pattern:
          /Trust project folder\?|Trust \(this session only\)|Do not trust \(this session only\)/,
        verified: true,
        source: "Pi 1.0.0 安装包字符串（resolveProjectTrusted）",
      },
    ],
  },
  stateSource: STATE_SOURCE_EXTENSION,
  capabilities: { hooks: true, subagent: false },
  acp: {
    agentId: "pi",
    support: "bundled",
    // 随包的 ama 说 Pi 的 ACP（AMA-Link/Armadra#716）：会话 id 就是 Pi 的；
    // 不带 ama 的 profile，Pi 自己登录。
    program: "ama",
    args: ["--mode", "acp", "--bridge", "pi"],
    sessionId: "same",
    resume: "load",
    modes: ACP_MODE_TABLE.pi,
    // `--` 之后的参数桥原样交给 pi（技能、系统提示注入照用）；MCP 由桥交给
    // Pi 内置的 MCP，画布工具走 §48 的 `mcp`。
    injection: { mcp: true, reuse: ["args"], passthrough: "--" },
    expectedProcess: ["ama", "ama.cjs"],
    canvasTools: "mcp",
  },
};
