import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { cleanup, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { CanvasNode, TerminalNodeData } from "@armadra/shared";

import type { Machine } from "@/machines/machines";

/** 节点头的机器标识与离线覆盖（跨机器设计 §3.10）。 */

vi.mock("@/terminal/TerminalSurface", async () => {
  const React = await import("react");
  return {
    BELL_FLASH_MS: 600,
    TerminalSurface: React.forwardRef(() => (
      <div data-testid="terminal-surface" />
    )),
  };
});
vi.mock("@/acp/SessionView", () => ({
  default: () => <div data-testid="session-view" />,
}));
vi.mock("@/panels/resources/MemoryBadge", () => ({
  MemoryBadge: () => null,
  MemoryMenuLabel: () => null,
}));
const machines = vi.hoisted(() => ({ current: [] as Machine[] }));
vi.mock("@/machines/use-machines", () => ({
  useMachines: () => machines.current,
}));

import { setAgentRegistry } from "@/agent/launch";
import { installDomPolyfills } from "@/app/test-harness";
import { renderNode as renderHosted } from "@/canvas/test-support";
import { TerminalNode } from "./TerminalNode";

const PAIRED = `p-${"a".repeat(32)}`;

function terminalNode(data: TerminalNodeData): CanvasNode {
  return {
    id: "n1",
    boardId: "b1",
    type: "terminal",
    title: "codex",
    position: { x: 0, y: 0 },
    size: { width: 480, height: 320 },
    data,
    createdAt: "2026-12-11T00:00:00.000Z",
    updatedAt: "2026-12-11T00:00:00.000Z",
  } as CanvasNode;
}

function renderNode(node: CanvasNode) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return renderHosted(
    <QueryClientProvider client={client}>
      <TerminalNode
        id={node.id}
        node={node}
        selected={false}
        collapsed={false}
        focused={false}
      />
    </QueryClientProvider>,
  );
}

beforeAll(installDomPolyfills);
beforeEach(() => {
  setAgentRegistry([]);
  machines.current = [
    {
      hostId: PAIRED,
      name: "办公室 PC",
      kind: "paired",
      platform: "win32",
      status: "online",
    },
  ];
});
afterEach(cleanup);

describe("TerminalNode 的机器标识", () => {
  it("本机节点没有机器标识", () => {
    renderNode(terminalNode({ kind: "terminal" }));
    expect(document.querySelector('[data-slot="machine-chip"]')).toBeNull();
    expect(document.querySelector('[data-slot="host-offline"]')).toBeNull();
  });

  it("配对电脑上的节点：头部有机器名与在线状态，没有离线覆盖", () => {
    renderNode(terminalNode({ kind: "terminal", host: { hostId: PAIRED } }));
    const chip = document.querySelector('[data-slot="machine-chip"]');
    expect(chip?.textContent).toContain("办公室 PC");
    expect(chip?.getAttribute("data-status")).toBe("online");
    expect(screen.queryByText("主机离线")).toBeNull();
  });

  it("机器离线：节点体盖「主机离线」，终端仍在下面", () => {
    machines.current = [{ ...machines.current[0]!, status: "offline" }];
    renderNode(terminalNode({ kind: "terminal", host: { hostId: PAIRED } }));
    expect(screen.getByText("主机离线")).toBeTruthy();
    expect(screen.getByTestId("terminal-surface")).toBeTruthy();
    expect(
      document
        .querySelector('[data-slot="machine-chip"]')
        ?.getAttribute("data-status"),
    ).toBe("offline");
  });

  it("机器表里没有这台：显示 id，不盖离线", () => {
    machines.current = [];
    renderNode(terminalNode({ kind: "terminal", host: { hostId: PAIRED } }));
    expect(
      document.querySelector('[data-slot="machine-chip"]')?.textContent,
    ).toContain(PAIRED);
    expect(document.querySelector('[data-slot="host-offline"]')).toBeNull();
  });

  it("SSH 节点有机器标识，不盖离线", () => {
    machines.current = [
      { hostId: "build", name: "构建机", kind: "ssh", status: null },
    ];
    renderNode(terminalNode({ kind: "terminal", ssh: { hostId: "build" } }));
    expect(
      document.querySelector('[data-slot="machine-chip"]')?.textContent,
    ).toContain("构建机");
    expect(document.querySelector('[data-slot="host-offline"]')).toBeNull();
  });
});
