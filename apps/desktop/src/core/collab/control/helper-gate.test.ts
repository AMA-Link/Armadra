import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type AgentFixture,
  agentFixture,
  callerFor,
} from "../../agent/fixture";
import {
  taskRun,
  runningHelpersOf,
  finishTask,
} from "../../workflow/task-runs";
import { type ControlOutcome, controlDispatcher } from ".";
import { resetSendLimits } from "../send-limits";
import { resetInboxWake } from "../wake";
import { resetWaitTrackers } from "./wait";

/**
 * 成员加帮手（契约 §140，#1124）：`helpers` 三档、`helperGate` 的判定顺序、三个上限、
 * 权限模式不升级、`team` 被拒、`items` 看得到帮手行、`helpers_running`、连带停帮手。
 */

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
  if (!outcome.ok)
    throw new Error(`refused: ${outcome.code} ${outcome.message}`);
  return outcome.body.result as Record<string, unknown>;
}

function code(outcome: ControlOutcome): string {
  if (outcome.ok) throw new Error("expected a refusal");
  return outcome.code;
}

function setAgent(nodeId: string, patch: Record<string, unknown>): void {
  const row = fixture.database
    .prepare("SELECT data_json FROM nodes WHERE id = ?")
    .get(nodeId) as { data_json: string };
  const data = JSON.parse(row.data_json) as {
    agent?: Record<string, unknown>;
  };
  data.agent = { ...(data.agent ?? {}), ...patch };
  fixture.database
    .prepare("UPDATE nodes SET data_json = ? WHERE id = ?")
    .run(JSON.stringify(data), nodeId);
}

