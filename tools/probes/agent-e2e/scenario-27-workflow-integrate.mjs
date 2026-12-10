// 场景 27：工作流里的交付与汇合（Issue #1120、#1122，契约 §142）。
//
// 不用真 CLI、不用真模型：自己起一套 core（临时数据目录与 HOME），工作区是一个真 git 仓库。
// 模板两个 `worktree: "auto"` 的角色并行（`custom:wfia`、`custom:wfib`），一个带 `integrate`
// 的 `collect` 由汇总角色（`custom:wfilead`）接。同一个模板跑三遍，靠参数 `mode` 区分：
//   * 1：两个角色各改自己的文件、提交、`report --state ready` → collect 开始，集成分支沿第一父
//     提交是两个 merge commit，汇总角色收到「汇合结果」；
//   * 2：两个角色改同一个 shared.txt（b 晚几秒）→ 运行 waiting、步骤原因 `integrateConflict`、
//     b 的终端收到 `integrate-conflict`；b 在自己的检出里合入集成分支、解决、再报 ready → 不经
//     任何人操作 collect 转 running 并走完；
//   * 3：b 不提交就结束两次 → 步骤 `deliveryUnreported`，collect 被跳过。
// 全程断言主检出的 HEAD、分支与工作区不变。
import { execFileSync } from "node:child_process";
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

const MEMBER = String.raw`#!/usr/bin/env node
const { spawnSync } = require("node:child_process");
const readline = require("node:readline");
const fs = require("node:fs");
const hook = __HOOK__;
const trace = __TRACE__;
const role = __ROLE__;
const session = "wfi" + role + "-" + process.pid;
const env = { ...process.env, GIT_AUTHOR_NAME: "e2e", GIT_AUTHOR_EMAIL: "e2e@e2e", GIT_COMMITTER_NAME: "e2e", GIT_COMMITTER_EMAIL: "e2e@e2e" };
const git = (...args) => spawnSync("git", args, { env, encoding: "utf8" });
function report(event, extra) {
  spawnSync(hook, ["claude"], {
    input: JSON.stringify({ hook_event_name: event, session_id: session, cwd: process.cwd(), ...(extra || {}) }),
    stdio: ["pipe", "ignore", "ignore"],
    timeout: 10000,
  });
}
function canvas(args) {
  const out = spawnSync(hook, ["canvas", ...args], { encoding: "utf8", timeout: 20000 });
  fs.appendFileSync(trace, role + " canvas " + args[0] + " -> " + JSON.stringify((out.stdout || out.stderr || "").slice(0, 300)) + "\n");
}
function commit(file, text) {
  fs.writeFileSync(file, text);
  git("add", "-A");
  git("commit", "-q", "-m", role + " " + file);
  canvas(["report", "--state", "ready", "--summary", role + " committed " + file]);
}
report("SessionStart");
process.stdout.write(role + " ready\n❯ \n");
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
messages((line) => {
  fs.appendFileSync(trace, role + " got " + JSON.stringify(line.slice(0, 300)) + "\n");
  report("UserPromptSubmit", { prompt: line });
  // 像真成员一样读收件箱（交付要求在里面），免得 core 再补一条未读提醒。
  canvas(["inbox"]);
  const conflict = /Integration conflict/.test(line);
  const mode = /MODE-(\d)/.exec(line)?.[1];
  const delay = role === "b" && mode === "2" ? 6000 : 1500;
  setTimeout(() => {
    if (conflict) {
      const branch = /integration branch (\S+)/.exec(line)?.[1];
      git("merge", branch);
      fs.writeFileSync("shared.txt", "resolved\n");
      git("add", "-A");
      git("commit", "-q", "-m", "resolve");
      canvas(["report", "--state", "ready", "--summary", "resolved the conflict and committed"]);
    } else if (role === "a" || role === "b") {
      if (mode === "1") commit(role + "1.txt", role + "\n");
      else if (mode === "2") commit("shared.txt", "from " + role + "\n");
      else if (mode === "3" && role === "a") commit("a3.txt", "a\n");
    }
    report("Stop");
    process.stdout.write("❯ \n");
  }, delay);
});
`;

const TEMPLATE = {
  version: 2,
  title: "workflow-integrate-e2e",
  params: [{ name: "mode", type: "string" }],
  roles: [
    { id: "a", agentId: "custom:wfia", title: "a", worktree: "auto" },
    { id: "b", agentId: "custom:wfib", title: "b", worktree: "auto" },
    { id: "lead", agentId: "custom:wfilead", title: "lead" },
  ],
  links: [],
  steps: [
    { id: "sa", kind: "prompt", role: "a", prompt: "MODE-{{mode}} do a" },
    { id: "sb", kind: "prompt", role: "b", prompt: "MODE-{{mode}} do b" },
    {
      id: "c",
      kind: "collect",
      role: "lead",
      from: ["sa", "sb"],
      after: ["sa", "sb"],
      prompt: "MODE-{{mode}} summarize",
      integrate: {},
    },
  ],
};

