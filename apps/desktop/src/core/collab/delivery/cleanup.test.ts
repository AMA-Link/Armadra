import { execFileSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type AgentFixture,
  agentFixture,
  callerFor,
} from "../../agent/fixture";
import {
  finishTask,
  notifyWorkItemsOrphaned,
  taskIdsOfCoordinators,
  taskRun,
} from "../../workflow/task-runs";
import { type ControlOutcome, controlDispatcher } from "../control";
import { resetSendLimits } from "../send-limits";
import { resetInboxWake } from "../wake";
import { resetWaitTrackers } from "../control/wait";
import {
  DELIVERY_RETENTION_MS,
  DeliveryCleaner,
  autoWorktreeOf,
} from "./cleanup";
import { integrateRun, resetIntegrateLocks } from "./integrate";

/**
 * 交付产物的回收（Armadra#1141）：真 Git、真的 `team` 派发出缺省 worktree 与
 * 基线 ref，再看过期、有改动、分支没合入、幂等与重启之后的清扫。
 */

let fixture: AgentFixture;
let lead: string;
let clock: number;

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const RETENTION = DELIVERY_RETENTION_MS;

function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    "git",
    ["-c", "user.name=t", "-c", "user.email=t@t", ...args],
    { cwd, encoding: "utf8", stdio: "pipe" },
  ).trim();
}
const main = (...args: string[]): string => git(fixture.directory, ...args);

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
  if (!outcome.ok)
    throw new Error(`refused: ${outcome.code} ${outcome.message}`);
  return outcome.body.result as Record<string, unknown>;
}

interface Member {
  readonly id: string;
  readonly item: string;
  readonly cwd: string;
  readonly branch: string;
  readonly relative: string;
  readonly slug: string;
}

async function team(count = 2): Promise<{ runId: string; members: Member[] }> {
  const body = result(
    await run(lead, "team", {
      member: Array.from(
        { length: count },
        (_, index) => `claude|写 ${index}|t${index}`,
      ),
    }),
  ) as { run: string; members: { id: string; item: string }[] };
  const members = body.members.map((row) => {
    const record = taskRun(fixture.database, row.item)!;
    const expectation = record.expect!;
    return {
      id: row.id,
      item: row.item,
      cwd: expectation.cwd!,
      branch: expectation.branch!,
      relative: expectation.worktree!.relative,
      slug: expectation.worktree!.relative.split("/").pop()!,
    };
  });
  return { runId: body.run, members };
}

function baselineRefs(): string[] {
  return main("for-each-ref", "--format=%(refname)", "refs/armadra/baseline/")
    .split("\n")
    .filter((line) => line !== "");
}

function hasBaseline(member: Member): boolean {
  return baselineRefs().includes(`refs/armadra/baseline/${member.slug}`);
}

function branches(): string[] {
  return main("for-each-ref", "--format=%(refname:short)", "refs/heads/")
    .split("\n")
    .filter((line) => line !== "");
}

/** 把一个工作项落到终态，结束时间在 `endedAt`。 */
function end(item: string, endedAt: number): void {
  finishTask(fixture.database, item, "done", { text: "ok" }, endedAt);
}

function cleaner(): DeliveryCleaner {
  return new DeliveryCleaner({
    database: () => fixture.database,
    retentionMs: RETENTION,
    orphanGraceMs: HOUR,
    now: () => clock,
  });
}

beforeEach(() => {
  resetSendLimits();
  resetInboxWake();
  resetWaitTrackers();
  resetIntegrateLocks();
  fixture = agentFixture();
  lead = fixture.agentNode("lead", "ama");
  main("init", "-q", "-b", "main");
  writeFileSync(join(fixture.directory, "shared.txt"), "base\n");
  writeFileSync(join(fixture.directory, ".gitignore"), "canvas.db*\n");
  main("add", "-f", "shared.txt", ".gitignore");
  main("commit", "-q", "-m", "init");
  clock = Date.UTC(2026, 11, 10);
});

afterEach(() => {
  fixture.close();
  resetSendLimits();
  resetInboxWake();
  resetWaitTrackers();
  resetIntegrateLocks();
});

