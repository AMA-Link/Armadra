import * as React from "react";

import { useT } from "@/app/preferences-store";
import { cn } from "@/lib/cn";
import { FlowEdges } from "./FlowEdges";
import { FlowNodeCard, nodeTitle } from "./FlowNodeCard";
import { layout } from "./layout";
import type { FlowBadge, FlowEdge, FlowGraph, FlowNode } from "./model";

/** 容器窄于这个宽度用紧凑档（设计稿 §4.3）。 */
export const COMPACT_BELOW = 560;
const MIN_SCALE = 0.7;

function useWidth(ref: React.RefObject<HTMLElement | null>): number | null {
  const [width, setWidth] = React.useState<number | null>(null);
  React.useLayoutEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    setWidth(el.clientWidth);
    const observer = new ResizeObserver(() => setWidth(el.clientWidth));
    observer.observe(el);
    return () => observer.disconnect();
  }, [ref]);
  return width;
}

export interface FlowChartProps {
  graph: FlowGraph;
  /** 选中的节点；不传 `onSelect` 就是只读图（节点仍可聚焦、读出名称）。 */
  selectedId?: string | null;
  onSelect?: (id: string | null) => void;
  /** 双击或 Shift+Enter：打开会话之类的主操作。 */
  onOpen?: (node: FlowNode) => void;
  /** Enter 选中后把焦点移进面板。 */
  onFocusInspector?: () => void;
  /** 强制档位；缺省按容器宽度（< 560px 紧凑）。 */
  compact?: boolean;
  label?: string;
  /** 限高（px），超出纵向滚动。 */
  maxHeight?: number;
  className?: string;
}

/**
 * 流程图（设计稿 §4）：布局是纯函数，边是一张 SVG，节点是绝对定位的真按钮。
 * 内容宽于容器时按宽度等比缩小（下限 0.7），再宽就滚动——滚动即平移。
 * 输入是归一后的图模型，不绑定工作流。
 */
export function FlowChart({
  graph,
  selectedId = null,
  onSelect,
  onOpen,
  onFocusInspector,
  compact: forced,
  label,
  maxHeight,
  className,
}: FlowChartProps) {
  const t = useT();
  const uid = React.useId();
  const frame = React.useRef<HTMLDivElement>(null);
  const width = useWidth(frame);
  const compact = forced ?? (width !== null && width < COMPACT_BELOW);
  const result = React.useMemo(
    () => layout(graph.nodes, graph.edges, { compact }),
    [graph, compact],
  );
  const selectable = onSelect !== undefined;
  const scale =
    width !== null && result.width > width
      ? Math.max(MIN_SCALE, width / result.width)
      : 1;
  const byId = React.useMemo(
    () => new Map(graph.nodes.map((node) => [node.id, node])),
    [graph.nodes],
  );
  const [focusId, setFocusId] = React.useState<string | null>(null);
  const roving =
    (selectedId && byId.has(selectedId) ? selectedId : null) ??
    (focusId && byId.has(focusId) ? focusId : null) ??
    graph.nodes[0]?.id ??
    null;

  const badgeText = React.useCallback(
    (badge: FlowBadge) => t(badge.key, { count: badge.count ?? 0 }),
    [t],
  );
  const labelOf = React.useCallback(
    (edge: FlowEdge) =>
      edge.label ? t(edge.label.key, edge.label.params) : null,
    [t],
  );

  // 依赖关系给读屏：「等待：甲、乙」。
  const waiting = React.useMemo(() => {
    const map = new Map<string, string[]>();
    for (const edge of graph.edges) {
      if (edge.kind === "back" || edge.kind === "helper") continue;
      const upstream = byId.get(edge.from);
      if (!upstream || upstream.tone === "done") continue;
      const list = map.get(edge.to) ?? [];
      list.push(nodeTitle(upstream, t));
      map.set(edge.to, list);
    }
    return map;
  }, [graph.edges, byId, t]);

  const focusNode = (id: string) => {
    setFocusId(id);
    frame.current
      ?.querySelector<HTMLElement>(`[data-flow-node="${CSS.escape(id)}"]`)
      ?.focus();
  };

  const move = (current: string, key: string): string | null => {
    const box = result.boxes[current];
    if (!box) return null;
    if (key === "ArrowRight" || key === "ArrowLeft") {
      const next = graph.edges
        .filter((edge) => edge.kind !== "back" && edge.kind !== "helper")
        .filter((edge) =>
          key === "ArrowRight" ? edge.from === current : edge.to === current,
        )
        .map((edge) => (key === "ArrowRight" ? edge.to : edge.from))
        .filter((id) => result.boxes[id]);
      return next[0] ?? null;
    }
    const column = Object.entries(result.boxes)
      .filter(([, other]) => other.layer === box.layer)
      .sort((a, b) => a[1].y - b[1].y)
      .map(([id]) => id);
    const index = column.indexOf(current);
    return column[index + (key === "ArrowDown" ? 1 : -1)] ?? null;
  };

  const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const target = (event.target as HTMLElement).closest<HTMLElement>(
      "[data-flow-node]",
    );
    const id = target?.dataset.flowNode;
    if (!id) return;
    if (event.key.startsWith("Arrow")) {
      const next = move(id, event.key);
      if (next) {
        event.preventDefault();
        focusNode(next);
      }
    } else if (event.key === "Enter" && event.shiftKey) {
      event.preventDefault();
      const node = byId.get(id);
      if (node) onOpen?.(node);
    } else if (event.key === "Enter" && selectable) {
      event.preventDefault();
      onSelect?.(id);
      onFocusInspector?.();
    } else if (event.key === "Escape" && selectable && selectedId) {
      event.preventDefault();
      onSelect?.(null);
      focusNode(selectedId);
    }
  };

  return (
    <div
      ref={frame}
      role="group"
      aria-label={label ?? t("flow.chart")}
      data-slot="flow-chart"
      data-compact={compact ? "true" : undefined}
      onKeyDown={onKeyDown}
      style={maxHeight ? { maxHeight } : undefined}
      className={cn("min-w-0 overflow-auto overscroll-contain", className)}
    >
      <div
        style={{ width: result.width * scale, height: result.height * scale }}
      >
        <div
          className="relative"
          style={{
            width: result.width,
            height: result.height,
            transform: scale === 1 ? undefined : `scale(${scale})`,
            transformOrigin: "0 0",
          }}
        >
          <FlowEdges edges={graph.edges} result={result} labelOf={labelOf} />
          {graph.nodes.map((node) => {
            const box = result.boxes[node.id];
            if (!box) return null;
            const names = waiting.get(node.id);
            const descId = `${uid}-w-${node.id}`;
            return (
              <React.Fragment key={node.id}>
                <FlowNodeCard
                  node={node}
                  box={box}
                  compact={compact}
                  selected={selectedId === node.id}
                  selectable={selectable}
                  tabIndex={roving === node.id ? 0 : -1}
                  describedBy={names ? descId : undefined}
                  badgeText={badgeText}
                  onSelect={() => {
                    setFocusId(node.id);
                    onSelect?.(node.id);
                  }}
                  onOpen={() => onOpen?.(node)}
                />
                {names ? (
                  <span id={descId} className="sr-only">
                    {t("flow.waitingOn", { names: names.join(", ") })}
                  </span>
                ) : null}
              </React.Fragment>
            );
          })}
        </div>
      </div>
    </div>
  );
}
