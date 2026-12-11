/**
 * Worker 这一侧的进程：`proc.*` 操作族（契约 §150，能力 `remote.process.v1`）。
 *
 * 配对主机上的 ACP 适配器经它起在目标机上：控制端起一个进程、写它的 stdin、收它
 * 的 stdout / stderr、结束它。没有 TTY，也不经 shell——只有「程序 + 参数数组 +
 * 环境」，由 Worker 直接 `spawn(…, { shell: false })`。
 *
 * ## 线上的东西
 *
 * - 请求：`{ root, args }`。`root` 对 `proc.spawn` 是进程的工作目录（必须是目标机上
 *   存在的目录，不成立答 404 `cwd_missing`，不在家目录里悄悄起），其余操作用 `/`。
 * - `proc.spawn { procId, program, args, env }`：`procId` 由控制端取（会话内唯一），
 *   这样输出帧不可能先于「起成功」的答复到达却没人认得；`env` 是 `[名, 值]` 对，叠在
 *   Worker 自己的环境上（Worker 环境里的 `ELECTRON_RUN_AS_NODE` 不带给子进程）。
 * - `proc.stdin { procId, data(base64) }`、`proc.closeStdin { procId }`、
 *   `proc.kill { procId }`（结束进程树，已经没了也答成功）。
 * - 推送（`requestId` 为空的帧）：`proc.stdout` / `proc.stderr { procId, seq, data }`
 *   （`data` 是 base64，每帧至多 48 KiB，`seq` 按流从 1 递增，控制端发现不连续就当
 *   这条流坏了）；`proc.exit { procId, code, signal, error? }`，在输出都推完之后。
 *
 * ## 程序解析在目标机做
 *
 * 程序名按**目标机**的 PATH 解析（与本机起适配器同一条规则：`resolveCommand`），
 * Windows 上 npm 的 `.cmd` / `.ps1` 包装换成它背后的 `node <cli.js>`
 * （`launchTargetOf`）。找不到答 404 `program_not_found`。带路径分隔符的程序必须是
 * 绝对路径：相对路径要相对谁，控制端与 Worker 各有各的答案，所以不收。
 *
 * ## 两道门
 *
 * 与 `term.*` 是同一套准入（`terminal-worker.ts` 的 {@link admissionOf}）：配对模式
 * 的 Worker 每个 `proc.*` 都同时要 `host:execute` 与 `host.allowExecute`（每次现读），
 * 缺前者 403 `host_forbidden`，缺后者 403 `host_disabled`；`ssh` 模式没有这两道门；
 * 模式缺省或认不出 fail closed。
 *
 * ## 不写日志的东西
 *
 * 环境变量的值（可能带令牌）与参数从不进错误消息或日志；失败只说哪一项不合格。
 *
 * ## 生命周期
 *
 * 进程随 Worker 会话生死：链路断开（stdin 关闭）时 {@link ProcHost.dispose} 结束所有
 * 进程树。ACP 因此在断线时按「驱动意外退出」处理，走已有的复活路径。
 */

