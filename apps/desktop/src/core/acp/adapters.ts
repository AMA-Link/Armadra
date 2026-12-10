import {
  type AcpModeMapping,
  type AgentRole,
  type CatalogAgent,
  type CatalogAgentId,
  type EffectiveVerified,
  catalogAgent,
  effectiveVerified,
  roleFlags,
} from "@armadra/shared";

import type { AcpExtRequestSpec } from "./ext-requests";
import { type AcpSessionMeta } from "./session-meta";
import { DIALECTS } from "../agent/dialects";
import { UNVERSIONED, storedDegraded, storedProbe } from "../agent/probe";
import { type PermissionMode, PERMISSION_MODES } from "../agent/launch";
import {
  type AgentId,
  type AgentSettings,
  baseAgent,
  customAgent,
  isAcpCustom,
  type CustomAgent,
} from "../agent/registry";

/**
 * 七家 Agent 以 ACP 驱动时的启动与映射表（ACP 会话视图设计 §5.2，补全架构
 * §5.1 第 3 条）。
 *
 * 纯数据加两个纯函数，不起进程：程序在补齐过的 PATH 上找（`resolveCommand`，
 * 与终端驱动同一条规则），起进程在 `client.ts`，协商在 `host.ts`。
 *
 * `modes` 的键与 `agent/launch.ts` 的 `permissionFlag` 是同一个集合——
 * `adapters.test.ts` 守着。`null` 表示这家在 ACP 下没有这个模式，界面不出现，
 * 与设置页「只提供有对应参数的权限模式」同一规矩。
 */

/** 这家怎么说 ACP：自带入口、官方适配器、随包的桥（ama 的 `--bridge`）。 */
export const ACP_SUPPORT = ["native", "official", "bundled"] as const;
export type AcpSupport = (typeof ACP_SUPPORT)[number];

/** 跨进程接回用哪个方法；`none` = 只能新开（Copilot）。 */
export const ACP_RESUME = ["load", "resume", "none"] as const;
export type AcpResume = (typeof ACP_RESUME)[number];

/**
 * ACP `sessionId` 与 CLI 自己的会话 id 怎么对上（设计 §4.3）：
 * `same` 相等；`opaque` 对不上，读镜像。
 */
export const ACP_SESSION_ID = ["same", "opaque"] as const;
export type AcpSessionIdRule = (typeof ACP_SESSION_ID)[number];

/** 落点的形状与各家的表在 `@armadra/shared` 的 `ACP_MODE_TABLE`（页面与 core 共用）。 */
export type { AcpModeMapping };

/**
 * `session/new|load|resume` 的 `_meta`（ACP 规范留给各家自己的扩展位）的输入：
 * 会话层手里有、适配器可能要放进 `_meta` 的东西。只有适配器自己的
 * {@link AcpAdapter.sessionMeta} 知道哪个键放哪里——agy 把画布说明放进
 * `_meta.antigravity.systemPrompt.append`，别的 CLI 有别的形状；调用方不按
 * Agent 写分支。
 */
export interface AcpSessionMetaInput {
  readonly mode: PermissionMode;
  /** 画布说明（系统提示的追加文本）；没有就缺席。 */
  readonly instructions?: string;
  /** 要挂给这次会话的插件目录；没有就缺席。 */
  readonly pluginDirs?: readonly string[];
}

export type { AcpSessionMeta } from "./session-meta";
export { systemPromptAppendMeta } from "./session-meta";

