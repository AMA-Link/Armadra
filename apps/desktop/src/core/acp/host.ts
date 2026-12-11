/**
 * 起一个 ACP 会话：协商、开会话、能力探测（ACP 会话视图设计 §5.1–§5.3、
 * §4.2；补全架构 §5.1）。
 *
 * 一个节点一个适配器进程、一个会话。这里只做「起到能 prompt 为止」：
 *
 *   1. `initialize`（协议版本 1；不声明 `fs` / `terminal`），带截止时间；
 *   2. 按适配器表的 `resume` 与 Agent 声明的能力选接回方法——优先表里写的，
 *      不支持就换另一个，两个都不支持（或表里是 `none`）就新开，并如实答
 *      `resumed: false`；接回失败同样新开（设计 §4.2 第 3 步）；
 *   3. `session/load` 回放的 `session/update` 标 `replay`，会话层不写镜像、
 *      不发给页面（§5.3）；
 *   4. 权限模式落到 `session/set_mode`；`plan` 找不到对应模式 id 时拒绝启动
 *      ——说了只读却以可写模式起来比起不来更糟；
 *   5. 开会话（new / load / resume）带 `mcpServers`（画布工具，§5.8，`mcp.ts`）
 *      ——客户端不支持时照旧开，结果里 `mcpInjected: false`。
 *   6. 模型目录（契约 §26.2）：开会话答的 `configOptions`（没有就看
 *      `initialize` 答的）里的模型那一项；节点数据记着模型且目录里有时经
 *      `session/set_config_option` 落上。落不上不拦启动——模型不是安全边界，
 *      与只读模式不同。客户端没有 `configOptions` 能力时没有目录。
 *
 * 会话、桥、归一化与路由在 G2-1；这里不碰数据库。
 */

import { RPC_ERRORS, RpcError } from "@armadra/agent/acp";
import {
  type AgentRole,
  catalogAgent,
  type TimelineConfigOption,
  acpModeIdOf,
  acpModeSource,
  acpTableModes,
} from "@armadra/shared";

import type { PermissionMode } from "../agent/launch";
import {
  UNVERSIONED,
  acpOnlyAgent,
  rememberAuth,
  rememberDegraded,
  storedProbe,
} from "../agent/probe";
import { launchTargetOf, resolveCommand } from "../agent/registry";
import {
  agentPath,
  hookClient,
  hookDirectoryOf,
} from "../terminal/environment";
import {
  type AcpAdapter,
  type AcpResume,
  type AcpSessionMeta,
  type AcpSessionMetaInput,
  acpLaunchPlan,
  acpSessionMeta,
} from "./adapters";
import {
  type AcpTransport,
  isStreamTransport,
  spawnVia,
} from "./host-transport";
export type {
  AcpArgvTransport,
  AcpStreamProcess,
  AcpStreamTransport,
  AcpTransport,
} from "./host-transport";
export { isStreamTransport } from "./host-transport";
import { checkCatalogNode, checkCliFloor } from "./cli-floor";
import {
  type CanvasMcpInput,
  acpMcpServers,
  copilotAcpMcpArgs,
  sessionOpener,
  type AcpStdioMcpServer,
} from "./mcp";
import {
  type AcpElicitationSettlement,
  AcpError,
  type AcpSpawnOptions,
  type AcpExit,
  type AcpPendingElicitation,
  type AcpPendingPermission,
  type AcpPermissionSettlement,
  AcpProcess,
  type AcpTerminalHandler,
  acpClientFeatures,
  messageOf,
} from "./client";
import {
  type AcpModelCatalog,
  configOptionsOf,
  configViewOf,
  modeStateOfConfig,
  modelCatalogOf,
  withConfigValue,
} from "./models";
import type {
  AcpAuthMethod,
  AcpInitializeResult,
  AcpMcpServer,
  AcpSessionModeState,
  AcpSessionNotification,
} from "./types";

/** `initialize` 的缺省截止时间：`npx` 起的适配器第一次可能要装包。 */
export const INITIALIZE_TIMEOUT_MS = 30_000;

/**
 * `session/new` 的截止时间（契约 §51）。适配器在这一步同步跑完 CLI 的整套启动
 * （设置、插件、SessionStart hook、账号探测），网络卡住时不能让页面一直等。
 */
export const SESSION_NEW_TIMEOUT_MS = 60_000;

/** `session/load` 回放静默超过这么久就放弃接回、新开会话（设计 §4「回放」）。 */
export const REPLAY_SILENCE_MS = 120_000;

/**
 * 起会话的阶段（契约 §51 的 `acp.starting`）：起进程、协商、开会话、落模式与
 * 模型。每阶段开始时报一次。
 */
export type AcpStartPhase = "spawn" | "initialize" | "session" | "configure";

/**
 * 一次起会话各段的毫秒数：只有数字，不含任何输出正文。`prestarted` 为真时
 * 进程与协商是预启动做的，`spawnMs` / `initializeMs` 记 0。
 */
export interface AcpStartTimings {
  readonly spawnMs: number;
  readonly initializeMs: number;
  readonly sessionMs: number;
  readonly configureMs: number;
  readonly totalMs: number;
  readonly prestarted: boolean;
}

/** 进程上的回调：起进程时给，预启动的进程领走时再接上。 */
export interface AcpProcessCallbacks {
  readonly onUpdate?: (notification: AcpSessionNotification) => void;
  readonly onPermission?: (pending: AcpPendingPermission) => void;
  readonly onPermissionSettled?: (
    pending: AcpPendingPermission,
    settlement: AcpPermissionSettlement,
  ) => void;
  readonly onElicitation?: (pending: AcpPendingElicitation) => void;
  readonly onElicitationSettled?: (
    pending: AcpPendingElicitation,
    settlement: AcpElicitationSettlement,
  ) => void;
  readonly onTerminal?: AcpTerminalHandler;
  readonly onStderr?: (text: string) => void;
  readonly onExit?: (exit: AcpExit) => void;
}

/**
 * 预启动好的进程（`prestart.ts`）：已经 `initialize` 过，回调经一层转接，领走
 * 时 {@link attach} 换成会话的那一套。
 */
export interface AcpPrestarted {
  readonly process: AcpProcess;
  readonly initialized: AcpInitializeResult;
  attach(callbacks: AcpProcessCallbacks): void;
}

/**
 * 回调转接：进程起的时候还不知道交给谁（预启动），之后 {@link attach}。接上
 * 之前到的 stderr 与退出照样转给 `fallback`。
 */
