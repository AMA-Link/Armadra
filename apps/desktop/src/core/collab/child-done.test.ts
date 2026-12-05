import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type AgentFixture, agentFixture } from "../agent/fixture";
import { linkNodes } from "../canvas/links.fixture";
import { freeLease } from "../drive/lease";
import {
  CHILD_DONE_MODES,
  DEFAULT_CHILD_DONE,
  noteChildDone,
  resetChildDone,
} from "./child-done";
import { CHILD_DONE_MODES as DOCUMENT_MODES } from "../canvas/validation";
import { SendPump } from "./send-pump";
import { resetSendLimits } from "./send-limits";
import { pendingFor } from "./send-queue";
import { nowSeconds } from "./service";
import { resetInboxWake } from "./wake";

/** 子会话完成回流（Armadra#1062 S6）。 */

let fixture: AgentFixture;
let main: string;
let child: string;
let mainSession: string;

function setAgent(nodeId: string, agent: Record<string, unknown>): void {
  fixture.database
    .prepare("UPDATE nodes SET data_json = ? WHERE id = ?")
    .run(JSON.stringify({ kind: "terminal", agent }), nodeId);
}

/** 下级先报一次 working：回流只在这之后的第一次 done 触发（#1073）。 */
function work(): void {
  noteChildDone(fixture.collab, child, "working");
}

/** 一轮：working 之后 done。 */
function finishTurn() {
  work();
  return noteChildDone(fixture.collab, child, "done");
}

function idle(nodeId: string, sessionId: string): void {
  fixture.terminal.drive.set(nodeId, {
    nodeId,
    sessionId,
    state: "idle",
    stateSource: "hook",
    lease: freeLease(0),
    driveGeneration: 0,
  } as never);
}

beforeEach(() => {
  resetSendLimits();
  resetInboxWake();
  resetChildDone();
  fixture = agentFixture();
  main = fixture.agentNode("Planner", "codex");
  child = fixture.agentNode("Worker", "codex");
  mainSession = fixture.session(main, "codex");
  fixture.session(child, "codex");
  linkNodes(fixture.database, main, child, "supervises");
  fixture.terminal.foreground = { command: "codex" };
  idle(main, mainSession);
});

afterEach(() => {
  fixture.close();
  resetSendLimits();
  resetInboxWake();
});

describe("档位", () => {
  it("缺省提示；文档校验与之同一份", () => {
    expect(DEFAULT_CHILD_DONE).toBe("notify");
    expect([...CHILD_DONE_MODES]).toEqual([...DOCUMENT_MODES]);
  });
});

