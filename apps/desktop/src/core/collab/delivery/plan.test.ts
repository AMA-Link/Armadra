import { describe, expect, it } from "vitest";

import { Args } from "../refusals";

import { NO_EXPECT } from "./expect";
import {
  accessFromMode,
  buildExpect,
  decideWorktree,
  effectiveExpect,
  hasExpectation,
  ownsOverlapWarnings,
  readWorktreeDeclaration,
} from "./plan";

const check = (raw: string): string => raw;
const base = {
  declared: undefined,
  differentCwd: false,
  resume: false,
  access: "write" as const,
  implicitAuto: true,
};

describe("worktree decision table", () => {
  it("an explicit name or path wins over everything", () => {
    expect(
      decideWorktree({
        ...base,
        declared: { kind: "spec", spec: "fix" },
        access: "read",
        resume: true,
      }),
    ).toEqual({ kind: "spec", spec: "fix" });
  });

  it("explicit none and explicit auto beat the defaults", () => {
    expect(decideWorktree({ ...base, declared: { kind: "none" } })).toEqual({
      kind: "none",
    });
    expect(
      decideWorktree({
        ...base,
        declared: { kind: "auto" },
        access: "read",
        differentCwd: true,
        implicitAuto: false,
      }),
    ).toEqual({ kind: "auto" });
  });

  it("a different cwd or a resume stays in place", () => {
    expect(decideWorktree({ ...base, differentCwd: true })).toEqual({
      kind: "none",
    });
    expect(decideWorktree({ ...base, resume: true })).toEqual({ kind: "none" });
  });

  it("read-only members get none", () => {
    expect(decideWorktree({ ...base, access: "read" })).toEqual({
      kind: "none",
    });
  });

  it("writers get one only where the dispatch says so", () => {
    expect(decideWorktree(base)).toEqual({ kind: "auto" });
    expect(decideWorktree({ ...base, implicitAuto: false })).toEqual({
      kind: "none",
    });
  });
});

describe("worktree declaration", () => {
  it("reads names, auto and none, and --no-worktree", () => {
    expect(readWorktreeDeclaration(new Args({}), check)).toBeUndefined();
    expect(
      readWorktreeDeclaration(new Args({ worktree: "fix" }), check),
    ).toEqual({ kind: "spec", spec: "fix" });
    expect(
      readWorktreeDeclaration(new Args({ worktree: "auto" }), check),
    ).toEqual({ kind: "auto" });
    expect(
      readWorktreeDeclaration(new Args({ worktree: "none" }), check),
    ).toEqual({ kind: "none" });
    expect(
      readWorktreeDeclaration(new Args({ "no-worktree": true }), check),
    ).toEqual({ kind: "none" });
  });

  it("refuses a name together with --no-worktree", () => {
    expect(() =>
      readWorktreeDeclaration(
        new Args({ worktree: "fix", "no-worktree": true }),
        check,
      ),
    ).toThrow();
  });
});

describe("access and expectations", () => {
  it("plan is read-only, everything else writes", () => {
    expect(accessFromMode("plan")).toBe("read");
    expect(accessFromMode("auto-edit")).toBe("write");
    expect(accessFromMode(undefined)).toBe("write");
  });

  it("members in their own worktree default to commit; none turns it off", () => {
    expect(effectiveExpect(NO_EXPECT, true).commit).toBe(true);
    expect(effectiveExpect(NO_EXPECT, false).commit).toBe(false);
    const noteOnly = { ...NO_EXPECT, note: true, given: true };
    expect(effectiveExpect(noteOnly, true)).toEqual({
      commit: false,
      files: [],
      note: true,
    });
    const none = { ...NO_EXPECT, none: true, given: true };
    expect(effectiveExpect(none, true)).toEqual({
      commit: false,
      files: [],
      note: false,
    });
    expect(hasExpectation(effectiveExpect(none, true))).toBe(false);
  });

  it("builds the stored record", () => {
    const record = buildExpect({
      expect: { commit: true, files: [], note: false },
      owns: ["a/**"],
      access: "write",
      cwd: "/w",
      baseline: "b".repeat(40),
      branch: "armadra/x",
      worktree: {
        relative: ".worktrees/x",
        own: true,
        carried: false,
        carryReason: "CLEAN",
      },
    });
    expect(record.worktree).toEqual({
      relative: ".worktrees/x",
      own: true,
      carried: false,
      carryReason: "CLEAN",
    });
    expect(
      buildExpect({
        expect: { commit: false, files: [], note: false },
        owns: [],
        access: "read",
        cwd: null,
        baseline: null,
        branch: null,
        worktree: null,
      }).worktree,
    ).toBeNull();
  });
});

describe("ownership warnings", () => {
  it("one warning per overlapping member, none for disjoint ones", () => {
    expect(
      ownsOverlapWarnings(
        ["src/a/**"],
        [
          { item: "x", owns: ["src/a/b.ts"] },
          { item: "y", owns: ["docs/**"] },
        ],
      ),
    ).toEqual([
      {
        code: "owns_overlap",
        with: "x",
        mine: ["src/a/**"],
        theirs: ["src/a/b.ts"],
      },
    ]);
    expect(ownsOverlapWarnings([], [{ item: "x", owns: ["a"] }])).toEqual([]);
  });
});
