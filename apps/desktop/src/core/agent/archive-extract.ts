import { createReadStream } from "node:fs";
import { chmod, lstat, mkdir, open, realpath, symlink } from "node:fs/promises";
import { dirname, isAbsolute, join, posix, relative, sep } from "node:path";
import { createGunzip, createInflateRaw } from "node:zlib";

/**
 * 归档的解包（设计 §5.3 第 4 步）。自己读 tar.gz 与 zip，不调系统的 tar / unzip：
 * 每个条目的路径与类型都在写盘之前由这里判断，不受各平台工具对 `..`、符号链接、
 * 绝对路径宽严不一的影响。校验 sha256 在调用它之前，它不执行任何解出来的东西。
 *
 * 拒绝：绝对路径（含盘符与反斜杠）、含 `..` 的路径、硬链接、目标在根外的符号链接、
 * 设备 / 管道等特殊条目、加密的 zip 条目、写入时父目录经符号链接逃出根；解出的
 * 总字节与条目数有上限（防解压炸弹）。
 */

export const MAX_UNPACKED_BYTES = 2 * 1024 * 1024 * 1024;
export const MAX_ENTRIES = 50_000;

export class UnsafeArchiveError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnsafeArchiveError";
  }
}

export interface ExtractOptions {
  readonly maxUnpackedBytes?: number;
  readonly maxEntries?: number;
}

/** 归档里的一个路径 → 相对根的规范路径（`/` 分隔）；不安全就抛。 */
export function safeEntryPath(raw: string): string {
  if (raw.includes("\0")) throw new UnsafeArchiveError("路径含 NUL");
  if (raw.includes("\\")) throw new UnsafeArchiveError(`路径含反斜杠：${raw}`);
  if (raw.startsWith("/") || /^[A-Za-z]:/.test(raw)) {
    throw new UnsafeArchiveError(`绝对路径：${raw}`);
  }
  const parts: string[] = [];
  for (const part of raw.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") throw new UnsafeArchiveError(`路径含 ..：${raw}`);
    parts.push(part);
  }
  if (parts.length === 0) throw new UnsafeArchiveError("空路径");
  return parts.join("/");
}

/** 符号链接的目标相对它所在目录解析后必须仍在根内（也不得是绝对路径）。 */
export function safeLinkTarget(entry: string, target: string): string {
  if (target === "" || target.includes("\0") || target.includes("\\")) {
    throw new UnsafeArchiveError(`符号链接目标不合法：${entry}`);
  }
  if (target.startsWith("/") || /^[A-Za-z]:/.test(target)) {
    throw new UnsafeArchiveError(`符号链接指向绝对路径：${entry}`);
  }
  const resolved = posix.normalize(posix.join(posix.dirname(entry), target));
  if (resolved === ".." || resolved.startsWith("../")) {
    throw new UnsafeArchiveError(`符号链接指向目录外：${entry}`);
  }
  return target;
}

class Sink {
  private readonly rootReal: Promise<string>;
  private entries = 0;
  private bytes = 0;

  constructor(
    private readonly root: string,
    private readonly options: ExtractOptions,
  ) {
    this.rootReal = mkdir(root, { recursive: true }).then(() => realpath(root));
  }

  private async target(name: string): Promise<string> {
    this.entries += 1;
    if (this.entries > (this.options.maxEntries ?? MAX_ENTRIES)) {
      throw new UnsafeArchiveError("条目过多");
    }
    const rel = safeEntryPath(name);
    const path = join(this.root, ...rel.split("/"));
    // 父目录经符号链接逃出根（先放进一个指向根内的链接再写穿它也不行）。
    const parent = dirname(path);
    await mkdir(parent, { recursive: true });
    const real = await realpath(parent);
    const rootReal = await this.rootReal;
    const inside = relative(rootReal, real);
    if (inside.startsWith("..") || isAbsolute(inside)) {
      throw new UnsafeArchiveError(`写入会落到根外：${name}`);
    }
    return path;
  }

  /** 已写盘字节记账；超上限抛。 */
  count(n: number): void {
    this.bytes += n;
    if (this.bytes > (this.options.maxUnpackedBytes ?? MAX_UNPACKED_BYTES)) {
      throw new UnsafeArchiveError("解出的内容超过上限");
    }
  }

  async directory(name: string): Promise<void> {
    const path = await this.target(name);
    await mkdir(path, { recursive: true });
  }

