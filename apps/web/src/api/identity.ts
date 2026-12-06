import { z } from "zod";
import { devicePlatformSchema } from "@armadra/shared";

import {
  HostNativeSessionError,
  type NativeSessionFailure,
  fetchNativeTicket,
  isNativeShell,
} from "../host/native-session";
import {
  type StoredVia,
  isNativeApp,
  nativeBridge,
} from "../mobile/native-bridge";
import { backoffCeiling } from "../lib/backoff";
import { localSource } from "./source";
import { revokeAbandonedSession } from "./session-revoker";
import {
  type SessionTokens,
  createSessionTokens,
} from "../sources/session-tokens";

/**
 * 身份面的客户端 —— core 的 `/api/identity/*`（typescript-core D9）。
 *
 * 形状与错误信封（`{ code, message }`）写在
 * `docs/contracts/core-json-api.md` §3，所以这里不需要生成码，只需要一份 zod。
 *
 * 两条传输，选哪一条由环境决定，不由调用方决定：
 *
 *  - **桌面壳**：页面停在壳的回环 HTTP 静态服务上，core 在另一个回环端口。
 *    Cookie 按 host 不按 port 隔离，所以这条路上根本不能用 Cookie 会话；壳经
 *    preload 桥签一张两分钟的票，页面拿它换一份只在内存里的 Bearer 凭据。
 *  - **服务器壳**：页面由 core 自己托管，是一个真正的浏览器会话——HttpOnly
 *    Cookie + 双提交的 CSRF 头。配对材料从地址栏的 `#pair=<票>` 来。
 *
 * 凭据只在内存里：不写 localStorage、不进 URL、不发往本源以外的任何地方。
 * 原生 App（Capacitor，架构 §7）走和桌面壳同一种 Bearer 传输，区别只是两把
 * 密钥另存一份在设备钥匙串里（`mobile/native-bridge.ts`），App 重开不用重新配对。
 * 服务器壳上同一浏览器里的几个窗口共用一条 Cookie 会话，也就共用一枚 CSRF：
 * 谁换了新的，经同源的 `BroadcastChannel` 告诉其它窗口（见下面的「多窗口」）。
 * 中继托管的页面（`sources/hosted.ts`）同样走 Bearer：经中继 `cloud/login` 换来
 * 的会话在它的保管处（{@link setHostedSession}）：访问令牌只在内存，刷新令牌另记
 * 在这个标签页的 `sessionStorage` 供刷新后续上，关标签即丢、登出即清。
 */

const PREFIX = "/api/identity/";

/* --------------------------------- 形状 ---------------------------------- */

const scopeSchema = z.object({
  permission: z.string(),
  workspaceId: z.string().default(""),
  executionHostId: z.string().default(""),
});

const deviceSchema = z.object({
  deviceId: z.string(),
  principalId: z.string().default(""),
  displayName: z.string().default(""),
  role: z.string().default("owner"),
  createdAtUnixMs: z.number().default(0),
  revision: z.number().default(0),
});

/** 一份已认证的会话。密钥不在里面——原生传输的那两把在 `native` 里。 */
export const identitySessionSchema = z.object({
  hostId: z.string(),
  device: deviceSchema,
  scopes: z.array(scopeSchema).default([]),
  expiresAtUnixMs: z.number().default(0),
  csrfToken: z.string().optional(),
  native: z
    .object({ accessToken: z.string(), refreshToken: z.string() })
    .optional(),
});

export type IdentitySession = z.infer<typeof identitySessionSchema>;
export type IdentityScope = z.infer<typeof scopeSchema>;
export type IdentityDevice = z.infer<typeof deviceSchema>;

/**
 * `GET /api/identity/hello`。
 *
 * `capabilities` 是各域装配时报上来的能力名，页面据此判断一个面在不在——
 * 旧版本的沉默不是承诺，所以缺名字一律当「没有」。
 */
export const identityHelloSchema = z
  .object({
    protocol: z
      .object({ major: z.number(), minor: z.number() })
      .default({ major: 0, minor: 0 }),
    hostId: z.string().default(""),
    hostInstanceId: z.string().default(""),
    capabilities: z.array(z.string()).default([]),
    maxFrameBytes: z.number().default(0),
  })
  // 线上叫 `hostId`（core 的 JSON，契约不动）；页面里它是这台 core 的源标识，
  // 叫 `sourceId`，与执行主机的 `executionHostId` 分开。
  .transform(({ hostId, ...rest }) => ({ ...rest, sourceId: hostId }));

export type IdentityHello = z.infer<typeof identityHelloSchema>;

export const identityDevicesSchema = z.object({
  devices: z.array(
    z.object({
      deviceId: z.string(),
      principalId: z.string().default(""),
      name: z.string().default(""),
      role: z.string().default("owner"),
      epoch: z.number().default(0),
      createdAtMs: z.number().default(0),
      revokedAtMs: z.number().default(0),
      /** 由最近那个会话的 UA 归出的平台（契约 §18.4）；没有会话时不带。 */
      platform: devicePlatformSchema.optional().catch(undefined),
      /** 这台设备所有会话里最晚的活动；没记过时不带。 */
      lastSeenAtMs: z.number().optional(),
    }),
  ),
  nextId: z.string().default(""),
  hasMore: z.boolean().default(false),
});

export type IdentityDevicePage = z.infer<typeof identityDevicesSchema>;

/** core 拒绝时的稳定代码与说明。 */
export class IdentityRequestError extends Error {
  readonly name = "IdentityRequestError";
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    /** 429 的 `Retry-After`（秒）；没有时 0。 */
    readonly retryAfterSeconds = 0,
  ) {
    super(message || code);
  }
}

/** 传输本身没走通（离线、core 没起来）。和「core 拒绝了」是两件事。 */
export class IdentityTransportError extends Error {
  readonly name = "IdentityTransportError";
  constructor(cause?: unknown) {
    super("The identity surface could not be reached.", { cause });
  }
}

/**
 * 一次在途的请求回来时，凭据已经被重置（登出、换会话）：它的结果作废，不写回
 * 任何凭据，也不通知订阅者。不是 core 的拒绝，也不是网络故障。
 */
