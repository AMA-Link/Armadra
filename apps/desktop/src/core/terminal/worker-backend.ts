/**
 * `WorkerBackend` — 控制端的 `worker` 终端后端（契约 §148，`backend_kind = 'worker'`）。
 *
 * 会话的 PTY 跑在另一台电脑（执行主机）上，由那台机器的 Worker 持有；这里把
 * {@link TerminalBackend} 的每个方法翻成一个 `term.*` 请求（`remote/terminal-worker.ts`
 * 是对端），输出与退出由 Worker 推回来。
 *
 * ## 引用的形状
 *
 * `backend_ref = <hostId>:<内层 kind>:<内层 ref>`。内层 kind 是目标机自己选的
 * 后端（tmux / sessionHost / direct），内层 ref 是那个后端自己的名字。主机 id 与
 * kind 都不含 `:`，所以按前两个冒号切。
 *
 * ## 断线、接回与 `host_lost`
 *
 * 链路断开时什么也不做：会话在目标机上照跑（tmux / 会话宿主），attachment 留着，
 * 请求在这段时间答 503。链路恢复（`listenRemote` 的 `connected`）时 {@link resync}
 * 做一次对账：`term.list` 里还有的会话先 `term.adopt`（新的 Worker 进程不认得
 * 上一轮的会话）再把每个 attachment 重新 attach——目标机重画一遍屏幕，控制端在
 * 它之前先发一个终端复位，所以屏幕上不会叠两份；`term.list` 里没有的（目标机
 * 重启了，或内层是随 Worker 一起没的 direct）就是丢了：结束为 `host_lost`，经
 * `notices` 报给管理器，并让每个 attachment 走 `onExit`。
 *
 * 输出帧按 attachment 带序号；序号不连续就当缺了帧，同样走一次重新 attach，而
 * 不是把有洞的字节交给终端。
 *
 * 没做的：背压（`pause/resume`，Worker 不降速读 PTY）、`resizeViewer`、`reply`、
 * 回放缓冲（`snapshot`，由目标机在 attach 时补）。
 */

import type { DatabaseSync } from "node:sqlite";

import {
  type AdoptableBackend,
  type AttachOptions,
  type Attachment,
  type BackendCapabilities,
  type BackendKind,
  type BackendNotice,
  type BackendRef,
  type ForegroundInfo,
  type ProgramTap,
  type SessionKey,
  type TerminalHandle,
  type TerminalSize,
  type TerminalSpec,
  type TerminateMode,
  TerminalError,
  conflict,
  notFound,
  sanitizePaste,
  sessionKey,
} from "./backend";
import {
  type RemoteChannel,
  type RemoteListener,
  type RemotePushEvent,
  executeRemote,
  listenRemote,
} from "../remote/execute";

/** `create` 要说明会话开在哪台主机上，与 `SshTerminalSpec` 同一个套路。 */
export interface WorkerTerminalSpec extends TerminalSpec {
  readonly workerHostId: string;
}

function isWorkerSpec(spec: TerminalSpec): spec is WorkerTerminalSpec {
  return typeof (spec as WorkerTerminalSpec).workerHostId === "string";
}

export type WorkerCall = (
  hostId: string,
  operation: string,
  root: string,
  args: Record<string, unknown>,
) => Promise<unknown>;

export interface WorkerBackendOptions {
  /** 缺省经远端域发给 Worker；测试换成进程内的 Worker。 */
  readonly call?: WorkerCall;
  readonly listen?: (listener: RemoteListener) => () => void;
  /** 启动对账要问哪些主机：库里还有未结束 `worker` 行的那些。 */
  readonly hosts?: () => readonly string[];
  readonly listTimeoutMs?: number;
  /**
   * 目标机上的画布注入：备好产物、节点令牌与中继，答远端终端要带的环境
   * （`remote/integration.ts::terminal`）。给了它，`term.create` 的环境只带这份
   * 加上不属于画布的变量——控制端本机的 `ARMADRA_*`（数据目录、端点文件）在目标机
   * 上没有意义；没备成（不是 Agent 终端、Worker 过旧）就不带画布变量，终端照常起。
   */
  readonly remote?: (
    hostId: string,
    env: readonly (readonly [string, string])[],
  ) => Promise<readonly (readonly [string, string])[] | undefined>;
  readonly remoteTimeoutMs?: number;
}

