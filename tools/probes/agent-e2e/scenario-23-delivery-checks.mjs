// 场景 23：交付校验与「未报告」（Issue #1120，契约 §135）。
//
// 不用真 CLI、不用真模型：自己起一套 core（临时数据目录与 HOME），工作区是一个真 git 仓库。
// 自定义 Agent（借 Claude 的 hook 适配）：
//   * `custom:dlvboss`：用 `canvas open-agent --expect …` 派出三个成员，之后只回显；
//   * `custom:dlvdirty`（`--expect commit`）：收到任务后写一个文件不提交就 `report --state ready`
//     （应被拒），提交之后再报一次（应通过）；
//   * `custom:dlvquiet`（`--expect note`）：每一轮都只结束、不报告；
//   * `custom:dlvplain`（没声明要求）：只结束、不报告，走老路径。
//
// 断言：
//   * 第一次 ready 被拒（trace 里有 delivery_rejected 与未提交的文件名），之后报告 ready、
//     `delivery_json.accepted = true`、被拒 1 次；
//   * 不报告的成员：core 恰好投一条 `delivery-nudge`，再结束一次后任务行 failed、报告 blocked、
//     `delivery.unreported.escalatedAt` 有值、阶段 person/blocked；
//   * 没声明要求的成员：任务行 done，没有提醒、没有 `delivery_json`。
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  appendFileSync,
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
  canvas(["open-agent", "--agent", "custom:dlvdirty", "--title", "dirty", "--task-id", "T-DIRTY", "--expect", "commit", "--task", "TASK-DIRTY do the thing"]);
  canvas(["open-agent", "--agent", "custom:dlvquiet", "--title", "quiet", "--task-id", "T-QUIET", "--expect", "note", "--task", "TASK-QUIET do the thing"]);
  canvas(["open-agent", "--agent", "custom:dlvplain", "--title", "plain", "--task-id", "T-PLAIN", "--task", "TASK-PLAIN do the thing"]);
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

const DIRTY = String.raw`#!/usr/bin/env node
${COMMON}
messages((line) => {
  fs.appendFileSync(trace, "dirty got " + JSON.stringify(line.slice(0, 120)) + "\n");
  report("UserPromptSubmit", { prompt: line });
  fs.writeFileSync("work.txt", "work\n");
  setTimeout(() => {
    const first = canvas(["report", "--state", "ready", "--summary", "implemented the thing"]);
    fs.appendFileSync(trace, "dirty first report: " + JSON.stringify((first.stdout || "") + (first.stderr || "")) + "\n");
    const env = { ...process.env, GIT_AUTHOR_NAME: "e2e", GIT_AUTHOR_EMAIL: "e2e@e2e", GIT_COMMITTER_NAME: "e2e", GIT_COMMITTER_EMAIL: "e2e@e2e" };
    spawnSync("git", ["add", "-A"], { env });
    spawnSync("git", ["commit", "-q", "-m", "work"], { env });
    canvas(["report", "--state", "ready", "--summary", "implemented the thing and committed"]);
    report("Stop");
    process.stdout.write("❯ \n");
  }, 500);
});
`;

const QUIET = String.raw`#!/usr/bin/env node
${COMMON}
messages((line) => {
  fs.appendFileSync(trace, "quiet got " + JSON.stringify(line.slice(0, 120)) + "\n");
  report("UserPromptSubmit", { prompt: line });
  setTimeout(() => {
    report("Stop");
    process.stdout.write("❯ \n");
  }, 800);
});
`;

