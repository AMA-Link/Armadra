import { describe, expect, it } from "vitest";
import type { CanvasEdge } from "@armadra/shared";

import {
  COORDINATOR_EDGES,
  COORDINATOR_IDS,
  DISPATCH_NOW,
  DISPATCH_TASKS,
  FLOW_DEPENDENCIES,
  FLOW_IDS,
  FLOW_INTEGRATIONS,
  FLOW_INTEGRATION_RUN,
  FLOW_NODES,
  FLOW_STATES,
  FLOW_TASKS,
} from "@/showcase/fixtures/coordinator";
import type { DispatchTask } from "./api";
import { dispatchGraph, hasFlow, integrationNodeId } from "./flow";
import { buildDispatch } from "./model";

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

function build(
  tasks: readonly DispatchTask[] = FLOW_TASKS,
  states: Record<string, never | "working"> = FLOW_STATES as never,
) {
  return buildDispatch({
    coordinatorId: COORDINATOR_IDS.lead,
    nodes: FLOW_NODES,
    edges,
    tasks,
    integrations: FLOW_INTEGRATIONS,
    states,
    now: DISPATCH_NOW,
  });
}

const node = (graph: ReturnType<typeof dispatchGraph>, id: string) =>
  graph.nodes.find((item) => item.id === id)!;

describe("dispatchGraph", () => {
  it("成员与帮手成节点，协调者不成节点", () => {
    const graph = dispatchGraph(build(), FLOW_DEPENDENCIES);
    const ids = graph.nodes.map((item) => item.id);
    expect(ids).not.toContain(COORDINATOR_IDS.lead);
    expect(node(graph, COORDINATOR_IDS.done).kind).toBe("member");
    expect(node(graph, FLOW_IDS.helper).kind).toBe("helper");
    expect(node(graph, FLOW_IDS.helper).detail?.role).toBe("verifier");
    expect(graph.edges).toContainEqual({
      from: COORDINATOR_IDS.working,
      to: FLOW_IDS.helper,
      kind: "helper",
      state: "idle",
    });
  });

  it("依赖画成 after 边：已满足走过、等待、按失败落", () => {
    const graph = dispatchGraph(build(), FLOW_DEPENDENCIES);
    const after = (from: string, to: string) =>
      graph.edges.find(
        (edge) => edge.kind === "after" && edge.from === from && edge.to === to,
      )?.state;
    expect(after(COORDINATOR_IDS.done, COORDINATOR_IDS.working)).toBe("taken");
    expect(after(COORDINATOR_IDS.working, FLOW_IDS.queued)).toBe("waiting");
    expect(after(COORDINATOR_IDS.failed, FLOW_IDS.queued)).toBe("failed");
  });

  it("取消的、两端不在图上的、自环的依赖不画，重复只画一条", () => {
    const graph = dispatchGraph(build(), [
      {
        upstreamNodeId: COORDINATOR_IDS.done,
        downstreamNodeId: COORDINATOR_IDS.working,
        state: "cancelled",
      },
      {
        upstreamNodeId: "gone",
        downstreamNodeId: COORDINATOR_IDS.working,
        state: "waiting",
      },
      {
        upstreamNodeId: COORDINATOR_IDS.done,
        downstreamNodeId: COORDINATOR_IDS.done,
        state: "waiting",
      },
      ...FLOW_DEPENDENCIES,
      ...FLOW_DEPENDENCIES,
    ]);
    expect(graph.edges.filter((edge) => edge.kind === "after")).toHaveLength(3);
  });

  it("汇合：每次运行一个节点，进过的成员各连一条 integrate 边", () => {
    const graph = dispatchGraph(build(), FLOW_DEPENDENCIES);
    const id = integrationNodeId(FLOW_INTEGRATION_RUN);
    expect(node(graph, id).kind).toBe("integration");
    expect(node(graph, id).title).toMatch(/^armadra\/integrate @ /);
    const joined = graph.edges.filter((edge) => edge.kind === "integrate");
    expect(joined).toEqual([
      {
        from: COORDINATOR_IDS.done,
        to: id,
        kind: "integrate",
        state: "taken",
      },
    ]);
    // 汇合是 partial：不画成完成。
    expect(node(graph, id).tone).toBe("attention");
  });

  it("帮手多于两个收成成员上的计数徽标，放大后全部展开", () => {
    const extra = ["h1", "h2", "h3"].map((name): DispatchTask => ({
      ...FLOW_TASKS[3]!,
      taskId: `sess:${name}`,
      nodeId: FLOW_IDS.helper,
      helper: { role: "writer", parentTaskId: "sess:codex", depth: 1 },
    }));
    const tasks = [...FLOW_TASKS.filter((item) => !item.helper), ...extra];
    // 三个帮手共用一个画布节点会被当成同一行；用三个不同节点。
    const nodes = ["h1", "h2", "h3"].map((name, index) => ({
      ...FLOW_NODES.find((item) => item.id === FLOW_IDS.helper)!,
      id: `00000000-0000-4000-8000-00000000e00${index}`,
      title: name,
    }));
    const model = buildDispatch({
      coordinatorId: COORDINATOR_IDS.lead,
      nodes: [...FLOW_NODES, ...nodes],
      edges,
      tasks: [
        ...tasks.filter((item) => !item.taskId.startsWith("sess:h")),
        ...nodes.map((item, index) => ({
          ...extra[index]!,
          nodeId: item.id,
        })),
      ],
      states: {},
      now: DISPATCH_NOW,
    });
    const folded = dispatchGraph(model);
    expect(folded.nodes.some((item) => item.kind === "helper")).toBe(false);
    expect(
      node(folded, COORDINATOR_IDS.working).badges.find(
        (badge) => badge.key === "flow.badge.helpers",
      )?.count,
    ).toBe(3);
    const open = dispatchGraph(model, [], { expandHelpers: true });
    expect(open.nodes.filter((item) => item.kind === "helper")).toHaveLength(3);
  });

  it("没有活动证据的进行中画成无活动，不转圈", () => {
    const graph = dispatchGraph(build(), FLOW_DEPENDENCIES);
    const helper = node(graph, FLOW_IDS.helper);
    expect(helper.tone).toBe("paused");
    expect(helper.quiet).toBe(true);
    expect(helper.mark).toBe("pause");
    expect(node(graph, COORDINATOR_IDS.working).tone).not.toBe("paused");
  });

  it("报告阻塞或失败的成员永远不是完成，即使任务行已结束", () => {
    for (const [state, tone, key] of [
      ["blocked", "attention", "flow.status.reportBlocked"],
      ["failed", "failed", "flow.status.reportFailed"],
    ] as const) {
      const tasks = FLOW_TASKS.map((item) =>
        item.nodeId === COORDINATOR_IDS.done
          ? {
              ...item,
              report: {
                state,
                summary: "x",
                at: "2026-10-03T09:12:00.000Z",
              },
            }
          : item,
      );
      const done = node(
        dispatchGraph(build(tasks), FLOW_DEPENDENCIES),
        COORDINATOR_IDS.done,
      );
      expect(done.tone).toBe(tone);
      expect(done.statusKey).toBe(key);
      expect(done.mark).not.toBe("check");
    }
  });

  it("已提醒、报告失败、排队各按事实归一", () => {
    const graph = dispatchGraph(build(), FLOW_DEPENDENCIES);
    expect(node(graph, COORDINATOR_IDS.working).statusKey).toBe(
      "flow.status.reminded",
    );
    expect(node(graph, COORDINATOR_IDS.failed).tone).toBe("failed");
    expect(node(graph, FLOW_IDS.queued).tone).toBe("queued");
    expect(node(graph, COORDINATOR_IDS.done).tone).toBe("done");
  });

  it("详情带模型更换与最近一条报告，失败行可重试", () => {
    const graph = dispatchGraph(build(), FLOW_DEPENDENCIES);
    const working = node(graph, COORDINATOR_IDS.working);
    expect(working.detail?.model?.current).toBe("gpt-5.2-codex");
    expect(working.detail?.model?.changes).toHaveLength(2);
    expect(working.detail?.model?.changes?.[0]).not.toHaveProperty("by");
    expect(working.badges.map((badge) => badge.key)).toContain(
      "flow.badge.modelChanged",
    );
    const failed = node(graph, COORDINATOR_IDS.failed);
    expect(failed.detail?.report?.summary).toBe(
      "上下文超限，已停在第 3 次尝试",
    );
    expect(failed.actions).toEqual({ retry: true });
    expect(failed.nodeId).toBe(COORDINATOR_IDS.failed);
  });

  it("已派发排队中的用列表同一个词，依赖未满足的才是等待中", () => {
    const graph = dispatchGraph(build(), FLOW_DEPENDENCIES);
    // 夹具里 queued 成员同时在等上游：等待中。
    expect(node(graph, FLOW_IDS.queued).statusKey).toBe("flow.status.queued");
    const free = dispatchGraph(
      build(),
      FLOW_DEPENDENCIES.filter((item) => item.state !== "waiting"),
    );
    const queued = node(free, FLOW_IDS.queued);
    expect(queued.tone).toBe("queued");
    expect(queued.statusKey).toBe("coordinator.stage.queued");
  });

  it("同一份数据每次画出来一样", () => {
    const model = build();
    expect(dispatchGraph(model, FLOW_DEPENDENCIES)).toEqual(
      dispatchGraph(model, FLOW_DEPENDENCIES),
    );
  });
});

