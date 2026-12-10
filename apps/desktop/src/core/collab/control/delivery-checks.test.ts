import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type AgentFixture,
  agentFixture,
  callerFor,
} from "../../agent/fixture";
import { taskRun } from "../../workflow/task-runs";
import { stageOf } from "../../workflow/work-items";
import { type ControlOutcome, controlDispatcher } from ".";
import { remindUnreported } from "../delivery/unreported";
import { resetSendLimits } from "../send-limits";
import { resetInboxWake } from "../wake";
import { resetWaitTrackers } from "./wait";

/**
 * 交付校验与「未报告」（契约 §135，Armadra#1120）：`report ready` 与结果 `post`
 * 先核对声明过的要求，不过就 409 `delivery_rejected` 且什么都不落库；声明了要求的
 * 成员干净结束却没有报告时，提醒一次，再停转人。
 */

let fixture: AgentFixture;
let lead: string;
let repo: string;
let baseline: string;

function git(...args: string[]): string {
  return execFileSync("git", args, {
    cwd: repo,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@t",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@t",
    },
  }).trim();
}

async function run(
  nodeId: string,
  verb: string,
  args: Record<string, unknown> = {},
): Promise<ControlOutcome> {
  const dispatcher = controlDispatcher();
  if (dispatcher === undefined) throw new Error("no dispatcher");
  return dispatcher.dispatch(verb, callerFor(fixture, nodeId), args);
}

function result(outcome: ControlOutcome): Record<string, unknown> {
  if (!outcome.ok) {
    throw new Error(`refused: ${outcome.code} ${outcome.message}`);
  }
  return outcome.body.result as Record<string, unknown>;
}

function refused(outcome: ControlOutcome): {
  status: number;
  code: string;
  detail: Record<string, unknown> | undefined;
} {
  if (outcome.ok) throw new Error("expected a refusal");
  return {
    status: outcome.status,
    code: outcome.code,
    detail: (outcome as unknown as { detail?: Record<string, unknown> }).detail,
  };
}

/** 派一个成员，并把它的交付要求落到测试用的真 git 仓库上。 */
async function dispatch(
  taskId: string,
  expectArgs: string[],
  patch: Partial<{ cwd: string | null; owns: string[]; runId: string }> = {},
): Promise<string> {
  const id = result(
    await run(lead, "open-agent", {
      agent: "codex",
      task: `do ${taskId}`,
      "task-id": taskId,
      name: `member ${taskId}`,
      expect: expectArgs,
    }),
  ).id as string;
  const row = taskRun(fixture.database, taskId)!;
  fixture.database
    .prepare(
      "UPDATE workflow_task_runs SET expect_json = ?, run_id = ? WHERE task_id = ?",
    )
    .run(
      JSON.stringify({
        ...row.expect,
        commit: expectArgs.includes("commit"),
        cwd: patch.cwd === undefined ? repo : patch.cwd,
        baseline,
        branch: null,
        owns: patch.owns ?? [],
        worktree: null,
      }),
      patch.runId ?? null,
      taskId,
    );
  return id;
}

function deliveryOf(taskId: string) {
  return taskRun(fixture.database, taskId)!.delivery;
}

beforeEach(() => {
  resetSendLimits();
  resetInboxWake();
  resetWaitTrackers();
  fixture = agentFixture();
  lead = fixture.agentNode("lead", "ama");
  repo = mkdtempSync(join(tmpdir(), "armadra-delivery-"));
  git("init", "-q", "-b", "main");
  writeFileSync(join(repo, "base.txt"), "base\n");
  git("add", "-A");
  git("commit", "-q", "-m", "base");
  baseline = git("rev-parse", "HEAD");
});

afterEach(() => {
  fixture.close();
  rmSync(repo, { recursive: true, force: true });
  resetSendLimits();
  resetInboxWake();
  resetWaitTrackers();
});

