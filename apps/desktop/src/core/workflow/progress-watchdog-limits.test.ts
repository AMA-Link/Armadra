import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type AgentFixture, agentFixture, callerFor } from "../agent/fixture";
import { setStallSource } from "../agent/stalled";
import { type ControlOutcome, controlDispatcher } from "../collab/control";
import { resetWaitTrackers } from "../collab/control/wait";
import { markCarded, openEvents } from "../collab/router-events";
import { recordAllWaiting, recordLimited } from "../collab/router-sources";
import { resetSendLimits } from "../collab/send-limits";
import { resetInboxWake } from "../collab/wake";
import { ProgressWatchdog, type WatchdogThresholds } from "./progress-watchdog";
import { recordReport } from "./work-items";

/**
 * 额度与限流、全员空等（契约 §133）：`limited` 事件只写一次，全员空等的六个条件
 * 各缺一个就不判、指纹去重、协调者醒来又睡下不重复。
 */

const MINUTE = 60_000;
const BASE = Date.now();

let fixture: AgentFixture;
let lead: string;
let clock: number;
let limits: WatchdogThresholds;
let waited: Set<string>;
let dog: ProgressWatchdog;

function result(outcome: ControlOutcome): Record<string, unknown> {
  if (!outcome.ok) throw new Error(`refused: ${outcome.code}`);
  return outcome.body.result as Record<string, unknown>;
}

async function dispatch(taskId: string): Promise<string> {
  const dispatcher = controlDispatcher();
  if (dispatcher === undefined) throw new Error("no dispatcher");
  const body = result(
    await dispatcher.dispatch("open-agent", callerFor(fixture, lead), {
      agent: "codex",
      task: `do ${taskId}`,
      "task-id": taskId,
    }),
  );
  const member = body.id as string;
  fixture.session(member, "codex");
  fixture.database
    .prepare("UPDATE workflow_task_runs SET started_at = ? WHERE task_id = ?")
    .run(clock - 60 * MINUTE, taskId);
  // The launch is over: a member that is still waiting for one is not idle.
  fixture.database
    .prepare(
      "UPDATE agent_dependency_launches SET state = 'launched' WHERE node_id = ?",
    )
    .run(member);
  fixture.database
    .prepare(
      "UPDATE agent_send_queue SET state = 'done', created_at = ? WHERE target_node_id = ?",
    )
    .run(Math.floor((clock - 60 * MINUTE) / 1000), member);
  return member;
}

function status(
  nodeId: string,
  state: string,
  minutesAgo: number,
  blockReason?: string,
): void {
  const at = new Date(clock - minutesAgo * MINUTE).toISOString();
  fixture.database
    .prepare(
      "INSERT INTO agent_status (node_id, workspace_id, agent_id, state, unread, verified, restored, " +
        "updated_at, last_event_at, block_reason, block_source) VALUES (?, ?, 'codex', ?, 0, 1, 0, ?, ?, ?, ?) " +
        "ON CONFLICT(node_id) DO UPDATE SET state = excluded.state, updated_at = excluded.updated_at, " +
        "last_event_at = excluded.last_event_at, block_reason = excluded.block_reason, " +
        "block_source = excluded.block_source",
    )
    .run(
      nodeId,
      fixture.workspaceId,
      state,
      at,
      at,
      blockReason ?? null,
      blockReason === undefined ? null : "hook",
    );
}

function ready(taskId: string, minutesAgo: number): void {
  recordReport(fixture.database, taskId, {
    state: "ready",
    summary: "done",
    attention: undefined,
    nowMs: clock - minutesAgo * MINUTE,
  });
}

function stalledEvents(): ReturnType<typeof openEvents> {
  return openEvents(fixture.database, lead, 50).filter(
    (event) => event.kind === "stalled" && event.id.startsWith("all-waiting:"),
  );
}

function limitedEvents(): ReturnType<typeof openEvents> {
  return openEvents(fixture.database, lead, 50).filter(
    (event) => event.kind === "limited",
  );
}

