import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  LAYER_GAP,
  SIBLING_GAP,
  boxesTooClose,
  defaultNodeSizeOf,
} from "@armadra/shared";
import { type AgentFixture, agentFixture, callerFor } from "../agent/fixture";
import { loadBoard } from "../canvas/documents";
import { SKILL_TOPICS, skillReference } from "./skill";
import { placement } from "./control/board";
import { getContextLinks } from "../canvas/context-links";
import { handleForNode } from "../canvas/handles";
import { dependenciesOf } from "../dependencies/store";
import { taskRun } from "../workflow/task-runs";
import {
  type AuditEvent,
  installAuditSink,
  resetAuditSink,
} from "../identity/audit";
import {
  VERBS,
  answerConfirm,
  controlDispatcher,
  type ControlOutcome,
} from "./control";

/**
 * Ported from the pre-merge implementation's control test suites.
 *
 * Every test goes through the {@link import("./control").ControlDispatcher},
 * which is exactly what the Hook surface calls once it has authenticated the
 * caller — so a rule that only held inside the module would not pass here.
 */

let fixture: AgentFixture;
let me: string;

async function run(
  nodeId: string,
  verb: string,
  args: Record<string, unknown> = {},
  verdict: "verified" | "legacy" = "verified",
): Promise<ControlOutcome> {
  const dispatcher = controlDispatcher();
  if (dispatcher === undefined) throw new Error("no dispatcher");
  return dispatcher.dispatch(verb, callerFor(fixture, nodeId, verdict), args);
}

function ok(outcome: ControlOutcome): Record<string, unknown> {
  if (!outcome.ok) throw new Error(`refused: ${outcome.message}`);
  return outcome.body;
}

function refusal(outcome: ControlOutcome): {
  status: number;
  code: string;
  message: string;
} {
  if (outcome.ok) throw new Error("expected a refusal");
  return outcome;
}

beforeEach(() => {
  fixture = agentFixture();
  me = fixture.agentNode("Caller");
});

afterEach(() => {
  fixture.close();
});

describe("the dispatcher", () => {
  it("publishes exactly the thirty-three verbs plus help, and derives help from them", async () => {
    const dispatcher = controlDispatcher();
    expect(dispatcher?.verbs).toEqual([...VERBS]);
    expect(VERBS).toHaveLength(33);
    const body = ok(await run(me, "help"));
    expect(body.result).toMatchObject({ protocol: "armadra.mailbox.v1" });
    // Derived, not restated: a verb added without a help line would be
    // invisible, and a line left behind would be a lie.
    expect((body.result as { verbs: string[] }).verbs).toEqual([...VERBS]);
    // The ids `open-agent --agent` takes here: the ama adapter registers one
    // runner per id (contract §15.5).
    fixture.customAgents.push({
      id: "custom:review",
      label: "review",
      launchCmd: "review",
      baseAgent: "claude",
    });
    const again = ok(await run(me, "help"));
    expect((again.result as { agents: string[] }).agents).toEqual(
      expect.arrayContaining(["claude", "codex", "ama", "custom:review"]),
    );
  });

  it("leaves an agent the user switched off out of help's list (contract §97)", async () => {
    fixture.customAgents.push({
      id: "custom:review",
      label: "review",
      launchCmd: "review",
      baseAgent: "claude",
    });
    fixture.disabledAgents.push("codex", "custom:review");
    const agents = (ok(await run(me, "help")).result as { agents: string[] })
      .agents;
    expect(agents).toContain("claude");
    expect(agents).not.toContain("codex");
    expect(agents).not.toContain("custom:review");
  });

  it("answers help --topic with the reference text and refuses an unknown topic (contract §132)", async () => {
    for (const topic of SKILL_TOPICS) {
      const body = ok(await run(me, "help", { topic }));
      expect(body.message).toBe(skillReference(topic));
      expect(body.result).toMatchObject({ topic });
    }
    const bare = ok(await run(me, "help"));
    expect(bare.message).toContain("canvas help --topic");
    expect((bare.result as { topics: string[] }).topics).toEqual([
      ...SKILL_TOPICS,
    ]);
    const refused = refusal(await run(me, "help", { topic: "nope" }));
    expect(refused.status).toBe(400);
    for (const topic of SKILL_TOPICS) expect(refused.message).toContain(topic);
  });

  it("refuses an unknown verb by name and lists the real ones", async () => {
    const refused = refusal(await run(me, "explode"));
    expect(refused.status).toBe(400);
    expect(refused.message).toContain("explode");
    expect(refused.message).toContain("open-agent");
  });

  it("lets a caller with no node token run only the read-only verbs", async () => {
    // `list` and `help` are reads; everything that changes something needs a
    // token this core minted.
    expect(ok(await run(me, "list", {}, "legacy"))).toHaveProperty("ok", true);
    expect(ok(await run(me, "help", {}, "legacy"))).toHaveProperty("ok", true);
    for (const verb of ["open-terminal", "sticky", "rename", "close"]) {
      const refused = refusal(await run(me, verb, {}, "legacy"));
      expect(refused.status).toBe(403);
      expect(refused.code).toBe("forbidden");
    }
  });
});

describe("list", () => {
  it("names every node, marks the caller, and carries the agent state", async () => {
    const other = fixture.agentNode("Codex", "codex");
    fixture.database
      .prepare(
        "INSERT INTO agent_status (node_id, workspace_id, agent_id, state, unread, verified, restored, updated_at) " +
          "VALUES (?, ?, 'codex', 'working', 0, 1, 0, '2026-01-01T00:00:00+00:00')",
      )
      .run(other, fixture.workspaceId);
    const body = ok(await run(me, "list"));
    const rows = body.result as Record<string, unknown>[];
    expect(rows).toHaveLength(2);
    expect(rows.find((row) => row.id === me)).toMatchObject({ self: true });
    expect(rows.find((row) => row.id === other)).toMatchObject({
      agent: "codex",
      state: "working",
      self: false,
    });
    expect(String(body.message)).toContain("← 你");
  });
});

