import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

vi.mock("@/store/canvas-store", () => {
  const state = { workspace: { rootPath: "/repo" } };
  const useCanvasStore = <T,>(selector: (s: typeof state) => T) =>
    selector(state);
  useCanvasStore.getState = () => state;
  return { useCanvasStore };
});
vi.mock("@/files/open-editor", () => ({ openFileInEditor: vi.fn() }));

import { ChangesSummary } from "./ChangesSummary";
import { turnChanges } from "./changes";
import { toolItem } from "./fixtures";

afterEach(cleanup);

const edit = (id: string, path: string, before: string, after: string) =>
  toolItem(1, id, {
    toolKind: "edit",
    content: [{ type: "diff", path, oldText: before, newText: after }],
  });

const changes = turnChanges([
  edit("1", "/repo/x/index.ts", "a\n", "b\n"),
  edit("2", "/repo/y/index.ts", "a\n", "b\nc\n"),
  edit("3", "/repo/z.ts", "a\n", "b\n"),
]);

describe("ChangesSummary", () => {
  it("折叠时只有头部：文件数与合计；点开列出文件行，同名文件补上一级目录", () => {
    render(<ChangesSummary changes={changes!} defaultOpen={false} />);
    const card = document.querySelector("[data-slot=turn-changes]");
    expect(card?.getAttribute("data-state")).toBe("closed");
    expect(card?.textContent).toContain("3 个文件");
    expect(card?.querySelector("[data-slot=diff-counts]")).not.toBeNull();
    fireEvent.click(screen.getAllByRole("button")[0] as HTMLElement);
    const rows = [...document.querySelectorAll("[data-slot=changes-file]")];
    expect(
      rows.map((row) => row.querySelector("[title]")?.textContent),
    ).toEqual(["x/index.ts", "y/index.ts", "z.ts"]);
    expect(rows[0]?.querySelector("[title]")?.getAttribute("title")).toBe(
      "/repo/x/index.ts",
    );
  });

  it("点一行在行下展开这个文件的差异", () => {
    render(<ChangesSummary changes={changes!} defaultOpen />);
    expect(document.querySelector("[data-slot=acp-diff]")).toBeNull();
    const trigger = document.querySelector(
      "[data-slot=changes-file] button",
    ) as HTMLElement;
    fireEvent.click(trigger);
    expect(document.querySelectorAll("[data-slot=acp-diff]").length).toBe(1);
  });
});
