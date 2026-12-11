import { appendFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { NO_CUSTOM_AGENTS } from "../../agent/registry";
import { nodeAckReady } from "../../agent/state-source";
import {
  resetSubmitConfirms,
  submitConfirms,
  watchSubmit,
} from "../../collab/submit-confirm";
import { tempDir } from "../../testing/temp-dir";
import type { StateSlotContext } from "../../timeline/sources/state-slot";
import { FakeTimers } from "../../timeline/testing";
import type { AgentEvent } from "../normalize/event";
import {
  type GrokDeps,
  encodeCwd,
  grokSlotProvider,
  locateEvents,
  readActiveSessions,
} from "./grok-events";

/**
 * 读取槽的提交对账（契约 §123 的补充）：槽读 `updates.jsonl`、接投递登记、配上后
 * 只确认那一条。文件形状取自 1.0.92 的真文件，内容是编的。
 */

const NODE = "node-ack";
const ROOT_PID = 100;
const CWD = "/work/ack project";
const SESSION = "mine";

let home: string;
let timers: FakeTimers;
let reports: AgentEvent[];
let options: unknown[];

const eventsPath = () =>
  join(home, "sessions", encodeCwd(CWD), SESSION, "events.jsonl");
const updatesPath = () =>
  join(home, "sessions", encodeCwd(CWD), SESSION, "updates.jsonl");
const turnStarted = (turn: number) =>
  `${JSON.stringify({ ts: new Date(timers.now()).toISOString(), type: "turn_started", turn_number: turn })}\n`;
const prompt = (text: string, promptIndex: number) =>
  `${JSON.stringify({
    method: "session/update",
    params: {
      update: {
        sessionUpdate: "user_message_chunk",
        content: { type: "text", text },
        _meta: { promptIndex },
      },
    },
  })}\n`;

const deps = (): GrokDeps => ({
  home: (override) => override ?? home,
  readActive: readActiveSessions,
  processTable: () => ({
    parents: new Map([[ROOT_PID, 1]]),
    names: new Map(),
    startedMs: new Map(),
  }),
  platform: () => "darwin",
  locate: locateEvents,
  now: () => timers.now(),
});

function open() {
  const context: StateSlotContext = {
    nodeId: NODE,
    workspaceId: "ws",
    agentId: "grok",
    sessionId: "term-1",
    generation: 1,
    cwd: CWD,
    startedAtMs: 0,
    pid: () => ROOT_PID,
    remote: () => false,
    env: () => undefined,
    screen: async () => undefined,
    report: (event, opts) => {
      reports.push({ ...event });
      options.push(opts);
      return true;
    },
    timers,
    log: { warn: () => undefined, debug: () => undefined },
  };
  return grokSlotProvider(deps()).open(context)!;
}

const deliver = (id: string, text: string) =>
  watchSubmit(
    { settings: NO_CUSTOM_AGENTS } as never,
    { id, targetNodeId: NODE } as never,
    { id: NODE, agentId: "grok" } as never,
    {},
    timers.now(),
    text,
  );

beforeEach(() => {
  home = tempDir("armadra-grok-ack-");
  timers = new FakeTimers(Date.parse("2026-12-11T08:00:00Z"));
  reports = [];
  options = [];
  resetSubmitConfirms();
  writeFileSync(
    join(home, "active_sessions.json"),
    JSON.stringify([
      {
        session_id: SESSION,
        pid: ROOT_PID,
        cwd: CWD,
        pid_start: 1,
        opened_at: "2026-12-11T00:00:00Z",
      },
    ]),
  );
  mkdirSync(join(eventsPath(), ".."), { recursive: true });
  writeFileSync(eventsPath(), "");
  writeFileSync(updatesPath(), "");
});

afterEach(() => {
  resetSubmitConfirms();
  rmSync(home, { recursive: true, force: true });
});

describe("读取槽的提交对账", () => {
  it("两个文件都读得了才就绪；槽停止后撤销", () => {
    const slot = open();
    slot.start();
    expect(nodeAckReady(NODE)).toBe(true);
    slot.stop();
    expect(nodeAckReady(NODE)).toBe(false);
  });

  it("没有 updates.jsonl：不就绪，events.jsonl 的读法不受影响", () => {
    rmSync(updatesPath());
    const slot = open();
    slot.start();
    expect(nodeAckReady(NODE)).toBe(false);
    appendFileSync(eventsPath(), turnStarted(0));
    slot.poke?.();
    expect(
      reports.filter((e) => e.kind === "state").map((e) => e.state),
    ).toEqual(["working"]);
    slot.stop();
  });

  it("投递后两个文件配上：只确认这一条，节点级的 working 不清别的", () => {
    const slot = open();
    slot.start();
    deliver("q1", "做 A");
    deliver("q2", "做 B");
    expect(submitConfirms().size()).toBe(2);
    appendFileSync(updatesPath(), prompt("做 A", 0));
    appendFileSync(eventsPath(), turnStarted(0));
    slot.poke?.();
    expect(submitConfirms().size()).toBe(1);
    // 节点级的信号不清对账中的那一条。
    submitConfirms().confirm(NODE);
    expect(submitConfirms().size()).toBe(1);
    slot.stop();
  });

  it("消息先写、回合开始后写，也配得上", () => {
    const slot = open();
    slot.start();
    deliver("q1", "做 A");
    appendFileSync(updatesPath(), prompt("做 A", 0));
    slot.poke?.();
    expect(submitConfirms().size()).toBe(1);
    appendFileSync(eventsPath(), turnStarted(0));
    slot.poke?.();
    expect(submitConfirms().size()).toBe(0);
    slot.stop();
  });

  it("对账窗口过了没配上：退回今天的信号（窗口里 working 过就算确认）", () => {
    const slot = open();
    slot.start();
    deliver("q1", "没有对上的");
    appendFileSync(eventsPath(), turnStarted(0));
    slot.poke?.();
    submitConfirms().confirm(NODE);
    expect(submitConfirms().size()).toBe(1);
    timers.advance(10_001);
    slot.poke?.();
    expect(submitConfirms().size()).toBe(0);
    slot.stop();
  });

  it("登记之前就在文件里的回合不配（基线）", () => {
    appendFileSync(eventsPath(), turnStarted(0));
    appendFileSync(updatesPath(), prompt("做 A", 0));
    const slot = open();
    slot.start();
    deliver("q1", "做 A");
    slot.poke?.();
    expect(submitConfirms().size()).toBe(1);
    slot.stop();
  });

  it("运行关联：新一轮的上报带终端绑定请求与提示正文，chunk 后到则压住再放", () => {
    const slot = open();
    slot.start();
    appendFileSync(eventsPath(), turnStarted(0));
    slot.poke?.();
    expect(reports.filter((e) => e.kind === "state")).toEqual([]);
    appendFileSync(updatesPath(), prompt("做 ", 0));
    appendFileSync(updatesPath(), prompt("A", 0));
    slot.poke?.();
    const states = reports.filter((e) => e.kind === "state");
    expect(states.map((e) => [e.state, e.newTurn, e.sessionId])).toEqual([
      ["working", true, SESSION],
    ]);
    const at = reports.indexOf(states[0]!);
    expect(options[at]).toEqual({
      rawPayload: { prompt: "做 A" },
      bind: true,
    });
    slot.stop();
  });

  it("运行关联：updates.jsonl 读得了而这一轮始终没有 chunk：压满期限后照常放行", () => {
    const slot = open();
    slot.start();
    appendFileSync(eventsPath(), turnStarted(0));
    slot.poke?.();
    timers.advance(1_000);
    slot.poke?.();
    expect(reports.filter((e) => e.kind === "state")).toEqual([]);
    timers.advance(1_001);
    slot.poke?.();
    const states = reports.filter((e) => e.kind === "state");
    expect(states.map((e) => e.state)).toEqual(["working"]);
    expect(options[reports.indexOf(states[0]!)]).toEqual({ bind: true });
    slot.stop();
  });

  it("运行关联：回合结束的 done 也带终端绑定请求", () => {
    const slot = open();
    slot.start();
    appendFileSync(updatesPath(), prompt("做 A", 0));
    appendFileSync(eventsPath(), turnStarted(0));
    slot.poke?.();
    appendFileSync(
      eventsPath(),
      `${JSON.stringify({ ts: new Date(timers.now()).toISOString(), type: "turn_ended", turn_number: 0, reason: "end_turn" })}\n`,
    );
    slot.poke?.();
    const at = reports.findIndex((e) => e.state === "done");
    expect(at).toBeGreaterThanOrEqual(0);
    expect(options[at]).toEqual({ bind: true });
    slot.stop();
  });
});
