import { describe, expect, it } from "vitest";

import { layout, type LayoutEdgeInput } from "./layout";

const n = (...ids: string[]) => ids.map((id) => ({ id }));
const e = (
  from: string,
  to: string,
  kind: LayoutEdgeInput["kind"] = "after",
): LayoutEdgeInput => ({ from, to, kind });

describe("flow layout", () => {
  it("线性：每个节点占一层，从左到右", () => {
    const r = layout(n("a", "b", "c"), [e("a", "b"), e("b", "c")]);
    expect(r.boxes.a!.layer).toBe(0);
    expect(r.boxes.c!.layer).toBe(2);
    expect(r.boxes.a!.x).toBeLessThan(r.boxes.b!.x);
    expect(r.paths).toHaveLength(2);
  });

  it("菱形：并行节点同层，汇合在下一层并只画一个箭头", () => {
    const r = layout(n("a", "b", "c", "d"), [
      e("a", "b"),
      e("a", "c"),
      e("b", "d"),
      e("c", "d"),
    ]);
    expect(r.boxes.b!.layer).toBe(1);
    expect(r.boxes.c!.layer).toBe(1);
    expect(r.boxes.b!.y).not.toBe(r.boxes.c!.y);
    expect(r.arrows.filter((arrow) => arrow.to === "d")).toHaveLength(1);
  });

  it("跨层边穿过中间层的占位，不压节点", () => {
    const r = layout(n("a", "b", "c"), [e("a", "b"), e("b", "c"), e("a", "c")]);
    expect(r.boxes.c!.layer).toBe(2);
    expect(r.paths).toHaveLength(3);
    expect(r.paths.every((path) => path.d.startsWith("M"))).toBe(true);
  });

  it("回边不参与分层，走图下方并加高画布", () => {
    const plain = layout(n("a", "b"), [e("a", "b")]);
    const back = layout(n("a", "b"), [e("a", "b"), e("b", "a", "back")]);
    expect(back.boxes.a!.layer).toBe(0);
    expect(back.boxes.b!.layer).toBe(1);
    expect(back.height).toBeGreaterThan(plain.height);
    expect(back.arrows.some((arrow) => arrow.dir === "up")).toBe(true);
  });

  it("孤立节点放在第 0 层", () => {
    const r = layout(n("a", "b"), []);
    expect(r.boxes.a!.layer).toBe(0);
    expect(r.boxes.b!.layer).toBe(0);
  });

  it("成环的输入丢掉成环的那条而不抛错", () => {
    const r = layout(n("a", "b"), [e("a", "b"), e("b", "a")]);
    expect(r.dropped).toEqual([1]);
    expect(r.boxes.b!.layer).toBe(1);
  });

  it("空图与未知端点", () => {
    expect(layout([], []).width).toBeGreaterThan(0);
    expect(layout(n("a"), [e("a", "zz")]).paths).toHaveLength(0);
  });

  it("紧凑档的节点更小", () => {
    const a = layout(n("a"), []);
    const b = layout(n("a"), [], { compact: true });
    expect(b.boxes.a!.w).toBeLessThan(a.boxes.a!.w);
  });

  it("32 个节点算得快，同输入同输出", () => {
    const nodes = n(...Array.from({ length: 32 }, (_, i) => `s${i}`));
    const edges = Array.from({ length: 31 }, (_, i) => e(`s${i}`, `s${i + 1}`));
    for (let i = 0; i < 28; i += 3) edges.push(e(`s${i}`, `s${i + 3}`));
    const start = performance.now();
    const first = layout(nodes, edges);
    expect(performance.now() - start).toBeLessThan(200);
    expect(layout(nodes, edges)).toEqual(first);
  });
});
