import * as React from "react";
import type { CanvasNode } from "@armadra/shared";

import "../../styles/canvas.css";
import { useT } from "@/app/preferences-store";
import { agentTreeOf } from "@/agent/agent-tree-model";
import { displayOfStatus } from "@/agent/display";
import { agentColorVar } from "@/agent/launch";
import type { ProjectedEdge } from "@/canvas/sync/project-edges";
import { DispatchView } from "@/coordinator/DispatchDrawer";
import { IntakeView } from "@/coordinator/IntakeTab";
import { SourcesView } from "@/coordinator/SourcesTab";
import { buildDispatch } from "@/coordinator/model";
import { useDispatchViewMode } from "@/coordinator/store";
import { NodeShell } from "@/nodes/NodeShell";
import { Badge } from "@/ui/badge";
import { ColorDot } from "@/ui/color-dot";
import { DraftCard } from "@/workflow/DraftCard";
import { WorkflowStepBadge, useWorkflowNodeSteps } from "@/workflow/node-steps";
import { StaticBoard } from "../static-board";
import {
  BODY_LINES,
  COORDINATOR_CARDS,
  COORDINATOR_EDGES,
  COORDINATOR_IDS,
  COORDINATOR_NODES,
  COORDINATOR_STATUSES,
  DISPATCH_NOW,
  DISPATCH_STATES,
  FLOW_DEPENDENCIES,
  FLOW_INTEGRATIONS,
  FLOW_NODES,
  FLOW_STATES,
  FLOW_TASKS,
  DISPATCH_TASKS,
  DRAFT,
  INTAKE_CANDIDATES,
  INTAKE_SOURCES,
  SUMMARY_NODE,
  WORKING_STEP,
} from "../fixtures/coordinator";

/**
 * `coordinator` 分区（设计展示页 §2.1，设计系统 §5.4）：ama 分派三个成员。
 *
 * 画布上的真组件：节点外壳、状态胶囊、主从边（「驱动」）、运行中成员头部的
 * 「第 n 步」与已完成成员的 1px `--success` 外框（`WorkflowStepBadge`）；ama
 * 头部多一枚「3 成员」。下面是真的分派抽屉内容（`DispatchView`，数据由
 * `buildDispatch` 从同一份夹具算出）：有数据、空、离线三种；右边是
 * `workflow_propose` 落下的真草案卡。节点体是静态的一行字——真终端要连 core。
 */

const WIDTH = 1032;
const HEIGHT = 324;

function MemberNode({ node }: { node: CanvasNode }) {
  const t = useT();
  const agentId =
    node.data.kind === "terminal" ? (node.data.agent?.id ?? "") : "";
  // 节点头的状态与成员行、顶部 Agent 树同源：状态镜像 → `displayOfStatus`。
  const display = displayOfStatus(COORDINATOR_STATUSES[node.id]);
  const status = { tone: display.tone, label: t(display.labelKey) };
  const lead = node.id === COORDINATOR_IDS.lead;
  return (
    <NodeShell
      node={node}
      selected={false}
      headerMark={<ColorDot color={agentColorVar(agentId)} size={8} />}
      headerChips={
        lead ? (
          <Badge variant="secondary" size="sm">
            {t("showcase.coordinator.members", { count: 3 })}
          </Badge>
        ) : (
          <WorkflowStepBadge nodeId={node.id} />
        )
      }
      status={status}
      {...(display.tone === "working" ? { glow: "working" as const } : {})}
    >
      <div
        className="h-full truncate bg-term px-3 py-2 font-mono text-code"
        style={{ color: "var(--term-fg)" }}
      >
        {BODY_LINES[node.id]}
      </div>
    </NodeShell>
  );
}

const renderMember = (node: CanvasNode) => <MemberNode node={node} />;

const edges: ProjectedEdge[] = COORDINATOR_EDGES.map((edge) => ({
  id: edge.id,
  type: "link",
  source: edge.source,
  target: edge.target,
  data: { role: "supervises" },
}));

