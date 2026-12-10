/**
 * Worker 的传输层：控制端到 Worker 的那一条字节流是怎么来的。
 *
 * Worker 本身只认一对流（`server.ts` 的 `serveWorker({ input, output })`），
 * 帧格式、握手、能力、重放规则都在流之上（`frames.ts`、`handshake.ts`、
 * `worker.ts`），与字节从哪来无关。这里把「从哪来」抽成两个小接口：
 *
 *  * {@link WorkerLink}：一条已经建好的双向字节流；
 *  * {@link WorkerTransport}：能开出这种流的东西，附带连接前的探测。
 *
 * 两种实现：
 *
 *  * `ssh`：`ssh … worker --stdio` 的子进程，stdout 是输入，stdin 是输出
 *    （{@link SshTransport}、{@link childLink}），行为与重构前逐字相同；
 *  * `paired`：经配对凭据开到对方 core 的 WebSocket（局域网 Gateway 或端到端
 *    中转），一个二进制消息承载一段字节流（{@link socketLink}）。握手之后的
 *    一切与 SSH 相同。
 *
 * 配对传输的拨号在 `sources/worker-link.ts`（它要用源表与会话），这里只有
 * 与具体网络无关的部分。
 */

import type { ChildProcess } from "node:child_process";
import { spawn } from "node:child_process";
import { PassThrough, Writable, type Readable } from "node:stream";

import type { SshHost, SshWorker } from "../settings/ssh-hosts";
import { languageLinkArgv, workerArgv } from "../terminal/ssh/argv";
import type { AskpassService } from "../terminal/ssh/askpass";
import { type NodeProbe, probeNode, unsupportedMessage } from "./node-probe";

/** 一条双向字节流。关闭是幂等的；对端关闭时 `onClose` 的监听者各调一次。 */
export interface WorkerLink {
  /** 对方写来的字节（帧流）。 */
  readonly input: Readable;
  /** 写给对方。 */
  readonly output: Writable;
  /** 关掉这条流；`ssh` 是杀掉子进程，套接字是关连接。 */
  close(): void;
  onClose(listener: () => void): void;
}

export type TransportKind = "ssh" | "paired";

export interface OpenOptions {
  /** 开 `worker --stdio --language-link`（只承载语言服务的第二条）。 */
  readonly languageLink: boolean;
}

export interface WorkerTransport {
  readonly kind: TransportKind;
  open(options: OpenOptions): Promise<WorkerLink>;
  /**
   * 连接前的探测，失败抛 `RemoteError`。SSH 是目标机上的 Node；配对是对方
   * core 的能力与「允许被控」开关。
   */
  preflight(): Promise<void>;
}

/* --------------------------------- SSH ---------------------------------- */

/** 把一个子进程的 stdio 包成 {@link WorkerLink}。 */
export function childLink(child: ChildProcess): WorkerLink {
  const stdout = child.stdout as Readable;
  const stdin = child.stdin as Writable;
  const listeners: (() => void)[] = [];
  let fired = false;
  const fire = (): void => {
    if (fired) return;
    fired = true;
    for (const listener of listeners) listener();
  };
  // 输入读完、进程结束、进程出错，三者都是「这条流没了」。
  stdout.on("end", fire);
  child.on("close", fire);
  child.on("error", fire);
  return {
    input: stdout,
    output: stdin,
    close: () => {
      child.kill();
    },
    onClose: (listener) => {
      if (fired) listener();
      else listeners.push(listener);
    },
  };
}

export interface SshTransportOptions {
  readonly dataDir: string;
  readonly host: SshHost;
  readonly worker: SshWorker;
  readonly askpass: AskpassService;
  /** 替换每次 `ssh` 启动的 argv[0]（`ARMADRA_REMOTE_WORKER_LAUNCHER`）。 */
  readonly launcher?: string | undefined;
  /** 测试：起一个本地子进程代替 `ssh`。 */
  readonly spawn?: () => ChildProcess;
  /** 测试：代替向目标机问 Node。 */
  readonly node?: () => Promise<NodeProbe>;
}

/**
 * `ssh … worker --stdio`。
 *
 * Node 探测在启动之前：一台没有 Node 的主机在起任何 `ssh` 之前就是
 * `unsupported`——在那样的机器上起 `node main.js` 只会得到 shell 自己的报错与
 * 一个什么也说明不了的退出码，当作握手失败报出去会让人去修错的地方。
 */
export class SshTransport implements WorkerTransport {
  readonly kind = "ssh";

