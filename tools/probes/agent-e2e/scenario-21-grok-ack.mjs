// 场景 21 的 grok 一格：终端 grok 的提交按回合对账（Armadra#1057，契约 §123 / §131.2a）。
//
// 真 grok（本机装着的那个）加**脚本化模型**（`mock-model.mjs`）：模型对什么都只回 `ok`，
// 不连任何真账号、不出本机。自己起一套 core（临时数据目录 `ARMADRA_DATA_DIR`、临时 HOME、
// 临时随机 `GROK_HOME`，不读 `~/.grok`），提交确认期限缩到 4 秒（对账窗口取一半，2 秒）。
// 上级是一个假 CLI 节点（只用来拿节点令牌，经 `armadra-hook canvas send` 往 grok 投递）。
//
// 断言（全程没有人的输入，投递不会因为人的租约排队）：
//   * 上级往 grok 节点 `canvas send` 两次相同正文，每次都 `delivered`；
//   * 每次投递 core 日志里各有一条「grok submit acknowledged」（对账配上了，带不同的回合
//     序号），而不是靠节点级的 working 信号；
//   * 没有 `unconfirmed` 投递记录、没有 SUBMIT_UNCONFIRMED 回执；
//   * 真文件的形状与对账假设一致：`updates.jsonl` 里每个回合的 `user_message_chunk`
//     的 `promptIndex` 与 `events.jsonl` 里 `turn_started.turn_number` 相等。
// grok 没装：只记一条说明，不算失败（场景 21 的其余部分照常判）。
import { execFile, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { CREDENTIAL_VARIABLES, probeHome } from "../probe-home.mjs";
import {
  blockRealClis,
  cleanups,
  note,
  output,
  sleep,
  startIsolatedCore,
  waitFor,
  which,
} from "./lib.mjs";
import { mockModelServer } from "./mock-model.mjs";

const quote = (word) => `'${String(word).replaceAll("'", "'\\''")}'`;

function filesNamed(root, name) {
  const found = [];
  const walk = (dir) => {
    for (const entry of existsSync(dir)
      ? readdirSync(dir, { withFileTypes: true })
      : []) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.name === name) found.push(path);
    }
  };
  walk(root);
  return found;
}

const jsonLines = (path) =>
  readFileSync(path, "utf8")
    .split("\n")
    .filter(Boolean)
    .flatMap((line) => {
      try {
        return [JSON.parse(line)];
      } catch {
        return [];
      }
    });

