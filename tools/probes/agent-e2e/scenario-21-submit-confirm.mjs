// 场景 21：投递后确认已提交，未确认时回执发送方（Issue #1093，契约 §131）。
//
// 不用真 CLI、不用真模型：自己起一套 core（临时数据目录、临时 HOME，提交确认期限缩到
// 3 秒），注册三个自定义 Agent（借 Claude 的 hook 适配）：
//   * `custom:subboss`：启动后用 `canvas open-agent --task` 派出两个下级；
//   * `custom:subswallow`：收到消息却吞掉——不报 UserPromptSubmit，也不进 working；
//   * `custom:subecho`：收到消息就报 UserPromptSubmit / Stop，正常回显。
// 页面不在，下级节点的终端由场景自己开（与场景 20 相同）。
//
// 断言：
//   * 两个下级都收到了任务（投递已写进终端）；
//   * 吞掉的那个：上级收件箱里有一条 SUBMIT_UNCONFIRMED 回执，投递记录里有 outcome
//     `unconfirmed` 的一行，队列项仍是 done（没有重发：下级只收到过一次任务）；
//   * 正常回显的那个：没有回执，没有 `unconfirmed` 行。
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

import grokAckCell from "./scenario-21-grok-ack.mjs";
import {
  cleanups,
  note,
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
  canvas(["open-agent", "--agent", "custom:subswallow", "--title", "swallow", "--task", "TASK-SWALLOW do the thing"]);
  canvas(["open-agent", "--agent", "custom:subecho", "--title", "echo", "--task", "TASK-ECHO do the thing"]);
}, 3000);
messages((line) => {
  report("UserPromptSubmit", { prompt: line });
  process.stdout.write("echo\n");
  setTimeout(() => {
    report("Stop");
    process.stdout.write("❯ \n");
  }, 500);
});
`;

const SWALLOW = String.raw`#!/usr/bin/env node
${COMMON}
messages((line) => {
  fs.appendFileSync(trace, "swallow got " + JSON.stringify(line.slice(0, 200)) + "\n");
});
`;

const ECHO = String.raw`#!/usr/bin/env node
${COMMON}
messages((line) => {
  fs.appendFileSync(trace, "echo got " + JSON.stringify(line.slice(0, 200)) + "\n");
  report("UserPromptSubmit", { prompt: line });
  process.stdout.write("echo\n");
  setTimeout(() => {
    report("Stop");
    process.stdout.write("❯ \n");
  }, 500);
});
`;

export default async function run() {
  const s = scenario("21-submit-confirm");
  try {
    const scratch = realpathSync(
      mkdtempSync(join(tmpdir(), "armadra-submit-")),
    );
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
    const boss = write("subboss", BOSS);
    const swallow = write("subswallow", SWALLOW);
    const echo = write("subecho", ECHO);
    const environment = {
      ...process.env,
      HOME: home,
      XDG_CONFIG_HOME: join(scratch, "xdg"),
      XDG_DATA_HOME: join(scratch, "xdg-data"),
      CLAUDE_CONFIG_DIR: join(scratch, "claude"),
      CODEX_HOME: join(scratch, "codex"),
      ARMADRA_DATA_DIR: data,
      ARMADRA_SUBMIT_CONFIRM_MS: "3000",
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
      logName: "core-submit.log",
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
              id: "custom:subboss",
              label: "subboss",
              launchCmd: boss,
              baseAgent: "claude",
            },
            {
              id: "custom:subswallow",
              label: "subswallow",
              launchCmd: swallow,
              baseAgent: "claude",
            },
            {
              id: "custom:subecho",
              label: "subecho",
              launchCmd: echo,
              baseAgent: "claude",
            },
          ],
        },
      },
    });
    const workspace = await api("/api/workspaces", {
      method: "POST",
      body: {
        name: "submit-e2e",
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
      data: { kind: "terminal", agent: { id: "custom:subboss" } },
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

    // 页面不在：下级节点由 `open-agent` 建好，终端由场景开。
    const nodeTitled = (title) =>
      waitFor(
        `${title} 节点出现在画布上`,
        async () =>
          (await document()).nodes.find((node) => node.title === title),
        { timeout: 60_000, interval: 500 },
      );
    const swallowNode = await nodeTitled("swallow");
    const echoNode = await nodeTitled("echo");
    await start(swallowNode, swallow);
    await start(echoNode, echo);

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
    const unconfirmed = () =>
      query(
        "SELECT target_node_id, outcome FROM agent_deliveries WHERE outcome = 'unconfirmed'",
      );
    await waitFor(
      "吞掉任务的下级出现 unconfirmed 投递记录",
      () => (unconfirmed().length > 0 ? true : undefined),
      { timeout: 120_000, interval: 1000 },
    ).catch((error) => {
      throw new Error(
        `${error.message}；trace=${traceText()}；queue=${JSON.stringify(
          query(
            "SELECT target_node_id, origin, state, last_reason FROM agent_send_queue",
          ),
        )}`,
      );
    });
    // 留出时间，让正常回显的那条若有误报也来得及出现。
    await new Promise((done) => setTimeout(done, 6_000));
    const text = traceText();
    s.check(
      "两个下级都收到了任务",
      text.includes("swallow got") && text.includes("echo got"),
      { trace: text.slice(0, 600) },
    );
    const rows = unconfirmed();
    s.check(
      "只有吞掉任务的那个出现 unconfirmed，正常回显的没有",
      rows.length === 1 && rows[0].target_node_id === swallowNode.id,
      rows,
    );
    const receipts = query(
      "SELECT target_node_id, source_node_id, body FROM agent_mailbox WHERE message_key LIKE 'receipt:%'",
    );
    s.check(
      "回执只写给上级，带 SUBMIT_UNCONFIRMED",
      receipts.length === 1 &&
        receipts[0].target_node_id === bossNode.id &&
        receipts[0].source_node_id === swallowNode.id &&
        receipts[0].body.includes("SUBMIT_UNCONFIRMED"),
      receipts,
    );
    const queue = query(
      "SELECT target_node_id, state FROM agent_send_queue WHERE origin = 'first-task'",
    );
    s.check(
      "队列项仍是 done，没有重发（吞掉的下级只见过一次任务）",
      queue.length >= 2 &&
        queue.every((row) => row.state === "done") &&
        text.split("swallow got").length === 2,
      { queue, swallowSeen: text.split("swallow got").length - 1 },
    );
    // grok 一格：按回合对账（#1057）。
    await grokAckCell(s);
  } catch (error) {
    s.fail(error);
  } finally {
    s.finish();
  }
}
