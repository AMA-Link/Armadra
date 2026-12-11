import type { CatalogAgent } from "./types.js";

/**
 * Factory Droid（`droid`）以 ACP 会话的形式提供（`droid exec --output-format acp-daemon`），
 * `FACTORY_DROID_AUTO_UPDATE_ENABLED=false` 关自动更新检查。包是一个 node 垫片，
 * 原生二进制在 optionalDependencies 的平台包里，`--ignore-scripts` 装完能起。
 *
 * 登录方法是设备配对（`device-pairing`）与 `FACTORY_API_KEY`，都要连 Factory 的
 * 服务，隔离 HOME + 回环假模型下走不到 `session/new`，所以六位全假。
 */
export const DROID_AGENT: CatalogAgent = {
  id: "acp:droid",
  label: "Droid",
  mark: "Dr",
  color: "#2dd4bf",
  stage: "preview",
  launch: {
    program: "droid",
    args: ["exec", "--output-format", "acp-daemon"],
    env: { FACTORY_DROID_AUTO_UPDATE_ENABLED: "false" },
  },
  protocol: 1,
  cli: {
    updateCommand: "npm install --global droid@latest",
  },
  node: ">=20.0.0",
  install: [{ kind: "detect" }, { kind: "npm", package: "droid@1.31.0" }],
  docs: { install: "https://docs.factory.ai/cli/getting-started/quickstart" },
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
      "droid 1.31.0：握手可得（v1、loadSession、list / resume / close / fork、mcp http / sse、登录方法 device-pairing 与 factory-api-key）；session/new 要先登录 Factory（设备配对或 FACTORY_API_KEY，都连 Factory 服务器），回环假模型走不到会话，不用真实账号，所以六位全未核",
  },
};
