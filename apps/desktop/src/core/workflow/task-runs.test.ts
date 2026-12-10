import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type AgentFixture, agentFixture } from "../agent/fixture";
import { bindThread } from "./threads";
import {
  MAX_MODEL_CHANGES,
  finishTask,
  modelChangesOf,
  rebindTask,
  recordTaskStart,
  recordModelChange,
  reopenRound,
  reopenTask,
  runItems,
  taskPrompt,
  taskRowJson,
  taskRun,
  taskRunJson,
  taskRunsFor,
  threadsOf,
} from "./task-runs";

/** `workflow_task_runs` 的存取：`task_id` 幂等，结束只结束一次。 */

let fixture: AgentFixture;

beforeEach(() => {
  fixture = agentFixture();
});

afterEach(() => {
  fixture.close();
});

describe("task runs", () => {
  it("is idempotent on taskId and finishes once", () => {
    const first = recordTaskStart(fixture.database, {
      taskId: "t1",
      coordinatorNodeId: "lead",
      runnerId: "codex",
      nodeId: "n1",
      now: 1_000,
    });
    expect(first.inserted).toBe(true);
    const retry = recordTaskStart(fixture.database, {
      taskId: "t1",
      coordinatorNodeId: "lead",
      runnerId: "codex",
      nodeId: "n2",
      now: 2_000,
    });
    expect(retry).toMatchObject({ inserted: false, run: { nodeId: "n1" } });

    rebindTask(fixture.database, "t1", "n2", 3_000);
    expect(taskRun(fixture.database, "t1")).toMatchObject({
      nodeId: "n2",
      status: "running",
      startedAt: 3_000,
    });

    expect(
      finishTask(fixture.database, "t1", "done", { text: "ok" }, 4_000),
    ).toBe(true);
    expect(finishTask(fixture.database, "t1", "failed", null, 5_000)).toBe(
      false,
    );
    const run = taskRun(fixture.database, "t1");
    expect(run).toMatchObject({ status: "done", result: { text: "ok" } });
    expect(taskRunJson(run!)).toMatchObject({
      taskId: "t1",
      status: "done",
      endedAt: new Date(4_000).toISOString(),
    });
    expect(taskRunsFor(fixture.database, "lead")).toHaveLength(1);
    expect(taskRunsFor(fixture.database, "other")).toHaveLength(0);
  });

  it("keeps the task text through finish, rebind and reopen", () => {
    recordTaskStart(fixture.database, {
      taskId: "t2",
      coordinatorNodeId: "lead",
      runnerId: "claude",
      nodeId: "n1",
      now: 1_000,
      task: "审查 src/x",
    });
    expect(reopenTask(fixture.database, "t2", 1_500)).toBe(false);
    finishTask(
      fixture.database,
      "t2",
      "failed",
      { reason: "turnFailed" },
      2_000,
    );
    let run = taskRun(fixture.database, "t2")!;
    expect(run.result).toEqual({ reason: "turnFailed", task: "审查 src/x" });
    expect(taskRowJson(run, "working")).toMatchObject({
      status: "failed",
      reason: "turnFailed",
      retryable: true,
    });
    expect(reopenTask(fixture.database, "t2", 3_000)).toBe(true);
    run = taskRun(fixture.database, "t2")!;
    expect(run).toMatchObject({
      status: "running",
      startedAt: 3_000,
      endedAt: null,
    });
    expect(taskPrompt(run)).toBe("审查 src/x");
    rebindTask(fixture.database, "t2", "n3", 4_000);
    expect(taskPrompt(taskRun(fixture.database, "t2")!)).toBe("审查 src/x");
    finishTask(fixture.database, "t2", "done", null, 5_000);
    expect(taskRun(fixture.database, "t2")!.result).toEqual({
      task: "审查 src/x",
    });
    expect(taskRowJson(taskRun(fixture.database, "t2")!, "idle")).toMatchObject(
      {
        retryable: false,
        reason: null,
      },
    );
  });
});

describe("task row", () => {
  it("lists the bound pulls without the bind time", () => {
    recordTaskStart(fixture.database, {
      taskId: "t9",
      coordinatorNodeId: "lead",
      runnerId: "codex",
      nodeId: "n9",
      now: 1_000,
    });
    expect(
      taskRowJson(taskRun(fixture.database, "t9")!, "working").pulls,
    ).toEqual([]);
    bindThread(
      fixture.database,
      "t9",
      {
        kind: "pull",
        repo: "github.com/acme/app",
        number: 12,
        own: true,
        url: "https://github.com/acme/app/pull/12",
      },
      5_000,
    );
    expect(
      taskRowJson(taskRun(fixture.database, "t9")!, "working").pulls,
    ).toEqual([
      {
        repo: "github.com/acme/app",
        number: 12,
        own: true,
        url: "https://github.com/acme/app/pull/12",
      },
    ]);
    // 绑定的 issue 不进 `pulls`。
    bindThread(
      fixture.database,
      "t9",
      {
        kind: "issue",
        repo: "github.com/acme/app",
        number: 3,
        own: false,
        url: "https://github.com/acme/app/issues/3",
      },
      6_000,
    );
    expect(
      taskRowJson(taskRun(fixture.database, "t9")!, "working").pulls,
    ).toHaveLength(1);
  });
});

