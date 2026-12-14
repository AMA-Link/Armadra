import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setSessionModeForTest, type AgentInfo } from "@armadra/shared";

import { canUseAcp, driverOf, preferredView } from "../acp/driver";
import { attachable } from "../acp/attach-session";
import { buildAddMenu, splitAgentMenu } from "../canvas/menus/add-menu";
import { commandHidden } from "../keybindings";
import { featureEnabled, panelHidden } from "../lib/features";
import { resumeTarget } from "../meta/conversations";
import { nodeBodyMode } from "../nodes/node-body-mode";
import {
  isSettingsSectionId,
  visibleSettingsSections,
} from "../panels/settings/nav";
import { useSessionPage } from "./store";

/**
 * 会话模式关着（Armadra#1208）：产品只留终端。测试全局默认把开关打开（见
 * `app/test-setup.ts`），这里在每个用例里关掉，覆盖「关着」的行为。
 */
beforeEach(() => setSessionModeForTest(false));
afterEach(() => {
  setSessionModeForTest(true);
  useSessionPage.setState({ open: false, selectedNodeId: null });
});

const claude = {
  id: "claude",
  label: "Claude",
  kind: "builtin",
  installed: true,
  acp: { installed: true, resume: "load", capabilities: { list: true } },
} as unknown as AgentInfo;
const catalog = {
  id: "goose",
  label: "Goose",
  kind: "catalog",
  installed: true,
} as unknown as AgentInfo;

describe("会话模式关着：会话页不可达", () => {
  it("开关关着", () => {
    expect(featureEnabled("sessionMode")).toBe(false);
    expect(panelHidden("sessions")).toBe(true);
  });

  it("show / toggle 是空操作，会话页打不开", () => {
    useSessionPage.getState().show("node-1");
    expect(useSessionPage.getState().open).toBe(false);
    expect(useSessionPage.getState().selectedNodeId).toBeNull();
    useSessionPage.getState().toggle();
    expect(useSessionPage.getState().open).toBe(false);
  });

  it("打开开关后恢复", () => {
    setSessionModeForTest(true);
    useSessionPage.getState().show("node-1");
    expect(useSessionPage.getState().open).toBe(true);
  });

  it("命令 app.sessions 不进命令面板与快捷键设置", () => {
    expect(commandHidden("app.sessions")).toBe(true);
    expect(commandHidden("app.explorer")).toBe(false);
  });
});

describe("会话模式关着：设置里没有会话相关项", () => {
  it("设置 → Agent → 会话页不列，存着的旧分区不认", () => {
    for (const member of [false, true]) {
      expect(
        visibleSettingsSections(true, member).map((section) => section.id),
      ).not.toContain("sessions");
    }
    expect(isSettingsSectionId("sessions")).toBe(false);
  });
});

describe("会话模式关着：节点恒为终端", () => {
  it("存下来的 ACP 节点按终端渲染，没有切换项", () => {
    expect(driverOf({ id: "claude", driver: "acp" })).toBe("terminal");
    expect(canUseAcp({ id: "claude" })).toBe(false);
  });

  it("节点体恒为终端，不看 agent.view", () => {
    expect(nodeBodyMode("n1", { view: "session" })).toBe("terminal");
  });

  it("新建节点的驱动恒为终端，不看默认视图偏好", () => {
    const view = preferredView(
      { id: "claude", acp: { installed: true } } as never,
      "acp",
    );
    expect(view).toEqual({ driver: "terminal" });
  });

  it("新建菜单不列只说 ACP 的家", () => {
    const t = (key: string) => key;
    const ids = buildAddMenu([claude, catalog], t, [], true).map(
      (item) => item.id,
    );
    expect(ids).toContain("add.agent.claude");
    expect(ids).not.toContain("add.agent.goose");
    expect(splitAgentMenu([claude, catalog])).toEqual({
      builtin: [claude],
      shown: [],
      more: [],
    });
  });

  it("历史对话不经 ACP 接回，接管会话不可用", () => {
    expect(
      resumeTarget({ provider: "agy", sessionId: "s1" }, [
        { id: "agy", acp: { installed: true, resume: "load" } } as never,
      ]),
    ).toBeNull();
    expect(attachable(claude)).toBe(false);
  });
});
