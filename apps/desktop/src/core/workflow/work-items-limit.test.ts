import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type AgentFixture, agentFixture, callerFor } from "../agent/fixture";
import { type ControlOutcome, controlDispatcher } from "../collab/control";
import { observe, resetWaitTrackers } from "../collab/control/wait";
import { composeCard, openEvents } from "../collab/router-events";
import { recordLimited } from "../collab/router-sources";
import { resetSendLimits } from "../collab/send-limits";
import { resetInboxWake } from "../collab/wake";
import { taskRowJson, taskRun } from "./task-runs";
import { type ItemStageFacts, itemStage } from "./work-items";

/** 额度与限流（契约 §134）在工作项阶段、`wait`、事件卡片与任务行上的样子。 */

const quiet: ItemStageFacts = {
  deliveryFailed: false,
  attention: false,
  report: null,
  runStatus: "running",
  queued: false,
  nodeIdle: false,
  unread: false,
};

describe("itemStage with a limit", () => {
  it("rule 4: a member stopped on a limit is person/blocked, whatever it last reported", () => {
    expect(itemStage({ ...quiet, limit: "quota" })).toBe("person/blocked");
    expect(itemStage({ ...quiet, report: "progress", limit: "auth" })).toBe(
      "person/blocked",
    );
    // The higher rules still win.
    expect(itemStage({ ...quiet, report: "ready", limit: "quota" })).toBe(
      "person/review",
    );
    expect(itemStage({ ...quiet, attention: true, limit: "quota" })).toBe(
      "person/answer",
    );
  });

  it("no limit, same answer as before", () => {
    expect(itemStage({ ...quiet, limit: null })).toBe("working");
    expect(itemStage(quiet)).toBe("working");
  });
});

let fixture: AgentFixture;
let lead: string;

function result(outcome: ControlOutcome): Record<string, unknown> {
  if (!outcome.ok) throw new Error(`refused: ${outcome.code}`);
  return outcome.body.result as Record<string, unknown>;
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

async function member(taskId: string): Promise<string> {
  const dispatcher = controlDispatcher();
  if (dispatcher === undefined) throw new Error("no dispatcher");
  const body = result(
    await dispatcher.dispatch("open-agent", callerFor(fixture, lead), {
      agent: "codex",
      task: "x",
      "task-id": taskId,
    }),
  );
  const id = body.id as string;
  fixture.session(id, "codex");
  fixture.database
    .prepare(
      "UPDATE agent_send_queue SET state = 'done' WHERE target_node_id = ?",
    )
    .run(id);
  fixture.database
    .prepare(
      "UPDATE agent_dependency_launches SET state = 'launched' WHERE node_id = ?",
    )
    .run(id);
  return id;
}

function limitRow(nodeId: string, reason: string): void {
  const now = new Date().toISOString();
  fixture.database
    .prepare(
      "INSERT INTO agent_status (node_id, workspace_id, agent_id, state, unread, verified, restored, " +
        "updated_at, last_event_at, errored, block_reason, block_source) " +
        "VALUES (?, ?, 'codex', 'blocked', 0, 1, 0, ?, ?, 1, ?, 'hook')",
    )
    .run(nodeId, fixture.workspaceId, now, now, reason);
}

describe("wait on a limit block", () => {
  it("answers blocked with the reason and no approval id", async () => {
    const node = await member("w:t1");
    limitRow(node, "rate_limited");
    const run = taskRun(fixture.database, "w:t1");
    if (run === undefined) throw new Error("no run");
    // The first look arms the baseline; the answer is `blocked` either way.
    const answer = observe(fixture.database, run, { post: 0, state: "" });
    expect(answer.status).toBe("blocked");
    expect(answer.reason).toBe("limit");
    expect(answer.blockReason).toBe("rate_limited");
    expect(answer.approvalId).toBeUndefined();
  });
});

describe("the task row and the card", () => {
  it("carries blockReason only when there is one", async () => {
    await member("r:t1");
    const run = taskRun(fixture.database, "r:t1");
    if (run === undefined) throw new Error("no run");
    expect(taskRowJson(run, "working").blockReason).toBeUndefined();
    expect("blockReason" in taskRowJson(run, "working")).toBe(false);
    expect(taskRowJson(run, "person/blocked", null, "quota").blockReason).toBe(
      "quota",
    );
  });

  it("recordLimited is idempotent for the same entry and the card explains it", async () => {
    const node = await member("c:t1");
    const limit = {
      coordinatorNodeId: lead,
      memberNodeId: node,
      taskId: "c:t1",
      reason: "auth" as const,
      basis: "blocked|t",
    };
    expect(recordLimited(fixture.collab, limit)).toBe(true);
    expect(recordLimited(fixture.collab, limit)).toBe(false);
    const events = openEvents(fixture.database, lead, 10).filter(
      (event) => event.kind === "limited",
    );
    expect(events).toHaveLength(1);
    expect(events[0]?.summary).toContain("未登录");
    expect(events[0]?.summary).toContain("canvas model --to <成员> --list");
    const card = composeCard(events, 1, ["「Atlas」可换：sonnet。"]);
    expect(card).toContain("limited 的行");
    expect(card).toContain("canvas model --to <成员> --model <模型>");
    expect(card).toContain("「Atlas」可换：sonnet。");
  });

  it("states the provider's reset time when it gave one", async () => {
    const node = await member("c:t2");
    recordLimited(fixture.collab, {
      coordinatorNodeId: lead,
      memberNodeId: node,
      taskId: "c:t2",
      reason: "quota",
      resetsAt: new Date(2026, 11, 10, 15, 30).toISOString(),
      basis: "blocked|t2",
    });
    const event = openEvents(fixture.database, lead, 10).find(
      (candidate) => candidate.kind === "limited",
    );
    expect(event?.summary).toContain("预计 15:30 恢复");
  });
});
