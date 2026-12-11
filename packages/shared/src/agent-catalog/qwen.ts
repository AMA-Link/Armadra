import type { CatalogAgent } from "./types.js";

/**
 * Qwen Code（`@qwen-code/qwen-code`）以 ACP 会话的形式提供（`qwen --acp`）。
 * 核实方式与 Gemini CLI 相同；`verified` 里为假的位等有账号的人用 `--real-home` 核实。
 * 它的登录方法只有一个 terminal 型（`--auth-type=openai`），隔离下报的模型目录
 * 只是配置的回显，所以 `models` 留假。
 */
export const QWEN_AGENT: CatalogAgent = {
  id: "acp:qwen",
  label: "Qwen Code",
  mark: "Qw",
  color: "#615ced",
  stage: "preview",
  launch: { program: "qwen", args: ["--acp"] },
  protocol: 1,
  cli: {
    checked: ">=0.29.9 <1.0.0",
    updateCommand: "npm install --global @qwen-code/qwen-code@latest",
  },
  node: ">=22",
  install: [
    { kind: "detect" },
    { kind: "npm", package: "@qwen-code/qwen-code@0.29.9" },
  ],
  docs: { install: "https://github.com/QwenLM/qwen-code" },
  modes: {
    default: { modeId: "default" },
    "auto-edit": { modeId: "auto-edit" },
    "full-auto": { modeId: "yolo" },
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
      "qwen-code 0.29.9，catalog-verify（隔离 HOME、占位 OPENAI_API_KEY、回环假模型）2026-12-11：load、mcp、modes 成立；models（隔离下目录只有配置的回显，切换无从核）、login、limits 未核",
  },
};
