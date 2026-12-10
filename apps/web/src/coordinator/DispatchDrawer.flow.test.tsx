import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { CanvasEdge } from "@armadra/shared";

import { TestProviders, installDomPolyfills } from "@/app/test-harness";
import { usePreferencesStore } from "@/app/preferences-store";
import {
  COORDINATOR_EDGES,
  COORDINATOR_IDS,
  DISPATCH_NOW,
  DISPATCH_TASKS,
  FLOW_DEPENDENCIES,
  FLOW_INTEGRATIONS,
  FLOW_NODES,
  FLOW_STATES,
  FLOW_TASKS,
} from "@/showcase/fixtures/coordinator";

const api = vi.hoisted(() => ({ reports: vi.fn() }));

vi.mock("./api", async (original) => ({
  ...(await original<typeof import("./api")>()),
  coordinatorApi: api,
}));

const { DispatchView } = await import("./DispatchDrawer");
const { buildDispatch } = await import("./model");
const { useDispatchViewMode } = await import("./store");

/** 分派抽屉的流程图（批 C2）：切换、节点与成员行双向联动。 */

const edges = COORDINATOR_EDGES.map(
  (edge) =>
    ({
      ...edge,
      boardId: "b",
      kind: "link",
      role: "supervises",
      createdAt: "2026-10-03T09:00:00.000Z",
      updatedAt: "2026-10-03T09:00:00.000Z",
    }) as unknown as CanvasEdge,
);

const FLOW = buildDispatch({
  coordinatorId: COORDINATOR_IDS.lead,
  nodes: FLOW_NODES,
  edges,
  tasks: FLOW_TASKS,
  integrations: FLOW_INTEGRATIONS,
  states: FLOW_STATES,
  now: DISPATCH_NOW,
});
const PARALLEL = buildDispatch({
  coordinatorId: COORDINATOR_IDS.lead,
  nodes: FLOW_NODES,
  edges,
  tasks: DISPATCH_TASKS,
  states: {},
  now: DISPATCH_NOW,
});

function show(model = FLOW, dependencies = FLOW_DEPENDENCIES) {
  return render(
    <TestProviders>
      <DispatchView model={model} dependencies={dependencies} />
    </TestProviders>,
  );
}

beforeAll(installDomPolyfills);
beforeEach(() => {
  usePreferencesStore.setState({ locale: "zh-CN" });
  localStorage.clear();
  useDispatchViewMode.setState({ mode: "list" });
});
afterEach(cleanup);

describe("分派抽屉的流程图", () => {
  it("有依赖、帮手或汇合时出切换，默认列表；互不相干的并行成员不出", () => {
    const { container } = show();
    expect(
      container.querySelector('[data-slot="dispatch-view-switch"]'),
    ).not.toBeNull();
    expect(container.querySelector('[data-slot="flow-chart"]')).toBeNull();
    cleanup();
    const parallel = show(PARALLEL, []);
    expect(
      parallel.container.querySelector('[data-slot="dispatch-view-switch"]'),
    ).toBeNull();
  });

  it("切到流程图：图在成员列表上方，选择被记住", () => {
    const { container } = show();
    fireEvent.click(screen.getByRole("radio", { name: "流程图" }));
    const chart = container.querySelector('[data-slot="flow-chart"]')!;
    const list = container.querySelector('[data-slot="dispatch-members"]')!;
    expect(chart).not.toBeNull();
    expect(
      chart.compareDocumentPosition(list) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(useDispatchViewMode.getState().mode).toBe("graph");
    expect(localStorage.getItem("armadra.dispatchView")).toBe("graph");
    fireEvent.click(screen.getByRole("radio", { name: "列表" }));
    expect(container.querySelector('[data-slot="flow-chart"]')).toBeNull();
  });

  it("点节点选中并展开对应的成员行", () => {
    useDispatchViewMode.setState({ mode: "graph" });
    const { container } = show();
    const row = () =>
      container.querySelector(
        `[data-slot="dispatch-member"][data-node-id="${COORDINATOR_IDS.done}"]`,
      )!;
    expect(row().getAttribute("data-selected")).toBeNull();
    fireEvent.click(
      container.querySelector(`[data-flow-node="${COORDINATOR_IDS.done}"]`)!,
    );
    expect(row().getAttribute("data-selected")).toBe("true");
    expect(
      row().querySelector('[data-slot="dispatch-delivery-details"]'),
    ).not.toBeNull();
    expect(
      container
        .querySelector(`[data-flow-node="${COORDINATOR_IDS.done}"]`)!
        .getAttribute("aria-pressed"),
    ).toBe("true");
  });

  it("点成员行选中对应的节点", () => {
    useDispatchViewMode.setState({ mode: "graph" });
    const { container } = show();
    const row = container.querySelector(
      `[data-slot="dispatch-member"][data-node-id="${COORDINATOR_IDS.working}"]`,
    )!;
    fireEvent.click(row);
    expect(
      container
        .querySelector(`[data-flow-node="${COORDINATOR_IDS.working}"]`)!
        .getAttribute("aria-pressed"),
    ).toBe("true");
    expect(row.getAttribute("data-selected")).toBe("true");
  });

  it("展开成员行里的交付详情也选中节点", () => {
    useDispatchViewMode.setState({ mode: "graph" });
    const { container } = show();
    const toggle = container.querySelector(
      `[data-node-id="${COORDINATOR_IDS.done}"] [data-slot="dispatch-delivery-toggle"]`,
    )!;
    fireEvent.click(toggle);
    expect(
      container
        .querySelector(`[data-flow-node="${COORDINATOR_IDS.done}"]`)!
        .getAttribute("aria-pressed"),
    ).toBe("true");
  });
});
