// 场景 25：汇合（Issue #1122，契约 §138）。
//
// 不用真 CLI、不用真模型：自己起一套 core（临时数据目录与 HOME），工作区是一个真 git 仓库。
// 自定义 Agent（借 Claude 的 hook 适配）：
//   * `custom:intgboss`：用 `canvas open-agent --run R1 --worktree auto` 派四个成员，之后等探针放
//     行（`go1` / `go2` 文件）再跑 `canvas integrate --run R1`，答复写进文件；
//   * `custom:intga`：写 a.txt、提交、`report --state ready`；
//   * `custom:intgb`：改 shared.txt、提交、`report --state ready`；
//   * `custom:intgc`：晚几秒改同一个 shared.txt、提交、报 ready；收到「Integration conflict」后在自己
//     的检出里 `git merge armadra/R1`、解决、提交、再报 ready；
//   * `custom:intgd`：只结束、不交付。
//
// 断言：
//   * 第一次汇合：a、b 合入，c 冲突（status conflicted），d 跳过 not_accepted；集成分支沿第一父提交
//     是两个 merge commit；主检出的 HEAD、分支与 `git status` 前后不变；c 的任务行被交回、收到恰好
//     一条 integrate-conflict；
//   * c 解决并重新交付后再汇合：c 合入，集成分支三个 merge commit，d 仍 skipped，status partial；
//     冲突项的内容是 c 解决后的那一份。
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
const go = __GO__;
setTimeout(() => {
  for (const [name, id] of [["a", "T-A"], ["b", "T-B"], ["c", "T-C"], ["d", "T-D"]]) {
    canvas(["open-agent", "--agent", "custom:intg" + name, "--title", name, "--task-id", id, "--run", "R1", "--worktree", "auto", "--task", "TASK-" + name.toUpperCase() + " do the thing"]);
  }
}, 3000);
for (const step of ["1", "2"]) {
  const timer = setInterval(() => {
    if (!fs.existsSync(go + step)) return;
    clearInterval(timer);
    const out = spawnSync(hook, ["canvas", "integrate", "--run", "R1"], { encoding: "utf8", timeout: 90000 });
    fs.writeFileSync(go + "out" + step, (out.stdout || "") + (out.stderr || ""));
  }, 500);
}
messages((line) => {
  report("UserPromptSubmit", { prompt: line });
  process.stdout.write("echo\n");
  setTimeout(() => {
    report("Stop");
    process.stdout.write("❯ \n");
  }, 500);
});
`;

function member(role) {
  return String.raw`#!/usr/bin/env node
