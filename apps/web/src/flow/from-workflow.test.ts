import { describe, expect, it } from "vitest";

import { FLOW_RUN, FLOW_TEMPLATE } from "@/showcase/fixtures/flow";
import { workflowGraph } from "./from-workflow";

describe("workflowGraph", () => {
  it("没有运行：全部排队、边空闲", () => {
    const g = workflowGraph(FLOW_TEMPLATE);
    expect(g.nodes.every((node) => node.tone === "queued")).toBe(true);
    expect(g.edges.every((edge) => edge.state === "idle")).toBe(true);
  });

  it("collect.integrate 在 collect 前插入汇合节点并连 integrate 边", () => {
    const g = workflowGraph(FLOW_TEMPLATE);
    const ids = g.nodes.map((node) => node.id);
    expect(ids.indexOf("summary:integrate")).toBeLessThan(
      ids.indexOf("summary"),
    );
    expect(
      g.edges
        .filter((edge) => edge.kind === "integrate")
        .map((edge) => edge.from),
    ).toEqual(["web", "core"]);
    expect(g.edges).toContainEqual(
      expect.objectContaining({ from: "summary:integrate", to: "summary" }),
    );
    // 来源边与依赖边重复的只画一条，走汇合的来源不再直连 collect
    expect(
      g.edges.filter((edge) => edge.to === "summary" && edge.from === "web"),
    ).toHaveLength(0);
  });

  it("collect.verify 生成回边；运行轮次 > 0 时命中的那条带轮次", () => {
    const idle = workflowGraph(FLOW_TEMPLATE).edges.filter(
      (edge) => edge.kind === "back",
    );
    expect(idle).toHaveLength(2);
    expect(idle.every((edge) => edge.state === "idle" && !edge.label)).toBe(
      true,
    );
    const g = workflowGraph(FLOW_TEMPLATE, FLOW_RUN);
    const back = g.edges.filter((edge) => edge.kind === "back");
    const hit = back.find((edge) => edge.state === "taken");
    expect(hit).toMatchObject({ to: "web", label: { params: { round: 2 } } });
    expect(back.find((edge) => edge.to === "core")!.state).toBe("idle");
  });

  it("运行的状态、徽标与详情", () => {
    const g = workflowGraph(FLOW_TEMPLATE, FLOW_RUN, { working: () => true });
    const web = g.nodes.find((node) => node.id === "web")!;
    expect(web.tone).toBe("done");
    expect(web.round).toBe(1);
    expect(web.badges.map((badge) => badge.key)).toEqual(
      expect.arrayContaining(["flow.badge.warnings", "flow.badge.round"]),
    );
    expect(web.nodeId).toBe("n-a");
    const summary = g.nodes.find((node) => node.id === "summary")!;
    expect(summary).toMatchObject({
      tone: "attention",
      statusKey: "flow.status.verifyEscalated",
      actions: { gate: true },
    });
    expect(summary.detail?.verdict?.pass).toBe(false);
    const integ = g.nodes.find((node) => node.kind === "integration")!;
    expect(integ).toMatchObject({
      tone: "attention",
      statusKey: "flow.status.partial",
    });
    expect(g.nodes.find((node) => node.id === "ship")!.tone).toBe("queued");
  });

  it("没有活动证据的进行中步骤不画运行中", () => {
    const run = {
      ...FLOW_RUN,
      steps: FLOW_RUN.steps.map((step) =>
        step.stepId === "web"
          ? { ...step, status: "running" as const, endedAt: null }
          : step,
      ),
    };
    expect(workflowGraph(FLOW_TEMPLATE, run).nodes[0]!.tone).toBe("paused");
    expect(
      workflowGraph(FLOW_TEMPLATE, run, { working: () => true }).nodes[0]!.tone,
    ).toBe("working");
  });
});
