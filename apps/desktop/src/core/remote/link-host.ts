/**
 * 被控端：`GET /api/worker/link`（契约 §144）。
 *
 * 控制端用已有的配对凭据升级一条 WebSocket 到这里；准入之后本机起一个
 * `worker --stdio` 子进程，把套接字与子进程的 stdio 接在一起。Worker 协议不
 * 变——这条链路与 `ssh … worker --stdio` 的差别只有字节从哪来。
 *
 * 准入有四道，缺一不可，且都在升级之前答 HTTP 状态：
 *
 *  1. 路由门：全局权限 `host:execute`（`http/route-scopes.ts`），只在 owner 的
 *     全量授权里，不进任何分享角色；
 *  2. 主体是 owner，且会话绑着一台配对设备（浏览器 Cookie 会话、回环上没有
 *     身份的请求都不行）；
 *  3. 这台电脑的开关 `host.allowExecute`（`worker-settings.json`）开着，缺省
 *     关闭；
 *  4. 同一台控制端同一种连接（控制 / 语言）同时最多一条，后到的顶掉前一条。
 *
 * 关开关、撤销设备、会话失效都会关掉现存的链路：撤销由 `http/server.ts` 的长
 * 连接复核以 4403 关流，开关由 {@link WorkerLinkHost.closeAll} 关。
 *
 * 子进程用自己的状态目录（`<数据目录>/worker-state/<控制端设备>`），不开数据库、
 * 不碰本机自己的画布；它的生命周期就是链路的生命周期（套接字关了关 stdin，
 * Worker 照既有规矩退出）。令牌与会话密钥不进日志，也不进子进程的环境。
 */

import { type ChildProcess, spawn } from "node:child_process";
import { join } from "node:path";

import type { WebSocket } from "ws";

import { audit } from "../identity/audit";
import { isOwner } from "../identity/authorize";
import { type RequestIdentity, requestIdentity } from "../identity/gate";
import type { CoreRequest } from "../http/router";
import { socketLink, type SocketLike } from "./transport";

/** 能力名：目标 core 支持 `/api/worker/link`，由 `identity/hello` 声明。 */
export const LINK_CAPABILITY = "remote.link.v1";

export const LINK_PATH = "/api/worker/link";
export const LINK_STATE_PATH = "/api/worker/link/state";

/** 套接字关闭码。 */
export const CLOSE_LINK_REPLACED = 4409;
export const CLOSE_LINK_DISABLED = 4403;

/** 子进程在链路关闭后得到多久自行退出，超过就杀（只杀自己起的那个）。 */
export const CHILD_GRACE_MS = 5_000;

/** 一条链路的单消息上限（写端按 1 MiB 切片，留足余量）。 */
export const LINK_MAX_PAYLOAD_BYTES = 4 * 1024 * 1024;

export interface WorkerSpawn {
  readonly stateDir: string;
  readonly languageLink: boolean;
}

export interface WorkerLinkHostOptions {
  /** 这台电脑允许被控吗（每次现读，改设置即时生效）。 */
  readonly allowed: () => boolean;
  readonly dataDir: string;
  /** 起 `worker --stdio`；测试换成本地的假 Worker。 */
  readonly spawnWorker?: (options: WorkerSpawn) => ChildProcess;
  readonly graceMs?: number;
}

export type LinkRefusal = "host_forbidden" | "host_disabled";

/** 状态码：缺身份、非 owner、非设备会话 403 `host_forbidden`；开关关 403 `host_disabled`。 */
export const REFUSAL_STATUS = 403;

interface OpenLink {
  readonly socket: WebSocket;
  readonly child: ChildProcess;
}

function safeSegment(value: string): string {
  return value.replace(/[^A-Za-z0-9_-]/gu, "_").slice(0, 64) || "device";
}

/** 子进程的环境：去掉 `ARMADRA_*`（含壳给 core 的私有通道），让 Electron 当 Node 用。 */
export function workerEnvironment(
  source: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(source)) {
    if (key.startsWith("ARMADRA_")) continue;
    env[key] = value;
  }
  env.ELECTRON_RUN_AS_NODE = "1";
  return env;
}

