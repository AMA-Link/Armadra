import type { FlowEdgeKind } from "./model";

/**
 * 分层布局（设计稿 §4.3）：纯函数，不碰 DOM。最长路径分层、跨层边补占位、
 * 中位数排序、从左到右放置，边是带圆角的正交折线。同一份输入永远得到同一份
 * 输出（并列时保持输入顺序）。
 */

export interface LayoutOptions {
  compact?: boolean;
}

export interface LayoutNodeInput {
  id: string;
}

export interface LayoutEdgeInput {
  from: string;
  to: string;
  kind: FlowEdgeKind;
}

export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
  layer: number;
}

export interface LayoutPath {
  /** 输入边的下标。 */
  edge: number;
  d: string;
  /** 路径中点，放边上的图标与标签。 */
  mid: { x: number; y: number };
}

export interface LayoutArrow {
  /** 箭头指向的节点。 */
  to: string;
  /** 取颜色用的输入边下标（汇入同一目标的边合并成一个箭头，取第一条）。 */
  edge: number;
  x: number;
  y: number;
  dir: "right" | "up";
}

export interface LayoutResult {
  boxes: Record<string, Box>;
  paths: LayoutPath[];
  arrows: LayoutArrow[];
  width: number;
  height: number;
  /** 成环而被丢掉的输入边下标。 */
  dropped: number[];
}

export interface LayoutMetrics {
  nodeW: number;
  nodeH: number;
  gapX: number;
  gapY: number;
  pad: number;
}

export const METRICS: Record<"regular" | "compact", LayoutMetrics> = {
  regular: { nodeW: 208, nodeH: 64, gapX: 48, gapY: 12, pad: 16 },
  compact: { nodeW: 152, nodeH: 48, gapX: 32, gapY: 8, pad: 12 },
};

const DUMMY_H = 12;
const LANE = 6;
const RADIUS = 8;
const BACK_BASE = 16;
const BACK_STEP = 10;
const ARROW = 5;

interface Slot {
  /** 真实节点 id，或占位 `~edge:层`。 */
  id: string;
  dummy: boolean;
  layer: number;
  x: number;
  y: number;
  w: number;
  h: number;
}

interface Pt {
  x: number;
  y: number;
}

/** 折线转圆角路径：每个拐角倒 `r`（受两侧线段长度限制）。 */
function rounded(points: Pt[], r: number): string {
  const pts: Pt[] = [];
  for (const p of points) {
    const last = pts[pts.length - 1];
    if (!last || last.x !== p.x || last.y !== p.y) pts.push(p);
  }
  // 去掉共线的中间点。
  const clean: Pt[] = [];
  for (const p of pts) {
    while (clean.length >= 2) {
      const a = clean[clean.length - 2]!;
      const b = clean[clean.length - 1]!;
      const collinear =
        (a.x === b.x && b.x === p.x) || (a.y === b.y && b.y === p.y);
      if (!collinear) break;
      clean.pop();
    }
    clean.push(p);
  }
  if (clean.length === 0) return "";
  let d = `M${clean[0]!.x} ${clean[0]!.y}`;
  for (let i = 1; i < clean.length; i++) {
    const prev = clean[i - 1]!;
    const cur = clean[i]!;
    const next = clean[i + 1];
    if (!next) {
      d += ` L${cur.x} ${cur.y}`;
      break;
    }
    const inLen = Math.abs(cur.x - prev.x) + Math.abs(cur.y - prev.y);
    const outLen = Math.abs(next.x - cur.x) + Math.abs(next.y - cur.y);
    const k = Math.min(r, inLen / 2, outLen / 2);
    const sx = Math.sign(cur.x - prev.x);
    const sy = Math.sign(cur.y - prev.y);
    const ex = Math.sign(next.x - cur.x);
    const ey = Math.sign(next.y - cur.y);
    d += ` L${cur.x - sx * k} ${cur.y - sy * k}`;
    d += ` Q${cur.x} ${cur.y} ${cur.x + ex * k} ${cur.y + ey * k}`;
  }
  return d;
}

