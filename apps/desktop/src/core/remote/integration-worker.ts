/**
 * Worker 这一侧的画布注入：把控制端生成的产物落在这台机器上，并为 SSH 终端里
 * 的 Hook 客户端开一个中继 socket（设计见 docs/design/remote-canvas-injection.md）。
 *
 * 三个动作：
 *
 *  * `integration.locate`：答这台机器上的位置——注入根、Worker 自己的 node、中继
 *    socket、这个控制端的端点文件与节点令牌目录。根按版本分目录，两个不同版本的
 *    控制端连同一台主机时互不覆盖；
 *  * `integration.sync`：控制端先只报路径与哈希，Worker 答哪些缺了或不一样，控制
 *    端再把这些的内容发来。一样的文件不重写；每个路径必须落在注入目录之内。
 *    第一次同步顺带清掉旧版本写进这台机器 `~/.codex/config.toml` 的会话旗标
 *    信任记录（迁移 v2，docs/design/canvas-launcher.md §10.2），只做一次；
 *  * `hook.listen` / `hook.reply`：中继。Hook 客户端连 socket 发一个 HTTP 请求，
 *    Worker 把它原样推给控制端（`hook.request`），控制端交给自己的 Hook 服务，
 *    再用 `hook.reply` 把答复送回来。socket 随 Worker 会话生死：连接断了它就
 *    关掉，客户端连不上时按原来的规矩静默退出，不挡住 CLI。
 */

import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import {
  type IncomingMessage,
  type Server,
  type ServerResponse,
  createServer,
} from "node:http";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, posix, resolve, sep, win32 } from "node:path";
import { CLIENT_NAME } from "../hook/install/events";
import {
  configuredLaunchExe,
  shimTargetFor,
  windowsLauncherFiles,
  windowsShimPath,
  writeWindowsLauncherFiles,
} from "../hook/install/windows-launcher";
import { INJECTED_AGENTS } from "../hook/install/inject";
import { defaultBundleCandidates } from "../hook/install/shared";
import type { ShimTarget } from "../agent/windows-shim";
import type { LaunchPlacement } from "../hook/install/launcher";
import { render as renderEndpoint } from "../hook/endpoint";
import { type ListenSpec, PIPE_PREFIX, bind, release } from "../listen";
import { writeSecret } from "../paths";
import { channelKey } from "../private-pipe";
import { HOOK_LABEL } from "../private-pipe/labels";
import { badRequest } from "../workspaces/support";
import type { WorkerSession } from "./session";

/** 一条中继请求最多等这么久：权限请求会等人回答。 */
const RELAY_TIMEOUT_MS = 15 * 60_000;
/** 与控制端 Hook 服务相同的请求体上限。 */
const MAX_RELAY_BODY = 1024 * 1024;
/** unix socket 路径的长度上限（macOS 104 字节，留一点余量）。 */
const MAX_SOCKET_PATH = 100;

/** Worker 的状态目录：`--state-dir`，没有就是 `~/.armadra-worker`。 */
export function stateBase(stateDir: string | undefined): string {
  return stateDir ?? join(homedir(), ".armadra-worker");
}

const SAFE_SEGMENT = /^[A-Za-z0-9._-]{1,64}$/u;

function segment(value: unknown, name: string): string {
  if (
    typeof value !== "string" ||
    !SAFE_SEGMENT.test(value) ||
    value === "." ||
    value === ".."
  ) {
    throw badRequest(`${name} is invalid`);
  }
  return value;
}

export interface IntegrationSite {
  readonly root: string;
  readonly node: string;
  /** POSIX：中继 unix socket。win32 上没有。 */
  readonly socket?: string;
  readonly endpointFile: string;
  readonly tokenDir: string;
  readonly platform: string;
  /** win32：中继命名管道（`\\.\pipe\armadra-relay-…`）。 */
  readonly pipe?: string;
  /** win32：这台机器上 Armadra 自带的 `armadra-launch.exe`；没有就没有。 */
  readonly launchExe?: string;
  /** win32：这台机器上 Armadra 自带的 `armadra-hook.exe`；没有就没有。 */
  readonly hookExe?: string;
  /** `node` 是 Electron 的二进制：跑 JS 包时要设 `ELECTRON_RUN_AS_NODE`。 */
  readonly electron?: boolean;
}