import { execFile, spawn, type ChildProcess } from "node:child_process";
import { statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

import { parseCliVersion } from "../agent/probe";
import { launchTargetOf, resolveCommand } from "../agent/registry";
import { agentPath } from "../terminal/environment";
import { DomainError, badRequest } from "../workspaces/support";
import type { WorkerMode } from "../args";
import type { WorkerSession } from "./session";
import { type TermAdmission, admissionOf } from "./terminal-worker";

/** 一帧输出最多带这么多字节（base64 之前），远小于单帧上限。 */
const OUTPUT_SLICE_BYTES = 48 * 1024;
/** 一次 `proc.stdin` 最多这么多字节（解码后）。 */
const MAX_STDIN_BYTES = 1024 * 1024;
/** 一个 Worker 会话同时最多这么多个进程。 */
export const MAX_PROCESSES = 16;
const MAX_ARGS = 1024;
const MAX_ARG_BYTES = 64 * 1024;
const MAX_ENV = 256;
/** 进程退出后等它的输出管道关闭多久（孙进程可能攥着管道）。 */
const CLOSE_WAIT_MS = 1_000;
/** SIGTERM 之后等多久才 SIGKILL。 */
const KILL_AFTER_MS = 1_000;

const PROCESS_ID = /^[A-Za-z0-9_-]{1,64}$/u;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/u;
// eslint-disable-next-line no-control-regex -- 有意匹配控制字符以拒绝它们
const CONTROL = /[\u0000-\u001f\u007f]/u;

/* ---------------------------------- 准入 ---------------------------------- */

export type ProcAdmission = TermAdmission;

function admit(admission: ProcAdmission): void {
  if (!admission.executeGranted()) {
    throw new DomainError(
      403,
      "host_forbidden",
      "这条链路没有 host:execute 授权，不能在这台电脑上起进程",
    );
  }
  if (!admission.switchOn()) {
    throw new DomainError(
      403,
      "host_disabled",
      "这台电脑关闭了「允许被控」，不能在上面起进程",
    );
  }
}

/* --------------------------------- 进程宿主 -------------------------------- */

/** 测试与装配用：换掉准入。 */
export interface ProcHostOptions {
  readonly admission?: ProcAdmission | undefined;
  /** 换掉目标机的环境（默认 `process.env`）。 */
  readonly environment?: NodeJS.ProcessEnv;
}

interface LiveProcess {
  readonly child: ChildProcess;
  readonly pid: number;
  readonly seq: { stdout: number; stderr: number };
  /** stdin 写入的串行链：同一进程的写按到达顺序落地。 */
  writes: Promise<void>;
  finished: boolean;
  requested: boolean;
}

function killTree(pid: number, signal: NodeJS.Signals): void {
  if (process.platform === "win32") {
    execFile("taskkill", ["/pid", String(pid), "/T", "/F"], {
      windowsHide: true,
      timeout: 5_000,
    }).on("error", () => {});
    return;
  }
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      // 已经没了。
    }
  }
}

class ProcHost {
  private readonly live = new Map<string, LiveProcess>();

  constructor(
    private readonly session: WorkerSession,
    private readonly environment: NodeJS.ProcessEnv,
  ) {}

  get count(): number {
    return this.live.size;
  }

  start(
    procId: string,
    program: string,
    args: readonly string[],
    cwd: string,
    requested: readonly (readonly [string, string])[],
  ): number {
    if (this.live.has(procId)) {
      throw new DomainError(409, "conflict", "procId is already in use");
    }
    if (this.live.size >= MAX_PROCESSES) {
      throw new DomainError(429, "too_many_processes", "too many processes");
    }
    if (!isDirectory(cwd)) {
      throw new DomainError(
        404,
        "cwd_missing",
        "the working directory does not exist on this host",
      );
    }
    const env: NodeJS.ProcessEnv = { ...this.environment };
    // Worker 是用 Electron 当 Node 起的：这个开关不该漏给子进程。
    delete env.ELECTRON_RUN_AS_NODE;
    for (const [name, value] of requested) env[name] = value;
    if (!requested.some(([name]) => name === "PATH")) {
      env.PATH = agentPath(env);
    }
    const resolved = resolveProgram(program, env);
    const child = spawn(resolved.program, [...resolved.args, ...args], {
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
      windowsHide: true,
      shell: false,
    });
    if (child.pid === undefined) {
      // 异步失败（通常是 ENOENT）会在没人监听的 child 上发 error，那是进程级
      // 的抛出；返回之前先挂上。
      child.on("error", () => {});
      throw new DomainError(
        404,
        "program_not_found",
        "the program could not be started on this host",
      );
    }
    const entry: LiveProcess = {
      child,
      pid: child.pid,
      seq: { stdout: 0, stderr: 0 },
      writes: Promise.resolve(),
      finished: false,
      requested: false,
    };
    this.live.set(procId, entry);
    this.pipe(procId, entry, "stdout");
    this.pipe(procId, entry, "stderr");
    child.stdin?.on("error", () => {});
    let spawnError: string | undefined;
    let timer: NodeJS.Timeout | undefined;
    const finish = (code: number | null, signal: NodeJS.Signals | null) => {
      if (entry.finished) return;
      entry.finished = true;
      if (timer !== undefined) clearTimeout(timer);
      this.live.delete(procId);
      this.session.publish({
        type: "proc.exit",
        procId,
        code,
        signal,
        ...(spawnError === undefined ? {} : { error: spawnError }),
      });
    };
    child.on("error", (error) => {
      spawnError = (error as NodeJS.ErrnoException).code ?? "spawn_error";
      finish(null, null);
    });
    // `exit` 先于输出管道关闭：等管道关（`close`）再报，输出才不会晚于退出。孙进程
    // 攥着管道不放时，等一小会儿就报。
    child.on("exit", (code, signal) => {
      timer = setTimeout(() => finish(code, signal), CLOSE_WAIT_MS);
      timer.unref?.();
    });
    child.on("close", (code, signal) => finish(code, signal));
    return child.pid;
  }