describe("delivery cleanup", () => {
  it("reclaims an expired, clean, unchanged member checkout with its branch and baseline", async () => {
    const { members } = await team(2);
    const [a, b] = members as [Member, Member];
    expect(existsSync(a.cwd)).toBe(true);
    expect(baselineRefs()).toHaveLength(2);
    end(a.item, clock - RETENTION - DAY);
    end(b.item, clock - RETENTION - DAY);

    const report = await cleaner().sweep();

    expect(report).toMatchObject({
      worktrees: 2,
      branches: 2,
      baselines: 2,
    });
    expect(existsSync(a.cwd)).toBe(false);
    expect(existsSync(b.cwd)).toBe(false);
    expect(branches()).toEqual(["main"]);
    expect(baselineRefs()).toEqual([]);
    // 主检出不受影响。
    expect(main("status", "--porcelain")).toBe("");
  });

  it("is idempotent: a second sweep and a fresh cleaner after a restart do nothing", async () => {
    const { members } = await team(2);
    const [a] = members as [Member];
    end(a.item, clock - RETENTION - DAY);
    const first = await cleaner().sweep();
    expect(first.worktrees).toBe(1);

    const second = await cleaner().sweep();
    expect(second).toMatchObject({
      worktrees: 0,
      branches: 0,
      baselines: 0,
      integrations: 0,
    });
    // 另一个成员还在跑：不算「留着」，也不记。
    expect(second.kept).toEqual([]);
  });

  it("sweeps after a restart: a brand-new cleaner finds work left by the last process", async () => {
    const { members } = await team(2);
    const [a] = members as [Member];
    // 上一个进程只来得及把行落终态，没有回收。
    end(a.item, clock - RETENTION - DAY);
    expect(existsSync(a.cwd)).toBe(true);
    const restarted = cleaner();
    const report = await restarted.sweep();
    expect(report.worktrees).toBe(1);
    expect(existsSync(a.cwd)).toBe(false);
  });

  it("leaves everything alone before the retention period is over, or while still running", async () => {
    const { members } = await team(2);
    const [a, b] = members as [Member, Member];
    end(a.item, clock - RETENTION + DAY);
    // b 仍在跑。
    const report = await cleaner().sweep();
    expect(report).toMatchObject({ worktrees: 0, branches: 0, baselines: 0 });
    expect(existsSync(a.cwd)).toBe(true);
    expect(existsSync(b.cwd)).toBe(true);
    expect(baselineRefs()).toHaveLength(2);
    // 过了保留期才动 a；b 还在跑，仍不动。
    clock += 2 * DAY;
    const later = await cleaner().sweep();
    expect(later.worktrees).toBe(1);
    expect(existsSync(a.cwd)).toBe(false);
    expect(existsSync(b.cwd)).toBe(true);
    expect(baselineRefs()).toHaveLength(1);
  });

  it("keeps a checkout with uncommitted changes, its branch and its baseline, and only records it", async () => {
    const { members } = await team(2);
    const [a, b] = members as [Member, Member];
    writeFileSync(join(a.cwd, "work.txt"), "unsaved\n");
    writeFileSync(join(b.cwd, "shared.txt"), "edited\n");
    end(a.item, clock - RETENTION - DAY);
    end(b.item, clock - RETENTION - DAY);

    const report = await cleaner().sweep();

    expect(report).toMatchObject({ worktrees: 0, branches: 0, baselines: 0 });
    expect(report.kept.map((k) => k.reason)).toEqual(
      expect.arrayContaining(["dirty"]),
    );
    expect(existsSync(join(a.cwd, "work.txt"))).toBe(true);
    expect(existsSync(b.cwd)).toBe(true);
    expect(branches()).toEqual(expect.arrayContaining([a.branch, b.branch]));
    expect(baselineRefs()).toHaveLength(2);
  });

  it("ignores ignored build output when deciding a checkout is clean", async () => {
    const { members } = await team(2);
    const [a] = members as [Member];
    // `.gitignore` 在派发时随快照带进了成员的检出。
    writeFileSync(join(a.cwd, "canvas.db-extra"), "x");
    end(a.item, clock - RETENTION - DAY);
    const report = await cleaner().sweep();
    expect(report.worktrees).toBe(1);
    expect(existsSync(a.cwd)).toBe(false);
  });

  it("keeps a checkout whose branch has commits that are not merged anywhere, until they are", async () => {
    const { members } = await team(2);
    const [a] = members as [Member];
    writeFileSync(join(a.cwd, "feature.txt"), "feature\n");
    git(a.cwd, "add", "-A");
    git(a.cwd, "commit", "-q", "-m", "feature");
    end(a.item, clock - RETENTION - DAY);

    const report = await cleaner().sweep();

    expect(report).toMatchObject({ worktrees: 0, branches: 0, baselines: 0 });
    expect(report.kept.map((k) => k.reason)).toContain("unmerged");
    expect(existsSync(a.cwd)).toBe(true);
    expect(branches()).toContain(a.branch);
    expect(hasBaseline(a)).toBe(true);

    // 人把它合进了主分支：下一次清扫才回收。
    main("merge", "--no-edit", a.branch);
    const later = await cleaner().sweep();
    expect(later).toMatchObject({ worktrees: 1, branches: 1, baselines: 1 });
    expect(existsSync(a.cwd)).toBe(false);
    expect(existsSync(join(fixture.directory, "feature.txt"))).toBe(true);
    expect(branches()).not.toContain(a.branch);
  });

  it("does not touch worktrees, branches or refs the user made", async () => {
    const { members } = await team(2);
    const [a] = members as [Member];
    const mine = join(fixture.directory, ".worktrees", "mine");
    main("worktree", "add", "-q", "-b", "mine", mine);
    main("update-ref", "refs/armadra/baseline/not-an-item", "HEAD");
    end(a.item, clock - RETENTION - DAY);

    const report = await cleaner().sweep();

    expect(report.worktrees).toBe(1);
    expect(existsSync(mine)).toBe(true);
    expect(branches()).toEqual(expect.arrayContaining(["main", "mine"]));
    expect(baselineRefs()).toContain("refs/armadra/baseline/not-an-item");
    expect(hasBaseline(a)).toBe(false);
  });

  it("keeps a checkout whose terminal is still running", async () => {
    const { members } = await team(2);
    const [a] = members as [Member];
    end(a.item, clock - RETENTION - DAY);
    fixture.database
      .prepare(
        "INSERT INTO terminal_sessions (id, workspace_id, cwd, shell, status, created_at, owner_node_id) " +
          "VALUES ('s1', ?, '/', 'sh', 'running', ?, ?)",
      )
      .run(fixture.workspaceId, new Date(clock).toISOString(), a.id);
    const report = await cleaner().sweep();
    expect(report.worktrees).toBe(0);
    expect(report.kept.map((k) => k.reason)).toContain("terminal_open");
    expect(existsSync(a.cwd)).toBe(true);
  });

  it("reclaims a verifier helper's snapshot right after the helper ends", async () => {
    const { members } = await team(2);
    const [a] = members as [Member];
    fixture.database
      .prepare(
        "UPDATE workflow_task_runs SET helper_role = 'verifier' WHERE task_id = ?",
      )
      .run(a.item);
    end(a.item, clock - 1_000);

    const report = await cleaner().reclaimTask(a.item);

    expect(report).toMatchObject({ worktrees: 1, branches: 1 });
    expect(existsSync(a.cwd)).toBe(false);
    expect(report.baselines).toBe(1);
    expect(hasBaseline(a)).toBe(false);
  });

  it("keeps a verifier snapshot that has changes", async () => {
    const { members } = await team(2);
    const [a] = members as [Member];
    fixture.database
      .prepare(
        "UPDATE workflow_task_runs SET helper_role = 'verifier' WHERE task_id = ?",
      )
      .run(a.item);
    writeFileSync(join(a.cwd, "scratch.txt"), "notes\n");
    end(a.item, clock - 1_000);
    const report = await cleaner().reclaimTask(a.item);
    expect(report.worktrees).toBe(0);
    expect(existsSync(a.cwd)).toBe(true);
  });

  it("reclaims when a task ends, through the terminal listener", async () => {
    const { members } = await team(2);
    const [a] = members as [Member];
    fixture.database
      .prepare(
        "UPDATE workflow_task_runs SET helper_role = 'verifier' WHERE task_id = ?",
      )
      .run(a.item);
    const live = cleaner();
    live.start();
    try {
      finishTask(fixture.database, a.item, "done", { text: "ok" }, clock);
      for (let tries = 0; tries < 200 && existsSync(a.cwd); tries += 1) {
        await new Promise((done) => setTimeout(done, 25));
      }
      expect(existsSync(a.cwd)).toBe(false);
      await live.idle();
    } finally {
      live.stop();
    }
  });

  it("only treats Armadra's own default checkouts as reclaimable", async () => {
    const { members } = await team(2);
    const [a] = members as [Member];
    const row = taskRun(fixture.database, a.item)!;
    expect(autoWorktreeOf(row)).toEqual({
      relative: a.relative,
      branch: a.branch,
    });
    const named = {
      ...row,
      expect: { ...row.expect!, branch: "feature/mine" },
    };
    expect(autoWorktreeOf(named)).toBeUndefined();
    const elsewhere = {
      ...row,
      expect: {
        ...row.expect!,
        worktree: { ...row.expect!.worktree!, relative: "../other" },
      },
    };
    expect(autoWorktreeOf(elsewhere)).toBeUndefined();
  });
});

