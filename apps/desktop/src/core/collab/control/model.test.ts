import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  type AgentFixture,
  agentFixture,
  callerFor,
} from "../../agent/fixture";
import { linkNodes } from "../../canvas/links.fixture";
import { freeLease } from "../../drive/lease";
import { upsertAgentStatus } from "../../hook/store";
import { CoreFailure } from "../../http/errors";
import { recordTaskStart, taskRun } from "../../workflow/task-runs";
import { openEvents } from "../router-events";
import { resetSendLimits } from "../send-limits";
import { pendingFor } from "../send-queue";
import { controlDispatcher, type ControlOutcome } from "./index";
import { switchModel } from "./model";
import { loadNode } from "../nodes";

/** `canvas model`（契约 §135）：权限链、状态门、回滚、ACP 分支。 */

let fixture: AgentFixture;
let boss: string;
let lead: string;
let worker: string;
let peer: string;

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
  if (!outcome.ok) {
    throw new Error(`refused: ${outcome.code} ${outcome.message}`);
  }
  return outcome.body;
}

function refusal(outcome: ControlOutcome): { status: number; code: string } {
  if (outcome.ok) throw new Error("expected a refusal");
  return { status: outcome.status, code: outcome.code };
}

function report(
  nodeId: string,
  state: string,
  extra: {
    pendingId?: string;
    blockReason?: "quota" | "rate_limited" | "auth";
    sessionId?: string | null;
    agentId?: string;
  } = {},
): void {
  upsertAgentStatus(
    fixture.database,
    {
      nodeId,
      workspaceId: fixture.workspaceId,
      agentId: extra.agentId ?? "claude",
      state,
      stateSource: "hook",
      unread: false,
      sessionId:
        extra.sessionId === null ? undefined : (extra.sessionId ?? "prov-1"),
      pendingId: extra.pendingId,
      verified: true,
      transcriptPath: undefined,
      sessionPhase: undefined,
      errored: undefined,
      interrupted: undefined,
      lastEventAt: new Date().toISOString(),
      ...(extra.blockReason === undefined
        ? {}
        : { blockReason: extra.blockReason, blockSource: "hook" as const }),
    } as never,
    new Date().toISOString(),
  );
}

function modelOf(nodeId: string): unknown {
  const node = loadNode(fixture.database, nodeId);
  return (node?.data.agent as { model?: string } | undefined)?.model;
}

function setModel(nodeId: string, model: string): void {
  fixture.database
    .prepare("UPDATE nodes SET data_json = ? WHERE id = ?")
    .run(
      JSON.stringify({ kind: "terminal", agent: { id: "claude", model } }),
      nodeId,
    );
}

function item(nodeId: string, coordinator: string, taskId = "t1"): void {
  recordTaskStart(fixture.database, {
    taskId,
    coordinatorNodeId: coordinator,
    runnerId: "claude",
    nodeId,
    now: Date.now(),
    title: "做点事",
  });
}

beforeEach(() => {
  resetSendLimits();
  fixture = agentFixture();
  boss = fixture.agentNode("Boss", "claude");
  lead = fixture.agentNode("Lead", "claude");
  worker = fixture.agentNode("Worker", "claude");
  peer = fixture.agentNode("Peer", "claude");
  fixture.name(boss, "boss");
  fixture.name(lead, "lead");
  fixture.name(worker, "worker");
  fixture.name(peer, "peer");
  for (const node of [boss, lead, worker, peer])
    fixture.session(node, "claude");
  // boss → lead → worker；peer 只和 worker 对等相连。
  linkNodes(fixture.database, boss, lead, "supervises");
  linkNodes(fixture.database, lead, worker, "supervises");
  linkNodes(fixture.database, peer, worker, "peer");
  setModel(worker, "opus");
  report(worker, "blocked", { blockReason: "quota" });
  fixture.terminal.foreground = { command: "claude" };
});

afterEach(() => {
  fixture.close();
  resetSendLimits();
});

