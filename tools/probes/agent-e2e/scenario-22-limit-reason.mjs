// 场景 22：额度 / 限流的原因识别与全员空等（Issue #1123，契约 §134）。
//
// 不用真 CLI、不用真模型：自己起一套 core（临时数据目录与 HOME，进展看门狗的 stalledMinutes
// 缩到 1 分钟），注册四个自定义 Agent（借 Claude 的 hook 适配）：
//   * `custom:limboss`：启动后用 `canvas open-agent --task` 派出三个成员，之后只回显；
//   * `custom:limlimit`：收到任务后报 UserPromptSubmit，再报带 `error: rate_limit` 的 StopFailure；
//   * `custom:limready`（两个）：收到任务后报 UserPromptSubmit / Stop，再 `canvas report --state ready`。
// 续（#1123 B2，契约 §135）：协调者对被限流的成员跑 `canvas model --list` 与 `--dry-run`，
// 演练过了权限链与状态门（blocked 允许、有会话）但不真换。
// 真的退出重启要真 CLI 的会话恢复，这里不覆盖，由休眠执行者与 control 单测承担。
// 页面不在，成员节点的终端由场景自己开（与场景 20 / 21 相同）。
//
// 断言：
//   * 被限流的成员：`agent_status` 是 blocked、block_reason = rate_limited、block_source = hook，
//     没有 pending_id；它的工作项阶段是 person/blocked（经 `GET /api/coordinator/tasks`
//     任务行的 blockReason）；协调者的事件表里有恰好一条 `limited` 事件；
//   * 两个 ready 的成员加上被限流的那个，全员停在等人的阶段，看门狗写出恰好一条
//     `all-waiting:` 的 stalled 事件（再等一轮扫描也不多出第二条）。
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
function canvas(args, cap) {
  const out = spawnSync(hook, ["canvas", ...args], { encoding: "utf8", timeout: 20000 });
  fs.appendFileSync(trace, __NAME__ + " canvas " + args[0] + " -> " + JSON.stringify((out.stdout || out.stderr || "").slice(0, cap || 300)) + "\n");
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
  canvas(["open-agent", "--agent", "custom:limlimit", "--title", "limit", "--task-id", "T-LIMIT", "--task", "TASK-LIMIT do the thing"]);
  canvas(["open-agent", "--agent", "custom:limready", "--title", "ready1", "--task-id", "T-READY1", "--task", "TASK-READY do the thing"]);
  canvas(["open-agent", "--agent", "custom:limready", "--title", "ready2", "--task-id", "T-READY2", "--task", "TASK-READY do the thing"]);
}, 3000);
// 场景 22 续（契约 §135）：被限流之后协调者看能换什么、演练一次就地换模型。
let modelTries = 0;
const modelTimer = setInterval(() => {
  // 被限流之前不碰：先放行信号文件出现（场景在看到 limited 事件后写）。
  if (!fs.existsSync(trace + ".go")) return;
  modelTries += 1;
  const dry = canvas(["model", "--to", "limit", "--model", "probe-model", "--dry-run"]);
  if ((dry.stdout || "").includes("演练") || modelTries >= 40) {
    clearInterval(modelTimer);
    canvas(["model", "--to", "limit", "--list"]);
  }
}, 5000);
// 续（契约「canvas agents 与选前预检」）：前面的断言都做完之后，场景写 stage2 文件，协调者再派一个
// 停在 quota（state 档）上的成员；它报出额度后协调者看到这家带 limit，再向同一家 open-agent 被拒并
// 拿到替代，--ignore-limit 只跳过这一条。放在最后，免得多出来的成员改变前面断言的时机。
let stage2 = 0;
const stage2Timer = setInterval(() => {
  if (stage2 === 0 && fs.existsSync(trace + ".stage2")) {
    stage2 = 1;
    canvas(["open-agent", "--agent", "custom:limquota", "--title", "quota", "--task-id", "T-QUOTA", "--task", "TASK-QUOTA do the thing"]);
  }
  if (stage2 === 1 && fs.existsSync(trace + ".quota")) {
    stage2 = 2;
    clearInterval(stage2Timer);
    canvas(["agents", "--agent", "custom:limquota"], 2000);
    canvas(["open-agent", "--agent", "custom:limquota", "--title", "quota2", "--task", "TASK-QUOTA-2"], 2000);
    canvas(["open-agent", "--agent", "custom:limquota", "--title", "quota3", "--task", "TASK-QUOTA-3", "--ignore-limit", "--dry-run"], 2000);
  }
}, 2000);
messages((line) => {
  report("UserPromptSubmit", { prompt: line });
  process.stdout.write("echo\n");
  setTimeout(() => {
    report("Stop");
    process.stdout.write("❯ \n");
  }, 500);
});
`;

const LIMIT = String.raw`#!/usr/bin/env node
${COMMON}
messages((line) => {
  fs.appendFileSync(trace, "limit got " + JSON.stringify(line.slice(0, 120)) + "\n");
  report("UserPromptSubmit", { prompt: line });
  setTimeout(() => {
    report("StopFailure", { error: "rate_limit" });
    process.stdout.write("❯ \n");
  }, 500);
});
`;

const QUOTA = String.raw`#!/usr/bin/env node
${COMMON}
messages((line) => {
  fs.appendFileSync(trace, "quota got " + JSON.stringify(line.slice(0, 120)) + "\n");
  report("UserPromptSubmit", { prompt: line });
  setTimeout(() => {
    report("StopFailure", { error: "billing_error" });
    process.stdout.write("❯ \n");
  }, 500);
});
`;

const READY = String.raw`#!/usr/bin/env node
${COMMON}
messages((line) => {
  fs.appendFileSync(trace, "ready got " + JSON.stringify(line.slice(0, 120)) + "\n");
  report("UserPromptSubmit", { prompt: line });
  setTimeout(() => {
    report("Stop");
    canvas(["report", "--state", "ready", "--summary", "checked, waiting for review"]);
    process.stdout.write("❯ \n");
  }, 500);
});
`;

export default async function run() {
  const s = scenario("22-limit-reason");
  try {
    const scratch = realpathSync(mkdtempSync(join(tmpdir(), "armadra-limit-")));
    cleanups.push(() =>
      rmSync(scratch, { recursive: true, force: true, maxRetries: 20 }),
    );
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
    const boss = write("limboss", BOSS);
    const limit = write("limlimit", LIMIT);
    const ready = write("limready", READY);
    const quota = write("limquota", QUOTA);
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
      logName: "core-limit.log",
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
        watchdog: { stalledMinutes: 1 },
        agents: {
          custom: [
            custom("custom:limboss", boss),
            custom("custom:limlimit", limit),
            custom("custom:limready", ready),
            custom("custom:limquota", quota),
          ],
        },
      },
    });
    const workspace = await api("/api/workspaces", {
      method: "POST",
      body: {
        name: "limit-e2e",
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
      data: { kind: "terminal", agent: { id: "custom:limboss" } },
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
    const limitNode = await nodeTitled("limit");
    const ready1 = await nodeTitled("ready1");
    const ready2 = await nodeTitled("ready2");
    await start(limitNode, limit);
    await start(ready1, ready);
    await start(ready2, ready);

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
    const statusOf = (nodeId) =>
      query(
        "SELECT state, errored, pending_id, block_reason, block_source FROM agent_status WHERE node_id = ?",
        nodeId,
      )[0];
    await waitFor(
      "被限流的成员记成 blocked / rate_limited",
      () => (statusOf(limitNode.id)?.block_reason ? true : undefined),
      { timeout: 90_000, interval: 1000 },
    ).catch((error) => {
      throw new Error(
        `${error.message}；trace=${traceText()}；status=${JSON.stringify(
          query("SELECT node_id, state, block_reason FROM agent_status"),
        )}`,
      );
    });
    const status = statusOf(limitNode.id);
    s.check(
      "状态 blocked，原因 rate_limited，来源 hook，没有审批",
      status.state === "blocked" &&
        status.block_reason === "rate_limited" &&
        status.block_source === "hook" &&
        status.pending_id === null,
      status,
    );
    const tasks = await api(`/api/workflows/tasks?boardId=${board.id}`);
    const row = (tasks.tasks ?? tasks).find(
      (task) => task.nodeId === limitNode.id,
    );
    s.check(
      "任务行仍在跑，带 blockReason",
      row?.blockReason === "rate_limited" && row?.status === "running",
      {
        row,
        runs: query(
          "SELECT task_id, node_id, status, coordinator_node_id FROM workflow_task_runs",
        ),
        limitNode: limitNode.id,
      },
    );
    const limitedEvents = () =>
      query("SELECT id, summary FROM router_events WHERE kind = 'limited'");
    await waitFor(
      "协调者收到 limited 事件",
      () => (limitedEvents().length > 0 ? true : undefined),
      { timeout: 60_000, interval: 1000 },
    ).catch((error) => {
      note("事件表", query("SELECT id, kind, item_id FROM router_events"));
      throw error;
    });
    writeFileSync(trace + ".go", "go");
    s.check(
      "恰好一条 limited 事件，id 带原因",
      limitedEvents().length === 1 &&
        limitedEvents()[0].id.includes(":rate_limited:"),
      limitedEvents(),
    );

    // 全员空等：三个成员都停在等人的阶段，看门狗一分钟后写一条。
    const allWaiting = () =>
      query("SELECT id, kind FROM router_events WHERE id LIKE 'all-waiting:%'");
    await waitFor(
      "看门狗写出全员空等事件",
      () => (allWaiting().length > 0 ? true : undefined),
      { timeout: 240_000, interval: 2000 },
    ).catch((error) => {
      throw new Error(
        `${error.message}；events=${JSON.stringify(
          query("SELECT id, kind, carded_at, acked_at FROM router_events"),
        )}`,
      );
    });
    await waitFor(
      "协调者的 canvas model 演练有结果",
      () => (traceText().includes("演练") ? true : undefined),
      { timeout: 120_000, interval: 1000 },
    ).catch(() => undefined);
    const modelLines = traceText()
      .split("\n")
      .filter((line) => line.startsWith("limboss canvas model"));
    s.check(
      "对被限流的成员演练通过（演练，不真换）",
      modelLines.some(
        (line) => line.includes("演练") && line.includes("probe-model"),
      ),
      modelLines,
    );
    s.check(
      "演练没有改节点的模型",
      ((await document()).nodes.find((node) => node.id === limitNode.id)?.data
        ?.agent?.model ?? null) === null,
    );
    await new Promise((done) => setTimeout(done, 75_000));
    s.check(
      "全员空等事件恰好一条（再过一轮扫描也不重复）",
      allWaiting().length === 1 && allWaiting()[0].kind === "stalled",
      allWaiting(),
    );

    // 额度预检（契约「canvas agents 与选前预检」）：一个成员停在 quota 上。
    writeFileSync(trace + ".stage2", "go");
    const quotaNode = await nodeTitled("quota");
    await start(quotaNode, quota);
    await waitFor(
      "停在 quota 上的成员记成 blocked / quota",
      () =>
        statusOf(quotaNode.id)?.block_reason === "quota" ? true : undefined,
      { timeout: 90_000, interval: 1000 },
    );
    writeFileSync(trace + ".quota", "quota");
    await waitFor(
      "协调者的 canvas agents 与选前预检有结果",
      () =>
        traceText().includes("limboss canvas agents") &&
        traceText()
          .split("\n")
          .filter((line) => line.startsWith("limboss canvas open-agent"))
          .length >= 7
          ? true
          : undefined,
      { timeout: 120_000, interval: 1000 },
    ).catch(() => undefined);
    const bossLines = traceText()
      .split("\n")
      .filter((line) => line.startsWith("limboss canvas "));
    s.check(
      "canvas agents 里这家带 limit.quota",
      bossLines.some(
        (line) =>
          line.startsWith("limboss canvas agents") &&
          line.includes("custom:limquota") &&
          line.includes("受限=quota"),
      ),
      bossLines,
    );
    s.check(
      "再向同一家 open-agent 被拒：agent_unavailable / limited，带替代",
      bossLines.some(
        (line) =>
          line.startsWith("limboss canvas open-agent") &&
          line.includes("agent_unavailable") &&
          line.includes("limited") &&
          line.includes("alternatives"),
      ),
      bossLines,
    );
    s.check(
      "被拒没有建节点；--ignore-limit 只跳过这一条（演练通过）",
      !(await document()).nodes.some((node) => node.title === "quota2") &&
        bossLines.some(
          (line) =>
            line.startsWith("limboss canvas open-agent") &&
            line.includes("演练") &&
            line.includes("custom:limquota"),
        ),
      bossLines,
    );
  } catch (error) {
    s.fail(error);
  } finally {
    s.finish();
  }
}
