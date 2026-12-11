import type { CatalogAgent } from "./types.js";

/**
 * Cline（`cline`，命令 `cline`）以 ACP 会话的形式提供（`cline --acp`），
 * `CLINE_NO_AUTO_UPDATE=1` 关自更新。包只有一个 node 垫片，原生二进制在
 * optionalDependencies 的平台包里，`--ignore-scripts` 装完能起；它的
 * `postinstall` 只是预热（`|| true`）。
 *
 * 握手没有声明 `mcpCapabilities`；登录方法都是账号型（`cline`、`cline-pass`、
 * `openai-codex`），启动时向 stderr 打一行提示。
 */
export const CLINE_AGENT: CatalogAgent = {
  id: "acp:cline",
  label: "Cline",
  mark: "Cl",
  color: "#f43f5e",
  stage: "preview",
  launch: {
    program: "cline",
    args: ["--acp"],
    env: { CLINE_NO_AUTO_UPDATE: "1" },
  },
  protocol: 1,
  cli: {
    updateCommand: "npm install --global cline@latest",
  },
  install: [{ kind: "detect" }, { kind: "npm", package: "cline@3.0.76" }],
  docs: { install: "https://github.com/cline/cline" },
  modes: {
    default: {},
    "auto-edit": null,
    "full-auto": null,
    plan: null,
  },
  verified: {
    load: false,
    mcp: false,
    modes: false,
    models: false,
    login: false,
    limits: false,
    source:
      "cline 3.0.76：握手可得（v1、loadSession、没有 mcpCapabilities、三种账号型登录）；session/new 必须先 authenticate 其中一种账号登录（cline auth 配了本地 openai 兼容提供方也不免），隔离 HOME 与回环假模型走不到会话，不用真实账号，所以六位全未核",
  },
};
