import { describe, expect, it } from "vitest";

import {
  FEATURE_FLAGS,
  SESSION_MODE_ENABLED,
  featureEnabled,
  sessionModeDriver,
  sessionModeEnabled,
  setSessionModeForTest,
} from "../src/index.js";

describe("功能开关（#295）", () => {
  it("六项暂时下线的功能默认关", () => {
    expect(FEATURE_FLAGS).toEqual({
      credentials: false,
      usage: false,
      activityCards: false,
      scheduledTasks: false,
      workflows: false,
      sessionMode: false,
    });
    expect(featureEnabled("usage")).toBe(false);
  });

  it("可以传入另一张表（恢复时只改常量）", () => {
    const on = { ...FEATURE_FLAGS, workflows: true };
    expect(featureEnabled("workflows", on)).toBe(true);
    expect(featureEnabled("usage", on)).toBe(false);
  });

  it("会话模式关着：驱动恒为终端，打开后原样", () => {
    expect(SESSION_MODE_ENABLED).toBe(false);
    expect(sessionModeDriver("acp")).toBe("terminal");
    expect(sessionModeDriver("terminal")).toBe("terminal");
    expect(sessionModeDriver("acp", true)).toBe("acp");
    setSessionModeForTest(true);
    expect(sessionModeEnabled()).toBe(true);
    expect(sessionModeDriver("acp")).toBe("acp");
    setSessionModeForTest();
    expect(sessionModeEnabled()).toBe(false);
  });
});
