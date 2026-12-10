import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

afterEach(cleanup);

import {
  EDGE_GRAPH,
  FLOW_RUN_GRAPH,
  INSPECT_NODE,
} from "@/showcase/fixtures/flow";
import { FlowChart } from "./FlowChart";
import { FlowInspector } from "./FlowInspector";
import { FlowView } from "./FlowView";

describe("FlowChart", () => {
  it("每个节点是按钮，名字含标题与状态，svg 对读屏隐藏", () => {
    const { container } = render(
      <FlowChart graph={EDGE_GRAPH} onSelect={() => undefined} />,
    );
    expect(screen.getAllByRole("button")).toHaveLength(EDGE_GRAPH.nodes.length);
    expect(
      screen.getByRole("button", { name: /写者甲/ }).getAttribute("aria-label"),
    ).toContain("已完成");
    expect(container.querySelector("svg")!.getAttribute("aria-hidden")).toBe(
      "true",
    );
  });

  it("点击选中，Esc 取消，方向键沿依赖移动", () => {
    const onSelect = vi.fn();
    render(
      <FlowChart graph={FLOW_RUN_GRAPH} onSelect={onSelect} selectedId="web" />,
    );
    const web = screen.getByRole("button", { name: /web/ });
    expect(web.getAttribute("aria-pressed")).toBe("true");
    web.focus();
    fireEvent.keyDown(web, { key: "ArrowRight" });
    expect(document.activeElement!.getAttribute("data-flow-node")).toBe(
      "summary:integrate",
    );
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(onSelect).toHaveBeenLastCalledWith(null);
    fireEvent.click(screen.getByRole("button", { name: /ship|合并前/ }));
    expect(onSelect).toHaveBeenLastCalledWith("ship");
  });

  it("只读图没有 aria-pressed；紧凑档可强制", () => {
    const { container } = render(<FlowChart graph={EDGE_GRAPH} compact />);
    expect(screen.getAllByRole("button")[0]!.hasAttribute("aria-pressed")).toBe(
      false,
    );
    expect(container.querySelector("[data-compact=true]")).not.toBeNull();
  });

  it("等待的上游以文字给出", () => {
    render(<FlowChart graph={FLOW_RUN_GRAPH} />);
    const gate = screen.getByRole("button", { name: /合并前/ });
    const id = gate.getAttribute("aria-describedby")!;
    expect(document.getElementById(id)!.textContent).toContain("等待");
  });

  it("Shift+Enter 打开会话", () => {
    const onOpen = vi.fn();
    render(
      <FlowChart
        graph={FLOW_RUN_GRAPH}
        onSelect={() => undefined}
        onOpen={onOpen}
      />,
    );
    fireEvent.keyDown(screen.getByRole("button", { name: /web/ }), {
      key: "Enter",
      shiftKey: true,
    });
    expect(onOpen).toHaveBeenCalledWith(expect.objectContaining({ id: "web" }));
  });
});

describe("FlowInspector", () => {
  it("空字段整段不出现", () => {
    render(
      <FlowInspector
        node={{
          ...INSPECT_NODE,
          detail: {},
          badges: [],
          startedAt: undefined,
          endedAt: undefined,
          actor: null,
        }}
      />,
    );
    expect(
      document.querySelectorAll("[data-slot=flow-inspector-section]"),
    ).toHaveLength(0);
  });

  it("有数据的段出现，打开会话走处理函数", () => {
    const open = vi.fn();
    render(<FlowInspector node={INSPECT_NODE} onOpenSession={open} />);
    expect(screen.getByRole("complementary", { name: "详情" })).toBeTruthy();
    expect(screen.getByText("交付")).toBeTruthy();
    expect(screen.getByText("验证")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "打开会话" }));
    expect(open).toHaveBeenCalledWith(INSPECT_NODE);
  });
});

describe("FlowView", () => {
  it("选中节点后出现检视面板，关闭后消失", () => {
    render(<FlowView graph={EDGE_GRAPH} bare />);
    expect(screen.queryByRole("complementary")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /写者甲/ }));
    expect(screen.getByRole("complementary")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "关闭" }));
    expect(screen.queryByRole("complementary")).toBeNull();
  });
});
