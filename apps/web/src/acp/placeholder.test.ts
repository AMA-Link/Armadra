import { describe, expect, it } from "vitest";
import type { TimelineApprovalItem } from "@armadra/shared";

import { composerPlaceholder, lastApprovalRejected } from "./placeholder";
import { userItem } from "@/timeline/view/fixtures";

const idle = {
  offline: false,
  awaitingApproval: false,
  rejected: false,
  streaming: false,
  noTurns: false,
};

describe("composerPlaceholder", () => {
  it("没有任何状态时是「回复」", () => {
    expect(composerPlaceholder(idle).key).toBe("acp.placeholder.reply");
  });

  it("每种状态各自命中", () => {
    expect(composerPlaceholder({ ...idle, offline: true }).key).toBe(
      "acp.placeholder.offline",
    );
    for (const reason of ["quota", "rate_limited", "auth"]) {
      expect(composerPlaceholder({ ...idle, blockReason: reason }).key).toBe(
        `acp.placeholder.${reason}`,
      );
    }
    expect(composerPlaceholder({ ...idle, awaitingApproval: true }).key).toBe(
      "acp.placeholder.approval",
    );
    expect(composerPlaceholder({ ...idle, rejected: true }).key).toBe(
      "acp.placeholder.rejected",
    );
    expect(composerPlaceholder({ ...idle, streaming: true }).key).toBe(
      "acp.placeholder.busy",
    );
    expect(composerPlaceholder({ ...idle, noTurns: true }).key).toBe(
      "acp.placeholder.first",
    );
  });

  it("次序：提示 > 离线 > 限制 > 等审批 > 被拒 > 进行中 > 无回合", () => {
    let state = {
      ...idle,
      hint: "path",
      offline: true,
      blockReason: "quota",
      awaitingApproval: true,
      rejected: true,
      streaming: true,
      noTurns: true,
    };
    expect(composerPlaceholder(state)).toEqual({ hint: "path" });
    const { hint, ...rest } = state;
    void hint;
    state = rest as typeof state;
    const order = [
      ["offline", "acp.placeholder.offline"],
      ["blockReason", "acp.placeholder.quota"],
      ["awaitingApproval", "acp.placeholder.approval"],
      ["rejected", "acp.placeholder.rejected"],
      ["streaming", "acp.placeholder.busy"],
      ["noTurns", "acp.placeholder.first"],
    ] as const;
    for (const [field, key] of order) {
      expect(composerPlaceholder(state).key).toBe(key);
      state = {
        ...state,
        [field]: field === "blockReason" ? undefined : false,
      };
    }
    expect(composerPlaceholder(state).key).toBe("acp.placeholder.reply");
  });

  it("不认识的限制原因不占位", () => {
    expect(composerPlaceholder({ ...idle, blockReason: "weird" }).key).toBe(
      "acp.placeholder.reply",
    );
  });
});

function approval(kind: string, answered = true): TimelineApprovalItem {
  return {
    id: "ap1",
    kind: "approval",
    turn: 1,
    ord: 2,
    rev: 1,
    source: "acp",
    at: 1,
    gen: 1,
    pendingId: "p1",
    protocol: "acp",
    options: [{ optionId: "o", name: "x", kind }],
    state: answered ? "answered" : "pending",
    ...(answered ? { answer: { optionId: "o" } } : {}),
  } as TimelineApprovalItem;
}

describe("lastApprovalRejected", () => {
  it("最近一次审批被拒、其后没有新的提问", () => {
    expect(
      lastApprovalRejected([userItem(1, "a"), approval("reject_once")]),
    ).toBe(true);
  });
  it("允许、待答、或之后你又说话了都不算", () => {
    expect(lastApprovalRejected([approval("allow_once")])).toBe(false);
    expect(lastApprovalRejected([approval("reject_once", false)])).toBe(false);
    expect(
      lastApprovalRejected([approval("reject_once"), userItem(2, "again")]),
    ).toBe(false);
    expect(lastApprovalRejected([])).toBe(false);
  });
});
