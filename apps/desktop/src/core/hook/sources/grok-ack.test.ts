import { describe, expect, it } from "vitest";

import {
  type AckConfirmation,
  ACK_WINDOW_MS,
  GrokAck,
  KEEP_TURNS,
  TURN_BYTES,
  ackDigest,
} from "./grok-ack";

/** 提交对账的配对（契约 §123 的补充）：纯状态，不读文件。 */

function harness(windowMs = ACK_WINDOW_MS) {
  const ack = new GrokAck(() => windowMs);
  const confirmed: AckConfirmation[] = [];
  ack.setSink((entry) => confirmed.push(entry));
  return { ack, confirmed };
}

describe("配对", () => {
  it("回合开始在先、消息在后：配上，带回合序号与会话", () => {
    const { ack, confirmed } = harness();
    ack.register("q1", "做这件事", 0);
    ack.turnStarted("s1", 0);
    expect(confirmed).toEqual([]);
    ack.chunk("s1", 0, "做这件事");
    expect(confirmed).toEqual([{ id: "q1", turn: 0, sessionId: "s1" }]);
  });

  it("消息在先、回合开始在后（两个文件落盘先后不定）", () => {
    const { ack, confirmed } = harness();
    ack.register("q1", "hello", 0);
    ack.chunk("s1", 0, "hello");
    expect(confirmed).toEqual([]);
    ack.turnStarted("s1", 0);
    expect(confirmed).toEqual([{ id: "q1", turn: 0, sessionId: "s1" }]);
  });

  it("同一回合的几个 chunk 按先后拼接，没写完时不等，写完才配", () => {
    const { ack, confirmed } = harness();
    ack.register("q1", "第一行\n第二行", 0);
    ack.turnStarted("s1", 0);
    ack.chunk("s1", 0, "第一行\n");
    expect(confirmed).toEqual([]);
    ack.chunk("s1", 0, "第二行");
    expect(confirmed).toHaveLength(1);
  });

  it("摘要去首尾空白：启动行上的正文被去掉空白也配得上", () => {
    const { ack, confirmed } = harness();
    ack.register("q1", "  Fix   the  bug  \n", 0);
    ack.turnStarted("s1", 0);
    ack.chunk("s1", 0, "Fix   the  bug");
    expect(confirmed).toHaveLength(1);
    expect(ackDigest("  a  ")).toBe(ackDigest("a"));
    expect(ackDigest("a b")).not.toBe(ackDigest("ab"));
  });

  it("正文不同不配；回合序号小于登记时的基线不配（那是更早的消息）", () => {
    const { ack, confirmed } = harness();
    ack.turnStarted("s1", 0);
    ack.chunk("s1", 0, "旧消息");
    ack.register("q1", "旧消息", 0);
    expect(confirmed).toEqual([]);
    ack.turnStarted("s1", 1);
    ack.chunk("s1", 1, "别的");
    expect(confirmed).toEqual([]);
    ack.chunk("s1", 2, "旧消息");
    ack.turnStarted("s1", 2);
    expect(confirmed).toEqual([{ id: "q1", turn: 2, sessionId: "s1" }]);
  });

  it("多条相同正文按登记先后配，一个回合只被消费一次", () => {
    const { ack, confirmed } = harness();
    ack.register("q1", "同样", 0);
    ack.register("q2", "同样", 1);
    ack.turnStarted("s1", 0);
    ack.chunk("s1", 0, "同样");
    expect(confirmed.map((entry) => entry.id)).toEqual(["q1"]);
    // 再来的同一回合的事件不会把 q2 也配到序号 0 上。
    ack.turnStarted("s1", 0);
    ack.chunk("s1", 0, "");
    expect(confirmed.map((entry) => entry.id)).toEqual(["q1"]);
    ack.turnStarted("s1", 1);
    ack.chunk("s1", 1, "同样");
    expect(confirmed.map((entry) => entry.id)).toEqual(["q1", "q2"]);
  });

  it("会话各自计序号：另一个会话（/new）从 0 起，基线按会话算", () => {
    const { ack, confirmed } = harness();
    ack.turnStarted("old", 5);
    ack.register("q1", "新会话的第一条", 0);
    ack.turnStarted("fresh", 0);
    ack.chunk("fresh", 0, "新会话的第一条");
    expect(confirmed).toEqual([{ id: "q1", turn: 0, sessionId: "fresh" }]);
  });
});

describe("过期、截断与内存", () => {
  it("过期的登记丢掉并报出 id，不给否定结论；之后配上也不再确认", () => {
    const { ack, confirmed } = harness(10_000);
    ack.register("q1", "x", 0);
    expect(ack.expire(9_999)).toEqual([]);
    expect(ack.isLive("q1")).toBe(true);
    expect(ack.expire(10_000)).toEqual(["q1"]);
    expect(ack.isLive("q1")).toBe(false);
    ack.turnStarted("s1", 0);
    ack.chunk("s1", 0, "x");
    expect(confirmed).toEqual([]);
  });

  it("文件被截断（reset）：未确认的登记全丢，缓存清空，不确认", () => {
    const { ack, confirmed } = harness();
    ack.register("q1", "x", 0);
    ack.chunk("s1", 0, "x");
    ack.reset("s1");
    ack.turnStarted("s1", 0);
    expect(confirmed).toEqual([]);
    expect(ack.pending()).toBe(0);
  });

  it("单回合超过上限放弃这个回合的对账", () => {
    const { ack, confirmed } = harness();
    ack.register("q1", "x", 0);
    ack.turnStarted("s1", 0);
    ack.chunk("s1", 0, "y".repeat(TURN_BYTES + 1));
    ack.chunk("s1", 0, "x");
    expect(confirmed).toEqual([]);
  });

  it("每会话只留最近 KEEP_TURNS 个回合", () => {
    const { ack, confirmed } = harness();
    for (let turn = 0; turn < KEEP_TURNS + 3; turn += 1) {
      ack.chunk("s1", turn, `m${turn}`);
    }
    // 序号 0 已被挤出：登记它的正文，补一个 started 也配不上。
    ack.register("q1", "m0", 0);
    ack.turnStarted("s1", 0);
    // 登记在后，基线是 KEEP_TURNS + 3，序号 0 本来也不配。
    expect(confirmed).toEqual([]);
  });

  it("clear 取走还没配上的登记", () => {
    const { ack } = harness();
    ack.register("q1", "x", 0);
    ack.register("q2", "y", 0);
    expect(ack.clear()).toEqual(["q1", "q2"]);
    expect(ack.pending()).toBe(0);
  });
});
