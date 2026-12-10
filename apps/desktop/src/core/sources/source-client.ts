/**
 * 对另一台 core 的调用：配对、换票、hello、经中继的 `cloud/login`（契约 §3、
 * §17.3、§24、§31）。外呼登记 `net/outbound.ts` 的 `sourceGateway`。
 *
 * 本机 core 在这里扮演原生 App：`Origin: https://localhost`，对端 Gateway 把它
 * 当 Bearer 模式（§17.4）——密钥在响应体的 `native` 里，不发 Cookie、不要 CSRF。
 * 经中继时多带 `Armadra-Relay-Token`（cloud-api §7）。
 */

import { fail } from "../http/errors";
import type { OutboundAnswer, OutboundRequest, Transport } from "./http-client";

/** 本机 core 对别的源自称的来源：原生 App 的那一个，走 Bearer 模式。 */
export const CLIENT_ORIGIN = "https://localhost";

export const RELAY_TOKEN_HEADER = "armadra-relay-token";

export interface SourceAddress {
  /** Gateway 来源，或中继的 `relayBaseUrl`（带 `/s/<sourceId>` 路径）。 */
  readonly base: string;
  /** 信任锚指纹；空 = 系统信任。 */
  readonly fingerprint: string;
  /** 经中继时的令牌。 */
  readonly relayToken?: string;
  /**
   * 经中继时对端的 `sourceId`（缺省从 `base` 的 `/s/<sourceId>` 取）：经中继的请求
   * 只走端到端通道（契约 §78），会话绑本机设备钥。
   */
  readonly sourceId?: string;
  /** 第一次经访客链接加入：邀请令牌作 m3 的 `proof`（契约 §80）。 */
  readonly proofSecret?: Uint8Array;
  /** 链接片段给出的对端身份指纹前缀（不走 TOFU）。 */
  readonly identityFp?: string;
}

/** 经端到端通道发一个请求。 */
export type ChannelRequest = (
  address: Required<
    Pick<SourceAddress, "base" | "fingerprint" | "relayToken" | "sourceId">
  > &
    Pick<SourceAddress, "proofSecret" | "identityFp">,
  request: OutboundRequest,
) => Promise<{ answer: OutboundAnswer; sas: string }>;

/** 中继源基址里的 `sourceId`（`…/s/<sourceId>`）；不是这个形状答 `undefined`。 */
function relayedSourceId(base: string): string | undefined {
  try {
    return /\/s\/([0-9a-f]{32})\/?$/.exec(new URL(base).pathname)?.[1];
  } catch {
    return undefined;
  }
}

export interface NativeCredentials {
  readonly hostId: string;
  readonly deviceId: string;
  readonly accessToken: string;
  readonly refreshToken: string;
  readonly accessExpiresAtMs: number;
  /** 这把会话是谁：设备显示名或主体名，只作提示。 */
  readonly principalHint: string;
  /**
   * `cloud/login` 答的分享信息（契约 §68）：分享方 core 报的主人名字、这个人经这个
   * 签发方拿到的角色与到期。旧对端、owner 自己登录时没有。
   */
  readonly share?: CloudLoginShare;
}

/** `cloud/login` 的 `share`（契约 §68）。 */
export interface CloudLoginShare {
  readonly ownerName: string;
  /** viewer / editor / operator / driver；对端报了别的是空串。 */
  readonly role: "" | "viewer" | "editor" | "operator" | "driver";
  /** 0 = 不过期。 */
  readonly expiresAtMs: number;
}

const SHARE_ROLES = new Set(["viewer", "editor", "operator", "driver"]);

/** 对端报的 `share`：形状不对就当没报（只作展示，不参与授权）。 */
function shareOf(value: unknown): CloudLoginShare | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const share = value as Record<string, unknown>;
  const role = str(share.role);
  const expires = share.expiresAtMs;
  return {
    ownerName: str(share.ownerName).trim().slice(0, 128),
    role: SHARE_ROLES.has(role) ? (role as CloudLoginShare["role"]) : "",
    expiresAtMs:
      typeof expires === "number" && Number.isFinite(expires) && expires > 0
        ? Math.floor(expires)
        : 0,
  };
}