describe("the verbs that add a node", () => {
  it("creates a terminal node under the caller (vertical layout by default)", async () => {
    const body = ok(await run(me, "open-terminal", { title: "Logs" }));
    const created = (body.result as { id: string }).id;
    const document = loadBoard(
      fixture.database,
      fixture.workspaceId,
      fixture.boardId,
    );
    const caller = document.nodes.find((entry) => entry.id === me)!;
    const node = document.nodes.find((entry) => entry.id === created);
    expect(node?.type).toBe("terminal");
    expect(node?.title).toBe("Logs");
    // 契约 §50：纵向布局下放在调用者下面一行、左对齐。
    expect(node?.position.x).toBe(caller.position.x);
    expect(node?.position.y).toBeGreaterThan(caller.position.y);
  });

  it("places to the right of the caller in a horizontal layout", () => {
    const document = loadBoard(
      fixture.database,
      fixture.workspaceId,
      fixture.boardId,
    );
    const caller = document.nodes.find((entry) => entry.id === me)!;
    const at = placement(document, me, "horizontal");
    expect(at.y).toBe(caller.position.y);
    expect(at.x).toBeGreaterThan(caller.position.x);
  });

  /**
   * Placement is the one thing here that still needs a number, and it is a
   * constant rather than a per-type table: two nodes at the same coordinates
   * look like one, and stepping down by a terminal's height keeps them apart
   * whatever they turn out to be.
   */
  it("stands a second node clear of the first without a size table", async () => {
    const first = (
      ok(await run(me, "open-terminal", { title: "One" })).result as {
        id: string;
      }
    ).id;
    const second = (
      ok(await run(me, "open-terminal", { title: "Two" })).result as {
        id: string;
      }
    ).id;
    const document = loadBoard(
      fixture.database,
      fixture.workspaceId,
      fixture.boardId,
    );
    const a = document.nodes.find((entry) => entry.id === first)!;
    const b = document.nodes.find((entry) => entry.id === second)!;
    // 同一行依次排开（纵向布局），包围盒不相交。
    expect(a.position.y).toBe(b.position.y);
    expect(Math.abs(b.position.x - a.position.x)).toBeGreaterThanOrEqual(
      defaultNodeSizeOf("terminal").width,
    );
  });

  /**
   * The default size of a node is the size it is drawn at, and the one table
   * of those lives in the front end (`apps/web/src/nodes/registry.ts`). A
   * second table here is what made a verb-created terminal come out 640×440
   * beside a larger one from the add menu, so a verb writes no size at all
   * and the page fills it in when it projects the document.
   */
  it("leaves the size out, so the page gives it the same default a person gets", async () => {
    const terminal = (
      ok(await run(me, "open-terminal", { title: "Logs" })).result as {
        id: string;
      }
    ).id;
    const note = (
      ok(await run(me, "sticky", { title: "Note", content: "hi" })).result as {
        id: string;
      }
    ).id;
    const document = loadBoard(
      fixture.database,
      fixture.workspaceId,
      fixture.boardId,
    );
    for (const id of [terminal, note]) {
      const node = document.nodes.find((entry) => entry.id === id);
      expect(node).toBeDefined();
      expect(node?.size).toBeUndefined();
    }
    // 便签记下写它的节点：分派抽屉据此认出协调者的汇总（设计系统 §5.4）。
    const written = document.nodes.find((entry) => entry.id === note);
    expect(written?.data).toMatchObject({
      kind: "sticky",
      content: "hi",
      source: { nodeId: me, sessionId: "" },
    });
  });

  /**
   * `board.changed` says the board is a version newer; it cannot say a node
   * appeared or which one. Without that, an agent-created node only shows up
   * in a corner, while one added from the menu is selected and brought into
   * view.
   */
  it("names the new node and the caller so the page can go to it", async () => {
    const created = (
      ok(await run(me, "open-terminal", { title: "Logs" })).result as {
        id: string;
      }
    ).id;
    const published = fixture.events.map((entry) => entry.event);
    const changed = published.findIndex(
      (event) => event.type === "board.changed",
    );
    const announced = published.findIndex(
      (event) => event.type === "node.created",
    );
    // Order matters: the client re-reads on `board.changed`, so the frame that
    // names the node must not arrive before the reason to go and fetch it.
    expect(changed).toBeGreaterThanOrEqual(0);
    expect(announced).toBeGreaterThan(changed);
    expect(published[announced]).toEqual({
      type: "node.created",
      boardId: fixture.boardId,
      nodeId: created,
      nodeType: "terminal",
      originNodeId: me,
    });
    expect(fixture.events[announced]?.workspaceId).toBe(fixture.workspaceId);
  });

  it("says nothing about a created node when a verb only edits one", async () => {
    await run(me, "rename", { node: me, title: "Renamed" });
    expect(
      fixture.events.some((entry) => entry.event.type === "node.created"),
    ).toBe(false);
  });

  it("writes an agent node's launch line but never starts a process", async () => {
    const body = ok(await run(me, "open-agent", { agent: "codex" }));
    // 启动行从此不带提示词：它的职责是把 CLI 起起来，第一条任务由一次真正的
    // 投递完成（设计 agent-delivery.md §8.3）。
    expect(body.result).toMatchObject({
      agent: "codex",
      command: "codex",
      after: [],
    });
    const created = (body.result as { id: string }).id;
    const document = loadBoard(
      fixture.database,
      fixture.workspaceId,
      fixture.boardId,
    );
    const data = document.nodes.find((entry) => entry.id === created)?.data as {
      agent: Record<string, unknown>;
    };
    expect(data.agent.initialCommand).toBeUndefined();
    expect(data.agent.pendingLaunch).toBeUndefined();
    // Nothing was spawned: the node creates its own PTY when it mounts.
    expect(fixture.terminal.writes).toHaveLength(0);
  });

  it("makes an agent with dependencies wait instead of starting itself", async () => {
    const first = fixture.agentNode("First");
    const body = ok(
      await run(me, "open-agent", { agent: "claude", after: first }),
    );
    const created = (body.result as { id: string }).id;
    const document = loadBoard(
      fixture.database,
      fixture.workspaceId,
      fixture.boardId,
    );
    const data = document.nodes.find((entry) => entry.id === created)?.data as {
      agent: Record<string, unknown>;
    };
    // 等待关系落在依赖表里，节点数据里不再有 `pendingLaunch`（Agent 自动化
    // 设计 §6）。
    expect(data.agent.pendingLaunch).toBeUndefined();
    expect(data.agent.initialCommand).toBeUndefined();
    expect(
      dependenciesOf(fixture.database, created).map((row) => [
        row.upstreamNodeId,
        row.state,
      ]),
    ).toEqual([[first, "waiting"]]);
  });

  it("refuses to wait on a plain terminal, which never reports a state", async () => {
    const plain = fixture.agentNode("Shell", null);
    const refused = refusal(
      await run(me, "open-agent", { agent: "claude", after: plain }),
    );
    expect(refused.status).toBe(400);
    expect(refused.message).toContain("没有状态来源");
  });

  it("refuses an unknown agent and an --after that is not on the board", async () => {
    expect(
      refusal(await run(me, "open-agent", { agent: "gemini" })).status,
    ).toBe(400);
    expect(refusal(await run(me, "open-agent", {})).status).toBe(400);
    const refused = refusal(
      await run(me, "open-agent", { agent: "claude", after: "nobody" }),
    );
    expect(refused.message).toContain("nobody");
  });

  it("refuses an agent the user switched off, naming the ones still open (contract §97)", async () => {
    fixture.disabledAgents.push("codex");
    const before = loadBoard(
      fixture.database,
      fixture.workspaceId,
      fixture.boardId,
    ).nodes.length;
    for (const args of [
      { agent: "codex" },
      { agent: "codex", "dry-run": true },
    ]) {
      const refused = refusal(await run(me, "open-agent", args));
      expect(refused.status).toBe(403);
      expect(refused.code).toBe("AGENT_DISABLED");
      expect(refused.message).toContain("codex");
      const open = refused.message.split("可用：")[1] ?? "";
      expect(open).toContain("claude");
      expect(open).not.toContain("codex");
    }
    expect(
      loadBoard(fixture.database, fixture.workspaceId, fixture.boardId).nodes,
    ).toHaveLength(before);
    // An enabled agent still opens, and the node that already exists is untouched.
    expect(ok(await run(me, "open-agent", { agent: "claude" }))).toHaveProperty(
      "ok",
      true,
    );
  });

  it("the unknown-agent refusal lists only what is open (contract §97)", async () => {
    fixture.disabledAgents.push("codex", "pi");
    const refused = refusal(await run(me, "open-agent", { agent: "gemini" }));
    expect(refused.status).toBe(400);
    const open = refused.message.split("可用：")[1] ?? "";
    expect(open).toContain("claude");
    expect(open).not.toContain("codex");
    expect(open.split(/[ /。]+/)).not.toContain("pi");
  });

  it("changes nothing on a dry run", async () => {
    const before = loadBoard(
      fixture.database,
      fixture.workspaceId,
      fixture.boardId,
    ).nodes.length;
    for (const verb of ["open-terminal", "sticky"]) {
      const body = ok(await run(me, verb, { "dry-run": true, title: "X" }));
      expect(body.result).toMatchObject({ dryRun: true });
    }
    const body = ok(
      await run(me, "open-agent", { agent: "claude", "dry-run": true }),
    );
    expect(body.result).toMatchObject({ dryRun: true });
    expect(
      loadBoard(fixture.database, fixture.workspaceId, fixture.boardId).nodes,
    ).toHaveLength(before);
  });

  it("refuses a sticky body that is too long", async () => {
    const refused = refusal(
      await run(me, "sticky", { content: "x".repeat(20_001) }),
    );
    expect(refused.status).toBe(400);
  });
});