export default async function run() {
  const s = scenario("27-workflow-integrate");
  try {
    const scratch = realpathSync(
      mkdtempSync(join(tmpdir(), "armadra-wfintegrate-")),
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
    const hookBin = join(data, "bin", "armadra-hook");
    // 路径写进脚本里：core 替节点起的终端不带自定义 Agent 的 `env`。
    const write = (name, role) => {
      const path = join(bin, name);
      writeFileSync(
        path,
        MEMBER.replaceAll("__HOOK__", JSON.stringify(hookBin))
          .replaceAll("__TRACE__", JSON.stringify(trace))
          .replaceAll("__ROLE__", JSON.stringify(role)),
      );
      chmodSync(path, 0o755);
      return path;
    };
    const scripts = {
      wfia: write("wfia", "a"),
      wfib: write("wfib", "b"),
      wfilead: write("wfilead", "lead"),
    };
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
      logName: "core-workflow-integrate.log",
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
          custom: Object.entries(scripts).map(([name, path]) => ({
            id: `custom:${name}`,
            label: name,
            launchCmd: path,
            baseAgent: "claude",
          })),
        },
      },
    });
    const workspace = await api("/api/workspaces", {
      method: "POST",
      body: {
        name: "workflow-integrate-e2e",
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
    const { template } = await api("/api/workflows/templates", {
      method: "POST",
      body: { template: TEMPLATE },
    });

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
    const fingerprint = () =>
      [
        git(project, "rev-parse", "HEAD"),
        git(project, "symbolic-ref", "HEAD"),
        git(project, "status", "--porcelain"),
      ].join("\n");
    const before = fingerprint();
    const start = async (mode) => {
      const started = await api("/api/workflows/runs", {
        method: "POST",
        body: { templateId: template.id, params: { mode }, boardId: board.id },
      });
      note(`模式 ${mode} 已起跑`, { runId: started.run.id });
      return started.run.id;
    };
    const current = async (runId) =>
      (await api(`/api/workflows/runs/${runId}`)).run;
    const stepOf = (run, id) => run.steps.find((step) => step.stepId === id);
    const until = (what, runId, test, timeout = 240_000) =>
      waitFor(
        what,
        async () => {
          const run = await current(runId);
          return test(run) ? run : undefined;
        },
        { timeout, interval: 1000 },
      ).catch((error) => {
        const queue = query(
          "SELECT target_node_id, origin, state, last_reason, substr(body, 1, 12) AS body FROM agent_send_queue ORDER BY created_at, id",
        );
        throw new Error(
          `${error.message}；queue=${JSON.stringify(queue)}；trace=${traceText()}`,
        );
      });
    const merges = (runId) =>
      git(
        project,
        "log",
        `armadra/wf-${runId}`,
        "--first-parent",
        "--merges",
        "--format=%s",
      )
        .split("\n")
        .filter(Boolean);

    // 1. 两个角色改不同文件：collect 开始，汇合结果进汇总角色的收件箱。
    const first = await start("1");
    const done1 = await until("第一遍运行成功", first, (run) =>
      ["succeeded", "failed", "cancelled"].includes(run.status),
    );
    s.check("第一遍 succeeded", done1.status === "succeeded", done1);
    s.check(
      "集成分支沿第一父提交是两个 merge commit",
      merges(first).length === 2,
      merges(first),
    );
    const leadQueue = query(
      "SELECT body FROM agent_send_queue WHERE target_node_id = ?",
      done1.roles.lead,
    );
    s.check(
      "汇总角色收到汇合结果",
      leadQueue.some((row) => /汇合结果/.test(row.body)),
      leadQueue.map((row) => row.body.slice(0, 120)),
    );
    s.check("主检出不变（第一遍）", fingerprint() === before, fingerprint());

    // 2. 两个角色改同一行：冲突挂起，后交付的角色解决后自动恢复。
    const second = await start("2");
    const held = await until(
      "第二遍挂起在冲突上",
      second,
      (run) => stepOf(run, "c")?.reason === "integrateConflict",
    );
    s.check(
      "运行 waiting，collect 原因 integrateConflict",
      held.status === "waiting" || held.status === "running",
      stepOf(held, "c"),
    );
    const conflicts = query(
      "SELECT body FROM agent_send_queue WHERE target_node_id = ? AND origin = 'integrate-conflict'",
      held.roles.b,
    );
    s.check(
      "后交付的 b 收到恰好一条 integrate-conflict",
      conflicts.length === 1 && /shared\.txt/.test(conflicts[0].body),
      conflicts,
    );
    const done2 = await until("第二遍 b 解决后自动走完", second, (run) =>
      ["succeeded", "failed", "cancelled"].includes(run.status),
    );
    s.check("第二遍 succeeded", done2.status === "succeeded", done2);
    s.check(
      "集成分支上的 shared.txt 是 b 解决后的那一份",
      git(project, "show", `armadra/wf-${second}:shared.txt`) === "resolved",
      git(project, "show", `armadra/wf-${second}:shared.txt`),
    );
    s.check("主检出不变（第二遍）", fingerprint() === before, fingerprint());

    // 3. b 不提交就结束两次：步骤 deliveryUnreported，collect 被跳过。
    const third = await start("3");
    const done3 = await until("第三遍运行结束", third, (run) =>
      ["succeeded", "failed", "cancelled"].includes(run.status),
    );
    s.check(
      "b 的步骤 deliveryUnreported，collect 没有开始",
      done3.status === "failed" &&
        stepOf(done3, "sb")?.reason === "deliveryUnreported" &&
        stepOf(done3, "c")?.status !== "done",
      done3.steps,
    );
    s.check("主检出不变（第三遍）", fingerprint() === before, fingerprint());
  } catch (error) {
    s.fail(error);
  } finally {
    s.finish();
  }
}
