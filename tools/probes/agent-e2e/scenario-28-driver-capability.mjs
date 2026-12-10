// 场景 28：按驱动判能力（#1010、#1016，契约 §144，多 Agent 目录批 C1）。
//
// 不用真 CLI、不用真模型：自己起一套 core（临时数据目录、临时 HOME），PATH 最前面
// 放一个 `agy` 的替身，它起的是假 ACP Agent（`@armadra/agent` 自带的 fake-agent）。
//   1. 节点 `agy`（`agent.driver = acp`，没有画布注入、没有终端状态通道）与 lead 连线；
//      经 `POST /api/acp/sessions` 起 ACP 会话；
//   2. ACP 驱动下：lead 的 `canvas send` 投进去（`delivered`）；`target-channels` 答 `acp`；
//      给它建一个一次性计划（冻结 `driver: "acp"`）、激活并到点触发一次，留下一次投递；
//   3. 切到终端驱动（`POST /api/acp/nodes/{id}/driver`）：同一条 `canvas send`
//      答 `DRIVE_DENIED`、`reason: no_injection`；`target-channels` 答 `null`；
//      再激活一个计划被拒（目标不受支持）。
// 前置：`pnpm --filter @armadra/desktop build`。
//
//   node tools/probes/agent-e2e.mjs --only 28
import { request as httpRequest } from "node:http";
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
  hookIn,
  root,
  scenario,
  sleep,
  startIsolatedCore,
  waitFor,
} from "./lib.mjs";

const FAKE_AGENT = join(
  root,
  "apps/desktop/node_modules/@armadra/agent/dist/drivers/acp/testing/fake-agent-main.js",
);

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

function ticket(data, origin) {
  const body = JSON.stringify({ origin, deviceName: "driver-capability-e2e" });
  return new Promise((resolve, reject) => {
    const call = httpRequest(
      {
        socketPath: join(data, "core-control.sock"),
        path: "/control/identity/ticket",
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(body),
        },
      },
      (response) => {
        let text = "";
        response.on("data", (chunk) => (text += chunk));
        response.on("end", () =>
          response.statusCode === 200
            ? resolve(JSON.parse(text))
            : reject(new Error(`签票失败 ${response.statusCode} ${text}`)),
        );
      },
    );
    call.on("error", reject);
    call.end(body);
  });
}

