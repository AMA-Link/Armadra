import { ACP_MODE_TABLE } from "@armadra/shared";
import type { AgentDialect } from "./types";
import { systemPromptAppendMeta } from "../../acp/session-meta";

/** agy 的方言：agy 在共享表里的全部特殊处理（Armadra#1094）。 */
export const AGY_DIALECT: AgentDialect = {
  id: "agy",
  approvalKeys: {
    // 没有可以盲发的答复键（卡的选项靠方向键与回车）：不写，答「没答成」。
    allow: "",
    deny: "",
  },
  // Antigravity：只有 `--unverified`（没有状态通道）时才用得到这道门。提示符取输入框
  // 下面那一行页脚：空闲时左侧是 `? for shortcuts`，右侧是 `auto · <模型> · <强度>`
  // （Default 模式只有一个 `·`）。生成时与审批卡开着时左侧都换成 `esc to cancel`
  // （1.5.16 真画面；1.5.17 二进制里 derivePhase / deriveHints / RenderBuiltIn 一致：
  // 待确认列表非空时阶段是 ToolConfirmation，强制显示 EscToCancel，不画
  // `? for shortcuts`）。agy 不发 OSC 133，所以只能靠页脚。答过的审批卡留在历史里
  // （页脚在它下面）按位置规则放行。
  screen: {
    prompt: {
      pattern: /^\s*\? for shortcuts\s+\S.*·/,
      verified: true,
      source:
        "Antigravity CLI 1.5.16 本机真画面的空闲页脚与开卡画面（tmux / PTY，2026-11-24；开卡时左侧是 `esc to cancel`）；1.5.17 二进制一致",
    },
    dialogs: [
      {
        // 「Yes」会把目录记进用户的信任列表。
        id: "agy.folder-trust",
        pattern:
          /Yes, I trust this folder|Do you trust the contents of this project\?/,
        verified: true,
        source: "Antigravity CLI 1.5.16 本机真画面（tmux / PTY，2026-11-24）",
      },
      {
        // 审批卡的选项行；卡出现时输入框被它顶掉，页脚左侧是 `esc to cancel`。
        id: "agy.approval",
        pattern:
          /Yes, allow creation|No, deny creation|Yes, and always allow|No, and always deny|Yes, grant permission for/,
        verified: true,
        source:
          "Antigravity CLI 1.5.16 本机真画面的开卡（2026-11-24，选项 `Yes, allow creation` / `Yes, and always allow non-workspace access` / `No, deny creation`）；1.5.17 二进制一致",
      },
      {
        // 回合已经结束、有工件等着人审（计划模式的实施计划就是一个）：阶段是
        // ReviewAvailable，页脚可以画 `? for shortcuts`，所以输入框看上去是空闲的。
        // 待审提示 `N artifact(s) · /artifact to review` 画在页脚上方，位置规则会把它
        // 判成已答过，所以标 `sticky`。真正的拦截靠 OSC 7501 的 `blocked` 否决门
        // （agy 在这个阶段报 blocked / permission / "Approve plan"，契约 §120），这一条
        // 只是再兜一层。
        id: "agy.artifact-pending",
        pattern: /\d+ artifacts? · \/artifact to review/,
        verified: false,
        sticky: true,
        source:
          "Antigravity CLI 1.5.17 二进制反汇编（格式串 `%d %s · /artifact to review`），没有真画面",
      },
      {
        // 审阅面板（ctrl+r 或 `/artifact`）：全屏覆盖层，没有页脚。面板里 `y` 是批准、
        // `n` 是驳回、`shift+a` / `shift+r` 是全部批准 / 驳回，写进去的字会被当成按键。
        id: "agy.artifact-panel",
        pattern:
          /^\s*Action required(?: \(\d+ left\))?\s*$|[□✓✗] (?:new|approved|rejected)\b/,
        verified: false,
        source:
          "Antigravity CLI 1.5.17 二进制反汇编（ArtifactViewModel 的渲染：`Action required (%d left)`、`□ new` / `✓ approved` / `✗ rejected`），没有真画面",
      },
      {
        // 审阅面板的两个确认框：查看器关闭前 `You have %d unsent comment(s). Send to agent?`
        // （选项 `send + close` / `discard + close`），和改工件前
        // `Comments will be discarded if you modify the artifact. Open editor?`。
        id: "agy.artifact-comments",
        pattern:
          /You have \d+ unsent comment\(s\)\. Send to agent\?|Comments will be discarded if you modify the artifact\. Open editor\?/,
        verified: false,
        source:
          "Antigravity CLI 1.5.17 二进制反汇编（字面量 `You have %d unsent comment(s). Send to agent?` 与 `Comments will be discarded if you modify the artifact. Open editor?`），没有真画面",
      },
    ],
  },
  capabilities: { hooks: false, subagent: false },
  acp: {
    agentId: "agy",
    support: "native",
    program: "agy",
    args: ["acp"],
    // 实跑核实（agy 1.5.16，2026-11-24）：ACP `sessionId` 就是 CLI 的会话 id
    //（对话库文件名、hook 的 `conversationId`）；`session/load` 与 `session/resume`
    // 都声明了，接回后 `currentModeId` 回到 `default`，由会话层重设模式。
    sessionId: "same",
    resume: "load",
    modes: ACP_MODE_TABLE.agy,
    // 画布工具走 `session/new.mcpServers`（stdio 被接受、模型看得到工具）。终端注入
    // 在 `agy acp` 下没有对应物（没有 `--settings`；`--add-dir` 的零写入 hook 实测不可行，
    // 见契约 §120），所以不复用。画布说明走 `_meta.antigravity.systemPrompt.append`；键名与
    // 效果没有用真账号核对过，所以 `metaVerified: false`——不发，核对步骤在 Armadra#1053。
    injection: { mcp: true, reuse: [] },
    sessionMeta: (input) =>
      systemPromptAppendMeta("antigravity", input.instructions),
    metaVerified: false,
    expectedProcess: ["agy"],
    canvasTools: "mcp",
  },
};