  /** 普通文件：先于内容把路径验完，返回写入路径。 */
  async fileTarget(name: string): Promise<string> {
    const path = await this.target(name);
    const existing = await lstat(path).catch(() => undefined);
    if (existing?.isSymbolicLink()) {
      throw new UnsafeArchiveError(`文件落在符号链接上：${name}`);
    }
    return path;
  }

  async link(name: string, target: string): Promise<void> {
    const path = await this.target(name);
    safeLinkTarget(safeEntryPath(name), target);
    await symlink(target, path);
  }
}

const exec = (mode: number): number => (mode & 0o111 ? 0o755 : 0o644);

/* ----------------------------------- tar ----------------------------------- */

function octal(field: Buffer): number {
  const text = field.toString("latin1").replace(/\0.*$/s, "").trim();
  if (text === "") return 0;
  // 二进制扩展（首字节高位）一律不接：大小超 8 GiB 的条目本来也过不了上限。
  if (!/^[0-7]+$/.test(text)) throw new UnsafeArchiveError("tar 头损坏");
  return parseInt(text, 8);
}

function cString(field: Buffer): string {
  const end = field.indexOf(0);
  return field.toString("utf8", 0, end === -1 ? field.length : end);
}

function paxRecords(data: Buffer): Record<string, string> {
  const out: Record<string, string> = {};
  let at = 0;
  while (at < data.length) {
    const space = data.indexOf(0x20, at);
    if (space === -1) break;
    const length = Number(data.toString("latin1", at, space));
    if (!Number.isInteger(length) || length <= 0) break;
    const record = data.toString("utf8", space + 1, at + length - 1);
    const eq = record.indexOf("=");
    if (eq !== -1) out[record.slice(0, eq)] = record.slice(eq + 1);
    at += length;
  }
  return out;
}

export async function extractTarGz(
  file: string,
  root: string,
  options: ExtractOptions = {},
): Promise<void> {
  const sink = new Sink(root, options);
  const stream = createReadStream(file).pipe(createGunzip());
  let buffer: Buffer = Buffer.alloc(0);
  // 一个条目的状态：头读完后到正文读完之间。
  let pending:
    | {
        kind: "meta";
        what: "pax" | "gnu-name" | "gnu-link";
        left: number;
        chunks: Buffer[];
        pad: number;
      }
    | {
        kind: "file";
        left: number;
        pad: number;
        path: string;
        mode: number;
        handle: Awaited<ReturnType<typeof open>>;
      }
    | { kind: "skip"; left: number; pad: number }
    | undefined;
  let longName: string | undefined;
  let longLink: string | undefined;
  let pax: Record<string, string> = {};
  let zeroBlocks = 0;

  const header = async (block: Buffer): Promise<void> => {
    if (block.every((byte) => byte === 0)) {
      zeroBlocks += 1;
      return;
    }
    zeroBlocks = 0;
    const type = String.fromCharCode(block[156] === 0 ? 0x30 : block[156]!);
    const size = octal(block.subarray(124, 136));
    const mode = octal(block.subarray(100, 108));
    const prefix = cString(block.subarray(345, 500));
    const baseName = cString(block.subarray(0, 100));
    let name = prefix === "" ? baseName : `${prefix}/${baseName}`;
    let linkname = cString(block.subarray(157, 257));
    const pad = (512 - (size % 512)) % 512;
    if (type === "x" || type === "g") {
      pending = { kind: "meta", what: "pax", left: size, chunks: [], pad };
      if (type === "g") pending = { kind: "skip", left: size, pad };
      return;
    }
    if (type === "L" || type === "K") {
      pending = {
        kind: "meta",
        what: type === "L" ? "gnu-name" : "gnu-link",
        left: size,
        chunks: [],
        pad,
      };
      return;
    }
    name = pax.path ?? longName ?? name;
    linkname = pax.linkpath ?? longLink ?? linkname;
    const entrySize = pax.size === undefined ? size : Number(pax.size);
    pax = {};
    longName = undefined;
    longLink = undefined;
    const entryPad = (512 - (entrySize % 512)) % 512;
    if (type === "5") {
      await sink.directory(name);
      pending = { kind: "skip", left: entrySize, pad: entryPad };
    } else if (type === "0" || type === "7") {
      const path = await sink.fileTarget(name);
      const handle = await open(path, "w");
      pending = {
        kind: "file",
        left: entrySize,
        pad: entryPad,
        path,
        mode: exec(mode),
        handle,
      };
      if (entrySize === 0) await finishBody();
    } else if (type === "2") {
      await sink.link(name, linkname);
      pending = { kind: "skip", left: entrySize, pad: entryPad };
    } else if (type === "1") {
      throw new UnsafeArchiveError(`硬链接：${name}`);
    } else {
      throw new UnsafeArchiveError(`不支持的条目类型 ${type}：${name}`);
    }
  };

  const finishBody = async (): Promise<void> => {
    if (pending?.kind === "file") {
      await pending.handle.close();
      await chmod(pending.path, pending.mode);
    } else if (pending?.kind === "meta") {
      const text = Buffer.concat(pending.chunks);
      if (pending.what === "pax") pax = paxRecords(text);
      else if (pending.what === "gnu-name") longName = cString(text);
      else longLink = cString(text);
    }
  };

  try {
    for await (const chunk of stream as AsyncIterable<Buffer>) {
      buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);
      for (;;) {
        if (zeroBlocks >= 2) break;
        if (pending === undefined) {
          if (buffer.length < 512) break;
          const block = buffer.subarray(0, 512);
          buffer = buffer.subarray(512);
          await header(block);
          continue;
        }
        if (pending.left > 0) {
          if (buffer.length === 0) break;
          const take = Math.min(pending.left, buffer.length);
          const part = buffer.subarray(0, take);
          buffer = buffer.subarray(take);
          pending.left -= take;
          if (pending.kind === "file") {
            sink.count(take);
            await pending.handle.write(part);
          } else if (pending.kind === "meta") {
            if (pending.chunks.reduce((n, c) => n + c.length, 0) > 1 << 20) {
              throw new UnsafeArchiveError("tar 扩展头过大");
            }
            pending.chunks.push(Buffer.from(part));
          }
          if (pending.left > 0) continue;
          await finishBody();
        }
        if (pending.pad > 0) {
          if (buffer.length < pending.pad) break;
          buffer = buffer.subarray(pending.pad);
        }
        pending = undefined;
      }
      if (zeroBlocks >= 2) break;
    }
    if (pending !== undefined) throw new UnsafeArchiveError("tar 被截断");
  } catch (error) {
    if (pending?.kind === "file") await pending.handle.close().catch(() => {});
    throw error;
  } finally {
    stream.destroy();
  }
}

