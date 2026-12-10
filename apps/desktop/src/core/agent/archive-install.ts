import { createHash, randomBytes } from "node:crypto";
import {
  createReadStream,
  createWriteStream,
  readFileSync,
  statSync,
} from "node:fs";
import {
  lstat,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

import type {
  AdapterInstallFailure,
  ArchiveAsset,
  CatalogAgent,
} from "@armadra/shared";

import {
  type ExtractOptions,
  extractArchive,
  isInside,
} from "./archive-extract";
import type { InstallRunner } from "./adapter-install";

/**
 * 归档来源的安装（设计 §5.3）。每一步失败都清掉临时文件并保持原状：
 *
 *   取本机资产 → 下载到 `<数据目录>/agents/.tmp/<随机名>`（只认 https，重定向后仍须
 *   https）→ 整个文件算 sha256，不等就删、不解包 → 解到 `<名>/<版本>.partial/` →
 *   核对 `bin` 是普通文件 → 改名 `<版本>/` → 跑 `<bin> --version` → 写 `current.json`。
 *
 * 版本固定在条目里，换版本要发 Armadra 的版。校验之前不解包、不执行。
 */

export const ARCHIVE_TIMEOUT_MS = 10 * 60 * 1000;
export const ARCHIVE_MAX_BYTES = 400 * 1024 * 1024;
const VERIFY_TIMEOUT_MS = 30 * 1000;
const MAX_REDIRECTS = 5;

export class ArchiveInstallError extends Error {
  constructor(
    readonly code: AdapterInstallFailure,
    message: string,
    readonly details?: Record<string, string>,
  ) {
    super(message);
    this.name = "ArchiveInstallError";
  }
}

/** 出站白名单：条目里归档地址的主机（`net/outbound.ts` 的 `agentArchive` 派生自此）。 */
export function archiveHostsOf(
  entries: readonly Pick<CatalogAgent, "install">[],
): string[] {
  const hosts = new Set<string>();
  for (const entry of entries) {
    for (const source of entry.install) {
      if (source.kind !== "archive") continue;
      for (const asset of Object.values(source.assets)) {
        hosts.add(new URL(asset.url).hostname.toLowerCase());
      }
    }
  }
  return [...hosts].sort();
}

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

/**
 * 一个下载地址能不能连：只认 https；`allowLoopbackHttp`（只有测试与探针注入）
 * 额外放行回环主机的 http。
 */
export function assertDownloadUrl(
  raw: string,
  allowLoopbackHttp: boolean,
): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ArchiveInstallError("adapter_install_failed", "下载地址不合法");
  }
  const loopbackOk = allowLoopbackHttp && LOOPBACK.has(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopbackOk)) {
    throw new ArchiveInstallError(
      "adapter_install_failed",
      `下载地址只认 https：${url.protocol}`,
    );
  }
  if (url.username !== "" || url.password !== "") {
    throw new ArchiveInstallError(
      "adapter_install_failed",
      "下载地址带账号口令",
    );
  }
  return url;
}

export interface DownloadRequest {
  readonly url: string;
  readonly dest: string;
  readonly maxBytes: number;
  readonly timeoutMs: number;
  readonly allowLoopbackHttp: boolean;
  readonly onProgress: (downloaded: number, total?: number) => void;
}

/** 下载那一层；用例换假的。 */
export type Downloader = (request: DownloadRequest) => Promise<void>;