const REMOTE_PREPARE_TIMEOUT_MS = 20_000;

/** 环境里带给目标机的部分：准备好的画布环境，加上不是 `ARMADRA_*` 的变量。 */
export async function workerEnvironment(
  options: Pick<WorkerBackendOptions, "remote" | "remoteTimeoutMs">,
  hostId: string,
  env: readonly (readonly [string, string])[],
): Promise<readonly (readonly [string, string])[]> {
  const prepare = options.remote;
  if (prepare === undefined) return env;
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<undefined>((resolve) => {
    timer = setTimeout(
      () => resolve(undefined),
      options.remoteTimeoutMs ?? REMOTE_PREPARE_TIMEOUT_MS,
    );
    timer.unref?.();
  });
  try {
    const prepared = await Promise.race([
      prepare(hostId, env).catch(() => undefined),
      late,
    ]);
    return [
      ...env.filter(([name]) => !name.startsWith("ARMADRA_")),
      ...(prepared ?? []),
    ];
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

const LIST_TIMEOUT_MS = 10_000;
/** Worker 请求的固定字段 `root`：除 `create` 外不寻址任何目录。 */
const NO_ROOT = "/";
/** 终端复位（RIS）：重新 attach 的回放前先清屏，免得叠两份。 */
const RESET = Buffer.from("\u001bc", "utf8");

interface Tracked {
  readonly key: SessionKey;
  readonly hostId: string;
  readonly kind: string;
  readonly inner: string;
  readonly generation: number;
  exited: boolean;
}

interface Local {
  readonly id: number;
  readonly key: SessionKey;
  readonly hostId: string;
  readonly generation: number;
  size: TerminalSize;
  readOnly: boolean;
  lastSeq: number;
  buffered: { chunk: Buffer; replay: boolean }[];
  onData: ((chunk: Buffer, replay?: boolean) => void) | undefined;
  onExit: ((exitCode: number | undefined) => void) | undefined;
  reattaching: boolean;
}

export interface ParsedRef {
  readonly hostId: string;
  readonly kind: string;
  readonly inner: string;
}

export function composeRef(
  hostId: string,
  kind: string,
  inner: string,
): string {
  return `${hostId}:${kind}:${inner}`;
}

export function parseRef(reference: string): ParsedRef | undefined {
  const first = reference.indexOf(":");
  const second = first < 0 ? -1 : reference.indexOf(":", first + 1);
  if (first <= 0 || second <= first + 1) return undefined;
  const inner = reference.slice(second + 1);
  if (inner === "") return undefined;
  return {
    hostId: reference.slice(0, first),
    kind: reference.slice(first + 1, second),
    inner,
  };
}

/** 库里还有未结束 `worker` 行的主机：启动对账只问它们。 */
function workerHostsInUse(database: DatabaseSync): string[] {
  try {
    const rows = database
      .prepare(
        `SELECT DISTINCT backend_ref FROM terminal_sessions
          WHERE backend_kind = 'worker'
            AND (status = 'running' OR attach_state <> 'exited')`,
      )
      .all() as { backend_ref?: unknown }[];
    const hosts = new Set<string>();
    for (const row of rows) {
      const parsed =
        typeof row.backend_ref === "string"
          ? parseRef(row.backend_ref)
          : undefined;
      if (parsed !== undefined) hosts.add(parsed.hostId);
    }
    return [...hosts];
  } catch {
    return [];
  }
}

/** 远端域抛的 `RemoteError`/`DomainError` 都带 `status` 与 `code`。 */
function failed(error: unknown): TerminalError {
  if (error instanceof TerminalError) return error;
  const status = (error as { status?: unknown })?.status;
  const code = (error as { code?: unknown })?.code;
  return new TerminalError(
    typeof status === "number" ? status : 500,
    typeof code === "string" ? code : "internal",
    error instanceof Error ? error.message : String(error),
  );
}

const hostLost = (): TerminalError =>
  new TerminalError(404, "host_lost", "目标机上已经没有这个会话");

/** 终端域装配用：启动对账只问库里还有未结束行的主机。 */
export function createWorkerBackend(
  { database }: { readonly database: DatabaseSync },
  /** 远端域（装配时才有）：节点终端的注入由它在目标机上备好。 */
  domain?: () =>
    | {
        readonly integration: {
          terminal(
            hostId: string,
            env: readonly (readonly [string, string])[],
          ): Promise<readonly (readonly [string, string])[] | undefined>;
        };
      }
    | undefined,
): WorkerBackend {
  return new WorkerBackend({
    hosts: () => workerHostsInUse(database),
    ...(domain === undefined
      ? {}
      : {
          remote: async (hostId, env) =>
            await domain()?.integration.terminal(hostId, env),
        }),
  });
}

export class WorkerBackend implements AdoptableBackend {
  readonly kind: BackendKind = "worker";
  private readonly sessions = new Map<SessionKey, Tracked>();
  private readonly locals = new Map<number, Local>();
  private readonly sinks: ((notice: BackendNotice) => void)[] = [];
  private readonly tapListeners: ((
    key: SessionKey,
    generation: number,
    chunk: Buffer,
  ) => void)[] = [];
  private readonly resyncing = new Map<string, Promise<void>>();
  private nextAttachmentId = 1;
  private readonly callRemote: WorkerCall;
  private readonly unlisten: () => void;

  readonly programTap: ProgramTap = {
    subscribe: (listener) => {
      this.tapListeners.push(listener);
    },
    answer: async (key, bytes) => {
      await this.input(key, bytes);
    },
  };

  constructor(private readonly options: WorkerBackendOptions = {}) {
    this.callRemote = options.call ?? executeRemote;
    this.unlisten = (options.listen ?? listenRemote)({
      event: (hostId, channel, event) => this.pushed(hostId, channel, event),
      connected: (hostId, channel) => {
        if (channel === "control") void this.resync(hostId);
      },
    });
  }

  getCapabilities(): BackendCapabilities {
    return {
      kind: "worker",
      persistent: true,
      // 目标机在 attach 时重画（tmux 的客户端、会话宿主的回放、direct 的
      // 缓冲由 Worker 补成一帧回放），控制端不欠一帧 `snapshot`。
      redrawsOnAttach: true,
      usable: true,
    };
  }

  /* ----------------------------------- 请求 ---------------------------------- */

  private async call(
    hostId: string,
    operation: string,
    args: Record<string, unknown>,
    root: string = NO_ROOT,
  ): Promise<unknown> {
    try {
      return await this.callRemote(hostId, operation, root, args);
    } catch (error) {
      throw failed(error);
    }
  }

  private require(key: SessionKey): Tracked {
    const tracked = this.sessions.get(key);
    if (tracked === undefined || tracked.exited) {
      throw notFound("No such terminal session");
    }
    return tracked;
  }

  /** 按会话寻址的请求；目标机说会话没了就是 `host_lost`。 */
  private async on(
    key: SessionKey,
    operation: string,
    extra: Record<string, unknown> = {},
  ): Promise<unknown> {
    const tracked = this.require(key);
    try {
      return await this.call(tracked.hostId, operation, {
        key,
        generation: tracked.generation,
        ref: tracked.inner,
        ...extra,
      });
    } catch (error) {
      if (
        error instanceof TerminalError &&
        error.status === 404 &&
        error.code === "session_gone"
      ) {
        this.lose(tracked);
        throw hostLost();
      }
      throw error;
    }
  }

  /* ----------------------------------- 创建 ---------------------------------- */

  async create(spec: TerminalSpec): Promise<TerminalHandle> {
    if (!isWorkerSpec(spec)) {
      throw new TerminalError(
        400,
        "bad_request",
        "A worker terminal needs a host",
      );
    }
    const result = (await this.call(
      spec.workerHostId,
      "term.create",
      {
        key: spec.sessionKey,
        workspaceId: spec.workspaceId,
        generation: spec.generation,
        cwd: spec.cwd,
        shell: spec.shell,
        ...(spec.command === undefined ? {} : { command: spec.command }),
        args: [...spec.args],
        env: (
          await workerEnvironment(this.options, spec.workerHostId, spec.env)
        ).map(([name, value]) => [name, value]),
        cols: spec.size.cols,
        rows: spec.size.rows,
      },
      spec.cwd,
    )) as { kind?: string; backendRef?: string | null; pid?: number | null };
    const kind = typeof result?.kind === "string" ? result.kind : "direct";
    const inner =
      typeof result?.backendRef === "string" && result.backendRef !== ""
        ? result.backendRef
        : spec.sessionKey;
    this.sessions.set(spec.sessionKey, {
      key: spec.sessionKey,
      hostId: spec.workerHostId,
      kind,
      inner,
      generation: spec.generation,
      exited: false,
    });
    return {
      sessionKey: spec.sessionKey,
      generation: spec.generation,
      backendRef: composeRef(spec.workerHostId, kind, inner),
      ...(typeof result?.pid === "number" ? { pid: result.pid } : {}),
    };
  }

  async list(): Promise<BackendRef[]> {
    const hosts = new Set<string>(this.options.hosts?.() ?? []);
    for (const tracked of this.sessions.values()) {
      if (!tracked.exited) hosts.add(tracked.hostId);
    }
    const refs: BackendRef[] = [];
    for (const hostId of hosts) {
      const listed = await this.listHost(hostId);
      for (const one of listed.sessions) {
        refs.push({
          name: composeRef(hostId, listed.kind, one.name),
          attached: one.attached,
        });
      }
    }
    return refs;
  }

  private async listHost(hostId: string): Promise<{
    kind: string;
    sessions: { name: string; attached: boolean }[];
  }> {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(
        () =>
          reject(
            new TerminalError(
              503,
              "host_offline",
              "目标机没有及时答复 term.list",
            ),
          ),
        this.options.listTimeoutMs ?? LIST_TIMEOUT_MS,
      );
      timer.unref?.();
    });
    try {
      const result = (await Promise.race([
        this.call(hostId, "term.list", {}),
        late,
      ])) as {
        kind?: string;
        sessions?: { name: string; attached: boolean }[];
      };
      return {
        kind: typeof result?.kind === "string" ? result.kind : "direct",
        sessions: Array.isArray(result?.sessions) ? result.sessions : [],
      };
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  async adopt(
    key: SessionKey,
    reference: string,
    generation: number,
  ): Promise<number | undefined> {
    const parsed = parseRef(reference);
    if (parsed === undefined) {
      throw new TerminalError(400, "bad_request", "Malformed worker reference");
    }
    const result = (await this.call(parsed.hostId, "term.adopt", {
      key,
      generation,
      ref: parsed.inner,
    })) as { pid?: number | null };
    this.sessions.set(key, {
      key,
      hostId: parsed.hostId,
      kind: parsed.kind,
      inner: parsed.inner,
      generation,
      exited: false,
    });
    return typeof result?.pid === "number" ? result.pid : undefined;
  }

  /* ---------------------------------- attach --------------------------------- */

  async attach(
    key: SessionKey,
    generation: number,
    size: TerminalSize,
    options?: AttachOptions,
  ): Promise<Attachment> {
    const tracked = this.require(key);
    if (tracked.generation !== generation) {
      throw conflict(
        `Terminal generation ${generation} is stale; the session is at ${tracked.generation}`,
      );
    }
    const local: Local = {
      id: this.nextAttachmentId++,
      key,
      hostId: tracked.hostId,
      generation,
      size,
      readOnly: options?.readOnly === true,
      lastSeq: 0,
      buffered: [],
      onData: undefined,
      onExit: undefined,
      reattaching: false,
    };
    // 先登记再发请求：输出帧可能先于答复到达。
    this.locals.set(local.id, local);
    try {
      await this.on(key, "term.attach", this.attachArgs(local));
    } catch (error) {
      this.locals.delete(local.id);
      throw error;
    }
    return {
      attachmentId: local.id,
      generation,
      onData: (sink) => {
        local.onData = sink;
        for (const one of local.buffered.splice(0)) {
          sink(one.chunk, one.replay);
        }
      },
      onExit: (sink) => {
        local.onExit = sink;
        if (tracked.exited) sink(undefined);
      },
    };
  }

  private attachArgs(local: Local): Record<string, unknown> {
    return {
      attachmentId: local.id,
      cols: local.size.cols,
      rows: local.size.rows,
      readOnly: local.readOnly,
    };
  }

  async detach(_key: SessionKey, attachmentId: number): Promise<void> {
    const local = this.locals.get(attachmentId);
    if (local === undefined) return;
    this.locals.delete(attachmentId);
    try {
      await this.call(local.hostId, "term.detach", {
        attachmentId,
      });
    } catch {
      // 目标机不可达：它那头的 attachment 随 Worker 一起没了。
    }
  }

  private deliver(local: Local, chunk: Buffer, replay: boolean): void {
    if (local.onData === undefined) local.buffered.push({ chunk, replay });
    else local.onData(chunk, replay);
  }

  private pushed(
    hostId: string,
    channel: RemoteChannel,
    event: RemotePushEvent,
  ): void {
    if (channel !== "control") return;
    if (event.type === "term.output") {
      const id = event.attachmentId;
      const local = typeof id === "number" ? this.locals.get(id) : undefined;
      if (local === undefined || local.hostId !== hostId) return;
      if (typeof event.data !== "string" || typeof event.seq !== "number") {
        return;
      }
      if (event.seq !== local.lastSeq + 1) {
        // 缺帧：有洞的字节不交给终端，重新 attach 让目标机重画。
        void this.reattach(local);
        return;
      }
      local.lastSeq = event.seq;
      const chunk = Buffer.from(event.data, "base64");
      const replay = event.replay === true;
      this.deliver(local, chunk, replay);
      if (!replay) {
        for (const listener of this.tapListeners) {
          listener(local.key, local.generation, chunk);
        }
      }
      return;
    }
    if (event.type === "term.exit") {
      const key = typeof event.key === "string" ? sessionKey(event.key) : "";
      const tracked = this.sessions.get(key as SessionKey);
      if (
        tracked === undefined ||
        tracked.hostId !== hostId ||
        tracked.exited ||
        event.generation !== tracked.generation
      ) {
        return;
      }
      const exitCode =
        typeof event.exitCode === "number" ? event.exitCode : undefined;
      tracked.exited = true;
      this.finish(tracked, exitCode);
      for (const sink of this.sinks) {
        sink({
          type: "exited",
          key: tracked.key,
          generation: tracked.generation,
          exitCode,
        });
      }
    }
  }

  private finish(tracked: Tracked, exitCode: number | undefined): void {
    for (const local of [...this.locals.values()]) {
      if (local.key !== tracked.key) continue;
      this.locals.delete(local.id);
      local.onExit?.(exitCode);
    }
  }

  /** 目标机上已经没有这个会话。 */
  private lose(tracked: Tracked): void {
    if (tracked.exited) return;
    tracked.exited = true;
    this.finish(tracked, undefined);
    for (const sink of this.sinks) {
      sink({
        type: "exited",
        key: tracked.key,
        generation: tracked.generation,
        reason: "host_lost",
      });
    }
  }

  private async reattach(local: Local): Promise<void> {
    if (local.reattaching) return;
    local.reattaching = true;
    local.lastSeq = 0;
    try {
      this.deliver(local, RESET, true);
      await this.on(local.key, "term.attach", this.attachArgs(local));
    } catch {
      // 请求失败（离线）：下一次 connected 的对账会再来一遍。
    } finally {
      local.reattaching = false;
    }
  }

  /* ---------------------------------- 接回对账 -------------------------------- */

  /**
   * 链路恢复后的一次对账。同一台主机同时只跑一轮；`list` 失败（又断了）什么也
   * 不改，等下一次 `connected`。
   */
  resync(hostId: string): Promise<void> {
    const running = this.resyncing.get(hostId);
    if (running !== undefined) return running;
    const round = this.reconcileHost(hostId).finally(() => {
      this.resyncing.delete(hostId);
    });
    this.resyncing.set(hostId, round);
    return round;
  }

  private async reconcileHost(hostId: string): Promise<void> {
    const mine = [...this.sessions.values()].filter(
      (tracked) => tracked.hostId === hostId && !tracked.exited,
    );
    if (mine.length === 0) return;
    let listed;
    try {
      listed = await this.listHost(hostId);
    } catch {
      return;
    }
    const alive = new Set(listed.sessions.map((one) => one.name));
    for (const tracked of mine) {
      if (!alive.has(tracked.inner)) {
        this.lose(tracked);
        continue;
      }
      try {
        await this.call(hostId, "term.adopt", {
          key: tracked.key,
          generation: tracked.generation,
          ref: tracked.inner,
        });
      } catch (error) {
        if (
          error instanceof TerminalError &&
          error.status === 404 &&
          error.code === "session_gone"
        ) {
          this.lose(tracked);
        }
        continue;
      }
      for (const local of [...this.locals.values()]) {
        if (local.key === tracked.key) await this.reattach(local);
      }
    }
  }

  /* ---------------------------------- 其余方法 -------------------------------- */

  async input(key: SessionKey, bytes: Buffer): Promise<void> {
    await this.on(key, "term.input", { data: bytes.toString("base64") });
  }

  async paste(
    key: SessionKey,
    text: string,
    pressEnter: boolean,
  ): Promise<void> {
    await this.on(key, "term.paste", { text: sanitizePaste(text), pressEnter });
  }

  async resize(key: SessionKey, size: TerminalSize): Promise<void> {
    await this.on(key, "term.resize", { cols: size.cols, rows: size.rows });
  }

  async capture(
    key: SessionKey,
    lines: number,
    withEscapes: boolean,
  ): Promise<string> {
    const result = (await this.on(key, "term.capture", {
      lines,
      withEscapes,
    })) as { text?: string };
    return typeof result?.text === "string" ? result.text : "";
  }

  async signal(key: SessionKey, _signal: "interrupt"): Promise<void> {
    await this.on(key, "term.signal");
  }

  async terminate(key: SessionKey, mode: TerminateMode): Promise<void> {
    const tracked = this.require(key);
    await this.on(key, "term.terminate", { mode });
    if (mode === "session") {
      tracked.exited = true;
      this.finish(tracked, undefined);
    }
  }

  async getForeground(key: SessionKey): Promise<ForegroundInfo> {
    const result = (await this.on(key, "term.foreground")) as {
      pid?: number | null;
      command?: string | null;
      children?: string[];
    };
    return {
      ...(typeof result?.pid === "number" ? { pid: result.pid } : {}),
      ...(typeof result?.command === "string"
        ? { command: result.command }
        : {}),
      children: Array.isArray(result?.children) ? result.children : [],
    };
  }

  /** 目标机的 tmux 历史浏览器看不到，滚轮桥第一版不接（与 direct 一样什么也不做）。 */
  async scroll(_key: SessionKey, _lines: number): Promise<void> {}

  async destroyByReference(reference: string): Promise<void> {
    const parsed = parseRef(reference);
    if (parsed === undefined) return;
    await this.call(parsed.hostId, "term.destroy", { ref: parsed.inner });
  }

  async setDormant(_key: SessionKey, _dormant: boolean): Promise<void> {}

  notices(listener: (notice: BackendNotice) => void): void {
    this.sinks.push(listener);
  }

  async detachAll(): Promise<void> {
    this.unlisten();
    for (const local of [...this.locals.values()]) {
      await this.detach(local.key, local.id);
    }
  }
}