export function callbackRelay(fallback: AcpProcessCallbacks = {}): {
  readonly callbacks: Required<AcpProcessCallbacks>;
  attach(target: AcpProcessCallbacks): void;
} {
  let target: AcpProcessCallbacks = fallback;
  return {
    callbacks: {
      onUpdate: (notification) => target.onUpdate?.(notification),
      onPermission: (pending) => target.onPermission?.(pending),
      onPermissionSettled: (pending, settlement) =>
        target.onPermissionSettled?.(pending, settlement),
      onElicitation: (pending) => target.onElicitation?.(pending),
      onElicitationSettled: (pending, settlement) =>
        target.onElicitationSettled?.(pending, settlement),
      // 预启动在领走之前就协商过了，能力是声明了的：领走的会话没有终端
      // （只读模式、SSH）时在这里回 method not found。
      onTerminal: (method, params, signal) => {
        if (target.onTerminal === undefined) {
          return Promise.reject(
            new RpcError(
              RPC_ERRORS.methodNotFound,
              "terminals are not available in this session",
            ),
          );
        }
        return target.onTerminal(method, params, signal);
      },
      onStderr: (text) => target.onStderr?.(text),
      onExit: (exit) => target.onExit?.(exit),
    },
    attach: (next) => {
      target = next;
    },
  };
}

/** Agent 在 `initialize` 里说了什么，摊平成会话层要问的几个问题。 */
export interface AcpCapabilities {
  readonly protocolVersion: number;
  readonly agent?: { readonly name: string; readonly version: string };
  readonly load: boolean;
  readonly resume: boolean;
  readonly list: boolean;
  readonly close: boolean;
  readonly images: boolean;
  readonly embeddedContext: boolean;
  /** 声明了 `promptCapabilities.audio`（只读能力，没有音频附件入口）。 */
  readonly audio: boolean;
  /** `mcpCapabilities`：Agent 能连的 MCP 传输（stdio 总是支持）。只记录，暂不发 http / sse。 */
  readonly mcp: { readonly http: boolean; readonly sse: boolean };
  /** 声明了 `auth.logout`（客户端的 `supportsLogout()` 也可以补充）。 */
  readonly logout: boolean;
  /**
   * 声明了的鉴权方法，原样保留（id、名称、说明、类型，terminal 型还有 `args` /
   * `env`）：没登录时 `session/new` 会答 auth_required。
   */
  readonly authMethods: readonly AcpAuthMethodInfo[];
  /** {@link authMethods} 的 id 列表。 */
  readonly authMethodIds: readonly string[];
}

/** 一条鉴权方法。terminal 型带宿主要跑的 `args` 与 `env`（不上线，只在 core 内用）。 */
export interface AcpAuthMethodInfo {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  readonly type: "agent" | "terminal";
  readonly args?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
}

/** `GET /api/agents` 行里 `acp.capabilities` 的形状（契约 §14.1）：不含 terminal 型的 `args` / `env`。 */
export interface AcpCapabilitiesWire {
  readonly load: boolean;
  readonly resume: boolean;
  readonly list: boolean;
  readonly close: boolean;
  readonly logout: boolean;
  readonly image: boolean;
  readonly audio: boolean;
  readonly embeddedContext: boolean;
  readonly mcpHttp: boolean;
  readonly mcpSse: boolean;
  readonly authMethods: readonly {
    readonly id: string;
    readonly name: string;
    readonly description?: string;
    readonly type: "agent" | "terminal";
    /** 这个构建的客户端跑得了它。 */
    readonly supported: boolean;
  }[];
}

export function capabilitiesWire(
  capabilities: AcpCapabilities,
  authSupported: boolean = acpClientFeatures().auth,
): AcpCapabilitiesWire {
  return {
    load: capabilities.load,
    resume: capabilities.resume,
    list: capabilities.list,
    close: capabilities.close,
    logout: capabilities.logout && authSupported,
    image: capabilities.images,
    audio: capabilities.audio,
    embeddedContext: capabilities.embeddedContext,
    mcpHttp: capabilities.mcp.http,
    mcpSse: capabilities.mcp.sse,
    authMethods: capabilities.authMethods.map((method) => ({
      id: method.id,
      name: method.name,
      ...(method.description === undefined
        ? {}
        : { description: method.description }),
      type: method.type,
      supported: authSupported,
    })),
  };
}

export function authMethodOf(method: AcpAuthMethod): AcpAuthMethodInfo {
  const description =
    typeof method.description === "string" && method.description !== ""
      ? method.description
      : undefined;
  const base = {
    id: method.id,
    name: method.name,
    ...(description === undefined ? {} : { description }),
  };
  if (method.type !== "terminal") return { ...base, type: "agent" };
  return {
    ...base,
    type: "terminal",
    ...(Array.isArray(method.args) ? { args: method.args.map(String) } : {}),
    ...(method.env !== undefined &&
    method.env !== null &&
    typeof method.env === "object"
      ? { env: { ...method.env } }
      : {}),
  };
}

export type AcpOpenMethod = "new" | "load" | "resume";

export interface AcpUpdateMeta {
  /** `session/load` 回放的历史：不进镜像、不发给页面。 */
  readonly replay: boolean;
}

