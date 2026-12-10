import { createHash } from "node:crypto";
import { deflateRawSync, gzipSync } from "node:zlib";

/** 用例用：在内存里拼 tar.gz 与 zip，条目可以故意写成不安全的样子。 */

export interface KitEntry {
  readonly name: string;
  readonly kind?: "file" | "dir" | "symlink" | "hardlink";
  readonly content?: string;
  readonly target?: string;
  readonly mode?: number;
}

function tarHeader(entry: KitEntry, size: number): Buffer {
  const block = Buffer.alloc(512);
  block.write(entry.name, 0, 100, "utf8");
  block.write(
    (entry.mode ?? (entry.kind === "dir" ? 0o755 : 0o644))
      .toString(8)
      .padStart(7, "0"),
    100,
  );
  block.write("0000000", 108);
  block.write("0000000", 116);
  block.write(size.toString(8).padStart(11, "0"), 124);
  block.write("00000000000", 136);
  block.fill(0x20, 148, 156);
  const type =
    entry.kind === "dir"
      ? "5"
      : entry.kind === "symlink"
        ? "2"
        : entry.kind === "hardlink"
          ? "1"
          : "0";
  block.write(type, 156);
  if (entry.target !== undefined) block.write(entry.target, 157, 100, "utf8");
  block.write("ustar\0", 257);
  block.write("00", 263);
  let sum = 0;
  for (const byte of block) sum += byte;
  block.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
  return block;
}

export function tarGz(entries: readonly KitEntry[]): Buffer {
  const parts: Buffer[] = [];
  for (const entry of entries) {
    const body =
      entry.kind === "file" || entry.kind === undefined
        ? Buffer.from(entry.content ?? "")
        : Buffer.alloc(0);
    parts.push(tarHeader(entry, body.length));
    if (body.length > 0) {
      parts.push(body, Buffer.alloc((512 - (body.length % 512)) % 512));
    }
  }
  parts.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(parts));
}

function crc32(data: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of data) {
    crc ^= byte;
    for (let i = 0; i < 8; i += 1)
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export function zip(entries: readonly KitEntry[]): Buffer {
  const locals: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const kind = entry.kind ?? "file";
    const name = Buffer.from(kind === "dir" ? `${entry.name}/` : entry.name);
    const raw = Buffer.from(
      kind === "symlink" ? (entry.target ?? "") : (entry.content ?? ""),
    );
    const data = deflateRawSync(raw);
    const mode =
      kind === "symlink"
        ? 0o120777
        : kind === "dir"
          ? 0o040755
          : 0o100000 | (entry.mode ?? 0o644);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc32(raw), 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(name.length, 26);
    const head = Buffer.alloc(46);
    head.writeUInt32LE(0x02014b50, 0);
    head.writeUInt16LE(0x031e, 4);
    head.writeUInt16LE(20, 6);
    head.writeUInt16LE(8, 10);
    head.writeUInt32LE(crc32(raw), 16);
    head.writeUInt32LE(data.length, 20);
    head.writeUInt32LE(raw.length, 24);
    head.writeUInt16LE(name.length, 28);
    head.writeUInt32LE((mode << 16) >>> 0, 38);
    head.writeUInt32LE(offset, 42);
    locals.push(local, name, data);
    central.push(head, name);
    offset += 30 + name.length + data.length;
  }
  const dir = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(dir.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, dir, end]);
}

export const sha256 = (data: Buffer): string =>
  createHash("sha256").update(data).digest("hex");
