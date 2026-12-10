import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type AgentFixture, agentFixture, callerFor } from "../agent/fixture";
import { resetSendLimits } from "../collab/send-limits";
import { resetInboxWake } from "../collab/wake";
import { type ControlOutcome, controlDispatcher } from "../collab/control";
import { resetWaitTrackers } from "../collab/control/wait";
import type { IntegrateAnswer } from "../collab/delivery/integrate";
import { resetIntegrateLocks } from "../collab/delivery/integrate";
import { integrationItems } from "../collab/delivery/integration-store";
import {
  escalateUnreported,
  remindUnreported,
} from "../collab/delivery/unreported";
import { rfc3339, uuidV7 } from "../workspaces/support";
import { parseDraft } from "./draft";
import { WorkflowEngine } from "./engine";
import { stepTaskId } from "./step-ids";
import {
  type TemplateRow,
  insertTemplate,
  runById,
  stepOfRun,
  stepsOf,
} from "./store";
import { finishTask, taskRun } from "./task-runs";
import type { WorkflowDraft } from "./types";

/**
 * 工作流步骤的 `expect` 与 `collect.integrate`（契约 §142）：真 Git、真的 `canvas
 * report` 动词，角色是 fixture 里的终端节点，一轮就是往 `agent_status` 写
 * working / done。汇合结果判定的每一行用假的 `integrate` 钉住。
 */

let fixture: AgentFixture;
let clock: number;
let engine: WorkflowEngine;
let fakeIntegrate:
  | ((
      ...args: Parameters<
        typeof import("../collab/delivery/integrate").integrateRun
      >
    ) => Promise<IntegrateAnswer>)
  | undefined;
let integrateCalls: number;

function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    "git",
    ["-c", "user.name=t", "-c", "user.email=t@t", ...args],
    { cwd, encoding: "utf8", stdio: "pipe" },
  ).trim();
}
const main = (...args: string[]): string => git(fixture.directory, ...args);

const DRAFT = {
  version: 2,
  title: "并行实现",
  roles: [
    { id: "api", agentId: "claude", worktree: "auto" },
    { id: "ui", agentId: "claude", worktree: "auto" },
    { id: "lead", agentId: "claude" },
  ],
  links: [],
  steps: [
    { id: "a", kind: "prompt", role: "api", prompt: "做 API" },
    { id: "u", kind: "prompt", role: "ui", prompt: "做 UI" },
    {
      id: "c",
      kind: "collect",
      role: "lead",
      from: ["a", "u"],
      after: ["a", "u"],
      prompt: "汇总",
      integrate: {},
    },
  ],
};

function template(draft: unknown = DRAFT): TemplateRow {
  const parsed: WorkflowDraft = parseDraft(draft, { validAgentId: () => true });
  return insertTemplate(fixture.database, {
    id: uuidV7(),
    name: parsed.title,
    template: parsed,
    createdFromDraft: null,
    createdAt: clock,
  });
}

function newEngine(): WorkflowEngine {
  return new WorkflowEngine({
    database: fixture.database,
    collab: () => fixture.collab,
    clock: () => clock,
    sweepEveryMs: false,
    launch: () => {},
    integrate: async (...args) => {
      integrateCalls += 1;
      if (fakeIntegrate !== undefined) return fakeIntegrate(...args);
      const real = await import("../collab/delivery/integrate");
      return real.integrateRun(...args);
    },
  });
}

function nodeReport(nodeId: string, state: string): void {
  clock += 1_000;
  fixture.database
    .prepare(
      "INSERT INTO agent_status (node_id, workspace_id, agent_id, state, unread, verified, " +
        "restored, last_event_at, errored, interrupted, updated_at) " +
        "VALUES (?, ?, 'claude', ?, 0, 1, 0, ?, ?, 0, ?) " +
        "ON CONFLICT(node_id) DO UPDATE SET state = excluded.state, " +
        "last_event_at = excluded.last_event_at, errored = excluded.errored, " +
        "updated_at = excluded.updated_at",
    )
    .run(
      nodeId,
      fixture.workspaceId,
      state,
      new Date(clock).toISOString(),
      state === "done" ? 0 : null,
      rfc3339(),
    );
  engine.handleEvent({ type: "agent.status", status: { nodeId, state } });
}

