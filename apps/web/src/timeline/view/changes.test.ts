import { describe, expect, it } from "vitest";

import { fileLabels, STAT_MAX_CHARS, turnChanges } from "./changes";
import { toolItem, userItem } from "./fixtures";

const edit = (
  id: string,
  path: string,
  oldText: string,
  newText: string,
  patch = {},
) =>
  toolItem(1, id, {
    toolKind: "edit",
    content: [{ type: "diff", path, oldText, newText }],
    ...patch,
  });

describe("turnChanges", () => {
  it("没有差异内容时是 null", () => {
    expect(turnChanges([userItem(1, "x"), toolItem(1, "r")])).toBeNull();
  });

  it("按路径归并，多次编辑按先后依次列出并累加计数", () => {
    const result = turnChanges([
      edit("1", "/r/a.ts", "a\n", "a\nb\n"),
      edit("2", "/r/b.ts", "", "x\ny\n"),
      edit("3", "/r/a.ts", "a\nb\n", "c\n"),
    ]);
    expect(result?.files.map((file) => file.path)).toEqual([
      "/r/a.ts",
      "/r/b.ts",
    ]);
    const a = result?.files[0];
    expect(a?.edits.length).toBe(2);
    expect(a?.additions).toBe(2);
    expect(a?.deletions).toBe(2);
    const [first, second] = result?.files ?? [];
    expect(result?.additions).toBe(
      (first?.additions ?? 0) + (second?.additions ?? 0),
    );
    expect(result?.deletions).toBe(
      (first?.deletions ?? 0) + (second?.deletions ?? 0),
    );
  });

  it("失败与取消的调用不算", () => {
    expect(
      turnChanges([
        edit("1", "/r/a.ts", "a\n", "b\n", { status: "failed" }),
        edit("2", "/r/a.ts", "a\n", "b\n", { status: "cancelled" }),
      ]),
    ).toBeNull();
  });

  it("超限的差异不现算（记 0），被截断的只取行数", () => {
    const big = "x\n".repeat(STAT_MAX_CHARS);
    const result = turnChanges([
      edit("1", "/r/big.ts", big, big + "y\n"),
      toolItem(1, "t", {
        toolKind: "edit",
        content: [
          {
            type: "diff",
            path: "/r/t.ts",
            truncated: true,
            addedLines: 7,
            removedLines: 3,
          },
        ],
      }),
    ]);
    const big0 = result?.files.find((file) => file.path === "/r/big.ts");
    expect([big0?.additions, big0?.deletions]).toEqual([0, 0]);
    const cut = result?.files.find((file) => file.path === "/r/t.ts");
    expect([cut?.additions, cut?.deletions]).toEqual([7, 3]);
  });
});

describe("fileLabels", () => {
  it("取 basename；同名文件补上一级目录", () => {
    expect(fileLabels(["/r/src/a.ts", "/r/src/b.ts"])).toEqual([
      "a.ts",
      "b.ts",
    ]);
    expect(fileLabels(["/r/x/index.ts", "/r/y/index.ts", "/r/z.ts"])).toEqual([
      "x/index.ts",
      "y/index.ts",
      "z.ts",
    ]);
  });

  it("上一级也重名就继续往上补", () => {
    expect(fileLabels(["/r/a/x/i.ts", "/r/b/x/i.ts"])).toEqual([
      "a/x/i.ts",
      "b/x/i.ts",
    ]);
  });
});