export interface AcpStartOptions {
  /** 版本缓存的键（`GET /api/agents` 的 `acp.version`）；缺席不记。 */
  readonly agentId?: string;
  readonly program: string;
  readonly args: readonly string[];
  /**
   * `args` 末尾必须排最后的那段（grok 的 `stdio`）。终端登录要在适配器的 argv 后面
   * 再加方法自己的参数时，加在它前面。
   */
  readonly trailingArgs?: readonly string[];
  readonly cwd: string;
  readonly env?: NodeJS.ProcessEnv;
  /** 起会话后 `session/set_mode` 的 id。 */
  readonly modeId?: string;
  /** 找不到 {@link modeId} 时拒绝启动（只读模式）。 */
  readonly requireMode?: boolean;
  /** 起会话后要落的模型（节点数据 `agent.model`）；目录里没有就不落。 */
  readonly modelId?: string;
  /** 接回这个会话；`method` 是适配器表的偏好。 */
  readonly resume?: { readonly sessionId: string; readonly method: AcpResume };
  /** 开会话时交给 Agent 的 MCP 服务器（§5.8）；缺席或空 = 不带。 */
  readonly mcpServers?: readonly AcpMcpServer[];
  /**
   * 开会话时放进 `session/new|load|resume` 的 `_meta`（适配器表的
   * `sessionMeta` 算出来的）；缺席 = 不带。客户端不声明 `features.sessionMeta`
   * 时不发，结果里 `metaInjected: false`。
   */
  readonly sessionMeta?: AcpSessionMeta;
  /** `sessionMeta` 只在 `session/new` 时带（适配器表的 `metaOnNew`）。 */
  readonly sessionMetaOnNew?: boolean;
  readonly initializeTimeoutMs?: number;
  /**
   * 调用方还需要回放吗：时间线已经有内容时为 `false`，此时 Agent 支持
   * `session/resume` 就优先用它（不回放）。缺省 `true`。
   */
  readonly needReplay?: boolean;
  /** `session/load` 回放的静默截止，每来一帧回放重新计时；缺省 {@link REPLAY_SILENCE_MS}。 */
  readonly replaySilenceMs?: number;
  /** 即将 `session/load`（回放开始）。 */
  readonly onRestoring?: () => void;
  /** 缺省 {@link SESSION_NEW_TIMEOUT_MS}。 */
  readonly sessionTimeoutMs?: number;
  /** 缺省在本机直接起；见 {@link AcpTransport}。 */
  readonly transport?: AcpTransport;
  /**
   * 用预启动好的进程（契约 §51）：不再起进程、不再协商，直接开会话。
   * `program` / `args` / `env` 此时只作记录。
   */
  readonly prestarted?: AcpPrestarted;
  /** 每阶段开始时（契约 §51 的 `acp.starting`）。 */
  readonly onPhase?: (phase: AcpStartPhase) => void;
  /** 开好（或起失败）之后各段耗时；只有数字。 */
  readonly onTimings?: (timings: AcpStartTimings) => void;
  readonly onUpdate?: (
    notification: AcpSessionNotification,
    meta: AcpUpdateMeta,
  ) => void;
  readonly onPermission?: (pending: AcpPendingPermission) => void;
  readonly onPermissionSettled?: (
    pending: AcpPendingPermission,
    settlement: AcpPermissionSettlement,
  ) => void;
  readonly onElicitation?: (pending: AcpPendingElicitation) => void;
  readonly onElicitationSettled?: (
    pending: AcpPendingElicitation,
    settlement: AcpElicitationSettlement,
  ) => void;
  /** 接 `terminal/*`（B9）；缺席 = 不声明终端能力。 */
  readonly onTerminal?: AcpTerminalHandler;
  /** 这家要人决定的扩展请求（适配器表的 `extRequests`）；缺席 = 没有。 */
  readonly extRequests?: AcpSpawnOptions["extRequests"];
  readonly onStderr?: (text: string) => void;
  readonly onExit?: (exit: AcpExit) => void;
}

export interface AcpHostSession {
  readonly process: AcpProcess;
  readonly sessionId: string;
  readonly opened: AcpOpenMethod;
  /** 要求接回且接上了。要求接回却答 false：页面说「没有接上原会话，已新开」。 */
  readonly resumed: boolean;
  /** 接回失败的原因（接回被拒、能力不支持）；新开成功时才有。 */
  readonly resumeError?: { readonly code: string; readonly message: string };
  readonly capabilities: AcpCapabilities;
  readonly modes: AcpSessionModeState | null;
  /**
   * 模式目录是兼容表给的（`ACP_REPORTED_MODES` 的 `table`）：agent 不返回 `modes`，
   * `current_mode_update` 只认目录里有的 id。
   */
  readonly modesFromTable?: boolean;
  /** 要求了模式：落上了没有。没要求时缺席。 */
  readonly modeApplied?: boolean;
  /** 模型目录（§26.2）；客户端或 Agent 不给时为 `null`。 */
  readonly models: AcpModelCatalog | null;
  /** 完整的配置项（清洗过，推理强度与其他 select / boolean 都在，P2-4）；没有为空表。 */
  readonly configOptions?: readonly TimelineConfigOption[];
  /** 模式由配置项给出（没有 `modes`）时，改模式用的配置项 id。 */
  readonly modeConfigId?: string;
  /** 要求了模型：落上了没有。没要求时缺席。 */
  readonly modelApplied?: boolean;
  /**
   * 要求带 MCP 服务器：真的随开会话发出去了没有（客户端旧版不支持时为
   * false，会话照样可用、只是没有画布工具）。没要求时缺席。
   */
  readonly mcpInjected?: boolean;
  /**
   * 要求带 `_meta`：真的随开会话发出去了没有（客户端不声明
   * `features.sessionMeta` 时为 false，会话照样可用）。没要求时缺席。
   */
  readonly metaInjected?: boolean;
  /** Pi 经 ama 的桥开会话时桥报的版本；`verified` 为假表示在已验证区间之外（§100.2）。 */
  readonly pi?: AcpPiMeta;
}

/** 桥在 `session/new` 答复 `_meta["armadra.pi"]` 里给的版本信息。 */
export interface AcpPiMeta {
  readonly version: string | null;
  readonly verified: boolean;
}

/** 读 `_meta["armadra.pi"]`：缺席或形状不对答 `undefined`，`verified` 只认布尔。 */
export function piMetaOf(result: unknown): AcpPiMeta | undefined {
  if (typeof result !== "object" || result === null) return undefined;
  const meta = (result as { _meta?: unknown })._meta;
  if (typeof meta !== "object" || meta === null) return undefined;
  const pi = (meta as Record<string, unknown>)["armadra.pi"];
  if (typeof pi !== "object" || pi === null) return undefined;
  const { version, verified } = pi as Record<string, unknown>;
  if (typeof verified !== "boolean") return undefined;
  return {
    version: typeof version === "string" && version !== "" ? version : null,
    verified,
  };
}

/* -------------------------------- 版本缓存 -------------------------------- */

const versions = new Map<string, string>();
const noted = new Map<string, AcpCapabilities>();

/** 记下这家最近一次 `initialize` 报的版本与能力（列表只读缓存）。 */
function remember(agentId: string | undefined, capabilities: AcpCapabilities) {
  if (agentId === undefined) return;
  if (capabilities.agent !== undefined) {
    versions.set(agentId, capabilities.agent.version);
  }
  noted.set(agentId, capabilities);
}

/** 这家最近一次 `initialize` 报的能力；没起过就缺席。列表从不为它起进程。 */
export function rememberedAcpCapabilities(
  agentId: string,
): AcpCapabilities | undefined {
  return noted.get(agentId);
}

/** 这家最近一次 `initialize` 报的 `agentInfo.version`；列表只读缓存、不起进程。 */
export function rememberedAcpVersion(agentId: string): string | undefined {
  return versions.get(agentId);
}

/** 这家的适配器换过了（重装）：旧版本号不再作数，下次起会话时重新记。 */
export function forgetAcpVersion(agentId: string): void {
  versions.delete(agentId);
  noted.delete(agentId);
}

/** 测试用。 */
export function forgetAcpVersions(): void {
  versions.clear();
  noted.clear();
}

/* ----------------------- 目录家的失败记录与登录记忆 ----------------------- */