/** 这台机器的事实；测试换成假的，就能在任何平台上走 win32 一支。 */
export interface HostFacts {
  readonly platform: NodeJS.Platform;
  readonly execPath: string;
  readonly electron: boolean;
  readonly random: () => string;
  readonly launchExe: () => string | undefined;
  readonly hookExe: () => string | undefined;
  /** `shims\\<cli>.exe` 要启动的程序：在这台机器上解析（npm 的 `.cmd` 包装也在这里拆）。 */
  readonly shimTarget: (
    agentId: string,
    shimDir: string,
  ) => ShimTarget | undefined;
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** 随 Hook 客户端包一起打出来的 `armadra-hook.exe`。 */
function builtHookExe(): string | undefined {
  const bundle = defaultBundleCandidates().find(isFile);
  if (bundle === undefined) return undefined;
  const exe = join(dirname(bundle), `${CLIENT_NAME}.exe`);
  return isFile(exe) ? exe : undefined;
}

export function realFacts(): HostFacts {
  return {
    platform: process.platform,
    execPath: process.execPath,
    electron: process.versions.electron !== undefined,
    random: () => randomBytes(8).toString("hex"),
    launchExe: () => configuredLaunchExe(),
    hookExe: builtHookExe,
    shimTarget: (agentId, shimDir) => shimTargetFor(agentId, { shimDir }),
  };
}

/** 中继管道名的形状：`\\.\pipe\armadra-relay-<控制端 id>-<随机>`。 */
const RELAY_PIPE = /^\\\\\.\\pipe\\armadra-relay-[A-Za-z0-9._-]{1,150}$/u;

/** 这台机器上这个控制端、这个版本的注入位置。 */
export function locate(
  stateDir: string | undefined,
  args: Record<string, unknown>,
  facts: HostFacts = realFacts(),
): IntegrationSite {
  const controlId = segment(args.controlId, "controlId");
  const version = segment(args.version, "version");
  const base = stateBase(stateDir);
  if (facts.platform === "win32") {
    const root = win32.join(base, "integration", version);
    const launchExe = facts.launchExe();
    const hookExe = facts.hookExe();
    return {
      root,
      node: facts.execPath,
      pipe: `${PIPE_PREFIX}armadra-relay-${controlId}-${facts.random()}`,
      endpointFile: win32.join(root, "endpoints", `${controlId}.env`),
      tokenDir: win32.join(root, "node-tokens"),
      platform: "win32",
      ...(launchExe === undefined ? {} : { launchExe }),
      ...(hookExe === undefined ? {} : { hookExe }),
      electron: facts.electron,
    };
  }
  const root = posix.join(base, "integration", version);
  let socket = posix.join(base, "run", `${controlId}.sock`);
  if (Buffer.byteLength(socket) > MAX_SOCKET_PATH) {
    const uid = typeof process.getuid === "function" ? process.getuid() : 0;
    socket = join(tmpdir(), `armadra-worker-${uid}`, `${controlId}.sock`);
  }
  return {
    root,
    node: facts.execPath,
    socket,
    endpointFile: posix.join(root, "endpoints", `${controlId}.env`),
    tokenDir: posix.join(root, "node-tokens"),
    platform: facts.platform,
    electron: facts.electron,
  };
}

interface SyncEntry {
  readonly path: string;
  readonly sha256: string;
  readonly mode: number;
  readonly content?: string;
}

function entries(raw: unknown): SyncEntry[] {
  if (!Array.isArray(raw)) throw badRequest("files is required");
  return raw.map((value) => {
    const entry = value as Record<string, unknown>;
    if (
      typeof entry?.path !== "string" ||
      typeof entry.sha256 !== "string" ||
      typeof entry.mode !== "number" ||
      (entry.content !== undefined && typeof entry.content !== "string")
    ) {
      throw badRequest("A synced file is malformed");
    }
    return {
      path: entry.path,
      sha256: entry.sha256,
      mode: entry.mode & 0o777,
      ...(entry.content === undefined ? {} : { content: entry.content }),
    };
  });
}

function currentHash(path: string): string | undefined {
  try {
    return createHash("sha256").update(readFileSync(path)).digest("hex");
  } catch {
    return undefined;
  }
}

function currentMode(path: string): number | undefined {
  try {
    return statSync(path).mode & 0o777;
  } catch {
    return undefined;
  }
}

function writeFile(path: string, content: string, mode: number): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = join(
    dirname(path),
    `.${basename(path)}.${randomUUID()}.tmp`,
  );
  writeFileSync(temporary, content, { encoding: "utf8", mode });
  chmodSync(temporary, mode);
  renameSync(temporary, path);
}