export class IdentitySupersededError extends Error {
  readonly name = "IdentitySupersededError";
  constructor() {
    super("The identity session ended while this request was in flight.");
  }
}

/* ------------------------------ 内存里的凭据 ------------------------------ */

/**
 * 重置代数。每次 {@link resetIdentityCredentials} 加一；在途的刷新与换票发出时
 * 记下当时的代数，回来时不符就丢弃，免得登出之后又把令牌写回、又「登录」回来。
 */
let generation = 0;

/** `core/identity/http.ts` 用同一个形状校验：32 字节 base64url。 */
const SECRET = /^[A-Za-z0-9_-]{43}$/;

/**
 * 本机源的会话（桌面壳与原生 App 是 Bearer；服务器壳托管的页面只有 CSRF，
 * 令牌在 Cookie 里）。远程源的凭据不在这里，在 `sources/credentials.ts`。
 */
const tokens: SessionTokens = createSessionTokens();
let csrf = "";
/** 访问密钥的到期时刻（毫秒）；不知道是 0。 */
let renewing: Promise<string> | null = null;
/**
 * 换不来 CSRF（没有会话、背后不是 core）之后多久再换：1 秒起翻倍，封顶 30 秒。
 * 写请求每次都先要一枚，不退避的话没有会话的页面每个写请求都会打一次
 * `session/csrf`。拿到任何一枚（登录、注册、配对、换票）就归零。
 */
const CSRF_RETRY = { baseMs: 1_000, capMs: 30_000 } as const;
let csrfFailures = 0;
let csrfRetryAt = 0;

function clearCsrfBackoff(): void {
  csrfFailures = 0;
  csrfRetryAt = 0;
}

/**
 * `session/csrf` 明确答了「换不了」：没有会话（401 / 403），或者背后根本不是
 * core（404 / 405、答了一页 HTML 解不出来）。网络错误、5xx、429 不算。
 */
function csrfRenewalRefused(error: unknown): boolean {
  if (error instanceof IdentityRequestError)
    return [401, 403, 404, 405].includes(error.status);
  return error instanceof z.ZodError;
}
const listeners = new Set<(change: IdentityChange) => void>();

/**
 * 会话变了哪一种（ui-acp-refresh §7.3 E-2）。订阅者按它决定动静多大：
 *
 *   * `appeared`：从没有会话到有了（配对、登录、过期后重新接上）；
 *   * `switched`：换了一个人或一台设备的会话；
 *   * `gone`：没有会话了（登出、壳签不出票）；
 *   * `rotated`：还是同一条会话，只是换了一枚 CSRF 或续了访问密钥——core 每次
 *     刷新都换 CSRF，桌面壳约每 13 分钟续一次，这些都不该让页面重取。
 */
export type IdentityChange = "appeared" | "gone" | "switched" | "rotated";

/** 这条会话是谁的（主机 · 人 · 设备）；`null` 是还没有、或已经没了。 */
let owner: string | null = null;
/**
 * `forgetCsrf` 刚清掉了手里那枚：接下来拿到的新令牌是换票，不是新会话。
 */
let forgotten = false;

/**
 * 会话变了（配对成功、刷新、登出）时通知一次，带上变的是哪一种。
 *
 * 配对之前页面上的每一次 `/api` 请求都会被拒掉，那些失败会留在 React Query
 * 的缓存里；配对成功之后不重新取一遍，用户看到的就是一个刚登录完却写着
 * 「已断开」的界面。返回退订函数。
 */
export function onIdentitySessionChange(
  listener: (change: IdentityChange) => void,
): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function announce(change: IdentityChange): void {
  for (const listener of [...listeners]) {
    try {
      listener(change);
    } catch {
      /* 一个订阅者出错不该拖垮其它订阅者。 */
    }
  }
}

/* ------------------------------- 多窗口 -------------------------------- */

/**
 * 同一浏览器的几个窗口是**同一条会话**，core 每条会话只认一枚 CSRF，而
 * `session/csrf` 每换一次就把上一枚作废。各窗口各换各的，就是互相作废：
 * 新开的窗口换一枚，先开的那个下一次写就 403，它再换一枚，又轮到新窗口
 * 403……「403 → 换一枚 → 重发一次」在两边同时换的时候也救不回来，新窗口
 * 打开工作空间的那次写落空，画布就停在空白上。
 *
 * 所以换出来的新令牌经同源的 `BroadcastChannel` 告诉其它窗口，它们直接改用；
 * 真要去换的时候先拿同一把 Web Lock，拿到锁再看一眼是不是别的窗口刚换过。
 * 令牌仍然只在各窗口的内存里，不落任何存储。没有这两样 API 的环境退回各窗口
 * 各管各的。只管 Cookie 会话：Bearer 传输（桌面壳、原生 App）里每个窗口各有
 * 自己的会话、写请求也不带 CSRF 头，既不广播也不采用。
 */
const CSRF_CHANNEL = "armadra.identity.csrf";
const CSRF_RENEW_LOCK = "armadra.identity.csrf-renew";

const csrfChannel: BroadcastChannel | null =
  typeof BroadcastChannel === "function"
    ? new BroadcastChannel(CSRF_CHANNEL)
    : null;
csrfChannel?.addEventListener("message", (event: MessageEvent) => {
  const token = (event.data as { csrf?: unknown } | null)?.csrf;
  if (typeof token === "string") adoptCsrf(token);
});

/** 别的窗口换来的令牌：直接改用，不再往外转。 */
function adoptCsrf(value: string): void {
  // Bearer 传输（桌面壳、原生 App）每个窗口是自己的会话，不发 CSRF 头，
  // 别人的令牌与它无关。
  if (bearerTransport()) return;
  if (!SECRET.test(value) || value === csrf) return;
  const had = csrf !== "";
  csrf = value;
  clearCsrfBackoff();
  const renewed = forgotten;
  forgotten = false;
  // 本来没有令牌的窗口这才算有了会话；已经有的只是换了一枚，不算会话变化。
  // 自己刚因为 403 丢掉一枚的窗口也一样：那是换票，不是新会话。
  if (!had) announce(renewed ? "rotated" : "appeared");
}

