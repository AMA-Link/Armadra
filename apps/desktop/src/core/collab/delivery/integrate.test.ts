import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type AgentFixture,
  agentFixture,
  callerFor,
} from "../../agent/fixture";
import { recordTaskStart, taskRun } from "../../workflow/task-runs";
import { type ControlOutcome, controlDispatcher } from "../control";
import { resetSendLimits } from "../send-limits";
import { resetInboxWake } from "../wake";
import { resetWaitTrackers } from "../control/wait";
import { integrateRun, resetIntegrateLocks } from "./integrate";
import { checkEnvironment } from "./integrate-check";
import { integrationItems, integrationRun } from "./integration-store";

/**
 * 汇合（契约 §138，Armadra#1122）：真 Git，真的 `team` 派发出各自的 worktree，
 * 成员在里面提交、`report ready`，协调者 `integrate`。
 */

let fixture: AgentFixture;
let lead: string;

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

function refused(outcome: ControlOutcome): { status: number; code: string } {
  if (outcome.ok) throw new Error("expected a refusal");
  return { status: outcome.status, code: outcome.code };
}

interface Member {
  readonly id: string;
  readonly item: string;
  readonly cwd: string;
  readonly branch: string;
}

/** 三个写者：各自一条 worktree 与分支。 */
async function team(count = 3): Promise<{ runId: string; members: Member[] }> {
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
    return {
      id: row.id,
      item: row.item,
      cwd: record.expect!.cwd!,
      branch: record.expect!.branch!,
    };
  });
  return { runId: body.run, members };
}

function commitIn(member: Member, file: string, text: string): void {
  writeFileSync(join(member.cwd, file), text);
  git(member.cwd, "add", "-A");
  git(member.cwd, "commit", "-q", "-m", `edit ${file}`);
}

async function deliver(member: Member, order: number): Promise<void> {
  result(
    await run(member.id, "report", {
      state: "ready",
      summary: "all done here, committed",
    }),
  );
  // 交付时刻在同一毫秒时顺序取决于 id：让它按 `order` 固定。
  const row = taskRun(fixture.database, member.item)!;
  fixture.database
    .prepare(
      "UPDATE workflow_task_runs SET delivery_json = ? WHERE task_id = ?",
    )
    .run(
      JSON.stringify({
        ...row.delivery,
        at: new Date(Date.UTC(2026, 11, 10, 12, 0, order)).toISOString(),
      }),
      member.item,
    );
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
  lead = fixture.agentNode("lead", "ama");
  main("init", "-q", "-b", "main");
  writeFileSync(join(fixture.directory, "shared.txt"), "base\n");
  writeFileSync(join(fixture.directory, ".gitignore"), "canvas.db*\n");
  main("add", "-f", "shared.txt", ".gitignore");
  main("commit", "-q", "-m", "init");
});

afterEach(() => {
  fixture.close();
  resetSendLimits();
  resetInboxWake();
  resetWaitTrackers();
  resetIntegrateLocks();
});