describe("权限：目标要在调用者的主从链下游", () => {
  it("直接上级可以换", async () => {
    const body = ok(
      await run(lead, "model", { to: "worker", model: "sonnet" }),
    );
    expect(body.result).toMatchObject({
      id: worker,
      from: "opus",
      to: "sonnet",
      driver: "terminal",
      resumed: true,
    });
    expect(modelOf(worker)).toBe("sonnet");
    expect(fixture.terminal.restarts).toEqual([worker]);
  });

  it("更上层的主也可以，没有直接连线就认节点 id", async () => {
    const body = ok(await run(boss, "model", { to: worker, model: "sonnet" }));
    expect(body.result).toMatchObject({ to: "sonnet" });
  });

  it("同级、下级对上级、对等的节点都不行，答同一个码", async () => {
    for (const [caller, to] of [
      [peer, worker],
      [worker, lead],
      [worker, boss],
      [lead, peer],
      [lead, boss],
    ] as const) {
      const outcome = await run(caller, "model", { to, model: "sonnet" });
      expect(refusal(outcome)).toEqual({
        status: 403,
        code: "target_not_supervised",
      });
    }
    expect(fixture.terminal.restarts).toEqual([]);
    expect(modelOf(worker)).toBe("opus");
  });

  it("不能换自己", async () => {
    expect(
      refusal(await run(lead, "model", { to: lead, model: "sonnet" })).code,
    ).toBe("target_not_supervised");
  });

  it("缺 --to 或 --model 是 400", async () => {
    expect(refusal(await run(lead, "model", { model: "x" })).status).toBe(400);
    expect(refusal(await run(lead, "model", { to: "worker" })).status).toBe(
      400,
    );
    expect(
      refusal(await run(lead, "model", { to: "worker", model: "a\u0001b" }))
        .status,
    ).toBe(400);
  });
});

describe("状态门", () => {
  it("在回合里：target_busy，什么都不动", async () => {
    report(worker, "working");
    const outcome = await run(lead, "model", { to: "worker", model: "sonnet" });
    expect(refusal(outcome)).toEqual({ status: 409, code: "target_busy" });
    expect(modelOf(worker)).toBe("opus");
    expect(fixture.terminal.restarts).toEqual([]);
  });

  it("停在审批上：target_awaiting_human，不替人关掉它", async () => {
    report(worker, "blocked", { pendingId: "p1" });
    expect(
      refusal(await run(lead, "model", { to: "worker", model: "sonnet" })).code,
    ).toBe("target_awaiting_human");
    report(worker, "waiting");
    expect(
      refusal(await run(lead, "model", { to: "worker", model: "sonnet" })).code,
    ).toBe("target_awaiting_human");
  });

  it("人握着驱动租约、输入框有半截输入：target_input_pending", async () => {
    fixture.terminal.drive.set(worker, {
      lease: { state: "human", generation: 1, expiresAt: "" },
    });
    expect(
      refusal(await run(lead, "model", { to: "worker", model: "sonnet" })).code,
    ).toBe("target_input_pending");
    fixture.terminal.drive.set(worker, { lease: freeLease(0) });
    const session = (
      fixture.database
        .prepare("SELECT id FROM terminal_sessions WHERE owner_node_id = ?")
        .get(worker) as { id: string }
    ).id;
    fixture.terminal.activity.set(session, {
      pending: true,
      lastInputAt: 1,
      lastOutputAt: 1,
    });
    expect(
      refusal(await run(lead, "model", { to: "worker", model: "sonnet" })).code,
    ).toBe("target_input_pending");
    expect(fixture.terminal.restarts).toEqual([]);
  });

  it("带限流原因的 blocked 与 done 都放行", async () => {
    ok(await run(lead, "model", { to: "worker", model: "sonnet" }));
    report(worker, "done");
    ok(await run(lead, "model", { to: "worker", model: "haiku" }));
    expect(modelOf(worker)).toBe("haiku");
  });
});

