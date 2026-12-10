import { ACP_MODE_TABLE } from "@armadra/shared";
import type { AgentDialect } from "./types";
import { STATE_SOURCE_HOOK } from "./state-sources";

/** codex 的方言：codex 在共享表里的全部特殊处理（Armadra#1094）。 */
export const CODEX_DIALECT: AgentDialect = {
  id: "codex",
  approvalKeys: {
    allow: "y\r",
    deny: "n\r",
  },
  limits: [
    {
      id: "codex.usage-limit",
      pattern: /you(?:'|’)ve hit your usage limit|usage limit/i,
      reason: "quota",
      verified: false,
      source: "Codex 社区报告的措辞，未对本机实物（待真机核实）",
    },
    {
      id: "codex.stream-429",
      pattern: /exceeded retry limit, last status: 429|too many requests/i,
      reason: "rate_limited",
      verified: false,
      source: "Codex 社区报告的措辞，未对本机实物（待真机核实）",
    },
  ],
  screen: {
    dialogs: [
      {
        id: "codex.folder-trust",
        pattern:
          /Trust this folder\?|\bTrust and continue\b|Your trust decision will be saved/,
        verified: true,
        source: "Codex 0.159.3 本机画面；0.160.0 安装包字符串",
      },
      {
        // 两种形态：模态的「Update available! A -> B」加三个选项（`Update now
        // (runs …)` / `Skip` / `Skip until next version`），与 0.160.0 的
        // 「✨ Update available!」加 `See full release notes`。后者不认安装方式
        // 时只是历史里的一条横幅，下面就是输入框——位置规则让它放行。
        id: "codex.update",
        pattern:
          /Update available\b|Update now \(runs|Skip until next version|See full release notes/,
        verified: true,
        source: "Codex 0.155.1 本机画面；0.160.0 安装包字符串",
      },
      {
        // 回车 = 「Trust all and continue」，会把信任写进用户的 config.toml。
        id: "codex.hooks-review",
        pattern:
          /Hooks need review|Trust all and continue|Continue without trusting \(hooks won't run\)/,
        verified: true,
        source: "Codex 0.160.0 安装包字符串（startup_hooks_review）",
      },
      {
        // 回车 = 「Try new model」，改写用户的模型配置。
        id: "codex.model-migration",
        pattern:
          /Codex just got an upgrade\. Introducing|\bTry new model\b|\bUse existing model\b/,
        verified: true,
        source: "Codex 0.160.0 安装包字符串（model_migration）",
      },
      {
        id: "codex.sign-in",
        pattern:
          /Choose how you want to use Codex|Sign in with ChatGPT to use Codex as part of your paid plan|Provide your own API key/,
        verified: true,
        source: "Codex 0.160.0 安装包字符串（onboarding）",
      },
      {
        id: "codex.rate-limit-switch",
        pattern:
          /Switch to .+ for lower credit usage\?|Keep current model \(never show again\)/,
        verified: true,
        source: "Codex 0.160.0 安装包字符串",
      },
      {
        id: "codex.full-access-warning",
        pattern: /Yes, continue anyway|Apply full access for this session/,
        verified: true,
        source: "Codex 0.160.0 安装包字符串",
      },
      {
        id: "codex.mcp-install",
        pattern: /Install MCP servers\?/,
        verified: true,
        source: "Codex 0.160.0 安装包字符串",
      },
      {
        id: "codex.database-rebuilt",
        pattern:
          /Codex rebuilt its local database|Codex detected a damaged local database/,
        verified: true,
        source: "Codex 0.160.0 安装包字符串",
      },
    ],
    prompt: {
      // `›` 加占位文字（`Ask Codex to do anything` / `Ask a follow-up
      // question`）。对话框的选项也用 `›`，后面跟编号；启动或接回还没完成时
      // 输入框里是 `Waiting for startup` / `Resuming session…`，那时打进去的
      // 字只会被排进 Codex 自己的队，不算就绪。
      pattern:
        /^\s*›(?!\s*\d+\.)(?!\s*(?:Waiting for startup|Resuming session|Forking session))/,
      verified: true,
      source: "Codex 0.159.3 本机画面；0.160.0 安装包字符串",
    },
  },
  stateSource: STATE_SOURCE_HOOK,
  launchGate: { concurrency: 1, holdMs: 6_000, jitterMs: [500, 1_500] },
  configDir: { env: "CODEX_HOME", dir: ".codex" },
  capabilities: { hooks: true, subagent: true },
  acp: {
    agentId: "codex",
    support: "official",
    program: "codex-acp",
    args: [],
    sessionId: "same",
    resume: "load",
    modes: ACP_MODE_TABLE.codex,
    injection: { mcp: true, reuse: ["env"] },
    expectedProcess: ["codex-acp"],
    canvasTools: "mcp",
  },
};
