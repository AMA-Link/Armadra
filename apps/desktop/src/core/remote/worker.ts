/**
 * One live `ssh … worker --stdio` child, and the registry of them.
 *
 * Ported from the pre-merge implementation, with the
 * payload encoding changed to JSON for the reasons {@link ./frames} sets out.
 *
 * The read half runs in its own callback rather than being "write one frame,
 * read one frame":
 *
 *  * a response with a `requestId` is matched to the caller waiting for it;
 *  * a response **without** one is an unsolicited frame and is published to
 *    whoever subscribed;
 *  * end of input drops every waiting caller at once, so a killed session is
 *    observed when it happens rather than one request later.
 *
 * What deliberately does *not* change is the request discipline. Requests stay
 * strictly serial per host, so one host's mutations still have a real queue,
 * and a request that was written and then lost its answer is reported as
 * unknown rather than re-sent.
 */

import { randomUUID } from "node:crypto";
import type { ChildProcess } from "node:child_process";
import type { SshHost, SshWorker } from "../settings/ssh-hosts";
import type { AskpassService } from "../terminal/ssh/askpass";
import {
  FrameDecoder,
  HELLO_ID,
  MAX_FRAME,
  type TransportFailure,
  type WorkerResponse,
  encodeFrame,
} from "./frames";
import {
  type Accepted,
  HandshakeRefused,
  parseHello,
  accept,
} from "./handshake";
import type { NodeProbe } from "./node-probe";
import { Supervisor } from "./supervisor";
import {
  SshTransport,
  type WorkerLink,
  type WorkerTransport,
} from "./transport";

/** How long a single proxied request may take end to end. */
export const REQUEST_TIMEOUT_MS = 60_000;

/** How long the handshake frame may take before the child is abandoned. */
const HANDSHAKE_TIMEOUT_MS = 30_000;

export { HELLO_ID } from "./frames";

/** Raised for everything a caller has to distinguish. */
export class RemoteError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "RemoteError";
  }
}

export const unsupported = (message: string): RemoteError =>
  new RemoteError(501, "unsupported", message);

/**
 * A request that was written and then lost its answer.
 *
 * Its own code because the repair differs: the mutation may have happened on
 * the far side, so the answer is "go look", never "try again".
 */
export const unknownOutcome = (message: string): RemoteError =>
  new RemoteError(500, "unknown_outcome", message);

type Waiting = Map<string, (response: WorkerResponse) => void>;

/** One Worker link (an `ssh` child or a paired socket), from open to close. */
export class Connection {
  private readonly waiting: Waiting = new Map();
  private readonly decoder = new FrameDecoder();
  private closed = false;
  instanceId = "";
  capabilities: ReadonlySet<string> = new Set();

  constructor(
    private readonly link: WorkerLink,
    private readonly onEvent: (event: unknown) => void,
    /** 连接不再可用时调一次；只有握手成功过的连接才算「断开」。 */
    private readonly onClose: () => void = () => {},
  ) {
    link.input.on("data", (chunk: Buffer) => this.read(chunk));
    // End of input. Every caller still waiting learns now rather than at its
    // own deadline, which is what turns a killed session into an immediate
    // reconnect instead of a sixty-second stall.
    link.input.on("end", () => this.drop());
    link.onClose(() => this.drop());
  }

  private read(chunk: Buffer): void {
    for (const frame of this.decoder.push(chunk)) {
      const response = frame as WorkerResponse;
      if (typeof response?.requestId !== "string") continue;
      // An empty request id is the whole signal that a frame was not asked
      // for. Nothing else may arrive without one.
      if (response.requestId === "") {
        this.onEvent(response.result);
        continue;
      }
      const resolve = this.waiting.get(response.requestId);
      this.waiting.delete(response.requestId);
      resolve?.(response);
    }
    if (this.decoder.broken) this.close();
  }

  private drop(): void {
    const wasOpen = !this.closed;
    this.closed = true;
    if (wasOpen && this.instanceId !== "") this.onClose();
    for (const resolve of [...this.waiting.values()]) {
      resolve({ requestId: "", instanceId: "" });
    }
    this.waiting.clear();
  }

  /** Whether requests may still be written to this child. */
  get alive(): boolean {
    return !this.closed;
  }

  hasCapability(capability: string): boolean {
    return this.capabilities.has(capability);
  }