/** 在跨窗口的那把锁里跑；没有 Web Locks 时直接跑。 */
function withRenewLock<T>(
  task: () => Promise<T>,
  name: string = CSRF_RENEW_LOCK,
): Promise<T> {
  const locks = typeof navigator === "undefined" ? undefined : navigator.locks;
  if (!locks?.request) return task();
  return locks.request(name, task) as Promise<T>;
}

/** 记住（或作废）一枚刚拿到的 CSRF 令牌；新的一枚告诉其它窗口。 */
export function rememberCsrf(value: string): void {
  const change = storeCsrf(value);
  if (change !== null) announce(change);
}

/** 换上一枚 CSRF，答这算哪一种会话变化；没变答 `null`。不通知。 */
function storeCsrf(value: string): IdentityChange | null {
  const next = SECRET.test(value) ? value : "";
  const previous = csrf;
  const renewed = forgotten;
  csrf = next;
  forgotten = false;
  if (next) clearCsrfBackoff();
  if (next === previous) return null;
  if (next && !bearerTransport()) csrfChannel?.postMessage({ csrf: next });
  if (next === "") return "gone";
  return previous === "" && !renewed ? "appeared" : "rotated";
}

/**
 * 收到 403 后作废本地这枚，下一次写请求会重新取。给了 `rejected` 时只在手里
 * 还是被拒的那一枚才作废：别的窗口这期间已经换来了新的，就留着用。
 */
export function forgetCsrf(rejected?: string): void {
  if (rejected !== undefined && rejected !== csrf) return;
  if (csrf !== "") forgotten = true;
  csrf = "";
}

/**
 * 一次写请求带着 `rejected` 被 403 了：给出该重发用的那枚。别的窗口已经换过
 * 并告诉了这里，就用它，不再换（再换一次又会作废那个窗口手里的）；否则作废
 * 本地这枚，在锁里换一枚。
 */
export async function replaceRejectedCsrf(rejected: string): Promise<string> {
  forgetCsrf(rejected);
  return ensureCsrf();
}

/** 仅供测试与 `api/request.ts` 读取当前内存值。 */
export function currentCsrf(): string {
  return csrf;
}

/** 测试与登出后重置：丢掉全部内存凭据。 */
export function resetIdentityCredentials(): void {
  generation += 1;
  clearPreviousSession();
  csrf = "";
  owner = null;
  forgotten = false;
  tokens.clear();
  renewing = null;
  refreshing = null;
  clearCsrfBackoff();
  cookieRenewal = null;
  shellFailure = null;
  clearShellRefresh();
  clearCookieRefresh();
}

/**
 * 取一枚可用的 CSRF 令牌。
 *
 * 刷新页面后内存里什么都没有，此时凭仍然有效的 refresh Cookie 向
 * `session/csrf` 重新取一枚（这会轮换，所以只在没有时才取）。没有会话时返回
 * 空字符串，由调用方照常发请求——被拒绝是 core 的事，前端不在这里替它判断。
 */
export async function ensureCsrf(): Promise<string> {
  // 有一次换票在途：它落地时服务器会把上一枚作废，包括刚由登录、注册答出来的
  // 那一枚。注册前页面一直在轮询 `session/csrf`（401），会话一建好，在途的那条
  // 带着新 Cookie 落地就是一次真换票；这时把手里的令牌交出去，第一批 RPC 就在
  // 换票落地前后各发一半，落在后面的被 403。所以先等它落地，再看手里是哪一枚。
  if (renewing !== null) await renewing;
  if (csrf) return csrf;
  // 刚换过没换来：退避期内不再问，照常答空（被拒是 core 的事）。
  if (Date.now() < csrfRetryAt) return "";
  // 等锁的这段时间里别的窗口可能已经换好并告诉了这里：拿到锁先看一眼。
  renewing ??= withRenewLock(() => (csrf ? Promise.resolve(csrf) : renewCsrf()))
    .catch((error: unknown) => {
      // 只有明确的答复才退避：网络断了、core 正在重启（5xx、429）时马上再换得
      // 上，退避会让请求层把一次能续上的 401 交出去。
      if (csrfRenewalRefused(error)) {
        csrfRetryAt = Date.now() + backoffCeiling(csrfFailures, CSRF_RETRY);
        csrfFailures += 1;
      }
      return "";
    })
    .finally(() => {
      renewing = null;
    });
  return renewing;
}

/**
 * 走 Bearer 传输的三种环境：桌面壳（票换会话）、原生 App（钥匙串里的会话）与
 * 中继托管的页面（断言换来的会话）。都不用 Cookie；写请求不带 CSRF 头。刷新
 * 与登出在 Bearer 模式下 core 不核 CSRF（契约 §17.4），所以桌面壳不带；其余
 * 环境有就带上，兼容仍然核它的旧版 core。
 */
function bearerTransport(): boolean {
  return isNativeShell() || isNativeApp() || hosted !== null;
}

/* ----------------------------- 中继托管的页面 ----------------------------- */

/** 中继托管页面上这一个源的会话保管处（`sources/hosted.ts`，只在内存）。 */
export interface HostedSessionStore {
  load(): Promise<
    | {
        readonly accessToken: string;
        readonly refreshToken: string;
        readonly expiresAtMs: number;
        readonly csrfToken?: string;
      }
    | undefined
  >;
  save(session: {
    accessToken: string;
    refreshToken: string;
    expiresAtMs: number;
    csrfToken?: string;
  }): void;
  clear(): void;
  /** 刷新令牌也被拒：经远程服务重取断言、重新 `cloud/login`；成功答 `true`。 */
  recover?(): Promise<boolean>;
}

let hosted: HostedSessionStore | null = null;

/** 中继托管的页面挂上一个源时装上；`null` 卸掉。 */
export function setHostedSession(store: HostedSessionStore | null): void {
  hosted = store;
}

/**
 * 把保管处里的会话读回内存；读到返回 `true`。`notify`：会话是在身份面之外换的（授予
 * 同步的重登），读回后照「轮换」通知订阅者，权限与入口按新会话重读。
 */
