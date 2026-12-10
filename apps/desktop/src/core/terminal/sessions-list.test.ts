import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, afterEach } from "vitest";

import { capabilityOn } from "../agent/node-capability";
import { NO_CUSTOM_AGENTS } from "../agent/registry";
import { forgetPendingCard, notePendingCard } from "../agent/pending-cards";
import { fixture, type Fixture } from "../workspaces/fixture";
import { install as installWorkspaces } from "../workspaces/routes";
import { listSessions } from "./install";

/**
 * `GET /api/workspaces/{id}/sessions` 每个节点只报一行。
 *
 * 打包验收里同一个节点出现四次、三次是死的：那些行都是真的，只是「这个节点
 * 现在在跑什么」只有一个答案。这里直接往库里写多行，因为要测的正是**已经积
 * 下来的历史**——用真 PTY 攒出同样的历史要重启节点三次。
 */

let open: Fixture | undefined;
afterEach(() => {
  open?.close();
  open = undefined;
});

async function board(): Promise<{
  core: Fixture;
  workspaceId: string;
  boardId: string;
}> {
  open = fixture([installWorkspaces]);
  const created = await open.call("POST", "/api/workspaces", {
    name: "Canvas",
    rootPath: open.directory,
  });
  const workspaceId = (created.body as { id: string }).id;
  const boardId = "board-1";
  const at = new Date().toISOString();
  open.database
    .prepare(
      "INSERT INTO boards (id, workspace_id, name, sort_order, created_at, updated_at) VALUES (?, ?, 'B', 0, ?, ?)",
    )
    .run(boardId, workspaceId, at, at);
  return { core: open, workspaceId, boardId };
}

function node(core: Fixture, boardId: string, id: string, title: string): void {
  const at = new Date().toISOString();
  core.database
    .prepare(
      "INSERT INTO nodes (id, board_id, type, x, y, title, data_json, created_at, updated_at) " +
        "VALUES (?, ?, 'terminal', 0, 0, ?, '{}', ?, ?)",
    )
    .run(id, boardId, title, at, at);
}

function session(
  core: Fixture,
  workspaceId: string,
  nodeId: string,
  id: string,
  createdAt: string,
): void {
  core.database
    .prepare(
      "INSERT INTO terminal_sessions (id, workspace_id, owner_node_id, cwd, shell, status, created_at) " +
        "VALUES (?, ?, ?, '/tmp', '/bin/sh', 'running', ?)",
    )
    .run(id, workspaceId, nodeId, createdAt);
}

describe("连线能力随驱动：link / linkReason（契约「按驱动判能力」）", () => {
  it("终端里的 agy 带 link:false 与原因；同一个 agy 的 ACP 会话与别的 Agent 不带", async () => {
    const { core, workspaceId, boardId } = await board();
    node(core, boardId, "node-a", "终端 agy");
    node(core, boardId, "node-b", "ACP agy");
    node(core, boardId, "node-c", "claude");
    for (const [nodeId, id, agent, backend] of [
      ["node-a", "s-a", "agy", "tmux"],
      ["node-b", "s-b", "agy", "acp"],
      ["node-c", "s-c", "claude", "tmux"],
    ] as const) {
      session(core, workspaceId, nodeId, id, "2026-09-03T00:00:00Z");
      core.database
        .prepare(
          "UPDATE terminal_sessions SET agent_id = ?, backend_kind = ? WHERE id = ?",
        )
        .run(agent, backend, id);
    }
    const listed = listSessions(
      core.database,
      workspaceId,
      () => true,
      undefined,
      undefined,
      (agentId, driver) =>
        capabilityOn(NO_CUSTOM_AGENTS, { agentId, driver }, "contextLink"),
    );
    const byNode = Object.fromEntries(
      listed.map((row) => [row.nodeId, [row.link, row.linkReason]]),
    );
    expect(byNode).toEqual({
      "node-a": [false, "no_injection"],
      "node-b": [undefined, undefined],
      "node-c": [undefined, undefined],
    });
  });
});