/**
 * 只对目录家（`acp:` id）记，写进 `agent/probe.ts` 的 `degraded` / `auth`（A1）。
 * 记在「探测到的版本」上：读不出版本就不记（没有可以对上的版本，记了也作废）。
 * 失败记录只收紧，不放宽；写不进设置不影响这一次会话。
 */
function noteDegraded(agentId: string | undefined, bit: "load" | "mcp") {
  if (agentId === undefined || !acpOnlyAgent(agentId)) return;
  // 目录家读不出版本就不记；自定义条目的程序常常不报版本，记在占位版本上。
  const version =
    storedProbe(agentId)?.version ??
    (catalogAgent(agentId) === undefined ? UNVERSIONED : undefined);
  if (version === null || version === undefined) return;
  try {
    rememberDegraded(agentId, version, bit);
  } catch {
    // 只是记忆。
  }
}

function noteAuth(agentId: string | undefined, required: boolean) {
  if (agentId === undefined || !acpOnlyAgent(agentId)) return;
  try {
    rememberAuth(agentId, required, new Date());
  } catch {
    // 只是记忆。
  }
}

/** JSON-RPC 的 `Invalid params`：带了 `mcpServers` 的 `session/new` 被它拒绝。 */
const INVALID_PARAMS = -32602;

/* --------------------------------- 协商 ---------------------------------- */

export function capabilitiesOf(result: AcpInitializeResult): AcpCapabilities {
  const agent = result.agentCapabilities ?? {};
  const info = result.agentInfo;
  const authMethods = (result.authMethods ?? []).map(authMethodOf);
  return {
    protocolVersion: result.protocolVersion,
    ...(info === undefined
      ? {}
      : { agent: { name: info.name, version: info.version } }),
    load: agent.loadSession === true,
    resume: agent.sessionCapabilities?.resume != null,
    list: agent.sessionCapabilities?.list != null,
    close: agent.sessionCapabilities?.close != null,
    images: agent.promptCapabilities?.image === true,
    embeddedContext: agent.promptCapabilities?.embeddedContext === true,
    audio: agent.promptCapabilities?.audio === true,
    mcp: {
      http: agent.mcpCapabilities?.http === true,
      sse: agent.mcpCapabilities?.sse === true,
    },
    logout: agent.auth?.logout != null,
    authMethods,
    authMethodIds: authMethods.map((method) => method.id),
  };
}

/**
 * 实际用哪个方法接回。表里的偏好优先；Agent 不支持就换另一个；表里是
 * `none`（Copilot：`loadSession` 只在同一进程内有效）就新开，不管它声明了什么。
 */
export function resumeMethod(
  preferred: AcpResume,
  capabilities: Pick<AcpCapabilities, "load" | "resume">,
  needReplay = true,
): AcpResume {
  if (preferred === "none") return "none";
  // 历史已经在时间线里：接回不必再回放一遍。
  if (!needReplay && capabilities.resume) return "resume";
  const order: AcpResume[] =
    preferred === "resume" ? ["resume", "load"] : ["load", "resume"];
  return (
    order.find((method) => capabilities[method as "load" | "resume"]) ?? "none"
  );
}

/* --------------------------------- 起会话 --------------------------------- */