describe("orphan baseline refs", () => {
  /** 协调者节点被删：账上的工作项还在，但已经没有可见行。 */
  function dropCoordinator(): string[] {
    const ids = taskIdsOfCoordinators(fixture.database, [lead]);
    fixture.database.prepare("DELETE FROM nodes WHERE id = ?").run(lead);
    return ids;
  }

  it("drops them right away when the work items go with their coordinator, keeping checkouts", async () => {
    const { members } = await team(2);
    const [a, b] = members as [Member, Member];
    main("update-ref", "refs/armadra/baseline/a/nested", "HEAD");
    const cleanerNow = cleaner();
    cleanerNow.start();
    try {
      notifyWorkItemsOrphaned(fixture.workspaceId, dropCoordinator());
      await cleanerNow.idle();
    } finally {
      cleanerNow.stop();
    }
    expect(hasBaseline(a)).toBe(false);
    expect(hasBaseline(b)).toBe(false);
    // 不是账上工作项派生的名字（嵌套的）、检出与分支都不动。
    expect(baselineRefs()).toEqual(["refs/armadra/baseline/a/nested"]);
    expect(existsSync(a.cwd)).toBe(true);
    expect(branches()).toEqual(expect.arrayContaining([a.branch, b.branch]));
  });

  it("keeps the baseline while another visible item shares the name", async () => {
    const { members } = await team(2);
    const [a] = members as [Member];
    const cleanerNow = cleaner();
    cleanerNow.start();
    try {
      // 通知里带的是仍然可见的工作项：什么都不删。
      notifyWorkItemsOrphaned(fixture.workspaceId, [a.item]);
      await cleanerNow.idle();
    } finally {
      cleanerNow.stop();
    }
    expect(hasBaseline(a)).toBe(true);
  });

  it("keeps the baseline while its run still has an open integration", async () => {
    const { members } = await team(2);
    const [a] = members as [Member];
    fixture.database
      .prepare(
        "UPDATE workflow_task_runs SET run_id = 'run-open' WHERE task_id = ?",
      )
      .run(a.item);
    const ids = dropCoordinator();
    fixture.database
      .prepare(
        "INSERT INTO integration_runs (run_id, workspace_id, coordinator_node_id, branch, worktree_path, " +
          "base_oid, head_oid, status, created_at, updated_at) " +
          "VALUES ('run-open', ?, ?, 'x', '.worktrees/_integrate-run-open', 'a', 'a', 'idle', ?, ?)",
      )
      .run(fixture.workspaceId, lead, clock, clock);
    const cleanerNow = cleaner();
    cleanerNow.start();
    try {
      notifyWorkItemsOrphaned(fixture.workspaceId, ids);
      await cleanerNow.idle();
    } finally {
      cleanerNow.stop();
    }
    expect(hasBaseline(a)).toBe(true);
  });

  it("sweeps leftovers as a fallback, only after two sweeps an hour apart, and only under refs/armadra/baseline", async () => {
    const { members } = await team(2);
    const [a, b] = members as [Member, Member];
    main("update-ref", "refs/armadra/baseline/stray", "HEAD");
    main("update-ref", "refs/armadra/other/keep", "HEAD");
    main("branch", "armadra-baseline-lookalike");
    dropCoordinator();
    const sweeper = cleaner();

    let report = await sweeper.sweep();
    expect(report.baselines).toBe(0);
    expect(hasBaseline(a)).toBe(true);

    clock += 30 * 60_000;
    report = await sweeper.sweep();
    expect(report.baselines).toBe(0);

    clock += HOUR;
    report = await sweeper.sweep();
    expect(report.baselines).toBe(3);
    expect(baselineRefs()).toEqual([]);
    expect(
      main("for-each-ref", "--format=%(refname)", "refs/armadra/other/"),
    ).toBe("refs/armadra/other/keep");
    expect(branches()).toEqual(
      expect.arrayContaining([
        "main",
        "armadra-baseline-lookalike",
        a.branch,
        b.branch,
      ]),
    );
    expect(existsSync(a.cwd)).toBe(true);
  });

  it("does not treat a ref with a live work item as an orphan", async () => {
    const { members } = await team(2);
    const [a] = members as [Member];
    const sweeper = cleaner();
    await sweeper.sweep();
    clock += 3 * HOUR;
    await sweeper.sweep();
    expect(hasBaseline(a)).toBe(true);
  });
});

