import { existsSync, lstatSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { tempDir } from "../testing/temp-dir";
import {
  UnsafeArchiveError,
  extractArchive,
  safeEntryPath,
  safeLinkTarget,
} from "./archive-extract";
import { type KitEntry, tarGz, zip } from "./archive-test-kit";

const onUnix = process.platform !== "win32";

async function extract(
  format: "tar.gz" | "zip",
  entries: KitEntry[],
  options = {},
): Promise<string> {
  const dir = tempDir("armadra-extract-");
  const file = join(dir, `a.${format}`);
  writeFileSync(file, format === "zip" ? zip(entries) : tarGz(entries));
  const out = join(dir, "out");
  await extractArchive(file, format, out, options);
  return out;
}

describe.each(["tar.gz", "zip"] as const)("解包 %s", (format) => {
  it("解出目录、普通文件与可执行位", async () => {
    const out = await extract(format, [
      { name: "pkg", kind: "dir" },
      { name: "pkg/bin/tool", content: "#!/bin/sh\n", mode: 0o755 },
      { name: "pkg/readme.txt", content: "hi" },
    ]);
    expect(readFileSync(join(out, "pkg/readme.txt"), "utf8")).toBe("hi");
    if (onUnix) {
      expect(lstatSync(join(out, "pkg/bin/tool")).mode & 0o111).not.toBe(0);
      expect(lstatSync(join(out, "pkg/readme.txt")).mode & 0o111).toBe(0);
    }
  });

  it.each([
    ["含 .. 的路径", "a/../../evil"],
    ["绝对路径", "/etc/evil"],
    ["盘符路径", "C:/evil"],
  ])("拒绝%s，根外什么都没写", async (_label, name) => {
    const dir = tempDir("armadra-extract-");
    const file = join(dir, "a");
    writeFileSync(
      file,
      format === "zip"
        ? zip([{ name, content: "x" }])
        : tarGz([{ name, content: "x" }]),
    );
    await expect(
      extractArchive(file, format, join(dir, "out", "deep")),
    ).rejects.toBeInstanceOf(UnsafeArchiveError);
    expect(existsSync(join(dir, "evil"))).toBe(false);
    expect(existsSync(join(dir, "out", "evil"))).toBe(false);
  });

  it.runIf(onUnix)("拒绝指向目录外的符号链接，允许根内的", async () => {
    await expect(
      extract(format, [
        { name: "l", kind: "symlink", target: "../../outside" },
      ]),
    ).rejects.toThrow(/目录外/);
    await expect(
      extract(format, [{ name: "l", kind: "symlink", target: "/etc/passwd" }]),
    ).rejects.toThrow(/绝对路径/);
    const out = await extract(format, [
      { name: "real", content: "x" },
      { name: "d/link", kind: "symlink", target: "../real" },
    ]);
    expect(lstatSync(join(out, "d/link")).isSymbolicLink()).toBe(true);
  });

  it.runIf(onUnix)("经根内符号链接的目录写文件也被拒", async () => {
    await expect(
      extract(format, [
        { name: "d", kind: "dir" },
        { name: "d/up", kind: "symlink", target: ".." },
        { name: "d/up/../x", content: "x" },
      ]),
    ).rejects.toBeInstanceOf(UnsafeArchiveError);
  });

  it("总字节超上限被拒", async () => {
    await expect(
      extract(format, [{ name: "big", content: "x".repeat(2000) }], {
        maxUnpackedBytes: 1000,
      }),
    ).rejects.toThrow(/上限/);
  });
});

describe("tar 特有", () => {
  it("拒绝硬链接", async () => {
    await expect(
      extract("tar.gz", [
        { name: "a", content: "x" },
        { name: "b", kind: "hardlink", target: "a" },
      ]),
    ).rejects.toThrow(/硬链接/);
  });
});

describe("路径函数", () => {
  it("safeEntryPath 规范化 ./ 与重复斜杠", () => {
    expect(safeEntryPath("./a//b/./c")).toBe("a/b/c");
    expect(() => safeEntryPath("a\\b")).toThrow(UnsafeArchiveError);
    expect(() => safeEntryPath("")).toThrow(UnsafeArchiveError);
  });
  it("safeLinkTarget 按链接所在目录解析", () => {
    expect(safeLinkTarget("a/b", "../c")).toBe("../c");
    expect(() => safeLinkTarget("a/b", "../../c")).toThrow(UnsafeArchiveError);
  });
});
