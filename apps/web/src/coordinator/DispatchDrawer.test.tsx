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
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import type { CanvasEdge, CanvasNode } from "@armadra/shared";

import { TestProviders, installDomPolyfills } from "@/app/test-harness";
import { usePreferencesStore } from "@/app/preferences-store";
import { useAgentStatusStore } from "@/agent/status-store";
import { useCanvasStore } from "@/store/canvas-store";
import { agentTreeOf } from "@/agent/agent-tree-model";
import { scoped } from "@/sources/scope";
import type { MirroredStatus } from "@/agent/status-store";
import type { WorkItemDelivery, WorkItemExpect } from "@armadra/shared";
import type { DispatchTask } from "./api";

function mirrored(state: string, extra: Partial<MirroredStatus> = {}) {
  return {
    nodeId: "x",
    workspaceId: "w",
    agentId: "claude",
    state,
    unread: false,
    verified: true,
    restored: false,
    alive: true,
    updatedAt: "2026-10-04T08:00:00.000Z",
    ...extra,
  } as unknown as MirroredStatus;
}

const api = vi.hoisted(() => ({
  tasks: vi.fn(),
  retry: vi.fn(),
  readReplies: vi.fn(),
  sources: vi.fn(),
  intake: vi.fn(),
  integrations: vi.fn(),
  reports: vi.fn(),
}));

vi.mock("./api", async (original) => ({
  ...(await original<typeof import("./api")>()),
  coordinatorApi: api,
}));

const { DispatchDrawer, DispatchView } = await import("./DispatchDrawer");
const { buildDispatch, memberCount } = await import("./model");
const { openDispatchDrawer } = await import("./store");
const { MembersChip } = await import("./MembersChip");
const { useWorkflowEvents } = await import("@/workflow/store");
const { dispatchWorkspaceEvent } = await import("@/api/events");

/** 协调者分派抽屉（设计系统 §5.4、契约 §15.7）。 */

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

const TASKS: DispatchTask[] = [
  task(ID.claude, "claude", {
    status: "done",
    endedAt: "2026-10-04T08:12:00.000Z",
  }),
  task(ID.codex, "codex", { startedAt: "2026-10-04T08:01:00.000Z" }),
  task(ID.pi, "pi", {
    status: "failed",
    startedAt: "2026-10-04T08:02:00.000Z",
    endedAt: "2026-10-04T08:03:00.000Z",
    reason: "turnFailed",
    retryable: true,
  }),
];

const NOW = Date.parse("2026-10-04T08:05:00.000Z");

beforeAll(() => installDomPolyfills());

beforeEach(() => {
  usePreferencesStore.setState({ locale: "zh-CN" });
  api.tasks.mockReset();
  api.retry.mockReset();
  api.readReplies.mockReset();
  api.readReplies.mockResolvedValue(0);
  api.sources.mockReset();
  api.intake.mockReset();
  api.integrations.mockReset();
  api.reports.mockReset();
  api.integrations.mockResolvedValue([]);
  api.sources.mockResolvedValue([]);
  api.intake.mockResolvedValue({ candidates: [], total: 0, next: null });
  useAgentStatusStore.setState({ statuses: {} });
  useCanvasStore.setState({
    boardId: BOARD,
    document: {
      board: { id: BOARD },
      nodes: NODES,
      edges: EDGES,
    } as never,
  });
  useCanvasStore.getState().setPanel("dispatch", "closed");
});

afterEach(() => cleanup());