export interface PairTicket {
  readonly origin: string;
  readonly ticket: string;
  readonly fingerprint: string;
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : {};
}

function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function credentialsOf(body: unknown, hint?: string): NativeCredentials {
  const answer = record(body);
  const session = "session" in answer ? record(answer.session) : answer;
  const native = record(session.native);
  const device = record(session.device);
  const accessToken = str(native.accessToken);
  const refreshToken = str(native.refreshToken);
  if (accessToken === "" || refreshToken === "") {
    throw fail("source_unauthorized", "对端没有发原生会话");
  }
  const expires = session.expiresAtUnixMs;
  return {
    hostId: str(session.hostId),
    deviceId: str(device.deviceId),
    accessToken,
    refreshToken,
    accessExpiresAtMs:
      typeof expires === "number" && Number.isFinite(expires) ? expires : 0,
    principalHint: (hint ?? str(device.displayName)).slice(0, 256),
  };
}

/** 对端的失败 → 契约 §33 的码。对端原话不透传。 */
function rejected(status: number, body: unknown): never {
  const code = str(record(body).code);
  switch (code) {
    case "cloud_account_unlinked":
      throw fail("cloud_account_unlinked", "这个账号还没有关联到这台机器");
    case "source_offline":
      throw fail("source_offline", "这台机器当前不在线");
    // 按链接加入时邀请被拒（已用完、已撤销、与链接不符），或这台机器已不认这个远程服务。
    case "invitation_invalid":
      throw fail("invitation_invalid", "邀请无效或已用完");
    case "cloud_not_registered":
      throw fail("cloud_not_registered", "这台机器没有登记到这个远程服务");
    case "rate_limited":
    case "RESOURCE_EXHAUSTED":
      throw fail("rate_limited", "对端限流，请稍后重试");
    case "pairing_code_invalid":
    case "pairing_code_disabled":
    case "origin_mismatch":
      throw fail("source_unauthorized", "配对码无效或已过期");
    default:
      break;
  }
  if (status === 401 || status === 403 || status === 404) {
    throw fail("source_unauthorized", "对端拒绝了这份凭据");
  }
  if (status === 503) throw fail("source_offline", "这台机器当前不在线");
  throw fail("source_unreachable", `对端没能完成请求（${status}）`);
}

export class SourceClient {
  constructor(
    private readonly transport: Transport,
    /** 端到端通道（契约 §78）；不给时经中继的请求一律失败。 */
    private readonly channel?: ChannelRequest,
  ) {}

  private async call(
    address: SourceAddress,
    method: "GET" | "POST",
    path: string,
    timeoutMs: number,
    body?: unknown,
    bearer?: string,
  ): Promise<unknown> {
    const headers: Record<string, string> = { origin: CLIENT_ORIGIN };
    if (bearer !== undefined) headers.authorization = `Bearer ${bearer}`;
    const request: OutboundRequest = {
      method,
      url: `${address.base}${path}`,
      fingerprint: address.fingerprint,
      timeoutMs,
      headers,
      ...(body === undefined ? {} : { body }),
    };
    const { relayToken } = address;
    const sourceId = address.sourceId ?? relayedSourceId(address.base);
    // 经中继只走端到端通道（契约 §78），没有明文退路。
    let sealed: { answer: OutboundAnswer; sas: string } | null = null;
    if (relayToken !== undefined && relayToken !== "") {
      if (this.channel === undefined || sourceId === undefined)
        throw fail("source_unreachable", "经中转只走端到端通道");
      sealed = await this.channel(
        {
          base: address.base,
          fingerprint: address.fingerprint,
          relayToken,
          sourceId,
          ...(address.proofSecret === undefined
            ? {}
            : { proofSecret: address.proofSecret }),
          ...(address.identityFp === undefined
            ? {}
            : { identityFp: address.identityFp }),
        },
        request,
      );
    }
    const answer = sealed?.answer ?? (await this.transport(request));
    if (answer.status >= 200 && answer.status < 300) return answer.body;
    // 这台设备在对端待确认（契约 §77）：把校验码交给页面，人在那台电脑上核对。
    const refusal = record(answer.body);
    if (sealed !== null && refusal.code === "device_pending") {
      const pendingId = str(record(refusal.details).pendingId);
      throw fail("device_pending", "等那台电脑的主人核对校验码", {
        pendingId,
        sas: sealed.sas,
        sourceId: sourceId ?? "",
      });
    }
    if (refusal.code === "device_rejected") {
      throw fail("device_rejected", "那台电脑的主人没有允许这台设备");
    }
    return rejected(answer.status, answer.body);
  }

