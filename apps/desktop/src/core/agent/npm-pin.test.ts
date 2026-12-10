import { AGENT_CATALOG, npmPackageName, npmPinProblem } from "@armadra/shared";
import { describe, expect, it } from "vitest";

describe("目录家 npm 条目固定精确版本", () => {
  it("@1.2.3 通过（含范围包、预发布、构建后缀）", () => {
    for (const ok of [
      "demo@1.2.3",
      "@scope/demo@1.2.3",
      "demo@1.2.3-beta.1",
      "demo@1.2.3+build.5",
    ]) {
      expect(npmPinProblem(ok), ok).toBeNull();
    }
  });

  it("无版本、@latest、范围、tag 被拒，给 snake_case 原因码", () => {
    expect(npmPinProblem("demo")).toBe("npm_version_missing");
    expect(npmPinProblem("@scope/demo")).toBe("npm_version_missing");
    expect(npmPinProblem("demo@")).toBe("npm_version_missing");
    for (const bad of [
      "demo@latest",
      "demo@^1.2.0",
      "demo@~1.2.0",
      "demo@1.x",
      "demo@>=1.0.0",
      "demo@next",
    ]) {
      expect(npmPinProblem(bad), bad).toBe("npm_version_not_exact");
    }
    for (const bad of [
      "",
      "@1.2.3",
      "../x@1.2.3",
      "https://x/a.tgz@1.2.3",
      "a b@1.2.3",
    ]) {
      expect(npmPinProblem(bad), bad).toBe("npm_package_invalid");
    }
  });

  it("npmPackageName 去掉版本段，保留范围", () => {
    expect(npmPackageName("@scope/demo@1.2.3")).toBe("@scope/demo");
    expect(npmPackageName("demo@1.2.3")).toBe("demo");
  });

  it("目录守卫：表里每个 npm 来源都固定了精确版本", () => {
    for (const entry of AGENT_CATALOG) {
      for (const source of entry.install) {
        if (source.kind === "npm") {
          expect(npmPinProblem(source.package), entry.id).toBeNull();
        }
      }
    }
  });
});