describe("buildDispatch", () => {
  it("hangs helper rows under the member that added them (契约 §140)", () => {
    const model = buildDispatch({
      coordinatorId: ID.lead,
      nodes: NODES,
      edges: EDGES,
      tasks: [
        task(ID.claude, "claude", { taskId: "m1" }),
        task(ID.codex, "codex", { taskId: "m2" }),
        task(ID.pi, "pi", {
          taskId: "h1",
          coordinatorNodeId: ID.claude,
          helper: { role: "verifier", parentTaskId: "m1", depth: 2 },
        }),
      ],
      states: {},
      now: Date.parse("2026-10-04T08:05:00.000Z"),
    });
    const order = model.members.map((member) => [
      member.nodeId,
      member.helperOf ?? null,
    ]);
    const at = order.findIndex(([id]) => id === ID.pi);
    expect(order[at]).toEqual([ID.pi, ID.claude]);
    expect(order[at - 1]?.[0]).toBe(ID.claude);
  });

  it("joins task rows, supervised members and summary stickies", () => {
    const model = buildDispatch({
      coordinatorId: ID.lead,
      nodes: NODES,
      edges: EDGES,
      tasks: [
        ...TASKS,
        // 同一节点的旧行被新行盖住；别的协调者的行不算。
        task(ID.codex, "codex", {
          taskId: "old",
          status: "failed",
          startedAt: "2026-10-04T07:00:00.000Z",
        }),
        task(ID.stray, "claude", { coordinatorNodeId: "other" }),
      ],
      states: { [ID.codex]: "blocked", [ID.lead]: "working" },
      now: NOW,
    });
    expect(model.lead).toMatchObject({
      nodeId: ID.lead,
      agentId: "ama",
      status: { tone: "working" },
    });
    expect(
      model.members.map((member) => [
        member.title,
        member.status.tone,
        member.elapsedMs,
        member.retryable,
      ]),
    ).toEqual([
      // 失败的行先看（契约 §139），其余保持分派的先后。
      ["文档", "failed", 60_000, true],
      ["src/x", "done", 12 * 60_000, false],
      ["src/y", "attention", 4 * 60_000, false],
    ]);
    expect(model.summaries).toEqual([{ nodeId: ID.sticky, title: "审查结论" }]);
    expect(memberCount(ID.lead, NODES, EDGES)).toBe(3);
  });

  it("lists supervised terminals without task rows by live status", () => {
    const model = buildDispatch({
      coordinatorId: ID.lead,
      nodes: NODES,
      edges: EDGES,
      tasks: [],
      states: { [ID.pi]: "working" },
      now: NOW,
    });
    expect(model.members.map((member) => member.status.tone)).toEqual([
      "idle",
      "idle",
      "working",
    ]);
    expect(model.members.every((member) => member.elapsedMs === null)).toBe(
      true,
    );
  });
});

describe("工作项阶段（契约 §90）", () => {
  const model = (tasks: DispatchTask[]) =>
    buildDispatch({
      coordinatorId: ID.lead,
      nodes: NODES,
      edges: EDGES,
      tasks,
      states: {},
      now: NOW,
    });

  it("要人处理的阶段排在前面，标签取自阶段", () => {
    const built = model([
      task(ID.claude, "claude", { stage: "working" }),
      task(ID.codex, "codex", {
        startedAt: "2026-10-04T08:01:00.000Z",
        stage: "person/review",
      }),
      task(ID.pi, "pi", {
        startedAt: "2026-10-04T08:02:00.000Z",
        stage: "person/answer",
      }),
    ]);
    expect(
      built.members.map((member) => [member.title, member.status.label]),
    ).toEqual([
      ["文档", "coordinator.stage.answer"],
      ["src/y", "coordinator.stage.review"],
      ["src/x", "coordinator.status.working"],
    ]);
  });

  it("六类注意事项按决定 > 失败 > 审阅 > 卡住 > 额度 > 其他排，同类保持分派先后（契约 §139）", () => {
    const ids = Array.from(
      { length: 7 },
      (_, index) => `00000000-0000-4000-8000-0000000002${index}0`,
    );
    const nodes = [
      NODES[0]!,
      ...ids.map((id, index) => terminal(id, `m${index}`, "codex")),
    ];
    const edges = ids.map(supervises);
    const at = (index: number) =>
      new Date(Date.parse(AT) + index * 1000).toISOString();
    const row = (index: number, patch: Partial<DispatchTask>) =>
      task(ids[index]!, "codex", {
        taskId: `t${index}`,
        startedAt: at(index),
        ...patch,
      });
    const built = buildDispatch({
      coordinatorId: ID.lead,
      nodes,
      edges,
      tasks: [
        row(0, { stage: "working" }),
        row(1, { stage: "person/blocked", blockReason: "quota" }),
        row(2, { stage: "person/blocked" }),
        row(3, { stage: "person/review" }),
        row(4, { stage: "person/failed", status: "failed" }),
        row(5, { stage: "person/answer" }),
        row(6, { stage: "person/review" }),
      ],
      states: {},
      now: NOW,
    });
    expect(
      built.members.map((member) => [member.title, member.attention]),
    ).toEqual([
      ["m5", "decision"],
      ["m4", "failure"],
      ["m3", "review"],
      ["m6", "review"],
      ["m2", "stuck"],
      ["m1", "limit"],
      ["m0", "other"],
    ]);
  });

  it("点来源编号展开那一条报告", () => {
    const built = buildDispatch({
      coordinatorId: ID.lead,
      nodes: NODES,
      edges: EDGES,
      tasks: [
        task(ID.codex, "codex", {
          stage: "person/review",
          triage: { class: "review", sourceRef: "sess:codex:r3" },
          report: { state: "ready", summary: "改完了", at: AT },
        }),
      ],
      states: {},
      now: NOW,
    });
    render(
      <TestProviders>
        <DispatchView model={built} />
      </TestProviders>,
    );
    expect(screen.queryByText("改完了")).toBeNull();
    fireEvent.click(
      screen.getByRole("button", { name: "展开 #sess:codex:r3" }),
    );
    expect(screen.getByText("改完了")).toBeTruthy();
  });

  it("运行中的行按阶段细分，已结束的行只让位给 person/*", () => {
    const built = model([
      task(ID.claude, "claude", { stage: "working/queued" }),
      task(ID.codex, "codex", {
        startedAt: "2026-10-04T08:01:00.000Z",
        stage: "idle",
      }),
      task(ID.pi, "pi", {
        status: "done",
        startedAt: "2026-10-04T08:02:00.000Z",
        endedAt: "2026-10-04T08:03:00.000Z",
        stage: "idle",
      }),
    ]);
    expect(built.members.map((member) => member.status.label)).toEqual([
      "coordinator.stage.queued",
      "coordinator.status.idle",
      "coordinator.status.done",
    ]);
  });

  it("抽屉里显示阶段文案", () => {
    render(
      <TestProviders>
        <DispatchView
          model={model([
            task(ID.codex, "codex", { stage: "person/review" }),
            task(ID.pi, "pi", {
              startedAt: "2026-10-04T08:02:00.000Z",
              stage: "person/answer",
            }),
          ])}
        />
      </TestProviders>,
    );
    const rows = document.querySelectorAll("[data-slot='dispatch-member']");
    expect(rows[0]?.textContent).toContain("待回答");
    expect(rows[1]?.textContent).toContain("待验收");
  });
});