/** 两个成员都交了「待验收」，大家都歇了很久。 */
async function allWaiting(): Promise<string[]> {
  const members = [await dispatch("a:t1"), await dispatch("a:t2")];
  ready("a:t1", 20);
  ready("a:t2", 20);
  for (const member of members) status(member, "done", 20);
  status(lead, "done", 20);
  return members;
}

beforeEach(() => {
  resetSendLimits();
  resetInboxWake();
  resetWaitTrackers();
  fixture = agentFixture();
  lead = fixture.agentNode("lead", "ama");
  clock = BASE;
  limits = { stalledMs: 10 * MINUTE, needsHumanMs: 15 * MINUTE };
  waited = new Set();
  dog = new ProgressWatchdog({
    database: fixture.database,
    publish: () => fixture.collab.publish,
    thresholds: () => limits,
    lastOutputAt: () => undefined,
    running: () => true,
    wake: () => undefined,
    limited: (limit) => recordLimited(fixture.collab, limit),
    allWaiting: (event) => recordAllWaiting(fixture.collab, event),
    waited: (taskId) => waited.has(taskId),
    clock: () => clock,
  });
  setStallSource(dog);
});

afterEach(() => {
  setStallSource(undefined);
  fixture.close();
  resetSendLimits();
  resetInboxWake();
  resetWaitTrackers();
});

describe("all members waiting", () => {
  it("writes exactly one stalled event and marks the coordinator", async () => {
    await allWaiting();
    dog.scan();
    const events = stalledEvents();
    expect(events).toHaveLength(1);
    expect(events[0]?.itemId).toBeNull();
    expect(events[0]?.summary).toContain("2 个成员都在等你");
    expect(events[0]?.summary).toContain("待验收 2");
    // The mark rides the coordinator's status frame, and only while that
    // frame is still the one the verdict was made on.
    const frames = fixture.events
      .filter(({ event }) => event.type === "agent.status")
      .map(
        ({ event }) =>
          (
            event as unknown as {
              status: { nodeId?: string; stalled?: string };
            }
          ).status,
      );
    expect(
      frames.some(
        (frame) => frame.nodeId === lead && frame.stalled === "allWaiting",
      ),
    ).toBe(true);
    // A second pass with nothing changed writes nothing.
    dog.scan();
    dog.scan();
    expect(stalledEvents()).toHaveLength(1);
  });

  it("does not fire before the quiet period has passed", async () => {
    const members = await allWaiting();
    for (const member of members) status(member, "done", 5);
    status(lead, "done", 5);
    ready("a:t1", 5);
    ready("a:t2", 5);
    dog.scan();
    expect(stalledEvents()).toHaveLength(0);
    clock += 6 * MINUTE;
    dog.scan();
    expect(stalledEvents()).toHaveLength(1);
  });

  it("is off when watchdog.stalledMinutes is 0", async () => {
    await allWaiting();
    limits = { stalledMs: 0, needsHumanMs: 15 * MINUTE };
    dog.scan();
    expect(stalledEvents()).toHaveLength(0);
  });

  it("condition 2: a member that is working keeps it quiet", async () => {
    const members = await allWaiting();
    status(members[0] as string, "working", 0);
    dog.scan();
    expect(stalledEvents()).toHaveLength(0);
  });

  it("condition 3: an undelivered queue item keeps it quiet", async () => {
    const members = await allWaiting();
    fixture.database
      .prepare(
        "UPDATE agent_send_queue SET state = 'queued' WHERE target_node_id = ?",
      )
      .run(members[0] as string);
    dog.scan();
    expect(stalledEvents()).toHaveLength(0);
  });

  it("condition 3: a member waiting for its dependency launch keeps it quiet", async () => {
    const members = await allWaiting();
    fixture.database
      .prepare(
        "UPDATE agent_dependency_launches SET state = 'waiting' WHERE node_id = ?",
      )
      .run(members[0] as string);
    dog.scan();
    expect(stalledEvents()).toHaveLength(0);
  });

  it("condition 4: a working coordinator keeps it quiet", async () => {
    await allWaiting();
    status(lead, "working", 0);
    dog.scan();
    expect(stalledEvents()).toHaveLength(0);
  });

  it("condition 4: a wait long-poll hanging keeps it quiet", async () => {
    await allWaiting();
    waited.add("a:t1");
    dog.scan();
    expect(stalledEvents()).toHaveLength(0);
    waited.clear();
    dog.scan();
    expect(stalledEvents()).toHaveLength(1);
  });

  it("condition 5: an event that has not reached a card yet keeps it quiet", async () => {
    await allWaiting();
    fixture.database
      .prepare(
        "INSERT INTO router_events (id, coordinator_node_id, workspace_id, kind, item_id, source_node_id, summary, created_at, carded_at, acked_at) " +
          "VALUES ('x1', ?, ?, 'report', 'a:t1', NULL, 'x', ?, NULL, NULL)",
      )
      .run(lead, fixture.workspaceId, Math.floor(clock / 1000));
    dog.scan();
    expect(stalledEvents()).toHaveLength(0);
  });

  it("condition 1: no running task row, nothing to judge", () => {
    status(lead, "done", 30);
    dog.scan();
    expect(stalledEvents()).toHaveLength(0);
  });

  it("the coordinator waking and sleeping again does not repeat it", async () => {
    await allWaiting();
    dog.scan();
    // It wakes, works, goes back to sleep; the members have not changed.
    status(lead, "working", 0);
    dog.scan();
    clock += 11 * MINUTE;
    status(lead, "done", 11);
    dog.scan();
    expect(stalledEvents()).toHaveLength(1);
  });

  it("a member changing its report makes the next verdict a new one", async () => {
    await allWaiting();
    dog.scan();
    expect(stalledEvents()).toHaveLength(1);
    // The card carried it to the coordinator.
    markCarded(
      fixture.database,
      stalledEvents().map((event) => event.id),
      clock,
    );
    // t2 reports again (a different report time → a different fingerprint).
    clock += 30 * MINUTE;
    ready("a:t2", 25);
    dog.scan();
    expect(stalledEvents()).toHaveLength(2);
  });
});