export interface SyncResult {
  /** 缺内容、要控制端再发一次的路径。 */
  readonly missing: readonly string[];
  readonly written: number;
}

/**
 * 按哈希落文件。每个路径都必须在 `<状态目录>/integration/` 之内：这个动作不是
 * 一个通用的「写这台机器上任意文件」。旧控制端还会带 `codexCommand`，忽略——
 * Codex 的 Hook 信任改由启动器在 `-c` 层里带的信任记录（`hooks.state`）给。
 */
export function sync(
  stateDir: string | undefined,
  args: Record<string, unknown>,
): SyncResult {
  const fence = join(stateBase(stateDir), "integration") + sep;
  const missing: string[] = [];
  let written = 0;
  for (const entry of entries(args.files)) {
    const target = resolve(entry.path);
    if (target !== entry.path || !target.startsWith(fence)) {
      throw badRequest("A synced file is outside the integration directory");
    }
    // Windows 没有 POSIX 权限位：文件模式读出来永远是 0o666/0o444，不参与比较。
    if (
      currentHash(target) === entry.sha256 &&
      (process.platform === "win32" || currentMode(target) === entry.mode)
    ) {
      continue;
    }
    if (entry.content === undefined) {
      missing.push(entry.path);
      continue;
    }
    const actual = createHash("sha256")
      .update(entry.content, "utf8")
      .digest("hex");
    if (actual !== entry.sha256) {
      throw badRequest("A synced file does not match its hash");
    }
    writeFile(target, entry.content, entry.mode);
    written += 1;
  }
  return { missing, written };
}

/* ------------------------------- materialize ------------------------------ */

/** 路径必须是注入目录之内的绝对路径（与 `sync` 同一道栅栏）。 */
function insideFence(stateDir: string | undefined, value: unknown): string {
  const fence = join(stateBase(stateDir), "integration") + sep;
  if (typeof value !== "string") throw badRequest("A path is required");
  const target = resolve(value);
  if (target !== value || !target.startsWith(fence)) {
    throw badRequest("A path is outside the integration directory");
  }
  return target;
}

interface LauncherArgs {
  readonly agentId: string;
  readonly runDir: string;
  readonly shimDir: string;
  readonly args: readonly string[];
  readonly env: readonly (readonly [string, string])[];
  readonly placement?: LaunchPlacement;
}

function launcherArgs(
  stateDir: string | undefined,
  raw: unknown,
): LauncherArgs {
  const entry = (raw ?? {}) as Record<string, unknown>;
  const agentId = entry.agentId;
  if (
    typeof agentId !== "string" ||
    !(INJECTED_AGENTS as readonly string[]).includes(agentId)
  ) {
    throw badRequest("agentId is not an injected agent");
  }
  const words = entry.args;
  if (
    !Array.isArray(words) ||
    !words.every((word) => typeof word === "string")
  ) {
    throw badRequest("args must be strings");
  }
  const env = entry.env;
  if (
    !Array.isArray(env) ||
    !env.every(
      (pair) =>
        Array.isArray(pair) &&
        pair.length === 2 &&
        typeof pair[0] === "string" &&
        typeof pair[1] === "string",
    )
  ) {
    throw badRequest("env must be name/value pairs");
  }
  const placement = entry.placement;
  if (
    placement !== undefined &&
    placement !== "after" &&
    placement !== "before-separator"
  ) {
    throw badRequest("placement is invalid");
  }
  return {
    agentId,
    runDir: insideFence(stateDir, entry.runDir),
    shimDir: insideFence(stateDir, entry.shimDir),
    args: words as string[],
    env: env as [string, string][],
    ...(placement === undefined ? {} : { placement }),
  };
}