export interface AcpAdapter {
  /** 内置 id、目录 id（`acp:<名>`）；`ama` 在 core 的注册表补上之前单列（G1-7）。 */
  readonly agentId: AgentId | CatalogAgentId | `custom:${string}` | "ama";
  readonly support: AcpSupport;
  /** 在补齐过的 PATH 上找的程序名。 */
  readonly program: string;
  /** 程序之后固定的 argv。 */
  readonly args: readonly string[];
  /**
   * 目录条目固定的环境变量（关自更新之类）；并进子进程环境。值不进日志，键不得以
   * `ARMADRA_` 开头（目录守卫用例）。内置与自定义条目缺席。
   */
  readonly env?: Readonly<Record<string, string>>;
  /**
   * 固定 argv 里**必须排在最后**的那一段，放在模式 argv、注入 argv 之后。grok 的
   * `stdio` 是子命令，它的 `--always-approve`、`--plugin-dir` 这些选项要在它之前
   * （实测 `grok agent stdio --always-approve` 不认）。
   */
  readonly trailingArgs?: readonly string[];
  /**
   * 运行时才知道值的那个旗标：`ama --profile <path>`。给了 profile 路径才加，
   * 没给就不加（ama 自己用缺省 profile）。
   */
  readonly profileFlag?: string;
  readonly sessionId: AcpSessionIdRule;
  readonly resume: AcpResume;
  readonly modes: Readonly<Record<PermissionMode, AcpModeMapping | null>>;
  /**
   * 画布注入在 ACP 下还能用的那一半（设计 §5.8）。值（目录、令牌）由会话层
   * 从集成状态里取，这里只说用哪几条：
   *   * `mcp`：`session/new.mcpServers` 带 `armadra-hook mcp`；ama 走 profile
   *     的 host 适配器，不加，免得两套工具表；
   *   * `reuse`：终端启动器给的环境变量 / argv 照用；
   *   * `passthrough`：注入 argv 前面要隔一个 `--`（ama 的 pi 桥原样交给 pi）；
   *   * `mods`：Claude Code mod 经 `CLAUDE_CODE_PLUGIN_DIRS` 挂给适配器起的 CLI。
   */
  readonly injection: {
    readonly mcp: boolean;
    readonly reuse: readonly ("env" | "args")[];
    readonly passthrough?: "--";
    /**
     * `mcp` 的服务器不走 `session/new.mcpServers`、改成启动参数里的内联
     * 配置（Copilot：它在 ACP 下只收 http / sse，stdio 条目被丢弃，#858）。
     */
    readonly mcpViaArgs?: boolean;
    /**
     * 挂 Claude Code mod（契约 §59）：`CLAUDE_CODE_PLUGIN_DIRS` 指向 mod 目录、
     * `ARMADRA_MOD_PROFILE=acp`，门是适配器自带 CLI 的版本。mod 要靠节点身份
     * 找端点，所以这一家不预启动。
     */
    readonly mods?: boolean;
  };
  /**
   * 开会话时放进 `_meta` 的东西（见 {@link AcpSessionMetaInput}）。纯函数；
   * 答 `undefined` 或空对象就不带 `_meta`，线路与没有这个字段时逐字节相同。
   * 缺席 = 这家不用。
   */
  readonly sessionMeta?: (
    input: AcpSessionMetaInput,
  ) => AcpSessionMeta | undefined;
  /**
   * `sessionMeta` 的键名与效果有没有核实过（用真账号 / 脚本化模型看过它真的落进系统提示）。
   * `false` 的适配器**不发** `_meta`，线路与没有 `sessionMeta` 时逐字节相同；核实之后改成
   * `true`（agy 的核对步骤在 Armadra#1053）。缺席 = 不需要核实（没有 `sessionMeta`，或老适配器）。
   */
  readonly metaVerified?: boolean;
  /**
   * `_meta` 只在 `session/new` 时生效（grok 的文档与 1.0.92 实测：`rules` 在
   * `session/load|resume` 时被忽略）：`true` 的适配器只在新建会话时带，恢复时不带。
   */
  readonly metaOnNew?: boolean;
  /**
   * 这家会发给客户端、要人决定的 `_` 开头的扩展请求（方法名 → 怎么呈现、怎么应
   * 答，见 `ext-requests.ts`）。缺席 = 没有。客户端不声明 `features.extRequest` 时
   * 不传回调，行为不变。
   */
  readonly extRequests?: Readonly<Record<string, AcpExtRequestSpec>>;
  /** 前台进程门认的 argv[0] basename（会话 pid 就是适配器 pid）。 */
  readonly expectedProcess: readonly string[];
  /**
   * 以 ACP 驱动时它怎么在画布上建 Agent（契约 §48）：`mcp` = `canvas_open_agent`
   * / `canvas_team` 两个 MCP 工具（`injection.mcp` 必须为真）；`runners` = ama 的
   * 宿主 `HostApi.runners`；`none` = 适配器不接 MCP，
   * 只有终端视图能建。
   */
  readonly canvasTools: AcpCanvasTools;
}

export const ACP_CANVAS_TOOLS = ["mcp", "runners", "none"] as const;
export type AcpCanvasTools = (typeof ACP_CANVAS_TOOLS)[number];

/**
 * 一家一行，行本身在各家的方言文件里（`agent/dialects/<agent>.ts` 的 `acp`），
 * 这里只按方言注册表的顺序收齐。
 */
export const ACP_ADAPTERS: readonly AcpAdapter[] = DIALECTS.flatMap(
  (dialect) => (dialect.acp === undefined ? [] : [dialect.acp]),
);

export function acpAdapter(agentId: string): AcpAdapter | undefined {
  return ACP_ADAPTERS.find((adapter) => adapter.agentId === agentId);
}