export async function restoreHostedCredentials(
  notify = false,
): Promise<boolean> {
  const stored = await hosted?.load();
  if (stored === undefined) return false;
  tokens.access = stored.accessToken;
  tokens.refresh = stored.refreshToken;
  tokens.accessExpiresAt = stored.expiresAtMs;
  if (stored.csrfToken !== undefined && SECRET.test(stored.csrfToken))
    csrf = stored.csrfToken;
  if (notify) announce("rotated");
  return true;
}

/**
 * 原生 App 正在用的连接（钥匙串里会话的键）：连接页配对时还不知道是哪个源，
 * 以会话答案里的 `hostId` 为准；重开 App 与切换连接时由入口按源表指定
 * （`mobile/entry.ts`）。`via` 是这份会话发往的路：直连 Gateway 或经中继。
 */
let nativeConnection: { sourceId: string | null; via: StoredVia } = {
  sourceId: null,
  via: "direct",
};
let lastHostId: string | null = null;

export function setNativeConnection(
  sourceId: string | null,
  via: StoredVia,
): void {
  nativeConnection = { sourceId, via };
  lastHostId = null;
}

function originOf(base: string): string {
  try {
    return new URL(base).origin;
  } catch {
    return base;
  }
}

function nativeSourceId(): string | null {
  return nativeConnection.sourceId ?? lastHostId;
}

/* ------------------------- 桌面壳：上一条会话的 id ------------------------- */

/**
 * 桌面壳里这个窗口当前会话的 id（不是密钥）。凭据只在内存，整页重载后页面
 * 不记得自己上一条会话，只能再配一条新的，旧的要 30 天才过期（#719 的已知
 * 限制）。所以把 id 记在 `sessionStorage`（每个窗口一份，重载保留、关窗即丢，
 * 新窗口不继承）：重载后配上新会话，凭它撤掉上一条（#737）。
 */
export const PREVIOUS_SESSION_KEY = "armadra.identity.session-id";

function readPreviousSession(): string {
  try {
    return globalThis.sessionStorage?.getItem(PREVIOUS_SESSION_KEY) ?? "";
  } catch {
    return "";
  }
}

function writePreviousSession(sessionId: string): void {
  try {
    if (sessionId === "")
      globalThis.sessionStorage?.removeItem(PREVIOUS_SESSION_KEY);
    else globalThis.sessionStorage?.setItem(PREVIOUS_SESSION_KEY, sessionId);
  } catch {
    /* 存不下只是少一次清理，不影响会话。 */
  }
}

function clearPreviousSession(): void {
  writePreviousSession("");
}

function remember(
  session: IdentitySession,
  origin: string = localSource.httpBase,
): IdentitySession {
  if (session.native) {
    tokens.access = session.native.accessToken;
    tokens.refresh = session.native.refreshToken;
    tokens.accessExpiresAt = session.expiresAtUnixMs;
    if (isNativeShell()) writePreviousSession(sessionIdOf(tokens.refresh));
    scheduleShellRefresh();
    if (session.hostId !== "") lastHostId = session.hostId;
    const sourceId = nativeConnection.sourceId ?? session.hostId;
    hosted?.save({
      accessToken: tokens.access,
      refreshToken: tokens.refresh,
      expiresAtMs: tokens.accessExpiresAt,
      ...(session.csrfToken === undefined
        ? {}
        : { csrfToken: session.csrfToken }),
    });
    if (isNativeApp() && sourceId !== "")
      void nativeBridge().setSession({
        sourceId,
        origin: originOf(origin),
        via: nativeConnection.via,
        accessToken: tokens.access,
        refreshToken: tokens.refresh,
        expiresAtMs: tokens.accessExpiresAt,
      });
  }
  noteCookieSession(session);
  const csrfChange = storeCsrf(session.csrfToken ?? "");
  const who = `${session.hostId}\n${session.device.principalId}\n${session.device.deviceId}`;
  const change: IdentityChange =
    owner === null ? "appeared" : owner === who ? "rotated" : "switched";
  owner = who;
  // 同一条会话、CSRF 也没变、又不是续了密钥：什么都没变，不通知。
  if (change === "rotated" && csrfChange === null && !session.native)
    return session;
  announce(change);
  return session;
}

/* --------------------------------- 传输 ---------------------------------- */

interface CallOptions {
  readonly method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  readonly body?: unknown;
  readonly signal?: AbortSignal;
  /** 用刷新密钥而不是访问密钥当 Bearer：刷新 / 换 CSRF / 登出三条。 */
  readonly refreshBearer?: boolean;
  /** 不需要会话的那几条：hello、配对与登录。 */
  readonly anonymous?: boolean;
  /** 答案是文本而不是 JSON（只用于成功时）。 */
  readonly text?: boolean;
  /** 原生 App 的连接页在记下来源之前就要配对，那时本机源的地址还不是它。 */
  readonly base?: string;
}

async function call<T>(
  action: string,
  schema: z.ZodType<T>,
  options: CallOptions = {},
): Promise<T> {
  const method = options.method ?? "GET";
  const native = bearerTransport();
  const bearer = options.refreshBearer ? tokens.refresh : tokens.access;
  const headers: Record<string, string> = { Accept: "application/json" };
  if (options.body !== undefined) headers["Content-Type"] = "application/json";
  if (native && !options.anonymous && bearer)
    headers.Authorization = `Bearer ${bearer}`;
  if (!native && method !== "GET" && csrf) headers["X-Armadra-CSRF"] = csrf;
  // Bearer 模式的刷新与登出：契约 §17.4 不核 CSRF；有就带上，旧版 core 还核它。
  // 桌面壳不带（#706）：页面与 core 不同端口，这个头要过预检，而壳里的 core 就是
  // 同一版本、早就不核它了。0.10.0–0.12.0 的回环 CORS 不放行它，每次刷新都被
  // 预检拦下，页面每个访问期重新配对一次，多出一条会话。
  if (native && options.refreshBearer && csrf && !isNativeShell())
    headers["X-Armadra-CSRF"] = csrf;

  let response: Response;
  try {
    response = await localSource.fetch(
      `${options.base ?? localSource.httpBase}${PREFIX}${action}`,
      {
        method,
        headers,
        body:
          options.body === undefined ? undefined : JSON.stringify(options.body),
        // 原生传输上没有 Cookie，带凭据只会让 CORS 更严而毫无所得。
        credentials: native ? "omit" : "include",
        redirect: "error",
        cache: "no-store",
        ...(options.signal ? { signal: options.signal } : {}),
      },
    );
  } catch (cause) {
    throw new IdentityTransportError(cause);
  }
  if (response.ok && options.text) return (await response.text()) as T;
  const payload: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    // 403 可能是 CSRF 过期：作废本地这枚，下一次写请求重新取。
    if (response.status === 403 && !native) forgetCsrf();
    const body = (payload ?? {}) as { code?: unknown; message?: unknown };
    const retry = Number(response.headers?.get?.("retry-after") ?? 0);
    throw new IdentityRequestError(
      response.status,
      typeof body.code === "string" ? body.code : "UNKNOWN",
      typeof body.message === "string" ? body.message : "",
      Number.isFinite(retry) && retry > 0 ? Math.ceil(retry) : 0,
    );
  }
  return schema.parse(payload);
}

