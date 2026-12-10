// 场景 29：用户自定义 ACP Agent（契约 §145.7，多 Agent 目录批 A3）。
//
// 不用真 CLI、不用真模型：自己起一套 core（临时数据目录、临时 HOME），设置里写两条
// `kind: "acp"` 的自定义条目，程序是 `fxagent`，它起的是目录批的假 ACP 代理
// （`core/acp/catalog-agent.fixture.mjs`）：
//   * `custom:fxacp`：`acp.mcp` 打开，带一个环境变量（探针断言它不进 `agents.list`）；
//   * `custom:fxplain`：两位都关。
//   1. `agents.list`：两行都是 `kind: custom`、没有 `baseAgent`，`capabilities` 随打开的位，
//      环境变量的键与值都不回传；
//   2. 人新建节点（`driver: acp`）、起会话、对话一轮（回 `echo:`）、再来一轮带审批
//      （`[permission]`），经 `/api/approvals/{id}/answer` 答允许，会话回 `answered allow`；
//   3. 切终端驱动被拒（`driver_unsupported`）；
//   4. `mcp` 打开：lead 经 `canvas open-agent --task` 派活成功，成员 `report ready` 被收下，
//      lead 的 `canvas items` 读到；
//   5. `mcp` 关着：同样的派活被 `target_surface_unsupported` 拒绝，不建节点。
// 前置：`pnpm --filter @armadra/desktop build`、`pnpm libs:build`。
//
//   node tools/probes/agent-e2e.mjs --only 29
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

import { controlAs } from "./scenario-11-coordinator.mjs";
import {
  cleanups,
  hookIn,
  root,
  scenario,
  sleep,
  startIsolatedCore,
  waitFor,
} from "./lib.mjs";

const FIXTURE = join(
  root,
  "apps/desktop/src/core/acp/catalog-agent.fixture.mjs",
);
const SECRET = "fx-secret-value-29";

// lead：一个会报状态的假 CLI（借 Claude 的 hook 适配），只负责有个带节点令牌的终端。
const LEAD = String.raw`#!/usr/bin/env node
const { spawnSync } = require("node:child_process");
const hook = __HOOK__;
const session = "lead-" + process.pid;
spawnSync(hook, ["claude"], {
  input: JSON.stringify({ hook_event_name: "SessionStart", session_id: session, cwd: process.cwd() }),
  stdio: ["pipe", "ignore", "ignore"],
  timeout: 10000,
});
process.stdout.write("lead ready\n❯ \n");
process.stdin.resume();
`;