function delivered(nodeId: string): string {
  const row = fixture.database
    .prepare(
      "SELECT id, body FROM agent_send_queue WHERE target_node_id = ? AND state = 'queued' ORDER BY created_at",
    )
    .get(nodeId) as { id: string; body: string } | undefined;
  if (row === undefined) throw new Error(`nothing queued for ${nodeId}`);
  fixture.database
    .prepare("UPDATE agent_send_queue SET state = 'done' WHERE id = ?")
    .run(row.id);
  return row.body;
}

async function control(
  nodeId: string,
  verb: string,
  args: Record<string, unknown>,
): Promise<ControlOutcome> {
  const dispatcher = controlDispatcher();
  if (dispatcher === undefined) throw new Error("no dispatcher");
  return dispatcher.dispatch(verb, callerFor(fixture, nodeId), args);
}

function statuses(runId: string): Record<string, string> {
  return Object.fromEntries(
    stepsOf(fixture.database, runId).map((step) => [step.stepId, step.status]),
  );
}

function itemOf(runId: string, stepId: string) {
  return taskRun(fixture.database, stepTaskId(runId, stepId))!;
}

/** 角色开始一轮：投递落地、忙。 */
async function begin(runId: string, stepId: string): Promise<string> {
  const node = stepOfRun(fixture.database, runId, stepId)!.nodeId!;
  const body = delivered(node);
  await engine.progress(runId);
  nodeReport(node, "working");
  await engine.progress(runId);
  return body;
}

/** 角色在自己的检出里提交一个文件。 */
function commit(
  runId: string,
  stepId: string,
  file: string,
  text: string,
): void {
  const cwd = itemOf(runId, stepId).expect!.cwd!;
  writeFileSync(join(cwd, file), text);
  git(cwd, "add", "-A");
  git(cwd, "commit", "-q", "-m", `edit ${file}`);
}

async function reportReady(
  runId: string,
  stepId: string,
): Promise<ControlOutcome> {
  const item = itemOf(runId, stepId);
  return control(item.nodeId, "report", {
    state: "ready",
    summary: "做完了，已经提交",
    item: item.taskId,
  });
}

/** 角色这一轮干净结束。 */
async function endTurn(runId: string, stepId: string): Promise<void> {
  nodeReport(stepOfRun(fixture.database, runId, stepId)!.nodeId!, "done");
  await engine.progress(runId);
}

async function deliverStep(
  runId: string,
  stepId: string,
  file: string,
  text: string,
): Promise<void> {
  await begin(runId, stepId);
  commit(runId, stepId, file, text);
  const outcome = await reportReady(runId, stepId);
  if (!outcome.ok) throw new Error(`report refused: ${outcome.code}`);
  await endTurn(runId, stepId);
}

function answer(partial: Partial<IntegrateAnswer>): IntegrateAnswer {
  return {
    run: "wf-x",
    branch: "armadra/wf-x",
    worktree: ".worktrees/_integrate-wf-x",
    base: "b".repeat(40),
    head: "h".repeat(40),
    status: "merged",
    items: [],
    check: null,
    warnings: [],
    carried: false,
    dryRun: false,
    ...partial,
  };
}

function inboxOf(nodeId: string): string[] {
  return (
    fixture.database
      .prepare(
        "SELECT body FROM agent_mailbox WHERE target_node_id = ? ORDER BY sequence",
      )
      .all(nodeId) as { body: string }[]
  ).map((row) => row.body);
}

function mainFingerprint(): string {
  return [
    main("rev-parse", "HEAD"),
    main("symbolic-ref", "HEAD"),
    main("status", "--porcelain", "--untracked-files=all"),
  ].join("\n");
}