/**
 * 身份面上别的模块（安全页、登录）用的同一条传输：桌面壳走 Bearer，服务器壳
 * 走 Cookie + CSRF；浏览器上的写请求先确保手里有一枚 CSRF。
 */
export async function identityRequest<T>(
  action: string,
  schema: z.ZodType<T>,
  options: Omit<CallOptions, "refreshBearer" | "text"> = {},
): Promise<T> {
  const method = options.method ?? "GET";
  if (bearerTransport() || method === "GET" || options.anonymous) {
    return call(action, schema, options);
  }
  const used = await ensureCsrf();
  try {
    return await call(action, schema, options);
  } catch (error) {
    // 令牌被别处换掉（另一个标签页、换过 CSRF 的脚本）时 403：换一枚重发一次，
    // 与 `api/request.ts` 同一个做法。请求没进处理逻辑，不会执行两次。
    if (!(error instanceof IdentityRequestError) || error.status !== 403) {
      throw error;
    }
    const renewed = await replaceRejectedCsrf(used);
    if (!renewed || renewed === used) throw error;
    return call(action, schema, options);
  }
}

/** 同一条传输取一份文本答案（审计导出的 CSV）。 */
export function identityText(action: string): Promise<string> {
  return call(action, z.string(), { text: true });
}

/** 登录类请求（口令、第二因素、passkey）换来的会话：记住凭据并通知订阅者。 */
export function adoptIdentitySession(
  session: IdentitySession,
): IdentitySession {
  return remember(session);
}

/* --------------------------------- 动作 ---------------------------------- */

/** core 在 hello 里报的两个会话能力名。 */
export const NATIVE_SESSION_CAPABILITY = "identity.native-session.v1";
export const BROWSER_SESSION_CAPABILITY = "identity.browser-session.v1";

/**
 * 裸 core 开着回环匿名主人时 hello 报的能力名（`ARMADRA_LOOPBACK_OWNER=1`，
 * 只有 `armadra.sh run web` 与探针这样起）：这台 core 不装门，页面没有会话也
 * 按本机主人用（#977）。
 */
export const LOOPBACK_OWNER_CAPABILITY = "identity.loopback-owner.v1";

/** 这个环境要求 hello 报的会话能力名。 */
export function sessionCapability(): string {
  return bearerTransport()
    ? NATIVE_SESSION_CAPABILITY
    : BROWSER_SESSION_CAPABILITY;
}

/** hello 报没报当前环境能用的会话能力。 */
export function hasSessionCapability(hello: IdentityHello): boolean {
  return hello.capabilities.includes(sessionCapability());
}

/** `GET hello` —— 这个 core 是谁、这一轮进程是哪一次、它装了哪些面。 */
export function identityHello(signal?: AbortSignal): Promise<IdentityHello> {
  return call("hello", identityHelloSchema, {
    anonymous: true,
    ...(signal ? { signal } : {}),
  });
}

/**
 * 用一张配对票换一个会话。
 *
 * 票在桌面壳里由 preload 桥签发（壳与 core 同一棵进程树），在服务器壳里由
 * 运维从 `armadra-server` 打印的 `…/#pair=<票>` 里带来。票原样送出，不进日志、
 * 不进存储。
 */
export async function pairIdentity(ticket: string): Promise<IdentitySession> {
  return remember(
    await call("pair", identitySessionSchema, {
      method: "POST",
      body: { ticket },
      anonymous: true,
    }),
  );
}

/**
 * 这条会话还在不在。
 *
 * 桌面壳里内存中没有 Bearer 就先取一张票换一份——壳里「已经登录」是常态，
 * 让用户手动贴票是把一个进程内的事实推给人做。没有会话返回 `null`。
 */
export async function resumeIdentity(): Promise<IdentitySession | null> {
  if (isNativeShell() && !tokens.access)
    return pairShell(readPreviousSession());
  if (isNativeApp() && !tokens.access && !(await restoreNativeCredentials()))
    return null;
  if (hosted !== null && !tokens.access && !(await restoreHostedCredentials()))
    return null;
  const used = tokens.access;
  try {
    const current = await call("session", identitySessionSchema);
    // 刷新页面后接上仍有效的 Cookie 会话：到期前的续期从这里排起。
    noteCookieSession(current);
    return current;
  } catch (error) {
    if (
      error instanceof IdentityRequestError &&
      (error.status === 401 || error.status === 403)
    ) {
      // 发出去之后别处已经轮转过（到期前的那次、另一个面板的复核）：被拒的是旧
      // 密钥，拿新的再问一次，不拿已经换掉的刷新密钥去撞。
      if (used !== "" && tokens.access !== "" && tokens.access !== used)
        return call("session", identitySessionSchema);
      // 会话过期时刷新密钥可能还在：换一份再说「没登录」。只有刷新被明确拒绝才
      // 往下走（重新配对、清掉钥匙串）；连不上、5xx、429 原样抛出，下一次再试——
      // 一次断网不该换掉一条好好的会话（#706）。
      let refreshed: IdentitySession | null = null;
      try {
        refreshed = await refreshIdentity();
      } catch (refusal) {
        if (!sessionRejected(refusal)) throw refusal;
      }
      if (refreshed) return refreshed;
      if (hosted !== null) {
        // 中继托管的页面：经远程服务重取断言再登一次；还不行就是没有会话。
        const store = hosted;
        if (
          (await store.recover?.().catch(() => false)) &&
          (await restoreHostedCredentials())
        )
          return call("session", identitySessionSchema).catch(() => null);
        resetIdentityCredentials();
        store.clear();
        return null;
      }
      if (isNativeApp()) {
        // 刷新密钥也不认了（设备被撤销或过期）：钥匙串里那份作废，回连接页。
        resetIdentityCredentials();
        await clearNativeSession();
        return null;
      }
      if (isNativeShell()) {
        // 桌面壳里「登录」是进程内的事实：访问密钥过了 15 分钟、刷新密钥也
        // 到期时，向壳再要一张票重新配对，而不是让面板停在「已断开」等人
        // 重载页面。放弃的那条（同一台设备、同一来源）随后撤掉，不留在会话
        // 列表里等 30 天过期（#706）。
        const abandoned = sessionIdOf(tokens.refresh) || readPreviousSession();
        resetIdentityCredentials();
        return pairShell(abandoned);
      }
      return null;
    }
    throw error;
  }
}