  private pipe(
    procId: string,
    entry: LiveProcess,
    stream: "stdout" | "stderr",
  ): void {
    const readable = entry.child[stream];
    readable?.on("error", () => {});
    readable?.on("data", (chunk: Buffer) => {
      for (let at = 0; at < chunk.byteLength; at += OUTPUT_SLICE_BYTES) {
        entry.seq[stream] += 1;
        this.session.publish({
          type: `proc.${stream}`,
          procId,
          seq: entry.seq[stream],
          data: chunk.subarray(at, at + OUTPUT_SLICE_BYTES).toString("base64"),
        });
      }
    });
  }

  private get(procId: string): LiveProcess {
    const entry = this.live.get(procId);
    if (entry === undefined) {
      throw new DomainError(404, "proc_gone", "this process is gone");
    }
    return entry;
  }

  async write(procId: string, bytes: Buffer): Promise<void> {
    const entry = this.get(procId);
    const stdin = entry.child.stdin;
    if (stdin === null || stdin.destroyed || !stdin.writable) {
      throw new DomainError(404, "proc_gone", "this process is gone");
    }
    const job = entry.writes.then(
      () =>
        new Promise<void>((resolve, reject) => {
          stdin.write(bytes, (error) => (error ? reject(error) : resolve()));
        }),
    );
    entry.writes = job.catch(() => undefined);
    try {
      await job;
    } catch {
      throw new DomainError(404, "proc_gone", "this process is gone");
    }
  }

  async closeStdin(procId: string): Promise<void> {
    const entry = this.get(procId);
    await entry.writes;
    entry.child.stdin?.end();
  }

  /** 目标机自己的环境（探测程序用）。 */
  get ambient(): NodeJS.ProcessEnv {
    return this.environment;
  }

  /** 结束进程树；已经没了也算成功。 */
  kill(procId: string): void {
    const entry = this.live.get(procId);
    if (entry === undefined) return;
    this.terminate(entry);
  }

  private terminate(entry: LiveProcess): void {
    entry.requested = true;
    killTree(entry.pid, "SIGTERM");
    if (process.platform === "win32") return;
    const timer = setTimeout(() => {
      if (!entry.finished) killTree(entry.pid, "SIGKILL");
    }, KILL_AFTER_MS);
    timer.unref?.();
  }

