import * as React from "react";
import { Maximize2 } from "lucide-react";

import { useT } from "@/app/preferences-store";
import { FlowChart } from "@/flow/FlowChart";
import { FlowDialog } from "@/flow/FlowDialog";
import { FlowView } from "@/flow/FlowView";
import type { FlowGraph, FlowNode } from "@/flow/model";
import { Button } from "@/ui/button";

/**
 * 分派抽屉里的流程图（设计稿 §4.7 入口 4）：图在成员列表上方、限高 40%、可滚；
 * 点节点由抽屉去选中并展开对应的成员行，这里不出检视面板。右上角「放大」开同一
 * 张图的大对话框（帮手全部展开，带检视面板，详情来自 `FlowNode.detail`）。
 */
export function DispatchFlow({
  graph,
  expanded,
  selectedId,
  onSelect,
  onOpen,
  onRetry,
}: {
  graph: FlowGraph;
  /** 放大后用的图（帮手全部单独成节点）。 */
  expanded: FlowGraph;
  selectedId: string | null;
  onSelect: (id: string | null) => void;
  onOpen?: (nodeId: string) => void;
  onRetry?: (node: FlowNode) => void;
}) {
  const t = useT();
  const [open, setOpen] = React.useState(false);
  const openSession = React.useCallback(
    (node: FlowNode) => {
      if (node.nodeId) onOpen?.(node.nodeId);
    },
    [onOpen],
  );
  return (
    <div data-slot="dispatch-flow" className="relative min-w-0">
      <FlowChart
        graph={graph}
        selectedId={selectedId}
        onSelect={onSelect}
        onOpen={openSession}
        label={t("flow.chart")}
        className="max-h-[40dvh] pr-8"
      />
      <Button
        variant="ghost"
        size="icon-xs"
        className="absolute top-0 right-0"
        aria-label={t("flow.expand")}
        data-slot="dispatch-flow-expand"
        onClick={() => setOpen(true)}
      >
        <Maximize2 />
      </Button>
      {open ? (
        <FlowDialog open onOpenChange={setOpen}>
          <FlowView
            bare
            graph={expanded}
            onOpenSession={openSession}
            onRetry={onRetry}
            label={t("flow.chart")}
          />
        </FlowDialog>
      ) : null}
    </div>
  );
}