describe("threadsOf", () => {
  it("keeps pull and issue threads and drops unknown kinds", () => {
    expect(
      threadsOf(
        JSON.stringify([
          {
            kind: "pull",
            repo: "h/o/r",
            number: 1,
            own: true,
            url: "",
            boundAt: 1,
          },
          {
            kind: "issue",
            repo: "h/o/r",
            number: 2,
            own: true,
            url: "u",
            boundAt: 2,
          },
          { kind: "discussion", repo: "h/o/r", number: 3 },
          { kind: "issue", repo: "", number: 4 },
        ]),
      ),
    ).toEqual([
      {
        kind: "pull",
        repo: "h/o/r",
        number: 1,
        own: true,
        url: "",
        boundAt: 1,
      },
      {
        kind: "issue",
        repo: "h/o/r",
        number: 2,
        own: false,
        url: "u",
        boundAt: 2,
      },
    ]);
  });
});

describe("mandate", () => {
  it("defaults to asked / dispatch and takes a rule mandate when given", () => {
    const asked = recordTaskStart(fixture.database, {
      taskId: "m1",
      coordinatorNodeId: "lead",
      runnerId: "codex",
      nodeId: "n1",
      now: 1_000,
    }).run;
    expect(asked.mandate).toEqual({
      by: "lead",
      basis: "asked",
      scope: "dispatch",
      at: new Date(1_000).toISOString(),
    });
    const rule = recordTaskStart(fixture.database, {
      taskId: "m2",
      coordinatorNodeId: "lead",
      runnerId: "codex",
      nodeId: "n2",
      now: 2_000,
      mandate: { by: "lead", basis: "rule", scope: "intake:s1:abc:alice" },
    }).run;
    expect(rule.mandate).toEqual({
      by: "lead",
      basis: "rule",
      scope: "intake:s1:abc:alice",
      at: new Date(2_000).toISOString(),
    });
  });
});

