import type { CanvasNode } from "@armadra/shared";
import { describe, expect, it } from "vitest";

import { agentTargets, frozenLaunch, withChannels } from "./agent-targets";

function terminal(id: string, agentId: string, ssh = false): CanvasNode {
  return {
    id,
    type: "terminal",
    title: id,
    position: { x: 0, y: 0 },
    data: {
      kind: "terminal",
      sessionId: `s-${id}`,
      cwd: "/w",
      agent: { id: agentId },
      ...(ssh ? { ssh: { hostId: "h" } } : {}),
    },
  } as unknown as CanvasNode;
}

describe("计划任务的目标", () => {
  it("页面不按注册表猜通道：ACP 驱动的 agy 与终端里的 agy 都不预先置灰", () => {
    const acpNode = terminal("a", "agy");
    (acpNode.data as { agent: Record<string, unknown> }).agent.driver = "acp";
    const options = agentTargets([acpNode, terminal("b", "agy")]);
    expect(options.map((o) => [o.nodeId, o.noStateChannel])).toEqual([
      ["a", false],
      ["b", false],
    ]);
  });

  it("目标列表远程与没有 Agent 的终端照旧不列", () => {
    const options = agentTargets([
      terminal("a", "claude"),
      terminal("b", "codex"),
      terminal("c", "codex", true),
    ]);
    expect(options.map((o) => o.nodeId)).toEqual(["a", "b"]);
  });

  it("冻结的启动定义带节点当时的驱动，终端缺省不写", () => {
    const acpNode = terminal("a", "agy");
    (acpNode.data as { agent: Record<string, unknown> }).agent.driver = "acp";
    const plain = terminal("b", "agy");
    const [acpOption, plainOption] = agentTargets([acpNode, plain]);
    expect(frozenLaunch(acpOption as never, acpNode).driver).toBe("acp");
    expect(frozenLaunch(plainOption as never, plain).driver).toBeUndefined();
  });

  it("core 按节点答 null 的置灰，答了来源名的、没答的保持原样", () => {
    const options = agentTargets([
      terminal("a", "claude"),
      terminal("b", "codex"),
      terminal("c", "claude"),
    ]);
    const merged = withChannels(options, { a: null, b: "hook" });
    expect(merged.map((o) => [o.nodeId, o.noStateChannel])).toEqual([
      ["a", true],
      ["b", false],
      ["c", false],
    ]);
    // 还没答（undefined）：原样。
    expect(withChannels(options, undefined)).toEqual(options);
  });
});