describe("不能就地换的节点", () => {
  it("不能续接的 CLI：model_switch_unsupported", async () => {
    const agy = fixture.agentNode("Agy", "agy");
    fixture.name(agy, "agy");
    fixture.session(agy, "agy");
    linkNodes(fixture.database, lead, agy, "supervises");
    report(agy, "done", { agentId: "agy" });
    expect(
      refusal(await run(lead, "model", { to: "agy", model: "x" })),
    ).toEqual({ status: 400, code: "model_switch_unsupported" });
  });

  it("还没有 CLI 会话 id：no_provider_session", async () => {
    report(worker, "blocked", { blockReason: "quota", sessionId: null });
    expect(
      refusal(await run(lead, "model", { to: "worker", model: "sonnet" })),
    ).toEqual({ status: 409, code: "no_provider_session" });
  });

  it("SSH 节点首批不支持", async () => {
    fixture.database.prepare("UPDATE nodes SET data_json = ? WHERE id = ?").run(
      JSON.stringify({
        kind: "terminal",
        agent: { id: "claude", model: "opus" },
        ssh: { hostId: "h" },
      }),
      worker,
    );
    expect(
      refusal(await run(lead, "model", { to: "worker", model: "sonnet" })).code,
    ).toBe("model_switch_unsupported");
  });

  it("不是 Agent 终端：target_not_terminal", async () => {
    const sticky = fixture.stickyNode("Note", "x");
    linkNodes(fixture.database, lead, sticky, "supervises");
    expect(
      refusal(await run(lead, "model", { to: sticky, model: "x" })).code,
    ).toBe("target_not_terminal");
  });
});

describe("换成功之后", () => {
  it("演练不动任何东西", async () => {
    const body = ok(
      await run(lead, "model", {
        to: "worker",
        model: "sonnet",
        "dry-run": true,
      }),
    );
    expect(body.result).toMatchObject({ dryRun: true, to: "sonnet" });
    expect(modelOf(worker)).toBe("opus");
    expect(fixture.terminal.restarts).toEqual([]);
  });

  it("同一个模型不重启", async () => {
    const body = ok(await run(lead, "model", { to: "worker", model: "opus" }));
    expect(body.result).toMatchObject({ unchanged: true, resumed: false });
    expect(fixture.terminal.restarts).toEqual([]);
  });

  it("记进工作项、协调者自己换就不再叫它，并排一条续做提示", async () => {
    item(worker, lead);
    const body = ok(
      await run(lead, "model", {
        to: "worker",
        model: "sonnet",
        reason: "额度用尽",
      }),
    );
    expect(body.result).toMatchObject({ item: "t1" });
    const changes = taskRun(fixture.database, "t1")?.modelChanges ?? [];
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({
      by: lead,
      from: "opus",
      to: "sonnet",
      reason: "额度用尽",
    });
    expect(openEvents(fixture.database, lead, 10)).toEqual([]);
    const queued = pendingFor(fixture.database, worker, 0);
    expect(queued).toHaveLength(1);
    expect(queued[0]?.origin).toBe("mailbox-wake");
    expect(queued[0]?.body).toContain("sonnet");
    expect(queued[0]?.body).toContain("额度用尽");
    expect(queued[0]?.body).toContain("`t1`");
    expect(queued[0]?.body).toContain("canvas report");
    // 工作项推了一帧，画布推了 board.changed。
    const kinds = fixture.events.map((entry) => entry.event.type);
    expect(kinds).toContain("workflow.task");
    expect(kinds).toContain("board.changed");
  });

  it("协调者之上的主换的：协调者收到一条 report 事件", async () => {
    item(worker, lead);
    ok(await run(boss, "model", { to: worker, model: "sonnet" }));
    const events = openEvents(fixture.database, lead, 10);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ kind: "report", itemId: "t1" });
    expect(events[0]?.summary).toContain("opus");
    expect(events[0]?.summary).toContain("sonnet");
  });

  it("没有进行中的工作项就不投续做提示", async () => {
    ok(await run(lead, "model", { to: "worker", model: "sonnet" }));
    expect(pendingFor(fixture.database, worker, 0)).toEqual([]);
  });
});