export async function startAcp(
  options: AcpStartOptions,
): Promise<AcpHostSession> {
  let replaying: string | undefined;
  let touchReplay: (() => void) | undefined;
  const clock = startClock(options);
  const callbacks: AcpProcessCallbacks = {
    onUpdate: (notification) => {
      const replay =
        replaying !== undefined && notification.sessionId === replaying;
      if (replay) touchReplay?.();
      options.onUpdate?.(notification, { replay });
    },
    ...(options.onPermission === undefined
      ? {}
      : { onPermission: options.onPermission }),
    ...(options.onPermissionSettled === undefined
      ? {}
      : { onPermissionSettled: options.onPermissionSettled }),
    ...(options.onElicitation === undefined
      ? {}
      : { onElicitation: options.onElicitation }),
    ...(options.onElicitationSettled === undefined
      ? {}
      : { onElicitationSettled: options.onElicitationSettled }),
    ...(options.onTerminal === undefined
      ? {}
      : { onTerminal: options.onTerminal }),
    ...(options.onStderr === undefined ? {} : { onStderr: options.onStderr }),
    ...(options.onExit === undefined ? {} : { onExit: options.onExit }),
  };
  let process_: AcpProcess;
  if (options.prestarted !== undefined) {
    process_ = options.prestarted.process;
    options.prestarted.attach(callbacks);
    // 进程与协商是预启动做完的：两个阶段补报一帧，页面与活动看到的次序不变。
    clock.phase("spawn");
    clock.phase("initialize");
  } else {
    clock.phase("spawn");
    const launch = launchOf(options);
    process_ = await spawnVia(options.transport, {
      program: launch.program,
      args: launch.args,
      cwd: launch.cwd,
      ...(launch.env === undefined ? {} : { env: launch.env }),
      clientInfo: ACP_CLIENT_INFO,
      ...(options.extRequests === undefined
        ? {}
        : { extRequests: options.extRequests }),
      ...callbacks,
    });
  }

  try {
    let capabilities: AcpCapabilities;
    let initialized: AcpInitializeResult;
    if (options.prestarted !== undefined) {
      initialized = options.prestarted.initialized;
      capabilities = capabilitiesOf(initialized);
    } else {
      clock.phase("initialize");
      ({ capabilities, initialized } = await negotiate(process_, options));
    }
    remember(options.agentId, capabilities);

    clock.phase("session");
    let opener = sessionOpener(
      process_.client,
      options.mcpServers ?? [],
      undefined,
      options.sessionMeta,
      undefined,
      options.sessionMetaOnNew === true,
    );
    // 带的 `mcpServers` 被这家拒了（目录家）：之后不再带。
    let mcpRejected = false;
    let opened: AcpOpenMethod = "new";
    let sessionId: string | undefined;
    let modes: AcpSessionModeState | null = null;
    let config: unknown;
    let pi: AcpPiMeta | undefined;
    let resumeError: { code: string; message: string } | undefined;

    if (options.resume !== undefined) {
      const method = resumeMethod(
        options.resume.method,
        capabilities,
        options.needReplay !== false,
      );
      if (method === "none") {
        resumeError = {
          code: "acp_resume_unsupported",
          message: "the agent cannot resume a session across processes",
        };
      } else {
        const id = options.resume.sessionId;
        try {
          if (method === "load") {
            replaying = id;
            try {
              options.onRestoring?.();
            } catch {
              // 只是提示，不拦接回。
            }
            const result = await withSilence(
              opener.loadSession(id, options.cwd),
              options.replaySilenceMs ?? REPLAY_SILENCE_MS,
              (touch) => {
                touchReplay = touch;
              },
            );
            modes = reportedModes(options.agentId, result.modes, "existing");
            config = configOptionsOf(result);
            opened = "load";
          } else {
            const result = await withDeadline(
              opener.resumeSession(id, options.cwd),
              options.sessionTimeoutMs ?? SESSION_NEW_TIMEOUT_MS,
              "acp_resume_timeout",
              "the agent did not resume the session in time",
            );
            modes = reportedModes(options.agentId, result.modes, "existing");
            config = configOptionsOf(result);
            opened = "resume";
          }
          sessionId = id;
        } catch (error) {
          if (await gone(process_, error)) throw exitedError(process_);
          // 声明了 `loadSession` 却回放不全、被拒或超时：这一版上不再信 `load`。
          if (method === "load") noteDegraded(options.agentId, "load");
          resumeError = {
            code: "acp_resume_failed",
            message: messageOf(error),
          };
        } finally {
          replaying = undefined;
        }
      }
    }

    if (sessionId === undefined) {
      try {
        const open = () =>
          withDeadline(
            opener.newSession(options.cwd),
            options.sessionTimeoutMs ?? SESSION_NEW_TIMEOUT_MS,
          );
        let result: Awaited<ReturnType<typeof open>>;
        try {
          result = await open();
        } catch (first) {
          const carried = (options.mcpServers?.length ?? 0) > 0;
          if (
            !carried ||
            opener.mcpInjected !== true ||
            rpcCode(first) !== INVALID_PARAMS ||
            options.agentId === undefined ||
            !acpOnlyAgent(options.agentId)
          ) {
            throw first;
          }
          // 参数错误且带了 `mcpServers`：记下这一版的 `mcp` 失败，不带它重试一次。
          noteDegraded(options.agentId, "mcp");
          mcpRejected = true;
          opener = sessionOpener(
            process_.client,
            [],
            undefined,
            options.sessionMeta,
            undefined,
            options.sessionMetaOnNew === true,
          );
          result = await open();
        }
        noteAuth(options.agentId, false);
        sessionId = result.sessionId;
        modes = reportedModes(options.agentId, result.modes, "new");
        config = configOptionsOf(result);
        pi = piMetaOf(result);
      } catch (error) {
        if (error instanceof AcpError) throw error;
        if (await gone(process_, error)) throw exitedError(process_);
        if (rpcCode(error) === -32000) {
          noteAuth(options.agentId, true);
          // 把 Agent 声明的登录方式一并交给页面（不含 terminal 型的 argv / env）。
          throw new AcpError(
            "acp_auth_required",
            "the agent is not signed in; sign in with the CLI itself first",
            { authMethods: capabilitiesWire(capabilities).authMethods },
          );
        }
        const bridge = bridgeErrorOf(error);
        if (bridge !== undefined) throw bridge;
        throw new AcpError("acp_session_failed", messageOf(error));
      }
    }

    clock.phase("configure");
    const configured = acpClientFeatures().configOptions;
    const rawConfig = Array.isArray(config)
      ? config
      : configOptionsOf(initialized);
    let configView = configured ? configViewOf(rawConfig) : [];
    // 模式以配置项给出（没有 `modes`）：模式选择器顶上，改它走 set_config_option。
    let modeConfigId: string | undefined;
    if (modes === null && configured) {
      const fromConfig = modeStateOfConfig(configView);
      if (fromConfig !== null) {
        modes = fromConfig.state;
        modeConfigId = fromConfig.configId;
      }
    }
    let modeApplied: boolean | undefined;
    // 目录来自兼容表的家：load / resume 会恢复上次的模式（可能是 plan），而 agent
    // 没告诉我们现在是哪个——没要求模式时也落一次缺省，免得界面写 default、实际在
    // plan。
    const tableModes =
      options.agentId !== undefined &&
      acpModeSource(options.agentId) === "table";
    const wantedMode =
      options.modeId ??
      (tableModes && opened !== "new" && options.agentId !== undefined
        ? acpModeIdOf(options.agentId, "default")
        : undefined);
    if (wantedMode !== undefined) {
      modeApplied = await applyMode(
        process_,
        sessionId,
        modes,
        wantedMode,
        modeConfigId,
      );
      if (
        !modeApplied &&
        options.requireMode === true &&
        options.modeId !== undefined
      ) {
        throw new AcpError(
          "acp_mode_unavailable",
          `the agent has no mode ${options.modeId}`,
        );
      }
      if (modeApplied && modes !== null) {
        modes = { ...modes, currentModeId: wantedMode };
        if (modeConfigId !== undefined) {
          configView = withConfigValue(configView, modeConfigId, wantedMode);
        }
      }
    }

    let models: AcpModelCatalog | null = configured
      ? (modelCatalogOf(config) ?? modelCatalogOf(configOptionsOf(initialized)))
      : null;
    let modelApplied: boolean | undefined;
    if (options.modelId !== undefined) {
      const applied = await applyModel(
        process_,
        sessionId,
        models,
        options.modelId,
      );
      modelApplied = applied.applied;
      models = applied.models;
      if (applied.applied && models !== null) {
        configView = applied.options
          ? configViewOf(applied.options)
          : withConfigValue(configView, models.configId, models.currentModelId);
      }
    }

    clock.done();
    return {
      process: process_,
      sessionId,
      opened,
      resumed: options.resume !== undefined && opened !== "new",
      ...(resumeError === undefined || opened !== "new" ? {} : { resumeError }),
      capabilities,
      modes,
      ...(tableModes ? { modesFromTable: true } : {}),
      ...(modeApplied === undefined ? {} : { modeApplied }),
      models,
      configOptions: configView,
      ...(modeConfigId === undefined ? {} : { modeConfigId }),
      ...(modelApplied === undefined ? {} : { modelApplied }),
      ...((options.mcpServers?.length ?? 0) === 0
        ? {}
        : { mcpInjected: mcpRejected ? false : opener.mcpInjected }),
      ...(options.sessionMeta === undefined
        ? {}
        : { metaInjected: opener.metaInjected }),
      ...(pi === undefined ? {} : { pi }),
    };
  } catch (error) {
    clock.done();
    await process_.terminate();
    throw error;
  }
}

/** 起会话时报给 Agent 的客户端信息。 */
export const ACP_CLIENT_INFO = {
  name: "armadra",
  title: "Armadra",
  version: "1",
};

/**
 * 阶段与计时：每进一个阶段报一次 {@link AcpStartOptions.onPhase}，结束（成功或
 * 失败）时报一次各段毫秒数。
 */
