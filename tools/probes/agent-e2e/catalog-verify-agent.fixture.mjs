// `catalog-verify` 的用例用的假代理：一家「什么都做对」的 ACP Agent。
// 与 `apps/desktop/src/core/acp/catalog-agent.fixture.mjs`（A2 的可配置假代理）互补：
// 那个不会真的拉起 `mcpServers` 里的 stdio 服务器、也不回放历史，这个会。
//
//   --modes=a,b,c    `session/new` 报的模式 id（缺省 default,plan,yolo）
//   --models=a,b     报的模型目录（缺省 m1,m2）
//   --drop-mcp       收下 `mcpServers` 但不去连（模拟丢弃）
//   --short-replay   `session/load` 只回放助手那一半
//   --accept-unknown `session/load` 对未知会话也答成功
//   --session-lock   会话锁：持有会话的进程活着时，别的进程 `session/load` 同一会话
//                    答 -32002「session in use」（模拟有会话锁的 CLI）；持有进程退出
//                    （含 stdin 关闭）后锁放开
//
// 只依赖 Node；不碰网络与用户目录。
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

const flags = new Map(
  process.argv.slice(2).map((arg) => {
    const [name, ...rest] = arg.replace(/^--/, "").split("=");
    return [name, rest.length === 0 ? true : rest.join("=")];
  }),
);
const list = (name, fallback) =>
  String(flags.get(name) ?? fallback)
    .split(",")
    .filter(Boolean);
const modes = list("modes", "default,plan,yolo");
const models = list("models", "m1,m2");

// 会话历史落在 HOME 下的一个文件里：`session/load` 在另一个进程里也读得到，
// 与真实的 Agent 把会话存盘是同一回事。
const store = join(homedir(), ".verify-fixture-sessions.json");
const readStore = () => {
  try {
    return JSON.parse(readFileSync(store, "utf8"));
  } catch {
    return {};
  }
};
const sessions = {
  get: (id) => readStore()[id],
  set: (id, value) =>
    writeFileSync(store, JSON.stringify({ ...readStore(), [id]: value })),
};
let counter = 0;

// 会话锁：一个会话一个锁文件，写持有进程的 pid；pid 已不在就是过期锁，可以接管。
const lockDir = join(homedir(), ".verify-fixture-locks");
const held = new Set();
const lockPath = (id) => join(lockDir, id);
function holder(id) {
  try {
    const pid = Number(readFileSync(lockPath(id), "utf8"));
    process.kill(pid, 0);
    return pid;
  } catch {
    return undefined;
  }
}
function take(id) {
  if (!flags.has("session-lock")) return;
  mkdirSync(lockDir, { recursive: true });
  writeFileSync(lockPath(id), String(process.pid));
  held.add(id);
}
process.on("exit", () => {
  for (const id of held) rmSync(lockPath(id), { force: true });
});

const send = (message) =>
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
const update = (sessionId, kind, text) =>
  send({
    method: "session/update",
    params: {
      sessionId,
      update: { sessionUpdate: kind, content: { type: "text", text } },
    },
  });

/** 连上一个 stdio MCP 服务器，走完 initialize 与 tools/list。 */
function connectMcp(server) {
  const child = spawn(server.command, server.args ?? [], {
    stdio: ["pipe", "pipe", "ignore"],
  });
  const write = (message) =>
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  createInterface({ input: child.stdout }).on("line", (line) => {
    try {
      if (JSON.parse(line).id === 1) {
        write({ method: "notifications/initialized" });
        write({ id: 2, method: "tools/list" });
      }
    } catch {
      // 忽略
    }
  });
  write({
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "verify-fixture", version: "0" },
    },
  });
  process.on("exit", () => child.kill());
}

const reply = (id, result) => send({ id, result });
const fail = (id, code, message) => send({ id, error: { code, message } });

const input = createInterface({ input: process.stdin });
// stdin 关了就是控制端放手：退出（连带放锁、结束桩 MCP 子进程）。
input.on("close", () => process.exit(0));
input.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.id === undefined) return;
  const { id, method, params } = message;
  switch (method) {
    case "initialize":
      return reply(id, {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          mcpCapabilities: { http: true },
        },
        agentInfo: { name: "verify-fixture", version: "9.9.9" },
      });
    case "session/new": {
      counter += 1;
      const sessionId = `s-${process.pid}-${counter}`;
      sessions.set(sessionId, { mode: modes[0], history: [] });
      take(sessionId);
      if (!flags.has("drop-mcp")) {
        for (const server of params.mcpServers ?? []) connectMcp(server);
      }
      return reply(id, {
        sessionId,
        modes: {
          availableModes: modes.map((modeId) => ({ id: modeId, name: modeId })),
          currentModeId: modes[0],
        },
        models: {
          availableModels: models.map((modelId) => ({
            modelId,
            name: modelId,
          })),
          currentModelId: models[0],
        },
      });
    }
    case "session/set_mode":
      if (!modes.includes(params.modeId))
        return fail(id, -32602, "unknown mode");
      return reply(id, {});
    case "session/set_model":
      if (!models.includes(params.modelId))
        return fail(id, -32602, "unknown model");
      return reply(id, {});
    case "session/prompt": {
      const session = sessions.get(params.sessionId);
      const text = (params.prompt ?? [])
        .map((block) => block.text ?? "")
        .join("");
      session.history.push(["user_message_chunk", text]);
      session.history.push(["agent_message_chunk", `echo: ${text}`]);
      sessions.set(params.sessionId, session);
      update(params.sessionId, "agent_message_chunk", `echo: ${text}`);
      return reply(id, { stopReason: "end_turn" });
    }
    case "session/load": {
      const session = sessions.get(params.sessionId);
      if (!session) {
        if (flags.has("accept-unknown")) return reply(id, {});
        return fail(id, -32002, "no such session");
      }
      if (flags.has("session-lock")) {
        const owner = holder(params.sessionId);
        if (owner !== undefined && owner !== process.pid)
          return fail(id, -32002, "session in use");
        take(params.sessionId);
      }
      for (const [kind, text] of session.history) {
        if (flags.has("short-replay") && kind === "user_message_chunk")
          continue;
        update(params.sessionId, kind, text);
      }
      return reply(id, {});
    }
    default:
      return fail(id, -32601, method);
  }
});