describe("integration checkout cleanup", () => {
  async function merged(): Promise<{
    runId: string;
    checkout: string;
    branch: string;
    members: Member[];
  }> {
    const { runId, members } = await team(2);
    for (const [index, member] of members.entries()) {
      writeFileSync(join(member.cwd, `m${index}.txt`), `${index}\n`);
      git(member.cwd, "add", "-A");
      git(member.cwd, "commit", "-q", "-m", `m${index}`);
      result(
        await run(member.id, "report", {
          state: "ready",
          summary: "all done here, committed",
        }),
      );
    }
    const answer = result(await run(lead, "integrate", { run: runId }));
    expect(answer.status).toBe("merged");
    return {
      runId,
      checkout: join(fixture.directory, ".worktrees", `_integrate-${runId}`),
      branch: answer.branch as string,
      members,
    };
  }

  it("keeps the checkout while the integration branch is not merged, removes it (not the branch) once it is", async () => {
    const { runId, checkout, branch, members } = await merged();
    for (const member of members) end(member.item, clock - RETENTION - DAY);
    fixture.database
      .prepare("UPDATE integration_runs SET updated_at = ? WHERE run_id = ?")
      .run(clock - RETENTION - DAY, runId);

    const first = await cleaner().sweep();
    expect(first.integrations).toBe(0);
    expect(first.kept).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "integration", id: runId }),
      ]),
    );
    expect(existsSync(checkout)).toBe(true);
    // 成员的提交只在集成分支上有一份：它们的检出走集成分支这一份，仍然可以回收。
    // 但基线要等汇合合完（已 merged），所以这里都回收了：
    expect(branches()).toContain(branch);

    main("merge", "--no-edit", branch);
    const second = await cleaner().sweep();
    expect(second.integrations).toBe(1);
    expect(existsSync(checkout)).toBe(false);
    expect(branches()).toContain(branch);
    expect(existsSync(join(fixture.directory, "m0.txt"))).toBe(true);

    const third = await cleaner().sweep();
    expect(third.integrations).toBe(0);
  });

  it("keeps a recent integration checkout and one with uncommitted changes", async () => {
    const { runId, checkout, branch } = await merged();
    main("merge", "--no-edit", branch);
    // 还没过保留期。
    expect((await cleaner().sweep()).integrations).toBe(0);
    expect(existsSync(checkout)).toBe(true);
    fixture.database
      .prepare("UPDATE integration_runs SET updated_at = ? WHERE run_id = ?")
      .run(clock - RETENTION - DAY, runId);
    writeFileSync(join(checkout, "scratch.txt"), "hand edit\n");
    const report = await cleaner().sweep();
    expect(report.integrations).toBe(0);
    expect(existsSync(checkout)).toBe(true);
    expect(report.kept.map((k) => k.reason)).toContain("dirty");
  });

  it("an integrate call after the checkout was reclaimed recreates it and is idempotent", async () => {
    const { runId, checkout, branch } = await merged();
    main("merge", "--no-edit", branch);
    fixture.database
      .prepare("UPDATE integration_runs SET updated_at = ? WHERE run_id = ?")
      .run(clock - RETENTION - DAY, runId);
    expect((await cleaner().sweep()).integrations).toBe(1);
    expect(existsSync(checkout)).toBe(false);
    const again = result(await run(lead, "integrate", { run: runId }));
    expect(again.status).toBe("merged");
    expect(existsSync(checkout)).toBe(true);
    void integrateRun;
  });
});