describe("限流原因（契约 §134）", () => {
  it("任务行带原因就画在成员行上；结束的行不画", () => {
    const withReason = TASKS.map((task) => ({
      ...task,
      blockReason: "quota" as const,
    }));
    const model = buildDispatch({
      coordinatorId: ID.lead,
      nodes: NODES,
      edges: EDGES,
      tasks: withReason,
      states: {},
      now: NOW,
    });
    const reasons = model.members.map((member) => member.blockReason);
    // 与「看门狗标记」同一条规矩：已完成与失败的行不再说额度。
    expect(reasons).toEqual([undefined, "quota", undefined]);
    const { container } = render(
      <TestProviders>
        <DispatchView model={model} />
      </TestProviders>,
    );
    const marks = container.querySelectorAll('[data-slot="dispatch-limit"]');
    expect(marks).toHaveLength(1);
    expect(marks[0]!.textContent).toBe("额度用尽");
  });

  it("没有任务行的成员用状态行上的原因", () => {
    const model = buildDispatch({
      coordinatorId: ID.lead,
      nodes: NODES,
      edges: EDGES,
      tasks: [],
      states: { [ID.codex]: "blocked" },
      limits: { [ID.codex]: "auth" },
      now: NOW,
    });
    expect(model.members.map((member) => member.blockReason)).toContain("auth");
  });
});

describe("看门狗的标记（契约 §91）", () => {
  it("只挂在还在做的成员行上：运行中的行带标记，已完成与失败的行不带", () => {
    const model = buildDispatch({
      coordinatorId: ID.lead,
      nodes: NODES,
      edges: EDGES,
      tasks: TASKS,
      states: {},
      stalled: {
        [ID.claude]: "stalled",
        [ID.codex]: "idleWaiting",
        [ID.pi]: "needsHuman",
      },
      now: NOW,
    });
    expect(model.members.map((member) => member.stalled)).toEqual([
      undefined,
      "idleWaiting",
      undefined,
    ]);
    const { container } = render(
      <TestProviders>
        <DispatchView model={model} />
      </TestProviders>,
    );
    const marks = container.querySelectorAll('[data-slot="dispatch-stalled"]');
    expect(marks).toHaveLength(1);
    expect(marks[0]!.textContent).toBe("空等");
    expect(marks[0]!.getAttribute("data-stalled")).toBe("idleWaiting");
  });

  it("没有标记就不画任何东西", () => {
    const { container } = render(
      <TestProviders>
        <DispatchView
          model={buildDispatch({
            coordinatorId: ID.lead,
            nodes: NODES,
            edges: EDGES,
            tasks: TASKS,
            states: {},
            now: NOW,
          })}
        />
      </TestProviders>,
    );
    expect(
      container.querySelector('[data-slot="dispatch-stalled"]'),
    ).toBeNull();
  });

  it("真抽屉从状态镜像里读标记，帧上的标记消失就跟着消失", async () => {
    api.tasks.mockResolvedValue(TASKS);
    useAgentStatusStore.setState({
      statuses: {
        [scoped(ID.codex)]: mirrored("working", { stalled: "stalled" }),
      },
    });
    openDispatchDrawer(ID.lead);
    const { container } = render(
      <TestProviders>
        <DispatchDrawer />
      </TestProviders>,
    );
    await waitFor(() =>
      expect(
        container.ownerDocument.querySelector('[data-slot="dispatch-stalled"]')
          ?.textContent,
      ).toBe("停滞"),
    );
    act(() => {
      useAgentStatusStore.setState({
        statuses: { [scoped(ID.codex)]: mirrored("working") },
      });
    });
    await waitFor(() =>
      expect(
        container.ownerDocument.querySelector('[data-slot="dispatch-stalled"]'),
      ).toBeNull(),
    );
  });
});