/* ----------------------------------- zip ----------------------------------- */

interface ZipEntry {
  readonly name: string;
  readonly method: number;
  readonly compressed: number;
  readonly size: number;
  readonly offset: number;
  readonly mode: number;
  readonly encrypted: boolean;
}

async function readZipEntries(
  handle: Awaited<ReturnType<typeof open>>,
  fileSize: number,
): Promise<ZipEntry[]> {
  const tailLength = Math.min(fileSize, 65_557);
  const tail = Buffer.alloc(tailLength);
  await handle.read(tail, 0, tailLength, fileSize - tailLength);
  let eocd = -1;
  for (let at = tailLength - 22; at >= 0; at -= 1) {
    if (tail.readUInt32LE(at) === 0x06054b50) {
      eocd = at;
      break;
    }
  }
  if (eocd === -1) throw new UnsafeArchiveError("不是 zip：没有目录尾");
  const count = tail.readUInt16LE(eocd + 10);
  const dirSize = tail.readUInt32LE(eocd + 12);
  const dirOffset = tail.readUInt32LE(eocd + 16);
  if (count === 0xffff || dirSize === 0xffffffff || dirOffset === 0xffffffff) {
    throw new UnsafeArchiveError("不支持 zip64");
  }
  if (dirOffset + dirSize > fileSize) {
    throw new UnsafeArchiveError("zip 目录越界");
  }
  const dir = Buffer.alloc(dirSize);
  await handle.read(dir, 0, dirSize, dirOffset);
  const out: ZipEntry[] = [];
  let at = 0;
  for (let i = 0; i < count; i += 1) {
    if (at + 46 > dir.length || dir.readUInt32LE(at) !== 0x02014b50) {
      throw new UnsafeArchiveError("zip 目录损坏");
    }
    const flags = dir.readUInt16LE(at + 8);
    const method = dir.readUInt16LE(at + 10);
    const compressed = dir.readUInt32LE(at + 20);
    const size = dir.readUInt32LE(at + 24);
    const nameLength = dir.readUInt16LE(at + 28);
    const extraLength = dir.readUInt16LE(at + 30);
    const commentLength = dir.readUInt16LE(at + 32);
    const attributes = dir.readUInt32LE(at + 38);
    const offset = dir.readUInt32LE(at + 42);
    const name = dir.toString("utf8", at + 46, at + 46 + nameLength);
    if (compressed === 0xffffffff || size === 0xffffffff) {
      throw new UnsafeArchiveError("不支持 zip64");
    }
    out.push({
      name,
      method,
      compressed,
      size,
      offset,
      mode: (attributes >>> 16) & 0xffff,
      encrypted: (flags & 1) !== 0,
    });
    at += 46 + nameLength + extraLength + commentLength;
  }
  return out;
}

