import { describe, expect, it } from "vitest";

import { workerBriefHead } from "./worker-brief";

const base = {
  supervisorName: "Lead",
  supervisorId: "node-1",
  taskId: "t1",
  task: "do it",
};

describe("the worker brief", () => {
  it("is unchanged when no delivery lines are given", () => {
    const plain = workerBriefHead(base);
    expect(workerBriefHead({ ...base, delivery: [] })).toBe(plain);
    expect(plain).not.toContain("You own");
  });

  it("puts the delivery lines between the question line and the report line", () => {
    const head = workerBriefHead({
      ...base,
      delivery: [
        "You own: src/a/**.",
        "Done means: all changes committed and the worktree clean. Commit first, then report.",
      ],
    });
    const lines = head.split("\n");
    const ask = lines.findIndex((line) => line.includes("canvas ask"));
    const report = lines.findIndex((line) => line.startsWith("Report with"));
    expect(lines.slice(ask + 1, report)).toEqual([
      "You own: src/a/**.",
      "Done means: all changes committed and the worktree clean. Commit first, then report.",
    ]);
  });
});
