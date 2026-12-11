import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { type AgentFixture, agentFixture, callerFor } from "../agent/fixture";
import { resetHostPresence } from "../agent/host-presence";
import { applyHostStatus } from "../agent/host-status";
import { getAgentStatus } from "../agent/status";
import { linkNodes } from "../canvas/links.fixture";
import { freeLease } from "../drive/lease";
import { WorkerFleet, setWorkerFleet } from "../remote/fleet";
import { noteChildDone, resetChildDone } from "./child-done";
import { type ControlOutcome, controlDispatcher } from "./control";
import { resetWaitTrackers } from "./control/wait";
import { classifyEnd } from "./end-reason";
import { resetSendLimits } from "./send-limits";
import { SendPump } from "./send-pump";
import { pendingFor } from "./send-queue";
import { resetInboxWake } from "./wake";

/**
 * 主机离线语义（跨机器 W6，契约 §153，设计 §3.8）：
 * 离线期间 `send` 入队、TTL 到期回执 `host_offline`、`wait` 答 `hostOffline`、
 * 重连后出队且 `child-done` 只发一次。断线与重连用 `host.status` 的处理函数模拟。
 */

const HOST = `p-${"a".repeat(32)}`;
let fixture: AgentFixture;
let lead: string;
let worker: string;
let workerSession: string;
let frames: Record<string, unknown>[];
let freed: string[];

function onHost(nodeId: string): void {
  const row = fixture.database
    .prepare("SELECT data_json FROM nodes WHERE id = ?")
    .get(nodeId) as { data_json: string };
  const data = JSON.parse(row.data_json) as Record<string, unknown>;
  fixture.database
    .prepare("UPDATE nodes SET data_json = ? WHERE id = ?")
    .run(JSON.stringify({ ...data, host: { hostId: HOST } }), nodeId);
}

function link(online: boolean): number {
  return applyHostStatus(fixture.database, HOST, online, {
    emit: (_workspace, status) => frames.push(status),
    free: (nodeId) => freed.push(nodeId),
  });
}

function register(enabled = 1): void {
  fixture.database.exec("PRAGMA foreign_keys = OFF");
  fixture.database
    .prepare(
      "INSERT OR REPLACE INTO execution_links (host_id, source_id, enabled, added_at_ms) VALUES (?, ?, ?, 1)",
    )
    .run(HOST, "s".repeat(32), enabled);
}

function idle(nodeId: string, sessionId: string): void {
  fixture.terminal.drive.set(nodeId, {
    nodeId,
    sessionId,
    state: "idle",
    stateSource: "hook",
    lease: freeLease(0),
    driveGeneration: 0,
  } as never);
}

async function run(
  nodeId: string,
  verb: string,
  args: Record<string, unknown>,
): Promise<ControlOutcome> {
  const dispatcher = controlDispatcher();
  if (dispatcher === undefined) throw new Error("no dispatcher");
  return dispatcher.dispatch(verb, callerFor(fixture, nodeId), args);
}

function body(outcome: ControlOutcome): Record<string, unknown> {
  if (!outcome.ok) throw new Error(`refused ${outcome.code}`);
  return outcome.body.result as Record<string, unknown>;
}

beforeEach(() => {
  resetSendLimits();
  resetInboxWake();
  resetWaitTrackers();
  resetChildDone();
  resetHostPresence();
  setWorkerFleet(new WorkerFleet());
  frames = [];
  freed = [];
  fixture = agentFixture();
  lead = fixture.agentNode("lead", "ama");
  worker = fixture.agentNode("worker", "codex");
  workerSession = fixture.session(worker, "codex");
  fixture.terminal.foreground = { command: "codex" };
  fixture.link(lead, worker);
  idle(worker, workerSession);
  onHost(worker);
  register();
});

afterEach(() => {
  fixture.close();
  resetHostPresence();
  resetSendLimits();
  resetInboxWake();
});

describe("hostOffline 覆盖状态", () => {
  it("断线只加标记，状态保持最后一次上报；重连摘掉并各推一帧", () => {
    fixture.database
      .prepare(
        "INSERT INTO agent_status (node_id, workspace_id, agent_id, state, unread, verified, restored, updated_at) VALUES (?, ?, 'codex', 'working', 0, 1, 0, '2026-12-11T00:00:00Z')",
      )
      .run(worker, fixture.workspaceId);
    expect(link(false)).toBe(1);
    expect(getAgentStatus(fixture.database, worker)).toMatchObject({
      state: "working",
      hostOffline: true,
    });
    expect(frames).toHaveLength(1);
    expect(frames[0]).toMatchObject({ nodeId: worker, hostOffline: true });
    expect(link(false)).toBe(0);
    expect(link(true)).toBe(1);
    expect(getAgentStatus(fixture.database, worker)?.hostOffline).toBe(
      undefined,
    );
    expect(frames[1]?.hostOffline).toBe(undefined);
    expect(freed).toEqual([worker]);
  });

  it("本机与 SSH 主机的节点不受影响", () => {
    expect(
      applyHostStatus(fixture.database, "ssh-box", false, {
        emit: () => {},
        free: () => {},
      }),
    ).toBe(0);
  });
});