export function layout(
  nodes: readonly LayoutNodeInput[],
  edges: readonly LayoutEdgeInput[],
  options: LayoutOptions = {},
): LayoutResult {
  const m = METRICS[options.compact ? "compact" : "regular"];
  const ids = nodes.map((node) => node.id);
  const known = new Set(ids);

  // 1. 去回边与无效边；成环的前向边按输入顺序丢掉后来的那条。
  const dropped: number[] = [];
  const forward: number[] = [];
  const succ = new Map<string, string[]>(ids.map((id) => [id, []]));
  const reaches = (from: string, to: string): boolean => {
    const seen = new Set<string>();
    const stack = [from];
    while (stack.length > 0) {
      const id = stack.pop()!;
      if (id === to) return true;
      if (seen.has(id)) continue;
      seen.add(id);
      for (const next of succ.get(id) ?? []) stack.push(next);
    }
    return false;
  };
  edges.forEach((edge, index) => {
    if (edge.kind === "back") return;
    if (!known.has(edge.from) || !known.has(edge.to)) return;
    if (edge.from === edge.to || reaches(edge.to, edge.from)) {
      dropped.push(index);
      return;
    }
    succ.get(edge.from)!.push(edge.to);
    forward.push(index);
  });

  // 2. 最长路径分层。
  const preds = new Map<string, string[]>(ids.map((id) => [id, []]));
  for (const index of forward) {
    const edge = edges[index]!;
    preds.get(edge.to)!.push(edge.from);
  }
  const layerOf = new Map<string, number>();
  const layerFor = (id: string): number => {
    const known = layerOf.get(id);
    if (known !== undefined) return known;
    const value =
      Math.max(-1, ...(preds.get(id) ?? []).map((from) => layerFor(from))) + 1;
    layerOf.set(id, value);
    return value;
  };
  ids.forEach(layerFor);
  const layerCount = ids.length === 0 ? 0 : Math.max(...layerOf.values()) + 1;

  // 3. 跨层边补占位。chain[index] = 从源到目标依次经过的 slot id。
  const slots = new Map<string, Slot>();
  const columns: string[][] = Array.from({ length: layerCount }, () => []);
  for (const id of ids) {
    const layer = layerOf.get(id)!;
    slots.set(id, {
      id,
      dummy: false,
      layer,
      x: 0,
      y: 0,
      w: m.nodeW,
      h: m.nodeH,
    });
    columns[layer]!.push(id);
  }
  const chain = new Map<number, string[]>();
  for (const index of forward) {
    const edge = edges[index]!;
    const a = layerOf.get(edge.from)!;
    const b = layerOf.get(edge.to)!;
    const path = [edge.from];
    for (let layer = a + 1; layer < b; layer++) {
      const id = `~${index}:${layer}`;
      slots.set(id, {
        id,
        dummy: true,
        layer,
        x: 0,
        y: 0,
        w: m.nodeW,
        h: DUMMY_H,
      });
      columns[layer]!.push(id);
      path.push(id);
    }
    path.push(edge.to);
    chain.set(index, path);
  }
  // 相邻 slot 之间的连接，用来排序。
  const up = new Map<string, string[]>();
  const down = new Map<string, string[]>();
  for (const id of slots.keys()) {
    up.set(id, []);
    down.set(id, []);
  }
  for (const path of chain.values()) {
    for (let i = 0; i + 1 < path.length; i++) {
      down.get(path[i]!)!.push(path[i + 1]!);
      up.get(path[i + 1]!)!.push(path[i]!);
    }
  }

  // 4. 层内排序：中位数两遍。并列保持当前顺序（Array.sort 稳定）。
  const position = new Map<string, number>();
  const reindex = () =>
    columns.forEach((column) =>
      column.forEach((id, index) => position.set(id, index)),
    );
  reindex();
  const sweep = (
    neighbors: Map<string, string[]>,
    from: number,
    to: number,
  ) => {
    const step = from <= to ? 1 : -1;
    for (let layer = from; layer !== to + step; layer += step) {
      const column = columns[layer]!;
      const key = new Map<string, number>();
      for (const id of column) {
        const around = neighbors
          .get(id)!
          .map((other) => position.get(other)!)
          .sort((x, y) => x - y);
        if (around.length === 0) {
          key.set(id, position.get(id)!);
        } else {
          const mid = around.length >> 1;
          key.set(
            id,
            around.length % 2 === 1
              ? around[mid]!
              : (around[mid - 1]! + around[mid]!) / 2,
          );
        }
      }
      column.sort((x, y) => key.get(x)! - key.get(y)!);
      column.forEach((id, index) => position.set(id, index));
    }
  };
  if (layerCount > 1) {
    sweep(up, 1, layerCount - 1);
    sweep(down, layerCount - 2, 0);
  }

  // 5. 坐标：层是列，列内垂直居中。
  const colHeights = columns.map(
    (column) =>
      column.reduce((sum, id) => sum + slots.get(id)!.h, 0) +
      Math.max(0, column.length - 1) * m.gapY,
  );
  const maxH = Math.max(0, ...colHeights);
  columns.forEach((column, layer) => {
    let y = m.pad + (maxH - colHeights[layer]!) / 2;
    for (const id of column) {
      const slot = slots.get(id)!;
      slot.x = m.pad + layer * (m.nodeW + m.gapX);
      slot.y = y;
      y += slot.h + m.gapY;
    }
  });
  const cy = (id: string) => slots.get(id)!.y + slots.get(id)!.h / 2;

  // 6. 边：同一通道里按目标位置各占一条车道；汇入同一目标的边共用最后一条。
  type Seg = { edge: number; from: string; to: string; key: string };
  const channels = new Map<number, Seg[]>();
  for (const [edge, path] of chain) {
    const target = edges[edge]!.to;
    for (let i = 0; i + 1 < path.length; i++) {
      const to = path[i + 1]!;
      const layer = slots.get(path[i]!)!.layer;
      const key = i + 2 === path.length ? `t:${target}` : `e:${edge}`;
      const list = channels.get(layer) ?? [];
      list.push({ edge, from: path[i]!, to, key });
      channels.set(layer, list);
    }
  }
  const laneX = new Map<string, number>();
  for (const [layer, segs] of channels) {
    const keys = [...new Set(segs.map((seg) => seg.key))].sort((a, b) => {
      const ya = Math.min(
        ...segs.filter((s) => s.key === a).map((s) => cy(s.to)),
      );
      const yb = Math.min(
        ...segs.filter((s) => s.key === b).map((s) => cy(s.to)),
      );
      return ya - yb;
    });
    const spacing =
      keys.length > 1
        ? Math.min(LANE, (m.gapX - 2 * RADIUS) / (keys.length - 1))
        : 0;
    const base = m.pad + layer * (m.nodeW + m.gapX) + m.nodeW + m.gapX / 2;
    keys.forEach((key, index) => {
      laneX.set(
        `${layer}:${key}`,
        base + (index - (keys.length - 1) / 2) * spacing,
      );
    });
  }

  const paths: LayoutPath[] = [];
  const arrows: LayoutArrow[] = [];
  const arrowed = new Set<string>();
  for (const index of forward) {
    const edge = edges[index]!;
    const path = chain.get(index)!;
    const withArrow = edge.kind !== "helper";
    const points: Pt[] = [];
    for (let i = 0; i + 1 < path.length; i++) {
      const a = slots.get(path[i]!)!;
      const b = slots.get(path[i + 1]!)!;
      const key = i + 2 === path.length ? `t:${edge.to}` : `e:${index}`;
      const lx = laneX.get(`${a.layer}:${key}`)!;
      points.push({ x: a.x + a.w, y: cy(a.id) });
      points.push({ x: lx, y: cy(a.id) });
      points.push({ x: lx, y: cy(b.id) });
      points.push({ x: b.x, y: cy(b.id) });
      if (b.dummy) points.push({ x: b.x + b.w, y: cy(b.id) });
    }
    const last = points[points.length - 1]!;
    if (withArrow) last.x -= ARROW;
    if (withArrow && !arrowed.has(edge.to)) {
      arrowed.add(edge.to);
      arrows.push({
        to: edge.to,
        edge: index,
        x: last.x + ARROW,
        y: last.y,
        dir: "right",
      });
    }
    const mid = points[Math.floor(points.length / 2)]!;
    paths.push({
      edge: index,
      d: rounded(points, RADIUS),
      mid: { x: mid.x, y: mid.y },
    });
  }

  // 7. 回边走图下方的车道。
  let bottom = 0;
  for (const slot of slots.values()) {
    if (!slot.dummy) bottom = Math.max(bottom, slot.y + slot.h);
  }
  const backs = edges
    .map((edge, index) => ({ edge, index }))
    .filter(
      ({ edge }) =>
        edge.kind === "back" && known.has(edge.from) && known.has(edge.to),
    );
  const fromCount = new Map<string, number>();
  const toCount = new Map<string, number>();
  for (const { edge } of backs) {
    fromCount.set(edge.from, (fromCount.get(edge.from) ?? 0) + 1);
    toCount.set(edge.to, (toCount.get(edge.to) ?? 0) + 1);
  }
  const fromSeen = new Map<string, number>();
  const toSeen = new Map<string, number>();
  backs.forEach(({ edge, index }, lane) => {
    const a = slots.get(edge.from)!;
    const b = slots.get(edge.to)!;
    const fi = fromSeen.get(edge.from) ?? 0;
    const ti = toSeen.get(edge.to) ?? 0;
    fromSeen.set(edge.from, fi + 1);
    toSeen.set(edge.to, ti + 1);
    const ax = a.x + a.w / 2 + (fi - (fromCount.get(edge.from)! - 1) / 2) * 8;
    const bx = b.x + b.w / 2 + (ti - (toCount.get(edge.to)! - 1) / 2) * 8;
    const ly = bottom + BACK_BASE + lane * BACK_STEP;
    paths.push({
      edge: index,
      d: rounded(
        [
          { x: ax, y: a.y + a.h },
          { x: ax, y: ly },
          { x: bx, y: ly },
          { x: bx, y: b.y + b.h + ARROW },
        ],
        RADIUS,
      ),
      mid: { x: (ax + bx) / 2, y: ly },
    });
    arrows.push({ to: edge.to, edge: index, x: bx, y: b.y + b.h, dir: "up" });
  });
  const backHeight =
    backs.length > 0 ? BACK_BASE + backs.length * BACK_STEP : 0;

  const boxes: Record<string, Box> = {};
  for (const id of ids) {
    const slot = slots.get(id)!;
    boxes[id] = {
      x: slot.x,
      y: slot.y,
      w: slot.w,
      h: slot.h,
      layer: slot.layer,
    };
  }
  const width =
    layerCount === 0
      ? 2 * m.pad
      : 2 * m.pad + layerCount * m.nodeW + (layerCount - 1) * m.gapX;
  const height = 2 * m.pad + maxH + backHeight;
  return { boxes, paths, arrows, width, height, dropped };
}