  /** 会话结束：不留一个孤儿进程。 */
  dispose(): void {
    for (const entry of this.live.values()) {
      entry.requested = true;
      killTree(entry.pid, "SIGKILL");
    }
    this.live.clear();
  }
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/**
 * 按目标机的规则找程序（PATH、Windows 的后缀、npm 包装），答要起的程序与它前面的
 * 参数。找不到答 404 `program_not_found`。
 */
export function resolveProgram(
  program: string,
  env: NodeJS.ProcessEnv,
): { program: string; args: readonly string[] } {
  const resolved = resolveCommand(program, env);
  if (resolved === undefined) {
    throw new DomainError(
      404,
      "program_not_found",
      "the program is not installed on this host",
    );
  }
  const target = launchTargetOf(resolved, env);
  return target === undefined
    ? { program: resolved, args: [] }
    : { program: target.program, args: target.args };
}

/* ------------------------------ 程序探测 ------------------------------ */

/** 一次最多问这么多个程序。 */
const MAX_PROBE_PROGRAMS = 32;
const MAX_LOCATE = 8;
/** `--version` 的截止时间与输出预算：与本机 `agent/probe.ts` 同一把尺。 */
const VERSION_TIMEOUT_MS = 8_000;
const VERSION_OUTPUT_BYTES = 64 * 1024;

export interface ProgramProbe {
  /** 目标机上解析到的程序；没有 `null`。 */
  readonly path: string | null;
  /** `<程序> --version` 解析出的 `x.y.z`；没问到或读不懂 `null`。 */
  readonly version: string | null;
}

export interface ProgramsProbe {
  /** Worker 这台机器的 `process.platform`。 */
  readonly platform: string;
  /** 以请求里的 `program` 为键。 */
  readonly programs: Readonly<Record<string, ProgramProbe>>;
}

function isExecutableFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function versionOf(
  resolved: { program: string; args: readonly string[] },
  env: NodeJS.ProcessEnv,
): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(
      resolved.program,
      [...resolved.args, "--version"],
      {
        env,
        timeout: VERSION_TIMEOUT_MS,
        maxBuffer: VERSION_OUTPUT_BYTES,
        windowsHide: true,
        shell: false,
      },
      (_error, stdout, stderr) => {
        // 有些 CLI 把横幅打在 stderr 上；两边都读，stdout 在前。
        const output = `${String(stdout)}${String(stderr)}`;
        resolve(output === "" ? null : parseCliVersion(output));
      },
    ).stdin?.end();
  });
}

function probeRequests(args: Args): { program: string; locate: string[] }[] {
  const value = args.programs;
  if (!Array.isArray(value) || value.length > MAX_PROBE_PROGRAMS) {
    throw badRequest("programs must be a list of at most 32 entries");
  }
  return value.map((entry) => {
    const record =
      entry !== null && typeof entry === "object"
        ? (entry as Record<string, unknown>)
        : {};
    const program = programOf(record);
    const locate = record.locate ?? [];
    if (
      !Array.isArray(locate) ||
      locate.length > MAX_LOCATE ||
      locate.some(
        (item) =>
          typeof item !== "string" ||
          item === "" ||
          CONTROL.test(item) ||
          isAbsoluteOnAnyPlatform(item) ||
          item.split(/[\\/]/u).includes(".."),
      )
    ) {
      throw badRequest("locate must be a list of relative paths");
    }
    return { program, locate: locate as string[] };
  });
}

/**
 * `proc.probe`：目标机上装没装这些程序、各是什么版本（契约 §155）。只读：按目标机
 * 的规则解析（PATH、`locate` 给的家目录相对路径、Windows 后缀与包装），对找到的
 * 程序跑一次 `--version`（无 shell、stdin 关掉、有截止时间与输出预算）。
 */
export async function probePrograms(
  args: Args,
  environment: NodeJS.ProcessEnv,
): Promise<ProgramsProbe> {
  const requests = probeRequests(args);
  const env: NodeJS.ProcessEnv = { ...environment };
  delete env.ELECTRON_RUN_AS_NODE;
  env.PATH = agentPath(env);
  const programs: Record<string, ProgramProbe> = {};
  for (const request of requests) {
    let found = resolveCommand(request.program, env);
    if (found === undefined && !isAbsolute(request.program)) {
      for (const relative of request.locate) {
        const candidate = join(homedir(), relative);
        if (isExecutableFile(candidate)) {
          found = candidate;
          break;
        }
      }
    }
    if (found === undefined) {
      programs[request.program] = { path: null, version: null };
      continue;
    }
    const target = launchTargetOf(found, env);
    const resolved =
      target === undefined
        ? { program: found, args: [] as readonly string[] }
        : { program: target.program, args: target.args };
    programs[request.program] = {
      path: found,
      version: await versionOf(resolved, env),
    };
  }
  return { platform: process.platform, programs };
}

/* ------------------------------ 参数读取 ------------------------------ */

type Args = Record<string, unknown>;

function text(args: Args, name: string): string {
  const value = args[name];
  if (typeof value !== "string" || value === "") {
    throw badRequest(`${name} is required`);
  }
  return value;
}