describe("失败就回滚", () => {
  it("接不回来：agent.model 写回旧值并再接一次，答 model_switch_failed", async () => {
    fixture.terminal.restartFailures.push(
      new CoreFailure(409, "wake_failed", "agentDidNotStart"),
    );
    item(worker, lead);
    const outcome = await run(lead, "model", {
      to: "worker",
      model: "bogus-model",
    });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.code).toBe("model_switch_failed");
      expect(outcome.detail).toMatchObject({ rolledBack: true, model: "opus" });
    }
    expect(modelOf(worker)).toBe("opus");
    expect(fixture.terminal.restarts).toEqual([worker, worker]);
    // 失败的切换不留记录、不投续做提示。
    expect(taskRun(fixture.database, "t1")?.modelChanges).toEqual([]);
    expect(pendingFor(fixture.database, worker, 0)).toEqual([]);
  });

  it("回滚也接不回来：如实说", async () => {
    fixture.terminal.restartFailures.push(
      new CoreFailure(409, "wake_failed", "a"),
      new CoreFailure(409, "wake_failed", "b"),
    );
    const outcome = await run(lead, "model", { to: "worker", model: "x" });
    expect(outcome.ok === false && outcome.detail).toMatchObject({
      rolledBack: false,
    });
    expect(modelOf(worker)).toBe("opus");
  });

  it("同一个节点正在切换：switch_in_progress，数据不留", async () => {
    fixture.terminal.restartFailures.push(
      new CoreFailure(409, "switch_in_progress", "busy"),
    );
    expect(
      refusal(await run(lead, "model", { to: "worker", model: "sonnet" })),
    ).toEqual({ status: 409, code: "switch_in_progress" });
    expect(modelOf(worker)).toBe("opus");
    expect(fixture.terminal.restarts).toEqual([worker]);
  });
});

describe("ACP 驱动", () => {
  beforeEach(() => {
    fixture.database
      .prepare("UPDATE terminal_sessions SET backend_kind = 'acp'")
      .run();
    fixture.terminal.acpCatalog.set(worker, {
      currentModelId: "opus",
      availableModels: [
        { modelId: "opus", name: "Opus" },
        { modelId: "sonnet", name: "Sonnet" },
        { modelId: "haiku" },
      ],
    });
  });

  it("走会话自己的 setModel，不重启，成功后才写节点数据", async () => {
    const body = ok(
      await run(lead, "model", { to: "worker", model: "sonnet" }),
    );
    expect(body.result).toMatchObject({ driver: "acp", to: "sonnet" });
    expect(fixture.terminal.acpSets).toEqual([
      { nodeId: worker, model: "sonnet" },
    ]);
    expect(fixture.terminal.restarts).toEqual([]);
    expect(modelOf(worker)).toBe("sonnet");
  });

  it("目录里没有：原码原状态，节点数据不动", async () => {
    fixture.terminal.acpSetError = new CoreFailure(
      409,
      "acp_model_unavailable",
      "the agent offers no model x",
    );
    expect(
      refusal(await run(lead, "model", { to: "worker", model: "x" })),
    ).toEqual({ status: 409, code: "acp_model_unavailable" });
    expect(modelOf(worker)).toBe("opus");
  });

  it("--list 只读：当前模型、同一家其他模型、其他 CLI", async () => {
    const body = ok(await run(lead, "model", { to: "worker", list: true }));
    const result = body.result as {
      current: string;
      driver: string;
      models: { id: string }[];
      others: { agent: string; verifiedLogin: boolean }[];
    };
    expect(result.current).toBe("opus");
    expect(result.driver).toBe("acp");
    expect(result.models.map((model) => model.id)).toEqual(["sonnet", "haiku"]);
    expect(Array.isArray(result.others)).toBe(true);
    expect(fixture.terminal.acpSets).toEqual([]);
    expect(modelOf(worker)).toBe("opus");
  });
});

describe("人的入口 switchModel", () => {
  it("人换的：协调者收到事件，记录里 by 是 person", async () => {
    item(worker, lead);
    const target = loadNode(fixture.database, worker);
    if (target === undefined) throw new Error("no node");
    const switched = await switchModel(fixture.collab, {
      target,
      model: "sonnet",
      reason: null,
      by: "person",
    });
    expect(switched).toMatchObject({ from: "opus", to: "sonnet" });
    expect(taskRun(fixture.database, "t1")?.modelChanges[0]?.by).toBe("person");
    expect(openEvents(fixture.database, lead, 10)[0]?.summary).toContain("人");
  });
});