describe("limited", () => {
  it("writes one limited event the first time a member's row carries a reason", async () => {
    const member = await dispatch("l:t1");
    status(member, "blocked", 0, "quota");
    dog.noteStatus(member);
    dog.noteStatus(member);
    dog.scan();
    const events = limitedEvents();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ itemId: "l:t1", sourceNodeId: member });
    expect(events[0]?.summary).toContain("额度用尽");
    expect(events[0]?.summary).toContain("不要重发任务");
  });

  it("the reason clearing and coming back is a new entry", async () => {
    const member = await dispatch("l:t2");
    status(member, "blocked", 5, "rate_limited");
    dog.noteStatus(member);
    status(member, "working", 4);
    dog.noteStatus(member);
    clock += MINUTE;
    status(member, "blocked", 0, "rate_limited");
    dog.noteStatus(member);
    expect(limitedEvents()).toHaveLength(2);
  });

  it("a node with no running task row has nobody to tell", () => {
    const loose = fixture.agentNode("loose", "codex");
    status(loose, "blocked", 0, "auth");
    dog.noteStatus(loose);
    expect(limitedEvents()).toHaveLength(0);
  });

  it("needsHuman on a limit block speaks of the quota problem", async () => {
    const member = await dispatch("l:t3");
    const wakes: { blockReason?: string }[] = [];
    const watching = new ProgressWatchdog({
      database: fixture.database,
      publish: () => fixture.collab.publish,
      thresholds: () => limits,
      lastOutputAt: () => undefined,
      running: () => true,
      wake: (wake) => {
        wakes.push(wake);
      },
      clock: () => clock,
    });
    status(member, "blocked", 20, "quota");
    watching.scan();
    expect(wakes[0]).toMatchObject({ blockReason: "quota" });
  });
});