function startClock(
  options: Pick<AcpStartOptions, "onPhase" | "onTimings" | "prestarted">,
): { phase(next: AcpStartPhase): void; done(): void } {
  const started = performance.now();
  const marks = new Map<AcpStartPhase, number>();
  let reported = false;
  const span = (from: AcpStartPhase, to: number | undefined) => {
    const at = marks.get(from);
    return at === undefined || to === undefined ? 0 : Math.round(to - at);
  };
  return {
    phase(next) {
      marks.set(next, performance.now());
      try {
        options.onPhase?.(next);
      } catch {
        // 报阶段只是提示，不拦启动。
      }
    },
    done() {
      if (reported) return;
      reported = true;
      const end = performance.now();
      const order: AcpStartPhase[] = [
        "spawn",
        "initialize",
        "session",
        "configure",
      ];
      const next = (phase: AcpStartPhase) => {
        for (const later of order.slice(order.indexOf(phase) + 1)) {
          const at = marks.get(later);
          if (at !== undefined) return at;
        }
        return end;
      };
      try {
        options.onTimings?.({
          spawnMs: span("spawn", next("spawn")),
          initializeMs: span("initialize", next("initialize")),
          sessionMs: span("session", next("session")),
          configureMs: span("configure", next("configure")),
          totalMs: Math.round(end - started),
          prestarted: options.prestarted !== undefined,
        });
      } catch {
        // 同上。
      }
    },
  };
}

/**
 * 静默截止：`work` 没答、也 {@link touch} 了之后 `ms` 毫秒没有新动静就拒
 * （`acp_resume_timeout`）。回放期间每来一帧调用方 touch 一次。
 */
export function withSilence<T>(
  work: Promise<T>,
  ms: number,
  expose: (touch: () => void) => void,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let fail: ((error: Error) => void) | undefined;
  const arm = () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = setTimeout(
      () =>
        fail?.(
          new AcpError(
            "acp_resume_timeout",
            "the agent went silent while replaying the session",
          ),
        ),
      ms,
    );
    timer.unref?.();
  };
  const deadline = new Promise<never>((_resolve, reject) => {
    fail = reject;
  });
  expose(arm);
  arm();
  return Promise.race([work, deadline]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

/** 到点没答就拒（缺省 `acp_session_timeout`）；调用方收进程。 */
export function withDeadline<T>(
  work: Promise<T>,
  ms: number,
  code: "acp_session_timeout" | "acp_resume_timeout" = "acp_session_timeout",
  message = "the agent did not open a session in time",
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new AcpError(code, message)), ms);
    timer.unref?.();
  });
  return Promise.race([work, deadline]).finally(() => clearTimeout(timer));
}

/** 实际起的子进程：缺省就是选项里的那一个，给了 transport 由它改写。 */
function launchOf(
  options: Pick<
    AcpStartOptions,
    "program" | "args" | "cwd" | "env" | "transport" | "trailingArgs"
  >,
): {
  program: string;
  args: readonly string[];
  trailingArgs?: readonly string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
} {
  const direct = {
    program: options.program,
    args: options.args,
    cwd: options.cwd,
    ...(options.env === undefined ? {} : { env: options.env }),
  };
  // 经 transport 改写过的命令行（SSH）不再是「适配器 argv + 末尾那段」的形状，
  // 末尾的说明不跟过去。
  if (options.transport === undefined || isStreamTransport(options.transport)) {
    return {
      ...direct,
      ...(options.trailingArgs === undefined
        ? {}
        : { trailingArgs: options.trailingArgs }),
    };
  }
  return options.transport({ ...direct, env: options.env });
}

export async function negotiate(
  process_: AcpProcess,
  options: Pick<AcpStartOptions, "initializeTimeoutMs" | "agentId">,
): Promise<{
  capabilities: AcpCapabilities;
  initialized: AcpInitializeResult;
}> {
  const timeout = AbortSignal.timeout(
    options.initializeTimeoutMs ?? INITIALIZE_TIMEOUT_MS,
  );
  try {
    const initialized = await process_.client.initialize(timeout);
    return { capabilities: capabilitiesOf(initialized), initialized };
  } catch (error) {
    if (await gone(process_, error)) throw exitedError(process_);
    if (timeout.aborted) {
      throw new AcpError(
        "acp_initialize_timeout",
        "the agent did not answer initialize in time",
      );
    }
    const message = messageOf(error);
    if (message.includes("incompatible ACP protocol version")) {
      // 目录家（设计 §3.1）：只说 v1，对端答别的版本时给结构化的拒绝。
      if (options.agentId !== undefined && acpOnlyAgent(options.agentId)) {
        const offered = /agent (\S+?),/.exec(message)?.[1];
        throw new AcpError(
          "acp_protocol_unsupported",
          `${options.agentId} speaks ACP v${offered ?? "?"}; only v1 is supported`,
          { agentId: options.agentId, offered: offered ?? null },
        );
      }
      throw new AcpError("acp_protocol_version", message);
    }
    throw new AcpError("acp_initialize_failed", message);
  }
}

/** 落模式；Agent 没给模式表、表里没有这个 id、或 set_mode 被拒都答 false。 */
async function applyMode(
  process_: AcpProcess,
  sessionId: string,
  modes: AcpSessionModeState | null,
  modeId: string,
  modeConfigId?: string,
): Promise<boolean> {
  if (modes === null) return false;
  if (!modes.availableModes.some((mode) => mode.id === modeId)) return false;
  if (modes.currentModeId === modeId) return true;
  try {
    if (modeConfigId === undefined) await process_.setMode(sessionId, modeId);
    else await process_.setConfigOption(sessionId, modeConfigId, modeId);
    return true;
  } catch (error) {
    if (await gone(process_, error)) throw exitedError(process_);
    return false;
  }
}

/**
 * 落模型。目录里没有、已经是它、或 Agent 拒了都不拦启动；答落上了没有与改后
 * 的目录（Agent 答复里带了 `configOptions` 就以它为准）。
 */
async function applyModel(
  process_: AcpProcess,
  sessionId: string,
  models: AcpModelCatalog | null,
  modelId: string,
): Promise<{
  applied: boolean;
  models: AcpModelCatalog | null;
  /** Agent 答复里的完整配置项（有才带）。 */
  options?: readonly unknown[];
}> {
  if (models === null) return { applied: false, models };
  if (!models.availableModels.some((model) => model.modelId === modelId)) {
    return { applied: false, models };
  }
  if (models.currentModelId === modelId) return { applied: true, models };
  try {
    const answer = await process_.setConfigOption(
      sessionId,
      models.configId,
      modelId,
    );
    return {
      applied: true,
      models: modelCatalogOf(answer) ?? { ...models, currentModelId: modelId },
      ...(Array.isArray(answer) ? { options: answer } : {}),
    };
  } catch (error) {
    if (await gone(process_, error)) throw exitedError(process_);
    return { applied: false, models };
  }
}

