import { describe, expect, it } from "vitest";

import { classifyLimit } from "./limit-reason";

/**
 * 每家至少一条命中、一条不命中、一条没核实只到展示级（契约 §134）。样本是各家
 * 报错的结构与措辞，不含任何真实账户信息。
 */
describe("classifyLimit structured signals decide the state", () => {
  it("claude: the StopFailure error class", () => {
    expect(
      classifyLimit({ agentId: "claude", kind: "rate_limit" }),
    ).toMatchObject({
      reason: "rate_limited",
      level: "state",
    });
    expect(
      classifyLimit({ agentId: "claude", kind: "authentication_failed" }),
    ).toMatchObject({ reason: "auth", level: "state" });
    expect(
      classifyLimit({ agentId: "claude", kind: "billing_error" }),
    ).toMatchObject({
      reason: "quota",
      level: "state",
    });
    // An error class that is not a limit is not one.
    expect(
      classifyLimit({ agentId: "claude", kind: "server_error" }),
    ).toBeUndefined();
    expect(
      classifyLimit({ agentId: "claude", kind: "invalid_request" }),
    ).toBeUndefined();
  });

  it("opencode: error name and status code", () => {
    expect(
      classifyLimit({ agentId: "opencode", name: "ProviderAuthError" }),
    ).toMatchObject({ reason: "auth", level: "state" });
    expect(classifyLimit({ agentId: "opencode", status: 429 })).toMatchObject({
      reason: "rate_limited",
      level: "state",
    });
    expect(classifyLimit({ agentId: "opencode", status: 402 })).toMatchObject({
      reason: "quota",
    });
    expect(classifyLimit({ agentId: "opencode", status: 401 })).toMatchObject({
      reason: "auth",
    });
    expect(classifyLimit({ agentId: "opencode", status: 500 })).toBeUndefined();
    expect(
      classifyLimit({ agentId: "opencode", name: "MessageAbortedError" }),
    ).toBeUndefined();
  });

  it("a 429 whose text says quota is a quota, not a rate limit", () => {
    expect(
      classifyLimit({
        agentId: "opencode",
        status: 429,
        text: "You exceeded your current quota, please check your plan",
      }),
    ).toMatchObject({ reason: "quota", level: "state" });
  });

  it("acp: the auth-required code and the status in error data", () => {
    expect(classifyLimit({ rpcCode: -32000 })).toMatchObject({
      reason: "auth",
      level: "state",
    });
    expect(classifyLimit({ rpcCode: -32603, status: 429 })).toMatchObject({
      reason: "rate_limited",
    });
    expect(classifyLimit({ rpcCode: -32603 })).toBeUndefined();
  });

  it("ama: a structured error_kind from the agent wins over its text", () => {
    expect(
      classifyLimit({ agentId: "ama", kind: "quota", text: "boom" }),
    ).toMatchObject({ reason: "quota", level: "state" });
  });
});

describe("classifyLimit text signatures stay at display level until verified", () => {
  const cases: [string, string, string][] = [
    [
      "claude",
      "Claude usage limit reached. Your limit will reset at 3pm",
      "quota",
    ],
    ["codex", "You've hit your usage limit. Try again later", "quota"],
    ["pi", "429 Too Many Requests", "rate_limited"],
    ["omp", "rate limit exceeded, retry later", "rate_limited"],
    ["ama", "provider is overloaded", "rate_limited"],
    ["copilot", "Quota exceeded for this month", "quota"],
    ["antigravity", "Invalid API key provided", "auth"],
    ["grok", "Not logged in. Please run /login", "auth"],
  ];
  for (const [agentId, text, reason] of cases) {
    it(`${agentId}: ${reason}`, () => {
      expect(classifyLimit({ agentId, text })).toMatchObject({
        reason,
        level: "display",
      });
    });
  }

  it("does not match an ordinary failure", () => {
    for (const agentId of [
      "claude",
      "codex",
      "opencode",
      "pi",
      "omp",
      "ama",
      "copilot",
      "antigravity",
      "grok",
    ]) {
      expect(
        classifyLimit({ agentId, text: "Cannot read properties of undefined" }),
      ).toBeUndefined();
      expect(
        classifyLimit({ agentId, text: "tool call failed: ENOENT" }),
      ).toBeUndefined();
    }
  });

  it("reads only the first line", () => {
    expect(
      classifyLimit({ agentId: "pi", text: "ok\nrate limit exceeded" }),
    ).toBeUndefined();
  });

  it("is happy with a custom agent id that has no dialect", () => {
    expect(
      classifyLimit({ agentId: "custom:foo", text: "rate limit exceeded" }),
    ).toMatchObject({ reason: "rate_limited", level: "display" });
  });
});