/**
 * 向壳要票配一条新会话；`abandoned` 是页面不再持有的上一条会话 id（会话里的
 * 刷新密钥被拒，或整页重载后留在 `sessionStorage` 的那条）：新会话配上后撤掉它。
 */
async function pairShell(abandoned: string): Promise<IdentitySession> {
  const paired = await pairIdentity(await fetchNativeTicket());
  if (abandoned !== "" && abandoned !== sessionIdOf(tokens.refresh))
    void revokeAbandoned(abandoned);
  return paired;
}

/** 正在途中的那次轮转；同一页面里几处同时要只发一次。 */
let refreshing: Promise<IdentitySession> | null = null;

/**
 * 轮转访问密钥。
 *
 * 刷新密钥一次性：两处各拿同一把去换，后到的那次被当成重放拒掉，接着就是重新
 * 配对、多出一条会话（#706）。所以同一页面里只有一次在途，别处要就等它。
 */
export function refreshIdentity(): Promise<IdentitySession> {
  if (refreshing !== null) return refreshing;
  const issued = generation;
  const flight: Promise<IdentitySession> = call(
    "session/refresh",
    identitySessionSchema,
    { method: "POST", refreshBearer: true },
  )
    .then((answer) => {
      // 在途时登出（或换了会话）：这份答案属于已经结束的会话，丢掉。
      if (issued !== generation) throw new IdentitySupersededError();
      return remember(answer);
    })
    .finally(() => {
      if (refreshing === flight) refreshing = null;
    });
  refreshing = flight;
  return flight;
}

/** 令牌前缀里的会话 id（`<sessionId>.<密钥>`，契约 §3）；认不出是空串。 */
function sessionIdOf(token: string): string {
  const dot = token.indexOf(".");
  return dot > 0 ? token.slice(0, dot) : "";
}

/**
 * 撤掉页面刚放弃的那条会话（重新配对之后，用新会话的凭据）。只撤自己手里那
 * 条的 id：它和新会话是同一台本机设备、同一来源。已经过期或撤销的 core 不再
 * 理会；撤不掉也不影响新会话，它最晚 30 天后过期。
 */
async function revokeAbandoned(sessionId: string): Promise<void> {
  try {
    await revokeAbandonedSession(sessionId);
  } catch {
    /* 撤不掉不影响新会话。 */
  }
}

/** 只换一枚 CSRF 令牌（刷新页面之后内存是空的，但 refresh Cookie 还在）。 */
export async function renewCsrf(): Promise<string> {
  const issued = generation;
  const answer = await call(
    "session/csrf",
    z.object({ csrfToken: z.string() }),
    { method: "POST", refreshBearer: true },
  );
  if (issued !== generation) throw new IdentitySupersededError();
  rememberCsrf(answer.csrfToken);
  return currentCsrf();
}

/* ---------------------------- Cookie 会话的续期 ---------------------------- */

/**
 * 同一浏览器的几个窗口共用一份会话 Cookie，`session/refresh` 每次都轮换刷新
 * 密钥与 CSRF：两个窗口同时刷新，后到的那个带着已经作废的 CSRF，会被拒。
 * 所以续期也在一把跨窗口的锁里，拿到锁先看一眼别的窗口是不是刚续过。
 */
const SESSION_REFRESH_LOCK = "armadra.identity.session-refresh";
let cookieRenewal: Promise<boolean> | null = null;

/**
 * Cookie 会话（服务器壳托管的页面、手机浏览器经 Gateway）的访问 Cookie 过期
 * 之后续一次（契约 §3.2）：请求层遇 401 先调它，续上了再重放一次；流被 4401
 * 关掉后也经它续上再重连。
 *
 * 同一窗口里几处同时要只续一次；跨窗口经 Web Lock 排队，拿到锁先
 * `GET session`——Cookie 是共用的，别的窗口刚续过就不必再续。还 401 才
 * `POST session/refresh`（内存里没有 CSRF 先换一枚）；新的 CSRF 照常经广播
 * 告诉其它窗口。续不上（刷新密钥也过期、被撤销）答 `false`，调用方把原来那次
 * 401 交出去。Bearer 传输各有自己的续法，这里恒答 `false`。
 */
export function renewCookieSession(
  options: { readonly ahead?: boolean } = {},
): Promise<boolean> {
  if (bearerTransport()) return Promise.resolve(false);
  cookieRenewal ??= withRenewLock(
    () => renewCookieSessionLocked(options.ahead === true),
    SESSION_REFRESH_LOCK,
  )
    .catch(() => false)
    .finally(() => {
      cookieRenewal = null;
    });
  return cookieRenewal;
}

/**
 * Cookie 会话的访问 Cookie 在到期前两分钟主动续一次（契约 §3.2），与桌面壳的
 * Bearer 同一个提前量：长连接按会话复核，访问期一过 core 就以 4401 关流，等
 * 到 401 才续是让每条流先断一次。续不上不重排，留给请求层遇 401 的那条路。
 */