describe("integrate", () => {
  it("merges delivered branches in delivery order without touching the main checkout", async () => {
    const { runId, members } = await team(3);
    const [a, b, c] = members as [Member, Member, Member];
    commitIn(a, "a.txt", "a\n");
    commitIn(b, "b.txt", "b\n");
    commitIn(c, "c.txt", "c\n");
    // 交付顺序：c、a、b。
    await deliver(c, 1);
    await deliver(a, 2);
    await deliver(b, 3);
    const before = mainFingerprint();

    const answer = result(await run(lead, "integrate", { run: runId }));

    expect(answer.status).toBe("merged");
    expect(answer.branch).toBe(`armadra/${runId}`);
    expect(
      (answer.items as { id: string; state: string }[]).map((i) => [
        i.id,
        i.state,
      ]),
    ).toEqual([
      [c.item, "merged"],
      [a.item, "merged"],
      [b.item, "merged"],
    ]);
    const checkout = join(
      fixture.directory,
      ".worktrees",
      `_integrate-${runId}`,
    );
    expect(git(checkout, "branch", "--show-current")).toBe(`armadra/${runId}`);
    const subjects = git(
      checkout,
      "log",
      "--first-parent",
      "--format=%s",
      "-3",
    ).split("\n");
    expect(subjects).toEqual([
      `Merge ${b.branch}`,
      `Merge ${a.branch}`,
      `Merge ${c.branch}`,
    ]);
    for (const file of ["a.txt", "b.txt", "c.txt"]) {
      expect(existsSync(join(checkout, file))).toBe(true);
    }
    // 主检出的 HEAD、分支与工作区前后不变，也没有 a.txt 之类漏进来。
    expect(mainFingerprint()).toBe(before);
    expect(existsSync(join(fixture.directory, "a.txt"))).toBe(false);
    const record = integrationRun(fixture.database, runId)!;
    expect(record).toMatchObject({
      status: "merged",
      branch: `armadra/${runId}`,
    });
    expect(record.headOid).toBe(git(checkout, "rev-parse", "HEAD"));
    expect(
      integrationItems(fixture.database, runId).map((i) => i.state),
    ).toEqual(["merged", "merged", "merged"]);

    // 幂等：再调一次什么都不变。
    const again = result(await run(lead, "integrate", { run: runId }));
    expect(again.status).toBe("merged");
    expect(git(checkout, "rev-parse", "HEAD")).toBe(record.headOid);
  });

  it("stops at a conflict, hands it back, and resumes after the member redelivers", async () => {
    const { runId, members } = await team(3);
    const [a, b, c] = members as [Member, Member, Member];
    commitIn(a, "a.txt", "a\n");
    commitIn(b, "shared.txt", "from b\n");
    commitIn(c, "shared.txt", "from c\n");
    await deliver(a, 1);
    await deliver(b, 2);
    await deliver(c, 3);
    const before = mainFingerprint();

    const first = result(await run(lead, "integrate", { run: runId }));
    expect(first.status).toBe("conflicted");
    const rows = first.items as {
      id: string;
      state: string;
      files?: string[];
      delivered?: string;
    }[];
    expect(rows.map((row) => row.state)).toEqual([
      "merged",
      "merged",
      "conflicted",
    ]);
    expect(rows[2]).toMatchObject({
      files: ["shared.txt"],
      delivered: "queued",
    });
    const checkout = join(
      fixture.directory,
      ".worktrees",
      `_integrate-${runId}`,
    );
    // 集成分支停在上一步：干净，没有半个合并。
    expect(git(checkout, "status", "--porcelain")).toBe("");
    expect(existsSync(join(checkout, "..", "..", ".git", "worktrees"))).toBe(
      true,
    );
    const stopped = git(checkout, "rev-parse", "HEAD");
    expect(mainFingerprint()).toBe(before);

    // 成员那一行被交回：交付未通过、报告是进度，队列里恰好一条说明。
    const handed = taskRun(fixture.database, c.item)!;
    expect(handed.status).toBe("running");
    expect(handed.delivery?.accepted).toBe(false);
    expect(handed.report?.state).toBe("progress");
    const queued = fixture.database
      .prepare(
        "SELECT body FROM agent_send_queue WHERE target_node_id = ? AND origin = 'integrate-conflict'",
      )
      .all(c.id) as { body: string }[];
    expect(queued).toHaveLength(1);
    expect(queued[0]!.body).toContain("shared.txt");
    expect(queued[0]!.body).toContain(`git merge armadra/${runId}`);

    // 没人解之前再调：原样答，不重投。
    const second = result(await run(lead, "integrate", { run: runId }));
    expect(second.status).toBe("conflicted");
    expect(
      (
        fixture.database
          .prepare(
            "SELECT COUNT(*) AS n FROM agent_send_queue WHERE target_node_id = ? AND origin = 'integrate-conflict'",
          )
          .get(c.id) as { n: number }
      ).n,
    ).toBe(1);
    expect(git(checkout, "rev-parse", "HEAD")).toBe(stopped);

    // 成员在自己的检出里合入集成分支、解决、提交、重新交付。
    expect(() => git(c.cwd, "merge", `armadra/${runId}`)).toThrow();
    writeFileSync(join(c.cwd, "shared.txt"), "resolved\n");
    git(c.cwd, "add", "-A");
    git(c.cwd, "commit", "-q", "-m", "resolve");
    await deliver(c, 4);

    const third = result(await run(lead, "integrate", { run: runId }));
    expect(third.status).toBe("merged");
    expect(
      readFileSync(join(checkout, "shared.txt"), "utf8").replace(/\r\n/g, "\n"),
    ).toBe("resolved\n");
    expect(git(checkout, "log", "--first-parent", "--format=%s", "-1")).toBe(
      `Merge ${c.branch}`,
    );
    expect(mainFingerprint()).toBe(before);
  });

  it("skips what was not accepted, moved since accept, or has no branch", async () => {
    const { runId, members } = await team(3);
    const [a, b, c] = members as [Member, Member, Member];
    commitIn(a, "a.txt", "a\n");
    await deliver(a, 1);
    // a 通过之后又提交了一次：分支顶端不再是通过时的那个。
    commitIn(a, "a2.txt", "a2\n");
    commitIn(b, "b.txt", "b\n");
    await deliver(b, 2);
    // c 没有报告。
    const answer = result(await run(lead, "integrate", { run: runId }));
    const reasons = Object.fromEntries(
      (answer.items as { id: string; state: string; reason?: string }[]).map(
        (row) => [row.id, row.reason ?? row.state],
      ),
    );
    expect(reasons).toEqual({
      [a.item]: "changed_since_accept",
      [b.item]: "merged",
      [c.item]: "not_accepted",
    });
    expect(answer.status).toBe("partial");
  });

  it("refuses what it must before touching anything", async () => {
    const { runId, members } = await team(2);
    const [a, b] = members as [Member, Member];
    commitIn(a, "a.txt", "a\n");
    await deliver(a, 1);
    const other = fixture.agentNode("other", "ama");
    expect(refused(await run(other, "integrate", { run: runId }))).toEqual({
      status: 404,
      code: "run_not_found",
    });
    expect(refused(await run(lead, "integrate", { run: "nope" })).code).toBe(
      "run_not_found",
    );
    expect(
      refused(await run(lead, "integrate", { run: runId, items: "ghost" }))
        .code,
    ).toBe("item_not_in_run");
    expect(
      refused(await run(lead, "integrate", { run: runId, resolver: other }))
        .code,
    ).toBe("item_not_in_run");
    // 主检出正签出 main：不能拿它当集成分支。
    expect(
      refused(await run(lead, "integrate", { run: runId, into: "main" })),
    ).toEqual({ status: 409, code: "integrate_branch_busy" });
    expect(integrationRun(fixture.database, runId)).toBeUndefined();

    result(await run(lead, "integrate", { run: runId, items: a.item }));
    expect(
      refused(await run(lead, "integrate", { run: runId, into: "other" })),
    ).toEqual({ status: 409, code: "integrate_branch_mismatch" });
    // 只合了 a；b 还没动。
    expect(
      integrationItems(fixture.database, runId).map((i) => i.unitId),
    ).toEqual([a.item]);
    expect(b.item).toBeDefined();
  });

  it("merges an already merged item again when the member delivers a newer, accepted tip", async () => {
    const { runId, members } = await team(2);
    const [a, b] = members as [Member, Member];
    commitIn(a, "a.txt", "a\n");
    commitIn(b, "b.txt", "b\n");
    await deliver(a, 1);
    await deliver(b, 2);
    expect(result(await run(lead, "integrate", { run: runId })).status).toBe(
      "merged",
    );
    const checkout = join(
      fixture.directory,
      ".worktrees",
      `_integrate-${runId}`,
    );
    const merges = (): number =>
      git(checkout, "log", "--first-parent", "--merges", "--format=%s")
        .split("\n")
        .filter(Boolean).length;
    expect(merges()).toBe(2);
    // 没有新交付：幂等，什么也不合。
    expect(result(await run(lead, "integrate", { run: runId })).status).toBe(
      "merged",
    );
    expect(merges()).toBe(2);
    // a 合入之后又补了一个提交并重新报告：新的顶端再合一次。
    commitIn(a, "a2.txt", "more\n");
    await deliver(a, 3);
    const again = result(await run(lead, "integrate", { run: runId }));
    expect(again.status).toBe("merged");
    expect(merges()).toBe(3);
    expect(existsSync(join(checkout, "a2.txt"))).toBe(true);
    expect(
      integrationItems(fixture.database, runId).map((i) => i.state),
    ).toEqual(["merged", "merged"]);
  });

  it("reserves the wf- run ids for the workflow engine", async () => {
    const dispatchWith = (verb: string, args: Record<string, unknown>) =>
      run(lead, verb, args);
    for (const outcome of [
      await dispatchWith("open-agent", {
        agent: "codex",
        task: "x",
        run: "wf-abc",
      }),
      await dispatchWith("team", {
        member: ["claude|写|t0"],
        run: "wf-abc",
      }),
    ]) {
      expect(refused(outcome)).toMatchObject({
        status: 400,
        code: "bad_request",
      });
    }
  });

  it("lets only the run's coordinator integrate: a workflow run's items belong to its sticky", async () => {
    const sticky = fixture.stickyNode("anchor", "workflow run");
    const member = fixture.agentNode("api", "claude");
    recordTaskStart(fixture.database, {
      taskId: "wf-r1-a",
      coordinatorNodeId: sticky,
      runnerId: "workflow",
      nodeId: member,
      now: Date.now(),
      runId: "wf-r1",
    });
    expect(
      refused(await run(lead, "integrate", { run: "wf-r1" })),
    ).toMatchObject({
      status: 404,
      code: "run_not_found",
    });
    // 便签自己（引擎用的身份）过了身份核对，才轮到后面的前置检查。
    await expect(
      integrateRun(fixture.collab, {
        coordinatorNodeId: sticky,
        runId: "wf-r1",
      }),
    ).rejects.toMatchObject({ code: "integrate_no_baseline" });
  });

  it("refuses a second call while one is running", async () => {
    const { runId, members } = await team(2);
    commitIn(members[0]!, "a.txt", "a\n");
    await deliver(members[0]!, 1);
    const first = run(lead, "integrate", { run: runId });
    const second = await run(lead, "integrate", { run: runId });
    expect(refused(second)).toEqual({ status: 409, code: "integrate_busy" });
    expect(result(await first).status).toBe("partial");
  });

  it("does nothing on a dry run", async () => {
    const { runId, members } = await team(2);
    commitIn(members[0]!, "a.txt", "a\n");
    await deliver(members[0]!, 1);
    const answer = result(
      await run(lead, "integrate", { run: runId, "dry-run": true }),
    );
    expect(answer.dryRun).toBe(true);
    expect((answer.items as { state: string }[])[0]!.state).toBe("pending");
    expect(integrationRun(fixture.database, runId)).toBeUndefined();
    expect(
      existsSync(join(fixture.directory, ".worktrees", `_integrate-${runId}`)),
    ).toBe(false);
  });

  it("appends the integration branch to a result notice", async () => {
    const { runId, members } = await team(2);
    const [a, b] = members as [Member, Member];
    commitIn(a, "a.txt", "a\n");
    commitIn(b, "b.txt", "b\n");
    await deliver(a, 1);
    await deliver(b, 2);
    const before = result(
      await run(lead, "notify", {
        purpose: "result",
        item: a.item,
        text: "第一条",
      }),
    );
    expect(before.id).toBeDefined();
    const text = (id: string): string =>
      (
        fixture.database
          .prepare("SELECT text FROM router_replies WHERE id = ?")
          .get(id) as { text: string }
      ).text;
    expect(text(before.id as string)).toBe("第一条");
    result(await run(lead, "integrate", { run: runId }));
    const after = result(
      await run(lead, "notify", {
        purpose: "result",
        item: b.item,
        text: "第二条",
      }),
    );
    const head = integrationRun(fixture.database, runId)!.headOid.slice(0, 7);
    expect(text(after.id as string)).toBe(
      `第二条\n集成分支：armadra/${runId} @ ${head}（未推送）`,
    );
  });

  describe("--check", () => {
    function configure(command: string | undefined): void {
      (
        fixture.collab.settings as {
          integrateCheck?: (id: string) => string | undefined;
        }
      ).integrateCheck = () => command;
    }

    it("records the exit code and duration, never the output", async () => {
      configure(
        process.platform === "win32"
          ? "echo secret-output & exit /b 3"
          : "echo secret-output; exit 3",
      );
      const { runId, members } = await team(2);
      commitIn(members[0]!, "a.txt", "a\n");
      await deliver(members[0]!, 1);
      const answer = result(
        await run(lead, "integrate", { run: runId, check: true }),
      );
      expect(answer.check).toMatchObject({ exitCode: 3, timedOut: false });
      const record = integrationRun(fixture.database, runId)!;
      expect(record.check).toMatchObject({
        exitCode: 3,
        headOid: record.headOid,
      });
      const stored = fixture.database
        .prepare("SELECT check_json FROM integration_runs WHERE run_id = ?")
        .get(runId) as { check_json: string };
      expect(stored.check_json).not.toContain("secret-output");
      // 失败不回滚：已合入的还是合入的。
      expect(integrationItems(fixture.database, runId)[0]!.state).toBe(
        "merged",
      );
    });

    it("answers check null when nothing is configured", async () => {
      configure(undefined);
      const { runId, members } = await team(2);
      commitIn(members[0]!, "a.txt", "a\n");
      await deliver(members[0]!, 1);
      const answer = result(
        await run(lead, "integrate", { run: runId, check: true }),
      );
      expect(answer.check).toBeNull();
      expect(answer.warnings).toMatchObject([{ code: "check_unconfigured" }]);
    });

    it("records a timeout", async () => {
      configure(
        process.platform === "win32" ? "ping -n 30 127.0.0.1 >nul" : "sleep 30",
      );
      const { runId, members } = await team(2);
      commitIn(members[0]!, "a.txt", "a\n");
      await deliver(members[0]!, 1);
      const answer = await integrateRun(fixture.collab, {
        coordinatorNodeId: lead,
        runId,
        check: true,
        checkTimeoutMs: 300,
      });
      expect(answer.check).toMatchObject({ timedOut: true, exitCode: null });
    });

    it("keeps node tokens and secrets out of the environment", () => {
      expect(
        checkEnvironment({
          PATH: "/bin",
          ARMADRA_NODE_TOKEN: "x",
          GITHUB_TOKEN: "y",
          MY_API_KEY: "z",
          HOME: "/h",
        }),
      ).toEqual({ PATH: "/bin", HOME: "/h" });
    });
  });

  it("answers the same through the core function", async () => {
    const { runId, members } = await team(2);
    commitIn(members[0]!, "a.txt", "a\n");
    await deliver(members[0]!, 1);
    const answer = await integrateRun(fixture.collab, {
      coordinatorNodeId: lead,
      runId,
    });
    expect(answer.items[0]).toMatchObject({
      id: members[0]!.item,
      state: "merged",
    });
  });
});