/**
 * 这一次开会话要带的 `_meta`；适配器不用、给的是空对象时答 `undefined`。
 * 空的命名空间也不带：`{ ns: {} }` 对 Agent 没有意义，却会改变线路。
 */
export function acpSessionMeta(
  adapter: AcpAdapter,
  input: AcpSessionMetaInput,
): AcpSessionMeta | undefined {
  if (adapter.metaVerified === false) return undefined;
  const meta = adapter.sessionMeta?.(input);
  if (meta === undefined) return undefined;
  const entries = Object.entries(meta).filter(([, value]) => {
    if (value === undefined || value === null) return false;
    if (typeof value === "object" && !Array.isArray(value)) {
      return Object.keys(value).length > 0;
    }
    return true;
  });
  return entries.length === 0 ? undefined : Object.fromEntries(entries);
}

/** 这家在 ACP 下真有落点的权限模式；`default` 总在。 */
export function acpPermissionModes(
  adapter: AcpAdapter,
): readonly PermissionMode[] {
  return PERMISSION_MODES.filter(
    (mode) => mode === "default" || adapter.modes[mode] !== null,
  );
}

export interface AcpLaunchOptions {
  readonly mode?: PermissionMode;
  /** ama 的 profile 路径（G1-7 的注入产物）。 */
  readonly profilePath?: string;
  /** 终端注入复用的 argv（`reuse` 含 `args` 时才用）。 */
  readonly injectionArgs?: readonly string[];
  /** 节点的角色（`agent.role`）：只有注册表给它配了旗标的 CLI 才加。 */
  readonly role?: AgentRole;
  /**
   * 调用方另有的 argv（Copilot 把 stdio MCP 服务器改成启动参数）。排在注入之后、
   * `trailingArgs` 之前：`stdio` 这类子命令必须最后。
   */
  readonly extraArgs?: readonly string[];
}

export interface AcpLaunchPlan {
  /** 程序之后的完整 argv（含末尾的 {@link trailingArgs}）。 */
  readonly args: readonly string[];
  /** `args` 末尾那段必须排最后的固定 argv；没有就缺席。 */
  readonly trailingArgs?: readonly string[];
  /** 起会话后要 `session/set_mode` 的 id；缺席 = 不调。 */
  readonly modeId?: string;
}

export type AcpLaunchError = {
  readonly code: "acp_mode_unsupported";
  readonly message: string;
};

/**
 * 一次启动的 argv 与模式 id。顺序：固定 argv → profile → 角色 → 模式 argv → 注入
 * （`passthrough` 的放最后，前面隔 `--`），再是 `trailingArgs`。没有落点的模式答错误而不是悄悄
 * 用缺省：一个说了 `plan` 却以可写模式起来的会话比起不来更糟。
 */
export function acpLaunchPlan(
  adapter: AcpAdapter,
  options: AcpLaunchOptions = {},
): AcpLaunchPlan | AcpLaunchError {
  const mode = options.mode ?? "default";
  const mapping = adapter.modes[mode];
  if (mapping === null) {
    return {
      code: "acp_mode_unsupported",
      message: `${adapter.agentId} has no ACP mapping for permission mode ${mode}`,
    };
  }
  const args = [...adapter.args];
  if (adapter.profileFlag !== undefined && options.profilePath !== undefined) {
    args.push(adapter.profileFlag, options.profilePath);
  }
  args.push(...roleFlags(adapter.agentId, options.role));
  args.push(...(mapping.args ?? []));
  const injection = adapter.injection.reuse.includes("args")
    ? (options.injectionArgs ?? [])
    : [];
  if (injection.length > 0) {
    if (adapter.injection.passthrough !== undefined) {
      args.push(adapter.injection.passthrough);
    }
    args.push(...injection);
  }
  args.push(...(options.extraArgs ?? []));
  const trailing = adapter.trailingArgs ?? [];
  args.push(...trailing);
  return {
    args,
    ...(trailing.length === 0 ? {} : { trailingArgs: trailing }),
    ...(mapping.modeId === undefined ? {} : { modeId: mapping.modeId }),
  };
}

/**
 * 目录家的适配器行（设计 §3.2）：纯函数，由条目与生效的 `verified` 位算出，不加新
 * 枚举值。没核实的位一律取最保守的值：`mcp` 假 = 不带 `mcpServers`、没有画布
 * 工具；`load` 假 = 只能新开；`modes` 假 = 只有 `default`。
 */