describe("hasFlow", () => {
  it("互不相干的并行成员不出切换", () => {
    const model = buildDispatch({
      coordinatorId: COORDINATOR_IDS.lead,
      nodes: FLOW_NODES,
      edges,
      tasks: DISPATCH_TASKS,
      states: {},
      now: DISPATCH_NOW,
    });
    expect(model.members.length).toBeGreaterThan(1);
    expect(hasFlow(model, [])).toBe(false);
  });

  it("有依赖、帮手或汇合之一就出切换；只有一个成员不出", () => {
    const parallel = buildDispatch({
      coordinatorId: COORDINATOR_IDS.lead,
      nodes: FLOW_NODES,
      edges,
      tasks: DISPATCH_TASKS,
      states: {},
      now: DISPATCH_NOW,
    });
    expect(hasFlow(parallel, FLOW_DEPENDENCIES.slice(0, 1))).toBe(true);
    expect(
      hasFlow(parallel, [
        { ...FLOW_DEPENDENCIES[0]!, state: "cancelled" as const },
      ]),
    ).toBe(false);
    expect(hasFlow(build(), [])).toBe(true);
    const single = buildDispatch({
      coordinatorId: COORDINATOR_IDS.lead,
      nodes: FLOW_NODES,
      edges: [],
      tasks: DISPATCH_TASKS.slice(0, 1),
      states: {},
      now: DISPATCH_NOW,
    });
    expect(hasFlow(single, FLOW_DEPENDENCIES)).toBe(false);
  });
});
