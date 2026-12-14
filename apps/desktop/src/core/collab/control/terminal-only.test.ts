import {
  AGENT_CATALOG,
  type CatalogAgent,
  setSessionModeForTest,
} from "@armadra/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { acpCore, FAKE_AGENT, type AcpCore } from "../../acp/fixture";
import type { AgentSettings } from "../../agent/registry";
import {
  newNodeView,
  setAdapterProbeForTest,
  setViewPreferenceForTest,
} from "./agent-driver";

/**
 * 会话模式关着（Armadra#1208）：core 选驱动的唯一处 `newNodeView` 恒答终端，
 * `canvas open-agent` / `team`、派活、工作流与交接新建都经它，所以父 Agent 派生
 * 的子节点不会是 ACP；ACP 会话入口也不再起会话。
 */

const settings: AgentSettings = { customAgents: () => [] };

beforeEach(() => {
  setSessionModeForTest(false);
  // 适配器装了、偏好是会话：关着时这些都不该有影响。
  setAdapterProbeForTest(() => "/usr/bin/fake-adapter");
  setViewPreferenceForTest("acp");
});
afterEach(() => {
  setSessionModeForTest(true);
  setAdapterProbeForTest();
  setViewPreferenceForTest();
});

describe("newNodeView，会话模式关着", () => {
  it("内置家恒是终端驱动，不看默认视图偏好与调用方指定的形态", () => {
    expect(newNodeView(settings, "claude", {})).toEqual({ driver: "terminal" });
    expect(newNodeView(settings, "codex", { surface: "acp" })).toEqual({
      driver: "terminal",
    });
    expect(newNodeView(settings, "claude", { withTask: true })).toEqual({
      driver: "terminal",
    });
  });

  it("接回不写驱动，也没有会话体", () => {
    expect(newNodeView(settings, "claude", { resume: true })).toEqual({});
  });

  it("没有终端启动行的 ACP 家（目录、自己说 ACP 的自定义条目）直接拒绝", () => {
    const entry = {
      id: "acp:terminal-only",
      label: "T",
      mark: "T",
      color: "#123456",
      stage: "verified",
      launch: { program: "armadra-terminal-only", args: [] },
      protocol: 1,
      cli: {},
      install: [{ kind: "detect" }],
      docs: { install: "https://example.com/install" },
      modes: { default: {}, "auto-edit": null, "full-auto": null, plan: null },
      verified: {
        load: false,
        mcp: false,
        modes: false,
        models: false,
        login: false,
        limits: false,
        source: "fixture",
      },
    } as CatalogAgent;
    (AGENT_CATALOG as CatalogAgent[]).push(entry);
    try {
      expect(() => newNodeView(settings, entry.id, {})).toThrow(
        expect.objectContaining({ code: "driver_unsupported" }),
      );
    } finally {
      (AGENT_CATALOG as CatalogAgent[]).splice(
        (AGENT_CATALOG as CatalogAgent[]).indexOf(entry),
        1,
      );
    }
  });

  it("打开开关后偏好重新生效", () => {
    setSessionModeForTest(true);
    expect(newNodeView(settings, "claude", { surface: "acp" })).toEqual({
      driver: "acp",
    });
  });
});

const unix = process.platform !== "win32";
const describeUnix = unix ? describe : describe.skip;

describeUnix("ACP 会话入口，会话模式关着", () => {
  let open: AcpCore | undefined;
  afterEach(async () => {
    await open?.stop();
    open = undefined;
  });

  it("不起 ACP 会话，也不切到 ACP 驱动", async () => {
    open = await acpCore();
    const nodeId = await open.node();
    const created = await open.core.call("POST", "/api/acp/sessions", {
      workspaceId: open.workspaceId,
      nodeId,
      cwd: open.core.directory,
      agentId: FAKE_AGENT,
    });
    expect(created.status).toBe(409);
    expect(JSON.stringify(created.body)).toContain("driver_unsupported");
    const switched = await open.core.call(
      "POST",
      `/api/acp/nodes/${nodeId}/driver`,
      { driver: "acp" },
    );
    expect(switched.status).toBe(409);
    expect(JSON.stringify(switched.body)).toContain("driver_unsupported");
  });
});
