/**
 * 控制端对 Worker `proc.*` 的客户端（契约 §150）：在执行主机上起一个进程，答一个
 * 带 stdin / stdout / stderr 流的句柄。ACP 的 stream 传输（`acp/host.ts` 的
 * `AcpStreamTransport`）用它。
 *
 * - 输出以推送帧到达（`proc.stdout` / `proc.stderr` / `proc.exit`），按 `procId`
 *   分发；`seq` 不连续说明有帧丢了，stdio 上的 JSON-RPC 经不起洞，这条进程直接
 *   结束（`error: "stream_gap"`）；
 * - stdin 的写按到达顺序串行落地，每次不超过 1 MiB；
 * - 控制连接断开（`listenRemote` 的 `disconnected`）时，那台主机上所有进程按
 *   `linkLost` 结束：Worker 随 stdin 关闭退出，它的子进程跟着没了；
 * - 环境变量的值不进任何错误消息或日志。
 */

import { randomBytes } from "node:crypto";
import { PassThrough, Writable, type Readable } from "node:stream";

import {
  type RemoteChannel,
  type RemoteListener,
  type RemotePushEvent,
  executeRemote,
  listenRemote,
} from "./execute";

export interface RemoteProcessExit {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  /** 控制连接断了，进程随 Worker 一起没了。 */
  readonly linkLost?: true;
  /** 起不来或流坏了的原因（只有一个词，不含参数与环境）。 */
  readonly error?: string;
}

export interface RemoteProcess {
  /** 目标机上的进程号；只用于显示，不能在本机拿它发信号。 */
  readonly pid: number;
  readonly stdin: Writable;
  readonly stdout: Readable;
  readonly stderr: Readable;
  /** 结束目标机上的进程树；之后 {@link exited} 兑现。 */
  kill(): Promise<void>;
  /** 进程没了（含链路断开）时兑现，只一次。 */
  readonly exited: Promise<RemoteProcessExit>;
}

export interface RemoteSpawn {
  readonly program: string;
  readonly args: readonly string[];
  /** 目标机上的工作目录。 */
  readonly cwd: string;
  /** 只叠在目标机自己的环境上；控制端的环境不会被带过去。 */
  readonly env: readonly (readonly [string, string])[];
}

export type ProcCall = (
  hostId: string,
  operation: string,
  root: string,
  args: Record<string, unknown>,
) => Promise<unknown>;

export interface RemoteProcessesOptions {
  readonly call?: ProcCall;
  readonly listen?: (listener: RemoteListener) => () => void;
}

/** 一次 `proc.stdin` 最多这么多字节。 */
const STDIN_SLICE_BYTES = 1024 * 1024;
const KILL_WAIT_MS = 5_000;
const ROOT = "/";

interface Tracked {
  readonly hostId: string;
  readonly stdout: PassThrough;
  readonly stderr: PassThrough;
  lastOut: number;
  lastErr: number;
  finish(exit: RemoteProcessExit): void;
}

export class RemoteProcesses {
  private readonly procs = new Map<string, Tracked>();
  private readonly call: ProcCall;
  private readonly unlisten: () => void;

  constructor(options: RemoteProcessesOptions = {}) {
    this.call = options.call ?? executeRemote;
    this.unlisten = (options.listen ?? listenRemote)({
      event: (hostId, channel, event) => this.pushed(hostId, channel, event),
      disconnected: (hostId, channel) => {
        if (channel !== "control") return;
        for (const tracked of [...this.procs.values()]) {
          if (tracked.hostId === hostId) {
            tracked.finish({ code: null, signal: null, linkLost: true });
          }
        }
      },
    });
  }

  /** 不再收推送；还活着的进程按链路丢失结束。 */
  close(): void {
    this.unlisten();
    for (const tracked of [...this.procs.values()]) {
      tracked.finish({ code: null, signal: null, linkLost: true });
    }
  }