  /** Send one action and wait for its answer. */
  async call(
    hostId: string,
    action: string,
    payload: unknown,
  ): Promise<WorkerResponse | TransportFailure> {
    if (this.closed) return "write";
    const requestId = randomUUID().replace(/-/gu, "");
    const frame = encodeFrame({
      requestId,
      hostId,
      expectedInstanceId: this.instanceId,
      deadlineUnixMs: Date.now() + REQUEST_TIMEOUT_MS,
      action,
      payload,
    });
    // Detected before anything is written, so nothing ran.
    if (frame.byteLength - 4 > MAX_FRAME) return "tooLarge";

    let settle: ((response: WorkerResponse) => void) | undefined;
    const answered = new Promise<WorkerResponse>((resolve) => {
      settle = resolve;
      this.waiting.set(requestId, resolve);
    });
    const stdin = this.link.output;
    if (stdin.destroyed) {
      this.waiting.delete(requestId);
      return "write";
    }
    const written = await new Promise<boolean>((resolve) => {
      stdin.write(frame, (error) =>
        resolve(error === null || error === undefined),
      );
    });
    if (!written) {
      this.waiting.delete(requestId);
      return "write";
    }

    let timer: NodeJS.Timeout | undefined;
    const expired = new Promise<"lost">((resolve) => {
      timer = setTimeout(() => resolve("lost"), REQUEST_TIMEOUT_MS);
      timer.unref?.();
    });
    const outcome = await Promise.race([answered, expired]);
    if (timer !== undefined) clearTimeout(timer);
    if (outcome === "lost") {
      this.waiting.delete(requestId);
      return "lost";
    }
    void settle;
    // The handshake is what learns the instance; from then on every answer has
    // to come from that same Worker session, so a reconnected child cannot be
    // mistaken for the one the request was aimed at.
    if (outcome.requestId === "") return "lost";
    if (this.instanceId !== "" && outcome.instanceId !== this.instanceId) {
      return "lost";
    }
    return outcome;
  }

  /**
   * Reads the greeting a Worker sends unprompted when its stdio comes up.
   *
   * It carries the reserved request id {@link HELLO_ID} rather than an empty
   * one, so it is matched through the same table as every other answer and a
   * watch event that arrives first cannot be mistaken for it.
   */
  async hello(): Promise<unknown> {
    return await new Promise<unknown>((resolve) => {
      const timer = setTimeout(() => {
        this.waiting.delete(HELLO_ID);
        resolve(undefined);
      }, HANDSHAKE_TIMEOUT_MS);
      timer.unref?.();
      this.waiting.set(HELLO_ID, (response) => {
        clearTimeout(timer);
        resolve(response.result);
      });
    });
  }

  close(): void {
    if (this.closed) return;
    this.drop();
    // Closing stdin is the Worker's own shutdown signal; the kill is the
    // backstop for an `ssh` that ignored it.
    this.link.output.end();
    this.link.close();
  }
}

export interface RemoteWorkerOptions {
  readonly dataDir: string;
  /** 配对主机只用 `id` 与 `name`；SSH 主机是完整记录。 */
  readonly host: Pick<SshHost, "id" | "name"> & Partial<SshHost>;
  readonly worker?: SshWorker;
  readonly askpass?: AskpassService;
  /** 给了就不用 SSH：配对主机的传输（`sources/worker-link.ts`）。 */
  readonly transport?: WorkerTransport;
  readonly version: string;
  readonly onEvent?: (event: unknown) => void;
  /**
   * Substitutes argv[0] of every launch. The Rust side reads
   * `ARMADRA_REMOTE_WORKER_LAUNCHER` for the same reason: a person who reaches
   * their host through a wrapper would otherwise be told it is unreachable by
   * the very button meant to tell them whether it is.
   */
  readonly launcher?: string | undefined;
  /**
   * Starts the Worker child instead of `ssh`. For the tests, which run the
   * real Worker as a local child over the same stdio frames without an sshd.
   */
  readonly spawn?: () => ChildProcess;
  /** Answers the Node probe instead of asking the host; paired with `spawn`. */
  readonly node?: () => Promise<NodeProbe>;
  /**
   * 起 `worker --stdio --language-link` 而不是控制连接：同一台主机的第二个
   * Worker，只承载语言服务。
   */
  readonly languageLink?: boolean;
  /** 握手成功、连接可用。 */
  readonly onConnected?: () => void;
  /** 握手成功时对方报的版本与能力（Worker 舰队据此判过旧，`remote/fleet.ts`）。 */
  readonly onHandshake?: (probe: WorkerProbe) => void;
  /** 一个握手成功过的连接断了。 */
  readonly onDisconnected?: () => void;
}

