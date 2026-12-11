import type { CatalogAgent } from "./types.js";

/**
 * Goose（`goose acp`）以 ACP 会话的形式提供。原生二进制，只能 `detect`：
 * 本机没有这个 CLI，不装、不下载归档；归档地址与 sha256 未知就不写。
 * 启动参数、协议版本、`load`、`mcp`、登录、模型都没有核实，`verified` 六位全假。
 */
export const GOOSE_AGENT: CatalogAgent = {
  id: "acp:goose",
  label: "Goose",
  mark: "Go",
  color: "#38bdf8",
  stage: "preview",
  launch: { program: "goose", args: ["acp"] },
  protocol: 1,
  cli: {},
  install: [{ kind: "detect" }],
  docs: { install: "https://github.com/block/goose" },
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
      "goose：本机没有 CLI，起不来也握不了手，六位全未核；归档地址与 sha256 未知，只 detect",
  },
};
