import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";

import type { Machine } from "@/machines/machines";

const machines = vi.hoisted(() => ({ current: [] as Machine[] }));
vi.mock("@/machines/use-machines", () => ({
  useMachines: () => machines.current,
}));

import {
  chooseOption,
  installDomPolyfills,
  TestProviders,
} from "@/app/test-harness";
import { SessionList } from "./SessionList";
import type { AgentSessionItem, AgentSessionNode } from "./model";

const PAIRED = `p-${"a".repeat(32)}`;

function node(
  id: string,
  title: string,
  data: Record<string, unknown> = {},
): AgentSessionNode {
  const item: AgentSessionItem = {
    nodeId: id,
    boardId: "b1",
    boardName: "项目",
    onSessionBoard: false,
    title,
    data: { kind: "terminal", agent: { id: "codex" }, ...data } as never,
  };
  return { item, children: [] };
}

const tree = [
  node("n1", "本机会话"),
  node("n2", "远端会话", { host: { hostId: PAIRED } }),
];

function mount() {
  return render(
    <TestProviders>
      <SessionList
        tree={tree}
        count={2}
        selectedNodeId={null}
        onSelect={() => undefined}
        onNew={() => undefined}
      />
    </TestProviders>,
  );
}

beforeAll(installDomPolyfills);
afterEach(cleanup);

describe("会话列表的机器", () => {
  it("远端会话行带机器标识，本机会话没有", () => {
    machines.current = [
      { hostId: PAIRED, name: "办公室 PC", kind: "paired", status: "online" },
    ];
    mount();
    const remote = document.querySelector('[data-node-id="n2"]') as HTMLElement;
    const local = document.querySelector('[data-node-id="n1"]') as HTMLElement;
    expect(within(remote).getByText("办公室 PC")).toBeTruthy();
    expect(local.querySelector('[data-slot="machine-chip"]')).toBeNull();
  });

  it("按机器筛选：一台机器、本机、全部", async () => {
    machines.current = [
      { hostId: PAIRED, name: "办公室 PC", kind: "paired", status: "online" },
    ];
    mount();
    const filter = screen.getByRole("combobox", { name: "机器" });
    await chooseOption(filter, "办公室 PC");
    expect(document.querySelector('[data-node-id="n1"]')).toBeNull();
    expect(document.querySelector('[data-node-id="n2"]')).not.toBeNull();
    await chooseOption(screen.getByRole("combobox", { name: "机器" }), "本机");
    expect(document.querySelector('[data-node-id="n1"]')).not.toBeNull();
    expect(document.querySelector('[data-node-id="n2"]')).toBeNull();
    await chooseOption(
      screen.getByRole("combobox", { name: "机器" }),
      "全部机器",
    );
    expect(document.querySelectorAll("[data-node-id]")).toHaveLength(2);
  });

  it("没有远端会话时不出现机器筛选", () => {
    machines.current = [];
    render(
      <TestProviders>
        <SessionList
          tree={[node("n1", "本机会话")]}
          count={1}
          selectedNodeId={null}
          onSelect={() => undefined}
          onNew={() => undefined}
        />
      </TestProviders>,
    );
    expect(screen.queryByRole("combobox", { name: "机器" })).toBeNull();
    fireEvent.click(screen.getByText("本机会话"));
  });
});