describe("report --state ready", () => {
  it("rejects an uncommitted tree, writes nothing, and passes after the commit", async () => {
    const member = await dispatch("d:a", ["commit"]);
    writeFileSync(join(repo, "work.txt"), "x\n");
    const first = refused(
      await run(member, "report", { state: "ready", summary: "all done here" }),
    );
    expect(first).toMatchObject({ status: 409, code: "delivery_rejected" });
    expect(first.detail).toMatchObject({
      item: "d:a",
      accepted: false,
      checks: [
        {
          name: "commit",
          status: "failed",
          code: "dirty",
          paths: ["work.txt"],
        },
      ],
    });
    expect(taskRun(fixture.database, "d:a")!.report).toBeNull();
    expect(deliveryOf("d:a")).toMatchObject({ accepted: false, attempts: 1 });

    git("add", "-A");
    git("commit", "-q", "-m", "work");
    const body = result(
      await run(member, "report", { state: "ready", summary: "all done here" }),
    );
    expect(body.delivery).toMatchObject({ accepted: true });
    expect(taskRun(fixture.database, "d:a")!.report?.state).toBe("ready");
    expect(deliveryOf("d:a")).toMatchObject({
      accepted: true,
      headOid: git("rev-parse", "HEAD"),
      attempts: 1,
    });
  });

  it("rejects a clean tree with no new commit", async () => {
    const member = await dispatch("d:b", ["commit"]);
    const out = refused(
      await run(member, "report", { state: "ready", summary: "nothing done" }),
    );
    expect(out.detail).toMatchObject({
      checks: [{ name: "commit", code: "no_new_commit" }],
    });
  });

  it("lists every failed item at once: files and note", async () => {
    const member = await dispatch("d:c", ["files=out/a.md,b.md", "note"]);
    writeFileSync(join(repo, "b.md"), "b");
    const out = refused(
      await run(member, "report", { state: "ready", summary: "short" }),
    );
    expect(out.detail).toMatchObject({
      checks: [
        {
          name: "files",
          status: "failed",
          code: "file_missing",
          paths: ["out/a.md"],
        },
        { name: "note", status: "failed", code: "note_missing" },
      ],
    });
  });

  it.skipIf(process.platform === "win32")(
    "refuses a file that resolves outside the checkout",
    async () => {
      const member = await dispatch("d:o", ["files=link"]);
      const outside = mkdtempSync(join(tmpdir(), "armadra-outside-"));
      writeFileSync(join(outside, "f"), "x");
      symlinkSync(join(outside, "f"), join(repo, "link"));
      try {
        const out = refused(
          await run(member, "report", { state: "ready", summary: "linked it" }),
        );
        expect(out.detail).toMatchObject({
          checks: [{ name: "files", code: "file_outside" }],
        });
      } finally {
        rmSync(outside, { recursive: true, force: true });
      }
    },
  );

  it("does not check other states, and does not check an undeclared item", async () => {
    const member = await dispatch("d:p", ["commit"]);
    writeFileSync(join(repo, "dirty.txt"), "x");
    for (const state of ["progress", "blocked", "failed", "waiting"]) {
      result(await run(member, "report", { state, summary: "status" }));
    }
    const plain = result(
      await run(lead, "open-agent", {
        agent: "codex",
        task: "plain",
        "task-id": "d:plain",
        name: "plain",
      }),
    ).id as string;
    result(await run(plain, "report", { state: "ready", summary: "ok" }));
    expect(deliveryOf("d:plain")).toBeNull();
  });

  it("only warns when the delivery touches files another item owns", async () => {
    const member = await dispatch("d:w", ["commit"], { runId: "r1" });
    await dispatch("d:other", ["note"], { runId: "r1", owns: ["src/**"] });
    git("checkout", "-q", "-b", "side");
    execFileSync("mkdir", ["-p", join(repo, "src")]);
    writeFileSync(join(repo, "src", "x.ts"), "x");
    git("add", "-A");
    git("commit", "-q", "-m", "x");
    const body = result(
      await run(member, "report", { state: "ready", summary: "touched src" }),
    ) as { delivery: { warnings: { code: string; paths?: string[] }[] } };
    expect(body.delivery.warnings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "touches_others",
          paths: ["src/x.ts"],
        }),
      ]),
    );
    expect(deliveryOf("d:w")?.accepted).toBe(true);
  });

  it("marks commit and files skipped when the checkout is remote", async () => {
    const member = await dispatch("d:r", ["commit", "files=a"], { cwd: null });
    result(
      await run(member, "report", { state: "ready", summary: "remote work" }),
    );
    expect(deliveryOf("d:r")).toMatchObject({
      accepted: true,
      checks: [
        { name: "commit", status: "skipped", code: "remote_host" },
        { name: "files", status: "skipped", code: "remote_host" },
      ],
    });
  });
});