export default async function run() {
  const s = scenario("29-custom-acp-agent");
  try {
    if (!existsSync(FIXTURE)) {
      s.skip(`没有假 ACP 代理：${FIXTURE}`);
      return;
    }
    const scratch = realpathSync(mkdtempSync(join(tmpdir(), "armadra-cacp-")));
    cleanups.push(() =>
      rmSync(scratch, { recursive: true, force: true, maxRetries: 20 }),
    );
    const data = join(scratch, "rt");
    const home = join(scratch, "home");
    const project = join(scratch, "project");
    const bin = join(scratch, "bin");
    for (const dir of [data, home, project, bin]) mkdirSync(dir);
    const hookBin = join(data, "bin", "armadra-hook");
    const lead = join(bin, "leadcli");
    writeFileSync(lead, LEAD.replaceAll("__HOOK__", JSON.stringify(hookBin)));
    chmodSync(lead, 0o755);
    // 自定义条目的程序：一个脚本，把参数原样交给假代理（命令只是程序，参数走数组）。
    const fxagent = join(bin, "fxagent");
    writeFileSync(
      fxagent,
      `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(FIXTURE)} "$@"\n`,
    );
    chmodSync(fxagent, 0o755);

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
      logName: "core-custom-acp.log",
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
              id: "custom:leadcli",
              label: "leadcli",
              launchCmd: lead,
              baseAgent: "claude",
            },
            {
              id: "custom:fxacp",
              label: "fxacp",
              kind: "acp",
              launchCmd: fxagent,
              args: ["--load"],
              env: { FX_TOKEN: SECRET },
              acp: { mcp: true, load: true },
            },
            {
              id: "custom:fxplain",
              label: "fxplain",
              kind: "acp",
              launchCmd: fxagent,
              args: [],
              acp: { mcp: false, load: false },
            },
          ],
        },
      },
    });
    const workspace = await api("/api/workspaces", {
      method: "POST",
      body: {
        name: "custom-acp-e2e",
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
    const initial = await api(documentPath);
    const stamp = new Date().toISOString();
    const mk = (title, x, agent) => ({
      id: randomUUID(),
      boardId: board.id,
      type: "terminal",
      title,
      color: "#0a84ff",
      position: { x, y: 0 },
      size: { width: 520, height: 330 },
      labels: [],
      note: "",
      data: { kind: "terminal", agent },
      createdAt: stamp,
      updatedAt: stamp,
    });
    const leadNode = mk("lead", 0, { id: "custom:leadcli" });
    const fxNode = mk("fx", 600, { id: "custom:fxacp", driver: "acp" });
    await api(documentPath, {
      method: "PUT",
      body: {
        expectedUpdatedAt: initial.board.updatedAt,
        nodes: [leadNode, fxNode],
        edges: [],
        viewport: { x: 0, y: 0, zoom: 0.5 },
        whiteboard: "",
      },
    });
    const created = await api("/api/terminals", {
      method: "POST",
      body: {
        workspaceId: workspace.id,
        cwd: project,
        nodeId: leadNode.id,
        agent: { id: leadNode.data.agent.id },
        shell: "/bin/sh",
        command: "/bin/sh",
        args: ["-c", `${JSON.stringify(lead)}; exit 0`],
      },
    });
    await api(`/api/terminals/${created.id}/node-token/refresh`, {
      method: "POST",
    });
    await sleep(3000);

    const lookup = (sql, ...params) => {
      const database = new DatabaseSync(join(data, "canvas.db"), {
        readOnly: true,
      });
      try {
        return database.prepare(sql).all(...params);
      } finally {
        database.close();
      }
    };
    const hookContext = {
      hook: join(root, "apps/desktop/out/cli/armadra-hook.js"),
      data,
      home,
    };
    const asLead = (...argv) => hookIn(hookContext, leadNode.id, argv);
    const say = (answer) => (answer.stdout + answer.stderr).slice(0, 400);

    // 1. 列表：两行 custom、没有 baseAgent，能力随打开的位，环境变量不回传。
    const listed = await api("/api/agents");
    const rows = Object.fromEntries(
      listed
        .filter((row) => row.id.startsWith("custom:fx"))
        .map((row) => [row.id, row]),
    );
    s.check(
      "agents.list：两条 ACP 自定义条目是 custom 行、没有 baseAgent",
      rows["custom:fxacp"]?.kind === "custom" &&
        rows["custom:fxplain"]?.kind === "custom" &&
        rows["custom:fxacp"].baseAgent === undefined &&
        rows["custom:fxplain"].baseAgent === undefined,
      rows,
    );
    s.check(
      "agents.list：能力随打开的位（mcp → contextLink / browser，load → resume）",
      JSON.stringify([...rows["custom:fxacp"].capabilities].sort()) ===
        JSON.stringify(["browser", "contextLink", "resume"]) &&
        rows["custom:fxplain"].capabilities.length === 0,
      {
        acp: rows["custom:fxacp"]?.capabilities,
        plain: rows["custom:fxplain"]?.capabilities,
      },
    );
    s.check(
      "agents.list：环境变量的键与值都不回传",
      !JSON.stringify(listed).includes(SECRET) &&
        !JSON.stringify(listed).includes("FX_TOKEN"),
    );

    // 2. 人新建的节点：起会话、对话一轮、审批一次。
    const session = await api("/api/acp/sessions", {
      method: "POST",
      body: {
        workspaceId: workspace.id,
        nodeId: fxNode.id,
        cwd: project,
        agentId: "custom:fxacp",
        prompt: "hello",
      },
    });
    s.check("自定义 ACP 条目以 ACP 驱动起会话", session.backend === "acp", {
      backend: session.backend,
    });
    await waitFor(
      "对话一轮结束",
      () =>
        lookup(
          "SELECT state, state_source FROM agent_status WHERE node_id = ?",
          fxNode.id,
        ).find((row) => row.state_source === "acp" && row.state === "done"),
      { timeout: 60_000, interval: 500 },
    );
    await api(`/api/acp/sessions/${session.id}/prompt`, {
      method: "POST",
      body: { text: "write a file [permission]" },
    });
    const pending = await waitFor(
      "审批弹出",
      () =>
        lookup(
          "SELECT id FROM agent_approvals WHERE node_id = ? AND (answer IS NULL OR answer = '') ORDER BY created_at DESC LIMIT 1",
          fxNode.id,
        )[0],
      { timeout: 60_000, interval: 500 },
    );
    await api(`/api/approvals/${pending.id}/answer`, {
      method: "POST",
      body: { decision: "allow" },
    });
    await waitFor(
      "审批后这一轮结束",
      () =>
        lookup(
          "SELECT state FROM agent_status WHERE node_id = ? AND state = 'done'",
          fxNode.id,
        )[0],
      { timeout: 60_000, interval: 500 },
    );
    const answered = lookup(
      "SELECT answer FROM agent_approvals WHERE id = ?",
      pending.id,
    )[0];
    s.check(
      "审批一次：答案记下",
      /allow/.test(String(answered?.answer)),
      answered,
    );

    // 3. 只有 ACP 驱动。
    const toTerminal = await api(`/api/acp/nodes/${fxNode.id}/driver`, {
      method: "POST",
      body: { driver: "terminal" },
    }).then(
      () => undefined,
      (error) => String(error.message),
    );
    s.check(
      "切终端驱动被拒（driver_unsupported）",
      /driver_unsupported/.test(toTerminal ?? ""),
      toTerminal,
    );

    // 4. mcp 打开：lead 派活成功，成员报告被收下。
    const runs = () =>
      lookup(
        "SELECT task_id, node_id FROM workflow_task_runs WHERE coordinator_node_id = ? ORDER BY started_at DESC",
        leadNode.id,
      );
    const dispatched = await asLead(
      "canvas",
      "open-agent",
      "--agent",
      "custom:fxacp",
      "--title",
      "worker",
      "--task",
      "implement the feature",
    );
    const member = await waitFor("派活登记", () => runs()[0], {
      timeout: 20_000,
      interval: 500,
    }).catch(() => undefined);
    s.check(
      "mcp 打开：open-agent --task 派活成功并登记工作项",
      dispatched.code === 0 && member !== undefined,
      say(dispatched),
    );
    if (member !== undefined) {
      // 成员的会话由页面挂载；探针直接起它，好让它有节点身份。
      await api("/api/acp/sessions", {
        method: "POST",
        body: {
          workspaceId: workspace.id,
          nodeId: member.node_id,
          cwd: project,
          agentId: "custom:fxacp",
        },
      }).catch(() => undefined);
      const reported = await controlAs(data, member.node_id, "report", {
        state: "ready",
        summary: "done by the custom ACP agent",
        item: member.task_id,
      }).catch((error) => ({ error: String(error.message) }));
      s.check(
        "成员 report ready 被收下",
        reported?.result?.stage === "person/review",
        reported,
      );
      const ledger = await asLead("canvas", "items");
      s.check(
        "lead 的 canvas items 读到成员的报告",
        ledger.code === 0 && /done by the custom ACP agent/.test(ledger.stdout),
        say(ledger),
      );
    }

    // 5. mcp 关着：派活被拒，不建节点。
    const before = runs().length;
    const refused = await asLead(
      "canvas",
      "open-agent",
      "--agent",
      "custom:fxplain",
      "--task",
      "implement the feature",
    );
    s.check(
      "mcp 关着：open-agent --task 被 target_surface_unsupported 拒绝",
      refused.code !== 0 && /target_surface_unsupported/.test(say(refused)),
      say(refused),
    );
    s.check("被拒的派活没有登记工作项", runs().length === before);
    const empty = await asLead(
      "canvas",
      "open-agent",
      "--agent",
      "custom:fxplain",
      "--title",
      "bare",
    );
    s.check(
      "mcp 关着：不带任务的空节点仍可由人（或 lead）新建",
      empty.code === 0,
      say(empty),
    );
  } catch (error) {
    s.fail(error);
  } finally {
    s.finish();
  }
}