/**
 * 这次失败是不是因为进程没了。stdout 关闭（`connection_closed`）往往先于
 * `exit` 事件到达，所以先等一小会儿退出信息，再按「退了」作答。
 */
async function gone(process_: AcpProcess, error: unknown): Promise<boolean> {
  if (!process_.alive) return true;
  const reason = (error as { data?: { reason?: unknown } } | null)?.data
    ?.reason;
  if (reason !== "connection_closed") return false;
  await Promise.race([
    process_.exited,
    new Promise((resolve) => {
      const timer = setTimeout(resolve, EXIT_SETTLE_MS);
      timer.unref?.();
    }),
  ]);
  return true;
}

/** 连接关了之后等退出信息的时长。 */
const EXIT_SETTLE_MS = 1_000;

/** 起会话的过程中进程没了。stderr 不进消息（它可能带着用户的输出）。 */
function exitedError(process_: AcpProcess): AcpError {
  const exit = process_.exit;
  const how =
    exit === undefined
      ? "exited"
      : exit.signal !== null
        ? `was killed by ${exit.signal}`
        : `exited with code ${String(exit.code)}`;
  return new AcpError("acp_exited", `the ACP agent ${how} during start`);
}

/**
 * `session/new|load|resume` 答复里的 `modes`：这家报的不是权限模式时（pi 把推理强度
 * 放在里面，另以 `thought_level` 配置项给出）丢掉，免得模式选择器把它当权限模式画。
 */
function reportedModes(
  agentId: string | undefined,
  modes: AcpSessionModeState | null | undefined,
  phase: "new" | "existing",
): AcpSessionModeState | null {
  const source = agentId === undefined ? "permission" : acpModeSource(agentId);
  if (source === "ignore") return null;
  if (source === "table" && agentId !== undefined) {
    // agent 不报（或报的不是权限）：目录取兼容表。新会话从缺省起；接回的会话 agent
    // 已经恢复了上次的模式，现在是哪个不知道（空串），由调用方落一次缺省。
    const available = acpTableModes(agentId).map((mode) => ({
      id: mode.id,
      name: mode.name,
    }));
    if (available.length === 0) return null;
    return {
      availableModes: available,
      currentModeId:
        phase === "new" ? (acpModeIdOf(agentId, "default") ?? "") : "",
    };
  }
  return modes ?? null;
}

/** ama 的 pi 桥在 `error.data.code` 里给的三种起不来的原因。 */
const PI_BRIDGE_CODES = ["pi_outdated", "pi_missing", "pi_no_model"] as const;

/**
 * `session/new` 的 JSON-RPC 错误若带桥的 `error.data.code`，原样作为错误码交给页面，
 * `details` 只留字符串字段（已装版本、最低版本、应装的包）。
 */
function bridgeErrorOf(error: unknown): AcpError | undefined {
  const data = (error as { data?: unknown } | null)?.data;
  if (typeof data !== "object" || data === null) return undefined;
  const code = (PI_BRIDGE_CODES as readonly unknown[]).find(
    (candidate) => candidate === (data as { code?: unknown }).code,
  ) as (typeof PI_BRIDGE_CODES)[number] | undefined;
  if (code === undefined) return undefined;
  const details: Record<string, unknown> = { agentId: "pi" };
  for (const key of ["installed", "minimum", "package"]) {
    const value = (data as Record<string, unknown>)[key];
    if (typeof value === "string") details[key] = value;
  }
  return new AcpError(code, messageOf(error), details);
}

function rpcCode(error: unknown): number | undefined {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "number" ? code : undefined;
}

/* ------------------------------- 按适配器起 ------------------------------- */

export interface AcpAdapterStart extends Omit<
  AcpStartOptions,
  | "program"
  | "args"
  | "modeId"
  | "requireMode"
  | "resume"
  | "agentId"
  | "sessionMeta"
  | "sessionMetaOnNew"
> {
  readonly mode?: PermissionMode;
  readonly profilePath?: string;
  readonly injectionArgs?: readonly string[];
  /** 节点的角色（`agent.role`），见 {@link acpLaunchPlan}。 */
  readonly role?: AgentRole;
  /** 接回这个 CLI 会话 id；方法按适配器表。 */
  readonly resumeSessionId?: string;
  /**
   * 画布工具注入的输入（§5.8）：适配器表 `injection.mcp` 为真时据此带
   * `armadra-hook mcp`；缺席不带。
   */
  readonly canvasMcp?: CanvasMcpInput;
  /**
   * 开会话 `_meta` 的输入（适配器表的 `sessionMeta` 据此算）：画布说明、插件
   * 目录。权限模式取 {@link mode}，不在这里重复。缺席 = 不带 `_meta`。
   */
  readonly metaInput?: Omit<AcpSessionMetaInput, "mode">;
}

/**
 * 按适配器表起：在补齐过的 PATH 上找程序（与 `GET /api/agents` 同一条规则），
 * Windows 的 npm 包装（`.cmd`）换成它背后的 `node <cli.js>`，再 {@link startAcp}。
 */
export async function startAdapter(
  adapter: AcpAdapter,
  options: AcpAdapterStart,
): Promise<AcpHostSession> {
  const plan = adapterStartOptions(adapter, options);
  if (plan instanceof AcpError) throw plan;
  // CLI 本体低于适配器要求的版本：适配器会挂在 `session/new` 里到超时，不如起进程前
  // 就说清楚。SSH 的 CLI 在别的机器上，不在本机核对；预启动的进程同样要核对，
  // 不合格就把领来的进程收掉再报。
  if (options.transport === undefined) {
    const outdated = await checkCliFloor(
      adapter.agentId,
      options.env ?? process.env,
    );
    if (outdated !== undefined) {
      await options.prestarted?.process.terminate().catch(() => undefined);
      throw outdated;
    }
    // 目录家的 Node 区间：不满足不起进程（预启动领来的同样收掉）。
    const nodeOutdated = await checkCatalogNode(
      adapter.agentId,
      options.env ?? process.env,
    );
    if (nodeOutdated !== undefined) {
      await options.prestarted?.process.terminate().catch(() => undefined);
      throw nodeOutdated;
    }
  }
  return startAcp(plan);
}

/**
 * {@link startAdapter} 实际交给 {@link startAcp} 的那一份：程序、argv、环境与
 * MCP 服务器。预启动（`prestart.ts`）按同一份起进程，领走时才对得上。
 */