/** 缺省下载：全局 `fetch`，手动跟重定向，每一跳都过 {@link assertDownloadUrl}。 */
export const httpDownloader: Downloader = async (request) => {
  const signal = AbortSignal.timeout(request.timeoutMs);
  let url = assertDownloadUrl(request.url, request.allowLoopbackHttp);
  let response: Response | undefined;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    response = await fetch(url, { redirect: "manual", signal }).catch(
      (error: unknown) => {
        throw new ArchiveInstallError(
          signal.aborted ? "adapter_install_timeout" : "adapter_install_failed",
          signal.aborted
            ? "下载超时"
            : `下载失败：${error instanceof Error ? error.message : String(error)}`,
        );
      },
    );
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      await response.body?.cancel().catch(() => {});
      if (location === null || hop === MAX_REDIRECTS) {
        throw new ArchiveInstallError("adapter_install_failed", "重定向过多");
      }
      url = assertDownloadUrl(
        new URL(location, url).toString(),
        request.allowLoopbackHttp,
      );
      continue;
    }
    break;
  }
  if (response === undefined || !response.ok || response.body === null) {
    await response?.body?.cancel().catch(() => {});
    throw new ArchiveInstallError(
      "adapter_install_failed",
      `下载失败：HTTP ${response?.status ?? 0}`,
    );
  }
  const lengthHeader = response.headers.get("content-length");
  const total = lengthHeader === null ? undefined : Number(lengthHeader);
  if (total !== undefined && total > request.maxBytes) {
    await response.body.cancel().catch(() => {});
    throw new ArchiveInstallError("adapter_install_failed", "文件超过大小上限");
  }
  let downloaded = 0;
  const source = Readable.fromWeb(
    response.body as unknown as Parameters<typeof Readable.fromWeb>[0],
  );
  source.on("data", (chunk: Buffer) => {
    downloaded += chunk.length;
    if (downloaded > request.maxBytes) {
      source.destroy(
        new ArchiveInstallError("adapter_install_failed", "文件超过大小上限"),
      );
      return;
    }
    request.onProgress(
      downloaded,
      total !== undefined && Number.isFinite(total) ? total : undefined,
    );
  });
  try {
    await pipeline(source, createWriteStream(request.dest), { signal });
  } catch (error) {
    if (error instanceof ArchiveInstallError) throw error;
    throw new ArchiveInstallError(
      signal.aborted ? "adapter_install_timeout" : "adapter_install_failed",
      signal.aborted
        ? "下载超时"
        : `下载失败：${error instanceof Error ? error.message : String(error)}`,
    );
  }
};

/* --------------------------------- 磁盘布局 --------------------------------- */

export interface CurrentFile {
  readonly version: string;
  /** 可执行文件相对版本目录的路径。 */
  readonly bin: string;
  readonly previous?: string;
  readonly previousBin?: string;
}

/** `acp:<名>` → `<名>`。 */
export function agentDirName(agentId: string): string {
  return agentId.replace(/^acp:/, "");
}

export const agentsRoot = (dataDir: string): string => join(dataDir, "agents");
export const agentDir = (dataDir: string, agentId: string): string =>
  join(agentsRoot(dataDir), agentDirName(agentId));
/** 目录家 npm 安装的隔离前缀：`<数据目录>/agents/<名>/npm`。 */
export const npmPrefixDir = (dataDir: string, agentId: string): string =>
  join(agentDir(dataDir, agentId), "npm");

function parseCurrent(text: string): CurrentFile | undefined {
  try {
    const parsed = JSON.parse(text) as Partial<CurrentFile>;
    return typeof parsed.version === "string" && typeof parsed.bin === "string"
      ? (parsed as CurrentFile)
      : undefined;
  } catch {
    return undefined;
  }
}

export async function readCurrent(
  dataDir: string,
  agentId: string,
): Promise<CurrentFile | undefined> {
  return parseCurrent(
    await readFile(
      join(agentDir(dataDir, agentId), "current.json"),
      "utf8",
    ).catch(() => ""),
  );
}

/** 同步版（装配点的探测用）。 */
export function readCurrentSync(
  dataDir: string,
  agentId: string,
): CurrentFile | undefined {
  try {
    return parseCurrent(
      readFileSync(join(agentDir(dataDir, agentId), "current.json"), "utf8"),
    );
  } catch {
    return undefined;
  }
}