describe("noteChildDone", () => {
  it("下级报 done：上级队里多一条 child-done，提示里有名字与怎么读", () => {
    work();
    const outcome = noteChildDone(fixture.collab, child, "done");
    expect(outcome.queued).toEqual([main]);
    const items = pendingFor(fixture.database, main, 0);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      origin: "child-done",
      sourceNodeId: child,
      targetNodeId: main,
      hops: 0,
      trail: [],
    });
    expect(items[0]?.body).toContain("下级「Worker」做完了一轮");
    expect(items[0]?.body).toContain(`context summary --node ${child}`);
  });

  /** 一轮结束后取回流正文，再清空上级的队：同一秒入队的几条按 uuidV7 排序，顺序不可靠。 */
  function takeBody(): string {
    const body = pendingFor(fixture.database, main, 0)[0]?.body ?? "";
    fixture.database
      .prepare("DELETE FROM agent_send_queue WHERE target_node_id = ?")
      .run(main);
    return body;
  }

  let tick = 0;
  /** 换一个 `updatedAt`（回流幂等键的一部分），可选地写 `ended_by`。 */
  function touch(endedBy: string | null): void {
    fixture.database
      .prepare(
        "INSERT INTO agent_status (node_id, workspace_id, agent_id, updated_at, ended_by) VALUES (?, ?, 'codex', ?, ?) " +
          "ON CONFLICT(node_id) DO UPDATE SET updated_at = excluded.updated_at, ended_by = excluded.ended_by",
      )
      .run(
        child,
        fixture.workspaceId,
        `2026-12-05T00:00:${String((tick += 1)).padStart(2, "0")}Z`,
        endedBy,
      );
  }

  it("正文带结束方式：没回报只带字段，失联说明不要自动重试（#1091）", () => {
    finishTurn();
    const first = takeBody();
    expect(first).toContain("endReason: unreported");
    expect(first).not.toContain("retry");

    touch("stale");
    finishTurn();
    const second = takeBody();
    expect(second).toContain("endReason: lost");
    expect(second).toContain("do not retry automatically");

    touch("terminated");
    finishTurn();
    expect(takeBody()).toContain("endReason: exited. You may retry once.");
  });

  it("回报只算这一轮：上一轮的结果 post 不让这一轮算已回报（#1091）", () => {
    const post = (createdAt: number) =>
      fixture.database
        .prepare(
          "INSERT INTO agent_mailbox (id, workspace_id, source_node_id, target_node_id, message_key, body, created_at, expires_at) " +
            "VALUES (?, ?, ?, ?, ?, 'ok', ?, ?)",
        )
        .run(
          `m-${createdAt}`,
          fixture.workspaceId,
          child,
          main,
          `task:t-${createdAt}:result`,
          createdAt,
          createdAt + 86_400 * 365 * 100,
        );
    post(1);
    touch(null);
    finishTurn();
    expect(takeBody()).toContain("endReason: unreported");
    work();
    post(nowSeconds(fixture.collab));
    touch(null);
    noteChildDone(fixture.collab, child, "done");
    expect(takeBody()).toContain("endReason: reported");
  });

  it("不是 done、没有上级、上级关掉了，都不回流", () => {
    expect(noteChildDone(fixture.collab, child, "working").queued).toEqual([]);
    expect(noteChildDone(fixture.collab, main, "done").queued).toEqual([]);
    setAgent(main, { id: "codex", childDone: "off" });
    work();
    const outcome = noteChildDone(fixture.collab, child, "done");
    expect(outcome.queued).toEqual([]);
    expect(outcome.skipped).toEqual([{ mainId: main, reason: "off" }]);
    expect(pendingFor(fixture.database, main, 0)).toHaveLength(0);
  });

  it("没见过 working 的 done 不回流（重启后的第一次 done）", () => {
    expect(noteChildDone(fixture.collab, child, "done").queued).toEqual([]);
    expect(pendingFor(fixture.database, main, 0)).toHaveLength(0);
  });

  it("同一轮只回流一次", () => {
    work();
    noteChildDone(fixture.collab, child, "done");
    noteChildDone(fixture.collab, child, "done");
    expect(pendingFor(fixture.database, main, 0)).toHaveLength(1);
  });

  it("同一轮连报的 done（中间夹着别的状态、时间也变了）只回流一次；经过 working 的下一轮再回流（#1073）", () => {
    const touch = (at: string) =>
      fixture.database
        .prepare(
          "INSERT INTO agent_status (node_id, workspace_id, agent_id, updated_at) VALUES (?, ?, 'codex', ?) " +
            "ON CONFLICT(node_id) DO UPDATE SET updated_at = excluded.updated_at",
        )
        .run(child, fixture.workspaceId, at);
    touch("2026-11-26T00:00:01Z");
    expect(finishTurn().queued).toEqual([main]);
    // 同一轮结束时几毫秒里 done → 别的状态 → done（真机上的 ACP 就是这样）。
    noteChildDone(fixture.collab, child, "waiting");
    touch("2026-11-26T00:00:02Z");
    expect(noteChildDone(fixture.collab, child, "done").queued).toEqual([]);
    expect(pendingFor(fixture.database, main, 0)).toHaveLength(1);
    // 下一轮：先 working 再 done。
    touch("2026-11-26T00:00:03Z");
    expect(finishTurn().queued).toEqual([main]);
    expect(pendingFor(fixture.database, main, 0)).toHaveLength(2);
  });

  it("上级是这个下级在跑的任务的协调者时不回流", () => {
    fixture.database
      .prepare(
        "INSERT INTO workflow_task_runs (task_id, coordinator_node_id, runner_id, node_id, status, started_at) VALUES ('t1', ?, 'codex', ?, 'running', 0)",
      )
      .run(main, child);
    work();
    const outcome = noteChildDone(fixture.collab, child, "done");
    expect(outcome.skipped).toEqual([{ mainId: main, reason: "coordinated" }]);
  });

  it("deliver 档读不到摘要时退回提示", () => {
    setAgent(main, { id: "codex", childDone: "deliver" });
    work();
    noteChildDone(fixture.collab, child, "done");
    const body = pendingFor(fixture.database, main, 0)[0]?.body ?? "";
    expect(body).toContain("下级「Worker」做完了一轮");
  });
});

