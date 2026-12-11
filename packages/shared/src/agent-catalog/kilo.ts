import type { CatalogAgent } from "./types.js";

/**
 * Kilo（`@kilocode/cli`，命令 `kilo`）以 ACP 会话的形式提供（`kilo acp`）。
 * 包只有一个 node 垫片，原生二进制在 optionalDependencies 的平台包里，
 * `--ignore-scripts` 装完能起，不需要安装脚本。
 */
export const KILO_AGENT: CatalogAgent = {
  id: "acp:kilo",
  label: "Kilo",
  mark: "Kl",
  color: "#e5d83a",
  stage: "preview",
  launch: { program: "kilo", args: ["acp"] },
  protocol: 1,
  cli: {
    checked: ">=7.8.40 <8.0.0",
    updateCommand: "npm install --global @kilocode/cli@latest",
  },
  install: [
    { kind: "detect" },
    { kind: "npm", package: "@kilocode/cli@7.8.40" },
  ],
  docs: { install: "https://kilo.ai/docs/cli" },
  modes: {
    default: {},
    "auto-edit": null,
    "full-auto": null,
    plan: null,
  },
  verified: {
    load: true,
    mcp: true,
    modes: false,
    models: false,
    login: false,
    limits: false,
    source:
      "kilo 7.8.40，catalog-verify（隔离 HOME、~/.config/kilo/kilo.json 配一个 openai-compatible 提供方指向回环假模型）2026-12-11：load 成立（一轮对话后另起进程回放，助手文本一致、有用户块，未知会话报错）；mcp 成立（桩的 initialize / tools/list 到达，模型请求里有桩的工具）；modes 留假（session/new 只给 configOptions 里的 mode：code / ask / debug / orchestrator / plan，不报 modes；set_mode 接受已知 id、拒绝未知 id，但没有 current_mode_update 可对质，切换是否生效未证实）；models 留假（只有 configOptions 的 model，没有 models 目录，目录是内置清单不是配置回显）；login（kilo-login 是终端里 kilo auth login，没核）、limits 未核；不登录也能 session/new",
  },
};