/** 代装的归档版本的可执行文件绝对路径；没装答 `undefined`（A2 的程序解析用）。 */
export function installedArchiveBin(
  dataDir: string,
  agentId: string,
): string | undefined {
  const current = readCurrentSync(dataDir, agentId);
  if (current === undefined) return undefined;
  const path = join(agentDir(dataDir, agentId), current.version, current.bin);
  try {
    return statSync(path).isFile() ? path : undefined;
  } catch {
    return undefined;
  }
}

async function isRegularFile(path: string): Promise<boolean> {
  try {
    return (await lstat(path)).isFile();
  } catch {
    return false;
  }
}

async function writeCurrent(dir: string, current: CurrentFile): Promise<void> {
  const temp = join(dir, `current.json.${randomBytes(4).toString("hex")}`);
  await writeFile(temp, JSON.stringify(current), "utf8");
  await rename(temp, join(dir, "current.json"));
}

/* ----------------------------------- 安装 ----------------------------------- */

export interface ArchiveInstallOptions {
  readonly agentId: string;
  readonly version: string;
  readonly asset: ArchiveAsset;
  readonly dataDir: string;
  readonly runner: InstallRunner;
  readonly env: NodeJS.ProcessEnv;
  readonly download?: Downloader;
  readonly allowLoopbackHttp?: boolean;
  readonly timeoutMs?: number;
  readonly maxBytes?: number;
  readonly extract?: ExtractOptions;
  readonly onProgress?: (downloaded: number, total?: number) => void;
  readonly onOutput?: (chunk: string) => void;
  readonly random?: () => string;
}

const SHA256 = /^[0-9a-f]{64}$/;
const VERSION = /^[0-9A-Za-z][0-9A-Za-z._+-]{0,63}$/;

/** 跑 `<bin> --version`；退出码非 0、起不来或超时都算失败。 */
export async function verifyBin(
  bin: string,
  options: Pick<ArchiveInstallOptions, "runner" | "env" | "onOutput">,
): Promise<boolean> {
  const run = options.runner(
    {
      program: bin,
      args: ["--version"],
      env: { ...options.env, NO_COLOR: "1" },
      cwd: tmpdir(),
    },
    (chunk) => options.onOutput?.(chunk),
  );
  const timer = setTimeout(() => run.kill(), VERIFY_TIMEOUT_MS);
  timer.unref?.();
  try {
    const { exitCode, error } = await run.done;
    return exitCode === 0 && error === undefined;
  } finally {
    clearTimeout(timer);
  }
}

export interface ArchiveInstallResult {
  readonly version: string;
  readonly previousVersion?: string;
}