export default function CoordinatorSection() {
  // 流程图那一抽屉固定看图（不动用户记住的选择）。
  React.useEffect(() => {
    const previous = useDispatchViewMode.getState().mode;
    useDispatchViewMode.setState({ mode: "graph" });
    return () => useDispatchViewMode.setState({ mode: previous });
  }, []);
  // 运行中的那个成员是工作流的第二步（设计系统 §4「工作流运行」）。
  React.useEffect(() => {
    useWorkflowNodeSteps.setState({
      steps: { [COORDINATOR_IDS.working]: WORKING_STEP },
      done: { [COORDINATOR_IDS.done]: true },
    });
    return () => useWorkflowNodeSteps.setState({ steps: {}, done: {} });
  }, []);

  // 手机宽度下整块等比缩小，不出横向滚动（同 canvas 分区）。
  const frame = React.useRef<HTMLDivElement>(null);
  const [scale, setScale] = React.useState(1);
  React.useLayoutEffect(() => {
    const element = frame.current;
    if (!element) return;
    const measure = () =>
      setScale(Math.min(1, element.clientWidth / (WIDTH + 2)));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  return (
    <div className="flex min-w-0 flex-col gap-6">
      <div
        ref={frame}
        className="min-w-0"
        style={{ height: (HEIGHT + 2) * scale }}
      >
        <div
          data-showcase-coordinator
          className="canvas-stage relative origin-top-left overflow-hidden rounded-panel border border-border"
          style={{
            width: WIDTH + 2,
            height: HEIGHT + 2,
            transform: scale < 1 ? `scale(${scale})` : undefined,
          }}
        >
          <StaticBoard
            nodes={COORDINATOR_NODES}
            edges={edges}
            renderNode={renderMember}
          />
        </div>
      </div>
      <div className="flex min-w-0 flex-wrap items-start gap-6">
        <DrawerFrame>
          <DispatchView model={DISPATCH} tree={TREE} onFocusLead={() => {}} />
        </DrawerFrame>
        <DrawerFrame>
          <DispatchView
            model={FLOW}
            dependencies={FLOW_DEPENDENCIES}
            onFocusLead={() => {}}
          />
        </DrawerFrame>
        <DrawerFrame>
          <DispatchView model={EMPTY} onFocusLead={() => {}} />
        </DrawerFrame>
        <DrawerFrame>
          <DispatchView model={DISPATCH} tree={TREE} offline />
        </DrawerFrame>
        <div className="min-w-0 max-w-[360px]">
          <DraftCard row={DRAFT} />
        </div>
      </div>
      <div className="flex min-w-0 flex-col gap-6">
        <DrawerFrame>
          <SourcesView
            sources={INTAKE_SOURCES}
            coordinators={[{ nodeId: COORDINATOR_IDS.lead, title: "ama" }]}
          />
        </DrawerFrame>
        <DrawerFrame>
          <SourcesView
            sources={INTAKE_SOURCES}
            coordinators={[]}
            canEdit={false}
          />
        </DrawerFrame>
        <DrawerFrame>
          <IntakeView
            candidates={INTAKE_CANDIDATES}
            total={INTAKE_CANDIDATES.length}
            filter="decided"
            page={0}
          />
        </DrawerFrame>
      </div>
    </div>
  );
}

const DISPATCH = buildDispatch({
  coordinatorId: COORDINATOR_IDS.lead,
  nodes: [...COORDINATOR_NODES, SUMMARY_NODE],
  edges: COORDINATOR_EDGES.map((edge) => ({
    ...edge,
    boardId: SUMMARY_NODE.boardId,
    kind: "link" as const,
    role: "supervises" as const,
    createdAt: SUMMARY_NODE.createdAt,
    updatedAt: SUMMARY_NODE.createdAt,
  })),
  tasks: DISPATCH_TASKS,
  states: DISPATCH_STATES,
  now: DISPATCH_NOW,
});

/** 抽屉顶部的缩略树：根 = ama，三个成员，其中一个带两个子代理。 */
const TREE = agentTreeOf(
  COORDINATOR_IDS.lead,
  {
    nodes: [...COORDINATOR_NODES, SUMMARY_NODE],
    edges: COORDINATOR_EDGES.map((edge) => ({
      source: edge.source,
      target: edge.target,
      role: "supervises" as const,
    })),
  },
  COORDINATOR_STATUSES,
  COORDINATOR_CARDS,
);

const FLOW = buildDispatch({
  coordinatorId: COORDINATOR_IDS.lead,
  nodes: FLOW_NODES,
  edges: COORDINATOR_EDGES.map((edge) => ({
    ...edge,
    boardId: SUMMARY_NODE.boardId,
    kind: "link" as const,
    role: "supervises" as const,
    createdAt: SUMMARY_NODE.createdAt,
    updatedAt: SUMMARY_NODE.createdAt,
  })),
  tasks: FLOW_TASKS,
  integrations: FLOW_INTEGRATIONS,
  states: FLOW_STATES,
  now: DISPATCH_NOW,
});

const EMPTY = buildDispatch({
  coordinatorId: COORDINATOR_IDS.lead,
  nodes: COORDINATOR_NODES.slice(0, 1),
  edges: [],
  tasks: [],
  states: {},
  now: DISPATCH_NOW,
});

/** 抽屉的样子：`--drawer-w` 宽、面板底、1px 边、40px 头部（与真抽屉同一套）。 */
function DrawerFrame({ children }: { children: React.ReactNode }) {
  const t = useT();
  return (
    <section
      data-showcase-dispatch
      className="w-[min(100%,var(--drawer-w))] min-w-0 overflow-hidden rounded-panel border border-border bg-panel"
    >
      <div className="flex h-(--row-h-table) items-center border-b border-border px-3 text-body font-semibold">
        {t("coordinator.title")}
      </div>
      {children}
    </section>
  );
}
