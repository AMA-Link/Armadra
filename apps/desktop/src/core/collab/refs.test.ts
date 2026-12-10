import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type AgentFixture, agentFixture, callerFor } from "../agent/fixture";
import { freeLease } from "../drive/lease";
import { type ControlOutcome, controlDispatcher } from "./control";
import { checkRefs, tokensIn } from "./refs";
import { resetSendLimits } from "./send-limits";
import { resetInboxWake } from "./wake";
import { resetWaitTrackers } from "./control/wait";

/** 按编号引用（契约 §137）：编号、校验、许可、读取指针。 */

let fixture: AgentFixture;
let lead: string;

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

function refusal(outcome: ControlOutcome): { status: number; code: string } {
  if (outcome.ok) throw new Error("expected a refusal");
  return { status: outcome.status, code: outcome.code };
}

async function dispatch(taskId: string, owner = lead): Promise<string> {
  const body = ok(
    await run(owner, "open-agent", {
      agent: "codex",
      task: `do ${taskId}`,
      "task-id": taskId,
      name: `member ${taskId}`,
    }),
  );
  return (body.result as { id: string }).id;
}

/** 一个空闲、已连线的终端目标。 */
function idleTarget(nodeId: string): string {
  const session = fixture.session(nodeId, "codex");
  fixture.terminal.drive.set(nodeId, {
    nodeId,
    sessionId: session,
    state: "idle",
    stateSource: "hook",
    lease: freeLease(0),
    driveGeneration: 0,
  } as never);
  return session;
}

beforeEach(() => {
  resetSendLimits();
  resetInboxWake();
  resetWaitTrackers();
  fixture = agentFixture();
  lead = fixture.agentNode("lead", "ama");
});

afterEach(() => {
  fixture.close();
  resetSendLimits();
  resetInboxWake();
  resetWaitTrackers();
});

describe("the token lexer", () => {
  it("finds # words, not ones glued to a word", () => {
    expect(tokensIn("see #t7f3:r2, and #m412. not a#b #t7f3:r2")).toEqual([
      "t7f3:r2",
      "m412.",
    ]);
  });
});

describe("report numbers", () => {
  it("number each stored report per item and list them", async () => {
    const member = await dispatch("t1");
    const first = ok(
      await run(member, "report", { state: "progress", summary: "one" }),
    ).result as { ref: string };
    const second = ok(
      await run(member, "report", { state: "ready", summary: "two" }),
    ).result as { ref: string };
    expect(first.ref).toBe("t1:r1");
    expect(second.ref).toBe("t1:r2");
    const read = ok(await run(lead, "items", { id: "t1:r2" })).result as Record<
      string,
      unknown
    >;
    expect(read).toMatchObject({
      ref: "t1:r2",
      item: "t1",
      state: "ready",
      summary: "two",
    });
    // 别人的 / 不存在的同一个答复。
    const other = fixture.agentNode("other", "ama");
    expect(refusal(await run(other, "items", { id: "t1:r2" }))).toEqual({
      status: 404,
      code: "ref_not_found",
    });
    expect(refusal(await run(lead, "items", { id: "t1:r9" })).code).toBe(
      "ref_not_found",
    );
  });

  it("keeps at most 200 per item and keeps counting", async () => {
    const member = await dispatch("t2");
    for (let i = 0; i < 203; i += 1) {
      await run(member, "report", { state: "progress", summary: `s${i}` });
    }
    const count = fixture.database
      .prepare("SELECT COUNT(*) AS c FROM work_item_reports WHERE task_id = ?")
      .get("t2") as { c: number };
    expect(count.c).toBe(200);
    expect(refusal(await run(lead, "items", { id: "t2:r3" })).code).toBe(
      "ref_not_found",
    );
    expect(ok(await run(lead, "items", { id: "t2:r203" })).ok).toBe(true);
  });

  it("stores exactly one numbered row per accepted report", async () => {
    const member = await dispatch("t3");
    fixture.database
      .prepare(
        "UPDATE workflow_task_runs SET delivery_json = ? WHERE task_id = ?",
      )
      .run(null, "t3");
    await run(member, "report", { state: "progress", summary: "x" });
    const count = fixture.database
      .prepare(
        "SELECT COUNT(*) AS c FROM work_item_reports WHERE task_id = 't3'",
      )
      .get() as { c: number };
    expect(count.c).toBe(1);
  });

  it("numbers a handback as <item>:h", async () => {
    const member = await dispatch("t4");
    await run(member, "handback", { item: "t4", reason: "not mine" });
    const read = ok(await run(lead, "items", { id: "t4:h" })).result as Record<
      string,
      unknown
    >;
    expect(read).toMatchObject({ ref: "t4:h", reason: "not mine" });
  });
});