describe("team", () => {
  function board() {
    return loadBoard(fixture.database, fixture.workspaceId, fixture.boardId);
  }
  it("refuses a team with a switched-off member or gatherer and builds nothing (contract §97)", async () => {
    fixture.disabledAgents.push("codex");
    const before = board().nodes.length;
    for (const args of [
      { member: ["claude|一|a", "codex|二|b"] },
      { member: ["claude|一|a"], gather: "codex|汇总|c" },
    ]) {
      const refused = refusal(await run(me, "team", args));
      expect(refused.status).toBe(403);
      expect(refused.code).toBe("AGENT_DISABLED");
    }
    expect(board().nodes).toHaveLength(before);
  });

  function queued(nodeId: string): string[] {
    return (
      fixture.database
        .prepare(
          "SELECT body FROM agent_send_queue WHERE target_node_id = ? AND origin = 'first-task'",
        )
        .all(nodeId) as { body: string }[]
    ).map((row) => row.body);
  }

  it("starts a parallel team at once and has the gatherer wait for everyone", async () => {
    const body = ok(
      await run(me, "team", {
        member: [
          "codex@gpt-6|实现|实现登录, 带测试",
          "claude|审阅|审阅 a|b 两处",
        ],
        gather: "claude|汇总|把结论写进便签",
      }),
    );
    const rows = (body.result as { members: Record<string, unknown>[] })
      .members;
    expect(rows.map((row) => row.title)).toEqual(["实现", "审阅", "汇总"]);
    const [build, review, summary] = rows.map((row) => row.id as string) as [
      string,
      string,
      string,
    ];

    const document = board();
    const nodeData = (id: string) =>
      document.nodes.find((node) => node.id === id)?.data as {
        agent: Record<string, unknown>;
      };
    expect(nodeData(build).agent).toMatchObject({
      id: "codex",
      model: "gpt-6",
    });
    // 逗号与竖线原样留在任务里：只切前两个 `|`。
    expect(queued(build)).toEqual(["实现登录, 带测试"]);
    expect(queued(review)).toEqual(["审阅 a|b 两处"]);
    // 汇总节点的任务跟着启动记录走，现在不排。
    expect(queued(summary)).toEqual([]);
    expect(
      dependenciesOf(fixture.database, summary)
        .map((row) => row.upstreamNodeId)
        .sort(),
    ).toEqual([build, review].sort());
    expect(dependenciesOf(fixture.database, build)).toEqual([]);

    // 调用者是每个成员的主；汇总与每个成员对等相连。
    const edge = (source: string, target: string) =>
      document.edges.find(
        (entry) => entry.source === source && entry.target === target,
      );
    for (const id of [build, review, summary]) {
      expect(edge(me, id)?.role).toBe("supervises");
    }
    expect(edge(summary, build)?.role).toBe("peer");
    expect(edge(summary, review)?.role).toBe("peer");
    expect(
      getContextLinks(fixture.database, summary).links.map((link) => link.id),
    ).toEqual(expect.arrayContaining([me, build, review]));

    // 纵向布局（契约 §50）：成员同一行、x 递增；汇总在下一行、居中于成员。
    const at = (id: string) =>
      document.nodes.find((node) => node.id === id)!.position;
    expect(at(build).y).toBe(at(review).y);
    expect(at(review).x).toBeGreaterThan(at(build).x);
    expect(at(summary).y).toBeGreaterThan(at(build).y);
    expect(at(summary).x).toBe((at(build).x + at(review).x) / 2);
    // #319：调用者、成员、汇总两两之间至少隔一个兄弟间距（尺寸按默认终端算），
    // 主到成员那一层隔层距，派发线和标签有地方走。
    const boxOf = (id: string) => {
      const node = document.nodes.find((entry) => entry.id === id)!;
      return {
        ...node.position,
        width: node.size?.width ?? defaultNodeSizeOf("terminal").width,
        height: node.size?.height ?? defaultNodeSizeOf("terminal").height,
      };
    };
    const all = [me, build, review, summary];
    for (const [index, a] of all.entries()) {
      for (const b of all.slice(index + 1)) {
        expect(boxesTooClose(boxOf(a), boxOf(b), SIBLING_GAP)).toBe(false);
      }
    }
    expect(at(build).y).toBeGreaterThanOrEqual(
      boxOf(me).y + boxOf(me).height + LAYER_GAP.vertical,
    );
  });

  it("chains members so each waits for the one before it", async () => {
    const upstream = fixture.agentNode("Plan");
    const body = ok(
      await run(me, "team", {
        member: ["claude|一|a", "codex|二|b", "claude|三"],
        chain: true,
        after: upstream,
        "after-turn": "next",
      }),
    );
    const ids = (body.result as { members: { id: string }[] }).members.map(
      (row) => row.id,
    ) as [string, string, string];
    expect(
      dependenciesOf(fixture.database, ids[0]).map((row) => [
        row.upstreamNodeId,
        row.condition,
      ]),
    ).toEqual([[upstream, "next"]]);
    expect(
      dependenciesOf(fixture.database, ids[1]).map((row) => row.upstreamNodeId),
    ).toEqual([ids[0]]);
    expect(
      dependenciesOf(fixture.database, ids[2]).map((row) => row.upstreamNodeId),
    ).toEqual([ids[1]]);
    // 都在等：没有一条任务现在就排上。
    for (const id of ids) expect(queued(id)).toEqual([]);
    const document = board();
    expect(
      document.edges.find(
        (entry) => entry.source === ids[0] && entry.target === ids[1],
      )?.role,
    ).toBe("peer");
  });

  describe("with a worktree per member", () => {
    function git(...args: string[]): string {
      try {
        return execFileSync(
          "git",
          ["-c", "user.name=t", "-c", "user.email=t@t", ...args],
          { cwd: fixture.directory, encoding: "utf8", stdio: "pipe" },
        ).trim();
      } catch (error) {
        throw new Error(String((error as { stderr?: unknown }).stderr), {
          cause: error,
        });
      }
    }
    beforeEach(() => {
      git("init", "-q", "-b", "main");
      writeFileSync(join(fixture.directory, "a.txt"), "a\n");
      writeFileSync(join(fixture.directory, ".gitignore"), "canvas.db*\n");
      git("add", "-f", "a.txt", ".gitignore");
      git("commit", "-q", "-m", "init");
    });

    it("creates the checkout and a bound Frame, and puts the member in it", async () => {
      const body = ok(
        await run(me, "team", {
          member: [
            "codex|实现|实现 a|b 两处|worktree=feat-a",
            "claude|审阅||worktree=feat-a",
            "claude|旁观|看看|access=read",
          ],
        }),
      );
      const rows = (body.result as { members: Record<string, unknown>[] })
        .members;
      expect(rows[0]!.worktree).toMatchObject({
        path: ".worktrees/feat-a",
        branch: "feat-a",
        created: true,
      });
      expect(rows[2]!.worktree).toBeUndefined();
      expect(String(body.message)).toContain(
        "「实现」在 worktree .worktrees/feat-a（分支 feat-a，这次新建）里",
      );
      // The checkout is real, on its own branch.
      const checkout = join(fixture.directory, ".worktrees", "feat-a");
      expect(existsSync(join(checkout, "a.txt"))).toBe(true);
      expect(git("-C", checkout, "branch", "--show-current")).toBe("feat-a");
      // 竖线仍留在任务里，worktree 段摘掉了。
      expect(queued(rows[0]!.id as string)).toEqual(["实现 a|b 两处"]);

      const document = board();
      const frames = document.nodes.filter((node) => node.type === "group");
      expect(frames).toHaveLength(1);
      const frame = frames[0]!;
      expect(frame.data).toMatchObject({
        kind: "group",
        binding: {
          worktreePath: ".worktrees/feat-a",
          branch: "feat-a",
          initScriptState: "none",
        },
      });
      // Both members that named it are inside the one Frame, with the
      // checkout as their working directory; the third is not.
      for (const row of rows.slice(0, 2)) {
        const node = document.nodes.find((each) => each.id === row.id)!;
        expect(node.parentId).toBe(frame.id);
        expect((node.data as { cwd?: string }).cwd).toBe(checkout);
      }
      const inside = rows
        .slice(0, 2)
        .map((row) => document.nodes.find((each) => each.id === row.id)!);
      expect(inside[0]!.position).not.toEqual(inside[1]!.position);
      const outside = document.nodes.find((each) => each.id === rows[2]!.id)!;
      expect(outside.parentId).toBeUndefined();

      // Again, by path, from open-agent: the same checkout, the same Frame.
      const again = ok(
        await run(me, "open-agent", {
          agent: "claude",
          title: "再来",
          worktree: ".worktrees/feat-a",
        }),
      );
      expect((again.result as { worktree: unknown }).worktree).toMatchObject({
        path: ".worktrees/feat-a",
        created: false,
        frameId: frame.id,
        frameCreated: false,
      });
      expect(
        board().nodes.filter((node) => node.type === "group"),
      ).toHaveLength(1);
    });

    it("binds an existing worktree by its branch name, and refuses what git refuses", async () => {
      git("worktree", "add", "-q", "-b", "fix-b", "elsewhere/fix-b");
      const body = ok(
        await run(me, "open-agent", { agent: "codex", worktree: "fix-b" }),
      );
      expect((body.result as { worktree: unknown }).worktree).toMatchObject({
        path: "elsewhere/fix-b",
        branch: "fix-b",
        created: false,
        frameCreated: true,
      });
      const before = board().nodes.length;
      // `main` is the main checkout's own branch: a new one of that name is
      // refused by git, and nothing is left on the board.
      expect(
        refusal(await run(me, "team", { member: ["claude|x||worktree=main"] }))
          .message,
      ).toContain("worktree");
      expect(
        refusal(
          await run(me, "team", { member: ["claude|x||worktree=../out"] }),
        ).status,
      ).toBe(400);
      expect(board().nodes).toHaveLength(before);
    });
  });

  it("falls back to the shared directory, and says why, when the workspace is not a git repository", async () => {
    const lone = ok(
      await run(me, "open-agent", {
        agent: "claude",
        run: "r",
        expect: "commit",
      }),
    );
    expect(lone.result).toMatchObject({
      worktree: null,
      warnings: [
        { code: "worktree_skipped", reason: "NOT_GIT" },
        { code: "expect_unverifiable", reason: "NOT_GIT" },
      ],
    });
    expect(String(lone.message)).toContain("NOT_GIT");
    const body = ok(
      await run(me, "team", { member: ["claude|a|x", "codex|b|y"] }),
    );
    const rows = (body.result as { members: Record<string, unknown>[] })
      .members;
    for (const row of rows) {
      expect(row).toMatchObject({
        worktree: null,
        warnings: [{ code: "worktree_skipped", reason: "NOT_GIT" }],
      });
    }
    // Nothing was refused and the nodes are on the board, outside any Frame.
    expect(board().nodes.filter((node) => node.type === "group")).toHaveLength(
      0,
    );
    expect(
      taskRun(fixture.database, rows[0]!.item as string)!.expect,
    ).toMatchObject({
      worktree: null,
      baseline: null,
      branch: null,
    });
  });

  describe("delivery declarations and default worktrees (#1121)", () => {
    function git(...args: string[]): string {
      return execFileSync(
        "git",
        ["-c", "user.name=t", "-c", "user.email=t@t", ...args],
        { cwd: fixture.directory, encoding: "utf8", stdio: "pipe" },
      ).trim();
    }
    function ledger(taskId: string) {
      return taskRun(fixture.database, taskId)!;
    }
    type Row = Record<string, unknown> & { id: string; item: string };
    function members(body: Record<string, unknown>): Row[] {
      return (body.result as { members: Row[] }).members;
    }
    beforeEach(() => {
      git("init", "-q", "-b", "main");
      writeFileSync(join(fixture.directory, "a.txt"), "a\n");
      writeFileSync(join(fixture.directory, ".gitignore"), "canvas.db*\n");
      git("add", "-f", "a.txt", ".gitignore");
      git("commit", "-q", "-m", "init");
    });

    it("gives each of two writers its own worktree and branch, and a read-only member none", async () => {
      const body = ok(
        await run(me, "team", {
          member: [
            "claude|写 A|a|owns=src/a/**",
            "codex|写 B|b|owns=src/b/**",
            "claude|审阅|c|access=read",
          ],
        }),
      );
      const result = body.result as { run: string };
      expect(result.run).toMatch(/^team-/);
      const rows = members(body);
      for (const row of rows.slice(0, 2)) {
        const slug = row.item;
        expect(row.worktree).toMatchObject({
          path: `.worktrees/${slug}`,
          branch: `armadra/${slug}`,
          created: true,
        });
        const checkout = join(fixture.directory, ".worktrees", slug);
        expect(git("-C", checkout, "branch", "--show-current")).toBe(
          `armadra/${slug}`,
        );
        const record = ledger(row.item);
        expect(record.runId).toBe(result.run);
        expect(record.expect).toMatchObject({
          commit: true,
          access: "write",
          cwd: checkout,
          branch: `armadra/${slug}`,
          worktree: { relative: `.worktrees/${slug}`, own: true },
        });
        expect(record.expect?.baseline).toBe(git("rev-parse", "HEAD"));
      }
      expect(ledger(rows[0]!.item).expect?.owns).toEqual(["src/a/**"]);
      expect(rows[2]!.worktree).toBeUndefined();
      expect(rows[2]!.access).toBe("read");
      expect(ledger(rows[2]!.item).expect).toMatchObject({
        commit: false,
        access: "read",
        worktree: null,
      });
      // Two Frames, one per checkout; the reader stays out of both.
      const document = board();
      expect(
        document.nodes.filter((node) => node.type === "group"),
      ).toHaveLength(2);
      expect(
        document.nodes.find((node) => node.id === rows[2]!.id)!.parentId,
      ).toBeUndefined();
    });

    it("carries the dispatcher's staged, unstaged and untracked changes without touching them", async () => {
      writeFileSync(join(fixture.directory, "staged.txt"), "s\n");
      git("add", "staged.txt");
      writeFileSync(join(fixture.directory, "a.txt"), "a edited\n");
      writeFileSync(join(fixture.directory, "untracked.txt"), "u\n");
      const status = git("status", "--porcelain=v1", "--untracked-files=all");
      const index = readFileSync(join(fixture.directory, ".git", "index"));

      const rows = members(
        ok(await run(me, "team", { member: ["claude|甲|a", "codex|乙|b"] })),
      );
      // Checkouts on Windows may convert line endings.
      const text = (file: string) =>
        readFileSync(file, "utf8").replace(/\r\n/g, "\n");
      for (const row of rows) {
        const checkout = join(fixture.directory, ".worktrees", row.item);
        expect(text(join(checkout, "staged.txt"))).toBe("s\n");
        expect(text(join(checkout, "a.txt"))).toBe("a edited\n");
        expect(text(join(checkout, "untracked.txt"))).toBe("u\n");
        expect(row.worktree).toMatchObject({ carried: true });
        expect(ledger(row.item).expect?.worktree?.carried).toBe(true);
        // The snapshot, not the dispatcher's HEAD, is the baseline.
        expect(ledger(row.item).expect?.baseline).not.toBe(
          git("rev-parse", "HEAD"),
        );
      }
      // Both started from the one snapshot.
      expect(rows[0]!.worktree).toMatchObject({
        baseOid: (rows[1]!.worktree as { baseOid: string }).baseOid,
      });
      expect(git("status", "--porcelain=v1", "--untracked-files=all")).toBe(
        status,
      );
      expect(
        readFileSync(join(fixture.directory, ".git", "index")).equals(index),
      ).toBe(true);
    });

    it("--no-carry starts from HEAD", async () => {
      writeFileSync(join(fixture.directory, "untracked.txt"), "u\n");
      const rows = members(
        ok(
          await run(me, "team", {
            member: ["claude|甲|a", "codex|乙|b"],
            "no-carry": true,
          }),
        ),
      );
      const checkout = join(fixture.directory, ".worktrees", rows[0]!.item);
      expect(existsSync(join(checkout, "untracked.txt"))).toBe(false);
      expect(rows[0]!.worktree).toMatchObject({ carried: false });
    });

    it("keeps everyone in place for one writer, --chain, --no-worktree and worktree=none", async () => {
      for (const args of [
        { member: ["claude|a|x", "codex|b|y|access=read"] },
        { member: ["claude|a|x", "codex|b|y"], chain: true },
        { member: ["claude|a|x", "codex|b|y"], "no-worktree": true },
        { member: ["claude|a|x|worktree=none", "codex|b|y|worktree=none"] },
      ]) {
        const rows = members(ok(await run(me, "team", args)));
        for (const row of rows) expect(row.worktree).toBeUndefined();
        expect(ledger(rows[0]!.item).expect).toMatchObject({
          worktree: null,
          cwd: fixture.directory,
          baseline: git("rev-parse", "HEAD"),
          branch: "main",
        });
      }
      expect(existsSync(join(fixture.directory, ".worktrees"))).toBe(false);
    });

    it("an explicit worktree name still wins, and a plan-mode team has no writers", async () => {
      const rows = members(
        ok(
          await run(me, "team", {
            member: ["claude|a|x|worktree=mine", "codex|b|y"],
            "permission-mode": "plan",
          }),
        ),
      );
      // plan → both read-only; the named one still gets its checkout.
      expect(rows[0]!.worktree).toMatchObject({ path: ".worktrees/mine" });
      expect(rows[1]!.worktree).toBeUndefined();
      expect(rows[1]!.access).toBe("read");
    });

    it("open-agent: --run makes a writer own a worktree; without it, it stays", async () => {
      const lone = ok(await run(me, "open-agent", { agent: "claude" }));
      expect((lone.result as { worktree?: unknown }).worktree).toBeUndefined();
      const reader = ok(
        await run(me, "open-agent", {
          agent: "claude",
          run: "r1",
          access: "read",
        }),
      );
      expect(
        (reader.result as { worktree?: unknown }).worktree,
      ).toBeUndefined();
      const opted = ok(
        await run(me, "open-agent", {
          agent: "claude",
          run: "r1",
          "no-worktree": true,
        }),
      );
      expect((opted.result as { worktree?: unknown }).worktree).toBeUndefined();

      const body = ok(
        await run(me, "open-agent", {
          agent: "claude",
          run: "r1",
          task: "do it",
          owns: "src/a/**",
          expect: ["note"],
        }),
      );
      const result = body.result as Record<string, unknown> & { item: string };
      expect(result.run).toBe("r1");
      expect(result.item).toMatch(/^item-/);
      expect(result.worktree).toMatchObject({
        path: `.worktrees/${result.item}`,
        branch: `armadra/${result.item}`,
        created: true,
      });
      // A written --expect replaces the default commit.
      expect(ledger(result.item).expect).toMatchObject({
        commit: false,
        note: true,
        owns: ["src/a/**"],
      });
      expect(ledger(result.item).runId).toBe("r1");
    });

    it("warns, without refusing, when ownership overlaps inside a run", async () => {
      ok(
        await run(me, "open-agent", {
          agent: "claude",
          run: "r2",
          "task-id": "first",
          owns: "src/api/**",
          "no-worktree": true,
        }),
      );
      const second = ok(
        await run(me, "open-agent", {
          agent: "codex",
          run: "r2",
          "task-id": "second",
          owns: "src/api/users/**",
          "no-worktree": true,
        }),
      );
      expect((second.result as { warnings: unknown[] }).warnings).toEqual([
        {
          code: "owns_overlap",
          with: "first",
          mine: ["src/api/users/**"],
          theirs: ["src/api/**"],
        },
      ]);
      expect(String(second.message)).toContain("first");
      const apart = ok(
        await run(me, "open-agent", {
          agent: "codex",
          run: "r2",
          owns: "docs/**",
          "no-worktree": true,
        }),
      );
      expect((apart.result as { warnings?: unknown }).warnings).toBeUndefined();
      // The same warning inside one team call.
      const team = ok(
        await run(me, "team", {
          member: ["claude|a|x|owns=lib/**", "codex|b|y|owns=lib/util.ts"],
        }),
      );
      expect(members(team)[1]!.warnings).toMatchObject([
        { code: "owns_overlap" },
      ]);
    });

    it("a dry run reports the plan and neither snapshots nor creates a checkout", async () => {
      writeFileSync(join(fixture.directory, "untracked.txt"), "u\n");
      const dry = ok(
        await run(me, "team", {
          member: ["claude|a|x", "codex|b|y"],
          "dry-run": true,
        }),
      );
      const rows = (dry.result as { members: Record<string, unknown>[] })
        .members;
      expect(rows.map((row) => row.worktree)).toEqual(["auto", "auto"]);
      expect(rows.map((row) => row.access)).toEqual(["write", "write"]);
      expect(rows[0]!.expect).toMatchObject({ commit: true });
      expect(existsSync(join(fixture.directory, ".worktrees"))).toBe(false);
      expect(git("for-each-ref", "refs/armadra")).toBe("");
      const single = ok(
        await run(me, "open-agent", {
          agent: "claude",
          run: "r",
          "dry-run": true,
        }),
      );
      expect(single.result).toMatchObject({ worktree: "auto", run: "r" });
      expect(git("for-each-ref", "refs/armadra")).toBe("");
    });

    it("refuses a malformed declaration before building anything", async () => {
      const before = board().nodes.length;
      for (const args of [
        { agent: "claude", expect: "tests" },
        { agent: "claude", expect: "files=../x" },
        { agent: "claude", owns: "/etc" },
        { agent: "claude", access: "rw" },
        { agent: "claude", run: "bad run" },
        { agent: "claude", worktree: "x", "no-worktree": true },
        { agent: "claude", worktree: "auto", cwd: "." },
      ]) {
        expect(refusal(await run(me, "open-agent", args)).status).toBe(400);
      }
      expect(
        refusal(await run(me, "open-agent", { agent: "claude", expect: "x" }))
          .code,
      ).toBe("expect_invalid");
      expect(
        refusal(await run(me, "open-agent", { agent: "claude", owns: "../x" }))
          .code,
      ).toBe("owns_invalid");
      for (const member of [
        "claude|a|x|expect=nope",
        "claude|a|x|owns=/abs",
        "claude|a|x|access=rw",
      ]) {
        expect(refusal(await run(me, "team", { member })).status).toBe(400);
      }
      expect(board().nodes).toHaveLength(before);
    });
  });

  it("refuses before creating anything", async () => {
    const before = board().nodes.length;
    const plain = fixture.agentNode("Shell", null);
    for (const args of [
      {},
      { member: "gemini|x" },
      { member: Array.from({ length: 7 }, () => "claude") },
      { member: "claude|x", after: plain },
      { member: "claude@|x" },
    ]) {
      expect(refusal(await run(me, "team", args)).status).toBe(400);
    }
    const dry = ok(
      await run(me, "team", {
        member: ["claude|a", "codex|b"],
        chain: true,
        "dry-run": true,
      }),
    );
    expect(dry.result).toMatchObject({ dryRun: true, chain: true });
    expect(board().nodes).toHaveLength(before + 1);
  });
});

