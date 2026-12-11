import {
  appendFileSync,
  mkdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { tempDir } from "../../testing/temp-dir";
import { UpdatesReader, userChunkOf } from "./grok-updates";

/** `updates.jsonl` 的用户消息读取（契约 §123 的补充）。形状取自 1.0.92 的真文件。 */

let dir: string;
let path: string;

const chunk = (text: string, promptIndex: number) =>
  `${JSON.stringify({
    method: "session/update",
    params: {
      sessionId: "s1",
      update: {
        sessionUpdate: "user_message_chunk",
        content: { type: "text", text },
        _meta: { modelId: "m", promptIndex },
      },
    },
  })}\n`;

const other = `${JSON.stringify({
  method: "session/update",
  params: {
    update: {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "回答" },
    },
  },
})}\n`;

beforeEach(() => {
  dir = tempDir("armadra-grok-updates-");
  path = join(dir, "updates.jsonl");
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("userChunkOf", () => {
  it("只认带整数 promptIndex 的文本用户消息", () => {
    expect(userChunkOf(JSON.parse(chunk("你好", 3)))).toEqual({
      promptIndex: 3,
      text: "你好",
    });
    expect(userChunkOf(JSON.parse(other))).toBeUndefined();
    expect(userChunkOf(JSON.parse(chunk("x", -1)))).toBeUndefined();
    expect(userChunkOf(null)).toBeUndefined();
    expect(
      userChunkOf({
        params: { update: { sessionUpdate: "user_message_chunk" } },
      }),
    ).toBeUndefined();
  });
});

describe("UpdatesReader", () => {
  it("按偏移增量读；半行等下一次；别的行类型不取", () => {
    writeFileSync(path, chunk("a", 0) + other);
    const reader = new UpdatesReader(path);
    expect(reader.read().chunks).toEqual([{ promptIndex: 0, text: "a" }]);
    const second = chunk("b", 1);
    appendFileSync(path, second.slice(0, 20));
    expect(reader.read().chunks).toEqual([]);
    appendFileSync(path, second.slice(20));
    expect(reader.read()).toMatchObject({
      readable: true,
      reset: false,
      chunks: [{ promptIndex: 1, text: "b" }],
    });
    expect(reader.read().chunks).toEqual([]);
  });

  it("坏行跳过，不影响后面的行", () => {
    writeFileSync(path, `{not json\n${chunk("ok", 0)}`);
    expect(new UpdatesReader(path).read().chunks).toHaveLength(1);
  });

  it("文件变小：游标归零并报 reset，从头读", () => {
    writeFileSync(path, chunk("aaaaaaaaaa", 0) + chunk("b", 1));
    const reader = new UpdatesReader(path);
    expect(reader.read().chunks).toHaveLength(2);
    truncateSync(path, 0);
    writeFileSync(path, chunk("c", 0));
    const again = reader.read();
    expect(again.reset).toBe(true);
    expect(again.chunks).toEqual([{ promptIndex: 0, text: "c" }]);
  });

  it("换了 inode（文件被替换成同样长或更长的另一个）：reset", () => {
    writeFileSync(path, chunk("a", 0));
    const reader = new UpdatesReader(path);
    reader.read();
    // 旧文件改名留着，新文件不会拿到同一个 inode（Linux 上删掉再建常复用）。
    renameSync(path, join(dir, "old.jsonl"));
    writeFileSync(path, chunk("a", 0) + chunk("b", 1));
    expect(reader.read().reset).toBe(true);
  });

  it("文件不存在、是符号链接、属主不是当前用户：不可读，不对账", () => {
    const reader = new UpdatesReader(path);
    expect(reader.read().readable).toBe(false);
    const real = join(dir, "real.jsonl");
    writeFileSync(real, chunk("a", 0));
    symlinkSync(real, path);
    expect(new UpdatesReader(path).read()).toMatchObject({
      readable: false,
      chunks: [],
    });
    const plain = join(dir, "plain.jsonl");
    writeFileSync(plain, chunk("a", 0));
    const stranger = new UpdatesReader(plain, { uid: () => 0xfffffff });
    expect(stranger.read().readable).toBe(false);
  });

  it("目录不是普通文件", () => {
    mkdirSync(path);
    expect(new UpdatesReader(path).read().readable).toBe(false);
  });
});
