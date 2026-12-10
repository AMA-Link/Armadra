/**
 * 目录家的假 ACP 代理（只给 A2 的用例与后续的自定义 ACP Agent 探针用）：一个可
 * 配置的最小 Agent，行为由启动参数决定，不碰网络、不读用户目录。
 *
 *   --protocol=<n>      `initialize` 答的协议版本（缺省 1）
 *   --load              声明 `loadSession`
 *   --load-fail         `session/load` 答错误（模拟回放被拒）
 *   --load-hang         `session/load` 永不答（模拟回放超时）
 *   --auth-required     `session/new` 答 -32000，并声明一种登录方式
 *   --reject-mcp        带了非空 `mcpServers` 的 `session/new` 答 -32602
 *   --log=<path>        每个请求追加一行 JSON（方法名、`mcpServers` 条数）
 *   --env=<NAME>        `initialize` 的日志行里带上这个环境变量的值
 */

import { appendFileSync } from "node:fs";

import { JsonRpcPeer, RpcError } from "@armadra/agent/acp";

const flags = new Map(
  process.argv.slice(2).map((arg) => {
    const [name, ...rest] = arg.replace(/^--/, "").split("=");
    return [name, rest.length === 0 ? true : rest.join("=")];
  }),
);
const logPath = flags.get("log");
const record = (line) => {
  if (typeof logPath === "string") {
    appendFileSync(logPath, `${JSON.stringify(line)}\n`);
  }
};

let counter = 0;

const peer = new JsonRpcPeer({
  input: process.stdin,
  output: process.stdout,
  onRequest: async (method, params) => {
    const servers = Array.isArray(params?.mcpServers)
      ? params.mcpServers.length
      : 0;
    const envName = flags.get("env");
    record({
      method,
      mcpServers: servers,
      ...(method === "initialize" && typeof envName === "string"
        ? { env: process.env[envName] ?? null }
        : {}),
    });
    switch (method) {
      case "initialize":
        return {
          protocolVersion: Number(flags.get("protocol") ?? 1),
          agentCapabilities: { loadSession: flags.has("load") },
          ...(flags.has("auth-required")
            ? { authMethods: [{ id: "login", name: "Login" }] }
            : {}),
          agentInfo: { name: "catalog-agent", version: "1.2.3" },
        };
      case "session/new":
        if (flags.has("auth-required")) {
          throw new RpcError(-32000, "authentication required");
        }
        if (flags.has("reject-mcp") && servers > 0) {
          throw new RpcError(-32602, "Invalid params");
        }
        counter += 1;
        return { sessionId: `catalog-${counter}` };
      case "session/load":
        if (flags.has("load-hang")) return new Promise(() => {});
        if (flags.has("load-fail"))
          throw new RpcError(-32002, "no such session");
        return {};
      default:
        throw new RpcError(-32601, method);
    }
  },
  onNotification: () => {},
  onClose: () => process.exit(0),
});
void peer;
