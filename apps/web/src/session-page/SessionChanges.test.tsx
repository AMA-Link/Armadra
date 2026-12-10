import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { TimelineItem } from "@armadra/shared";

vi.mock("@/store/canvas-store", () => {
  const state = { workspace: { rootPath: "/repo" } };
  const useCanvasStore = <T,>(selector: (s: typeof state) => T) =>
    selector(state);
  useCanvasStore.getState = () => state;
  return { useCanvasStore };
});
vi.mock("@/files/open-editor", () => ({ openFileInEditor: vi.fn() }));

const feed = vi.hoisted(() => ({
  items: [] as TimelineItem[],
  hasMore: false,
  loadMore: vi.fn(),
}));
vi.mock("@/acp/use-session-feed", () => ({
  useSessionFeed: () => ({
    items: feed.items,
    hasMore: feed.hasMore,
    loadingMore: false,
    loadMore: feed.loadMore,
  }),
}));

import { SessionChangesButton, sessionChanges } from "./SessionChanges";
import { toolItem, turnItem, userItem } from "@/timeline/view/fixtures";

afterEach(() => {
  cleanup();
  feed.items = [];
  feed.hasMore = false;
});

const edit = (turn: number, id: string, path: string, after: string) =>
  toolItem(turn, id, {
    toolKind: "edit",
    content: [{ type: "diff", path, oldText: "a\n", newText: after }],
  });

describe("SessionChangesButton", () => {
  it("没有改动时不出现", () => {
    feed.items = [userItem(1, "hi"), turnItem(1)];
    render(<SessionChangesButton sessionId="s1" />);
    expect(document.querySelector("[data-slot=session-changes]")).toBeNull();
  });

  it("按回合倒序列出改动，累计写在按钮上", () => {
    feed.items = [
      userItem(1, "first"),
      edit(1, "e1", "/repo/a.ts", "b\n"),
      turnItem(1),
      userItem(2, "second"),
      edit(2, "e2", "/repo/b.ts", "c\n"),
      turnItem(2),
    ];
    const summary = sessionChanges(feed.items);
    expect(summary.turns.map((entry) => entry.turn)).toEqual([2, 1]);
    render(<SessionChangesButton sessionId="s1" />);
    const button = screen.getByRole("button", { name: "改动" });
    expect(button.textContent).toContain(`+${summary.additions}`);
    fireEvent.click(button);
    const turns = document.querySelectorAll("[data-slot=session-changes-turn]");
    expect(turns.length).toBe(2);
    expect(turns[0]?.textContent).toContain("second");
    expect(
      document.querySelector("[data-slot=session-changes-more]"),
    ).toBeNull();
  });

  it("还有更早的回合没加载时末尾是「加载更早」", () => {
    feed.items = [
      userItem(1, "x"),
      edit(1, "e1", "/repo/a.ts", "b\n"),
      turnItem(1),
    ];
    feed.hasMore = true;
    render(<SessionChangesButton sessionId="s1" />);
    fireEvent.click(screen.getByRole("button", { name: "改动" }));
    fireEvent.click(screen.getByRole("button", { name: "加载更早" }));
    expect(feed.loadMore).toHaveBeenCalledTimes(1);
  });
});