async function inflateEntry(
  file: string,
  handle: Awaited<ReturnType<typeof open>>,
  entry: ZipEntry,
  sink: Sink,
  write: (chunk: Buffer) => Promise<void>,
): Promise<void> {
  const local = Buffer.alloc(30);
  await handle.read(local, 0, 30, entry.offset);
  if (local.readUInt32LE(0) !== 0x04034b50) {
    throw new UnsafeArchiveError(`zip 本地头损坏：${entry.name}`);
  }
  const start =
    entry.offset + 30 + local.readUInt16LE(26) + local.readUInt16LE(28);
  let written = 0;
  const feed = async (chunk: Buffer): Promise<void> => {
    written += chunk.length;
    // 声明的大小是上限：多出来的不是正常条目。
    if (written > entry.size) {
      throw new UnsafeArchiveError(`条目超出声明的大小：${entry.name}`);
    }
    sink.count(chunk.length);
    await write(chunk);
  };
  if (entry.compressed === 0) return;
  const raw = createReadStream(file, {
    start,
    end: start + entry.compressed - 1,
  });
  const source = entry.method === 8 ? raw.pipe(createInflateRaw()) : raw;
  if (entry.method !== 0 && entry.method !== 8) {
    raw.destroy();
    throw new UnsafeArchiveError(`不支持的压缩方式 ${entry.method}`);
  }
  try {
    for await (const chunk of source as AsyncIterable<Buffer>) {
      await feed(chunk);
    }
  } finally {
    raw.destroy();
  }
}

export async function extractZip(
  file: string,
  root: string,
  options: ExtractOptions = {},
): Promise<void> {
  const sink = new Sink(root, options);
  const handle = await open(file, "r");
  try {
    const { size } = await handle.stat();
    const entries = await readZipEntries(handle, size);
    for (const entry of entries) {
      if (entry.encrypted) {
        throw new UnsafeArchiveError(`加密的条目：${entry.name}`);
      }
      const type = entry.mode & 0o170000;
      if (entry.name.endsWith("/")) {
        await sink.directory(entry.name);
      } else if (type === 0o120000) {
        const chunks: Buffer[] = [];
        if (entry.size > 4096) {
          throw new UnsafeArchiveError(`符号链接目标过长：${entry.name}`);
        }
        await inflateEntry(file, handle, entry, sink, async (chunk) => {
          chunks.push(chunk);
        });
        await sink.link(entry.name, Buffer.concat(chunks).toString("utf8"));
      } else if (type === 0 || type === 0o100000) {
        const path = await sink.fileTarget(entry.name);
        const out = await open(path, "w");
        try {
          await inflateEntry(file, handle, entry, sink, async (chunk) => {
            await out.write(chunk);
          });
        } finally {
          await out.close();
        }
        await chmod(path, exec(entry.mode));
      } else {
        throw new UnsafeArchiveError(`不支持的条目类型：${entry.name}`);
      }
    }
  } finally {
    await handle.close();
  }
}

export async function extractArchive(
  file: string,
  format: "tar.gz" | "zip",
  root: string,
  options: ExtractOptions = {},
): Promise<void> {
  if (format === "zip") return extractZip(file, root, options);
  return extractTarGz(file, root, options);
}

/** 相对根的路径落在根内（用例与安装后核对 `bin` 共用）。 */
export function isInside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return (
    rel !== "" &&
    !rel.startsWith(`..${sep}`) &&
    rel !== ".." &&
    !isAbsolute(rel)
  );
}