${COMMON}
const env = { ...process.env, GIT_AUTHOR_NAME: "e2e", GIT_AUTHOR_EMAIL: "e2e@e2e", GIT_COMMITTER_NAME: "e2e", GIT_COMMITTER_EMAIL: "e2e@e2e" };
const git = (...args) => spawnSync("git", args, { env, encoding: "utf8" });
const role = ${JSON.stringify(role)};
messages((line) => {
  fs.appendFileSync(trace, role + " got " + JSON.stringify(line.slice(0, 100)) + "\n");
  report("UserPromptSubmit", { prompt: line });
  const conflict = /Integration conflict/.test(line);
  // c 的第一次交付要排在 d 的「未交付」判定之后：汇合按交付时刻排序，d 排到冲突
  // 之后就停在 pending 而不是 skipped（慢机器上 d 晚于固定的 6 秒会这样，#1163）。
  const gate = role === "c" && !conflict ? __GO__ + "dok" : null;
  const begin = () => {
    if (gate !== null && !fs.existsSync(gate)) return setTimeout(begin, 200);
    setTimeout(finish, 500);
  };
  const finish = () => {
    if (conflict) {
      git("merge", "armadra/R1");
      fs.writeFileSync("shared.txt", "resolved\n");
      git("add", "-A");
      git("commit", "-q", "-m", "resolve");
      canvas(["report", "--state", "ready", "--summary", "resolved the conflict and committed"]);
    } else if (role === "a") {
      fs.writeFileSync("a.txt", "a\n");
      git("add", "-A");
      git("commit", "-q", "-m", "a");
      canvas(["report", "--state", "ready", "--summary", "implemented a and committed"]);
    } else if (role === "b" || role === "c") {
      fs.writeFileSync("shared.txt", "from " + role + "\n");
      git("add", "-A");
      git("commit", "-q", "-m", role);
      canvas(["report", "--state", "ready", "--summary", "implemented " + role + " and committed"]);
    }
    report("Stop");
    process.stdout.write("❯ \n");
  };
  begin();
});
`;
}

export default async function run() {
  const s = scenario("25-integrate");
  try {
    const scratch = realpathSync(
      mkdtempSync(join(tmpdir(), "armadra-integrate-")),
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
    const git = (cwd, ...args) =>
      execFileSync("git", args, { cwd, env: gitEnv, encoding: "utf8" }).trim();
    git(project, "init", "-q", "-b", "main");
    writeFileSync(join(project, "shared.txt"), "base\n");
    git(project, "add", "-A");
    git(project, "commit", "-q", "-m", "base");
    // core 会在工作区里写 `.armadra/`：本地排除，免得它算成未提交的改动。
    appendFileSync(join(project, ".git", "info", "exclude"), ".armadra/\n");
    const trace = join(scratch, "trace.log");
    const go = join(scratch, "go");
    const hookBin = join(data, "bin", "armadra-hook");
    const write = (name, text) => {
      const path = join(bin, name);
      writeFileSync(
        path,
        text
          .replaceAll("__HOOK__", JSON.stringify(hookBin))
          .replaceAll("__TRACE__", JSON.stringify(trace))
          .replaceAll("__GO__", JSON.stringify(go))
          .replaceAll("__NAME__", JSON.stringify(name)),
      );
      chmodSync(path, 0o755);
      return path;
    };
    const boss = write("intgboss", BOSS);
    const members = Object.fromEntries(
      ["a", "b", "c", "d"].map((role) => [
        role,
        write("intg" + role, member(role)),
      ]),
    );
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
      logName: "core-integrate.log",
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
            custom("custom:intgboss", boss),
            ...Object.entries(members).map(([role, path]) =>
              custom("custom:intg" + role, path),
            ),
          ],
        },
      },
    });
    const workspace = await api("/api/workspaces", {
      method: "POST",
      body: {
        name: "integrate-e2e",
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
      data: { kind: "terminal", agent: { id: "custom:intgboss" } },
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
    const start = async (node, command, cwd) => {
      const created = await api("/api/terminals", {
        method: "POST",
        body: {
          workspaceId: workspace.id,
          cwd,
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
    const parsed = (text) =>
      text === null || text === undefined ? null : JSON.parse(text);
    const runOf = (taskId) =>
      query(
        "SELECT status, report_json, delivery_json, expect_json FROM workflow_task_runs WHERE task_id = ?",
        taskId,
      )[0];

    // 超时时说清卡在哪一段、每个成员此刻的状态（#1163）：任务行与交付、投递队列、节点状态、终端会话。
    const snapshot = () => {
      try {
        return JSON.stringify({
          tasks: query(
            "SELECT task_id, status, delivery_json, report_json IS NOT NULL AS reported FROM workflow_task_runs ORDER BY task_id",
          ),
          queue: query(
            "SELECT target_node_id, origin, state, last_reason, attempts FROM agent_send_queue ORDER BY created_at",
          ),
          status: query(
            "SELECT node_id, state, state_source, session_phase, last_event_at FROM agent_status",
          ),
          sessions: query(
            "SELECT owner_node_id, agent_id, status FROM terminal_sessions",
          ),
        });
      } catch (error) {
        return `snapshot 失败：${error.message}`;
      }
    };
    const staged = (stage, promise) =>
      promise.catch((error) => {
        throw new Error(
          `${error.message}；卡在「${stage}」；状态=${snapshot()}；trace=${traceText()}`,
        );
      });
    const t0 = Date.now();
    const stage = (label) =>
      note(`阶段：${label}`, `${((Date.now() - t0) / 1000).toFixed(1)}s`);

    await start(bossNode, boss, project);
    stage("派发：协调者已起，等它派出四个成员");
    const nodeTitled = (title) =>
      waitFor(
        `${title} 节点出现在画布上`,
        async () =>
          (await document()).nodes.find((node) => node.title === title),
        { timeout: 60_000, interval: 500 },
      ).catch((error) => {
        throw new Error(
          `${error.message}；卡在「派发」；状态=${snapshot()}；trace=${traceText()}`,
        );
      });
    const nodes = {};
    for (const role of ["a", "b", "c", "d"]) {
      nodes[role] = await nodeTitled(role);
    }
    s.check(
      "每个成员有自己的 worktree 与分支",
      ["A", "B", "C", "D"].every((id) => {
        const expect = parsed(runOf("T-" + id)?.expect_json);
        return (
          expect?.worktree?.own === true &&
          /^armadra\//.test(expect.branch ?? "")
        );
      }),
      ["A", "B", "C", "D"].map((id) => runOf("T-" + id)?.expect_json),
    );

    // d 只结束、不交付：等它那一轮结束并被判「未交付」，再放 c 去交付
    // （c 的交付时刻要晚于 d 的判定，见成员脚本，#1163）。
    await staged(
      "成员报告：d 结束一轮并被判未交付",
      waitFor(
        "d 结束一轮并有交付判定",
        () => (runOf("T-D")?.delivery_json == null ? undefined : true),
        { timeout: 240_000, interval: 1000 },
      ),
    );
    writeFileSync(go + "dok", "");
    stage("成员报告：四个成员已起，等 a、b、c 报 ready 并过交付检查");
    const accepted = (id) =>
      parsed(runOf(id)?.delivery_json)?.accepted === true;
    await staged(
      "成员报告与交付检查：a、b、c 交付通过",
      waitFor(
        "a、b、c 都交付通过",
        () =>
          accepted("T-A") && accepted("T-B") && accepted("T-C")
            ? true
            : undefined,
        { timeout: 240_000, interval: 1000 },
      ),
    );
    stage("交付检查通过，触发第一次汇合");
    const firstHeadOfC = parsed(runOf("T-C").delivery_json).headOid;
    const fingerprint = () =>
      [
        git(project, "rev-parse", "HEAD"),
        git(project, "symbolic-ref", "HEAD"),
        git(project, "status", "--porcelain"),
      ].join("\n");
    const before = fingerprint();

    // 1. 第一次汇合：c 与 b 冲突（先到先合：b 在前），d 跳过。
    writeFileSync(go + "1", "");
    await staged(
      "汇合：第一次 integrate 答复",
      waitFor(
        "第一次 integrate 有答复",
        () => (existsSync(go + "out1") ? true : undefined),
        {
          timeout: 120_000,
          interval: 500,
        },
      ),
    );
    stage("第一次汇合有答复，等 c 解决冲突后重新交付");
    const ledger = () =>
      Object.fromEntries(
        query(
          "SELECT unit_id, state, reason FROM integration_items WHERE run_id = 'R1'",
        ).map((row) => [
          row.unit_id,
          row.state + (row.reason ? `:${row.reason}` : ""),
        ]),
      );
    const first = ledger();
    s.check(
      "a、b 合入，c 冲突，d 跳过 not_accepted",
      first["T-A"] === "merged" &&
        first["T-B"] === "merged" &&
        first["T-C"] === "conflicted" &&
        first["T-D"] === "skipped:not_accepted",
      { first, out: readFileSync(go + "out1", "utf8").slice(0, 600) },
    );
    const merges = () =>
      git(
        project,
        "log",
        "armadra/R1",
        "--first-parent",
        "--merges",
        "--format=%s",
      )
        .split("\n")
        .filter(Boolean);
    s.check(
      "集成分支沿第一父提交是两个 merge commit",
      merges().length === 2,
      merges(),
    );
    s.check("主检出的 HEAD、分支与工作区前后不变", fingerprint() === before, {
      before,
      after: fingerprint(),
    });
    const handed = runOf("T-C");
    const conflictQueue = query(
      "SELECT body FROM agent_send_queue WHERE target_node_id = ? AND origin = 'integrate-conflict'",
      nodes.c.id,
    );
    s.check(
      "c 被交回：恰好一条 integrate-conflict，交付标为未通过",
      conflictQueue.length === 1 &&
        /shared\.txt/.test(conflictQueue[0].body) &&
        handed.status === "running",
      { conflictQueue, handed },
    );

    // 2. c 自己合入集成分支、解决、重新交付；再汇合续上。
    await staged(
      "成员报告：c 解决冲突后重新交付",
      waitFor(
        "c 解决冲突后重新交付通过",
        () => {
          const delivery = parsed(runOf("T-C")?.delivery_json);
          return delivery?.accepted === true &&
            delivery.headOid !== firstHeadOfC
            ? true
            : undefined;
        },
        { timeout: 240_000, interval: 1000 },
      ),
    );
    stage("c 重新交付通过，触发第二次汇合");
    writeFileSync(go + "2", "");
    await staged(
      "汇合：第二次 integrate 答复",
      waitFor(
        "第二次 integrate 有答复",
        () => (existsSync(go + "out2") ? true : undefined),
        {
          timeout: 120_000,
          interval: 500,
        },
      ),
    );
    stage("第二次汇合有答复");
    const second = ledger();
    s.check(
      "续上后 c 合入，d 仍 skipped",
      second["T-C"] === "merged" && second["T-D"] === "skipped:not_accepted",
      { second, out: readFileSync(go + "out2", "utf8").slice(0, 600) },
    );
    s.check("集成分支三个 merge commit", merges().length === 3, merges());
    const run = query(
      "SELECT status FROM integration_runs WHERE run_id = 'R1'",
    )[0];
    s.check("status 为 partial（d 没交付）", run?.status === "partial", run);
    s.check(
      "集成分支上的 shared.txt 是 c 解决后的那一份",
      git(project, "show", "armadra/R1:shared.txt") === "resolved",
      git(project, "show", "armadra/R1:shared.txt"),
    );
    s.check("主检出仍然不变", fingerprint() === before, {
      before,
      after: fingerprint(),
    });
  } catch (error) {
    s.fail(error);
  } finally {
    s.finish();
  }
}
