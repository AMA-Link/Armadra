// @vitest-environment jsdom
import { useRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "@testing-library/react";
import type { CanvasNode } from "@armadra/shared";
import { createBoard, type DomBoard } from "@armadra/board/dom";
import type { Entity } from "@armadra/board/core";

import { edgeEntity, edgeKinds } from "./edge-model";
import { useEdgePointer, type EdgePointer } from "./use-edge-pointer";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function mountEdgePointer(board: DomBoard<CanvasNode>) {
  let pointer: EdgePointer | null = null;
  let stageElement: HTMLDivElement | null = null;
  function Probe() {
    const ref = useRef<HTMLDivElement | null>(null);
    pointer = useEdgePointer(board, ref);
    return (
      <div
        ref={(el) => {
          ref.current = el;
          stageElement = el;
        }}
        data-board-stage=""
      />
    );
  }
  const view = render(<Probe />);
  return {
    get pointer(): EdgePointer {
      return pointer!;
    },
    get stage(): HTMLDivElement {
      return stageElement!;
    },
    unmount: view.unmount,
  };
}

describe("useEdgePointer：空连线短路", () => {
  it("无连线时 edgeAt 直接返回 null，不调用 getBoundingClientRect；加连线后恢复命中检测", () => {
    const board = createBoard<CanvasNode>({ kinds: edgeKinds() });
    board.scene.transact((draft) => {
      draft.set({
        id: "a",
        kind: "terminal",
        x: 0,
        y: 0,
        w: 200,
        h: 100,
        z: 1,
        data: { type: "terminal" } as unknown as CanvasNode,
      } as Entity<CanvasNode>);
      draft.set({
        id: "b",
        kind: "terminal",
        x: 500,
        y: 0,
        w: 200,
        h: 100,
        z: 1,
        data: { type: "terminal" } as unknown as CanvasNode,
      } as Entity<CanvasNode>);
    });

    const mounted = mountEdgePointer(board);
    const rectSpy = vi.spyOn(mounted.stage, "getBoundingClientRect");

    // 空连线画布：连续调用 edgeAt 不触发布局读取。
    expect(mounted.pointer.edgeAt(100, 50)).toBeNull();
    expect(mounted.pointer.edgeAt(250, 50)).toBeNull();
    expect(rectSpy).not.toHaveBeenCalled();

    // 添加一条连线后不再短路，正常读取舞台矩形。
    board.scene.transact((draft) => {
      draft.set(
        edgeEntity({
          id: "e1",
          type: "link",
          source: "a",
          target: "b",
          data: {},
        }),
      );
    });
    mounted.pointer.edgeAt(300, 50);
    expect(rectSpy).toHaveBeenCalledTimes(1);
  });
});
