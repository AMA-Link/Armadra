import { describe, expect, it } from "vitest";

import { globToRegExp, matchesGlob, normalizeGlob } from "./glob";

describe("ownership globs", () => {
  it("normalizes separators, leading ./ and the trailing slash", () => {
    expect(normalizeGlob("./src\\auth/")).toBe("src/auth");
  });

  it("treats a literal path as a directory prefix", () => {
    expect(matchesGlob("src/auth", "src/auth")).toBe(true);
    expect(matchesGlob("src/auth", "src/auth/login.ts")).toBe(true);
    expect(matchesGlob("src/auth/", "src/auth/login.ts")).toBe(true);
    expect(matchesGlob("src/auth", "src/authz/login.ts")).toBe(false);
  });

  it("* stays in one segment, ** crosses them, ? is one character", () => {
    expect(matchesGlob("src/*.ts", "src/a.ts")).toBe(true);
    expect(matchesGlob("src/*.ts", "src/deep/a.ts")).toBe(false);
    expect(matchesGlob("src/**", "src/deep/er/a.ts")).toBe(true);
    expect(matchesGlob("src/**/a.ts", "src/a.ts")).toBe(true);
    expect(matchesGlob("src/**/a.ts", "src/x/y/a.ts")).toBe(true);
    expect(matchesGlob("a?.ts", "ab.ts")).toBe(true);
    expect(matchesGlob("a?.ts", "a/.ts")).toBe(false);
  });

  it("escapes regular-expression characters in the pattern", () => {
    expect(globToRegExp("a+b(1).ts").test("a+b(1).ts")).toBe(true);
    expect(matchesGlob("a.ts*", "axts")).toBe(false);
  });

  it("an empty pattern matches nothing", () => {
    expect(matchesGlob("", "a")).toBe(false);
  });
});