describe("离线期间 send", () => {
  it("入队不失败，回执原因 host_offline，不写进终端；重连后出队", async () => {
    link(false);
    const sent = await run(lead, "send", { to: worker, body: "干活" });
    const queued = sent.ok ? sent.body : undefined;
    expect(queued).toMatchObject({ outcome: "queued", reason: "host_offline" });
    expect(fixture.terminal.submits).toHaveLength(0);

    link(true);
    const pump = new SendPump(() => fixture.collab);
    await pump.drain(worker);
    await vi.waitFor(() => expect(fixture.terminal.submits).toHaveLength(1));
    expect(fixture.terminal.submits[0]?.data).toContain("干活");
    expect(pendingFor(fixture.database, worker, 0)).toHaveLength(0);
  });

  it("--no-queue 当场拒绝 host_offline", async () => {
    link(false);
    const outcome = await run(lead, "send", {
      to: worker,
      body: "x",
      "no-queue": true,
    });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.code).toBe("host_offline");
  });

  it("TTL 到期：排队原因从忙改成 host_offline，回执写在发送方收件箱", async () => {
    fixture.terminal.drive.set(worker, {
      nodeId: worker,
      sessionId: workerSession,
      state: "busy",
      stateSource: "hook",
      lease: freeLease(0),
      driveGeneration: 0,
    } as never);
    await run(lead, "send", { to: worker, body: "排着" });
    expect(pendingFor(fixture.database, worker, 0)[0]?.lastReason).toBe(
      "TARGET_BUSY",
    );
    link(false);
    fixture.database
      .prepare("UPDATE agent_send_queue SET expires_at = 1")
      .run();
    const pump = new SendPump(() => fixture.collab);
    pump.sweep();
    const receipt = fixture.database
      .prepare(
        "SELECT body FROM agent_mailbox WHERE message_key LIKE 'receipt:%'",
      )
      .get() as { body: string } | undefined;
    expect(receipt?.body).toContain("host_offline");
    expect(receipt?.body).toContain("已过期");
  });
});

describe("wait 答 hostOffline", () => {
  async function task(id: string): Promise<void> {
    const opened = body(
      await run(lead, "open-agent", {
        agent: "codex",
        task: "do it",
        "task-id": id,
        name: id,
      }),
    );
    onHost(opened.id as string);
    fixture.database
      .prepare("UPDATE agent_send_queue SET state = 'done'")
      .run();
    fixture.database
      .prepare("UPDATE workflow_task_runs SET node_id = ? WHERE task_id = ?")
      .run(worker, id);
  }

  it("暂时离线：到点答 hostOffline（不是 failed），permanent 为假", async () => {
    await task("t1");
    link(false);
    const answer = body(await run(lead, "wait", { task: "t1", timeout: "0" }));
    expect(answer).toMatchObject({
      status: "hostOffline",
      reason: "host_offline",
      hostOffline: { hostId: HOST, permanent: false },
    });
  });

  it("永久离线：登记被删、开关关了、对端拒绝，都带明确原因", async () => {
    await task("t2");
    link(false);
    fixture.database.prepare("DELETE FROM execution_links").run();
    let answer = body(await run(lead, "wait", { task: "t2", timeout: "0" }));
    expect(answer.hostOffline).toMatchObject({
      permanent: true,
      cause: "removed",
    });
    register(0);
    answer = body(await run(lead, "wait", { task: "t2", timeout: "0" }));
    expect(answer.hostOffline).toMatchObject({ cause: "disabled" });
    register(1);
    const fleet = new WorkerFleet();
    fleet.failed(HOST, "host_forbidden");
    setWorkerFleet(fleet);
    answer = body(await run(lead, "wait", { task: "t2", timeout: "0" }));
    expect(answer.hostOffline).toMatchObject({
      permanent: true,
      cause: "host_forbidden",
    });
  });

  it("回来了就照常答 running", async () => {
    await task("t3");
    link(false);
    link(true);
    const answer = body(await run(lead, "wait", { task: "t3", timeout: "0" }));
    expect(answer.status).not.toBe("hostOffline");
  });
});

describe("重连后 child-done 只发一次", () => {
  it("上级离线时回流排着，重连出队一次；同一轮再报 done 不重复", async () => {
    const main = fixture.agentNode("Planner", "codex");
    const mainSession = fixture.session(main, "codex");
    linkNodes(fixture.database, main, worker, "supervises");
    idle(main, mainSession);
    onHost(main);
    link(false);
    const pump = new SendPump(() => fixture.collab);
    pump.noteStatus(worker, "working");
    pump.noteStatus(worker, "done");
    await pump.drain(main);
    expect(fixture.terminal.submits).toHaveLength(0);
    expect(pendingFor(fixture.database, main, 0)).toHaveLength(1);

    link(true);
    await pump.drain(main);
    await vi.waitFor(() => expect(fixture.terminal.submits).toHaveLength(1));
    // 重连对账可能又推一帧 done：这一轮已经回流过，不再有第二条。
    expect(noteChildDone(fixture.collab, worker, "done").queued).toEqual([]);
    await pump.drain(main);
    expect(fixture.terminal.submits).toHaveLength(1);
  });
});

describe("host_lost", () => {
  it("目标机上没有会话：结束方式 host_lost，不是 exited", () => {
    expect(
      classifyEnd({
        status: "failed",
        reported: false,
        agent: { endedBy: "terminated", hostLost: true },
      }),
    ).toBe("host_lost");
    expect(
      classifyEnd({
        status: "failed",
        reported: false,
        agent: { endedBy: "terminated" },
      }),
    ).toBe("exited");
  });
});
