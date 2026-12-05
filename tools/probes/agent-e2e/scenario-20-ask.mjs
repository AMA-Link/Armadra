// 场景 20：worker 前缀与 ask / reply 往返（Issue #1091，契约 §130）。
//
// 不用真 CLI、不用真模型：自己起一套 core（临时数据目录、临时 HOME），注册两个自定义
// Agent（借 Claude 的 hook 适配）：
//   * `custom:askboss`：启动后用 `canvas open-agent --task` 派出一个 worker；之后每收到一条
//     带「Question from … (ask <id>)」的消息，就 `canvas reply --ask <id> --body ANSWER-777`。
//   * `custom:askworker`：收到带 `NEEDS-ANSWER` 的任务就 `canvas ask`；收到回答（带
//     `ANSWER-777`）就 `canvas post` 一条结果给上级。
// 两个假 CLI 把收到的每一行（截断）写进同一个 trace 文件。页面不在，worker 节点的终端由场景
// 自己开（与场景 11 相同）。
//
// 断言：
//   * worker 收到的第一条任务带前缀：「You are a worker dispatched by」、`canvas ask`、
//     `STATUS:` 行与原始任务；
//   * 上级收到提问（「Question from」、ask id），回答用 `reply` 送回；
//   * worker 被回答唤醒（收到「Answer to your question」）；
//   * 队列里 `ask` 与 `ask-reply` 两条都 `done`，问题记录已标已答，回答不会被当成环
//     （没有 LOOP_DETECTED）；
//   * 同一个问题再答一次被拒绝（ASK_ANSWERED）；没有上级的节点 `ask` 被拒绝（NO_SUPERVISOR）。
import { execFile, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import {
  cleanups,
  note,
  root,
  scenario,
  startIsolatedCore,
  waitFor,
} from "./lib.mjs";

const COMMON = String.raw`
const { spawnSync } = require("node:child_process");
const readline = require("node:readline");
const fs = require("node:fs");
const hook = __HOOK__;
const trace = __TRACE__;
const session = __NAME__ + "-" + process.pid;
function report(event, extra) {
  spawnSync(hook, ["claude"], {
    input: JSON.stringify({ hook_event_name: event, session_id: session, cwd: process.cwd(), ...(extra || {}) }),
    stdio: ["pipe", "ignore", "ignore"],
    timeout: 10000,
  });
}
function canvas(args) {
  const out = spawnSync(hook, ["canvas", ...args], { encoding: "utf8", timeout: 20000 });
  fs.appendFileSync(trace, __NAME__ + " canvas " + args[0] + " -> " + JSON.stringify((out.stdout || out.stderr || "").slice(0, 300)) + "\n");
  return out;
}
report("SessionStart");
process.stdout.write(__NAME__ + " ready\n❯ \n");
// 一条投递是一次括号粘贴（多行）：粘贴开始到结束之间的行合成一条消息。
function messages(handle) {
  const lines = readline.createInterface({ input: process.stdin, terminal: false });
  let paste = null;
  lines.on("line", (raw) => {
    if (raw.includes("\x1b[200~")) paste = [];
    if (paste !== null) {
      paste.push(raw.replace(/\x1b\[20[01]~/g, ""));
      if (!raw.includes("\x1b[201~")) return;
      const message = paste.join(" ⏎ ").trim();
      paste = null;
      if (message !== "") handle(message);
      return;
    }
    const message = raw.trim();
    if (message !== "") handle(message);
  });
}
`;

const BOSS = String.raw`#!/usr/bin/env node
${COMMON}
setTimeout(() => {
  canvas(["open-agent", "--agent", "custom:askworker", "--title", "worker", "--task", "NEEDS-ANSWER pick a number and report it"]);
}, 3000);
messages((line) => {
  fs.appendFileSync(trace, "boss got " + JSON.stringify(line.slice(0, 300)) + "\n");
  report("UserPromptSubmit", { prompt: line });
  const asked = /Question from [^(]*\(ask (\w+)\)/.exec(line);
  if (asked) canvas(["reply", "--ask", asked[1], "--body", "ANSWER-777"]);
  process.stdout.write("echo\n");
  setTimeout(() => {
    report("Stop");
    process.stdout.write("❯ \n");
  }, 500);
});
`;

const WORKER = String.raw`#!/usr/bin/env node
${COMMON}
messages((line) => {
  fs.appendFileSync(trace, "worker got " + JSON.stringify(line.slice(0, 1500)) + "\n");
  report("UserPromptSubmit", { prompt: line });
  if (line.includes("NEEDS-ANSWER") && !line.includes("Answer to your question")) {
    canvas(["ask", "--question", "which number should I use?"]);
  } else if (line.includes("ANSWER-777")) {
    fs.appendFileSync(trace, "worker answered\n");
  }
  process.stdout.write("echo\n");
  setTimeout(() => {
    report("Stop");
    process.stdout.write("❯ \n");
  }, 500);
});
`;

export default async function run() {
  const s = scenario("20-ask");
  try {
    const scratch = realpathSync(mkdtempSync(join(tmpdir(), "armadra-ask-")));
    cleanups.push(() =>
      rmSync(scratch, { recursive: true, force: true, maxRetries: 20 }),
    );
    // 目录名短一点：tmux 的套接字路径有长度上限。
    const data = join(scratch, "rt");
    const home = join(scratch, "home");
    const project = join(scratch, "project");
    const bin = join(scratch, "bin");
    for (const dir of [data, home, project, bin]) mkdirSync(dir);
    const trace = join(scratch, "trace.log");
    const hookBin = join(data, "bin", "armadra-hook");
    const write = (name, text) => {
      const path = join(bin, name);
      writeFileSync(
        path,
        text
          .replaceAll("__HOOK__", JSON.stringify(hookBin))
          .replaceAll("__TRACE__", JSON.stringify(trace))
          .replaceAll("__NAME__", JSON.stringify(name)),
      );
      chmodSync(path, 0o755);
      return path;
    };
    const boss = write("askboss", BOSS);
    const worker = write("askworker", WORKER);
    const environment = {
      ...process.env,
      HOME: home,
      XDG_CONFIG_HOME: join(scratch, "xdg"),
      XDG_DATA_HOME: join(scratch, "xdg-data"),
      CLAUDE_CONFIG_DIR: join(scratch, "claude"),
      CODEX_HOME: join(scratch, "codex"),
      ARMADRA_DATA_DIR: data,
      ARMADRA_SECRET_BACKEND: "file",
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      SHELL: "/bin/sh",
    };
    delete environment.TMUX;
    delete environment.TMUX_PANE;
    delete environment.CLAUDECODE;

    const { api } = await startIsolatedCore({
      data,
      environment,
      logName: "core-ask.log",
    });
    await waitFor("armadra-hook", () => existsSync(hookBin), {
      timeout: 30_000,
      interval: 200,
    });
    await api("/api/agents/claude/integration/install", { method: "POST" });
    await api("/api/settings", {
      method: "PATCH",
      body: {
        terminal: { ecoMode: false },
        agents: {
          custom: [
            {
              id: "custom:askboss",
              label: "askboss",
              launchCmd: boss,
              baseAgent: "claude",
            },
            {
              id: "custom:askworker",
              label: "askworker",
              launchCmd: worker,
              baseAgent: "claude",
            },
          ],
        },
      },
    });
    const workspace = await api("/api/workspaces", {
      method: "POST",
      body: {
        name: "ask-e2e",
        rootPath: project,
        permissions: { read: true, write: true, execute: true },
      },
    });
    const boards = await api(`/api/workspaces/${workspace.id}/boards`);
    const board =
      boards[0] ??
      (await api(`/api/workspaces/${workspace.id}/boards`, {
        method: "POST",
        body: { name: "e2e" },
      }));
    const documentPath = `/api/workspaces/${workspace.id}/boards/${board.id}/document`;
    const document = () => api(documentPath);

    // 上级节点：一个 Agent 终端节点，终端里直接跑假 CLI。
    const initial = await document();
    const stamp = new Date().toISOString();
    const bossNode = {
      id: randomUUID(),
      boardId: board.id,
      type: "terminal",
      title: "boss",
      color: "#0a84ff",
      position: { x: 0, y: 0 },
      size: { width: 520, height: 330 },
      labels: [],
      note: "",
      data: { kind: "terminal", agent: { id: "custom:askboss" } },
      createdAt: stamp,
      updatedAt: stamp,
    };
    await api(documentPath, {
      method: "PUT",
      body: {
        expectedUpdatedAt: initial.board.updatedAt,
        nodes: [bossNode],
        edges: [],
        viewport: { x: 0, y: 0, zoom: 0.5 },
        whiteboard: "",
      },
    });
    const start = async (node, command) => {
      const created = await api("/api/terminals", {
        method: "POST",
        body: {
          workspaceId: workspace.id,
          cwd: project,
          nodeId: node.id,
          agent: { id: node.data.agent.id },
          shell: "/bin/sh",
          // 不 exec：shell 留作父进程。自定义 Agent 的前台门按它的基础 Agent（claude）问，
          // 所以假 CLI 的命令行里带一个 `claude` 记号（与场景 16 的假 TUI 同一个办法）。
          command: "/bin/sh",
          args: ["-c", `${JSON.stringify(command)} claude; exit 0`],
        },
      });
      await api(`/api/terminals/${created.id}/node-token/refresh`, {
        method: "POST",
      });
      return created;
    };
    await start(bossNode, boss);
    note("上级起来了，等它派出 worker", project);

    // 页面不在：worker 节点由 `open-agent` 建好，终端由场景开。
    const workerNode = await waitFor(
      "worker 节点出现在画布上",
      async () =>
        (await document()).nodes.find((node) => node.title === "worker"),
      { timeout: 60_000, interval: 500 },
    );
    await start(workerNode, worker);

    const traceText = () =>
      existsSync(trace) ? readFileSync(trace, "utf8") : "";
    const query = (sql, ...params) => {
      const database = new DatabaseSync(join(data, "canvas.db"), {
        readOnly: true,
      });
      try {
        return database.prepare(sql).all(...params);
      } finally {
        database.close();
      }
    };
    const finished = await waitFor(
      "worker 收到回答",
      () => (traceText().includes("worker answered") ? true : undefined),
      { timeout: 180_000, interval: 1000 },
    ).catch((error) => {
      throw new Error(
        `${error.message}；trace=${traceText()}；queue=${JSON.stringify(
          query(
            "SELECT target_node_id, origin, state, last_reason, substr(body,1,80) AS body FROM agent_send_queue",
          ),
        )}；sessions=${JSON.stringify(
          query("SELECT * FROM terminal_sessions"),
        )}；status=${JSON.stringify(
          query(
            "SELECT node_id, state, state_source, session_phase FROM agent_status",
          ),
        )}；ps=${execFileSync("ps", ["-A", "-o", "pid=,ppid=,command="], {
          encoding: "utf8",
        })
          .split("\n")
          .filter((line) => /askboss|askworker/.test(line))
          .map((line) => line.trim().slice(0, 200))
          .join(" | ")}`,
      );
    });
    const text = traceText();
    const firstTask = text
      .split("\n")
      .find((line) => line.startsWith("worker got"));
    s.check("worker 收到过消息", finished === true && firstTask !== undefined, {
      firstTask,
    });
    s.check(
      "第一条任务带 worker 前缀、ask 的用法、STATUS 行与原始任务",
      firstTask.includes("You are a worker dispatched by") &&
        firstTask.includes("canvas ask --question") &&
        firstTask.includes("STATUS: succeeded") &&
        firstTask.includes("NEEDS-ANSWER pick a number"),
      { firstTask },
    );
    const asked = /Question from [^(]*\(ask (\w+)\)/.exec(text);
    s.check("上级收到提问，带 ask id", asked !== null, {
      asked: asked?.[0],
    });
    s.check(
      "worker 被回答唤醒（Answer to your question）",
      text.includes("Answer to your question") && text.includes("ANSWER-777"),
      { trace: text.slice(-600) },
    );
    const queue = query(
      "SELECT origin, state, last_reason FROM agent_send_queue WHERE origin IN ('ask', 'ask-reply') ORDER BY created_at",
    );
    s.check(
      "队列里 ask 与 ask-reply 各一条，都已投出，没有被当成环",
      queue.length === 2 &&
        queue[0].origin === "ask" &&
        queue[1].origin === "ask-reply" &&
        queue.every(
          (row) => row.state === "done" && row.last_reason !== "LOOP_DETECTED",
        ),
      queue,
    );
    const rows = query(
      "SELECT message_key, acknowledged_at FROM agent_mailbox WHERE message_key LIKE 'ask:%'",
    );
    s.check(
      "问题记录存在且已标已答",
      rows.length === 1 && rows[0].acknowledged_at !== null,
      rows,
    );

    // 再答一次被拒绝；没有上级的节点提问被拒绝（以 boss 与 worker 的身份各试一次）。
    const hookNode = (nodeId, ...argv) =>
      new Promise((done) => {
        execFile(
          process.execPath,
          [join(root, "apps/desktop/out/cli/armadra-hook.js"), ...argv],
          {
            env: {
              PATH: process.env.PATH,
              HOME: home,
              ARMADRA_NODE_ID: nodeId,
              ARMADRA_ENDPOINT_FILE: join(data, "hook-endpoint.env"),
              ARMADRA_DATA_DIR: data,
            },
            timeout: 60_000,
          },
          (error, stdout, stderr) =>
            done({ code: error ? (error.code ?? 1) : 0, stdout, stderr }),
        );
      });
    const again = await hookNode(
      bossNode.id,
      "canvas",
      "reply",
      "--ask",
      asked[1],
      "--body",
      "second answer",
    );
    s.check(
      "同一个问题第二次回答被拒绝（ASK_ANSWERED）",
      again.code !== 0 && /ASK_ANSWERED/.test(again.stdout + again.stderr),
      (again.stdout || again.stderr).slice(0, 200),
    );
    const noBoss = await hookNode(
      bossNode.id,
      "canvas",
      "ask",
      "--question",
      "anyone?",
    );
    s.check(
      "没有上级的节点 ask 被拒绝（NO_SUPERVISOR）",
      noBoss.code !== 0 && /NO_SUPERVISOR/.test(noBoss.stdout + noBoss.stderr),
      (noBoss.stdout || noBoss.stderr).slice(0, 200),
    );
  } catch (error) {
    s.fail(error);
  } finally {
    s.finish();
  }
}