beforeEach(() => {
  resetSendLimits();
  resetInboxWake();
  resetWaitTrackers();
  resetIntegrateLocks();
  fixture = agentFixture();
  clock = Date.now();
  fakeIntegrate = undefined;
  integrateCalls = 0;
  main("init", "-q", "-b", "main");
  writeFileSync(join(fixture.directory, "shared.txt"), "base\n");
  writeFileSync(join(fixture.directory, ".gitignore"), "canvas.db*\n");
  main("add", "-f", "shared.txt", ".gitignore");
  main("commit", "-q", "-m", "init");
  engine = newEngine();
});

afterEach(async () => {
  await engine.stop();
  fixture.close();
  resetSendLimits();
  resetInboxWake();
  resetWaitTrackers();
  resetIntegrateLocks();
});

describe("auto worktrees", () => {
  it("gives every auto role its own checkout from one snapshot and leaves main alone", async () => {
    writeFileSync(join(fixture.directory, "wip.txt"), "uncommitted\n");
    const before = mainFingerprint();
    const run = await engine.startRun({
      template: template(),
      boardId: fixture.boardId,
    });
    expect(mainFingerprint()).toBe(before);
    const delivery = run.delivery!;
    expect(delivery.snapshot).toMatchObject({ carried: true });
    expect(Object.keys(delivery.roles).sort()).toEqual(["api", "ui"]);
    const api = delivery.roles.api!;
    const ui = delivery.roles.ui!;
    expect(api.branch).toMatch(/^armadra\/wf-[0-9a-f]{12}-api$/);
    expect(api.own).toBe(true);
    expect(api.created).toBe(true);
    expect(api.relative).not.toBe(ui.relative);
    const root = fixture.directory;
    const tips = [api, ui].map((role) =>
      git(join(root, role.relative), "rev-parse", "HEAD"),
    );
    expect(tips[0]).toBe(tips[1]);
    expect(tips[0]).toBe(delivery.snapshot!.oid);
    // 快照带着派发时未提交的文件。
    expect(existsSync(join(root, api.relative, "wip.txt"))).toBe(true);
    expect(runById(fixture.database, run.id)?.delivery).toEqual(delivery);
  });

  it("keeps named worktrees as before and records no snapshot", async () => {
    const draft = {
      ...DRAFT,
      roles: [
        { id: "api", agentId: "claude", worktree: "named-api" },
        { id: "ui", agentId: "claude" },
        { id: "lead", agentId: "claude" },
      ],
      steps: [{ id: "a", kind: "prompt", role: "api", prompt: "做 API" }],
    };
    const run = await engine.startRun({
      template: template(draft),
      boardId: fixture.boardId,
    });
    expect(run.delivery!.snapshot).toBeNull();
    expect(run.delivery!.roles.api).toMatchObject({
      branch: "named-api",
      own: true,
    });
    expect(run.delivery!.roles.ui).toBeUndefined();
    // 没写 expect、不在汇合里：这一步没有工作项，行为与今天相同。
    expect(taskRun(fixture.database, stepTaskId(run.id, "a"))).toBeUndefined();
  });

  it("a template without worktrees records no delivery at all", async () => {
    const draft = {
      version: 2,
      title: "plain",
      roles: [{ id: "x", agentId: "claude" }],
      steps: [{ id: "s", kind: "prompt", role: "x", prompt: "go" }],
    };
    const run = await engine.startRun({
      template: template(draft),
      boardId: fixture.boardId,
    });
    expect(run.delivery).toBeNull();
  });
});

