import { describe, expect, it } from "vitest";

import { deliveryBriefLines } from "./brief";

const expectation = {
  commit: false,
  files: [],
  note: false,
  owns: [],
  access: "write" as const,
  cwd: null,
  baseline: null,
  branch: null,
  worktree: null,
};

describe("delivery lines in the worker brief", () => {
  it("adds nothing when nothing was declared", () => {
    expect(deliveryBriefLines({ expect: expectation, othersOwn: [] })).toEqual(
      [],
    );
  });

  it("states what the member owns, must not touch, where to work and what done is", () => {
    expect(
      deliveryBriefLines({
        expect: {
          ...expectation,
          commit: true,
          files: ["a.md", "b.md"],
          note: true,
          owns: ["src/a/**"],
          branch: "armadra/x",
          worktree: { relative: ".worktrees/x", own: true, carried: true },
        },
        othersOwn: ["src/b/**", "docs"],
      }),
    ).toEqual([
      "You own: src/a/**.",
      "Do not touch: src/b/**, docs.",
      "Work in .worktrees/x on branch armadra/x; it already contains the dispatcher's uncommitted changes.",
      "Done means: all changes committed and the worktree clean; these files exist: a.md, b.md; the report explains what you did. Commit first, then report.",
    ]);
  });

  it("does not claim carried changes for a clean dispatch", () => {
    expect(
      deliveryBriefLines({
        expect: {
          ...expectation,
          branch: "armadra/x",
          worktree: { relative: ".worktrees/x", own: true, carried: false },
        },
        othersOwn: [],
      }),
    ).toEqual(["Work in .worktrees/x on branch armadra/x."]);
  });
});
