import { describe, expect, it } from "vitest";

import {
  ATTENTION_CLASSES,
  type AttentionClass,
  type AttentionFacts,
  attentionClass,
  attentionRank,
} from "./attention.js";

describe("attentionClass（契约 §139）", () => {
  it.each<[string, AttentionFacts, AttentionClass]>([
    ["阶段 person/answer", { stage: "person/answer" }, "decision"],
    ["有交回", { handback: true, stage: "working" }, "decision"],
    ["等人太久且没有原因", { stalled: "needsHuman" }, "decision"],
    ["事件 attention", { eventKind: "attention" }, "decision"],
    ["事件 handback", { eventKind: "handback" }, "decision"],
    ["事件 followup", { eventKind: "followup" }, "decision"],
    ["事件 intake", { eventKind: "intake" }, "decision"],
    ["阶段 person/failed", { stage: "person/failed" }, "failure"],
    ["交付被拒 person/delivery", { stage: "person/delivery" }, "failure"],
    ["任务行 failed", { taskStatus: "failed", stage: "working" }, "failure"],
    ["事件 interrupted", { eventKind: "interrupted" }, "failure"],
    [
      "事件 task-done 失败",
      { eventKind: "task-done", taskStatus: "failed" },
      "failure",
    ],
    ["阶段 person/review", { stage: "person/review" }, "review"],
    [
      "事件 report ready",
      { eventKind: "report", reportState: "ready" },
      "review",
    ],
    ["阶段 person/blocked 无原因", { stage: "person/blocked" }, "stuck"],
    ["标记 stalled", { stalled: "stalled" }, "stuck"],
    ["标记 idleWaiting", { stalled: "idleWaiting" }, "stuck"],
    ["标记 allWaiting", { stalled: "allWaiting" }, "stuck"],
    ["事件 stalled", { eventKind: "stalled" }, "stuck"],
    [
      "事件 report blocked",
      { eventKind: "report", reportState: "blocked" },
      "stuck",
    ],
    ["有原因", { blockReason: "quota", stage: "person/blocked" }, "limit"],
    ["事件 limited", { eventKind: "limited" }, "limit"],
    [
      "事件 stalled 带原因",
      { eventKind: "stalled", blockReason: "auth" },
      "limit",
    ],
    ["模型报错", { errored: true }, "limit"],
    ["事件 inbox", { eventKind: "inbox" }, "other"],
    ["事件 external", { eventKind: "external" }, "other"],
    [
      "事件 task-done 成功",
      { eventKind: "task-done", taskStatus: "done" },
      "other",
    ],
    [
      "事件 report progress",
      { eventKind: "report", reportState: "progress" },
      "other",
    ],
    ["进行中", { stage: "working" }, "other"],
    ["没有事实", {}, "other"],
  ])("%s", (_name, facts, expected) => {
    expect(attentionClass(facts)).toBe(expected);
  });

  it("次序：决定 > 失败 > 审阅 > 卡住 > 额度 > 其他", () => {
    expect(ATTENTION_CLASSES.map(attentionRank)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(attentionClass({ handback: true, stage: "person/failed" })).toBe(
      "decision",
    );
    expect(
      attentionClass({ stage: "person/failed", blockReason: "quota" }),
    ).toBe("failure");
  });
});