describe("result post", () => {
  it("rejects a result key whose delivery fails and leaves the mailbox empty", async () => {
    const member = await dispatch("d:m", ["commit"]);
    writeFileSync(join(repo, "w.txt"), "x");
    const out = refused(
      await run(member, "post", {
        to: lead,
        key: "task:d:m:result",
        body: "finished",
      }),
    );
    expect(out).toMatchObject({ status: 409, code: "delivery_rejected" });
    const rows = fixture.database
      .prepare("SELECT COUNT(*) AS n FROM agent_mailbox WHERE message_key = ?")
      .get("task:d:m:result") as { n: number };
    expect(rows.n).toBe(0);

    git("add", "-A");
    git("commit", "-q", "-m", "w");
    result(
      await run(member, "post", {
        to: lead,
        key: "task:d:m:result",
        body: "finished",
      }),
    );
    expect(deliveryOf("d:m")).toMatchObject({ accepted: true });
    // 同键同正文的重试不再核对（哪怕之后又弄脏了）。
    writeFileSync(join(repo, "again.txt"), "x");
    result(
      await run(member, "post", {
        to: lead,
        key: "task:d:m:result",
        body: "finished",
      }),
    );
  });

  it("lets a STATUS: failed result through without checking", async () => {
    const member = await dispatch("d:f", ["commit"]);
    writeFileSync(join(repo, "w.txt"), "x");
    result(
      await run(member, "post", {
        to: lead,
        key: "task:d:f:result",
        body: "could not do it\nSTATUS: failed",
      }),
    );
    expect(deliveryOf("d:f")).toMatchObject({
      accepted: false,
      declared: "failed",
    });
  });

  it("does not check other keys", async () => {
    const member = await dispatch("d:k", ["commit"]);
    writeFileSync(join(repo, "w.txt"), "x");
    result(
      await run(member, "post", {
        to: lead,
        key: "task:d:k:note",
        body: "fyi",
      }),
    );
    expect(deliveryOf("d:k")).toBeNull();
  });
});

/* ------------------------------ 未报告状态机 ------------------------------ */

function status(
  nodeId: string,
  state: string,
  at: number,
  extra: { errored?: boolean } = {},
): void {
  fixture.database
    .prepare(
      "INSERT INTO agent_status (node_id, workspace_id, agent_id, state, unread, verified, restored, " +
        "updated_at, last_event_at, errored) VALUES (?, ?, 'codex', ?, 0, 1, 0, ?, ?, ?) " +
        "ON CONFLICT(node_id) DO UPDATE SET state = excluded.state, " +
        "last_event_at = excluded.last_event_at, errored = excluded.errored",
    )
    .run(
      nodeId,
      fixture.workspaceId,
      state,
      new Date(at).toISOString(),
      new Date(at).toISOString(),
      state === "done" ? Number(extra.errored === true) : null,
    );
}

function deliverAll(nodeId: string): void {
  fixture.database
    .prepare(
      "UPDATE agent_send_queue SET state = 'done' WHERE target_node_id = ?",
    )
    .run(nodeId);
}