describe("checkRefs", () => {
  async function seed(): Promise<void> {
    const member = await dispatch("s1:t1");
    await run(member, "report", { state: "progress", summary: "x" });
  }
  const now = (): number => Math.floor(Date.now() / 1000);

  it("lets a bare #123 through as plain text", () => {
    const checked = checkRefs(
      fixture.database,
      lead,
      "fixes #123 today",
      [],
      now(),
    );
    expect(checked.refs).toEqual([]);
  });

  it("resolves items with colons and trailing punctuation", async () => {
    await seed();
    const body = "see #s1:t1. and #s1:t1:r1, also #s1:t1:";
    const checked = checkRefs(fixture.database, lead, body, [], now());
    expect(checked.refs).toEqual(["s1:t1", "s1:t1:r1"]);
  });

  it("refuses a typed ref that is missing or not visible", async () => {
    await seed();
    const other = fixture.agentNode("other", "ama");
    expect(() =>
      checkRefs(fixture.database, lead, "x #s1:t1:r7", [], now()),
    ).toThrowError(/ref_not_found|不存在/);
    expect(() =>
      checkRefs(fixture.database, other, "x #s1:t1:r1", [], now()),
    ).toThrowError(/不存在/);
    // 看不到的裸工作项 id 当普通文字。
    expect(
      checkRefs(fixture.database, other, "x #s1:t1", [], now()).refs,
    ).toEqual([]);
  });

  it("is strict about --ref and caps the total at 8", async () => {
    await seed();
    expect(() =>
      checkRefs(fixture.database, lead, "x", ["nope"], now()),
    ).toThrowError(/不存在/);
    const checked = checkRefs(
      fixture.database,
      lead,
      "x",
      ["#s1:t1:r1"],
      now(),
    );
    expect(checked.extra).toEqual(["s1:t1:r1"]);
    for (let i = 0; i < 9; i += 1) await dispatch(`c${i}`);
    const many = Array.from({ length: 9 }, (_, i) => `#c${i}`).join(" ");
    try {
      checkRefs(fixture.database, lead, many, [], now());
      throw new Error("should refuse");
    } catch (error) {
      expect((error as { code: string }).code).toBe("too_many_refs");
    }
  });
});

describe("messages passed on by number", () => {
  it("points at the message, never carries it, and permits one hop only", async () => {
    const coordinator = fixture.agentNode("coord", "codex");
    const author = fixture.agentNode("author", "codex");
    const reader = fixture.agentNode("reader", "codex");
    const stranger = fixture.agentNode("stranger", "codex");
    fixture.link(author, coordinator);
    fixture.link(coordinator, reader);
    fixture.link(reader, stranger);
    fixture.terminal.foreground = { command: "codex" };
    idleTarget(reader);
    idleTarget(stranger);

    const posted = ok(
      await run(author, "post", {
        to: coordinator,
        key: "k1",
        body: "SECRET-RESULT: all green",
      }),
    );
    const ref = posted.ref as string;
    expect(ref).toMatch(/^m\d+$/);

    const sent = ok(
      await run(coordinator, "send", {
        to: reader,
        body: `check #${ref} please`,
      }),
    );
    expect(sent.outcome).toBe("delivered");
    const written = fixture.terminal.submits[0]?.data ?? "";
    expect(written).toContain(
      `Refs (read on demand, do not ask the sender to paste): #${ref} → armadra-hook canvas inbox --id ${ref}`,
    );
    expect(written).not.toContain("SECRET-RESULT");
    // 库里存的仍是原文，指针不在里面。
    const stored = fixture.database
      .prepare("SELECT body FROM agent_send_queue WHERE target_node_id = ?")
      .get(reader) as { body: string };
    expect(stored.body).toBe(`check #${ref} please`);

    // 读者读到原文，且不确认。
    const read = ok(await run(reader, "inbox", { id: ref }));
    expect(read.body).toBe("SECRET-RESULT: all green");
    const pending = fixture.database
      .prepare("SELECT acknowledged_at FROM agent_mailbox WHERE sequence = ?")
      .get(Number(ref.slice(1))) as { acknowledged_at: number | null };
    expect(pending.acknowledged_at).toBeNull();

    // 许可不可再转：读者转交给别人被拒；没有许可的人读不到。
    expect(
      refusal(await run(reader, "send", { to: stranger, body: `see #${ref}` }))
        .code,
    ).toBe("ref_not_found");
    expect(refusal(await run(stranger, "inbox", { id: ref })).code).toBe(
      "ref_not_found",
    );
    // 协调者引用不属于自己的消息被拒。
    const foreign = ok(
      await run(reader, "post", { to: stranger, key: "k2", body: "private" }),
    ).ref as string;
    expect(
      refusal(
        await run(coordinator, "send", { to: reader, body: `#${foreign}` }),
      ).code,
    ).toBe("ref_not_found");
  });

  it("answers 410 once a granted message is gone", async () => {
    const author = fixture.agentNode("author", "codex");
    const reader = fixture.agentNode("reader", "codex");
    fixture.link(author, reader);
    const ref = ok(
      await run(author, "post", { to: reader, key: "k1", body: "hello" }),
    ).ref as string;
    fixture.database
      .prepare("INSERT INTO collab_ref_grants VALUES (?, ?, ?, ?, ?)")
      .run("m99999", reader, author, 1, 9_999_999_999);
    fixture.database.prepare("DELETE FROM agent_mailbox").run();
    expect(ref).toMatch(/^m/);
    const gone = refusal(await run(reader, "inbox", { id: "m99999" }));
    expect(gone).toEqual({ status: 410, code: "ref_gone" });
  });
});