function procIdOf(args: Args): string {
  const value = text(args, "procId");
  if (!PROCESS_ID.test(value)) throw badRequest("procId is not valid");
  return value;
}

function programOf(args: Args): string {
  const value = text(args, "program");
  if (value.length > 4096 || CONTROL.test(value)) {
    throw badRequest("program is not valid");
  }
  // 带路径分隔符的必须是绝对路径：相对谁，控制端与 Worker 各有各的答案。
  if (/[\\/]/u.test(value) && !isAbsoluteOnAnyPlatform(value)) {
    throw badRequest("program must be a name or an absolute path");
  }
  return value;
}

function isAbsoluteOnAnyPlatform(value: string): boolean {
  return value.startsWith("/") || /^[A-Za-z]:[\\/]/u.test(value);
}

function argvOf(args: Args): string[] {
  const value = args.args;
  if (value === undefined || value === null) return [];
  if (
    !Array.isArray(value) ||
    value.length > MAX_ARGS ||
    value.some(
      (item) =>
        typeof item !== "string" ||
        item.length > MAX_ARG_BYTES ||
        item.includes("\u0000"),
    )
  ) {
    throw badRequest("args must be a list of strings");
  }
  return value as string[];
}

function envOf(args: Args): [string, string][] {
  const value = args.env;
  if (value === undefined || value === null) return [];
  if (
    !Array.isArray(value) ||
    value.length > MAX_ENV ||
    value.some(
      (pair) =>
        !Array.isArray(pair) ||
        pair.length !== 2 ||
        typeof pair[0] !== "string" ||
        typeof pair[1] !== "string" ||
        !ENV_NAME.test(pair[0]) ||
        pair[1].includes("\u0000"),
    )
  ) {
    // 不回显哪个值不合格：值可能是令牌。
    throw badRequest("env must be a list of [name, value] pairs");
  }
  return value as [string, string][];
}

/* --------------------------------- 操作表 --------------------------------- */

export interface ProcOperation {
  /** 答复丢失后能否再发一次：进程操作都不能。 */
  readonly replay: boolean;
  run(
    context: {
      session?: WorkerSession;
      stateDir?: string | undefined;
      workerMode?: WorkerMode | undefined;
    },
    root: string,
    options: ProcHostOptions | undefined,
    args: Args,
  ): Promise<unknown>;
}

function host(
  context: {
    session?: WorkerSession;
    stateDir?: string | undefined;
    workerMode?: WorkerMode | undefined;
  },
  options: ProcHostOptions | undefined,
): ProcHost {
  const session = context.session;
  if (session === undefined) {
    throw badRequest("This operation only runs on a remote worker");
  }
  admit(
    options?.admission ?? admissionOf(context.workerMode, context.stateDir),
  );
  return session.slot(
    "proc.host",
    () => new ProcHost(session, options?.environment ?? process.env),
    (owned) => owned.dispose(),
  );
}

const op = (
  run: (proc: ProcHost, root: string, args: Args) => Promise<unknown> | unknown,
): ProcOperation => ({
  replay: false,
  run: async (context, root, options, args) =>
    (await run(host(context, options), root, args)) ?? null,
});

const probeOperation: ProcOperation = {
  // 只读，答复丢了可以再问一次。
  replay: true,
  run: async (context, _root, options, args) =>
    await probePrograms(args, host(context, options).ambient),
};

export const PROC_OPERATIONS: Readonly<Record<string, ProcOperation>> = {
  "proc.spawn": op((proc, root, args) => ({
    pid: proc.start(
      procIdOf(args),
      programOf(args),
      argvOf(args),
      root,
      envOf(args),
    ),
  })),
  "proc.stdin": op(async (proc, _root, args) => {
    const bytes = Buffer.from(text(args, "data"), "base64");
    if (bytes.byteLength > MAX_STDIN_BYTES) {
      throw badRequest("the chunk is too large");
    }
    await proc.write(procIdOf(args), bytes);
  }),
  "proc.closeStdin": op(async (proc, _root, args) => {
    await proc.closeStdin(procIdOf(args));
  }),
  "proc.kill": op((proc, _root, args) => {
    proc.kill(procIdOf(args));
  }),
  "proc.probe": probeOperation,
};