describe("a step with expect", () => {
  it("starts with a work item, an inbox note, and finishes once the item passes", async () => {
    const run = await engine.startRun({
      template: template(),
      boardId: fixture.boardId,
    });
    const item = itemOf(run.id, "a");
    expect(item).toMatchObject({
      runId: `wf-${run.id}`,
      runnerId: "workflow",
      coordinatorNodeId: run.anchorNodeId,
      nodeId: run.roles.api,
      status: "running",
    });
    expect(item.expect).toMatchObject({
      commit: true,
      access: "write",
      worktree: { own: true, carried: false },
    });
    expect(item.expect!.baseline).toBe(run.delivery!.snapshot!.oid);
    const note = inboxOf(run.roles.api!).find((body) =>
      body.includes("交付要求"),
    )!;
    expect(note).toContain(`--item ${item.taskId}`);

    await begin(run.id, "a");
    // 干净结束了，但还没有报告：留在 running，由 task-watch 去提醒。
    await endTurn(run.id, "a");
    expect(statuses(run.id).a).toBe("running");

    commit(run.id, "a", "a.txt", "a\n");
    const outcome = await reportReady(run.id, "a");
    expect(outcome.ok).toBe(true);
    await engine.progress(run.id);
    expect(statuses(run.id).a).toBe("done");
    expect(stepOfRun(fixture.database, run.id, "a")?.outcome).toMatchObject({
      delivery: { item: item.taskId, warnings: 0 },
    });
    expect(
      stepOfRun(fixture.database, run.id, "a")?.outcome?.delivery?.headOid,
    ).toBe(git(item.expect!.cwd!, "rev-parse", "HEAD"));
  });

  it("is woken by the item's workflow.task frame", async () => {
    const run = await engine.startRun({
      template: template(),
      boardId: fixture.boardId,
    });
    await begin(run.id, "a");
    await endTurn(run.id, "a");
    commit(run.id, "a", "a.txt", "a\n");
    await reportReady(run.id, "a");
    const stored = taskRun(fixture.database, stepTaskId(run.id, "a"))!;
    engine.handleEvent({
      type: "workflow.task",
      taskId: stored.taskId,
      boardId: fixture.boardId,
      coordinatorNodeId: stored.coordinatorNodeId,
      nodeId: stored.nodeId,
      status: "running",
    });
    await engine.progress(run.id);
    expect(statuses(run.id).a).toBe("done");
  });

  it("fails with deliveryUnreported when the item was escalated, and closes the item", async () => {
    const run = await engine.startRun({
      template: template(),
      boardId: fixture.boardId,
    });
    await begin(run.id, "a");
    await endTurn(run.id, "a");
    const item = itemOf(run.id, "a");
    expect(remindUnreported(fixture.collab, item)).toBe("reminded");
    escalateUnreported(fixture.collab, itemOf(run.id, "a"));
    finishTask(
      fixture.database,
      item.taskId,
      "failed",
      { reason: "unreported" },
      clock,
    );
    await engine.progress(run.id);
    expect(statuses(run.id)).toMatchObject({ a: "failed", c: "skipped" });
    expect(stepOfRun(fixture.database, run.id, "a")?.reason).toBe(
      "deliveryUnreported",
    );
  });

  it("fails with deliveryDeclined when the member reported blocked", async () => {
    const run = await engine.startRun({
      template: template(),
      boardId: fixture.boardId,
    });
    await begin(run.id, "a");
    const item = itemOf(run.id, "a");
    await control(item.nodeId, "report", {
      state: "blocked",
      summary: "缺一个密钥，做不了",
      item: item.taskId,
    });
    await endTurn(run.id, "a");
    expect(statuses(run.id).a).toBe("running");
    // task-watch 把干净结束的行落成 done：没通过 = 自己报了没做成。
    finishTask(fixture.database, item.taskId, "done", { text: null }, clock);
    await engine.progress(run.id);
    expect(stepOfRun(fixture.database, run.id, "a")).toMatchObject({
      status: "failed",
      reason: "deliveryDeclined",
    });
  });

  it("stops the items when the run is cancelled", async () => {
    const run = await engine.startRun({
      template: template(),
      boardId: fixture.boardId,
    });
    await engine.cancel(run.id);
    expect(itemOf(run.id, "a").status).toBe("stopped");
    expect(itemOf(run.id, "u").status).toBe("stopped");
  });

  it("refuses an over-long run id before laying anything out", async () => {
    await expect(
      engine.startRun({
        template: template(),
        boardId: fixture.boardId,
        runId: "r".repeat(100),
      }),
    ).rejects.toMatchObject({ code: "bad_request" });
  });
});

