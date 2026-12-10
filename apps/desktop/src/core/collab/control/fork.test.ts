import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type AgentFixture,
  agentFixture,
  callerFor,
} from "../../agent/fixture";
import { type ControlOutcome, controlDispatcher } from ".";
import { resetSendLimits } from "../send-limits";
import { resetInboxWake } from "../wake";
import { resetWaitTrackers } from "./wait";

/** `open-agent --fork`（契约 §141）：原生分叉、四种回退原因、读不到源与互斥。 */

let fixture: AgentFixture;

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
  if (!outcome.ok)
    throw new Error(`refused: ${outcome.code} ${outcome.message}`);
  return outcome.body.result as Record<string, unknown>;
}

function setAgent(nodeId: string, patch: Record<string, unknown>): void {
  const row = fixture.database
    .prepare("SELECT data_json FROM nodes WHERE id = ?")
    .get(nodeId) as { data_json: string };
  const data = JSON.parse(row.data_json) as { agent?: Record<string, unknown> };
  data.agent = { ...(data.agent ?? {}), ...patch };
  fixture.database
    .prepare("UPDATE nodes SET data_json = ? WHERE id = ?")
    .run(JSON.stringify(data), nodeId);
}

function agentOf(nodeId: string): Record<string, unknown> {
  const row = fixture.database
    .prepare("SELECT data_json FROM nodes WHERE id = ?")
    .get(nodeId) as { data_json: string };
  return (JSON.parse(row.data_json) as { agent: Record<string, unknown> })
    .agent;
}

beforeEach(() => {
  resetSendLimits();
  resetInboxWake();
  resetWaitTrackers();
  fixture = agentFixture();
});

afterEach(() => {
  fixture.close();
  resetSendLimits();
  resetInboxWake();
  resetWaitTrackers();
});

describe("open-agent --fork", () => {
  it("forks natively: same CLI, a registered fork row and a reported session", async () => {
    const me = fixture.agentNode("me", "claude");
    setAgent(me, { sessionId: "sess-1" });
    const answer = ok(
      await run(me, "open-agent", { agent: "claude", fork: "self" }),
    );
    expect(answer.fork).toMatchObject({ mode: "native", mayLag: true });
    const agent = agentOf(answer.id as string);
    expect(agent.fork).toBe("sess-1");
    expect(agent.resume).toBeUndefined();
  });

  it("falls back to a cold start with a read pointer, and says why", async () => {
    const me = fixture.agentNode("me", "claude");
    setAgent(me, { sessionId: "sess-1" });
    const cases: [string, string][] = [
      ["codex", "cross_cli"],
      ["claude", "no_provider_session"],
    ];
    const fresh = fixture.agentNode("fresh", "claude");
    const opencode = fixture.agentNode("oc", "opencode");
    setAgent(opencode, { sessionId: "sess-2" });
    // 不同家
    const cross = ok(
      await run(me, "open-agent", { agent: cases[0]![0], fork: "self" }),
    );
    expect(cross.fork).toMatchObject({ mode: "handoff", reason: "cross_cli" });
    // 没报过会话 id
    const none = ok(
      await run(fresh, "open-agent", { agent: "claude", fork: "self" }),
    );
    expect(none.fork).toMatchObject({
      mode: "handoff",
      reason: "no_provider_session",
    });
    // 同一家但注册表没有分叉行
    const unsupported = ok(
      await run(opencode, "open-agent", { agent: "opencode", fork: "self" }),
    );
    expect(unsupported.fork).toMatchObject({
      mode: "handoff",
      reason: "fork_unsupported",
    });
    // 回退的节点没有 fork，第一条任务带读取指针（工作项也有）。
    expect(agentOf(cross.id as string).fork).toBeUndefined();
    const queued = fixture.database
      .prepare("SELECT body FROM agent_send_queue WHERE target_node_id = ?")
      .get(cross.id as string) as { body: string };
    expect(queued.body).toContain(`context transcript --node ${me}`);
    expect(typeof cross.taskRunId).toBe("string");
  });

  it("is refused when the source is not readable, and with --resume", async () => {
    const me = fixture.agentNode("me", "claude");
    const stranger = fixture.agentNode("stranger", "claude");
    const refused = await run(me, "open-agent", {
      agent: "claude",
      fork: stranger,
    });
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.code).toBe("fork_not_readable");
    // 连线了但对方只开放摘要。
    fixture.link(me, stranger);
    setAgent(stranger, { contextShare: "summary", sessionId: "s" });
    const summary = await run(me, "open-agent", {
      agent: "claude",
      fork: stranger,
    });
    if (!summary.ok) expect(summary.code).toBe("fork_not_readable");
    else throw new Error("expected refusal");
    const both = await run(me, "open-agent", {
      agent: "claude",
      fork: "self",
      resume: "x",
    });
    expect(both.ok).toBe(false);
  });

  it("forks from a linked node that shares its transcript", async () => {
    const me = fixture.agentNode("me", "claude");
    const other = fixture.agentNode("other", "claude");
    fixture.link(me, other);
    setAgent(other, { sessionId: "other-1" });
    const answer = ok(
      await run(me, "open-agent", { agent: "claude", fork: other }),
    );
    expect(answer.fork).toMatchObject({
      mode: "native",
      source: other,
      mayLag: false,
    });
    expect(agentOf(answer.id as string).fork).toBe("other-1");
  });
});
