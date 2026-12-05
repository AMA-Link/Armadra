import { ACP_MODE_TABLE } from "@armadra/shared";
import type { AgentDialect } from "./types";
import { STATE_SOURCE_TRANSCRIPT } from "./state-sources";
import { GROK_EXIT_PLAN_MODE } from "../../acp/ext-requests";

/** grok 的方言：grok 在共享表里的全部特殊处理（Armadra#1094）。 */
export const GROK_DIALECT: AgentDialect = {
  id: "grok",
  approvalKeys: {
    // 审批卡是编号会跳号的菜单（`3 (●) Yes, proceed`、`4 (○) No, reject`），默认
    // 焦点还随用户的 `[ui] default_selected_permission` 变；盲发 `y\r` 会把
    // 字符打进输入框。首期只报 waiting、不代答（G5 先读画面再答）：不发键。
    allow: "",
    deny: "",
  },
  screen: {
    dialogs: [
      {
        // 目录里有项目指令 / `.grok` / `.claude`，或用户有自己的 hook 时，除家目录外
        // 每个目录都问；输入框里打字就是作答（`y` 进、`n` 直接退出），所以它是
        // 投递的硬前置。「Yes」会把决定记进用户的 `trusted_folders.toml`。
        id: "grok.folder-trust",
        pattern:
          /Do you trust the contents of this directory\?|Grok Build may run or modify contents in this directory/,
        verified: true,
        source: "Grok Build 1.0.92 本机画面（tmux / PTY，2026-11-24）",
      },
      {
        // 工具审批卡：选项行 `3 (●) Yes, proceed`（编号会跳号）与页脚
        // `1/5:select │ Tab:next option`。卡出现时输入框被它顶掉，Enter 或数字键
        // 就是在替人答题。
        id: "grok.approval",
        pattern:
          /^\s*[┃|]\s+\d\s+\([○●]\)\s+\S|\d\/\d:select\s+[│|]\s+Tab:next option/,
        verified: true,
        source: "Grok Build 1.0.92 本机画面（tmux，2026-11-24）",
      },
      {
        // plan 模式下 exit_plan_mode 之后的计划审阅：回合不结束，画面出现动作栏
        // `a approve | s request changes | c comment | y copy plan | q quit plan`
        // （预览有焦点时是 `a:approve │ q:quit plan` 的写法；按 Tab 把焦点切到输入框后，动作栏在提示符上方、页脚变成 `Tab:plan │ Esc:back`，只剩输入框下边框的 `· plan approval` 还在提示符之后），焦点在预览时按单个
        // 字母就会执行对应动作——往里投正文等于替人点「批准」或「退出」。
        id: "grok.plan-review",
        pattern:
          /a approve\s+\|\s+s request changes|a:approve\s+│\s+q:quit plan|·\s+plan approval\s+─*╯/,
        verified: true,
        source: "Grok Build 1.0.92 本机画面（审查实测，2026-11-25）",
      },
    ],
    prompt: {
      // 输入框 `│ ❯ … │`（空的，或带灰色的建议文字）。滚动区里用户消息的回显
      // `❯ go  5:34 PM` 没有左边框，不是提示符。
      pattern: /^\s*│\s*❯(?:\s|$)/,
      verified: true,
      source: "Grok Build 1.0.92 本机画面（tmux，2026-11-24）",
    },
  },
  stateSource: STATE_SOURCE_TRANSCRIPT,
  capabilities: { hooks: true, subagent: false },
  acp: {
    agentId: "grok",
    support: "native",
    program: "grok",
    // `--no-leader`：会话 pid 就是适配器 pid，也不被用户配置里的 `use_leader`
    // 带到共享的 leader 进程上；`stdio` 必须最后（见 `trailingArgs`）。
    args: ["agent", "--no-leader"],
    trailingArgs: ["stdio"],
    // 真账号实测（1.0.92）：`session/new` 的 sessionId 与会话目录名、hook 的
    // sessionId 是同一个 UUIDv7；`session/load`（回放历史）与 `session/resume` 都有。
    sessionId: "same",
    resume: "load",
    // 全自动仍走启动旗标 `--always-approve`：ACP 里没有会话内切换权限的入口
    // （`set_mode` 只认 default / plan）。文档说 load 时传 `yoloMode: false` 能关掉
    // always-approve，但旗标已经能用，换成 `_meta` 没有好处，也就不发（契约 §126）。
    modes: ACP_MODE_TABLE.grok,
    // 画布工具走 stdio `mcpServers`（实测 `mcp_server_connected`）；画布说明走
    // `_meta.rules`（追加到系统提示，隔离环境 + 脚本化模型实测落进了 system 消息）。
    // 不发 `pluginDirs`：画布工具已经走 MCP，状态来自 ACP 自己，没有要挂的插件。
    injection: { mcp: true, reuse: [] },
    sessionMeta: (input) =>
      input.instructions === undefined || input.instructions.trim() === ""
        ? undefined
        : { rules: input.instructions },
    metaVerified: true,
    metaOnNew: true,
    // 计划审批（plan 模式提交计划）：先接上管线，plan 模式本身仍关着（见 `NO_ACP_LANDING`）
    // 到应答形状用真账号核对之后再开（Armadra#1021）。
    extRequests: { "_x.ai/exit_plan_mode": GROK_EXIT_PLAN_MODE },
    expectedProcess: ["grok", "grok-native"],
    canvasTools: "mcp",
  },
};