  /** `GET /api/identity/hello`：对端是谁。 */
  async hello(
    address: SourceAddress,
    timeoutMs: number,
  ): Promise<{ hostId: string; hostName: string }> {
    const body = record(
      await this.call(address, "GET", "/api/identity/hello", timeoutMs),
    );
    const hostId = str(body.hostId);
    if (!/^[0-9a-f]{32}$/.test(hostId)) {
      throw fail("source_unreachable", "这个地址不是一台 Armadra core");
    }
    // 对端的「主机名称」（契约 §61）；旧 core 不报是空串。
    return { hostId, hostName: str(body.hostName).trim().slice(0, 128) };
  }

  /** `GET /api/identity/hello` 报的能力名（契约 §3）；旧对端不报是空数组。 */
  async capabilities(
    address: SourceAddress,
    timeoutMs: number,
  ): Promise<string[]> {
    const body = record(
      await this.call(address, "GET", "/api/identity/hello", timeoutMs),
    );
    return Array.isArray(body.capabilities)
      ? body.capabilities.filter(
          (one): one is string => typeof one === "string",
        )
      : [];
  }

  /** 带访问令牌的一次调用（配对通道的状态与 WS 票，契约 §144）。 */
  async authed(
    address: SourceAddress,
    method: "GET" | "POST",
    path: string,
    accessToken: string,
    timeoutMs: number,
  ): Promise<unknown> {
    return await this.call(
      address,
      method,
      path,
      timeoutMs,
      undefined,
      accessToken,
    );
  }

  /** 8 位配对码换票（§24.2）。 */
  async exchangeCode(
    address: SourceAddress,
    code: string,
  ): Promise<PairTicket> {
    const body = record(
      await this.call(
        address,
        "POST",
        "/api/gateway/pairing-code/exchange",
        10_000,
        { code },
      ),
    );
    return {
      origin: str(body.origin),
      ticket: str(body.ticket),
      fingerprint: str(body.fingerprint),
    };
  }

  /** `POST /api/identity/pair`：票换原生会话。 */
  async pair(
    address: SourceAddress,
    ticket: string,
  ): Promise<NativeCredentials> {
    return credentialsOf(
      await this.call(address, "POST", "/api/identity/pair", 10_000, {
        ticket,
      }),
    );
  }

  /** `POST /api/identity/session/refresh`：旋转刷新令牌。 */
  async refresh(
    address: SourceAddress,
    refreshToken: string,
  ): Promise<NativeCredentials> {
    return credentialsOf(
      await this.call(
        address,
        "POST",
        "/api/identity/session/refresh",
        10_000,
        {},
        refreshToken,
      ),
    );
  }

  /**
   * `POST /api/identity/cloud/login`（§31）：断言换原生会话。按分享链接加入时
   * 多带邀请令牌（§31.3：没映射过的远程服务账号凭它建成员）；重登时带当前会话的
   * 刷新令牌，限寿会话在同一会话 id 上续（§31.3「续同一会话」，§88.2）。
   */
  async cloudLogin(
    address: SourceAddress,
    assertion: string,
    invitationToken?: string,
    refreshToken?: string,
  ): Promise<NativeCredentials> {
    const body = record(
      await this.call(address, "POST", "/api/identity/cloud/login", 10_000, {
        assertion,
        ...(invitationToken === undefined ? {} : { invitationToken }),
        ...(refreshToken === undefined ? {} : { refreshToken }),
      }),
    );
    const credentials = credentialsOf(
      body,
      str(record(body.principal).displayName),
    );
    const share = shareOf(body.share);
    return share === undefined ? credentials : { ...credentials, share };
  }
}
