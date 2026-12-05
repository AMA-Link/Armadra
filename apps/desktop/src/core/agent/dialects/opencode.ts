import { ACP_MODE_TABLE } from "@armadra/shared";
import type { AgentDialect } from "./types";
import { STATE_SOURCE_EXTENSION } from "./state-sources";

/** opencode 的方言：opencode 在共享表里的全部特殊处理（Armadra#1094）。 */
export const OPENCODE_DIALECT: AgentDialect = {
  id: "opencode",
  approvalKeys: {
    // 选择列表（Allow once / Allow always / Reject），光标起始在「Allow once」：
    // 回车选它，Escape 是列表自己的拒绝键；`y` / `n` 在那里没有绑定。
    allow: "\r",
    deny: "\u001b",
  },
  // OpenCode：官方文档（opencode.ai/docs/tui，2026-10 查阅）没有启动对话框，提
  // 供方在 `/connect` 里手动加；提示符没核实。整条门不跑。
  screen: { dialogs: [] },
  stateSource: STATE_SOURCE_EXTENSION,
  capabilities: { hooks: true, subagent: false },
  answersOnCanvas: true,
  acp: {
    agentId: "opencode",
    support: "native",
    program: "opencode",
    args: ["acp"],
    sessionId: "same",
    resume: "load",
    modes: ACP_MODE_TABLE.opencode,
    injection: { mcp: true, reuse: ["env"] },
    expectedProcess: ["opencode"],
    canvasTools: "mcp",
  },
};
