import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type AgentFixture, agentFixture, callerFor } from "../agent/fixture";
import { freeLease } from "../drive/lease";
import { controlDispatcher, type ControlOutcome } from "./control";
import { loadNode } from "./nodes";
import { resetSendLimits } from "./send-limits";
import { SendPump } from "./send-pump";
import { byId } from "./send-queue";
import {
  SUBMIT_UNCONFIRMED,
  resetSubmitConfirms,
  submitConfirms,
  watchSubmit,
} from "./submit-confirm";

/**
 * 投递后的提交确认（契约 §131）：登记、确认、超时回执、不登记的几种情形。
 */

let fixture: AgentFixture;
let me: string;
let peer: string;
let peerSession: string;

async function send(
  extra: Record<string, unknown> = {},
): Promise<Record<string, unknown>> {
  const dispatcher = controlDispatcher();
  if (dispatcher === undefined) throw new Error("no dispatcher");
  const outcome: ControlOutcome = await dispatcher.dispatch(
    "send",
    callerFor(fixture, me),
    { to: peer, body: "做这件事", ...extra },
  );
  if (!outcome.ok) throw new Error(`refused: ${outcome.code}`);
  return outcome.body;
}

function setTarget(patch: Record<string, unknown> = {}): void {
  fixture.terminal.drive.set(peer, {
    nodeId: peer,
    sessionId: peerSession,
    state: "idle",
    stateSource: "hook",
    lease: freeLease(0),
    driveGeneration: 0,
    ...patch,
  } as never);
}

/** 时钟停在当前时刻之后 `afterMs` 的出队泵。 */
function pumpLater(afterMs: number): SendPump {
  const at = Date.now() + afterMs;
  return new SendPump(() => ({ ...fixture.collab, now: () => new Date(at) }));
}

function receipts(): { body: string }[] {
  return fixture.database
    .prepare(
      "SELECT body FROM agent_mailbox WHERE message_key LIKE 'receipt:%' AND target_node_id = ?",
    )
    .all(peer)
    .map((row) => row as { body: string });
}

function unconfirmedEvents(): Record<string, unknown>[] {
  return fixture.events
    .map((entry) => entry.event as unknown as Record<string, unknown>)
    .filter(
      (event) =>
        event.type === "agent.delivery" && event.outcome === "unconfirmed",
    );
}

beforeEach(() => {
  resetSendLimits();
  resetSubmitConfirms();
  fixture = agentFixture();
  me = fixture.agentNode("Caller");
  peer = fixture.agentNode("审查", "codex");
  peerSession = fixture.session(peer, "codex");
  fixture.link(me, peer);
  fixture.terminal.foreground = { command: "codex" };
  setTarget();
});

afterEach(() => {
  fixture.close();
  resetSendLimits();
  resetSubmitConfirms();
});