export default async function grokAckCell(s) {
  const grok = which("grok");
  if (grok === undefined) {
    note("场景 21 的 grok 一格", "没有装 grok，跳过");
    return;
  }
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), "armadra-g1-")));
  cleanups.push(() =>
    rmSync(scratch, { recursive: true, force: true, maxRetries: 20 }),
  );
  const project = join(scratch, "project");
  mkdirSync(project);
  execFileSync("git", ["init", "-q", project]);
  const probe = probeHome("armadra-g1-home-");
  cleanups.push(probe.remove);
  const grokHome = probe.env.GROK_HOME;
  mkdirSync(grokHome, { recursive: true });

  const mock = await mockModelServer(() => ({ text: "ok" }));
  writeFileSync(
    join(grokHome, "config.toml"),
    [
      "[models]",
      'default = "mock"',
      "[model.mock]",
      'model = "mock-1"',
      `base_url = "${mock.baseUrl}"`,
      'name = "Mock"',
      'api_key = "mock-not-a-credential"',
      "context_window = 100000",
      "[cli]",
      "auto_update = false",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(grokHome, "trusted_folders.toml"),
    `[folders."${project}"]\ntrusted = true\ndecided_at = ${Math.floor(Date.now() / 1000)}\n`,
  );

  const bin = join(scratch, "bin");
  mkdirSync(bin);
  blockRealClis(bin, join(scratch, "blocked.log"), ["grok"]);
  writeFileSync(
    join(bin, "grok"),
    `#!/bin/sh\nexport HOME=${quote(probe.path)} GROK_HOME=${quote(grokHome)} GROK_TELEMETRY_ENABLED=0\nexec ${quote(grok)} "$@"\n`,
  );
  chmodSync(join(bin, "grok"), 0o755);
  // 上级：只拿节点令牌，什么也不做。
  const boss = join(bin, "subboss");
  writeFileSync(boss, "#!/bin/sh\nexec sleep 3600\n");
  chmodSync(boss, 0o755);

  const data = join(scratch, "rt");
  mkdirSync(data);
  const hookBin = join(data, "bin", "armadra-hook");
  const environment = {
    ...process.env,
    ...probe.env,
    PATH: `${bin}:${process.env.PATH ?? ""}`,
    ARMADRA_DATA_DIR: data,
    ARMADRA_LOG: "debug",
    ARMADRA_SUBMIT_CONFIRM_MS: "4000",
    ARMADRA_SECRET_BACKEND: "file",
    ARMADRA_NO_GLOBAL_WRITES: "1",
    SHELL: "/bin/sh",
  };
  for (const name of [
    "TMUX",
    "TMUX_PANE",
    "CLAUDECODE",
    ...CREDENTIAL_VARIABLES,
  ])
    delete environment[name];
  const logName = "core-grok-ack.log";
  const { api } = await startIsolatedCore({ data, environment, logName });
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
        ],
      },
    },
  });
  const workspace = await api("/api/workspaces", {
    method: "POST",
    body: {
      name: "grok-ack",
      rootPath: project,
      permissions: { read: true, write: true, execute: true },
    },
  });
  const board = (await api(`/api/workspaces/${workspace.id}/boards`))[0];
  const documentPath = `/api/workspaces/${workspace.id}/boards/${board.id}/document`;
  const initial = await api(documentPath);
  const stamp = new Date().toISOString();
  const makeNode = (title, x, agent) => ({
    id: randomUUID(),
    boardId: board.id,
    type: "terminal",
    title,
    color: "#0a84ff",
    position: { x, y: 0 },
    size: { width: 600, height: 420 },
    labels: [],
    note: "",
    data: { kind: "terminal", cwd: project, agent },
    createdAt: stamp,
    updatedAt: stamp,
  });
  const bossNode = makeNode("boss", 0, { id: "custom:subboss" });
  const grokNode = makeNode("grok", 700, {
    id: "grok",
    permissionMode: "auto-edit",
  });
  await api(documentPath, {
    method: "PUT",
    body: {
      expectedUpdatedAt: initial.board.updatedAt,
      nodes: [bossNode, grokNode],
      edges: [
        {
          id: randomUUID(),
          boardId: board.id,
          source: bossNode.id,
          target: grokNode.id,
          kind: "link",
          role: "supervises",
          createdAt: stamp,
          updatedAt: stamp,
        },
      ],
      viewport: { x: 0, y: 0, zoom: 0.5 },
      whiteboard: "",
    },
  });
  const bossSession = await api("/api/terminals", {
    method: "POST",
    body: {
      workspaceId: workspace.id,
      cwd: project,
      nodeId: bossNode.id,
      agent: { id: "custom:subboss" },
      shell: "/bin/sh",
      command: "/bin/sh",
      args: ["-c", `${JSON.stringify(boss)} claude; exit 0`],
    },
  });
  await api(`/api/terminals/${bossSession.id}/node-token/refresh`, {
    method: "POST",
  });
  const startedAt = Date.now() - 1000;
  const session = await api("/api/terminals", {
    method: "POST",
    body: {
      workspaceId: workspace.id,
      cwd: project,
      nodeId: grokNode.id,
      agent: { id: "grok" },
      launch: true,
    },
  });
  const screen = async () =>
    (await api(`/api/terminals/${session.id}/capture?lines=60`)).data ?? "";
  await waitFor(
    "grok 输入框出现",
    async () =>
      /Mock ─╯|Signed in with/.test(await screen()) ? true : undefined,
    { timeout: 90_000, interval: 500 },
  ).catch(async (error) => {
    note(
      "等不到输入框时的屏幕",
      (await screen()).split("\n").filter(Boolean).slice(-16),
    );
    throw error;
  });
  await sleep(1000);

  const database = new DatabaseSync(join(data, "canvas.db"), {
    readOnly: true,
  });
  cleanups.push(() => database.close());
  const rows = (sql, ...params) => database.prepare(sql).all(...params);
  const status = () =>
    database
      .prepare("SELECT state FROM agent_status WHERE node_id = ?")
      .get(grokNode.id)?.state;

  const sendEnv = {
    PATH: process.env.PATH,
    HOME: probe.path,
    ARMADRA_NODE_ID: bossNode.id,
    ARMADRA_ENDPOINT_FILE: join(data, "hook-endpoint.env"),
  };
  const canvasSend = (body) =>
    new Promise((done) => {
      execFile(
        hookBin,
        ["canvas", "send", "--to", grokNode.id, "--body", body],
        { env: sendEnv, timeout: 60_000 },
        (error, stdout, stderr) =>
          done({ code: error ? (error.code ?? 1) : 0, stdout, stderr }),
      );
    });
  const logText = () =>
    existsSync(join(output, logName))
      ? readFileSync(join(output, logName), "utf8")
      : "";
  const acknowledged = () =>
    logText()
      .split("\n")
      .filter((line) => line.includes("grok submit acknowledged"));

  const delivered = () =>
    rows(
      "SELECT outcome FROM agent_deliveries WHERE target_node_id = ? AND outcome = 'delivered'",
      grokNode.id,
    ).length;
  const BODY = "ACK-PROBE 同样的正文";
  for (const round of [1, 2]) {
    const before = acknowledged().length;
    const answer = await canvasSend(BODY);
    s.check(
      `grok 一格：第 ${round} 次 canvas send 成功`,
      answer.code === 0,
      answer.stdout.slice(0, 200) || answer.stderr.slice(0, 200),
    );
    // 排队的投递由出队泵的清扫（一分钟一次）或下一条状态上报推出去。
    await waitFor(
      `第 ${round} 次投递写进终端`,
      () => (delivered() >= round ? true : undefined),
      { timeout: 150_000, interval: 1000 },
    ).catch(async () => {
      note(
        `第 ${round} 次投递没有写进终端`,
        rows(
          "SELECT state, last_reason FROM agent_send_queue WHERE target_node_id = ?",
          grokNode.id,
        ),
      );
    });
    await waitFor(
      `第 ${round} 次投递的对账确认出现在日志里`,
      () => (acknowledged().length > before ? true : undefined),
      { timeout: 30_000, interval: 500 },
    ).catch(() => undefined);
    s.check(
      `grok 一格：第 ${round} 次投递由对账确认（带回合序号）`,
      acknowledged().length === before + 1,
      acknowledged().slice(-2),
    );
    await waitFor(
      `第 ${round} 轮结束`,
      () => (status() === "done" ? true : undefined),
      { timeout: 60_000, interval: 500 },
    ).catch(() => undefined);
    // 同一目标的投递有频率限制（约 7 秒）。
    await sleep(9000);
  }
  const turns = acknowledged().map((line) => /"turn":\s*(\d+)/.exec(line)?.[1]);
  s.check(
    "grok 一格：两次确认落在不同的回合序号上（一个回合只被消费一次）",
    turns.length === 2 && turns[0] !== turns[1],
    turns,
  );
  // 留出确认窗口，让误报有机会出现。
  await sleep(6000);
  s.check(
    "grok 一格：没有 unconfirmed 投递记录与回执",
    rows("SELECT 1 FROM agent_deliveries WHERE outcome = 'unconfirmed'")
      .length === 0 &&
      rows("SELECT 1 FROM agent_mailbox WHERE message_key LIKE 'receipt:%'")
        .length === 0,
  );
  s.check(
    "grok 一格：投递记录都是 delivered",
    rows(
      "SELECT outcome FROM agent_deliveries WHERE target_node_id = ?",
      grokNode.id,
    ).length >= 2 &&
      rows(
        "SELECT outcome FROM agent_deliveries WHERE target_node_id = ? AND outcome != 'delivered'",
        grokNode.id,
      ).length === 0,
  );
  // 真文件的形状：updates 的 promptIndex 与 events 的 turn_number 逐个相等。
  const sessions = join(grokHome, "sessions");
  const updates = filesNamed(sessions, "updates.jsonl")[0];
  const events = filesNamed(sessions, "events.jsonl")[0];
  const prompts = new Map();
  for (const line of updates === undefined ? [] : jsonLines(updates)) {
    const update = line.params?.update;
    if (update?.sessionUpdate !== "user_message_chunk") continue;
    const index = update._meta?.promptIndex;
    prompts.set(index, (prompts.get(index) ?? "") + update.content?.text);
  }
  const started = (events === undefined ? [] : jsonLines(events))
    .filter((line) => line.type === "turn_started")
    .map((line) => line.turn_number);
  s.check(
    "grok 一格：真文件里 promptIndex 与 turn_number 相等，两条消息都在",
    started.length >= 2 &&
      started.every((turn) => prompts.has(turn)) &&
      [...prompts.values()].filter((text) => text.includes(BODY)).length === 2,
    { started, prompts: [...prompts.keys()] },
  );
  void startedAt;
}