describe("交付与 worktree（#1120 / #1121）", () => {
  const EXPECT: WorkItemExpect = {
    commit: true,
    files: [],
    note: false,
    owns: [],
    access: "write",
    cwd: "/w/.worktrees/a",
    baseline: "abc",
    branch: "armadra/a",
    worktree: { relative: ".worktrees/a", own: true, carried: false },
  };
  const DELIVERY: WorkItemDelivery = {
    accepted: true,
    at: "2026-10-04T08:04:00.000Z",
    via: "report",
    headOid: "def",
    attempts: 0,
    checks: [{ name: "commit", status: "passed" }],
    warnings: [],
  };

  function rowOf(patch: Partial<DispatchTask>) {
    const model = buildDispatch({
      coordinatorId: ID.lead,
      nodes: NODES,
      edges: EDGES,
      tasks: [task(ID.codex, "codex", patch)],
      states: {},
      now: NOW,
    });
    const view = render(
      <TestProviders>
        <DispatchView model={model} />
      </TestProviders>,
    );
    return { model, ...view };
  }

  it("没有 expect 与 delivery 的老行不画任何东西", () => {
    const { model, container } = rowOf({});
    expect(model.members[0]!.delivery).toBeNull();
    expect(
      container.querySelector('[data-slot="dispatch-delivery-line"]'),
    ).toBeNull();
  });

  it("有自己的 worktree 时显示分支名", () => {
    const { container } = rowOf({ expect: EXPECT });
    expect(
      container.querySelector('[data-slot="dispatch-branch"]')?.textContent,
    ).toBe("armadra/a");
    expect(
      container.querySelector('[data-slot="dispatch-delivery"]'),
    ).toBeNull();
  });

  it("三种校验状态：通过、被拒 n 次、未核对", () => {
    const passed = rowOf({ expect: EXPECT, delivery: DELIVERY });
    expect(
      passed.container.querySelector('[data-slot="dispatch-delivery"]')
        ?.textContent,
    ).toBe("已通过");
    cleanup();

    const rejected = rowOf({
      expect: EXPECT,
      delivery: {
        ...DELIVERY,
        accepted: false,
        attempts: 2,
        checks: [
          { name: "commit", status: "failed", code: "DIRTY", paths: ["a.ts"] },
        ],
      },
    });
    const badge = rejected.container.querySelector(
      '[data-slot="dispatch-delivery"]',
    );
    expect(badge?.textContent).toBe("被拒 2 次");
    expect(badge?.getAttribute("data-state")).toBe("rejected");
    cleanup();

    const unverified = rowOf({
      expect: EXPECT,
      delivery: {
        ...DELIVERY,
        checks: [{ name: "commit", status: "skipped", code: "NOT_GIT" }],
      },
    });
    expect(
      unverified.container.querySelector('[data-slot="dispatch-delivery"]')
        ?.textContent,
    ).toBe("未核对");
  });

  it("展开看逐项结果与警告的文件列表", () => {
    const { container } = rowOf({
      expect: EXPECT,
      delivery: {
        ...DELIVERY,
        accepted: false,
        attempts: 1,
        checks: [
          { name: "commit", status: "failed", code: "DIRTY", paths: ["a.ts"] },
          { name: "note", status: "passed" },
        ],
        warnings: [
          { code: "TOUCHES_OTHERS", detail: "x", paths: ["src/b.ts"] },
        ],
      },
    });
    expect(
      container.querySelector('[data-slot="dispatch-warnings"]')?.textContent,
    ).toBe("1 条警告");
    expect(
      container.querySelector('[data-slot="dispatch-delivery-details"]'),
    ).toBeNull();
    fireEvent.click(
      container.querySelector('[data-slot="dispatch-delivery-toggle"]')!,
    );
    const details = container.querySelector(
      '[data-slot="dispatch-delivery-details"]',
    )!;
    expect(details.textContent).toContain("提交 未通过 · 有未提交的改动");
    expect(details.textContent).toContain("a.ts");
    expect(details.textContent).toContain("改了别人归属的文件");
    expect(details.textContent).toContain("src/b.ts");
    expect(
      container.querySelectorAll('[data-slot="dispatch-delivery-check"]'),
    ).toHaveLength(2);
  });

  it("升级为未报告的行用本地化文案，不用 core 写的摘要", () => {
    const { container } = rowOf({
      expect: EXPECT,
      stage: "person/blocked",
      report: {
        state: "blocked",
        summary: "未报告：成员两次结束都没有交付报告。",
        at: "2026-10-04T08:04:00.000Z",
      },
      delivery: {
        ...DELIVERY,
        accepted: false,
        unreported: {
          remindedAt: "2026-10-04T08:02:00.000Z",
          escalatedAt: "2026-10-04T08:04:00.000Z",
        },
      },
    });
    const badge = container.querySelector('[data-slot="dispatch-delivery"]');
    expect(badge?.textContent).toBe("未报告");
    expect(badge?.getAttribute("data-state")).toBe("unreported");
    expect(container.textContent).not.toContain("成员两次结束");
  });

  it("成员自己声明失败：显示未通过交付，不算被拒", () => {
    const { container } = rowOf({
      expect: EXPECT,
      delivery: { ...DELIVERY, accepted: false, declared: "failed" },
    });
    expect(
      container.querySelector('[data-slot="dispatch-delivery"]')?.textContent,
    ).toBe("未通过交付");
  });
});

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

