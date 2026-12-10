// 场景 24：按编号引用（Issue #1125，契约 §137）。
//
// 不用真 CLI、不用真模型：自己起一套 core（临时数据目录、临时 HOME），三个节点都跑同一个
// 假 CLI（借 Claude 的 hook 适配），它把收到的每条投递写进以节点 id 命名的 trace 文件：
//   * author  —— `canvas post` 一条结论给协调者，答复里带编号 `#m<序号>`；
//   * coord   —— `canvas send` 给 reader，正文只写 `#m<序号>`；
//   * reader  —— 终端里只收到读取指针行，没有 author 的原文；用 `canvas inbox --id` 读到原文。
//
// 断言：
//   * `post` 的答复带 `#m<序号>`；
//   * reader 收到的信封里有 `Refs (read on demand` 指针行与 `canvas inbox --id m<序号>`，
//     没有 author 的原文；
//   * reader 用 `inbox --id` 读到原文，消息没被确认；
//   * 没有许可的节点（author 读 reader 与协调者之间的消息）被拒（ref_not_found）；
//   * reader 把持有许可的编号再转交被拒（许可不可再转）；
//   * 引用不属于自己的消息被拒；裸 `#123` 放行（send 照常投出）。
import { execFile } from "node:child_process";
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
  const s = scenario("24-refs");
  try {
    const scratch = realpathSync(mkdtempSync(join(tmpdir(), "armadra-refs-")));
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
      logName: "core-refs.log",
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
        name: "refs-e2e",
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
    const coord = mk("coord", 0);
    const author = mk("author", 600);
    const reader = mk("reader", 1200);
    const link = (a, b) => ({
      id: randomUUID(),
      boardId: board.id,
      source: a.id,
      target: b.id,
      kind: "link",
      role: "peer",
      createdAt: stamp,
      updatedAt: stamp,
    });
    await api(documentPath, {
      method: "PUT",
      body: {
        expectedUpdatedAt: initial.board.updatedAt,
        nodes: [coord, author, reader],
        edges: [link(coord, author), link(coord, reader)],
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
    for (const node of [coord, author, reader]) await start(node);

    const traceOf = (node) => {
      const path = `${trace}.${node.id}`;
      return existsSync(path) ? readFileSync(path, "utf8") : "";
    };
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

    const SECRET = "SECRET-REF-RESULT-4242";
    const posted = await hookNode(
      author,
      "canvas",
      "post",
      "--to",
      coord.id,
      "--key",
      "refs-1",
      "--body",
      `${SECRET}: all checks green`,
    );
    const ref = /#(m\d+)/.exec(out(posted))?.[1];
    s.check(
      "post 的答复带编号 #m<序号>",
      posted.code === 0 && ref !== undefined,
      {
        out: out(posted).slice(0, 300),
      },
    );

    const sent = await hookNode(
      coord,
      "canvas",
      "send",
      "--to",
      reader.id,
      "--body",
      `please verify #${ref} and fix #123`,
    );
    s.check("send 引用编号被接受（裸 #123 放行）", sent.code === 0, {
      out: out(sent).slice(0, 300),
    });
    const delivered = await waitFor(
      "reader 收到投递",
      () =>
        traceOf(reader).includes("please verify") ? traceOf(reader) : undefined,
      { timeout: 90_000, interval: 1000 },
    );
    s.check(
      "reader 的信封里有读取指针，没有 author 的原文",
      delivered.includes("Refs (read on demand") &&
        delivered.includes(`canvas inbox --id ${ref}`) &&
        !delivered.includes(SECRET),
      { delivered: delivered.slice(-500) },
    );

    const read = await hookNode(reader, "canvas", "inbox", "--id", ref);
    s.check(
      "reader 用 inbox --id 读到原文",
      read.code === 0 && out(read).includes(SECRET),
      {
        out: out(read).slice(0, 300),
      },
    );
    const rows = query(
      "SELECT acknowledged_at FROM agent_mailbox WHERE message_key = 'refs-1'",
    );
    s.check(
      "读取不确认原消息",
      rows.length === 1 && rows[0].acknowledged_at === null,
      rows,
    );

    // reader 与协调者之间的另一条消息：author 引用它被拒。
    const other = await hookNode(
      reader,
      "canvas",
      "post",
      "--to",
      coord.id,
      "--key",
      "refs-2",
      "--body",
      "reader private note",
    );
    const otherRef = /#(m\d+)/.exec(out(other))?.[1];
    const foreign = await hookNode(
      author,
      "canvas",
      "post",
      "--to",
      coord.id,
      "--key",
      "refs-3",
      "--body",
      `see #${otherRef}`,
    );
    s.check(
      "引用不属于自己的消息被拒（ref_not_found）",
      otherRef !== undefined &&
        foreign.code !== 0 &&
        /ref_not_found/.test(out(foreign)),
      out(foreign).slice(0, 300),
    );
    const again = await hookNode(
      reader,
      "canvas",
      "post",
      "--to",
      coord.id,
      "--key",
      "refs-4",
      "--body",
      `forwarding #${ref}`,
    );
    s.check(
      "有读取许可但看不到的编号不能再转交（ref_not_found）",
      again.code !== 0 && /ref_not_found/.test(out(again)),
      out(again).slice(0, 300),
    );
  } catch (error) {
    s.fail(error);
  } finally {
    s.finish();
  }
}