describe("submit confirmation", () => {
  it("registers after DELIVERED and clears when the target starts a turn", async () => {
    const body = await send();
    expect(body.outcome).toBe("delivered");
    expect(submitConfirms().size()).toBe(1);
    pumpLater(0).noteStatus(peer, "working");
    expect(submitConfirms().size()).toBe(0);
    expect(pumpLater(60_000).checkSubmits()).toBe(0);
    expect(receipts()).toHaveLength(0);
  });

  it("registers before the write, so a newTurn during the write counts", async () => {
    let seenDuringWrite = -1;
    Object.defineProperty(fixture.terminal, "submitError", {
      configurable: true,
      get: () => {
        seenDuringWrite = submitConfirms().size();
        return undefined;
      },
      set: () => undefined,
    });
    await send();
    expect(seenDuringWrite).toBe(1);
  });

  it("a failed write leaves nothing to confirm", async () => {
    fixture.terminal.submitError = new Error("pty closed");
    await send();
    expect(submitConfirms().size()).toBe(0);
  });

  it("clears on a hook newTurn without a status frame", async () => {
    await send();
    submitConfirms().confirm(peer);
    expect(pumpLater(60_000).checkSubmits()).toBe(0);
    expect(unconfirmedEvents()).toHaveLength(0);
  });

  it("writes one SUBMIT_UNCONFIRMED receipt after the deadline and never again", async () => {
    const body = await send();
    const id = String(body.id);
    const pump = pumpLater(60_000);
    expect(pumpLater(1_000).checkSubmits()).toBe(0);
    expect(pump.checkSubmits()).toBe(1);
    expect(pump.checkSubmits()).toBe(0);
    const rows = receipts();
    expect(rows).toHaveLength(0);
    // 回执写给发送方：署名是目标，收件人是发送方。
    const inbox = fixture.database
      .prepare(
        "SELECT body FROM agent_mailbox WHERE message_key = ? AND target_node_id = ?",
      )
      .all(`receipt:${id}`, me) as unknown as { body: string }[];
    expect(inbox).toHaveLength(1);
    expect(inbox[0]?.body).toContain(SUBMIT_UNCONFIRMED);
    expect(inbox[0]?.body).toContain("Check the target's terminal");
    const events = unconfirmedEvents();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      code: SUBMIT_UNCONFIRMED,
      sourceNodeId: me,
      targetNodeId: peer,
    });
    // 队列项仍是 DELIVERED，不重发。
    expect(byId(fixture.database, id)?.state).toBe("done");
  });

  it("a status frame after the deadline still reports, a late working does not resurrect", async () => {
    await send();
    const pump = pumpLater(60_000);
    pump.noteStatus(peer, "idle");
    expect(unconfirmedEvents()).toHaveLength(1);
    pump.noteStatus(peer, "working");
    expect(unconfirmedEvents()).toHaveLength(1);
  });

  it("skips --unverified deliveries", async () => {
    const bare = fixture.agentNode("Bare", null);
    const bareSession = fixture.session(bare, "");
    fixture.link(me, bare);
    fixture.terminal.drive.set(bare, {
      nodeId: bare,
      sessionId: bareSession,
      state: "idle",
      stateSource: "observed",
      lease: freeLease(0),
      driveGeneration: 0,
    } as never);
    fixture.terminal.activity.set(bareSession, {
      pending: false,
      lastInputAt: 0,
      lastOutputAt: 0,
    });
    const dispatcher = controlDispatcher();
    const outcome = await dispatcher!.dispatch("send", callerFor(fixture, me), {
      to: bare,
      body: "做",
      unverified: true,
    });
    expect(outcome.ok && outcome.body.outcome).toBe("delivered");
    expect(submitConfirms().size()).toBe(0);
    // 即便目标有提交信号，--unverified 也不登记。
    const codex = loadNode(fixture.database, peer);
    watchSubmit(
      fixture.collab,
      { id: "q2", targetNodeId: peer } as never,
      codex!,
      { unverified: true },
      Date.now(),
    );
    expect(submitConfirms().size()).toBe(0);
  });

  it("skips CLIs without a submit signal", () => {
    const agy = fixture.agentNode("agy", "agy");
    const node = loadNode(fixture.database, agy);
    if (node === undefined) throw new Error("no node");
    const item = byId(fixture.database, "none");
    expect(item).toBeUndefined();
    const queued = {
      id: "q1",
      targetNodeId: agy,
      workspaceId: fixture.workspaceId,
      body: "x",
    } as never;
    watchSubmit(fixture.collab, queued, node, {}, Date.now());
    expect(submitConfirms().size()).toBe(0);
    const codex = loadNode(fixture.database, peer);
    if (codex === undefined) throw new Error("no node");
    watchSubmit(fixture.collab, queued, codex, {}, Date.now());
    expect(submitConfirms().size()).toBe(1);
  });

  it("an empty table after a restart writes nothing", async () => {
    await send();
    resetSubmitConfirms();
    expect(pumpLater(60_000).checkSubmits()).toBe(0);
    expect(unconfirmedEvents()).toHaveLength(0);
  });
});
