import { describe, expect, it } from "vitest";

import { Args, Refused } from "../refusals";

import {
  MAX_EXPECT_FILES,
  MAX_OWNS,
  parseAccess,
  parseExpect,
  parseExpectValues,
  parseOwns,
} from "./expect";

function refusal(run: () => unknown): Refused {
  try {
    run();
  } catch (error) {
    if (error instanceof Refused) return error;
    throw error;
  }
  throw new Error("expected a refusal");
}

describe("--expect", () => {
  it("parses commit, note and files, repeated or comma-joined", () => {
    expect(parseExpectValues(["commit", "files=a.md,b/c.md", "note"])).toEqual({
      commit: true,
      files: ["a.md", "b/c.md"],
      note: true,
      none: false,
      given: true,
    });
    expect(parseExpectValues(["commit,note"])).toMatchObject({
      commit: true,
      note: true,
    });
    expect(
      parseExpect(new Args({ expect: ["files=a.md", "files=a.md,b.md"] }))
        .files,
    ).toEqual(["a.md", "b.md"]);
  });

  it("says nothing was given when nothing was", () => {
    expect(parseExpect(new Args({}))).toMatchObject({
      commit: false,
      given: false,
      none: false,
    });
  });

  it("none drops the defaults and stands alone", () => {
    expect(parseExpectValues(["none"])).toMatchObject({
      none: true,
      commit: false,
      given: true,
    });
    expect(refusal(() => parseExpectValues(["none", "commit"])).code).toBe(
      "EXPECT_INVALID",
    );
  });

  it("refuses unknown items, escaping and absolute paths, and too many files", () => {
    for (const bad of [
      ["tests"],
      ["files=../x"],
      ["files=a/../../x"],
      ["files=/etc/passwd"],
      ["files=C:/x"],
      [`files=${"a".repeat(301)}`],
    ]) {
      const error = refusal(() => parseExpectValues(bad));
      expect(error.status).toBe(400);
      expect(error.code).toBe("EXPECT_INVALID");
    }
    const many = Array.from(
      { length: MAX_EXPECT_FILES + 1 },
      (_, i) => `f${i}`,
    );
    expect(
      refusal(() => parseExpectValues([`files=${many.join(",")}`])).code,
    ).toBe("EXPECT_INVALID");
  });
});

describe("--owns and --access", () => {
  it("collects globs, deduplicated", () => {
    expect(
      parseOwns(new Args({ owns: ["src/a/**,docs", "docs", "./x/"] })),
    ).toEqual(["src/a/**", "docs", "x"]);
  });

  it("refuses escaping, absolute, long and too many", () => {
    for (const bad of ["../x", "/abs", "a/../b", "a".repeat(201)]) {
      expect(refusal(() => parseOwns(new Args({ owns: bad }))).code).toBe(
        "OWNS_INVALID",
      );
    }
    const many = Array.from({ length: MAX_OWNS + 1 }, (_, i) => `d${i}`);
    expect(
      refusal(() => parseOwns(new Args({ owns: many.join(",") }))).code,
    ).toBe("OWNS_INVALID");
  });

  it("access is write or read", () => {
    expect(parseAccess(undefined)).toBeUndefined();
    expect(parseAccess("read")).toBe("read");
    expect(() => parseAccess("rw")).toThrow();
  });
});