/** What a successful probe reports back to the settings page. */
export interface WorkerProbe extends Accepted {
  readonly platform: string;
  readonly architecture: string;
  readonly runtimeVersion: string;
}

/** One execution host's connection, with its reconnect policy. */
export class RemoteWorker {
  private readonly supervisor = new Supervisor<Connection>();

  private readonly transport: WorkerTransport;

  constructor(private readonly options: RemoteWorkerOptions) {
    this.transport =
      options.transport ??
      new SshTransport(
        {
          dataDir: options.dataDir,
          host: options.host as SshHost,
          worker: options.worker as SshWorker,
          askpass: options.askpass as AskpassService,
          launcher: options.launcher,
          ...(options.spawn === undefined ? {} : { spawn: options.spawn }),
          ...(options.node === undefined ? {} : { node: options.node }),
        },
        unsupported,
      );
  }

  /** 这台主机走哪种传输。 */
  get kind(): WorkerTransport["kind"] {
    return this.transport.kind;
  }

  /**
   * Start a Worker and read its hello.
   *
   * The Node probe runs **first**, and a host without one is `unsupported`
   * before any `ssh` child is started: launching `node main.js` on a machine
   * with no `node` produces a shell's own diagnostic on stderr and an exit
   * code that says nothing, and reporting that as a handshake failure would
   * point the person at the wrong thing to fix.
   */
  async probe(): Promise<WorkerProbe> {
    if (this.supervisor.parked()) {
      throw new RemoteError(
        503,
        "unavailable",
        `执行主机 ${this.options.host.name} 连续连接失败，正在冷却`,
      );
    }
    await this.transport.preflight();
    const connection = await this.open();
    try {
      const hello = parseHello(await connection.hello());
      if (hello === undefined) {
        throw new HandshakeRefused(
          `执行主机 ${this.options.host.name} 上的 Worker 没有回握手帧`,
        );
      }
      const accepted = accept(
        this.options.host.name,
        this.options.version,
        hello,
      );
      connection.instanceId = accepted.instanceId;
      connection.capabilities = accepted.capabilities;
      // A probe while a connection is live replaces it; the old child would
      // otherwise stay open with nothing left that could close it.
      const previous = this.supervisor.connection;
      if (previous !== undefined && previous !== connection) previous.close();
      this.supervisor.succeeded(connection, accepted.versionBadge);
      const probe: WorkerProbe = {
        ...accepted,
        platform: hello.platform,
        architecture: hello.architecture,
        runtimeVersion: hello.runtimeVersion,
      };
      this.options.onHandshake?.(probe);
      this.options.onConnected?.();
      return probe;
    } catch (failure) {
      connection.close();
      this.supervisor.failed();
      throw failure;
    }
  }

  private async open(): Promise<Connection> {
    const onClose = (): void => this.options.onDisconnected?.();
    const link = await this.transport.open({
      languageLink: this.options.languageLink === true,
    });
    return new Connection(link, this.options.onEvent ?? (() => {}), onClose);
  }