describe("delivery columns (migration 0075)", () => {
  const expectation = {
    commit: true,
    files: ["a.md"],
    note: false,
    owns: ["src/a/**"],
    access: "write" as const,
    cwd: "/w/.worktrees/x",
    baseline: "a".repeat(40),
    branch: "armadra/x",
    worktree: { relative: ".worktrees/x", own: true, carried: true },
  };
  const delivery = {
    accepted: false,
    at: "2026-01-01T00:00:00.000Z",
    via: "report" as const,
    headOid: null,
    attempts: 1,
    checks: [],
    warnings: [],
  };

  it("stores the run and expectations at dispatch and reads them back", () => {
    recordTaskStart(fixture.database, {
      taskId: "d1",
      coordinatorNodeId: "lead",
      runnerId: "codex",
      nodeId: "n1",
      now: 1_000,
      runId: "run-1",
      expect: expectation,
    });
    recordTaskStart(fixture.database, {
      taskId: "d2",
      coordinatorNodeId: "lead",
      runnerId: "codex",
      nodeId: "n2",
      now: 2_000,
    });
    const run = taskRun(fixture.database, "d1")!;
    expect(run).toMatchObject({ runId: "run-1", expect: expectation });
    expect(run.delivery).toBeNull();
    expect(taskRun(fixture.database, "d2")).toMatchObject({
      runId: null,
      expect: null,
      delivery: null,
    });
    expect(runItems(fixture.database, "run-1").map((r) => r.taskId)).toEqual([
      "d1",
    ]);
    expect(runItems(fixture.database, "run-1", true)).toHaveLength(1);
    finishTask(fixture.database, "d1", "done", null, 3_000);
    expect(runItems(fixture.database, "run-1", true)).toHaveLength(0);
    expect(taskRowJson(run, "working")).toMatchObject({
      runId: "run-1",
      expect: expectation,
      delivery: null,
    });
  });

  it("clears the delivery result on retry but keeps the declaration", () => {
    recordTaskStart(fixture.database, {
      taskId: "d3",
      coordinatorNodeId: "lead",
      runnerId: "codex",
      nodeId: "n1",
      now: 1_000,
      task: "x",
      runId: "run-2",
      expect: expectation,
    });
    const write = (): void => {
      fixture.database
        .prepare(
          "UPDATE workflow_task_runs SET delivery_json = ? WHERE task_id = 'd3'",
        )
        .run(JSON.stringify(delivery));
    };
    write();
    expect(taskRun(fixture.database, "d3")!.delivery).toMatchObject({
      attempts: 1,
    });
    finishTask(fixture.database, "d3", "failed", { reason: "x" }, 2_000);
    expect(reopenTask(fixture.database, "d3", 3_000)).toBe(true);
    expect(taskRun(fixture.database, "d3")).toMatchObject({
      delivery: null,
      runId: "run-2",
      expect: expectation,
    });
    write();
    rebindTask(fixture.database, "d3", "n9", 4_000);
    expect(taskRun(fixture.database, "d3")).toMatchObject({
      delivery: null,
      expect: expectation,
    });
  });

  it("restarts a done item with its declaration and history, whatever state it was in", () => {
    recordTaskStart(fixture.database, {
      taskId: "wf-r-a",
      coordinatorNodeId: "anchor",
      runnerId: "workflow",
      nodeId: "n1",
      now: 1_000,
      runId: "wf-r",
      expect: expectation,
    });
    fixture.database
      .prepare(
        "UPDATE workflow_task_runs SET delivery_json = ?, report_json = ?, attention_json = ?, reports_json = ? WHERE task_id = 'wf-r-a'",
      )
      .run(
        JSON.stringify(delivery),
        JSON.stringify({ state: "ready", summary: "s", at: "t" }),
        JSON.stringify({ question: "q", raisedAt: "t" }),
        JSON.stringify([{ state: "ready", summary: "s", at: "t" }]),
      );
    finishTask(fixture.database, "wf-r-a", "done", { text: null }, 2_000);
    expect(reopenRound(fixture.database, "wf-r-a", 3_000)).toBe(true);
    const row = taskRun(fixture.database, "wf-r-a")!;
    expect(row).toMatchObject({
      status: "running",
      startedAt: 3_000,
      endedAt: null,
      delivery: null,
      report: null,
      attention: null,
      runId: "wf-r",
      expect: expectation,
    });
    expect(row.reports).toHaveLength(1);
    expect(reopenRound(fixture.database, "missing", 1)).toBe(false);
  });
});

describe("model changes (migration 0077)", () => {
  const start = () =>
    recordTaskStart(fixture.database, {
      taskId: "m1",
      coordinatorNodeId: "lead",
      runnerId: "codex",
      nodeId: "n1",
      now: 1_000,
    });

  it("starts empty, appends in order and keeps the newest ten", () => {
    start();
    expect(taskRun(fixture.database, "m1")?.modelChanges).toEqual([]);
    for (let index = 0; index < MAX_MODEL_CHANGES + 2; index += 1) {
      recordModelChange(fixture.database, "m1", {
        by: index % 2 === 0 ? "lead" : "person",
        from: `m${index}`,
        to: `m${index + 1}`,
        reason: index === 0 ? "quota" : null,
        at: new Date(1_000 + index).toISOString(),
      });
    }
    const changes = taskRun(fixture.database, "m1")?.modelChanges ?? [];
    expect(changes).toHaveLength(MAX_MODEL_CHANGES);
    expect(changes[0]).toMatchObject({ from: "m2", to: "m3" });
    expect(changes.at(-1)).toMatchObject({ to: `m${MAX_MODEL_CHANGES + 2}` });
  });

  it("ignores a missing item and drops malformed elements", () => {
    expect(() =>
      recordModelChange(fixture.database, "nope", {
        by: "person",
        from: null,
        to: "x",
        reason: null,
        at: "t",
      }),
    ).not.toThrow();
    expect(modelChangesOf("not json")).toEqual([]);
    expect(
      modelChangesOf(
        JSON.stringify([{ by: "p", to: "x", at: "t" }, { to: "y" }, 3]),
      ),
    ).toEqual([{ by: "p", from: null, to: "x", reason: null, at: "t" }]);
  });

  it("shows up in the task row only once something changed", () => {
    const run = start().run;
    expect(taskRowJson(run, "working")).not.toHaveProperty("modelChanges");
    recordModelChange(fixture.database, "m1", {
      by: "person",
      from: "a",
      to: "b",
      reason: null,
      at: "t",
    });
    const next = taskRun(fixture.database, "m1");
    expect(taskRowJson(next as never, "working")).toMatchObject({
      modelChanges: [{ by: "person", from: "a", to: "b" }],
    });
  });
});