  async spawn(hostId: string, spawn: RemoteSpawn): Promise<RemoteProcess> {
    const procId = `p${randomBytes(9).toString("hex")}`;
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    let settle: (exit: RemoteProcessExit) => void = () => {};
    const exited = new Promise<RemoteProcessExit>((resolve) => {
      settle = resolve;
    });
    let done = false;
    const tracked: Tracked = {
      hostId,
      stdout,
      stderr,
      lastOut: 0,
      lastErr: 0,
      finish: (exit) => {
        if (done) return;
        done = true;
        this.procs.delete(procId);
        stdout.end();
        stderr.end();
        settle(exit);
      },
    };
    // 先登记再发请求：输出帧可以先于答复被处理。
    this.procs.set(procId, tracked);
    let pid: number;
    try {
      const answer = (await this.call(hostId, "proc.spawn", spawn.cwd, {
        procId,
        program: spawn.program,
        args: [...spawn.args],
        env: spawn.env.map(([name, value]) => [name, value]),
      })) as { pid?: unknown } | null;
      pid = typeof answer?.pid === "number" ? answer.pid : 0;
    } catch (failure) {
      this.procs.delete(procId);
      done = true;
      stdout.destroy();
      stderr.destroy();
      throw failure;
    }

    let writes: Promise<void> = Promise.resolve();
    const stdin = new Writable({
      write: (chunk: Buffer, _encoding, callback) => {
        writes = writes.then(async () => {
          for (let at = 0; at < chunk.byteLength; at += STDIN_SLICE_BYTES) {
            await this.call(hostId, "proc.stdin", ROOT, {
              procId,
              data: chunk
                .subarray(at, at + STDIN_SLICE_BYTES)
                .toString("base64"),
            });
          }
        });
        writes.then(
          () => callback(),
          (failure) => callback(failure as Error),
        );
      },
      final: (callback) => {
        writes
          .then(() => this.call(hostId, "proc.closeStdin", ROOT, { procId }))
          .then(
            () => callback(),
            () => callback(),
          );
      },
    });
    // 对端退出导致的断管不值得报：exit 才是要紧的那个。
    stdin.on("error", () => {});
    void exited.then(() => stdin.destroy());

    return {
      pid,
      stdin,
      stdout,
      stderr,
      exited,
      kill: async () => {
        if (done) return;
        await this.call(hostId, "proc.kill", ROOT, { procId }).catch(
          () => undefined,
        );
        const timer = new Promise<boolean>((resolve) => {
          const handle = setTimeout(() => resolve(false), KILL_WAIT_MS);
          handle.unref?.();
        });
        if (!(await Promise.race([exited.then(() => true), timer]))) {
          tracked.finish({ code: null, signal: "SIGKILL" });
        }
      },
    };
  }

  private pushed(
    hostId: string,
    channel: RemoteChannel,
    event: RemotePushEvent,
  ): void {
    if (channel !== "control") return;
    if (
      event.type !== "proc.stdout" &&
      event.type !== "proc.stderr" &&
      event.type !== "proc.exit"
    ) {
      return;
    }
    const id = event.procId;
    const tracked = typeof id === "string" ? this.procs.get(id) : undefined;
    if (tracked === undefined || tracked.hostId !== hostId) return;
    if (event.type === "proc.exit") {
      const code = typeof event.code === "number" ? event.code : null;
      const signal =
        typeof event.signal === "string"
          ? (event.signal as NodeJS.Signals)
          : null;
      tracked.finish({
        code,
        signal,
        ...(typeof event.error === "string" ? { error: event.error } : {}),
      });
      return;
    }
    if (typeof event.data !== "string" || typeof event.seq !== "number") return;
    const out = event.type === "proc.stdout";
    const last = out ? tracked.lastOut : tracked.lastErr;
    if (event.seq !== last + 1) {
      tracked.finish({ code: null, signal: null, error: "stream_gap" });
      void this.call(hostId, "proc.kill", ROOT, {
        procId: id as string,
      }).catch(() => undefined);
      return;
    }
    if (out) tracked.lastOut = event.seq;
    else tracked.lastErr = event.seq;
    (out ? tracked.stdout : tracked.stderr).write(
      Buffer.from(event.data, "base64"),
    );
  }
}
