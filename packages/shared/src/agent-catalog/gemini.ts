import type { CatalogAgent } from "./types.js";

/**
 * Gemini CLI（`@google/gemini-cli`）以 ACP 会话的形式提供（`gemini --acp`）；
 * 迁移 0014 退役的旧内置适配不恢复，id 是 `acp:gemini`，没有 hook、转录与配额查询。
 *
 * `modes` 在隔离 HOME 里要关掉目录信任才核得到：目录不受信任时 `autoEdit` / `yolo`
 * 的 `session/set_mode` 会答内部错误，只有 `default` 与 `plan` 切得过去。
 *
 * 核实用 `tools/probes/agent-e2e/catalog-verify.mjs acp:gemini`，快照由
 * `catalog-drift.mjs` 对 `gemini-surface.json`。`verified` 里为真的位只写在隔离 HOME
 * 下实测成立的；其余留假，等有账号的人用 `--real-home` 核实。
 */
export const GEMINI_AGENT: CatalogAgent = {
  id: "acp:gemini",
  label: "Gemini CLI",
  mark: "Ge",
  color: "#4285f4",
  stage: "preview",
  launch: { program: "gemini", args: ["--acp"] },
  protocol: 1,
  cli: {
    checked: ">=0.73.0 <1.0.0",
    updateCommand: "npm install --global @google/gemini-cli@latest",
  },
  node: ">=20",
  install: [
    { kind: "detect" },
    { kind: "npm", package: "@google/gemini-cli@0.73.0" },
  ],
  docs: { install: "https://github.com/google-gemini/gemini-cli" },
  modes: {
    default: { modeId: "default" },
    "auto-edit": { modeId: "autoEdit" },
    "full-auto": { modeId: "yolo" },
    plan: { modeId: "plan" },
  },
  verified: {
    load: true,
    mcp: true,
    modes: true,
    models: true,
    login: false,
    limits: false,
    source:
      "gemini 0.73.0，catalog-verify（隔离 HOME、占位 API key、回环假模型、目录信任已关）2026-12-11：load、mcp、modes、models 成立；login、limits 未核。目录未受信任时 autoEdit / yolo 的 set_mode 答 -32603",
  },
};
