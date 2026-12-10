import { describe, expect, it } from "vitest";

import { globsOverlap, overlapping, ownsRoot } from "./owns";

describe("ownership overlap", () => {
  it("takes the directory before the first wildcard", () => {
    expect(ownsRoot("src/auth/**")).toBe("src/auth");
    expect(ownsRoot("src/au*")).toBe("src");
    expect(ownsRoot("src/auth/login.ts")).toBe("src/auth/login.ts");
    expect(ownsRoot("**/*.ts")).toBe("");
  });

  it("overlaps when one root is a path prefix of the other", () => {
    expect(globsOverlap("src/auth/**", "src/auth/login.ts")).toBe(true);
    expect(globsOverlap("src/auth", "src/auth/**")).toBe(true);
    expect(globsOverlap("src/*.ts", "src/a.ts")).toBe(true);
    expect(globsOverlap("**", "docs/a.md")).toBe(true);
  });

  it("does not overlap across sibling directories", () => {
    expect(globsOverlap("src/a/**", "src/ab/**")).toBe(false);
    expect(globsOverlap("src/auth/**", "src/signup/**")).toBe(false);
    expect(globsOverlap("docs", "docs2")).toBe(false);
  });

  it("lists the writings that collide on both sides", () => {
    expect(
      overlapping(["src/a/**", "docs/**"], ["src/a/x.ts", "tests/**"]),
    ).toEqual({ mine: ["src/a/**"], theirs: ["src/a/x.ts"] });
    expect(overlapping(["a/**"], ["b/**"])).toEqual({ mine: [], theirs: [] });
  });
});
