import type { ReactNode } from "react";

import { useT } from "@/app/preferences-store";
import { FlowChart } from "@/flow/FlowChart";
import { FlowView } from "@/flow/FlowView";
import {
  EDGE_GRAPH,
  FLOW_DRAFT_GRAPH,
  FLOW_RUN_GRAPH,
  INSPECT_GRAPH,
  STATUS_GRAPH,
} from "../fixtures/flow";

function Sample({ label, children }: { label: string; children: ReactNode }) {
  return (
    <figure aria-label={label} className="flex min-w-0 flex-col gap-2">
      <figcaption className="text-meta text-muted-foreground">
        {label}
      </figcaption>
      {children}
    </figure>
  );
}

/**
 * `flow` 分区（设计稿 §7.2）：十三种状态、全部边型、带汇合与验证退回的工作流运行
 * （选中一个节点看检视面板）、草案的无状态图、紧凑与常规两档。
 */
export default function FlowSection() {
  const t = useT();
  return (
    <div className="flex min-w-0 flex-col gap-6">
      <Sample label={t("flow.view.graph")}>
        <FlowView graph={STATUS_GRAPH} label={t("flow.chart")} />
      </Sample>
      <Sample label={t("flow.integration")}>
        <FlowChart graph={EDGE_GRAPH} compact={false} />
      </Sample>
      <Sample label={t("flow.section.actor")}>
        <FlowView graph={FLOW_RUN_GRAPH} selectedId="summary" bare inline />
      </Sample>
      <Sample label={t("flow.inspector")}>
        <FlowView graph={INSPECT_GRAPH} selectedId="web" bare inline />
      </Sample>
      <div className="grid gap-6 lg:grid-cols-2">
        <Sample label={t("flow.kind.step")}>
          <div className="rounded-control bg-sunken">
            <FlowChart graph={FLOW_DRAFT_GRAPH} maxHeight={160} />
          </div>
        </Sample>
        <Sample label={t("flow.kind.member")}>
          <FlowChart graph={EDGE_GRAPH} compact />
        </Sample>
      </div>
    </div>
  );
}