export interface MaterializeResult {
  /** 字节变了、这一次写下的文件。 */
  readonly written: readonly string[];
}

/**
 * Windows 主机上的二进制产物：`armadra-hook.exe` 与每个 CLI 的 `run\<cli>.exe`、
 * `shims\<cli>.exe`（连同各自的 `.launch`）都是这台机器上 Armadra 自带程序的**副本**
 * ——二进制不从控制端（可能是 Mac）同步，而是在这里从本机的 `launchExe` / `hookExe`
 * 复制，字节一样的不重写。垫片要启动的程序也在这里解析（本机的 `PATH`、npm 的
 * `.cmd` 包装），控制端只给注入的 argv 与环境。只写注入目录之内。
 */
export function materialize(
  stateDir: string | undefined,
  args: Record<string, unknown>,
  facts: HostFacts = realFacts(),
): MaterializeResult {
  if (facts.platform !== "win32") {
    throw badRequest("integration.materialize only runs on a Windows host");
  }
  const written: string[] = [];
  const hook = args.hook as { path?: unknown } | undefined;
  if (hook !== undefined && hook !== null) {
    const exe = facts.hookExe();
    if (exe === undefined) {
      throw badRequest("This host has no armadra-hook.exe");
    }
    const path = insideFence(stateDir, hook.path);
    written.push(
      ...writeWindowsLauncherFiles(
        new Map([[path, { content: readFileSync(exe), mode: 0o755 }]]),
      ),
    );
  }
  if (args.launchers !== undefined) {
    if (!Array.isArray(args.launchers)) {
      throw badRequest("launchers must be a list");
    }
    const exe = facts.launchExe();
    if (exe === undefined) {
      throw badRequest("This host has no armadra-launch.exe");
    }
    for (const raw of args.launchers) {
      const launcher = launcherArgs(stateDir, raw);
      const target = facts.shimTarget(launcher.agentId, launcher.shimDir);
      if (target === undefined) {
        // 解析不到 CLI：宁可没有垫片，也不留一个指着旧目标的（与本机一样）。
        const shim = windowsShimPath(launcher.shimDir, launcher.agentId);
        for (const file of [shim, `${shim.slice(0, -".exe".length)}.launch`]) {
          rmSync(file, { force: true });
        }
      }
      written.push(
        ...writeWindowsLauncherFiles(
          windowsLauncherFiles({
            agentId: launcher.agentId,
            runDir: launcher.runDir,
            shimDir: launcher.shimDir,
            args: launcher.args,
            env: launcher.env,
            ...(launcher.placement === undefined
              ? {}
              : { placement: launcher.placement }),
            bare: true,
            exe,
            ...(target === undefined ? {} : { shimTarget: target }),
          }),
        ),
      );
    }
  }
  return { written };
}

/* ---------------------------------- 中继 ---------------------------------- */

interface Pending {
  readonly response: ServerResponse;
  readonly timer: NodeJS.Timeout;
}

/** 中继在这台机器上依赖的两件事；测试换成假的，就能在任何平台上走管道一支。 */
export interface RelayDeps {
  readonly platform: NodeJS.Platform;
  readonly bind: typeof bind;
  readonly newKey: () => string;
  readonly warn: (message: string, detail: Record<string, unknown>) => void;
}