export async function installArchive(
  options: ArchiveInstallOptions,
): Promise<ArchiveInstallResult> {
  const { asset, version, dataDir } = options;
  if (!SHA256.test(asset.sha256)) {
    throw new ArchiveInstallError(
      "install_checksum_mismatch",
      "条目的 sha256 不合法",
    );
  }
  if (!VERSION.test(version)) {
    throw new ArchiveInstallError(
      "adapter_install_failed",
      "条目的版本号不合法",
    );
  }
  const allowLoopback = options.allowLoopbackHttp === true;
  assertDownloadUrl(asset.url, allowLoopback);

  const dir = agentDir(dataDir, options.agentId);
  const tempRoot = join(agentsRoot(dataDir), ".tmp");
  const token = (options.random ?? (() => randomBytes(8).toString("hex")))();
  const download = join(tempRoot, token);
  const partial = join(dir, `${version}.partial`);
  const finalDir = join(dir, version);
  const aside = join(dir, `${version}.old`);
  let movedAside = false;
  let installed = false;
  await mkdir(tempRoot, { recursive: true });
  await mkdir(dir, { recursive: true });
  try {
    await (options.download ?? httpDownloader)({
      url: asset.url,
      dest: download,
      maxBytes: options.maxBytes ?? ARCHIVE_MAX_BYTES,
      timeoutMs: options.timeoutMs ?? ARCHIVE_TIMEOUT_MS,
      allowLoopbackHttp: allowLoopback,
      onProgress: (done, total) => options.onProgress?.(done, total),
    });
    // 校验之前不解包、不执行。
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(download)) hash.update(chunk);
    if (hash.digest("hex") !== asset.sha256) {
      throw new ArchiveInstallError(
        "install_checksum_mismatch",
        "下载的文件与条目里的 sha256 不一致，已丢弃",
      );
    }
    await rm(partial, { recursive: true, force: true });
    try {
      await extractArchive(download, asset.format, partial, options.extract);
    } catch (error) {
      throw new ArchiveInstallError(
        "adapter_install_failed",
        `解包失败：${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const binPath = join(partial, ...asset.bin.split("/"));
    if (!isInside(partial, binPath) || !(await isRegularFile(binPath))) {
      throw new ArchiveInstallError(
        "install_verify_failed",
        `归档里没有可执行文件 ${asset.bin}`,
      );
    }
    // 改名为 `<版本>/`；同版本重装时旧的先挪开，失败再挪回。
    if (
      await lstat(finalDir).then(
        () => true,
        () => false,
      )
    ) {
      await rm(aside, { recursive: true, force: true });
      await rename(finalDir, aside);
      movedAside = true;
    }
    await rename(partial, finalDir);
    installed = true;
    const finalBin = join(finalDir, ...asset.bin.split("/"));
    if (!(await verifyBin(finalBin, options))) {
      throw new ArchiveInstallError(
        "install_verify_failed",
        "装完后 --version 起不来，已回滚",
      );
    }
    const before = await readCurrent(dataDir, options.agentId);
    const keepPrevious =
      before !== undefined && before.version !== version ? before : undefined;
    await writeCurrent(dir, {
      version,
      bin: asset.bin,
      ...(keepPrevious === undefined
        ? {}
        : { previous: keepPrevious.version, previousBin: keepPrevious.bin }),
    });
    if (movedAside) await rm(aside, { recursive: true, force: true });
    // 只留当前与上一个版本。
    const keep = new Set(["npm", "current.json", version]);
    if (keepPrevious !== undefined) keep.add(keepPrevious.version);
    for (const name of await readdir(dir)) {
      if (!keep.has(name)) {
        await rm(join(dir, name), { recursive: true, force: true });
      }
    }
    return {
      version,
      ...(keepPrevious === undefined
        ? {}
        : { previousVersion: keepPrevious.version }),
    };
  } catch (error) {
    await rm(partial, { recursive: true, force: true }).catch(() => {});
    if (installed)
      await rm(finalDir, { recursive: true, force: true }).catch(() => {});
    if (movedAside) await rename(aside, finalDir).catch(() => {});
    throw error;
  } finally {
    await rm(download, { force: true }).catch(() => {});
  }
}

/** 回滚 = 把 `current.json` 指回 `previous`（先验证它还能跑）；换位后可再回滚。 */
export async function rollbackArchive(
  options: Pick<
    ArchiveInstallOptions,
    "agentId" | "dataDir" | "runner" | "env" | "onOutput"
  >,
): Promise<ArchiveInstallResult> {
  const dir = agentDir(options.dataDir, options.agentId);
  const current = await readCurrent(options.dataDir, options.agentId);
  if (current?.previous === undefined || current.previousBin === undefined) {
    throw new ArchiveInstallError(
      "install_verify_failed",
      "没有可恢复的上一版本",
    );
  }
  const bin = join(dir, current.previous, ...current.previousBin.split("/"));
  if (!(await isRegularFile(bin)) || !(await verifyBin(bin, options))) {
    throw new ArchiveInstallError(
      "install_verify_failed",
      "上一版本起不来，保持原状",
    );
  }
  await writeCurrent(dir, {
    version: current.previous,
    bin: current.previousBin,
    previous: current.version,
    previousBin: current.bin,
  });
  return { version: current.previous, previousVersion: current.version };
}
