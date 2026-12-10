/**
 * 配对传输：用已有的配对凭据拨一条到对方 core 的 WebSocket（契约 §144）。
 *
 *  1. 端点：`SourcesService.workerEndpoint` 给地址与会话（直连的 Gateway 地址
 *     或中转的端到端通道，信任锚指纹跟着那条路）；
 *  2. 探测：对方的 `identity/hello` 要有 `remote.link.v1`，`GET
 *     /api/worker/link/state` 报「允许被控」开关；各自一个可读的原因；
 *  3. 换票：`POST /api/identity/ws-ticket`（Bearer），票放进
 *     `Sec-WebSocket-Protocol`；
 *  4. 升级：局域网走 `wss://`（钉扎的 CA），中转走端到端通道里的 `ws` 流——
 *     没有明文退路，与 `relay/e2e/outbound.ts` 的规矩相同。
 *
 * 两条路线都可用时 `SourcesService.session` 已按「先局域网、再中转」选好。
 * 令牌只在内存里，错误信息与日志都不带它们。
 */

import { channelWebSocket } from "@armadra/shared/e2e";
import { WebSocket as Ws } from "ws";

import { CoreFailure } from "../http/errors";
import type { OutboundChannels } from "../relay/e2e/outbound";
import { pinnedAnchor } from "../sources/http-client";
import {
  CLIENT_ORIGIN,
  type SourceAddress,
  type SourceClient,
} from "../sources/source-client";
import { LINK_CAPABILITY, LINK_MAX_PAYLOAD_BYTES } from "./link-host";
import {
  type OpenOptions,
  type SocketLike,
  type WorkerLink,
  type WorkerTransport,
  socketLink,
} from "./transport";
import { RemoteError } from "./worker";

export const TICKET_PROTOCOL = "armadra-ticket.";
const STATE_TIMEOUT_MS = 10_000;
const OPEN_TIMEOUT_MS = 15_000;

/** 配对通道需要的那一点点：端点、对端调用、中转通道。 */
export interface LinkSupport {
  endpoint(sourceId: string): Promise<{
    address: SourceAddress;
    session: {
      readonly accessToken: string;
      readonly httpBase: string;
      readonly wsBase: string;
      readonly via: "direct" | "relayed";
    };
  }>;
  readonly peer: Pick<SourceClient, "capabilities" | "authed">;
  readonly channels?: OutboundChannels | undefined;
  /** 测试：代替真的拨号，给一个已经打开的套接字。 */
  readonly connect?: (url: string, protocols: string[]) => Promise<SocketLike>;
}

/** 对端或网络的失败 → 控制端能读的 `RemoteError`。 */
function describe(error: unknown, name: string): RemoteError {
  if (error instanceof RemoteError) return error;
  if (error instanceof CoreFailure) {
    if (error.code === "source_unauthorized") {
      return new RemoteError(
        403,
        "host_forbidden",
        `${name} 拒绝了这台电脑的会话；重新配对，或确认这是我自己的设备`,
      );
    }
    if (error.code === "source_offline") {
      return new RemoteError(503, "host_offline", `${name} 当前不在线`);
    }
    return new RemoteError(
      503,
      "unavailable",
      `连不上 ${name}（${error.code}）`,
    );
  }
  return new RemoteError(503, "unavailable", `连不上 ${name}`);
}

export class PairedTransport implements WorkerTransport {
  readonly kind = "paired";

  constructor(
    private readonly sourceId: string,
    private readonly name: string,
    private readonly support: () => LinkSupport | undefined,
  ) {}

  private need(): LinkSupport {
    const support = this.support();
    if (support === undefined) {
      throw new RemoteError(501, "unsupported", "这个 core 没有装配配对通道");
    }
    return support;
  }

  async preflight(): Promise<void> {
    const support = this.need();
    try {
      const { address, session } = await support.endpoint(this.sourceId);
      const capabilities = await support.peer.capabilities(
        address,
        STATE_TIMEOUT_MS,
      );
      if (!capabilities.includes(LINK_CAPABILITY)) {
        throw new RemoteError(
          409,
          "host_outdated",
          `${this.name} 的 Armadra 太旧，不支持被控；先升级那台电脑`,
        );
      }
      const state = (await support.peer.authed(
        address,
        "GET",
        "/api/worker/link/state",
        session.accessToken,
        STATE_TIMEOUT_MS,
      )) as { enabled?: unknown } | undefined;
      if (state?.enabled !== true) {
        throw new RemoteError(
          403,
          "host_disabled",
          `${this.name} 没有允许被控；在那台电脑的远程访问里打开「允许我的其他电脑在这里运行」`,
        );
      }
    } catch (error) {
      throw describe(error, this.name);
    }
  }

