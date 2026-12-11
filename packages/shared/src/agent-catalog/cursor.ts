import type { CatalogAgent } from "./types.js";

/**
 * Cursor CLI（`cursor-agent acp`）以 ACP 会话的形式提供。只能 `detect`：官方没有
 * 可固定版本的 npm 包，归档的下载地址与 sha256 未知就不写（设计 §4.1）。
 *
 * 本机没有这个 CLI，也没有账号：启动参数、协议版本、`session/load`、MCP、登录、
 * 模型都没有核实，`verified` 六位全假，只按 `preview` 档提供。
 */
export const CURSOR_AGENT: CatalogAgent = {
  id: "acp:cursor",
  label: "Cursor",
  mark: "Cu",
  color: "#e2e8f0",
  stage: "preview",
  launch: { program: "cursor-agent", args: ["acp"] },
  protocol: 1,
  cli: {},
  install: [{ kind: "detect" }],
  docs: { install: "https://cursor.com/cli" },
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
      "cursor-agent：本机没有 CLI、没有账号，起不来也握不了手，六位全未核；归档地址与 sha256 未知，只 detect",
  },
};