const COOKIE_REFRESH_LEAD_MS = 2 * 60 * 1000;
let cookieRefreshTimer: ReturnType<typeof setTimeout> | null = null;
/** 排期所依据的访问 Cookie 到期时刻（毫秒）。 */
let cookieAccessExpiresAt = 0;

function clearCookieRefresh(): void {
  if (cookieRefreshTimer !== null) clearTimeout(cookieRefreshTimer);
  cookieRefreshTimer = null;
  cookieAccessExpiresAt = 0;
}

/** 拿到一份 Cookie 会话（配对、刷新、接上）：按它的到期时刻排下一次续期。 */
function noteCookieSession(session: IdentitySession): void {
  if (session.native || bearerTransport() || session.expiresAtUnixMs <= 0) {
    return;
  }
  clearCookieRefresh();
  cookieAccessExpiresAt = session.expiresAtUnixMs;
  const delay = Math.max(
    session.expiresAtUnixMs - Date.now() - COOKIE_REFRESH_LEAD_MS,
    5_000,
  );
  cookieRefreshTimer = setTimeout(() => {
    cookieRefreshTimer = null;
    void renewCookieSession({ ahead: true });
  }, delay);
}

function sessionRejected(error: unknown): boolean {
  return (
    error instanceof IdentityRequestError &&
    (error.status === 401 || error.status === 403)
  );
}

async function renewCookieSessionLocked(ahead: boolean): Promise<boolean> {
  try {
    const current = await call("session", identitySessionSchema);
    if (!ahead) return true;
    // 到期前的续期：会话还有效，所以光看得见不算续过——到期时刻比排期时记下的
    // 晚，才是别的窗口已经续上了（Cookie 共用），采用它的就行；否则这里续。
    if (current.expiresAtUnixMs > cookieAccessExpiresAt + 1_000) {
      noteCookieSession(current);
      return true;
    }
  } catch (error) {
    if (!sessionRejected(error)) throw error;
  }
  if (!(await ensureCsrf())) return false;
  try {
    await refreshIdentity();
    return true;
  } catch (error) {
    if (!sessionRejected(error)) throw error;
  }
  // 手里那枚 CSRF 已经被别处换掉（别的窗口只换了 CSRF、广播还没到）：凭刷新
  // Cookie 换一枚再试一次。
  const used = csrf;
  forgetCsrf(used);
  const renewed = await ensureCsrf();
  if (!renewed || renewed === used) return false;
  await refreshIdentity();
  return true;
}

/** 结束这条会话。 */
export async function logoutIdentity(): Promise<void> {
  try {
    await call("session/logout", z.object({ closed: z.boolean() }), {
      method: "POST",
      refreshBearer: true,
    });
  } finally {
    resetIdentityCredentials();
    if (isNativeApp()) await clearNativeSession();
    hosted?.clear();
    announce("gone");
  }
}

/* ------------------------------- 原生 App -------------------------------- */

/** 钥匙串里这个连接的那一份作废（会话被拒、登出）；别的连接不动。 */
async function clearNativeSession(): Promise<void> {
  const sourceId = nativeSourceId();
  if (sourceId !== null)
    await nativeBridge().removeSession(
      sourceId,
      originOf(localSource.httpBase),
    );
}

/**
 * 从钥匙串把这个连接上次的会话读回内存：键是源与路（`setNativeConnection`），
 * 没指定源时按来源认直连的那份。读到返回 `true`。
 */
export async function restoreNativeCredentials(): Promise<boolean> {
  const sessions = await nativeBridge().getSessions();
  const { sourceId, via } = nativeConnection;
  const origin = originOf(localSource.httpBase);
  const stored = sessions.find(
    (candidate) =>
      candidate.via === via &&
      (sourceId === null
        ? candidate.origin === origin
        : candidate.sourceId === sourceId),
  );
  if (stored === undefined) return false;
  tokens.access = stored.accessToken;
  tokens.refresh = stored.refreshToken;
  tokens.accessExpiresAt = stored.expiresAtMs;
  return true;
}

/**
 * 原生 App 的连接页：对一个还没记下的 Gateway 来源配对。会话照常进内存与
 * 钥匙串（绑着这个来源），调用方随后记下来源并重载页面。
 */
export async function pairWithGateway(
  origin: string,
  ticket: string,
): Promise<IdentitySession> {
  return remember(
    await call("pair", identitySessionSchema, {
      method: "POST",
      body: { ticket },
      anonymous: true,
      base: origin,
    }),
    origin,
  );
}

/** 当前的访问密钥（原生 App 的 `fetch` 包装用）；没有是空串。 */
export function currentAccessToken(): string {
  return tokens.access;
}

/* ------------------------------ 桌面壳的 Bearer ------------------------------ */

let shellRenewal: Promise<string> | null = null;

/**
 * 桌面壳最近一次取不到会话的原因（壳签不出票：core 还没起来、Windows 上 core
 * 不是这个壳起的……）。有它时页面挂一条通知条说清楚，而不是让每个请求静默
 * 401；配上对就清掉。
 */
let shellFailure: NativeSessionFailure | null = null;

export function shellSessionFailure(): NativeSessionFailure | null {
  return shellFailure;
}

function noteShellFailure(next: NativeSessionFailure | null): void {
  if (next === shellFailure) return;
  shellFailure = next;
  // 签不出票就是没有会话；从签不出到签得出，会话才算回来。
  announce(next === null ? "appeared" : "gone");
}

/** `resumeIdentity` 那一串，记下壳签不出票的原因；失败答 `null`。 */
function resumeShell(): Promise<IdentitySession | null> {
  return resumeIdentity().then(
    (session) => {
      if (session) noteShellFailure(null);
      return session;
    },
    (error: unknown) => {
      if (error instanceof HostNativeSessionError)
        noteShellFailure(error.reason);
      return null;
    },
  );
}