export default async function run() {
  const s = scenario("23-delivery-checks");
  try {
    const scratch = realpathSync(
      mkdtempSync(join(tmpdir(), "armadra-delivery-")),
    );
    cleanups.push(() =>
      rmSync(scratch, { recursive: true, force: true, maxRetries: 20 }),
    );
    const data = join(scratch, "rt");
    const home = join(scratch, "home");
    const project = join(scratch, "project");
    const bin = join(scratch, "bin");
    for (const dir of [data, home, project, bin]) mkdirSync(dir);
    const gitEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: "e2e",
      GIT_AUTHOR_EMAIL: "e2e@e2e",
      GIT_COMMITTER_NAME: "e2e",
      GIT_COMMITTER_EMAIL: "e2e@e2e",
    };
    for (const args of [
      ["init", "-q", "-b", "main"],
      ["commit", "-q", "--allow-empty", "-m", "base"],
    ]) {
      execFileSync("git", args, { cwd: project, env: gitEnv });
    }
    // core 会在工作区里写 `.armadra/`：本地排除，免得它算成未提交的改动。
    appendFileSync(join(project, ".git", "info", "exclude"), ".armadra/\n");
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
    const boss = write("dlvboss", BOSS);
    const dirty = write("dlvdirty", DIRTY);
    const quiet = write("dlvquiet", QUIET);
    const plain = write("dlvplain", QUIET);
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
      logName: "core-delivery.log",
    });
    await waitFor("armadra-hook", () => existsSync(hookBin), {
      timeout: 30_000,
      interval: 200,
    });
    await api("/api/agents/claude/integration/install", { method: "POST" });
    const custom = (id, command) => ({
      id,
      label: id.slice("custom:".length),
      launchCmd: command,
      baseAgent: "claude",
    });
    await api("/api/settings", {
      method: "PATCH",
      body: {
        terminal: { ecoMode: false },
        agents: {
          custom: [
            custom("custom:dlvboss", boss),
            custom("custom:dlvdirty", dirty),
            custom("custom:dlvquiet", quiet),
            custom("custom:dlvplain", plain),
          ],
        },
      },
    });
    const workspace = await api("/api/workspaces", {
      method: "POST",
      body: {
        name: "delivery-e2e",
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
      data: { kind: "terminal", agent: { id: "custom:dlvboss" } },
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
    note("协调者起来了，等它派出三个成员", project);
    const nodeTitled = (title) =>
      waitFor(
        `${title} 节点出现在画布上`,
        async () =>
          (await document()).nodes.find((node) => node.title === title),
        { timeout: 60_000, interval: 500 },
      );
    const dirtyNode = await nodeTitled("dirty");
    const quietNode = await nodeTitled("quiet");
    const plainNode = await nodeTitled("plain");
    await start(dirtyNode, dirty);
    await start(quietNode, quiet);
    await start(plainNode, plain);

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
    const runOf = (taskId) =>
      query(
        "SELECT status, report_json, delivery_json FROM workflow_task_runs WHERE task_id = ?",
        taskId,
      )[0];
    const parsed = (text) =>
      text === null || text === undefined ? null : JSON.parse(text);

    // 1. 未提交就报 ready：被拒；提交之后再报：通过。
    await waitFor(
      "dirty 成员的 ready 报告最终通过",
      () => {
        const row = runOf("T-DIRTY");
        return parsed(row?.report_json)?.state === "ready" ? row : undefined;
      },
      { timeout: 240_000, interval: 1000 },
    ).catch((error) => {
      throw new Error(`${error.message}；trace=${traceText()}`);
    });
    const dirtyRow = runOf("T-DIRTY");
    const dirtyDelivery = parsed(dirtyRow.delivery_json);
    s.check(
      "第一次 ready 被拒，带 delivery_rejected 与未提交的文件名",
      /delivery_rejected|交付没有通过/.test(traceText()) &&
        /work\.txt/.test(traceText()),
      traceText().slice(-600),
    );
    s.check(
      "提交后 ready 通过：accepted、被拒 1 次、记了 headOid",
      dirtyDelivery?.accepted === true &&
        dirtyDelivery?.attempts === 1 &&
        typeof dirtyDelivery?.headOid === "string",
      dirtyDelivery,
    );

    // 2. 不报告的成员：提醒一次，再结束转人。
    await waitFor(
      "quiet 成员被升级转人",
      () => {
        const row = runOf("T-QUIET");
        return parsed(row?.delivery_json)?.unreported?.escalatedAt
          ? row
          : undefined;
      },
      { timeout: 300_000, interval: 2000 },
    ).catch((error) => {
      throw new Error(
        `${error.message}；trace=${traceText()}；row=${JSON.stringify(runOf("T-QUIET"))}`,
      );
    });
    const quietRow = runOf("T-QUIET");
    s.check(
      "任务行 failed，报告 blocked，delivery.unreported 有 remindedAt 与 escalatedAt",
      quietRow.status === "failed" &&
        parsed(quietRow.report_json)?.state === "blocked" &&
        Boolean(parsed(quietRow.delivery_json)?.unreported?.remindedAt),
      quietRow,
    );
    const nudges = query(
      "SELECT body FROM agent_send_queue WHERE target_node_id = ? AND origin = 'delivery-nudge'",
      quietNode.id,
    );
    s.check("恰好投了一条 delivery-nudge", nudges.length === 1, nudges);
    const tasks = await api(`/api/workflows/tasks?boardId=${board.id}`);
    const quietTask = (tasks.tasks ?? tasks).find(
      (task) => task.nodeId === quietNode.id,
    );
    s.check(
      "阶段 person/blocked",
      quietTask?.stage === "person/blocked",
      quietTask,
    );

    // 3. 没声明要求：老路径，done，没有提醒。
    await waitFor(
      "plain 成员的任务行落 done",
      () => (runOf("T-PLAIN")?.status === "done" ? true : undefined),
      { timeout: 240_000, interval: 2000 },
    ).catch((error) => {
      throw new Error(
        `${error.message}；trace=${traceText()}；row=${JSON.stringify(runOf("T-PLAIN"))}；status=${JSON.stringify(
          query("SELECT node_id, state FROM agent_status"),
        )}`,
      );
    });
    const plainNudges = query(
      "SELECT 1 FROM agent_send_queue WHERE target_node_id = ? AND origin = 'delivery-nudge'",
      plainNode.id,
    );
    s.check(
      "没有提醒、没有 delivery_json",
      plainNudges.length === 0 && runOf("T-PLAIN").delivery_json === null,
      runOf("T-PLAIN"),
    );
  } catch (error) {
    s.fail(error);
  } finally {
    s.finish();
  }
}
