import type { FlowEdge } from "./model";
import type { LayoutResult } from "./layout";

/**
 * 边（设计稿 §4.5）：正交圆角折线 + 合并后的单个箭头。线型（实 / 虚 / 点）是
 * 颜色之外的第二通道；样式在 `styles/flow.css`。整张 SVG 对读屏隐藏，依赖关系
 * 由节点的 `aria-describedby` 以文字给出。
 */
export function FlowEdges({
  edges,
  result,
  labelOf,
}: {
  edges: readonly FlowEdge[];
  result: LayoutResult;
  labelOf: (edge: FlowEdge) => string | null;
}) {
  return (
    <svg
      aria-hidden
      data-slot="flow-edges"
      width={result.width}
      height={result.height}
      className="pointer-events-none absolute inset-0"
    >
      {result.paths.map((path) => {
        const edge = edges[path.edge]!;
        return (
          <path
            key={path.edge}
            className="flow-edge"
            data-kind={edge.kind}
            data-state={edge.state}
            d={path.d}
          />
        );
      })}
      {result.paths.map((path) => {
        const edge = edges[path.edge]!;
        if (edge.kind === "integrate" && edge.state === "failed") {
          const { x, y } = path.mid;
          return (
            <path
              key={`x-${path.edge}`}
              className="flow-edge-cross"
              d={`M${x - 3} ${y - 3} L${x + 3} ${y + 3} M${x + 3} ${y - 3} L${x - 3} ${y + 3}`}
            />
          );
        }
        const text = edge.kind === "back" ? labelOf(edge) : null;
        if (!text) return null;
        const w = Array.from(text).length * 7 + 10;
        return (
          <g key={`l-${path.edge}`}>
            <rect
              className="flow-label-bg"
              x={path.mid.x - w / 2}
              y={path.mid.y - 8}
              width={w}
              height={16}
              rx={4}
            />
            <text
              className="flow-label"
              x={path.mid.x}
              y={path.mid.y}
              textAnchor="middle"
              dominantBaseline="central"
            >
              {text}
            </text>
          </g>
        );
      })}
      {result.arrows.map((arrow) => {
        const edge = edges[arrow.edge]!;
        const points =
          arrow.dir === "right"
            ? `${arrow.x},${arrow.y} ${arrow.x - 6},${arrow.y - 2} ${arrow.x - 6},${arrow.y + 2}`
            : `${arrow.x},${arrow.y} ${arrow.x - 2},${arrow.y + 6} ${arrow.x + 2},${arrow.y + 6}`;
        return (
          <polygon
            key={`a-${arrow.edge}`}
            className="flow-arrow"
            data-kind={edge.kind}
            data-state={edge.state}
            points={points}
          />
        );
      })}
    </svg>
  );
}