/**
 * 桌面壳里每个请求要带的访问密钥（契约 §3.2）。
 *
 * 自 0.2.0 起 core 不再放行回环上没带凭据的请求（安全审查 L9），所以壳里的
 * 页面所有 `/api/` 与流都带票据换来的 Bearer（`api/shell-transport.ts`）。还没
 * 有会话就先向壳要票配对；快到期就先轮转。不在壳里（浏览器、原生 App 各有自己
 * 的凭据）或配不上对都是空串，让 core 照常拒绝。
 */
export async function shellBearer(): Promise<string> {
  if (!isNativeShell()) return "";
  if (!tokens.access) {
    await (shellRenewal ??= resumeShell()
      .then(() => tokens.access)
      .finally(() => {
        shellRenewal = null;
      }));
  } else if (
    tokens.accessExpiresAt > 0 &&
    tokens.accessExpiresAt - Date.now() < SHELL_REFRESH_LEAD_MS / 4
  ) {
    await rotateShellBearer();
  }
  return tokens.access;
}

/**
 * 那枚访问密钥被拒（401）之后换一枚：先按会话复核、再刷新、最后重新向壳要票
 * （`resumeIdentity` 那一串）。几个请求同时被拒只换一次；换不出新的是空串，
 * 调用方就把那次 401 原样交出去。
 */
export async function renewShellBearer(rejected: string): Promise<string> {
  if (!isNativeShell()) return "";
  if (tokens.access && tokens.access !== rejected) return tokens.access;
  shellRenewal ??= resumeShell()
    .then(() => tokens.access)
    .finally(() => {
      shellRenewal = null;
    });
  const renewed = await shellRenewal;
  return renewed !== rejected ? renewed : "";
}

/**
 * 桌面壳里的访问密钥在到期前两分钟轮转一次（契约 §3.2）。
 *
 * 长连接按会话复核：访问期过了而没有刷新，core 以 4401 关掉页面的每一条流
 * （终端、事件、实时同步），它们各自换票重连。页面开着就按时轮转，流一直活着。
 */
const SHELL_REFRESH_LEAD_MS = 2 * 60 * 1000;
let shellRefreshTimer: ReturnType<typeof setTimeout> | null = null;

function clearShellRefresh(): void {
  if (shellRefreshTimer !== null) clearTimeout(shellRefreshTimer);
  shellRefreshTimer = null;
}

function scheduleShellRefresh(): void {
  clearShellRefresh();
  if (!isNativeShell() || tokens.accessExpiresAt <= 0) return;
  const delay = Math.max(
    tokens.accessExpiresAt - Date.now() - SHELL_REFRESH_LEAD_MS,
    5_000,
  );
  shellRefreshTimer = setTimeout(() => {
    shellRefreshTimer = null;
    void rotateShellBearer();
  }, delay);
}

/**
 * 主动轮转一次（快到期时）：先用刷新密钥换；刷新密钥也不认了就走
 * `resumeIdentity` 那一串（复核、重新向壳要票）。几处同时要只换一次。
 */
function rotateShellBearer(): Promise<string> {
  shellRenewal ??= refreshIdentity()
    .then(() => tokens.access)
    .catch((error: unknown) =>
      // 登出了：别马上又向壳要票把它「登」回来。
      error instanceof IdentitySupersededError
        ? tokens.access
        : resumeShell().then(() => tokens.access),
    )
    .finally(() => {
      shellRenewal = null;
    });
  return shellRenewal;
}

/**
 * 桌面壳里的 WebSocket 票（契约 §3.2）：浏览器的升级带不了 `Authorization`，
 * 先拿访问密钥换一张 30 秒的一次性票。还没有会话先配对；密钥被拒（401）换
 * 一枚再换一次票。
 */
export async function shellWsTicket(): Promise<string> {
  const used = await shellBearer();
  try {
    return await fetchWsTicket();
  } catch (error) {
    if (!(error instanceof IdentityRequestError && error.status === 401))
      throw error;
    if (!(await renewShellBearer(used))) throw error;
    return fetchWsTicket();
  }
}

/** `POST /api/identity/ws-ticket`：Bearer 传输升级 WebSocket 前换的一次性票。 */
export async function fetchWsTicket(): Promise<string> {
  const answer = await call(
    "ws-ticket",
    z.object({ ticket: z.string().min(1) }),
    { method: "POST" },
  );
  return answer.ticket;
}

/** 一条授权覆不覆盖这次动作。空的 `workspaceId` 表示「整台机器」。 */
export function permits(
  session: IdentitySession,
  permission: string,
  options: { workspaceId?: string; executionHostId?: string } = {},
): boolean {
  return session.scopes.some(
    (scope) =>
      scope.permission === permission &&
      (options.workspaceId === undefined
        ? !scope.workspaceId
        : !scope.workspaceId || scope.workspaceId === options.workspaceId) &&
      (!scope.executionHostId ||
        options.executionHostId === undefined ||
        scope.executionHostId === options.executionHostId),
  );
}

/**
 * `#pair=<票>`，桌面 Gateway 的二维码再带一段 `&fp=<信任锚指纹>`（契约 §17）。
 * 指纹给原生 App 钉证书用；网页走的是已经装好的 CA，读到也不用它。
 */
const PAIRING_FRAGMENT = /^#pair=([A-Za-z0-9._~-]+)(?:&fp=[0-9a-f]{64})?$/;

/** 地址栏里有没有一张待用的配对票（不取走）。 */
export function hasPairingFragment(): boolean {
  return PAIRING_FRAGMENT.test(globalThis.location?.hash ?? "");
}

/**
 * 地址栏里带来的配对票（服务器壳，R6a）。
 *
 * `armadra-server` 启动时打印 `https://…/#pair=<票>`。片段不会发给服务端，也
 * 不进浏览器历史里的查询串，所以票只在这张页面的内存里走一趟；读完立刻把
 * 片段从地址栏抹掉，免得它留在分享出去的链接里。
 */
export function takePairingTicket(): string {
  const location = globalThis.location;
  const hash = location?.hash ?? "";
  const found = PAIRING_FRAGMENT.exec(hash);
  if (!found) return "";
  try {
    globalThis.history?.replaceState(
      null,
      "",
      `${location.pathname}${location.search}`,
    );
  } catch {
    /* 抹不掉地址栏不该让配对失败。 */
  }
  return found[1] as string;
}
