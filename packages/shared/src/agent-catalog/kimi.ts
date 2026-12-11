import type { CatalogAgent } from "./types.js";

/**
 * Kimi Code（`@moonshot-ai/kimi-code`，命令 `kimi`）以 ACP 会话的形式提供（`kimi acp`）。
 * 官方安装脚本把程序放在 `~/.kimi-code/bin/kimi`，PATH 上找不到时看那里。
 *
 * 核实用 `tools/probes/agent-e2e/catalog-verify.mjs acp:kimi`（隔离 HOME 里写
 * `.kimi-code/config.toml`，配一个 `type = "openai"`、`api_key_env = "OPENAI_API_KEY"`
 * 的提供方，用 `--mock-openai` 指向回环假模型），快照由 `catalog-drift.mjs` 对
 * `kimi-surface.json`。`verified` 里为真的位只写隔离 HOME 下实测成立的。
 * 包只有 `kimi` 一个可执行文件，`--ignore-scripts` 装完能起；要 Node `>=24.15.0`。
 */
export const KIMI_AGENT: CatalogAgent = {
  id: "acp:kimi",
  label: "Kimi Code",
  mark: "Ki",
  color: "#a3e635",
  stage: "preview",
  launch: {
    program: "kimi",
    args: ["acp"],
    locate: [".kimi-code/bin/kimi"],
  },
  protocol: 1,
  cli: {
    checked: ">=2.10.0 <3.0.0",
    updateCommand: "npm install --global @moonshot-ai/kimi-code@latest",
  },
  node: ">=24.15.0",
  install: [
    { kind: "detect" },
    { kind: "npm", package: "@moonshot-ai/kimi-code@2.10.0" },
  ],
  docs: { install: "https://github.com/MoonshotAI/kimi-code" },
  modes: {
    default: { modeId: "default" },
    "auto-edit": { modeId: "yolo" },
    "full-auto": { modeId: "auto" },
    plan: { modeId: "plan" },
  },
  verified: {
    load: true,
    mcp: true,
    modes: true,
    models: false,
    login: false,
    limits: false,
    source:
      "kimi 2.10.0，catalog-verify（隔离 HOME、config.toml 配一个 openai 型提供方指向回环假模型）2026-12-11：mcp 成立（桩的 initialize / tools/list 到达，模型请求里有桩的工具）；modes 逐个 set_mode 成立（会话报 default / plan / auto / yolo，yolo 是常规操作自动通过、auto 是无人值守，故落 auto-edit / full-auto）；load 在第一个进程退出后另起进程回放完整（助手文本一致、有用户块、未知会话报错），第一个进程还活着时 session/load 答 -32603 会话被占用，脚本的同时开两个进程的做法核不到；models 不成立（session/new 只给 configOptions，没有 models 目录，也没有 session/set_model 可核）；login 要账号，terminal 型方法的 args 是 --login 而 _meta 里是 login，不一致，没核；limits 未核",
  },
};