  /**
   * Run one operation on the execution host and return its result.
   *
   * The connection is opened on first use and reopened after it drops. What
   * happens to a request whose transport failed follows the one rule the
   * remote contract has:
   *
   *  * `write` — nothing reached the far side, so it is sent once more on a
   *    fresh connection, whatever it is;
   *  * `lost` — it was written and the answer never came. A read is replayed
   *    once; a write is `unknown_outcome`, never re-sent, because it may well
   *    have happened;
   *  * `tooLarge` — refused before anything was written.
   */
  async request(
    action: string,
    payload: unknown,
    replay: boolean,
  ): Promise<unknown> {
    for (let attempt = 0; ; attempt += 1) {
      const connection = await this.connected();
      const outcome = await connection.call(
        this.options.host.id,
        action,
        payload,
      );
      if (outcome === "tooLarge") {
        throw new RemoteError(
          413,
          "resource_exhausted",
          `发给执行主机 ${this.options.host.name} 的请求超过单帧上限`,
        );
      }
      if (outcome === "write" || outcome === "lost") {
        this.drop(connection);
        const again = outcome === "write" || replay;
        if (again && attempt === 0) continue;
        if (outcome === "lost" && !replay) {
          throw unknownOutcome(
            `执行主机 ${this.options.host.name} 在答复之前断开了；这次写入可能已经发生，请先查看结果再决定是否重做`,
          );
        }
        throw new RemoteError(
          503,
          "unavailable",
          `执行主机 ${this.options.host.name} 的 Worker 连接断开了`,
        );
      }
      if (outcome.error !== undefined) {
        throw new RemoteError(
          outcome.status ?? 500,
          outcome.error.code,
          outcome.error.message,
        );
      }
      return outcome.result;
    }
  }

  /** 有一条握手成功、还活着的连接。 */
  get live(): boolean {
    return this.supervisor.connection?.alive === true;
  }

  /** Whether the live Worker advertised `capability`; `undefined` before any. */
  capability(capability: string): boolean | undefined {
    const live = this.supervisor.connection;
    if (live === undefined || !live.alive) return undefined;
    return live.hasCapability(capability);
  }

  private connecting: Promise<Connection> | undefined;

  /** The live connection, or a new one — one handshake however many callers wait. */
  private async connected(): Promise<Connection> {
    const live = this.supervisor.connection;
    if (live !== undefined && live.alive) return live;
    if (this.connecting === undefined) {
      this.connecting = (async () => {
        const wait = this.supervisor.backoffMs();
        if (wait !== undefined) {
          await new Promise((resolve) => setTimeout(resolve, wait));
        }
        await this.probe();
        return this.supervisor.connection as Connection;
      })().finally(() => {
        this.connecting = undefined;
      });
    }
    return await this.connecting;
  }

  private drop(connection: Connection): void {
    connection.close();
    if (this.supervisor.connection === connection) {
      this.supervisor.connection = undefined;
    }
  }

  /** A user asked directly: forget the park and drop any live child. */
  resume(): void {
    this.supervisor.resume();
  }

  close(): void {
    this.supervisor.resume();
  }
}

/**
 * The live workers, one per execution host id.
 *
 * A host whose settings entry changed is dropped rather than reused: the
 * connection it holds was opened against the old address.
 */
export class RemoteWorkers {
  private readonly workers = new Map<string, RemoteWorker>();

  constructor(
    private readonly make: (host: SshHost, worker: SshWorker) => RemoteWorker,
    /** 配对主机（`p-<sourceId>`）没有 SSH 记录，按登记表现建。 */
    private readonly makePaired?: (hostId: string) => RemoteWorker | undefined,
  ) {}

  /**
   * The worker for `hostId`, or the refusal that explains why there is none.
   *
   * A workspace pinned to a host that is no longer configured, or to one with
   * no Worker, fails with `unsupported`. It never quietly becomes local: the
   * files it names are somewhere else.
   */
  get(host: SshHost | undefined, hostId: string): RemoteWorker {
    if (host === undefined) {
      const known = this.workers.get(hostId) ?? this.makePaired?.(hostId);
      if (known !== undefined) {
        this.workers.set(hostId, known);
        return known;
      }
      throw unsupported(
        `这个工作空间绑在执行主机 '${hostId}' 上，而它已经不在配置里了`,
      );
    }
    if (host.worker === undefined) {
      throw unsupported(
        `执行主机 ${host.name} 没有配置 Worker，只能开终端，不能在上面执行工作空间`,
      );
    }
    const existing = this.workers.get(hostId);
    if (existing !== undefined) return existing;
    const created = this.make(host, host.worker);
    this.workers.set(hostId, created);
    return created;
  }

  /** Drop the connection a host is holding — its settings entry changed. */
  forget(hostId: string): void {
    this.workers.get(hostId)?.close();
    this.workers.delete(hostId);
  }

  closeAll(): void {
    for (const worker of this.workers.values()) worker.close();
    this.workers.clear();
  }

  /** 连接活着的那些，按主机 id。 */
  live(): [string, RemoteWorker][] {
    return [...this.workers.entries()].filter(([, worker]) => worker.live);
  }
}
