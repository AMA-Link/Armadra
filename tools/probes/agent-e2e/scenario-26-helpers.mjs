// 场景 26：成员加帮手（Issue #1124，契约 §140）。
//
// 不用真 CLI、不用真模型：自己起一套 core（临时数据目录、临时 HOME），节点都跑同一个
// 假 CLI（借 Claude 的 hook 适配）：
//   * lead 的节点设置 `helpers: any`，派一个成员（`--helpers verifier`）；
//   * 成员加一个验证者（成功），再加写者（被拒 helper_kind_refused）；
//   * 帮手再加帮手被拒（helpers_off）；成员不带 `--helper` 被拒；
//   * 成员还有帮手在跑时 `report --state ready` 被拒（helpers_running）；
//   * 帮手 `report` 之后事件落在成员名下、协调者名下没有；
//   * `--helpers off` 派出的成员 `open-agent` 被拒（helpers_off）；
//   * `--fork self`（#1124，契约 §141）：lead 的假 CLI 报过会话 id，同一家有 fork 行，
//     新节点记 `agent.fork`；与 `--resume` 同给被拒。
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import {
  cleanups,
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

const NODE = String.raw`#!/usr/bin/env node
${COMMON}
const idleTrace = trace + "." + (process.env.ARMADRA_NODE_ID || "unknown");
messages((line) => {
  fs.appendFileSync(idleTrace, "got " + JSON.stringify(line.slice(0, 2500)) + "\n");
  report("UserPromptSubmit", { prompt: line });
  process.stdout.write("echo\n");
  setTimeout(() => {
    report("Stop");
    process.stdout.write("❯ \n");
  }, 400);
});
`;

export default async function run() {
  const s = scenario("26-helpers");
  try {
    const scratch = realpathSync(
      mkdtempSync(join(tmpdir(), "armadra-helpers-")),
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
    const fake = write("refsnode", NODE);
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
      logName: "core-helpers.log",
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
              id: "custom:refsnode",
              label: "refsnode",
              launchCmd: fake,
              baseAgent: "claude",
            },
          ],
        },
      },
    });
    const workspace = await api("/api/workspaces", {
      method: "POST",
      body: {
        name: "helpers-e2e",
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

    // 三个节点、两条连线（coord—author、coord—reader）。
    const initial = await document();
    const stamp = new Date().toISOString();
    const mk = (title, x) => ({
      id: randomUUID(),
      boardId: board.id,
      type: "terminal",
      title,
      color: "#0a84ff",
      position: { x, y: 0 },
      size: { width: 520, height: 330 },
      labels: [],
      note: "",
      data: { kind: "terminal", agent: { id: "custom:refsnode" } },
      createdAt: stamp,
      updatedAt: stamp,
    });
    const lead = mk("lead", 0);
    lead.data.agent.helpers = "any";
    await api(documentPath, {
      method: "PUT",
      body: {
        expectedUpdatedAt: initial.board.updatedAt,
        nodes: [lead],
        edges: [],
        viewport: { x: 0, y: 0, zoom: 0.5 },
        whiteboard: "",
      },
    });
    const start = async (node) => {
      const created = await api("/api/terminals", {
        method: "POST",
        body: {
          workspaceId: workspace.id,
          cwd: project,
          nodeId: node.id,
          agent: { id: node.data.agent.id },
          shell: "/bin/sh",
          command: "/bin/sh",
          args: ["-c", `${JSON.stringify(fake)} claude; exit 0`],
        },
      });
      await api(`/api/terminals/${created.id}/node-token/refresh`, {
        method: "POST",
      });
      return created;
    };
    await start(lead);

    const hookNode = (node, ...argv) =>
      new Promise((done) => {
        execFile(
          process.execPath,
          [join(root, "apps/desktop/out/cli/armadra-hook.js"), ...argv],
          {
            env: {
              PATH: process.env.PATH,
              HOME: home,
              ARMADRA_NODE_ID: node.id,
              ARMADRA_ENDPOINT_FILE: join(data, "hook-endpoint.env"),
              ARMADRA_DATA_DIR: data,
            },
            timeout: 60_000,
          },
          (error, stdout, stderr) =>
            done({ code: error ? (error.code ?? 1) : 0, stdout, stderr }),
        );
      });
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
    const out = (answer) => answer.stdout + answer.stderr;
    // 假 CLI 起来、首次上报之后才投得进去。
    await new Promise((done) => setTimeout(done, 4000));

    const SAY = (answer) => out(answer).slice(0, 300);
    const runs = () =>
      query(
        "SELECT task_id, node_id, helper_role, helpers FROM workflow_task_runs ORDER BY started_at, rowid",
      );
    const memberRow = (helpers) =>
      runs().find((row) => row.helper_role === null && row.helpers === helpers);
    const idOf = (answer) =>
      answer.code === 0
        ? runs()
            .filter((row) => row.helper_role !== null)
            .at(-1)?.node_id
        : undefined;

    // 1. lead 派一个成员，帮手档调低到 verifier。
    const dispatched = await hookNode(
      lead,
      "canvas",
      "open-agent",
      "--agent",
      "custom:refsnode",
      "--task",
      "implement the feature",
      "--helpers",
      "verifier",
    );
    const memberId = memberRow("verifier")?.node_id;
    const memberItem = memberRow("verifier")?.task_id;
    s.check(
      "lead 派出成员，任务有工作项",
      dispatched.code === 0 &&
        memberId !== undefined &&
        memberItem !== undefined,
      SAY(dispatched),
    );
    const wrong = await hookNode(
      lead,
      "canvas",
      "open-agent",
      "--agent",
      "custom:refsnode",
      "--task",
      "x",
      "--helpers",
      "bogus",
    );
    s.check("--helpers 取值不在档位内被拒", wrong.code !== 0, SAY(wrong));
    await new Promise((done) => setTimeout(done, 4000));
    const member = { id: memberId };

    // 2. 成员加验证者成功，写者被拒；没有 --helper 被拒。
    const verifier = await hookNode(
      member,
      "canvas",
      "open-agent",
      "--agent",
      "custom:refsnode",
      "--helper",
      "verifier",
      "--task",
      "run the tests",
    );
    s.check(
      "成员加验证者成功",
      verifier.code === 0 && idOf(verifier) !== undefined,
      SAY(verifier),
    );
    const writer = await hookNode(
      member,
      "canvas",
      "open-agent",
      "--agent",
      "custom:refsnode",
      "--helper",
      "writer",
      "--task",
      "fix it",
    );
    s.check(
      "verifier 档下加写者被拒（helper_kind_refused）",
      writer.code !== 0 && /helper_kind_refused/.test(out(writer)),
      SAY(writer),
    );
    const bare = await hookNode(
      member,
      "canvas",
      "open-agent",
      "--agent",
      "custom:refsnode",
      "--task",
      "no kind",
    );
    s.check("成员不带 --helper 被拒", bare.code !== 0, SAY(bare));

    // 3. 帮手再加帮手被拒。
    const helperNode = { id: idOf(verifier) };
    const deeper = await hookNode(
      helperNode,
      "canvas",
      "open-agent",
      "--agent",
      "custom:refsnode",
      "--helper",
      "verifier",
      "--task",
      "deeper",
    );
    s.check(
      "帮手再加帮手被拒（helpers_off）",
      deeper.code !== 0 && /helpers_off/.test(out(deeper)),
      SAY(deeper),
    );

    // 4. 账本：帮手行归成员，协调者看得到；成员有帮手在跑时报 ready 被拒。
    const rows = query(
      "SELECT coordinator_node_id AS c, helper_role AS r, parent_task_id AS p, root_node_id AS root, depth FROM workflow_task_runs WHERE helper_role IS NOT NULL",
    );
    s.check(
      "帮手行以成员为协调者，记根与层级",
      rows.length === 1 &&
        rows[0].c === memberId &&
        rows[0].r === "verifier" &&
        rows[0].p === memberItem &&
        rows[0].root === lead.id &&
        rows[0].depth === 2,
      rows,
    );
    const leadItems = await hookNode(lead, "canvas", "items");
    s.check(
      "协调者的 items 里看得到帮手行",
      leadItems.code === 0 && /帮手 verifier/.test(out(leadItems)),
      SAY(leadItems),
    );
    const early = await hookNode(
      member,
      "canvas",
      "report",
      "--state",
      "ready",
      "--summary",
      "done",
    );
    s.check(
      "有帮手在跑时 report ready 被拒（helpers_running）",
      early.code !== 0 && /helpers_running/.test(out(early)),
      SAY(early),
    );

    // 5. 帮手 report：事件落在成员名下，协调者名下没有。
    const helperReport = await hookNode(
      helperNode,
      "canvas",
      "report",
      "--state",
      "ready",
      "--summary",
      "tests green",
    );
    s.check("帮手可以 report", helperReport.code === 0, SAY(helperReport));
    const events = query(
      "SELECT coordinator_node_id AS c, kind FROM router_events WHERE kind = 'report'",
    );
    s.check(
      "帮手的报告事件在成员名下、协调者名下没有",
      events.some((event) => event.c === memberId) &&
        !events.some((event) => event.c === lead.id),
      events,
    );

    // 6. off 档：成员自己开节点被拒。
    await hookNode(
      lead,
      "canvas",
      "open-agent",
      "--agent",
      "custom:refsnode",
      "--task",
      "no helpers",
      "--helpers",
      "off",
    );
    await new Promise((done) => setTimeout(done, 3000));
    const refused = await hookNode(
      { id: runs().find((row) => row.helpers === null)?.node_id },
      "canvas",
      "open-agent",
      "--agent",
      "custom:refsnode",
      "--helper",
      "verifier",
      "--task",
      "sneak",
    );
    s.check(
      "off 档的成员 open-agent 被拒（helpers_off）",
      refused.code !== 0 && /helpers_off/.test(out(refused)),
      SAY(refused),
    );

    // 7. 分叉：lead 的假 CLI 报过会话 id，`--fork self` 原生分叉（同一家、有 fork 行）。
    const forked = await hookNode(
      lead,
      "canvas",
      "open-agent",
      "--agent",
      "custom:refsnode",
      "--fork",
      "self",
      "--task",
      "continue from here",
    );
    const forkedRows = query(
      "SELECT json_extract(data_json, '$.agent.fork') AS fork FROM nodes WHERE json_extract(data_json, '$.agent.fork') IS NOT NULL",
    );
    s.check(
      "--fork self 原生分叉：新节点记着源会话 id",
      forked.code === 0 &&
        forkedRows.length === 1 &&
        String(forkedRows[0].fork).length > 0,
      { out: SAY(forked), forkedRows },
    );
    const both = await hookNode(
      lead,
      "canvas",
      "open-agent",
      "--agent",
      "custom:refsnode",
      "--fork",
      "self",
      "--resume",
      "x",
    );
    s.check("--fork 与 --resume 同给被拒", both.code !== 0, SAY(both));
  } catch (error) {
    s.fail(error);
  } finally {
    s.finish();
  }
}
