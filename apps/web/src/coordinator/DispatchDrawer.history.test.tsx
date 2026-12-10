import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type { CanvasEdge, CanvasNode, WorkItemDelivery } from "@armadra/shared";

import { TestProviders, installDomPolyfills } from "@/app/test-harness";
import { usePreferencesStore } from "@/app/preferences-store";
import type { DispatchTask } from "./api";

const api = vi.hoisted(() => ({ reports: vi.fn() }));

vi.mock("./api", async (original) => ({
  ...(await original<typeof import("./api")>()),
  coordinatorApi: api,
}));

const { DispatchView } = await import("./DispatchDrawer");
const { buildDispatch } = await import("./model");

/** 分派抽屉里 #1141 的三项：已提醒、换过的模型、更早的报告（契约 §135、§143）。 */

const BOARD = "00000000-0000-4000-8000-0000000000b0";
const AT = "2026-10-04T08:00:00.000Z";
const ID = {
  lead: "00000000-0000-4000-8000-000000000001",
  claude: "00000000-0000-4000-8000-000000000002",
  codex: "00000000-0000-4000-8000-000000000003",
  pi: "00000000-0000-4000-8000-000000000004",
  sticky: "00000000-0000-4000-8000-000000000005",
  stray: "00000000-0000-4000-8000-000000000006",
};

function terminal(id: string, title: string, agentId: string): CanvasNode {
  return {
    id,
    boardId: BOARD,
    type: "terminal",
    title,
    color: "#0a84ff",
    labels: [],
    note: "",
    position: { x: 0, y: 0 },
    data: { kind: "terminal", agent: { id: agentId } },
    createdAt: AT,
    updatedAt: AT,
  } as CanvasNode;
}

const NODES: CanvasNode[] = [
  terminal(ID.lead, "审查 src/x 与 src/y", "ama"),
  terminal(ID.claude, "src/x", "claude"),
  terminal(ID.codex, "src/y", "codex"),
  terminal(ID.pi, "文档", "pi"),
  terminal(ID.stray, "无关", "claude"),
  {
    id: ID.sticky,
    boardId: BOARD,
    type: "sticky",
    title: "",
    color: "#0a84ff",
    labels: [],
    note: "",
    position: { x: 0, y: 0 },
    data: {
      kind: "sticky",
      content: "审查结论\n两处问题",
      source: { nodeId: ID.lead, sessionId: "s" },
    },
    createdAt: AT,
    updatedAt: AT,
  } as CanvasNode,
];

function supervises(target: string): CanvasEdge {
  return {
    id: `00000000-0000-4000-8000-0000000001${target.slice(-2)}`,
    boardId: BOARD,
    source: ID.lead,
    target,
    kind: "link",
    role: "supervises",
    createdAt: AT,
    updatedAt: AT,
  } as CanvasEdge;
}

const EDGES = [supervises(ID.claude), supervises(ID.codex), supervises(ID.pi)];

function task(
  nodeId: string,
  runnerId: string,
  patch: Partial<DispatchTask> = {},
): DispatchTask {
  return {
    taskId: `sess:${runnerId}`,
    coordinatorNodeId: ID.lead,
    runnerId,
    nodeId,
    status: "running",
    startedAt: "2026-10-04T08:00:00.000Z",
    endedAt: null,
    reason: null,
    retryable: false,
    title: null,
    stage: null,
    report: null,
    attention: null,
    reply: null,
    pulls: [],
    modelChanges: [],
    ...patch,
  };
}

const NOW = Date.parse("2026-10-04T08:05:00.000Z");

beforeAll(() => installDomPolyfills());

beforeEach(() => {
  usePreferencesStore.setState({ locale: "zh-CN" });
  api.reports.mockReset();
});

afterEach(() => cleanup());

