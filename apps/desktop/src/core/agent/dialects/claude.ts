import { ACP_MODE_TABLE } from "@armadra/shared";
import type { AgentDialect } from "./types";
import { STATE_SOURCE_HOOK } from "./state-sources";

/** claude 的方言：claude 在共享表里的全部特殊处理（Armadra#1094）。 */
export const CLAUDE_DIALECT: AgentDialect = {
  id: "claude",
  approvalKeys: {
    // Claude 的权限提示是编号菜单：`1` 是允许，`3` 是「不，并告诉它改做什么」。
    allow: "1\r",
    deny: "3\r",
  },
  limits: [
    {
      id: "claude.usage-limit",
      pattern: /usage limit reached|5-hour limit reached|weekly limit reached/i,
      reason: "quota",
      verified: false,
      source:
        "Claude Code 官方文档与社区报告的措辞，未对本机实物（待真机核实）",
    },
    {
      id: "claude.credit-balance",
      pattern: /credit balance is too low/i,
      reason: "quota",
      verified: false,
      source:
        "Claude Code 官方文档与社区报告的措辞，未对本机实物（待真机核实）",
    },
    {
      id: "claude.login-required",
      pattern: /please run \/login|invalid api key/i,
      reason: "auth",
      verified: false,
      source:
        "Claude Code 官方文档与社区报告的措辞，未对本机实物（待真机核实）",
    },
  ],
  screen: {
    dialogs: [
      {
        id: "claude.workspace-trust",
        pattern:
          /Is this a project you created or one you trust\?|Yes, I trust this folder/i,
        verified: true,
        source: "Claude Code 2.1.286 安装包字符串",
      },
      {
        id: "claude.bypass-permissions-warning",
        pattern: /Claude Code running in Bypass Permissions mode/i,
        verified: true,
        source: "Claude Code 2.1.286 安装包字符串",
      },
      {
        id: "claude.auto-mode-default",
        pattern:
          /Make auto mode your default permission mode\?|Yes, set auto mode as my default permission mode/i,
        verified: true,
        source: "Claude Code 2.1.286 安装包字符串与本机画面（2026-10-02）",
      },
    ],
    prompt: {
      // 输入框里只有一个 `❯`，页脚是 `? for shortcuts` 或权限模式那一行。对话
      // 框的选项也用 `❯` 标当前项，但后面跟着编号，所以只认「单独一个 `❯`」。
      pattern:
        /^\s*[│|]?\s*[❯>]\s*[│|]?\s*$|\? for shortcuts|\(shift\+tab to cycle\)/,
      verified: true,
      source: "Claude Code 2.1.286 本机画面",
    },
  },
  stateSource: STATE_SOURCE_HOOK,
  configDir: { env: "CLAUDE_CONFIG_DIR", dir: ".claude" },
  capabilities: { hooks: true, subagent: true },
  answersOnCanvas: true,
  acp: {
    agentId: "claude",
    support: "official",
    program: "claude-agent-acp",
    args: [],
    sessionId: "same",
    resume: "load",
    modes: ACP_MODE_TABLE.claude,
    // `--settings` / `--plugin-dir` / `--append-system-prompt-file` 在 ACP
    // 下没有对应参数（D6）：画布工具走 MCP；mod 经 SDK 宿主认的
    // `CLAUDE_CODE_PLUGIN_DIRS` 挂（只挂 mod，不挂技能插件），只带斜杠命令与
    // hello，状态仍由 ACP 会话写。`CLAUDE_CONFIG_DIR` 不设，沿用用户登录。
    injection: { mcp: true, reuse: [], mods: true },
    expectedProcess: ["claude-agent-acp"],
    canvasTools: "mcp",
  },
};
