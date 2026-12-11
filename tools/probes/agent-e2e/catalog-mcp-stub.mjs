// 目录核实用的 stdio MCP 桩：只记录 `initialize` / `tools/list` 是否到达，
// 对工具调用一概不执行。`--log=<路径>` 每个请求追加一行 JSON。
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const logArg = process.argv.find((arg) => arg.startsWith("--log="));
const logPath = logArg ? logArg.slice("--log=".length) : undefined;
const record = (line) => {
  if (logPath) appendFileSync(logPath, `${JSON.stringify(line)}\n`);
};
const send = (message) =>
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);

createInterface({ input: process.stdin }).on("line", (line) => {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  if (message.method === undefined) return;
  record({ method: message.method });
  if (message.id === undefined) return;
  switch (message.method) {
    case "initialize":
      return send({
        id: message.id,
        result: {
          protocolVersion: message.params?.protocolVersion ?? "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: "armadra-probe-stub", version: "0.0.0" },
        },
      });
    case "tools/list":
      return send({
        id: message.id,
        result: {
          tools: [
            {
              name: "armadra_probe_echo",
              description: "Probe stub, never executed.",
              inputSchema: { type: "object", properties: {} },
            },
          ],
        },
      });
    case "ping":
      return send({ id: message.id, result: {} });
    default:
      return send({
        id: message.id,
        error: { code: -32601, message: message.method },
      });
  }
});
process.stdin.on("end", () => process.exit(0));
