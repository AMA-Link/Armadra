import { describe, expect, it } from "vitest";

import { edgeStateOf, flowStatus, type FlowFacts } from "./status";

const s = (facts: FlowFacts) => flowStatus(facts);

describe("flowStatus（设计稿 §4.2）", () => {
  it("1 失败与未报告已升级", () => {
    expect(s({ lifecycle: "failed" })).toMatchObject({
      tone: "failed",
      statusKey: "flow.status.failed",
    });
    expect(
      s({
        lifecycle: "running",
        working: true,
        unreported: { reminded: true, escalated: true },
      }),
    ).toMatchObject({ tone: "failed", statusKey: "flow.status.unreported" });
  });
  it("2 报告阻塞或失败，即使任务行已结束", () => {
    expect(s({ lifecycle: "done", report: "failed" }).tone).toBe("failed");
    expect(s({ lifecycle: "done", report: "blocked" })).toMatchObject({
      tone: "attention",
      mark: "alert",
    });
    expect(s({ lifecycle: "done", declared: "blocked" }).tone).toBe(
      "attention",
    );
    expect(s({ lifecycle: "done", declared: "failed" }).tone).toBe("failed");
  });
  it("3 交付被拒带次数", () => {
    const r = s({
      lifecycle: "running",
      delivery: { accepted: false, attempts: 2 },
    });
    expect(r.tone).toBe("attention");
    expect(r.badges[0]).toMatchObject({ count: 2 });
  });
  it("4 等人，5 额度", () => {
    expect(s({ lifecycle: "waiting" }).statusKey).toBe("flow.status.needsYou");
    expect(
      s({ lifecycle: "running", needsPerson: true, personKey: "x" }).statusKey,
    ).toBe("x");
    expect(s({ lifecycle: "running", blockReason: "quota" }).statusKey).toBe(
      "flow.status.quota",
    );
    expect(
      s({ lifecycle: "running", blockReason: "rateLimit" }).statusKey,
    ).toBe("flow.status.rateLimit");
    expect(s({ lifecycle: "running", blockReason: "auth" }).statusKey).toBe(
      "flow.status.auth",
    );
  });
  it("6 无活动：不转圈", () => {
    const r = s({ lifecycle: "running", working: true, stalled: true });
    expect(r).toMatchObject({ tone: "paused", quiet: true, mark: "pause" });
  });
  it("7 已提醒，8 进行中", () => {
    expect(
      s({
        lifecycle: "running",
        working: true,
        unreported: { reminded: true, escalated: false },
      }).statusKey,
    ).toBe("flow.status.reminded");
    expect(s({ lifecycle: "running", working: true })).toMatchObject({
      tone: "working",
      mark: "spin",
    });
  });
  it("9 汇合节点", () => {
    const base = { kind: "integration" as const, lifecycle: "done" as const };
    expect(
      s({ ...base, integration: { status: "conflicted", check: null } }).tone,
    ).toBe("failed");
    expect(
      s({
        ...base,
        integration: { status: "partial", check: null, waived: true },
      }).badges,
    ).toHaveLength(1);
    expect(
      s({ ...base, integration: { status: "merged", check: "failed" } }).tone,
    ).toBe("attention");
    expect(
      s({ ...base, integration: { status: "merged", check: "timeout" } }).tone,
    ).toBe("attention");
    expect(
      s({ ...base, integration: { status: "merged", check: "passed" } }).tone,
    ).toBe("done");
    expect(
      s({ ...base, integration: { status: "merged", check: null } }).tone,
    ).toBe("done");
  });
  it("10 完成，11 未核对，交付未通过不算完成", () => {
    expect(
      s({ lifecycle: "done", delivery: { accepted: true, attempts: 0 } }),
    ).toMatchObject({ tone: "done", mark: "check" });
    expect(
      s({ lifecycle: "done", deliveryUnchecked: true }).badges[0]!.key,
    ).toBe("flow.badge.unchecked");
    expect(
      s({ lifecycle: "done", delivery: { accepted: false, attempts: 0 } }).tone,
    ).toBe("attention");
  });
  it("12、13 排队与跳过", () => {
    expect(s({ lifecycle: "pending" }).tone).toBe("queued");
    for (const l of ["skipped", "cancelled", "stopped"] as const) {
      expect(s({ lifecycle: l }).tone).toBe("idle");
    }
  });

  describe("不变式", () => {
    it("报告阻塞或失败的永远不是完成", () => {
      for (const report of ["blocked", "failed"] as const) {
        for (const lifecycle of [
          "done",
          "running",
          "waiting",
          "pending",
        ] as const) {
          const r = s({
            lifecycle,
            report,
            working: true,
            delivery: { accepted: true, attempts: 0 },
          });
          expect(r.tone).not.toBe("done");
          expect(r.mark).not.toBe("check");
        }
      }
    });
    it("working 只有一个出口：Agent 确在工作", () => {
      for (const working of [undefined, false]) {
        expect(s({ lifecycle: "running", working }).tone).not.toBe("working");
      }
      expect(s({ lifecycle: "running", working: true }).tone).toBe("working");
    });
    it("每种状态的色调与图标成对且不共用", () => {
      const pairs = new Set(
        (
          [
            { lifecycle: "running", working: true },
            { lifecycle: "waiting" },
            { lifecycle: "failed" },
            { lifecycle: "done" },
            { lifecycle: "running" },
          ] as FlowFacts[]
        ).map((f) => `${s(f).tone}/${s(f).mark}`),
      );
      expect(pairs.size).toBe(5);
    });
  });
});

describe("edgeStateOf", () => {
  it("已走过、失败、等待、空闲", () => {
    expect(edgeStateOf("done", "working")).toBe("taken");
    expect(edgeStateOf("failed", "queued")).toBe("failed");
    expect(edgeStateOf("working", "queued")).toBe("waiting");
    expect(edgeStateOf("done", "queued")).toBe("idle");
  });
});