describe("已提醒、换过模型与更早的报告（#1141）", () => {
  const REMINDED: WorkItemDelivery = {
    accepted: false,
    at: "2026-10-04T08:02:00.000Z",
    via: "report",
    headOid: null,
    attempts: 0,
    checks: [],
    warnings: [],
    unreported: { remindedAt: "2026-10-04T08:02:00.000Z" },
  };

  function view(patch: Partial<DispatchTask>) {
    const model = buildDispatch({
      coordinatorId: ID.lead,
      nodes: NODES,
      edges: EDGES,
      tasks: [task(ID.codex, "codex", patch)],
      states: {},
      now: NOW,
    });
    const result = render(
      <TestProviders>
        <DispatchView model={model} />
      </TestProviders>,
    );
    return { model, ...result };
  }

  it("提醒过、还没升级：交付徽标是「已提醒」，title 给提醒的时间；升级后变回未报告", () => {
    const { model, container } = view({ delivery: REMINDED });
    expect(model.members[0]!.delivery?.state).toBe("reminded");
    const badge = container.querySelector('[data-slot="dispatch-delivery"]');
    expect(badge?.textContent).toBe("已提醒");
    expect(badge?.getAttribute("data-state")).toBe("reminded");
    expect(badge?.getAttribute("data-variant")).toBe("warn");
    expect(badge?.getAttribute("title")).toContain("已提醒");
    cleanup();
    const escalated = view({
      delivery: {
        ...REMINDED,
        unreported: {
          remindedAt: "2026-10-04T08:02:00.000Z",
          escalatedAt: "2026-10-04T08:04:00.000Z",
        },
      },
    });
    expect(escalated.model.members[0]!.delivery?.state).toBe("unreported");
    expect(
      escalated.container
        .querySelector('[data-slot="dispatch-delivery"]')
        ?.getAttribute("title"),
    ).toBeNull();
  });

  it("没换过模型不画徽标；换过就画当前模型名，点开逐条看旧到新、谁换的、原因", () => {
    const none = view({});
    expect(none.model.members[0]!.modelChanges).toEqual([]);
    expect(
      none.container.querySelector('[data-slot="dispatch-model"]'),
    ).toBeNull();
    cleanup();
    const { container, model } = view({
      modelChanges: [
        {
          by: "person",
          from: null,
          to: "gpt-5.2",
          reason: null,
          at: "2026-10-04T08:01:00.000Z",
        },
        {
          by: ID.lead,
          from: "gpt-5.2",
          to: "gpt-5.2-codex",
          reason: "专用模型更合适",
          at: "2026-10-04T08:03:00.000Z",
        },
      ],
    });
    expect(model.members[0]!.modelChanges.map((change) => change.by)).toEqual([
      null,
      "审查 src/x 与 src/y",
    ]);
    const badge = container.querySelector('[data-slot="dispatch-model"]')!;
    expect(badge.textContent).toBe("gpt-5.2-codex");
    fireEvent.click(
      container.querySelector('[data-slot="dispatch-model-trigger"]')!,
    );
    const rows = Array.from(
      document.querySelectorAll('[data-slot="dispatch-model-change"]'),
    ).map((row) => row.textContent);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toContain("默认 → gpt-5.2");
    expect(rows[0]).toContain("你");
    expect(rows[1]).toContain("gpt-5.2 → gpt-5.2-codex");
    expect(rows[1]).toContain("审查 src/x 与 src/y");
    expect(rows[1]).toContain("专用模型更合适");
  });

  const REVIEW = {
    stage: "person/review",
    triage: { class: "review", sourceRef: "sess:codex:r3" },
    report: { state: "ready", summary: "改完了", at: AT },
  } as const;

  function older(n: number, state = "progress") {
    return {
      ref: `sess:codex:r${n}`,
      n,
      state,
      summary: `第 ${n} 条`,
      at: AT,
    };
  }

  it("更早：点一次取 10 条（从最近一条往前），按编号倒序列出，点开看摘要，hasMore 为假就收起", async () => {
    api.reports.mockResolvedValueOnce({
      reports: [older(2), older(1)],
      hasMore: false,
    });
    view({ ...REVIEW });
    fireEvent.click(
      screen.getByRole("button", { name: "展开 #sess:codex:r3" }),
    );
    fireEvent.click(screen.getByRole("button", { name: "更早" }));
    await waitFor(() =>
      expect(
        document.querySelectorAll('[data-slot="dispatch-older-report"]'),
      ).toHaveLength(2),
    );
    expect(api.reports).toHaveBeenCalledWith("sess:codex", {
      before: 3,
      limit: 10,
    });
    const refs = Array.from(
      document.querySelectorAll('[data-slot="dispatch-older-report-ref"]'),
    ).map((node) => node.textContent);
    expect(refs).toEqual(["#sess:codex:r2", "#sess:codex:r1"]);
    expect(screen.queryByText("第 2 条")).toBeNull();
    fireEvent.click(
      screen.getByRole("button", { name: "展开 #sess:codex:r2" }),
    );
    expect(screen.getByText("第 2 条")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "更早" })).toBeNull();
  });

  it("更早：hasMore 为真时末尾仍有按钮，下一次以已列出的最小编号为界", async () => {
    api.reports
      .mockResolvedValueOnce({ reports: [older(9), older(8)], hasMore: true })
      .mockResolvedValueOnce({ reports: [older(7)], hasMore: false });
    view({
      ...REVIEW,
      triage: { class: "review", sourceRef: "sess:codex:r10" },
    });
    fireEvent.click(
      screen.getByRole("button", { name: "展开 #sess:codex:r10" }),
    );
    fireEvent.click(screen.getByRole("button", { name: "更早" }));
    await waitFor(() =>
      expect(screen.getByText("#sess:codex:r8")).toBeTruthy(),
    );
    fireEvent.click(screen.getByRole("button", { name: "更早" }));
    await waitFor(() => expect(api.reports).toHaveBeenCalledTimes(2));
    expect(api.reports.mock.calls[1]![1]).toEqual({ before: 8, limit: 10 });
    await waitFor(() =>
      expect(screen.getByText("#sess:codex:r7")).toBeTruthy(),
    );
    expect(screen.queryByRole("button", { name: "更早" })).toBeNull();
  });

  it("更早：最近一条是第 1 条时没有按钮；旧 core（not_found）点了就收起，别的错误给提示并可重试", async () => {
    view({
      ...REVIEW,
      triage: { class: "review", sourceRef: "sess:codex:r1" },
    });
    fireEvent.click(
      screen.getByRole("button", { name: "展开 #sess:codex:r1" }),
    );
    expect(screen.queryByRole("button", { name: "更早" })).toBeNull();
    cleanup();

    api.reports.mockRejectedValueOnce(
      Object.assign(new Error("gone"), { code: "not_found" }),
    );
    view({ ...REVIEW });
    fireEvent.click(
      screen.getByRole("button", { name: "展开 #sess:codex:r3" }),
    );
    fireEvent.click(screen.getByRole("button", { name: "更早" }));
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "更早" })).toBeNull(),
    );
    cleanup();

    api.reports
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce({ reports: [older(1)], hasMore: false });
    view({ ...REVIEW });
    fireEvent.click(
      screen.getByRole("button", { name: "展开 #sess:codex:r3" }),
    );
    fireEvent.click(screen.getByRole("button", { name: "更早" }));
    await waitFor(() =>
      expect(screen.getByText("没能读取更早的报告")).toBeTruthy(),
    );
    fireEvent.click(screen.getByRole("button", { name: "更早" }));
    await waitFor(() =>
      expect(screen.getByText("#sess:codex:r1")).toBeTruthy(),
    );
  });
});