export function adapterStartOptions(
  adapter: AcpAdapter,
  options: AcpAdapterStart,
): AcpStartOptions | AcpError {
  const ambient = options.env ?? process.env;
  // 经 transport 起的程序在别的机器上：本机不解析，由那边的 PATH 找（是否装了
  // 由调用方先问过那台机器）。
  const resolved =
    options.transport === undefined
      ? resolveCommand(adapter.program, ambient)
      : adapter.program;
  if (resolved === undefined) {
    return new AcpError(
      "acp_not_installed",
      `${adapter.program} is not installed on this machine`,
    );
  }
  // 只收 http / sse 的适配器（Copilot）：stdio 服务器改走启动参数（#858）。它们是
  // argv 的一部分，要排在 `trailingArgs`（grok 的 `stdio`）之前，所以交给计划。
  const wanted =
    options.mcpServers ?? acpMcpServers(adapter, options.canvasMcp);
  const viaArgs = adapter.injection.mcpViaArgs === true;
  const mcpArgs = viaArgs
    ? wanted.flatMap((server) => copilotAcpMcpArgs(server as AcpStdioMcpServer))
    : [];
  const plan = acpLaunchPlan(adapter, {
    extraArgs: mcpArgs,
    ...(options.mode === undefined ? {} : { mode: options.mode }),
    ...(options.profilePath === undefined
      ? {}
      : { profilePath: options.profilePath }),
    ...(options.injectionArgs === undefined
      ? {}
      : { injectionArgs: options.injectionArgs }),
    ...(options.role === undefined ? {} : { role: options.role }),
  });
  if ("code" in plan) return new AcpError(plan.code, plan.message);
  const target =
    options.transport === undefined
      ? launchTargetOf(resolved, ambient)
      : undefined;
  // `armadra-hook` 在 PATH 末尾、路径也在 `ARMADRA_HOOK_BIN`，与终端节点一样：
  // 模型自己选 shell 的时候，技能说明里的
  // `armadra-hook canvas …` 靠它找得到。垫片目录不在里面（一个节点一个状态来源）。
  const hookBin = hookClient();
  const env: NodeJS.ProcessEnv =
    options.transport === undefined
      ? {
          ...ambient,
          // 目录条目固定的环境变量（值不进日志）；先于 PATH 与身份变量，不被它们覆盖。
          ...adapter.env,
          PATH: agentPath(ambient, hookDirectoryOf(hookBin)),
          ...(hookBin === undefined || ambient.ARMADRA_HOOK_BIN !== undefined
            ? {}
            : { ARMADRA_HOOK_BIN: hookBin }),
        }
      : // stream 传输的环境只有要叠到目标机上的变量；目录条目固定的那些也在其中。
        isStreamTransport(options.transport)
        ? { ...ambient, ...adapter.env }
        : ambient;
  const mode = options.mode ?? "default";
  const {
    canvasMcp: _canvasMcp,
    metaInput,
    mcpServers: _given,
    ...rest
  } = options;
  // 画布说明只在这个会话真的带了画布 MCP 时才给：没有 MCP（本机没有 armadra-hook、SSH 的
  // 远端准备失败）就不该告诉模型「一律用 armadra 的工具」。
  const sessionMeta = acpSessionMeta(adapter, {
    ...(wanted.length > 0 || metaInput?.instructions === undefined
      ? metaInput
      : { ...metaInput, instructions: undefined }),
    mode,
  });
  const mcpServers = viaArgs ? [] : wanted;
  return {
    ...rest,
    env,
    ...(mcpServers.length === 0 ? {} : { mcpServers }),
    ...(sessionMeta === undefined ? {} : { sessionMeta }),
    ...(adapter.metaOnNew === true && sessionMeta !== undefined
      ? { sessionMetaOnNew: true }
      : {}),
    ...(adapter.extRequests === undefined
      ? {}
      : { extRequests: adapter.extRequests }),
    agentId: adapter.agentId,
    program: target?.program ?? resolved,
    args: [...(target?.args ?? []), ...plan.args],
    ...(plan.trailingArgs === undefined
      ? {}
      : { trailingArgs: plan.trailingArgs }),
    ...(plan.modeId === undefined
      ? {}
      : {
          modeId: plan.modeId,
          requireMode: mode === "plan",
        }),
    ...(options.resumeSessionId === undefined
      ? {}
      : {
          resume: {
            sessionId: options.resumeSessionId,
            method: adapter.resume,
          },
        }),
  };
}

/**
 * 起一个短命的适配器进程、`initialize`，在它上面做一件事，再收掉。能力探测、
 * 登录 / 登出、列出 Agent 自己的会话都是这一个形状。`prestarted` 给了就用它
 * （菜单打开时预启动的那个，省掉启动与协商），否则按 `options` 起。
 */
/** {@link withAdapterProcess} 交给回调的那一份。 */
export interface AdapterProcessContext {
  readonly process: AcpProcess;
  readonly capabilities: AcpCapabilities;
  /** 实际起适配器的那一份（含 transport 改写后的）。 */
  readonly launch: {
    readonly program: string;
    readonly args: readonly string[];
    readonly trailingArgs?: readonly string[];
    readonly cwd: string;
    readonly env?: NodeJS.ProcessEnv;
  };
}

export async function withAdapterProcess<T>(
  options: Pick<
    AcpStartOptions,
    | "agentId"
    | "program"
    | "args"
    | "cwd"
    | "env"
    | "initializeTimeoutMs"
    | "transport"
    | "trailingArgs"
    | "prestarted"
  >,
  work: (context: AdapterProcessContext) => Promise<T>,
): Promise<T> {
  const launch = launchOf(options);
  const reused = options.prestarted;
  const process_ =
    reused?.process ??
    (await spawnVia(options.transport, {
      program: launch.program,
      args: launch.args,
      cwd: launch.cwd,
      ...(launch.env === undefined ? {} : { env: launch.env }),
      clientInfo: ACP_CLIENT_INFO,
    }));
  try {
    const capabilities =
      reused === undefined
        ? (await negotiate(process_, options)).capabilities
        : capabilitiesOf(reused.initialized);
    remember(options.agentId, capabilities);
    return await work({
      process: process_,
      capabilities,
      launch,
    });
  } finally {
    await process_.terminate();
  }
}

/**
 * 能力探测：起一次、`initialize`、收掉。集成页「检查」与兼容区间核对用；
 * 列表从不调它（一次列表绝不等一个子进程）。
 */
export async function probeAcp(
  options: Pick<
    AcpStartOptions,
    | "agentId"
    | "program"
    | "args"
    | "cwd"
    | "env"
    | "initializeTimeoutMs"
    | "transport"
  >,
): Promise<AcpCapabilities> {
  const launch = launchOf(options);
  const process_ = await spawnVia(options.transport, {
    program: launch.program,
    args: launch.args,
    cwd: launch.cwd,
    ...(launch.env === undefined ? {} : { env: launch.env }),
  });
  try {
    const { capabilities } = await negotiate(process_, options);
    remember(options.agentId, capabilities);
    return capabilities;
  } finally {
    await process_.terminate();
  }
}