describe("collect.integrate with the real merge", () => {
  async function deliverBoth(runId: string): Promise<void> {
    await deliverStep(runId, "a", "a.txt", "a\n");
    await deliverStep(runId, "u", "u.txt", "u\n");
  }

  it("merges both branches, tells the lead, and keeps main untouched", async () => {
    const before = mainFingerprint();
    const run = await engine.startRun({
      template: template(),
      boardId: fixture.boardId,
    });
    await deliverBoth(run.id);
    expect(statuses(run.id).c).toBe("running");
    expect(mainFingerprint()).toBe(before);
    const records = integrationItems(fixture.database, `wf-${run.id}`);
    expect(records.map((row) => row.state)).toEqual(["merged", "merged"]);
    const message = inboxOf(run.roles.lead!).find((body) =>
      body.includes("汇合结果"),
    )!;
    expect(message).toContain("未推送");
    expect(message).toContain("- a：已合入");
    expect(message).toContain("- u：已合入");
    expect(message).toContain("集成检出只读");
    const branch = `armadra/wf-${run.id}`;
    const merges = main(
      "log",
      "--first-parent",
      "--merges",
      "--format=%s",
      branch,
    )
      .split("\n")
      .filter(Boolean);
    expect(merges).toHaveLength(2);
    // collect 的提示词里多了「汇合结果」这句固定短语。
    const body = delivered(run.roles.lead!);
    expect(body).toContain("汇合结果");
    await engine.progress(run.id);
    nodeReport(run.roles.lead!, "working");
    await engine.progress(run.id);
    nodeReport(run.roles.lead!, "done");
    await engine.progress(run.id);
    expect(statuses(run.id).c).toBe("done");
    expect(stepOfRun(fixture.database, run.id, "c")?.outcome).toMatchObject({
      integration: {
        run: `wf-${run.id}`,
        branch,
        status: "merged",
        merged: 2,
        total: 2,
        check: null,
        waived: false,
      },
    });
    expect(runById(fixture.database, run.id)?.status).toBe("succeeded");
  });

  it("waits on a conflict, hands it back, and resumes by itself once the role redelivers", async () => {
    const run = await engine.startRun({
      template: template(),
      boardId: fixture.boardId,
    });
    await deliverStep(run.id, "a", "shared.txt", "from api\n");
    await deliverStep(run.id, "u", "shared.txt", "from ui\n");
    expect(statuses(run.id)).toMatchObject({
      a: "done",
      u: "done",
      c: "waiting",
    });
    const held = stepOfRun(fixture.database, run.id, "c")!;
    expect(held.reason).toBe("integrateConflict");
    expect(held.startedAt).toBeNull();
    // 来源步骤不动：产出、轮次都在。
    expect(stepOfRun(fixture.database, run.id, "u")).toMatchObject({
      status: "done",
      round: 0,
    });
    // 冲突说明投给了冲突项的角色。
    const note = fixture.database
      .prepare(
        "SELECT body FROM agent_send_queue WHERE target_node_id = ? AND origin = 'integrate-conflict'",
      )
      .get(run.roles.ui!) as { body: string };
    expect(note.body).toContain("shared.txt");
    // 怎么扫都不动。
    await engine.sweep();
    expect(statuses(run.id).c).toBe("waiting");

    // 角色在自己的检出里合入集成分支、解冲突、提交、再报。
    const cwd = itemOf(run.id, "u").expect!.cwd!;
    try {
      git(cwd, "merge", `armadra/wf-${run.id}`);
    } catch {
      // 冲突是预期的
    }
    writeFileSync(join(cwd, "shared.txt"), "resolved\n");
    git(cwd, "add", "-A");
    git(cwd, "commit", "-q", "-m", "resolve");
    const outcome = await reportReady(run.id, "u");
    expect(outcome.ok).toBe(true);
    await engine.progress(run.id);
    // 不经任何人操作：回到 pending、再汇合、开始汇总。
    expect(statuses(run.id).c).toBe("running");
    expect(
      integrationItems(fixture.database, `wf-${run.id}`).map(
        (row) => row.state,
      ),
    ).toEqual(["merged", "merged"]);
    expect(readFileSync(join(cwd, "shared.txt"), "utf8")).toBe("resolved\n");
  });

  it("blocks for a person when the conflicted item fails, survives a restart, and a waiver continues", async () => {
    const run = await engine.startRun({
      template: template(),
      boardId: fixture.boardId,
    });
    await deliverStep(run.id, "a", "shared.txt", "from api\n");
    await deliverStep(run.id, "u", "shared.txt", "from ui\n");
    expect(stepOfRun(fixture.database, run.id, "c")?.reason).toBe(
      "integrateConflict",
    );
    finishTask(
      fixture.database,
      stepTaskId(run.id, "u"),
      "failed",
      { reason: "unreported" },
      clock,
    );
    await engine.sweep();
    expect(stepOfRun(fixture.database, run.id, "c")).toMatchObject({
      status: "waiting",
      reason: "integrateBlocked",
    });
    // 重启：新引擎第一遍扫描按库里的状态读，不再投一遍冲突说明。
    const queued = (): number =>
      (
        fixture.database
          .prepare(
            "SELECT count(*) AS n FROM agent_send_queue WHERE origin = 'integrate-conflict'",
          )
          .get() as { n: number }
      ).n;
    const before = queued();
    await engine.stop();
    engine = newEngine();
    await engine.sweep();
    expect(stepOfRun(fixture.database, run.id, "c")?.reason).toBe(
      "integrateBlocked",
    );
    expect(queued()).toBe(before);
    // 人批准：带着缺口汇总，不再汇合。
    const calls = integrateCalls;
    await engine.answerGate(run.id, "c", "approve");
    expect(statuses(run.id).c).toBe("running");
    expect(integrateCalls).toBe(calls);
    const message = inboxOf(run.roles.lead!).find((body) =>
      body.includes("带着缺口继续"),
    )!;
    expect(message).toContain("u");
  });

  it("deletes nothing and re-runs identically when step() is replayed", async () => {
    const run = await engine.startRun({
      template: template(),
      boardId: fixture.boardId,
    });
    await deliverBoth(run.id);
    const once = JSON.stringify(stepsOf(fixture.database, run.id));
    const inbox = inboxOf(run.roles.lead!);
    await engine.progress(run.id);
    await engine.progress(run.id);
    expect(JSON.stringify(stepsOf(fixture.database, run.id))).toBe(once);
    expect(inboxOf(run.roles.lead!)).toEqual(inbox);
  });
});