export function defaultSpawn(
  entry: string,
): (options: WorkerSpawn) => ChildProcess {
  return ({ stateDir, languageLink }) =>
    spawn(
      process.execPath,
      [
        entry,
        "worker",
        "--stdio",
        "--mode",
        "paired",
        "--state-dir",
        stateDir,
        ...(languageLink ? ["--language-link"] : []),
      ],
      {
        stdio: ["pipe", "pipe", "pipe"],
        env: workerEnvironment(process.env),
      },
    );
}

export class WorkerLinkHost {
  private readonly links = new Map<string, OpenLink>();
  private readonly spawnWorker: (options: WorkerSpawn) => ChildProcess;

  constructor(private readonly options: WorkerLinkHostOptions) {
    this.spawnWorker =
      options.spawnWorker ??
      defaultSpawn(
        process.env.ARMADRA_CORE_ENTRY ?? (process.argv[1] as string),
      );
  }

  get enabled(): boolean {
    return this.options.allowed();
  }

  /** 现在开着几条链路（状态页与测试用）。 */
  get open(): number {
    return this.links.size;
  }

  /** 主体门（上面的 2）；`undefined` 是放行。 */
  identityRefusal(
    identity: RequestIdentity | undefined,
  ): "host_forbidden" | undefined {
    if (identity === undefined) return "host_forbidden";
    if (!isOwner(identity.subject)) return "host_forbidden";
    if (identity.device === undefined) return "host_forbidden";
    return undefined;
  }

  /** 升级之前的准入：答 HTTP 状态，或放行。 */
  admit(
    _request: CoreRequest,
  ): { readonly status: number; readonly reason: LinkRefusal } | undefined {
    const refused = this.identityRefusal(requestIdentity());
    if (refused !== undefined) {
      return { status: REFUSAL_STATUS, reason: refused };
    }
    if (!this.enabled) {
      return { status: REFUSAL_STATUS, reason: "host_disabled" };
    }
    return undefined;
  }

  /** 准入之后：起 Worker 并把两端接上。 */
  attach(socket: WebSocket, request: CoreRequest): void {
    const identity = requestIdentity();
    const deviceId = identity?.device?.deviceId ?? "";
    const language = request.query.get("language") === "1";
    if (deviceId === "" || !this.enabled) {
      socket.close(CLOSE_LINK_DISABLED, "host_disabled");
      return;
    }
    const key = `${deviceId}:${language ? "language" : "control"}`;
    this.links.get(key)?.socket.close(CLOSE_LINK_REPLACED, "replaced");

    const stateDir = join(
      this.options.dataDir,
      "worker-state",
      safeSegment(deviceId),
    );
    let child: ChildProcess;
    try {
      child = this.spawnWorker({ stateDir, languageLink: language });
    } catch {
      socket.close(1011, "worker_start_failed");
      return;
    }
    const opened: OpenLink = { socket, child };
    this.links.set(key, opened);
    audit({
      action: "worker.link.open",
      deviceId,
      detail: { language },
    });

    const link = socketLink(socket as unknown as SocketLike);
    const stdin = child.stdin;
    const stdout = child.stdout;
    if (stdin === null || stdout === null) {
      child.kill();
      socket.close(1011, "worker_start_failed");
      this.links.delete(key);
      return;
    }
    // Worker 的诊断留在目标机，不上链路：stderr 只是读掉，免得管道写满。
    child.stderr?.resume();
    link.input.pipe(stdin);
    stdout.on("data", (chunk: Buffer) => {
      if (!link.output.destroyed) link.output.write(chunk);
    });
    stdin.on("error", () => {});

    let exited = false;
    const finish = (): void => {
      if (this.links.get(key) === opened) this.links.delete(key);
      audit({ action: "worker.link.close", deviceId, detail: { language } });
    };
    child.once("exit", () => {
      exited = true;
      link.close();
    });
    child.once("error", () => link.close());
    link.onClose(() => {
      finish();
      stdin.end();
      if (exited) return;
      const timer = setTimeout(() => {
        if (!exited) child.kill();
      }, this.options.graceMs ?? CHILD_GRACE_MS);
      timer.unref();
      child.once("exit", () => clearTimeout(timer));
    });
  }

  /** 开关关了：断开所有现存链路。 */
  closeAll(): void {
    for (const { socket } of [...this.links.values()]) {
      socket.close(CLOSE_LINK_DISABLED, "host_disabled");
    }
  }
}