export function catalogAdapter(
  entry: CatalogAgent,
  effective: EffectiveVerified,
): AcpAdapter {
  const modes = Object.fromEntries(
    PERMISSION_MODES.map((mode) => [
      mode,
      mode === "default"
        ? effective.modes
          ? (entry.modes.default ?? {})
          : {}
        : effective.modes
          ? (entry.modes[mode] ?? null)
          : null,
    ]),
  ) as AcpAdapter["modes"];
  return {
    agentId: entry.id,
    support: "native",
    program: entry.launch.program,
    args: [...entry.launch.args],
    ...(entry.launch.env === undefined ? {} : { env: { ...entry.launch.env } }),
    sessionId: "opaque",
    resume: effective.load ? "load" : "none",
    modes,
    injection: { mcp: effective.mcp, reuse: [] },
    expectedProcess: [
      ...(entry.launch.expectedProcess ?? [entry.launch.program]),
    ],
    canvasTools: effective.mcp ? "mcp" : "none",
  };
}

/** 目录条目按探测缓存与失败记录算出的适配器行（读缓存，不起进程）。 */
export function catalogAdapterOf(entry: CatalogAgent): AcpAdapter {
  return catalogAdapter(
    entry,
    effectiveVerified(entry, storedProbe(entry.id), storedDegraded(entry.id)),
  );
}

/** 自定义 ACP 条目里人声明的两位，减去运行里失败过的，剩下生效的。 */
export interface CustomAcpEffective {
  readonly mcp: boolean;
  readonly load: boolean;
}

/**
 * 自己说 ACP 的自定义条目的适配器行（设计 §2.4）：纯函数。没有 `verified` 位，能力
 * 就是人声明的两位（缺省都假）与失败记录的交集；其余一律最保守：只有 `default`
 * 模式、没有登录探测、没有注入、会话 id 对不上 CLI 自己的。命令只是一个程序，
 * 参数是数组，起进程不经 shell。环境变量由会话层并入子进程，不放在这一行里。
 */
export function customAcpAdapter(
  custom: Pick<CustomAgent, "id" | "launchCmd" | "args">,
  effective: CustomAcpEffective,
): AcpAdapter {
  const modes = Object.fromEntries(
    PERMISSION_MODES.map((mode) => [mode, mode === "default" ? {} : null]),
  ) as AcpAdapter["modes"];
  return {
    agentId: custom.id as `custom:${string}`,
    support: "native",
    program: custom.launchCmd,
    args: [...(custom.args ?? [])],
    sessionId: "opaque",
    resume: effective.load ? "load" : "none",
    modes,
    injection: { mcp: effective.mcp, reuse: [] },
    expectedProcess: [
      custom.launchCmd.split(/[/\\]/).pop() ?? custom.launchCmd,
    ],
    canvasTools: effective.mcp ? "mcp" : "none",
  };
}

/** 声明的位减去这一版（没读出版本就是 {@link UNVERSIONED}）上失败过的。 */
export function customAcpEffective(custom: CustomAgent): CustomAcpEffective {
  const version = storedProbe(custom.id)?.version ?? UNVERSIONED;
  const failures = storedDegraded(custom.id);
  const failed = failures?.version === version ? failures.bits : [];
  return {
    mcp: custom.acp?.mcp === true && !failed.includes("mcp"),
    load: custom.acp?.load === true && !failed.includes("load"),
  };
}

/**
 * 这个 Agent 以 ACP 起时用哪一行适配器。次序：内置 → 目录 → 自己说 ACP 的自定义 →
 * 借内置的自定义。`custom:` 条目借它基础 CLI 的；基础
 * CLI 自己就是 ACP 入口（`native`）时，条目的启动程序与参数顶替表里的程序——
 * 一个包装了 `opencode` 的自定义条目，它的 ACP 入口就是那个包装。
 */
export function adapterFor(
  settings: AgentSettings,
  agentId: string,
): AcpAdapter | undefined {
  const listed = catalogAgent(agentId);
  if (listed !== undefined) return catalogAdapterOf(listed);
  const own = customAgent(settings, agentId);
  if (own !== undefined && isAcpCustom(own)) {
    return customAcpAdapter(own, customAcpEffective(own));
  }
  const adapter = acpAdapter(baseAgent(settings, agentId));
  if (adapter === undefined) return undefined;
  const custom = customAgent(settings, agentId);
  if (custom === undefined || adapter.support !== "native") return adapter;
  return {
    ...adapter,
    program: custom.launchCmd,
    args: [...(custom.args ?? []), ...adapter.args],
    expectedProcess: [
      ...adapter.expectedProcess,
      custom.launchCmd.split(/[/\\]/).pop() ?? custom.launchCmd,
    ],
  };
}