describe("integrateDecision through the engine (fake integrate)", () => {
  /** 两步都做完之后，`collect` 第一次汇合用 `reply` 的答复。 */
  async function runWith(
    reply: () => Promise<IntegrateAnswer>,
    draft: unknown = DRAFT,
  ): Promise<string> {
    const run = await engine.startRun({
      template: template(draft),
      boardId: fixture.boardId,
    });
    fakeIntegrate = reply;
    await deliverStep(run.id, "a", "a.txt", "a\n");
    await deliverStep(run.id, "u", "u.txt", "u\n");
    return run.id;
  }

  it("partial → waiting integrateSkipped; approve continues without integrating again", async () => {
    const runId = await runWith(async () =>
      answer({
        status: "partial",
        items: [{ id: "x", state: "skipped", reason: "not_accepted" }],
      }),
    );
    expect(stepOfRun(fixture.database, runId, "c")).toMatchObject({
      status: "waiting",
      reason: "integrateSkipped",
      startedAt: null,
    });
    const calls = integrateCalls;
    await engine.answerGate(runId, "c", "approve");
    expect(statuses(runId).c).toBe("running");
    expect(integrateCalls).toBe(calls);
    expect(stepOfRun(fixture.database, runId, "c")?.reason).toBe(
      "integrateWaived",
    );
  });

  it("conflict without a resolver, and a failed conflicted item, wait for a person", async () => {
    const runId = await runWith(async () =>
      answer({
        status: "conflicted",
        items: [{ id: "x", state: "conflicted", delivered: "no-resolver" }],
      }),
    );
    expect(stepOfRun(fixture.database, runId, "c")?.reason).toBe(
      "integrateBlocked",
    );
  });

  it("reject fails the held collect", async () => {
    const runId = await runWith(async () => answer({ status: "partial" }));
    await engine.answerGate(runId, "c", "reject");
    expect(stepOfRun(fixture.database, runId, "c")).toMatchObject({
      status: "failed",
      reason: "rejected",
    });
    expect(runById(fixture.database, runId)?.status).toBe("failed");
  });

  it("a failed check without verify waits; with verify it continues", async () => {
    const failing = (head: string) =>
      answer({
        head,
        check: {
          exitCode: 1,
          durationMs: 5,
          timedOut: false,
          headOid: head,
          at: rfc3339(),
        },
      });
    const noVerify = await runWith(async () => failing("1".repeat(40)));
    expect(stepOfRun(fixture.database, noVerify, "c")?.reason).toBe(
      "integrateCheckFailed",
    );
    const withVerify = await runWith(async () => failing("2".repeat(40)), {
      ...DRAFT,
      steps: DRAFT.steps.map((step) =>
        step.id === "c"
          ? {
              ...step,
              integrate: { check: true },
              verify: { checklist: ["检查通过"] },
            }
          : step,
      ),
    });
    expect(statuses(withVerify).c).toBe("running");
  });

  it("a stale check (older head) does not count as failed", async () => {
    const runId = await runWith(async () =>
      answer({
        head: "3".repeat(40),
        check: {
          exitCode: 1,
          durationMs: 5,
          timedOut: false,
          headOid: "4".repeat(40),
          at: rfc3339(),
        },
      }),
    );
    expect(statuses(runId).c).toBe("running");
  });

  it("integrate_busy stays pending; other refusals fail the step with the code as note", async () => {
    const { Refused } = await import("../collab/refusals");
    const busy = await runWith(async () => {
      throw new Refused(409, "integrate_busy", "busy");
    });
    expect(statuses(busy).c).toBe("pending");
    const failed = await runWith(async () => {
      throw new Refused(409, "integrate_branch_busy", "no");
    });
    expect(stepOfRun(fixture.database, failed, "c")).toMatchObject({
      status: "failed",
      reason: "integrateFailed",
    });
    expect(stepOfRun(fixture.database, failed, "c")?.outcome?.note).toBe(
      "integrate_branch_busy",
    );
    expect(runById(fixture.database, failed)?.reason).toBe("c:integrateFailed");
    const anchor = await runWith(async () => {
      throw new Refused(404, "run_not_found", "gone");
    });
    expect(stepOfRun(fixture.database, anchor, "c")?.reason).toBe(
      "anchorMissing",
    );
    const crashed = await runWith(async () => {
      throw new Error("boom");
    });
    expect(stepOfRun(fixture.database, crashed, "c")?.reason).toBe(
      "integrateFailed",
    );
  });

  it("a conflict handed back to its role keeps waiting for the role", async () => {
    const runId = await runWith(async () =>
      answer({
        status: "conflicted",
        items: [{ id: "x", state: "conflicted", delivered: "queued" }],
      }),
    );
    expect(stepOfRun(fixture.database, runId, "c")?.reason).toBe(
      "integrateConflict",
    );
    // 假汇合没有写账本行：放回去重新汇合，答复仍是冲突，再停下。
    await engine.sweep();
    expect(stepOfRun(fixture.database, runId, "c")?.status).toBe("waiting");
  });
});