  async open(options: OpenOptions): Promise<WorkerLink> {
    const support = this.need();
    try {
      const { address, session } = await support.endpoint(this.sourceId);
      const issued = (await support.peer.authed(
        address,
        "POST",
        "/api/identity/ws-ticket",
        session.accessToken,
        STATE_TIMEOUT_MS,
      )) as { ticket?: unknown } | undefined;
      if (typeof issued?.ticket !== "string" || issued.ticket === "") {
        throw new RemoteError(
          503,
          "unavailable",
          `${this.name} 没有发 WebSocket 票`,
        );
      }
      const protocols = [`${TICKET_PROTOCOL}${issued.ticket}`];
      const url = `${session.wsBase}/api/worker/link${options.languageLink ? "?language=1" : ""}`;
      const socket =
        support.connect !== undefined
          ? await support.connect(url, protocols)
          : session.via === "direct"
            ? await this.direct(url, protocols, address)
            : await this.relayed(
                url,
                protocols,
                address,
                session.httpBase,
                support,
              );
      await opened(socket, this.name);
      return socketLink(socket);
    } catch (error) {
      throw describe(error, this.name);
    }
  }

  private async direct(
    url: string,
    protocols: string[],
    address: SourceAddress,
  ): Promise<SocketLike> {
    const ca =
      address.fingerprint === ""
        ? undefined
        : await pinnedAnchor(address.base, address.fingerprint, 10_000);
    return new Ws(url, protocols, {
      perMessageDeflate: false,
      // 对端 Gateway 把原生 App 的来源当 Bearer 模式（契约 §17.4）。
      headers: { origin: CLIENT_ORIGIN },
      maxPayload: LINK_MAX_PAYLOAD_BYTES,
      ...(ca === undefined ? {} : { ca }),
    }) as unknown as SocketLike;
  }

  private async relayed(
    url: string,
    protocols: string[],
    address: SourceAddress,
    base: string,
    support: LinkSupport,
  ): Promise<SocketLike> {
    if (
      support.channels === undefined ||
      address.relayToken === undefined ||
      address.sourceId === undefined
    ) {
      // 没有端到端通道就没有路：不退回明文。
      throw new RemoteError(
        503,
        "unavailable",
        `${this.name} 只能经端到端通道连接`,
      );
    }
    const channel = await support.channels.channel({
      sourceId: address.sourceId,
      base,
      relayToken: address.relayToken,
      fingerprint: address.fingerprint,
    });
    const Socket = channelWebSocket(channel, { origin: null, base });
    return new Socket(url, protocols) as unknown as SocketLike;
  }
}

/** HTTP 升级被拒时的状态行原因 → 稳定码。 */
function refusal(status: number, reason: string, name: string): RemoteError {
  if (status === 403 && reason === "host_disabled") {
    return new RemoteError(403, "host_disabled", `${name} 没有允许被控`);
  }
  if (status === 403) {
    return new RemoteError(
      403,
      "host_forbidden",
      `${name} 不允许这台设备在它上面运行 Worker`,
    );
  }
  if (status === 401) {
    return new RemoteError(
      403,
      "host_forbidden",
      `${name} 不认这份会话；重新配对`,
    );
  }
  return new RemoteError(503, "unavailable", `${name} 拒绝了连接（${status}）`);
}

/** 等套接字打开；握手被拒、出错或提前关闭都抛。 */
export function opened(socket: SocketLike, name: string): Promise<void> {
  return new Promise((resolve, reject) => {
    if (socket.readyState === 1) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      reject(new RemoteError(503, "unavailable", `连接 ${name} 超时`));
      socket.close();
    }, OPEN_TIMEOUT_MS);
    timer.unref();
    const done = (error?: RemoteError): void => {
      clearTimeout(timer);
      if (error === undefined) resolve();
      else reject(error);
    };
    const emitter = socket as unknown as {
      once?: (event: string, listener: (...args: never[]) => void) => void;
    };
    if (typeof emitter.once === "function") {
      emitter.once("unexpected-response", ((
        _request: unknown,
        response: { statusCode?: number; statusMessage?: string },
      ) => {
        done(
          refusal(response.statusCode ?? 0, response.statusMessage ?? "", name),
        );
      }) as never);
    }
    socket.addEventListener("open", (() => done()) as never);
    socket.addEventListener("error", (() =>
      done(new RemoteError(503, "unavailable", `连不上 ${name}`))) as never);
    socket.addEventListener("close", (() =>
      done(
        new RemoteError(503, "unavailable", `${name} 关闭了连接`),
      )) as never);
  });
}