  constructor(
    private readonly options: SshTransportOptions,
    private readonly refuse: (message: string) => Error,
  ) {}

  async preflight(): Promise<void> {
    const node = await (this.options.node?.() ??
      probeNode(
        this.options.dataDir,
        this.options.host,
        this.options.launcher,
      ));
    if (!node.usable) {
      throw this.refuse(unsupportedMessage(this.options.host, node));
    }
  }

  open(open: OpenOptions): Promise<WorkerLink> {
    if (this.options.spawn !== undefined) {
      return Promise.resolve(childLink(this.options.spawn()));
    }
    const argv = (open.languageLink ? languageLinkArgv : workerArgv)(
      this.options.dataDir,
      this.options.host,
      this.options.worker,
    );
    // argv[0] 永远是 `ssh`；launcher 只替换程序，所以真实启动用的选项都被
    // 练到了。
    const program = this.options.launcher ?? (argv[0] as string);
    argv.shift();
    const askpass =
      this.options.askpass.childEnvironment(this.options.host.id) ?? [];
    const child = spawn(program, argv, {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, ...Object.fromEntries(askpass) },
    });
    return Promise.resolve(childLink(child));
  }
}

/* ------------------------------- 套接字 --------------------------------- */

/** 写端按这个大小切片：中转的单消息上限未测量，保守取 1 MiB（设计 §3.1）。 */
export const LINK_SLICE_BYTES = 1024 * 1024;

/**
 * 一个浏览器形状的 WebSocket 里，这里用到的那一小部分。`ws` 的 `WebSocket`
 * 与端到端通道的 `channelWebSocket` 都满足它。
 */
export interface SocketLike {
  binaryType: string;
  readonly readyState: number;
  send(data: Uint8Array): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: string, listener: (event: never) => void): void;
}

const SOCKET_OPEN = 1;

/** 关闭码：只收二进制消息，收到文本帧就以它关。 */
export const CLOSE_UNSUPPORTED_DATA = 1003;

function bytesOf(data: unknown): Buffer | undefined {
  if (Buffer.isBuffer(data)) return data;
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  if (ArrayBuffer.isView(data)) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  }
  return undefined;
}

/**
 * 把一个已经打开（或正在打开）的套接字包成 {@link WorkerLink}。
 *
 * 一条消息是字节流的一段，接收端照旧交给 `FrameDecoder`，所以消息边界与帧
 * 不必对齐；写端把超过 {@link LINK_SLICE_BYTES} 的写切片。收到文本消息是协议
 * 错误，以 1003 关闭。
 */
export function socketLink(socket: SocketLike): WorkerLink {
  socket.binaryType = "arraybuffer";
  const input = new PassThrough();
  const listeners: (() => void)[] = [];
  let fired = false;
  const fire = (): void => {
    if (fired) return;
    fired = true;
    input.end();
    for (const listener of listeners) listener();
  };
  socket.addEventListener("message", ((event: { data: unknown }) => {
    const bytes = bytesOf(event.data);
    if (bytes === undefined) {
      socket.close(CLOSE_UNSUPPORTED_DATA, "binary only");
      fire();
      return;
    }
    input.write(bytes);
  }) as (event: never) => void);
  socket.addEventListener("close", fire);
  socket.addEventListener("error", fire);

  const output = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      if (socket.readyState !== SOCKET_OPEN) {
        callback(new Error("link is not open"));
        return;
      }
      try {
        for (
          let offset = 0;
          offset < chunk.byteLength;
          offset += LINK_SLICE_BYTES
        ) {
          socket.send(chunk.subarray(offset, offset + LINK_SLICE_BYTES));
        }
        callback();
      } catch (error) {
        callback(error instanceof Error ? error : new Error(String(error)));
      }
    },
    final(callback) {
      // 写端结束 = 通常的关闭，让对端按「输入读完」收尾。
      if (socket.readyState === SOCKET_OPEN) socket.close(1000, "closed");
      callback();
    },
  });
  // 写失败已经经回调交给了写的人；没有监听者的 `error` 是进程级的未捕获异常，
  // 一次断线不该能把 core 打掉。
  output.on("error", () => {});
  // `readyState` 在套接字还在握手时是 0；握手没成功就关了会走 `close`。
  return {
    input,
    output,
    close: () => {
      try {
        socket.close(1000, "closed");
      } catch {
        // 已经关了。
      }
      fire();
    },
    onClose: (listener) => {
      if (fired) listener();
      else listeners.push(listener);
    },
  };
}