function realRelayDeps(): RelayDeps {
  return {
    platform: process.platform,
    bind,
    newKey: () => randomBytes(32).toString("hex"),
    warn: (message, detail) =>
      process.stderr.write(`${message} ${JSON.stringify(detail)}\n`),
  };
}

/** win32 中继要写端点文件的位置（都在注入目录之内）。 */
export interface PipeEndpoint {
  readonly endpointFile: string;
  readonly tokenDir: string;
}

/** 一个 Worker 会话里的中继 socket。 */
class HookRelay {
  private server: Server | undefined;
  private path: string | undefined;
  private spec: ListenSpec | undefined;
  private endpointFile: string | undefined;
  private readonly pending = new Map<string, Pending>();

  constructor(
    private readonly session: WorkerSession,
    private readonly deps: RelayDeps = realRelayDeps(),
  ) {}

  /**
   * win32：开命名管道。每次 `listen` 生成一个只在这条链路里有效的 `relayKey`，
   * 握手的钥匙由它派生；Worker 把它写进端点文件当令牌用（Hook 客户端用同一个
   * 派生），**不返回给控制端、不写日志、不进任何命令行**。管道先绑好、握手挂上
   * 之后才发布端点文件，客户端不会看到一个没人听的管道。
   */
  async listenPipe(pipe: string, endpoint: PipeEndpoint): Promise<void> {
    if (this.server !== undefined && this.path === pipe) return;
    await this.close();
    const name = pipe.slice(PIPE_PREFIX.length);
    const relayKey = this.deps.newKey();
    const server = createServer((request, response) => {
      this.accept(request, response);
    });
    const spec = await this.deps.bind(
      server,
      { kind: "pipe", name },
      {
        channel: { label: HOOK_LABEL, key: channelKey(relayKey, HOOK_LABEL) },
        onWarning: (message, detail) =>
          this.deps.warn(message, {
            detail: detail instanceof Error ? detail.message : String(detail),
          }),
      },
    );
    this.server = server;
    this.path = pipe;
    this.spec = spec;
    writeSecret(
      endpoint.endpointFile,
      renderEndpoint({
        pipe,
        token: relayKey,
        nodeTokenDir: endpoint.tokenDir,
      }),
    );
    this.endpointFile = endpoint.endpointFile;
  }

  async listen(socket: string): Promise<void> {
    if (this.server !== undefined && this.path === socket) return;
    await this.close();
    mkdirSync(dirname(socket), { recursive: true, mode: 0o700 });
    // 上一个 Worker 留下的 socket 文件：连不上的旧文件挡住 listen。只删 socket，
    // 同名的普通文件不是我们的。
    try {
      if (lstatSync(socket).isSocket()) unlinkSync(socket);
    } catch {
      // 不存在。
    }
    const server = createServer((request, response) => {
      this.accept(request, response);
    });
    await new Promise<void>((done, fail) => {
      server.once("error", fail);
      server.listen(socket, () => {
        server.off("error", fail);
        done();
      });
    });
    chmodSync(socket, 0o600);
    this.server = server;
    this.path = socket;
  }