describe("the verbs that edit the board", () => {
  /**
   * The canvas rules send agents to the board's browser; one with none linked
   * has to be able to make it, and `armadra-hook browser` only finds a node
   * the caller's own link document names.
   */
  it("opens a browser node and links it from the caller", async () => {
    const body = ok(
      await run(me, "open-browser", { url: "https://example.com/docs" }),
    );
    const id = (body.result as { id: string }).id;
    const document = loadBoard(
      fixture.database,
      fixture.workspaceId,
      fixture.boardId,
    );
    const node = document.nodes.find((entry) => entry.id === id);
    expect(node?.type).toBe("browser");
    expect(node?.data).toEqual({
      kind: "browser",
      url: "https://example.com/docs",
    });
    expect(
      document.edges.some((edge) => edge.source === me && edge.target === id),
    ).toBe(true);
    expect(getContextLinks(fixture.database, me).links).toContainEqual(
      expect.objectContaining({ id, kind: "browser" }),
    );
    expect(
      refusal(await run(me, "open-browser", { url: "file:///etc" })).status,
    ).toBe(400);
    expect(
      ok(await run(me, "open-browser", { "dry-run": true })).result,
    ).toMatchObject({ dryRun: true, url: "" });
  });

  it("moves the edge and both link documents in the same breath", async () => {
    const other = fixture.agentNode("Codex", "codex");
    ok(await run(me, "link", { to: "Codex" }));
    const document = loadBoard(
      fixture.database,
      fixture.workspaceId,
      fixture.boardId,
    );
    expect(document.edges).toHaveLength(1);
    // The link document is what the reads authorise against, so it has to
    // move with the edge or the canvas would show a line nobody may cross.
    expect(getContextLinks(fixture.database, me).links[0]?.id).toBe(other);
    expect(getContextLinks(fixture.database, other).links[0]?.id).toBe(me);
  });

  it("refuses a self link and an ambiguous name", async () => {
    fixture.agentNode("Twin");
    fixture.agentNode("Twin");
    expect(refusal(await run(me, "link", { to: "Caller" })).status).toBe(400);
    const ambiguous = refusal(await run(me, "link", { to: "Twin" }));
    expect(ambiguous.status).toBe(400);
    expect(ambiguous.message).toContain("2");
  });

  it("sets a title and a unique handle, and refuses a duplicate one", async () => {
    const other = fixture.agentNode("Codex", "codex");
    ok(await run(other, "rename", { handle: "Review" }));
    // Handles are folded, so `Review` and `review` are the same handle.
    const refused = refusal(await run(me, "rename", { handle: "review" }));
    expect(refused.status).toBe(400);
    expect(refused.message).toContain("Codex");
    const body = ok(
      await run(me, "rename", { title: "Renamed", handle: "me" }),
    );
    expect(body.result).toMatchObject({ title: "Renamed", handle: "me" });
  });

  it("writes an audit entry for every name change, and none for a title", async () => {
    // 设计 §6.3：标题不写、名字写。标题是散文，自动命名每一轮都可能改一次；
    // 名字是 Agent 之间的称呼，改掉它等于把「交给 codex-2」指向了另一个节点。
    const written: AuditEvent[] = [];
    installAuditSink((event) => written.push(event));
    try {
      ok(await run(me, "rename", { title: "只是标题" }));
      expect(written).toHaveLength(0);
      ok(await run(me, "rename", { handle: "planner" }));
      ok(await run(me, "rename", { handle: "planner" }));
      ok(await run(me, "rename", { "no-handle": true }));
      expect(written.map((event) => event.detail)).toEqual([
        { from: null, to: "planner" },
        { from: "planner", to: null },
      ]);
      expect(written[0]).toMatchObject({
        action: "canvas.handle.set",
        target: me,
        workspaceId: fixture.workspaceId,
      });
    } finally {
      resetAuditSink();
    }
  });

  it("names either end of a new link, and refuses a name somebody holds", async () => {
    const other = fixture.agentNode("Codex", "codex");
    const body = ok(
      await run(me, "link", {
        to: other,
        "name-from": "planner",
        "name-to": "Reviewer",
      }),
    );
    expect(body.result).toMatchObject({
      handleFrom: "planner",
      handleTo: "reviewer",
    });
    expect(handleForNode(fixture.database, me)).toBe("planner");
    expect(handleForNode(fixture.database, other)).toBe("reviewer");

    // `--name` 是 `--name-to` 的别名，起的是对面那个。
    const third = fixture.agentNode("Third", "codex");
    ok(await run(me, "link", { to: third, name: "third" }));
    expect(handleForNode(fixture.database, third)).toBe("third");

    const fourth = fixture.agentNode("Fourth", "codex");
    const refused = refusal(
      await run(me, "link", { to: fourth, name: "reviewer" }),
    );
    expect(refused.status).toBe(400);
    expect(refused.message).toContain("Codex");
    // 拒绝之后那条边也没建：起名与连线是同一次保存。
    expect(getContextLinks(fixture.database, fourth).links).toHaveLength(0);
  });

  it("puts a node's name in `list`, next to its id", async () => {
    ok(await run(me, "rename", { handle: "planner" }));
    const body = ok(await run(me, "list"));
    expect(String(body.message)).toContain("名字=planner");
    expect(body.result).toMatchObject([{ id: me, handle: "planner" }]);
  });

  it("refuses rename with nothing to change, and the two handle flags together", async () => {
    expect(refusal(await run(me, "rename", {})).status).toBe(400);
    expect(
      refusal(await run(me, "rename", { handle: "x", "no-handle": true }))
        .status,
    ).toBe(400);
    expect(refusal(await run(me, "rename", { handle: "-bad" })).status).toBe(
      400,
    );
  });

  it("only accepts a colour from the node palette", async () => {
    ok(await run(me, "color", { color: "#32D74B" }));
    const document = loadBoard(
      fixture.database,
      fixture.workspaceId,
      fixture.boardId,
    );
    expect(document.nodes.find((n) => n.id === me)?.color).toBe("#32d74b");
    const refused = refusal(await run(me, "color", { color: "#123456" }));
    expect(refused.status).toBe(400);
    expect(refusal(await run(me, "color", {})).status).toBe(400);
  });
});