describe("投递", () => {
  it("经出队泵投进上级：署名是应用，向上那条规矩不拦它", async () => {
    const pump = new SendPump(() => fixture.collab);
    // `noteStatus` 自己就推了上级一下（出队是异步的）。
    pump.noteStatus(child, "working");
    pump.noteStatus(child, "done");
    await vi.waitFor(() => expect(fixture.terminal.submits).toHaveLength(1));
    const written = fixture.terminal.submits[0]?.data ?? "";
    expect(written).toContain("from: Armadra 下级回流");
    expect(written).toContain("下级「Worker」做完了一轮");
  });

  it("上级在忙就排着，不投", async () => {
    fixture.terminal.drive.set(main, {
      nodeId: main,
      sessionId: mainSession,
      state: "busy",
      stateSource: "hook",
      lease: freeLease(0),
      driveGeneration: 0,
    } as never);
    const pump = new SendPump(() => fixture.collab);
    pump.noteStatus(child, "working");
    pump.noteStatus(child, "done");
    await pump.drain(main);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fixture.terminal.submits).toHaveLength(0);
    expect(pendingFor(fixture.database, main, 0)).toHaveLength(1);
  });
});

describe("上级会话断了（core 重启、适配器退出）", () => {
  function dead(): void {
    fixture.database
      .prepare(
        "UPDATE terminal_sessions SET status = 'failed', attach_state = 'exited' WHERE id = ?",
      )
      .run(mainSession);
    fixture.terminal.liveGeneration = undefined as never;
    fixture.terminal.drive.set(main, { state: "exited" } as never);
  }

  it("出队时踢一下唤醒；接得回来的当「还早」排着，不取消（#1075）", async () => {
    dead();
    let reviving = false;
    const woken: string[] = [];
    const collab = {
      ...fixture.collab,
      terminals: {
        ...fixture.terminal.bridge,
        generation: () => fixture.terminal.liveGeneration,
        sleeping: () => reviving,
        // 与 ACP 接回一样：调用的这一拍里同步占住节点。
        wakeNode: (nodeId: string) => {
          woken.push(nodeId);
          reviving = true;
          return new Promise<boolean>(() => {});
        },
      },
    };
    const pump = new SendPump(() => collab);
    pump.noteStatus(child, "working");
    pump.noteStatus(child, "done");
    await vi.waitFor(() => expect(woken).toContain(main));
    await pump.drain(main);
    const items = pendingFor(fixture.database, main, 0);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      state: "queued",
      lastReason: "TARGET_STARTING",
    });
  });

  it("接不回来的（唤醒答 false）照旧留在队里等 TTL", async () => {
    dead();
    const collab = {
      ...fixture.collab,
      terminals: {
        ...fixture.terminal.bridge,
        generation: () => fixture.terminal.liveGeneration,
        sleeping: () => false,
        wakeNode: async () => false,
      },
    };
    const pump = new SendPump(() => collab);
    pump.noteStatus(child, "working");
    pump.noteStatus(child, "done");
    await pump.drain(main);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const items = pendingFor(fixture.database, main, 0);
    expect(items).toHaveLength(1);
    expect(items[0]?.lastReason).toBe("TARGET_GONE");
  });

  it("接回结束后推一下出队泵，排着的回流随即投进去（#1077）", async () => {
    const generation = fixture.terminal.liveGeneration;
    dead();
    let reviving = false;
    let finish: (ok: boolean) => void = () => {};
    const box: { pump?: SendPump } = {};
    const collab = {
      ...fixture.collab,
      nudge: (nodeId: string) => box.pump?.noteQueued(nodeId),
      terminals: {
        ...fixture.terminal.bridge,
        generation: () => fixture.terminal.liveGeneration,
        sleeping: () => reviving,
        wakeNode: (_nodeId: string) => {
          reviving = true;
          return new Promise<boolean>((done) => {
            finish = done;
          });
        },
      },
    };
    const pump = new SendPump(() => collab);
    box.pump = pump;
    pump.noteStatus(child, "working");
    pump.noteStatus(child, "done");
    await vi.waitFor(() => expect(reviving).toBe(true));
    await pump.drain(main);
    expect(pendingFor(fixture.database, main, 0)[0]?.lastReason).toBe(
      "TARGET_STARTING",
    );
    // 接回来了：行回到 running、上级空闲；途中的状态帧已经错过。
    fixture.database
      .prepare("UPDATE terminal_sessions SET status = 'running' WHERE id = ?")
      .run(mainSession);
    fixture.terminal.liveGeneration = generation;
    idle(main, mainSession);
    reviving = false;
    finish(true);
    await vi.waitFor(() => expect(fixture.terminal.submits).toHaveLength(1));
    expect(fixture.terminal.submits[0]?.data ?? "").toContain(
      "from: Armadra 下级回流",
    );
  });
});
