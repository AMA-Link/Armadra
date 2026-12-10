import { describe, expect, it } from "vitest";
import { workerBriefHead } from "./worker-brief";

const base = {
  supervisorName: "lead",
  supervisorId: "n1",
  task: "do it",
};

describe("worker brief helper lines (契约 §140)", () => {
  it("keeps the off head byte for byte", () => {
    const plain = workerBriefHead(base);
    expect(workerBriefHead({ ...base, helpers: "off" })).toBe(plain);
    expect(plain.split("\n")[1]).toBe(
      "Do this task yourself; do not dispatch further agents.",
    );
  });

  it("offers verifiers, or verifiers and writers, in the second line", () => {
    const verifier = workerBriefHead({ ...base, helpers: "verifier" });
    expect(verifier).toContain("add up to 3 read-only helpers");
    expect(verifier).toContain("--helper verifier");
    const any = workerBriefHead({ ...base, helpers: "any" });
    expect(any).toContain("`--helper writer` works in its own worktree");
    expect(any).not.toContain("do not dispatch further agents");
  });

  it("tells a helper whom it reports to, and a verifier not to fix", () => {
    const head = workerBriefHead({
      ...base,
      helpers: "any",
      helperRole: "verifier",
    });
    expect(head).toContain("You are a helper of lead; report to it");
    expect(head).toContain("Report findings only; do not fix.");
    expect(head).toContain("do not dispatch further agents");
    const writer = workerBriefHead({ ...base, helperRole: "writer" });
    expect(writer).not.toContain("do not fix");
  });
});