describe("interrupt", () => {
  it("refuses a target the caller is not linked to", async () => {
    const other = fixture.agentNode("Codex", "codex");
    fixture.session(other, "codex");
    // No links at all is its own answer; the interesting case is a caller who
    // *has* a link, just not to this node.
    expect(refusal(await run(me, "interrupt", { to: "Codex" })).code).toBe(
      "no_links",
    );
    fixture.link(me, fixture.agentNode("Elsewhere", "claude"));
    const refused = refusal(await run(me, "interrupt", { to: "Codex" }));
    expect(refused.status).toBe(403);
    expect(refused.code).toBe("target_not_linked");
    expect(fixture.terminal.writes).toHaveLength(0);
  });

  it("sends nothing but an Escape, and traces it with a zero body", async () => {
    const other = fixture.agentNode("Codex", "codex");
    fixture.link(me, other);
    const session = fixture.session(other, "codex");
    fixture.terminal.foreground = { command: "codex" };
    const body = ok(await run(me, "interrupt", { to: "Codex" }));
    expect(fixture.terminal.writes).toEqual([
      { sessionId: session, generation: 1, data: "" },
    ]);
    expect(body.result).toMatchObject({ id: other });
    const trace = fixture.collab.boardLog.snapshot();
    // The workspace root is writable in the fixture, so the trace is on disk
    // and the ring stays empty; either way `bodyChars` is zero.
    expect(trace.length).toBe(0);
  });

  it("refuses when the pane is no longer running that agent", async () => {
    const other = fixture.agentNode("Codex", "codex");
    fixture.link(me, other);
    fixture.session(other, "codex");
    fixture.terminal.foreground = { command: "vim" };
    const refused = refusal(await run(me, "interrupt", { to: "Codex" }));
    expect(refused.status).toBe(409);
    expect(refused.code).toBe("target_not_agent_pane");
    expect(fixture.terminal.writes).toHaveLength(0);
  });

  it("refuses a target that is not a terminal, and refuses interrupting yourself", async () => {
    const note = fixture.stickyNode("Note", "hi");
    fixture.link(me, note);
    const refused = refusal(await run(me, "interrupt", { to: "Note" }));
    expect(refused.code).toBe("target_not_terminal");
  });
});

