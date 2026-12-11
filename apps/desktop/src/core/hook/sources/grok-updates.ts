import { closeSync, fstatSync, lstatSync, openSync, readSync } from "node:fs";

/**
 * 读 grok 会话目录里的 `updates.jsonl`，只取用户消息（契约 §123 的补充，#1057）。
 *
 * 一行是一条 ACP 形状的更新：`params.update.sessionUpdate === "user_message_chunk"`，
 * 正文在 `content.text`，回合序号在 `_meta.promptIndex`（0 起，与 `events.jsonl` 里
 * `turn_started.turn_number` 相等）。同一个回合的消息可能分成几个 chunk，由调用方按
 * 先后拼接。其余行类型一概不看、不留。
 *
 * 文件必须是属主为当前用户的普通文件（`lstat`，不跟符号链接）；不满足这个节点就不对账。
 * 游标按偏移走，只取整行；文件变小或 inode 变了就归零并说一声（`reset`），由调用方
 * 丢掉未确认的登记。第一次见到文件时只重放文件尾（至多 {@link REPLAY_BYTES}）。
 */

const REPLAY_BYTES = 2 * 1024 * 1024;

export interface UserChunk {
  readonly promptIndex: number;
  readonly text: string;
}

export interface UpdatesRead {
  /** 文件满足对账的前提（普通文件、属主是当前用户）且读得了。 */
  readonly readable: boolean;
  /** 游标归零了（截断或换了 inode）。 */
  readonly reset: boolean;
  readonly chunks: readonly UserChunk[];
}

export interface UpdatesFileDeps {
  /** 当前用户的 uid；没有（Windows）答 `undefined`，不判属主。 */
  uid(): number | undefined;
}

export const realUpdatesDeps: UpdatesFileDeps = {
  uid: () =>
    typeof process.getuid === "function" ? process.getuid() : undefined,
};

/** 一行里的用户消息 chunk；不是这类行或形状不对答 `undefined`。 */
export function userChunkOf(record: unknown): UserChunk | undefined {
  if (typeof record !== "object" || record === null) return undefined;
  const params = (record as { params?: unknown }).params;
  if (typeof params !== "object" || params === null) return undefined;
  const update = (params as { update?: unknown }).update;
  if (typeof update !== "object" || update === null) return undefined;
  const body = update as {
    sessionUpdate?: unknown;
    content?: unknown;
    _meta?: unknown;
  };
  if (body.sessionUpdate !== "user_message_chunk") return undefined;
  const content = body.content as { type?: unknown; text?: unknown } | null;
  if (
    typeof content !== "object" ||
    content === null ||
    content.type !== "text" ||
    typeof content.text !== "string"
  ) {
    return undefined;
  }
  const meta = body._meta as { promptIndex?: unknown } | null | undefined;
  const index = meta?.promptIndex;
  if (typeof index !== "number" || !Number.isInteger(index) || index < 0) {
    return undefined;
  }
  return { promptIndex: index, text: content.text };
}

export class UpdatesReader {
  private offset = -1;
  private inode: number | undefined;
  private partial = "";
  private skipFirst = false;

  constructor(
    private readonly path: string,
    private readonly deps: UpdatesFileDeps = realUpdatesDeps,
  ) {}

  read(): UpdatesRead {
    let info;
    try {
      info = lstatSync(this.path);
    } catch {
      return { readable: false, reset: false, chunks: [] };
    }
    const uid = this.deps.uid();
    if (!info.isFile() || (uid !== undefined && info.uid !== uid)) {
      return { readable: false, reset: false, chunks: [] };
    }
    let fd: number;
    try {
      fd = openSync(this.path, "r");
    } catch {
      return { readable: false, reset: false, chunks: [] };
    }
    try {
      const stat = fstatSync(fd);
      // 打开的就是 lstat 看到的那一个（中间没有被换掉）。
      if (stat.ino !== info.ino || stat.dev !== info.dev) {
        return { readable: false, reset: false, chunks: [] };
      }
      let reset = false;
      if (this.inode !== undefined && this.inode !== stat.ino) reset = true;
      if (this.offset >= 0 && stat.size < this.offset) reset = true;
      if (reset) {
        this.offset = 0;
        this.partial = "";
        this.skipFirst = false;
      }
      this.inode = stat.ino;
      if (this.offset < 0) {
        this.offset = Math.max(0, stat.size - REPLAY_BYTES);
        this.skipFirst = this.offset > 0;
      }
      if (stat.size === this.offset)
        return { readable: true, reset, chunks: [] };
      const buffer = Buffer.alloc(stat.size - this.offset);
      const count = readSync(fd, buffer, 0, buffer.length, this.offset);
      this.offset += count;
      const lines = (
        this.partial + buffer.subarray(0, count).toString("utf8")
      ).split("\n");
      this.partial = lines.pop() ?? "";
      if (this.skipFirst && lines.length > 0) {
        lines.shift();
        this.skipFirst = false;
      }
      const chunks: UserChunk[] = [];
      for (const line of lines) {
        if (line === "") continue;
        try {
          const chunk = userChunkOf(JSON.parse(line));
          if (chunk !== undefined) chunks.push(chunk);
        } catch {
          // 半行之外的坏行：跳过，格式是 alpha。
        }
      }
      return { readable: true, reset, chunks };
    } finally {
      closeSync(fd);
    }
  }
}
