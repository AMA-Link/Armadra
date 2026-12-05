import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type AgentFixture,
  agentFixture,
  callerFor,
} from "../../agent/fixture";
import { linkNodes } from "../../canvas/links.fixture";
import { freeLease } from "../../drive/lease";
import { controlDispatcher, type ControlOutcome } from "./index";
import { SendPump } from "../send-pump";
import { resetSendLimits } from "../send-limits";
import { pendingFor } from "../send-queue";
import { resetInboxWake } from "../wake";

/** `ask` / `reply`（Armadra#1091）。 */

let fixture: AgentFixture;
let boss: string;
let worker: string;
let bossSession: string;
let workerSession: string;

async function run(
  nodeId: string,
  verb: string,
  args: Record<string, unknown> = {},
): Promise<ControlOutcome> {
  const dispatcher = controlDispatcher();
  if (dispatcher === undefined) throw new Error("no dispatcher");
  return dispatcher.dispatch(verb, callerFor(fixture, nodeId), args);
}

function ok(outcome: ControlOutcome): Record<string, unknown> {
  if (!outcome.ok) {
    throw new Error(`refused: ${outcome.code} ${outcome.message}`);
  }
  return outcome.body;
}

function state(nodeId: string, sessionId: string, value: string): void {
  fixture.terminal.drive.set(nodeId, {
    nodeId,
    sessionId,
    state: value,
    stateSource: "hook",
    lease: freeLease(0),
    driveGeneration: 0,
  } as never);
}

function open(): number {
  return Number(
    (
      fixture.database
        .prepare(
          "SELECT COUNT(*) AS n FROM agent_mailbox WHERE message_key LIKE 'ask:%' AND acknowledged_at IS NULL",
        )
        .get() as { n: number }
    ).n,
  );
}

beforeEach(() => {
  resetSendLimits();
  resetInboxWake();
  fixture = agentFixture();
  boss = fixture.agentNode("Boss", "codex");
  worker = fixture.agentNode("Worker", "codex");
  fixture.name(boss, "boss");
  fixture.name(worker, "worker");
  bossSession = fixture.session(boss, "codex");
  workerSession = fixture.session(worker, "codex");
  linkNodes(fixture.database, boss, worker, "supervises");
  fixture.terminal.foreground = { command: "codex" };
  fixture.terminal.capture = "› Ask Codex to do anything\n\n  ? for shortcuts";
  state(boss, bossSession, "idle");
  state(worker, workerSession, "idle");
});

afterEach(() => {
  fixture.close();
  resetSendLimits();
  resetInboxWake();
});

describe("ask", () => {
  it("沿主连线把问题投给上级，记一行开着的问题，收件箱里看不见", async () => {
    const body = ok(await run(worker, "ask", { question: "要兼容 v1 吗？" }));
    expect(body.outcome).toBe("delivered");
    expect(body.to).toBe(boss);
    const written = fixture.terminal.submits[0]?.data ?? "";
    expect(written).toContain("from: worker");
    expect(written).toContain("via: ask");
    expect(written).toContain("Question from worker");
    expect(written).toContain("要兼容 v1 吗？");
    expect(written).toContain(`reply --ask ${body.askId as string}`);
    expect(open()).toBe(1);
    const inbox = ok(await run(worker, "inbox", {}));
    expect(inbox.messages).toEqual([]);
  });

  it("没有上级就拒绝，并指向 report --human-action", async () => {
    const lone = fixture.agentNode("Lone", "codex");
    const refused = await run(lone, "ask", { question: "怎么办" });
    expect(refused.ok).toBe(false);
    expect(refused.ok === false && refused.code).toBe("NO_SUPERVISOR");
    expect(refused.ok === false && refused.message).toContain("--human-action");
    expect(open()).toBe(0);
  });

  it("上级在忙：排队，空闲后投出", async () => {
    state(boss, bossSession, "busy");
    const body = ok(await run(worker, "ask", { question: "接口名？" }));
    expect(body.outcome).toBe("queued");
    expect(pendingFor(fixture.database, boss, 0)[0]?.origin).toBe("ask");
    state(boss, bossSession, "idle");
    await new SendPump(() => fixture.collab).drain(boss);
    expect(fixture.terminal.submits).toHaveLength(1);
    expect(fixture.terminal.submits[0]?.data).toContain("接口名？");
  });

  it("空问题与超长问题被拒绝，同时最多四个未答的问题", async () => {
    expect((await run(worker, "ask", {})).ok).toBe(false);
    const long = await run(worker, "ask", { question: "x".repeat(2_001) });
    expect(long.ok === false && long.code).toBe("BODY_TOO_LONG");
    for (let i = 0; i < 4; i += 1) {
      state(boss, bossSession, "busy");
      ok(await run(worker, "ask", { question: `问题 ${i}` }));
    }
    const fifth = await run(worker, "ask", { question: "第五个" });
    expect(fifth.ok === false && fifth.code).toBe("ASK_LIMIT");
  });
});

describe("reply", () => {
  it("上级回答：标记已答，投回 worker，不会被当成环", async () => {
    const asked = ok(await run(worker, "ask", { question: "要兼容 v1 吗？" }));
    const askId = asked.askId as string;
    fixture.terminal.submits.length = 0;
    const body = ok(
      await run(boss, "reply", { ask: askId, body: "兼容，保留 v1 字段" }),
    );
    expect(body.outcome).toBe("delivered");
    expect(body.to).toBe(worker);
    const written = fixture.terminal.submits[0]?.data ?? "";
    expect(written).toContain("from: boss");
    expect(written).toContain("via: ask-reply");
    expect(written).toContain("兼容，保留 v1 字段");
    expect(written).toContain(`ask ${askId}`);
    expect(open()).toBe(0);
  });

  it("同一个问题只能回答一次", async () => {
    const askId = ok(await run(worker, "ask", { question: "问" }))
      .askId as string;
    ok(await run(boss, "reply", { ask: askId, body: "答" }));
    const again = await run(boss, "reply", { ask: askId, body: "再答" });
    expect(again.ok === false && again.code).toBe("ASK_ANSWERED");
  });

  it("不是它的上级就当作没有这个问题", async () => {
    const stranger = fixture.agentNode("Stranger", "codex");
    linkNodes(fixture.database, stranger, worker);
    const askId = ok(await run(worker, "ask", { question: "问" }))
      .askId as string;
    const refused = await run(stranger, "reply", { ask: askId, body: "答" });
    expect(refused.ok === false && refused.code).toBe("ASK_NOT_FOUND");
    expect(open()).toBe(1);
    const missing = await run(boss, "reply", { ask: "nope", body: "答" });
    expect(missing.ok === false && missing.code).toBe("ASK_NOT_FOUND");
  });

  it("worker 忙：回答排队，空闲后投出，与唤醒模式无关", async () => {
    const askId = ok(await run(worker, "ask", { question: "问" }))
      .askId as string;
    state(worker, workerSession, "busy");
    const body = ok(await run(boss, "reply", { ask: askId, body: "答" }));
    expect(body.outcome).toBe("queued");
    expect(pendingFor(fixture.database, worker, 0)[0]?.origin).toBe(
      "ask-reply",
    );
    state(worker, workerSession, "idle");
    fixture.terminal.submits.length = 0;
    await new SendPump(() => fixture.collab).drain(worker);
    expect(fixture.terminal.submits[0]?.data).toContain("答");
  });
});