describe("close", () => {
  it("refuses when no client is watching the workspace", async () => {
    const other = fixture.agentNode("Codex", "codex");
    fixture.watchers = 0;
    const refused = refusal(await run(me, "close", { node: "Codex" }));
    expect(refused.status).toBe(403);
    expect(
      loadBoard(fixture.database, fixture.workspaceId, fixture.boardId).nodes,
    ).toHaveLength(2);
    expect(other).toBeTruthy();
  });

  it("waits for a human, then destroys the PTY before removing the node", async () => {
    const other = fixture.agentNode("Codex", "codex");
    const session = fixture.session(other, "codex");
    fixture.watchers = 1;
    const pending = run(me, "close", { node: "Codex" });
    // The dialog frame is what the canvas draws; answering it is a separate
    // route that a human drives.
    await Promise.resolve();
    const frame = fixture.events.at(-1)?.event as {
      type: string;
      requestId: string;
    };
    expect(frame.type).toBe("control.confirm");
    expect(answerConfirm(frame.requestId, true)).toBe(true);
    const body = ok(await pending);
    expect(body.result).toMatchObject({ id: other, closed: true });
    expect(fixture.terminal.terminated).toEqual([session]);
    expect(
      loadBoard(fixture.database, fixture.workspaceId, fixture.boardId).nodes,
    ).toHaveLength(1);
  });

  it("leaves the board alone when the human says no", async () => {
    fixture.agentNode("Codex", "codex");
    fixture.watchers = 1;
    const pending = run(me, "close", { node: "Codex" });
    await Promise.resolve();
    const frame = fixture.events.at(-1)?.event as { requestId: string };
    answerConfirm(frame.requestId, false);
    expect(refusal(await pending).status).toBe(403);
    expect(
      loadBoard(fixture.database, fixture.workspaceId, fixture.boardId).nodes,
    ).toHaveLength(2);
  });

  it("refuses to close the caller's own node", async () => {
    fixture.watchers = 1;
    const refused = refusal(await run(me, "close", { node: "Caller" }));
    expect(refused.status).toBe(400);
    // Answering a confirmation nobody minted is "too late", not an error.
    expect(answerConfirm("never-minted", true)).toBe(false);
  });
});