describe("verify retry and a failed check", () => {
  const VERIFY_DRAFT = {
    ...DRAFT,
    steps: DRAFT.steps.map((step) =>
      step.id === "c"
        ? { ...step, verify: { checklist: ["都过"] }, maxRetries: 2 }
        : step,
    ),
  };

  it("reopens the source item when verification sends the step back, and integrates again", async () => {
    const run = await engine.startRun({
      template: template(VERIFY_DRAFT),
      boardId: fixture.boardId,
    });
    await deliverStep(run.id, "a", "a.txt", "a\n");
    await deliverStep(run.id, "u", "u.txt", "u\n");
    expect(statuses(run.id).c).toBe("running");
    const first = integrateCalls;
    // 汇总角色判不通过，问题指向 ui。
    const { recordVerdict } = await import("./store");
    recordVerdict(fixture.database, run.id, "c", {
      round: 0,
      pass: false,
      issues: [{ role: "ui", text: "按钮没对齐" }],
      at: clock,
    });
    delivered(run.roles.lead!);
    await engine.progress(run.id);
    nodeReport(run.roles.lead!, "working");
    await engine.progress(run.id);
    nodeReport(run.roles.lead!, "done");
    await engine.progress(run.id);
    expect(statuses(run.id)).toMatchObject({ u: "running", c: "pending" });
    const reopened = itemOf(run.id, "u");
    expect(reopened).toMatchObject({
      status: "running",
      delivery: null,
      report: null,
    });
    expect(reopened.expect?.commit).toBe(true);
    expect(
      inboxOf(run.roles.ui!).filter((body) => body.includes("重新交付")),
    ).toHaveLength(1);

    // ui 修好、重新交付，a 的项仍是 merged：只合新的顶端。
    await begin(run.id, "u");
    commit(run.id, "u", "u2.txt", "fixed\n");
    expect((await reportReady(run.id, "u")).ok).toBe(true);
    await endTurn(run.id, "u");
    expect(integrateCalls).toBeGreaterThan(first);
    expect(statuses(run.id).c).toBe("running");
    const merges = main(
      "log",
      "--first-parent",
      "--merges",
      "--format=%s",
      `armadra/wf-${run.id}`,
    )
      .split("\n")
      .filter(Boolean);
    // a 一次，u 两次（新的顶端再合一次）。
    expect(merges).toHaveLength(3);
  });

  it("escalates instead of finishing when the check failed but the lead passes", async () => {
    const draft = {
      ...VERIFY_DRAFT,
      steps: VERIFY_DRAFT.steps.map((step) =>
        step.id === "c" ? { ...step, integrate: { check: true } } : step,
      ),
    };
    const run = await engine.startRun({
      template: template(draft),
      boardId: fixture.boardId,
    });
    await deliverStep(run.id, "a", "a.txt", "a\n");
    await deliverStep(run.id, "u", "u.txt", "u\n");
    expect(statuses(run.id).c).toBe("running");
    // 把集成检查记成失败，对的是当前顶端。
    const record = fixture.database
      .prepare("SELECT head_oid FROM integration_runs WHERE run_id = ?")
      .get(`wf-${run.id}`) as { head_oid: string };
    fixture.database
      .prepare("UPDATE integration_runs SET check_json = ? WHERE run_id = ?")
      .run(
        JSON.stringify({
          exitCode: 1,
          durationMs: 3,
          timedOut: false,
          headOid: record.head_oid,
          at: rfc3339(),
        }),
        `wf-${run.id}`,
      );
    const { recordVerdict } = await import("./store");
    recordVerdict(fixture.database, run.id, "c", {
      round: 0,
      pass: true,
      issues: [],
      at: clock,
    });
    delivered(run.roles.lead!);
    await engine.progress(run.id);
    nodeReport(run.roles.lead!, "working");
    await engine.progress(run.id);
    nodeReport(run.roles.lead!, "done");
    await engine.progress(run.id);
    expect(stepOfRun(fixture.database, run.id, "c")).toMatchObject({
      status: "waiting",
      reason: "integrateCheckFailed",
    });
    expect(stepOfRun(fixture.database, run.id, "c")?.startedAt).not.toBeNull();
    // 此时人批准 = done，带着汇合结果。
    await engine.answerGate(run.id, "c", "approve");
    expect(statuses(run.id).c).toBe("done");
    expect(
      stepOfRun(fixture.database, run.id, "c")?.outcome?.integration?.check,
    ).toMatchObject({ exitCode: 1, timedOut: false });
  });
});

describe("precheck", () => {
  it("refuses integrate on a workspace without write permission", () => {
    fixture.database
      .prepare("UPDATE workspaces SET permissions_json = ? WHERE id = ?")
      .run(
        JSON.stringify({ write: false, execute: false }),
        fixture.workspaceId,
      );
    expect(() =>
      engine.precheck({
        template: template().template,
        boardId: fixture.boardId,
      }),
    ).toThrowError(expect.objectContaining({ code: "integrate_unsupported" }));
  });
});