async function waitOn(
  task: string,
  since?: string,
): Promise<Record<string, unknown>> {
  return result(
    await run(lead, "wait", {
      task,
      timeout: "0",
      ...(since === undefined ? {} : { since }),
    }),
  );
}

/** 干净地跑完一轮：working → done。 */
async function oneTurn(
  member: string,
  task: string,
  since: string,
  at: number,
): Promise<Record<string, unknown>> {
  status(member, "working", at);
  let answer = await waitOn(task, since);
  status(member, "done", at + 1_000);
  answer = await waitOn(task, answer.since as string);
  return answer;
}

describe("unreported", () => {
  it("reminds once, then escalates to person/blocked on the second quiet end", async () => {
    const member = await dispatch("u:a", ["note"]);
    deliverAll(member);
    let answer = await waitOn("u:a");
    answer = await oneTurn(member, "u:a", answer.since as string, 1_000);
    expect(answer).toMatchObject({
      status: "running",
      endReason: "unreported",
    });
    expect(answer).not.toHaveProperty("pending");
    expect(deliveryOf("u:a")?.unreported?.remindedAt).toBeDefined();
    const nudges = fixture.database
      .prepare(
        "SELECT body, source_node_id AS source FROM agent_send_queue WHERE target_node_id = ? AND origin = 'delivery-nudge'",
      )
      .all(member) as { body: string; source: string }[];
    expect(nudges).toHaveLength(1);
    expect(nudges[0]).toMatchObject({ source: lead });
    expect(nudges[0]!.body).toContain("armadra-hook canvas report");

    // 同一次观察重复看到也不再投第二条。
    await waitOn("u:a", answer.since as string);
    expect(
      fixture.database
        .prepare(
          "SELECT COUNT(*) AS n FROM agent_send_queue WHERE target_node_id = ? AND origin = 'delivery-nudge'",
        )
        .get(member),
    ).toMatchObject({ n: 1 });

    // 提醒投到，成员又开始干，再次干净结束。
    deliverAll(member);
    answer = await waitOn("u:a", answer.since as string);
    answer = await oneTurn(member, "u:a", answer.since as string, 5_000);
    expect(answer).toMatchObject({
      status: "failed",
      reason: "unreported",
      endReason: "unreported",
    });
    const row = taskRun(fixture.database, "u:a")!;
    expect(row.status).toBe("failed");
    expect(row.report).toMatchObject({ state: "blocked" });
    expect(stageOf(fixture.database, row, Math.floor(Date.now() / 1000))).toBe(
      "person/blocked",
    );
    expect(row.delivery?.unreported?.escalatedAt).toBeDefined();
  });

  it("keeps an undeclared item on the old path", async () => {
    const member = result(
      await run(lead, "open-agent", {
        agent: "codex",
        task: "plain",
        "task-id": "u:plain",
        name: "plain",
      }),
    ).id as string;
    deliverAll(member);
    let answer = await waitOn("u:plain");
    answer = await oneTurn(member, "u:plain", answer.since as string, 1_000);
    expect(answer).toMatchObject({ status: "done", endReason: "unreported" });
  });

  it("does not nudge a member that already reported blocked", async () => {
    const member = await dispatch("u:b", ["note"]);
    deliverAll(member);
    result(await run(member, "report", { state: "blocked", summary: "stuck" }));
    let answer = await waitOn("u:b");
    answer = await oneTurn(member, "u:b", answer.since as string, 1_000);
    expect(answer.status).toBe("done");
    expect(deliveryOf("u:b")).toBeNull();
  });

  it("skips the reminder when the coordinator is gone", async () => {
    await dispatch("u:c", ["note"]);
    fixture.database
      .prepare(
        "UPDATE workflow_task_runs SET coordinator_node_id = 'ghost' WHERE task_id = ?",
      )
      .run("u:c");
    expect(
      remindUnreported(fixture.collab!, taskRun(fixture.database, "u:c")!),
    ).toBe("no-coordinator");
    expect(deliveryOf("u:c")).toBeNull();
  });
});