export default async function run() {
  const s = scenario("28-driver-capability");
  try {
    if (!existsSync(FAKE_AGENT)) {
      s.skip(`没有假 ACP Agent：${FAKE_AGENT}（pnpm install）`);
      return;
    }
    const scratch = realpathSync(mkdtempSync(join(tmpdir(), "armadra-drv-")));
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
    // `agy` 的替身：ACP 入口是假 Agent（`agy acp` 的参数原样吞掉）。
    const agy = join(bin, "agy");
    writeFileSync(
      agy,
      `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(FAKE_AGENT)} "$@"\n`,
    );
    chmodSync(agy, 0o755);

    const environment = {
      ...process.env,
      HOME: home,
      XDG_CONFIG_HOME: join(scratch, "xdg"),
      XDG_DATA_HOME: join(scratch, "xdg-data"),
      CLAUDE_CONFIG_DIR: join(scratch, "claude"),
      CODEX_HOME: join(scratch, "codex"),
      ARMADRA_DATA_DIR: data,
      ARMADRA_SECRET_BACKEND: "file",
      // 调度循环缺省不跑；探针要触发一次计划，显式打开。
      ARMADRA_SCHEDULE_LOOP: "1",
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      SHELL: "/bin/sh",
    };
    delete environment.TMUX;
    delete environment.TMUX_PANE;
    delete environment.CLAUDECODE;

    const { api, origin } = await startIsolatedCore({
      data,
      environment,
      logName: "core-driver-capability.log",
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
          ],
        },
      },
    });
    const workspace = await api("/api/workspaces", {
      method: "POST",
      body: {
        name: "driver-capability-e2e",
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
    const agyNode = mk("agy", 600, { id: "agy", driver: "acp" });
    await api(documentPath, {
      method: "PUT",
      body: {
        expectedUpdatedAt: initial.board.updatedAt,
        nodes: [leadNode, agyNode],
        edges: [
          {
            id: randomUUID(),
            boardId: board.id,
            source: leadNode.id,
            target: agyNode.id,
            kind: "link",
            role: "peer",
            createdAt: stamp,
            updatedAt: stamp,
          },
        ],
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

    // 自动化与配对要带 `Origin`（CSRF 门，契约 §3）；探针的共用 `api` 不带。
    const apiO = async (path, init = {}) => {
      const answer = await fetch(new URL(path, origin), {
        headers: { "Content-Type": "application/json", Origin: origin },
        ...init,
        ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      });
      const text = await answer.text();
      if (!answer.ok)
        throw new Error(
          `${init.method ?? "GET"} ${path} → ${answer.status} ${text}`,
        );
      return text === "" ? null : JSON.parse(text);
    };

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
    const sendToAgy = (text) =>
      hookIn(hookContext, leadNode.id, [
        "canvas",
        "send",
        "--to",
        agyNode.id,
        "--body",
        text,
      ]);
    const channels = async () =>
      (
        await apiO(
          `/api/automations/target-channels?nodeIds=${agyNode.id}&workspaceId=${workspace.id}`,
        )
      ).channels?.[agyNode.id];

    // 1. ACP 会话起来：后端是 acp，状态来源是 acp。
    const session = await api("/api/acp/sessions", {
      method: "POST",
      body: {
        workspaceId: workspace.id,
        nodeId: agyNode.id,
        cwd: project,
        agentId: "agy",
        prompt: "Reply with just OK.",
      },
    });
    s.check("agy 以 ACP 驱动起会话", session.backend === "acp", {
      backend: session.backend,
    });
    await waitFor(
      "agy 回合结束",
      () =>
        lookup(
          "SELECT state, state_source FROM agent_status WHERE node_id = ?",
          agyNode.id,
        ).find((row) => row.state_source === "acp" && row.state === "done"),
      { timeout: 60_000, interval: 500 },
    );

    // 自动化面要本机主人的设备（契约 §3）：控制 socket 签票，HTTP 面上换。
    const { ticket: pairTicket, hostId } = await ticket(data, origin);
    await apiO("/api/identity/pair", {
      method: "POST",
      body: { ticket: pairTicket },
    });

    // 2. ACP 驱动：能 send、通道是 acp、能建计划并触发一次。
    const viaAcp = await sendToAgy("驱动判能力：ACP 下投递");
    s.check(
      "ACP 驱动的 agy：canvas send 投递成功",
      viaAcp.code === 0 && /"outcome":"(delivered|queued)"/.test(viaAcp.stdout),
      (viaAcp.stdout + viaAcp.stderr).slice(0, 300),
    );
    s.check(
      "ACP 驱动的 agy：target-channels 答 acp",
      (await channels()) === "acp",
      {
        channel: await channels(),
      },
    );

    const query = `?workspaceId=${encodeURIComponent(workspace.id)}`;
    const define = async (planId, driver, atMs) =>
      apiO(`/api/automations/plans${query}`, {
        method: "POST",
        body: {
          planId,
          expectedRevision: 0,
          payload: "驱动判能力：计划任务",
          config: {
            workspaceId: workspace.id,
            title: planId,
            schedule: { once: { atUnixMs: String(atMs) } },
            target: {
              executionHostId: hostId,
              kind: "AUTOMATION_TARGET_KIND_AGENT_SESSION_PROMPT",
              nodeId: agyNode.id,
              coldStartPolicy: "AUTOMATION_COLD_START_POLICY_SKIP",
              agentLaunch: {
                agentId: "agy",
                workingDirectory: project,
                args: [],
                permissionMode: "",
                modelId: "",
                accountId: "default",
                ...(driver === "acp" ? { driver } : {}),
              },
            },
          },
        },
      });
    const activate = (planId, defined) =>
      apiO(`/api/automations/plans/${planId}/activate${query}`, {
        method: "POST",
        body: {
          expectedRevision: defined.revision,
          configVersion: Number(defined.plan.configVersion),
          configSha256: defined.configSha256,
        },
      });
    const acpPlan = await define("drv-acp", "acp", Date.now() + 8000);
    s.check(
      "计划冻结了节点当时的驱动 acp",
      acpPlan.plan.config.target.agentLaunch.driver === "acp",
      acpPlan.plan.config.target.agentLaunch,
    );
    await activate("drv-acp", acpPlan);
    const lastRun = async () =>
      (await apiO(`/api/automations/plans/drv-acp/runs${query}`)).runs[0]?.run;
    const run =
      (await waitFor(
        "ACP 计划触发一次",
        async () => {
          const current = await lastRun();
          return current &&
            /DELIVERED|SUCCEEDED|FAILED|SKIPPED/.test(current.state)
            ? current
            : undefined;
        },
        { timeout: 90_000, interval: 1000 },
      ).catch(() => undefined)) ?? (await lastRun());
    s.check(
      "ACP 驱动的 agy：计划任务被投递",
      /DELIVERED|SUCCEEDED/.test(run?.state ?? ""),
      {
        state: run?.state,
        reason: run?.reasonCode,
        plans: (await apiO(`/api/automations/plans${query}`)).plans?.map(
          (item) => ({
            id: item.plan.id,
            state: item.plan.state,
            next: item.plan.nextDueUnixMs,
            attention: item.plan.attentionReasonCode,
          }),
        ),
        now: Date.now(),
        runs: (await apiO(`/api/automations/plans/drv-acp/runs${query}`)).runs,
      },
    );

    // 3. 切到终端驱动：同一条操作被拒。
    await api(`/api/acp/nodes/${agyNode.id}/driver`, {
      method: "POST",
      body: { driver: "terminal" },
    }).catch(() => undefined);
    await waitFor(
      "agy 换成终端驱动",
      () =>
        lookup(
          "SELECT backend_kind FROM terminal_sessions WHERE owner_node_id = ? AND status = 'running'",
          agyNode.id,
        ).every((row) => row.backend_kind !== "acp"),
      { timeout: 30_000, interval: 500 },
    );
    const viaTerminal = await sendToAgy("驱动判能力：终端下投递");
    const refusedText = viaTerminal.stdout + viaTerminal.stderr;
    s.check(
      "终端驱动的 agy：canvas send 被能力门拒绝（DRIVE_DENIED / no_injection）",
      viaTerminal.code !== 0 &&
        /DRIVE_DENIED/.test(refusedText) &&
        /no_injection|没有画布注入/.test(refusedText),
      refusedText.slice(0, 300),
    );
    s.check(
      "终端驱动的 agy：target-channels 答 null",
      (await channels()) === null,
      { channel: await channels() },
    );
    const terminalPlan = await define("drv-terminal", "", Date.now() + 60_000);
    let rejected = false;
    try {
      await activate("drv-terminal", terminalPlan);
    } catch (error) {
      rejected = /unsupported|不受支持|用不了/.test(String(error.message));
    }
    s.check("终端驱动的 agy：激活计划被拒（目标不受支持）", rejected);
  } catch (error) {
    s.fail(error);
  } finally {
    s.finish();
  }
}