describe("DispatchView 五态", () => {
  const full = () =>
    buildDispatch({
      coordinatorId: ID.lead,
      nodes: NODES,
      edges: EDGES,
      tasks: TASKS,
      states: {},
      now: NOW,
    });

  it("空：一句话加一个聚焦 ama 的动作", () => {
    const onFocusLead = vi.fn();
    render(
      <TestProviders>
        <DispatchView
          model={buildDispatch({
            coordinatorId: ID.lead,
            nodes: NODES.slice(0, 1),
            edges: [],
            tasks: [],
            states: {},
            now: NOW,
          })}
          onFocusLead={onFocusLead}
        />
      </TestProviders>,
    );
    expect(screen.getByText("让 ama 组织一次分工")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "对 ama 说" }));
    expect(onFocusLead).toHaveBeenCalled();
  });

  it("加载：骨架而不是空态", () => {
    const { container } = render(
      <TestProviders>
        <DispatchView model={full()} loading />
      </TestProviders>,
    );
    expect(
      container.querySelector('[data-slot="dispatch-loading"]'),
    ).toBeTruthy();
    expect(screen.queryByText("让 ama 组织一次分工")).toBeNull();
  });

  it("错误：行内 Alert 带重新读取", () => {
    const onReload = vi.fn();
    render(
      <TestProviders>
        <DispatchView
          model={buildDispatch({
            coordinatorId: ID.lead,
            nodes: NODES.slice(0, 1),
            edges: [],
            tasks: [],
            states: {},
            now: NOW,
          })}
          error
          onReload={onReload}
        />
      </TestProviders>,
    );
    expect(screen.getByText("读不到分派记录")).toBeTruthy();
    expect(screen.queryByText("让 ama 组织一次分工")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "重新读取" }));
    expect(onReload).toHaveBeenCalled();
  });

  it("有数据：三行成员、汇总「打开」、失败行「重试」", () => {
    const onRetry = vi.fn();
    const onOpen = vi.fn();
    const { container } = render(
      <TestProviders>
        <DispatchView model={full()} onRetry={onRetry} onOpen={onOpen} />
      </TestProviders>,
    );
    const rows = container.querySelectorAll('[data-slot="dispatch-member"]');
    expect(rows).toHaveLength(3);
    expect((rows[0] as HTMLElement).style.borderLeftColor).toBe(
      "var(--agent-pi)",
    );
    // 成员行是 StatusLine：阶段 · 耗时，tone 与任务状态一致
    const lines = [...rows].map((row) =>
      row.querySelector("[data-slot=status-line]"),
    );
    expect(lines.map((line) => line?.getAttribute("data-tone"))).toEqual([
      "failed",
      "done",
      "working",
    ]);
    expect(rows[0]!.querySelector("[data-slot=status-pill]")).toBeNull();
    // 运行中的行转圈，别的不转
    expect(lines[2]!.querySelector("[data-slot=spinner]")).toBeTruthy();
    expect(lines[1]!.querySelector("[data-slot=spinner]")).toBeNull();
    expect(within(rows[1] as HTMLElement).getByText("已完成")).toBeTruthy();
    expect(
      within(rows[1] as HTMLElement).getByText("12 分 00 秒"),
    ).toBeTruthy();
    expect(within(rows[2] as HTMLElement).getByText("运行中")).toBeTruthy();
    expect(within(rows[0] as HTMLElement).getByText("本轮失败")).toBeTruthy();
    expect(screen.getAllByRole("button", { name: "重试" })).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    expect(onRetry).toHaveBeenCalledWith("sess:pi");
    expect(screen.getByText("汇总 → 便签「审查结论」")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "打开" }));
    expect(onOpen).toHaveBeenCalledWith(ID.sticky);
  });

  it("顶部是缩略 Agent 树（根 = ama）；没有下级就不画", () => {
    const tree = agentTreeOf(
      ID.lead,
      { nodes: NODES, edges: EDGES },
      { [ID.pi]: mirrored("done", { errored: true, unread: true }) },
      {},
    );
    const { container, rerender } = render(
      <TestProviders>
        <DispatchView model={full()} tree={tree} />
      </TestProviders>,
    );
    const host = container.querySelector(
      "[data-slot=agent-tree][data-size=md]",
    )!;
    expect(host).toBeTruthy();
    expect(host.textContent).toContain("3 个子 Agent，1 个失败，2 个空闲");
    // 树在 ama 行之前
    const view = container.querySelector("[data-slot=dispatch-view]")!;
    expect(
      host.compareDocumentPosition(
        view.querySelector("[data-slot=dispatch-lead]")!,
      ) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    rerender(
      <TestProviders>
        <DispatchView model={full()} tree={null} />
      </TestProviders>,
    );
    expect(container.querySelector("[data-slot=agent-tree]")).toBeNull();
  });

  it("权限：不能起 Agent 的人看到「只读」", () => {
    render(
      <TestProviders>
        <DispatchView model={full()} canRetry={false} />
      </TestProviders>,
    );
    expect(screen.queryByRole("button", { name: "重试" })).toBeNull();
    expect(screen.getByText("只读")).toBeTruthy();
  });

  it("离线：顶部 Alert，整棵树置灰、按钮禁用", () => {
    const { container } = render(
      <TestProviders>
        <DispatchView model={full()} offline onRetry={vi.fn()} />
      </TestProviders>,
    );
    expect(screen.getByText("已断开，正在重连")).toBeTruthy();
    const tree = container.querySelector('[data-slot="dispatch-tree"]');
    expect(tree?.getAttribute("data-offline")).toBe("true");
    expect(
      (screen.getByRole("button", { name: "重试" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
  });
});

describe("DispatchDrawer", () => {
  it("opens from the ama chip, reads the board's tasks and retries a failed row", async () => {
    api.tasks.mockResolvedValue(TASKS);
    api.retry.mockResolvedValue({ ...TASKS[2], status: "running" });
    render(
      <TestProviders>
        <MembersChip nodeId={ID.lead} />
        <DispatchDrawer />
      </TestProviders>,
    );
    fireEvent.click(screen.getByRole("button", { name: "3 成员" }));
    expect(useCanvasStore.getState().panels.dispatch).toBe("drawer");
    await waitFor(() =>
      expect(
        document.querySelectorAll('[data-slot="dispatch-member"]'),
      ).toHaveLength(3),
    );
    expect(api.tasks).toHaveBeenCalledWith(BOARD);
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    await waitFor(() => expect(api.retry).toHaveBeenCalledWith("sess:pi"));
  });

  it("真抽屉顶部按画布上的 supervises 边画出 ama 的下级树", async () => {
    api.tasks.mockResolvedValue(TASKS);
    openDispatchDrawer(ID.lead);
    render(
      <TestProviders>
        <DispatchDrawer />
      </TestProviders>,
    );
    await waitFor(() =>
      expect(
        document.querySelector("[data-slot=agent-tree][data-size=md]"),
      ).toBeTruthy(),
    );
    expect(screen.getAllByRole("treeitem")).toHaveLength(4);
  });

  it("re-reads the task rows on a workflow.task frame instead of polling", async () => {
    api.tasks.mockResolvedValue(TASKS);
    openDispatchDrawer(ID.lead);
    function Events() {
      useWorkflowEvents();
      return null;
    }
    render(
      <TestProviders>
        <Events />
        <DispatchDrawer />
      </TestProviders>,
    );
    await waitFor(() => expect(api.tasks).toHaveBeenCalledTimes(1));
    act(() => {
      dispatchWorkspaceEvent({
        type: "workflow.task",
        taskId: "sess:pi",
        boardId: BOARD,
        coordinatorNodeId: ID.lead,
        nodeId: ID.pi,
        status: "done",
      });
    });
    await waitFor(() => expect(api.tasks).toHaveBeenCalledTimes(2));
  });

  it("shows the coordinator's reply under the member, highlights it and marks it read on open", async () => {
    const reply = {
      purpose: "result" as const,
      text: "请验收 src/y",
      at: AT,
      read: false,
    };
    api.tasks.mockResolvedValue([
      TASKS[0],
      { ...TASKS[1], stage: "person/review", reply },
      TASKS[2],
    ]);
    openDispatchDrawer(ID.lead);
    render(
      <TestProviders>
        <DispatchDrawer />
      </TestProviders>,
    );
    const text = await screen.findByText("请验收 src/y");
    expect(text.getAttribute("data-purpose")).toBe("result");
    const row = text.closest('[data-slot="dispatch-member"]')!;
    expect(row.getAttribute("data-fresh")).toBe("true");
    expect(
      document.querySelectorAll('[data-slot="dispatch-member"][data-fresh]'),
    ).toHaveLength(1);
    await waitFor(() => expect(api.readReplies).toHaveBeenCalledWith(BOARD));
  });

  it("shows the bound pull numbers on the member row and links only web addresses", async () => {
    api.tasks.mockResolvedValue([
      {
        ...TASKS[1],
        pulls: [
          {
            repo: "github.com/acme/app",
            number: 12,
            own: true,
            url: "https://github.com/acme/app/pull/12",
          },
          {
            repo: "github.com/acme/app",
            number: 13,
            own: false,
            url: "javascript:alert(1)",
          },
        ],
      },
    ]);
    openDispatchDrawer(ID.lead);
    render(
      <TestProviders>
        <DispatchDrawer />
      </TestProviders>,
    );
    const link = await screen.findByRole("link", { name: "打开 PR #12" });
    expect(link.getAttribute("href")).toBe(
      "https://github.com/acme/app/pull/12",
    );
    expect(link.getAttribute("rel")).toContain("noopener");
    expect(screen.getByText("#12")).toBeTruthy();
    // 不是 http(s) 的地址只显示编号，不成为链接。
    expect(screen.getByText("#13").closest("a")).toBeNull();
  });

  it("does not mark anything read when nothing is unread", async () => {
    api.tasks.mockResolvedValue([
      {
        ...TASKS[1],
        reply: { purpose: "answer", text: "在做", at: AT, read: true },
      },
    ]);
    openDispatchDrawer(ID.lead);
    render(
      <TestProviders>
        <DispatchDrawer />
      </TestProviders>,
    );
    await screen.findByText("在做");
    expect(document.querySelector("[data-fresh]")).toBeNull();
    expect(api.readReplies).not.toHaveBeenCalled();
  });

  it("closes with the header button", async () => {
    api.tasks.mockResolvedValue([]);
    openDispatchDrawer(ID.lead);
    render(
      <TestProviders>
        <DispatchDrawer />
      </TestProviders>,
    );
    await screen.findByText("分派");
    fireEvent.click(screen.getByRole("button", { name: "关闭" }));
    expect(useCanvasStore.getState().panels.dispatch).toBe("closed");
  });
});

describe("来源与候选两个 Tab（契约 §104.7）", () => {
  function Events() {
    useWorkflowEvents();
    return null;
  }
  const open = () => {
    api.tasks.mockResolvedValue(TASKS);
    openDispatchDrawer(ID.lead);
    render(
      <TestProviders>
        <Events />
        <DispatchDrawer />
      </TestProviders>,
    );
  };
  const pick = (name: string) =>
    fireEvent.mouseDown(screen.getByRole("tab", { name }), { button: 0 });

  it("starts on the members tab and reads sources and candidates only when opened", async () => {
    open();
    await waitFor(() => expect(api.tasks).toHaveBeenCalled());
    expect(screen.getAllByRole("tab").map((tab) => tab.textContent)).toEqual([
      "成员",
      "来源",
      "候选",
    ]);
    expect(api.sources).not.toHaveBeenCalled();
    expect(api.intake).not.toHaveBeenCalled();
    pick("来源");
    await waitFor(() => expect(api.sources).toHaveBeenCalledWith(BOARD));
    expect(api.intake).not.toHaveBeenCalled();
    pick("候选");
    await waitFor(() =>
      expect(api.intake).toHaveBeenCalledWith(BOARD, {
        decided: false,
        offset: 0,
      }),
    );
  });

  it("an older core (empty answers) shows empty states, not an error", async () => {
    open();
    pick("来源");
    await waitFor(() =>
      expect(
        document.querySelector('[data-slot="sources-empty"]'),
      ).toBeTruthy(),
    );
    pick("候选");
    await waitFor(() =>
      expect(document.querySelector('[data-slot="intake-empty"]')).toBeTruthy(),
    );
    expect(document.querySelector('[data-slot="intake-error"]')).toBeNull();
  });

  it("re-reads the open tab on a workflow.intake frame and the other one when opened", async () => {
    open();
    pick("来源");
    await waitFor(() => expect(api.sources).toHaveBeenCalledTimes(1));
    act(() => {
      dispatchWorkspaceEvent({
        type: "workflow.intake",
        boardId: BOARD,
        coordinatorNodeId: ID.lead,
        candidateId: "c1",
        sourceId: "s1",
      });
    });
    await waitFor(() => expect(api.sources).toHaveBeenCalledTimes(2));
    // 候选页没开过，帧不会替它取；也不会动任务行。
    expect(api.intake).not.toHaveBeenCalled();
    expect(api.tasks).toHaveBeenCalledTimes(1);
    pick("候选");
    await waitFor(() => expect(api.intake).toHaveBeenCalledTimes(1));
    act(() => {
      dispatchWorkspaceEvent({
        type: "workflow.intake",
        boardId: BOARD,
        coordinatorNodeId: ID.lead,
        candidateId: "c2",
        sourceId: "s1",
      });
    });
    await waitFor(() => expect(api.intake).toHaveBeenCalledTimes(2));
  });
});

const WORK_EXPECT_X: WorkItemExpect = {
  commit: true,
  files: [],
  note: false,
  owns: [],
  access: "write",
  cwd: "/w/.worktrees/a",
  baseline: "abc",
  branch: "armadra/a",
  worktree: { relative: ".worktrees/a", own: true, carried: false },
};

describe("汇合摘要与成员汇合状态（契约 §138）", () => {
  const RUN = {
    runId: "run1",
    branch: "armadra/run1",
    worktree: ".worktrees/_integrate-run1",
    baseOid: "a".repeat(40),
    headOid: "b1c2d3e4f5a6".padEnd(40, "0"),
    status: "partial" as const,
    check: {
      exitCode: 0,
      durationMs: 1200,
      timedOut: false,
      headOid: "b1c2d3e4f5a6".padEnd(40, "0"),
      at: "2026-10-04T08:10:00.000Z",
    },
    updatedAt: "2026-10-04T08:10:00.000Z",
    items: [
      {
        taskId: "sess:codex",
        branch: "armadra/a",
        state: "merged" as const,
        reason: null,
        mergeOid: "c".repeat(40),
        files: [],
      },
      {
        taskId: "sess:other",
        branch: null,
        state: "skipped" as const,
        reason: "no_branch",
        mergeOid: null,
        files: [],
      },
    ],
  };

  function build(integrations: (typeof RUN)[], patch: Partial<DispatchTask>) {
    const model = buildDispatch({
      coordinatorId: ID.lead,
      nodes: NODES,
      edges: EDGES,
      tasks: [task(ID.codex, "codex", { runId: "run1", ...patch })],
      integrations,
      states: {},
      now: NOW,
    });
    const view = render(
      <TestProviders>
        <DispatchView model={model} />
      </TestProviders>,
    );
    return { model, ...view };
  }

  it("运行摘要：分支 @ 短 oid、已合入 n/m、检查通过", () => {
    const { model, container } = build([RUN], {});
    expect(model.integrations).toHaveLength(1);
    expect(model.integrations[0]).toMatchObject({
      head: "b1c2d3e",
      merged: 1,
      total: 2,
      check: "passed",
    });
    const row = container.querySelector('[data-slot="dispatch-integration"]');
    expect(row?.textContent).toContain("armadra/run1 @ b1c2d3e");
    expect(
      row?.querySelector('[data-slot="dispatch-integration-progress"]')
        ?.textContent,
    ).toBe("已合入 1/2");
    expect(
      row?.querySelector('[data-slot="dispatch-integration-check"]')
        ?.textContent,
    ).toBe("检查通过");
  });

  it("没有检查记录不画检查徽标；别的运行不显示", () => {
    const { container } = build(
      [
        { ...RUN, check: null as never },
        { ...RUN, runId: "other", branch: "armadra/other" },
      ],
      {},
    );
    expect(
      container.querySelectorAll('[data-slot="dispatch-integration"]'),
    ).toHaveLength(1);
    expect(
      container.querySelector('[data-slot="dispatch-integration-check"]'),
    ).toBeNull();
  });

  it("成员行：冲突与跳过带原因，待合入不画", () => {
    const mine = {
      runId: "run1",
      branch: "armadra/a",
      state: "skipped" as const,
      reason: "no_branch",
    };
    const skipped = build([RUN], { expect: WORK_EXPECT_X, integration: mine });
    const badge = skipped.container.querySelector(
      '[data-slot="dispatch-integration-state"]',
    );
    expect(badge?.getAttribute("data-state")).toBe("skipped");
    expect(badge?.textContent).toContain("没有自己的分支");
    skipped.unmount();
    const pending = build([RUN], {
      expect: WORK_EXPECT_X,
      integration: { ...mine, state: "pending", reason: undefined as never },
    });
    expect(
      pending.container.querySelector(
        '[data-slot="dispatch-integration-state"]',
      ),
    ).toBeNull();
  });

  it("老 core 没有汇合字段：行与摘要都不出现", () => {
    const { model, container } = rowOfPlain();
    expect(model.integrations).toEqual([]);
    expect(
      container.querySelector('[data-slot="dispatch-integration"]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-slot="dispatch-integration-state"]'),
    ).toBeNull();
  });

  function rowOfPlain() {
    const model = buildDispatch({
      coordinatorId: ID.lead,
      nodes: NODES,
      edges: EDGES,
      tasks: [task(ID.codex, "codex")],
      states: {},
      now: NOW,
    });
    const view = render(
      <TestProviders>
        <DispatchView model={model} />
      </TestProviders>,
    );
    return { model, ...view };
  }
});
