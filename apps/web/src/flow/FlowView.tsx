import * as React from "react";
import { Maximize2 } from "lucide-react";

import { useT } from "@/app/preferences-store";
import { useCompactLayout } from "@/platform/layout";
import { cn } from "@/lib/cn";
import { Button } from "@/ui/button";
import {
  ResponsiveDialog,
  ResponsiveDialogContent,
  ResponsiveDialogDescription,
  ResponsiveDialogTitle,
} from "@/panels/ResponsiveDialog";
import { FlowChart, type FlowChartProps } from "./FlowChart";
import { FlowDialog } from "./FlowDialog";
import { FlowInspector } from "./FlowInspector";
import { nodeTitle } from "./FlowNodeCard";
import type { FlowGraph, FlowNode } from "./model";

export interface FlowViewProps {
  graph: FlowGraph;
  selectedId?: string | null;
  onSelectedChange?: (id: string | null) => void;
  onOpenSession?: (node: FlowNode) => void;
  onGate?: (node: FlowNode) => void;
  onRetry?: (node: FlowNode) => void;
  maxHeight?: number;
  /** 不出右上角的放大按钮（放大后的那一份）。 */
  bare?: boolean;
  /** 手机上也把检视面板放在图下方，不开底部 Sheet（展示页与嵌入式用）。 */
  inline?: boolean;
  label?: string;
  className?: string;
  chart?: Pick<FlowChartProps, "compact">;
}

/**
 * 图 + 检视面板 + 放大按钮的组合。面板在容器 ≥ 720px 时贴在图右侧，窄时在图
 * 下方，手机上是底部 Sheet。选中状态可受控也可不受控。
 */
export function FlowView({
  graph,
  selectedId: controlled,
  onSelectedChange,
  onOpenSession,
  onGate,
  onRetry,
  maxHeight,
  bare = false,
  inline = false,
  label,
  className,
  chart,
}: FlowViewProps) {
  const t = useT();
  const phone = useCompactLayout() && !inline;
  const [own, setOwn] = React.useState<string | null>(null);
  const selectedId = controlled !== undefined ? controlled : own;
  const select = (id: string | null) => {
    setOwn(id);
    onSelectedChange?.(id);
  };
  const [open, setOpen] = React.useState(false);
  const inspector = React.useRef<HTMLElement>(null);
  const node = graph.nodes.find((item) => item.id === selectedId) ?? null;
  const panel = node ? (
    <FlowInspector
      ref={inspector}
      node={node}
      onClose={() => select(null)}
      onOpenSession={onOpenSession}
      onGate={onGate}
      onRetry={onRetry}
      className="w-full @min-[720px]/flow:w-80 @min-[720px]/flow:shrink-0"
    />
  ) : null;

  return (
    <div
      data-slot="flow-view"
      className={cn("@container/flow relative min-w-0", className)}
    >
      <div className="flex min-w-0 flex-col gap-2 @min-[720px]/flow:flex-row">
        <div className="relative min-w-0 flex-1">
          <FlowChart
            graph={graph}
            selectedId={selectedId}
            onSelect={select}
            onOpen={onOpenSession}
            onFocusInspector={() =>
              window.requestAnimationFrame(() => inspector.current?.focus())
            }
            maxHeight={maxHeight}
            label={label}
            {...chart}
          />
          {!bare ? (
            <Button
              variant="ghost"
              size="icon-xs"
              className="absolute top-1 right-1"
              aria-label={t("flow.expand")}
              onClick={() => setOpen(true)}
            >
              <Maximize2 />
            </Button>
          ) : null}
        </div>
        {phone ? null : panel}
      </div>
      {phone && node ? (
        <ResponsiveDialog open onOpenChange={(next) => !next && select(null)}>
          <ResponsiveDialogContent showCloseButton={false} className="p-3">
            <ResponsiveDialogTitle className="sr-only">
              {nodeTitle(node, t)}
            </ResponsiveDialogTitle>
            <ResponsiveDialogDescription className="sr-only">
              {t("flow.inspector")}
            </ResponsiveDialogDescription>
            {panel}
          </ResponsiveDialogContent>
        </ResponsiveDialog>
      ) : null}
      {!bare ? (
        <FlowDialog open={open} onOpenChange={setOpen}>
          <FlowView
            bare
            graph={graph}
            selectedId={selectedId}
            onSelectedChange={select}
            onOpenSession={onOpenSession}
            onGate={onGate}
            onRetry={onRetry}
            label={label}
          />
        </FlowDialog>
      ) : null}
    </div>
  );
}