describe("工作空间的会话列表", () => {
  it("一个节点攒下四行历史，只报还活着的那一行", async () => {
    const { core, workspaceId, boardId } = await board();
    node(core, boardId, "node-a", "Agent");
    session(core, workspaceId, "node-a", "s-old-1", "2026-09-01T00:00:00Z");
    session(core, workspaceId, "node-a", "s-old-2", "2026-09-02T00:00:00Z");
    session(core, workspaceId, "node-a", "s-live", "2026-09-03T00:00:00Z");
    session(core, workspaceId, "node-a", "s-old-3", "2026-09-04T00:00:00Z");

    const listed = listSessions(
      core.database,
      workspaceId,
      (id) => id === "s-live",
    );
    expect(listed.map((row) => row.sessionId)).toEqual(["s-live"]);
    expect(listed[0]?.alive).toBe(true);
  });

  it("一行都没活着时报最新那一行，因为重附会接上它", async () => {
    const { core, workspaceId, boardId } = await board();
    node(core, boardId, "node-a", "Agent");
    session(core, workspaceId, "node-a", "s-older", "2026-09-01T00:00:00Z");
    session(core, workspaceId, "node-a", "s-newest", "2026-09-05T00:00:00Z");

    const listed = listSessions(core.database, workspaceId, () => false);
    expect(listed.map((row) => row.sessionId)).toEqual(["s-newest"]);
    expect(listed[0]?.alive).toBe(false);
  });

  it("两个节点还是两行，去重只在节点内部发生", async () => {
    const { core, workspaceId, boardId } = await board();
    node(core, boardId, "node-a", "A");
    node(core, boardId, "node-b", "B");
    session(core, workspaceId, "node-a", "s-a", "2026-09-01T00:00:00Z");
    session(core, workspaceId, "node-b", "s-b", "2026-09-02T00:00:00Z");

    const listed = listSessions(core.database, workspaceId, () => true);
    // 最新的在前：面板按 `created_at DESC` 显示。
    expect(listed.map((row) => row.nodeId)).toEqual(["node-b", "node-a"]);
  });

  it("带上最近一个回合的判决 errored / interrupted，侧栏的状态点靠它分色（S1）", async () => {
    const { core, workspaceId, boardId } = await board();
    node(core, boardId, "node-a", "A");
    node(core, boardId, "node-b", "B");
    session(core, workspaceId, "node-a", "s-a", "2026-09-01T00:00:00Z");
    session(core, workspaceId, "node-b", "s-b", "2026-09-02T00:00:00Z");
    const at = new Date().toISOString();
    const status = core.database.prepare(
      "INSERT INTO agent_status (node_id, workspace_id, agent_id, state, unread, verified, restored, updated_at, errored, interrupted) " +
        "VALUES (?, ?, 'claude', 'done', 1, 1, 0, ?, ?, ?)",
    );
    status.run("node-a", workspaceId, at, 1, 0);
    status.run("node-b", workspaceId, at, 0, 1);

    const listed = listSessions(core.database, workspaceId, () => true);
    const a = listed.find((row) => row.nodeId === "node-a");
    const b = listed.find((row) => row.nodeId === "node-b");
    expect([a?.errored, a?.interrupted]).toEqual([true, false]);
    expect([b?.errored, b?.interrupted]).toEqual([false, true]);
  });

  it("挂起的计划审批：会话摘要带 pendingCard，刷新或重连后头部不会又出一键按钮", async () => {
    const { core, workspaceId, boardId } = await board();
    node(core, boardId, "node-a", "A");
    node(core, boardId, "node-b", "B");
    session(core, workspaceId, "node-a", "s-a", "2026-09-01T00:00:00Z");
    session(core, workspaceId, "node-b", "s-b", "2026-09-02T00:00:00Z");
    const at = new Date().toISOString();
    const status = core.database.prepare(
      "INSERT INTO agent_status (node_id, workspace_id, agent_id, state, pending_id, unread, verified, restored, updated_at) " +
        "VALUES (?, ?, 'claude', 'blocked', ?, 0, 1, 0, ?)",
    );
    status.run("node-a", workspaceId, "p-plan", at);
    status.run("node-b", workspaceId, "p-plain", at);
    notePendingCard("p-plan", "plan");
    try {
      const listed = listSessions(core.database, workspaceId, () => true);
      expect(listed.find((row) => row.nodeId === "node-a")).toMatchObject({
        pendingId: "p-plan",
        pendingCard: "plan",
      });
      expect(listed.find((row) => row.nodeId === "node-b")).not.toHaveProperty(
        "pendingCard",
      );
    } finally {
      forgetPendingCard("p-plan");
    }
  });

  it("带上程序自报的状态，重连的页面靠它补节点头（契约 §53）", async () => {
    const { core, workspaceId, boardId } = await board();
    node(core, boardId, "node-a", "A");
    node(core, boardId, "node-b", "B");
    session(core, workspaceId, "node-a", "s-a", "2026-09-01T00:00:00Z");
    session(core, workspaceId, "node-b", "s-b", "2026-09-02T00:00:00Z");
    const status = {
      state: "working" as const,
      progress: 40,
      source: "osc7501" as const,
      updatedAt: "2026-09-02T00:00:01Z",
    };
    const listed = listSessions(
      core.database,
      workspaceId,
      () => true,
      (id) => (id === "s-a" ? status : undefined),
    );
    expect(
      listed.find((row) => row.nodeId === "node-a")?.programStatus,
    ).toEqual(status);
    expect(listed.find((row) => row.nodeId === "node-b")).not.toHaveProperty(
      "programStatus",
    );
  });

  it("带上 Agent 会话的阶段：刚启动与已退出都清了 state，只有它能分开", async () => {
    const { core, workspaceId, boardId } = await board();
    node(core, boardId, "node-a", "A");
    node(core, boardId, "node-b", "B");
    node(core, boardId, "node-c", "C");
    session(core, workspaceId, "node-a", "s-a", "2026-09-01T00:00:00Z");
    session(core, workspaceId, "node-b", "s-b", "2026-09-02T00:00:00Z");
    session(core, workspaceId, "node-c", "s-c", "2026-09-03T00:00:00Z");
    const status = core.database.prepare(
      "INSERT INTO agent_status (node_id, workspace_id, agent_id, session_phase, updated_at) " +
        "VALUES (?, ?, 'claude', ?, '2026-09-04T00:00:00Z')",
    );
    status.run("node-a", workspaceId, "start");
    status.run("node-b", workspaceId, "end");

    const listed = listSessions(core.database, workspaceId, () => true);
    const byNode = new Map(listed.map((row) => [row.nodeId, row]));
    expect(byNode.get("node-a")?.sessionPhase).toBe("start");
    expect(byNode.get("node-b")?.sessionPhase).toBe("end");
    expect(byNode.get("node-c")).not.toHaveProperty("sessionPhase");
    expect(byNode.get("node-a")).not.toHaveProperty("state");
  });

  it("节点所在画布不属于这个工作空间时不列", async () => {
    const { core, workspaceId, boardId } = await board();
    const otherRoot = join(core.directory, "other");
    mkdirSync(otherRoot);
    const other = await core.call("POST", "/api/workspaces", {
      name: "Other",
      rootPath: otherRoot,
    });
    const otherId = (other.body as { id: string }).id;
    expect(otherId).not.toBe(workspaceId);
    const at = new Date().toISOString();
    core.database
      .prepare(
        "INSERT INTO boards (id, workspace_id, name, sort_order, created_at, updated_at) VALUES ('board-2', ?, 'B2', 0, ?, ?)",
      )
      .run(otherId, at, at);
    node(core, boardId, "node-a", "A");
    node(core, "board-2", "node-b", "B");
    session(core, workspaceId, "node-a", "s-a", "2026-09-01T00:00:00Z");
    session(core, workspaceId, "node-b", "s-b", "2026-09-02T00:00:00Z");

    const listed = listSessions(core.database, workspaceId, () => true);
    expect(listed.map((row) => row.nodeId)).toEqual(["node-a"]);
  });
});