/** 协调者派一个成员；答成员的节点 id 与工作项 id。 */
async function dispatch(
  helpers?: string,
): Promise<{ node: string; item: string }> {
  const answer = ok(
    await run(lead, "open-agent", {
      agent: "claude",
      task: "do it",
      title: "member",
      "task-id": `m-${Math.random().toString(36).slice(2, 8)}`,
      ...(helpers === undefined ? {} : { helpers }),
    }),
  );
  return { node: answer.id as string, item: answer.taskRunId as string };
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

describe("--helpers on dispatch", () => {
  it("defaults to the node setting and records it on the member row", async () => {
    setAgent(lead, { helpers: "verifier" });
    const member = await dispatch();
    expect(taskRun(fixture.database, member.item)?.helpers).toBe("verifier");
    expect(taskRun(fixture.database, member.item)?.rootNodeId).toBe(lead);
  });

  it("can only lower the ceiling", async () => {
    setAgent(lead, { helpers: "verifier" });
    const refused = await run(lead, "open-agent", {
      agent: "claude",
      task: "x",
      helpers: "any",
    });
    expect(code(refused)).toBe("helpers_exceeds_setting");
    const lowered = await dispatch("off");
    expect(taskRun(fixture.database, lowered.item)?.helpers).toBe("off");
  });

  it("gives every --task a work item", async () => {
    const answer = ok(
      await run(lead, "open-agent", { agent: "claude", task: "no id" }),
    );
    expect(typeof answer.taskRunId).toBe("string");
  });
});

describe("a member adding a helper", () => {
  it("is refused with helpers_off when the task has none enabled", async () => {
    const member = await dispatch();
    const refused = await run(member.node, "open-agent", {
      agent: "claude",
      helper: "verifier",
      task: "check",
    });
    expect(code(refused)).toBe("helpers_off");
  });

  it("refuses a writer under verifier and a missing --helper", async () => {
    setAgent(lead, { helpers: "verifier" });
    const member = await dispatch();
    expect(
      code(
        await run(member.node, "open-agent", {
          agent: "claude",
          helper: "writer",
          task: "x",
        }),
      ),
    ).toBe("helper_kind_refused");
    expect(
      code(
        await run(member.node, "open-agent", { agent: "claude", task: "x" }),
      ),
    ).toBe("bad_request");
  });

  it("rejects --helper from a node that was not dispatched", async () => {
    const refused = await run(lead, "open-agent", {
      agent: "claude",
      helper: "verifier",
    });
    expect(code(refused)).toBe("bad_request");
  });

  it("adds a verifier as the member's own work item, up to three", async () => {
    setAgent(lead, { helpers: "any" });
    const member = await dispatch();
    const added: Record<string, unknown>[] = [];
    for (let index = 0; index < 3; index += 1) {
      added.push(
        ok(
          await run(member.node, "open-agent", {
            agent: "claude",
            helper: "verifier",
            task: `check ${index}`,
          }),
        ),
      );
    }
    const row = taskRun(fixture.database, added[0]?.taskRunId as string);
    expect(row).toMatchObject({
      coordinatorNodeId: member.node,
      helperRole: "verifier",
      parentTaskId: member.item,
      rootNodeId: lead,
      depth: 2,
      helpers: "off",
    });
    expect(row?.mandate?.scope.startsWith("helper:")).toBe(true);
    expect(
      code(
        await run(member.node, "open-agent", {
          agent: "claude",
          helper: "verifier",
          task: "one too many",
        }),
      ),
    ).toBe("helper_limit");
  });

  it("does not let a helper add a helper", async () => {
    setAgent(lead, { helpers: "any" });
    const member = await dispatch();
    const helper = ok(
      await run(member.node, "open-agent", {
        agent: "claude",
        helper: "verifier",
        task: "check",
      }),
    );
    expect(
      code(
        await run(helper.id as string, "open-agent", {
          agent: "claude",
          helper: "verifier",
          task: "deeper",
        }),
      ),
    ).toBe("helpers_off");
    // 即便账本里被改成可加，层级上限仍拦。
    fixture.database
      .prepare(
        "UPDATE workflow_task_runs SET helpers = 'any' WHERE task_id = ?",
      )
      .run(helper.taskRunId as string);
    expect(
      code(
        await run(helper.id as string, "open-agent", {
          agent: "claude",
          helper: "verifier",
          task: "deeper",
        }),
      ),
    ).toBe("helper_depth");
  });

  it("never widens the permission mode", async () => {
    setAgent(lead, { helpers: "any" });
    const member = await dispatch();
    setAgent(member.node, { permissionMode: "auto-edit" });
    expect(
      code(
        await run(member.node, "open-agent", {
          agent: "claude",
          helper: "verifier",
          task: "x",
          "permission-mode": "full-auto",
        }),
      ),
    ).toBe("permission_mode_escalation");
  });

  it("refuses team for a dispatched member", async () => {
    setAgent(lead, { helpers: "any" });
    const member = await dispatch();
    expect(
      code(await run(member.node, "team", { member: ["claude|a|do"] })),
    ).toBe("helpers_off");
  });

  it("caps the members of a run at twelve", async () => {
    setAgent(lead, { helpers: "any" });
    const member = await dispatch();
    for (let index = 0; index < 11; index += 1) {
      fixture.database
        .prepare(
          "INSERT INTO workflow_task_runs(task_id, coordinator_node_id, runner_id, node_id, status, started_at, root_node_id) " +
            "VALUES(?, ?, 'claude', ?, 'running', 1, ?)",
        )
        .run(`fill-${index}`, lead, `fill-node-${index}`, lead);
    }
    expect(
      code(
        await run(member.node, "open-agent", {
          agent: "claude",
          helper: "verifier",
          task: "x",
        }),
      ),
    ).toBe("run_member_limit");
  });
});

describe("helpers and the ledger", () => {
  it("lets the root coordinator see helper rows and blocks ready while they run", async () => {
    setAgent(lead, { helpers: "any" });
    const member = await dispatch();
    const helper = ok(
      await run(member.node, "open-agent", {
        agent: "claude",
        helper: "verifier",
        task: "check",
      }),
    );
    const listed = ok(await run(lead, "items", {}));
    const ids = (listed.items as { id: string }[]).map((item) => item.id);
    expect(ids).toContain(helper.taskRunId);
    const blocked = await run(member.node, "report", {
      state: "ready",
      summary: "done",
    });
    expect(code(blocked)).toBe("helpers_running");
    // blocked 不拦。
    expect(
      (await run(member.node, "report", { state: "blocked", summary: "wait" }))
        .ok,
    ).toBe(true);
  });

  it("refuses a writer where no worktree can be made, and degrades a verifier to plan", async () => {
    setAgent(lead, { helpers: "any" });
    const member = await dispatch();
    // 夹具目录不是 git 仓库。
    expect(
      code(
        await run(member.node, "open-agent", {
          agent: "claude",
          helper: "writer",
          task: "write",
        }),
      ),
    ).toBe("helper_worktree_unavailable");
    const verifier = ok(
      await run(member.node, "open-agent", {
        agent: "claude",
        helper: "verifier",
        task: "check",
      }),
    );
    const data = JSON.parse(
      (
        fixture.database
          .prepare("SELECT data_json FROM nodes WHERE id = ?")
          .get(verifier.id as string) as { data_json: string }
      ).data_json,
    ) as { agent: { permissionMode?: string } };
    expect(data.agent.permissionMode).toBe("plan");
    // opencode 没有计划模式：验证者没法保证只读。
    expect(
      code(
        await run(member.node, "open-agent", {
          agent: "opencode",
          helper: "verifier",
          task: "check",
        }),
      ),
    ).toBe("helper_readonly_unsupported");
  });

  it("cascades stopped to helpers in finishTask", async () => {
    setAgent(lead, { helpers: "any" });
    const member = await dispatch();
    const helper = ok(
      await run(member.node, "open-agent", {
        agent: "claude",
        helper: "verifier",
        task: "check",
      }),
    );
    expect(runningHelpersOf(fixture.database, member.node)).toHaveLength(1);
    finishTask(fixture.database, member.item, "done", { text: "x" }, 5);
    expect(runningHelpersOf(fixture.database, member.node)).toHaveLength(0);
    const stopped = taskRun(fixture.database, helper.taskRunId as string);
    expect(stopped?.status).toBe("stopped");
    expect(stopped?.result).toMatchObject({ result: "parent_ended" });
  });
});