  private accept(request: IncomingMessage, response: ServerResponse): void {
    const chunks: Buffer[] = [];
    let size = 0;
    let refused = false;
    request.on("data", (chunk: Buffer) => {
      size += chunk.byteLength;
      if (size > MAX_RELAY_BODY) {
        refused = true;
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => {
      if (refused) return;
      const relayId = randomUUID();
      const timer = setTimeout(() => {
        this.answer(relayId, 504, [], Buffer.alloc(0));
      }, RELAY_TIMEOUT_MS);
      timer.unref?.();
      this.pending.set(relayId, { response, timer });
      const headers: [string, string][] = [];
      for (let index = 0; index + 1 < request.rawHeaders.length; index += 2) {
        headers.push([
          request.rawHeaders[index] as string,
          request.rawHeaders[index + 1] as string,
        ]);
      }
      this.session.publish({
        type: "hook.request",
        relayId,
        method: request.method ?? "GET",
        path: request.url ?? "/",
        headers,
        body: Buffer.concat(chunks).toString("base64"),
      });
    });
  }

  /** 把控制端的答复交回等着的客户端；已经答过或超时的答 `false`。 */
  answer(
    relayId: string,
    status: number,
    headers: readonly (readonly [string, string])[],
    body: Buffer,
  ): boolean {
    const pending = this.pending.get(relayId);
    if (pending === undefined) return false;
    this.pending.delete(relayId);
    clearTimeout(pending.timer);
    const response = pending.response;
    for (const [name, value] of headers) {
      const lower = name.toLowerCase();
      // 长度与连接由这一侧重新决定。
      if (
        lower === "content-length" ||
        lower === "connection" ||
        lower === "transfer-encoding" ||
        lower === "keep-alive"
      ) {
        continue;
      }
      response.setHeader(name, value);
    }
    response.setHeader("content-length", String(body.byteLength));
    response.setHeader("connection", "close");
    response.writeHead(status);
    response.end(body);
    return true;
  }

  async close(): Promise<void> {
    for (const relayId of [...this.pending.keys()]) {
      this.answer(relayId, 503, [], Buffer.alloc(0));
    }
    const server = this.server;
    const path = this.path;
    const spec = this.spec;
    const endpointFile = this.endpointFile;
    this.server = undefined;
    this.path = undefined;
    this.spec = undefined;
    this.endpointFile = undefined;
    if (server === undefined) return;
    await new Promise<void>((done) => server.close(() => done()));
    if (spec !== undefined) release(spec);
    // 端点文件里有这条链路的 relayKey：链路没了，它也不留。
    if (endpointFile !== undefined) rmSync(endpointFile, { force: true });
    if (path !== undefined && spec === undefined) {
      try {
        if (lstatSync(path).isSocket()) unlinkSync(path);
      } catch {
        // 已经没了。
      }
    }
  }
}

function relayOf(
  session: WorkerSession | undefined,
  deps?: RelayDeps,
): HookRelay {
  if (session === undefined) {
    throw badRequest("The hook relay only runs on a worker");
  }
  return session.slot(
    "hook.relay",
    () => new HookRelay(session, deps),
    async (relay) => await relay.close(),
  );
}

export async function listenHooks(
  session: WorkerSession | undefined,
  args: Record<string, unknown>,
  stateDir?: string,
  deps?: RelayDeps,
): Promise<{ socket?: string; pipe?: string }> {
  const platform = deps?.platform ?? process.platform;
  if (args.pipe !== undefined) {
    const pipe = args.pipe;
    if (platform !== "win32") {
      throw badRequest("A named pipe relay only runs on a Windows host");
    }
    if (typeof pipe !== "string" || !RELAY_PIPE.test(pipe)) {
      throw badRequest("pipe is invalid");
    }
    const endpoint = {
      endpointFile: insideFence(stateDir, args.endpointFile),
      tokenDir: insideFence(stateDir, args.tokenDir),
    };
    await relayOf(session, deps).listenPipe(pipe, endpoint);
    return { pipe };
  }
  const socket = args.socket;
  if (typeof socket !== "string" || !socket.startsWith("/")) {
    throw badRequest("socket is required");
  }
  await relayOf(session, deps).listen(socket);
  return { socket };
}

export function replyHook(
  session: WorkerSession | undefined,
  args: Record<string, unknown>,
): { delivered: boolean } {
  const relayId = args.relayId;
  const status = args.status;
  if (typeof relayId !== "string" || typeof status !== "number") {
    throw badRequest("relayId and status are required");
  }
  const headers = Array.isArray(args.headers)
    ? (args.headers as unknown[]).filter(
        (pair): pair is [string, string] =>
          Array.isArray(pair) &&
          typeof pair[0] === "string" &&
          typeof pair[1] === "string",
      )
    : [];
  const body =
    typeof args.body === "string"
      ? Buffer.from(args.body, "base64")
      : Buffer.alloc(0);
  return {
    delivered: relayOf(session).answer(relayId, status, headers, body),
  };
}
