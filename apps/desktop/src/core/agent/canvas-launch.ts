import { existsSync } from "node:fs";
import { delimiter } from "node:path";

import { AGENT_ROLES, BARE_LAUNCH_ENV, type AgentRole } from "@armadra/shared";

import {
  type ShellDialect,
  shellCommandLine,
  shellDialect,
} from "../terminal/shell";
import {
  artifactLayout,
  canvasInjection,
  claudeLoadsMods,
  currentLauncher,
  isInjected,
  prepareInjection,
  shimDirectoryOf,
} from "../hook/install/inject";
import { canvasPath, defaultShell } from "../terminal/environment";
import { settingsDomain } from "../settings";
import { catalogFile, prepareCodexCatalog } from "./codex-catalog";
import { planLaunch } from "./launch";
import {
  type AgentSettings,
  baseAgent,
  launchTargetOf,
  resolveCommand,
} from "./registry";

/**
 * The one exit every canvas launch line leaves the core through
 * (docs/design/canvas-launcher.md §9).
 *
 * The core starts a CLI on four roads — dependency orchestration, the Eco
 * wake-up, a schedule's cold start, and (through the page, which builds its
 * own line from `GET /api/agents`' `launcher`) every node the user or
 * `open-agent` / `team` creates. The first three all build their line here. A
 * structural test (`canvas-launch.test.ts`) fails if a launch line is built
 * anywhere else.
 *
 * The line carries no injection. It starts the data directory's launcher
 * `run/<cli>` with the program and the CLI's own flags as its arguments; the
 * launcher appends the injected argv and sets the injected environment for
 * the CLI process alone, and only when `ARMADRA_NODE_ID` is set — the same
 * line run again from shell history outside the canvas is a plain start.
 * Without a current launcher the line is bare: no injection rather than the
 * old injection on the line.
 *
 * The node terminal's half ({@link canvasEnvironment}) puts `shims/` first on
 * its `PATH`, so a CLI the user types by name goes through the launcher too.
 *
 * On Windows the program is what the npm / pnpm wrapper runs, not the wrapper
 * (`windows-shim.ts`): a `.cmd` has `cmd.exe` read every argument a second
 * time. A wrapper that cannot be read stays the program, and then only words
 * that survive both reads go on the line (`shellCommandLine`).
 */

export interface CanvasLaunchRequest {
  readonly settings: AgentSettings;
  /** Our data directory; without one there is nothing to inject. */
  readonly dataDir?: string;
  /** The node's agent id — a `custom:` entry is injected as its base. */
  readonly agentId: string;
  readonly nodeId?: string;
  readonly permissionMode?: string;
  readonly model?: string;
  /** 节点的 `agent.tier`；只有 ama 带 `--tier`。 */
  readonly tier?: string;
  /** The node's `agent.role` ({@link agentRoleOf}). */
  readonly role?: AgentRole;
  /** Continue this provider session. */
  readonly resume?: string;
  /** Fork this provider session (contract §141). */
  readonly fork?: string;
  /**
   * The program resolved on this machine (`GET /api/agents`' `resolvedPath`);
   * the registry's name otherwise — looked up on PATH here on Windows, where
   * the shell would find the `.cmd` wrapper.
   */
  readonly program?: string;
  /**
   * A frozen argv (a schedule's plan) used *instead of* the flags derived
   * from the permission mode and model — the plan already carries those.
   */
  readonly frozenArgs?: readonly string[];
  /**
   * The dialect of the shell the line is typed into ({@link nodeDialect}).
   * The core's own default shell's when absent.
   */
  readonly dialect?: ShellDialect;
  /**
   * The node's terminal is an SSH session: the line is read by a POSIX shell
   * on the execution host. It names no launcher and no program resolved
   * here — those paths are this machine's; the host's shims
   * (`hook/install/remote.ts`) hand the CLI to the host's launcher.
   */
  readonly ssh?: boolean;
}

export interface CanvasLaunch {
  /** The launcher when there is one, the CLI's program otherwise. */
  readonly program: string;
  /**
   * The whole argv after {@link program}, literal — for a caller that execs
   * it. Through a launcher the CLI's program is its first word; the
   * injection is never here, the launcher adds it.
   */
  readonly args: readonly string[];
  /** `run/<cli>` this line goes through; absent on a bare line. */
  readonly launcher?: string;
  /** The line typed into the node's shell, quoted for its dialect. */
  readonly line: string;
}

/**
 * The dialect a node's launch line is written in: the shell its terminal
 * runs. An SSH node's line is read by the shell on the far host, which is a
 * POSIX login shell whatever this machine is; a local node without a shell
 * of its own runs the default one ({@link defaultShell}, `COMSPEC` on
 * Windows).
 */
export function nodeDialect(
  shell: string | undefined,
  ssh = false,
  /** 远端主机的平台（握手报的 `process.platform`）：win32 的配对主机写 PowerShell 的方言。 */
  hostPlatform?: string,
): ShellDialect {
  if (ssh) return hostPlatform === "win32" ? "powershell" : "posix";
  return shellDialect(shell ?? defaultShell());
}

/**
 * The launcher a canvas line of `agentId` goes through on this machine — a
 * `custom:` entry's is its base CLI's — or `undefined` when there is none
 * current (`hook/install/inject.ts::currentLauncher`): not written yet, no data
 * directory, Windows without `armadra-launch.exe`. The one place the core asks.
 */
export function launcherFor(
  settings: AgentSettings,
  dataDir: string | undefined,
  agentId: string,
): string | undefined {
  if (dataDir === undefined) return undefined;
  return currentLauncher(dataDir, baseAgent(settings, agentId));
}

export function canvasLaunch(request: CanvasLaunchRequest): CanvasLaunch {
  const plan = planLaunch(request.settings, {
    agentId: request.agentId,
    ...(request.resume === undefined ? {} : { resume: request.resume }),
    ...(request.fork === undefined ? {} : { fork: request.fork }),
    ...(request.permissionMode === undefined
      ? {}
      : { permissionMode: request.permissionMode }),
    ...(request.model === undefined ? {} : { model: request.model }),
    ...(request.tier === undefined ? {} : { tier: request.tier }),
    ...(request.role === undefined ? {} : { role: request.role }),
  });
  const ssh = request.ssh === true;
  const flags = request.frozenArgs ?? plan.args;
  // 这次启动指定了模型：让目录补全也认它（后台取，下一次启动起生效）。
  if (
    !ssh &&
    request.dataDir !== undefined &&
    request.model !== undefined &&
    baseAgent(request.settings, request.agentId) === "codex"
  ) {
    prepareCodexModelCatalog(request.dataDir, { models: [request.model] });
  }
  // 本机解析到的程序路径在执行主机上不存在：SSH 节点用注册表里的程序名，由
  // 远端 shell 的 PATH 找（垫片排在最前面）。本机在 Windows 上则绕过 npm 的
  // `.cmd` 包装，直接起它背后的程序。
  const resolved = ssh
    ? plan.program
    : (request.program ??
      (process.platform === "win32"
        ? resolveCommand(plan.program)
        : undefined) ??
      plan.program);
  const target = ssh ? undefined : launchTargetOf(resolved);
  const cli = target?.program ?? resolved;
  const launcher = ssh
    ? undefined
    : launcherFor(request.settings, request.dataDir, request.agentId);
  // 经启动器时，程序与它的前置词都是启动器的参数；注入由启动器接在最后。
  const lead = [
    ...(launcher === undefined ? [] : [cli]),
    ...(target?.args ?? []),
  ];
  const program = launcher ?? cli;
  const args = [...lead, ...flags];
  const dialect = ssh
    ? (request.dialect ?? nodeDialect(undefined, true))
    : (request.dialect ?? nodeDialect(undefined));
  return {
    program,
    args,
    ...(launcher === undefined ? {} : { launcher }),
    line: shellCommandLine(program, args, dialect),
  };
}

/**
 * A node's `data.agent.role` when it is one we know; anything else is no role
 * — a value this core does not know must not start the CLI some other way.
 */
export function agentRoleOf(
  agent: Readonly<Record<string, unknown>>,
): AgentRole | undefined {
  const role = agent.role;
  return typeof role === "string" &&
    (AGENT_ROLES as readonly string[]).includes(role)
    ? (role as AgentRole)
    : undefined;
}

/** The same launch as one line of shell text, each word quoted only if needed. */
export function canvasLaunchLine(request: CanvasLaunchRequest): string {
  return canvasLaunch(request).line;
}

/**
 * Codex 的模型目录补全（契约 §156）：同步地把缓存里已有的补全写成目录文件（没
 * 有就删掉旧文件），后台再去 modelinfo.dev 取缺的。必须在 `prepareInjection`
 * 之前调用——启动器是按目录文件在不在来决定带不带 `model_catalog_json` 的；后台
 * 抓到新结果后会自己重写启动器。从不抛、从不等网络。
 */
export function prepareCodexModelCatalog(
  dataDir: string,
  options: {
    readonly models?: readonly string[];
    /** 取 Codex 自带目录用的程序；缺省 PATH 上的 `codex`。 */
    readonly binary?: string | undefined;
    readonly env?: NodeJS.ProcessEnv;
  } = {},
): boolean {
  try {
    return prepareCodexCatalog({
      dataDir,
      // 没有设置存储（单元测试的装配）按关：那里不该起 codex、不该联网。
      enabled: codexMetadataOn(),
      models: options.models ?? [],
      binary: options.binary ?? resolveCommand("codex"),
      ...(options.env === undefined ? {} : { env: options.env }),
      onChanged: () => {
        try {
          prepareInjection("codex", { dataDir });
        } catch {
          // 下一次启动再写；目录文件已经在盘上。
        }
      },
    });
  } catch {
    return false;
  }
}

function codexMetadataOn(): boolean {
  const domain = settingsDomain();
  return (
    domain !== undefined &&
    domain.settings.get("models.codexMetadata") !== false
  );
}

/**
 * Codex 的 ACP 适配器把 `CODEX_CONFIG`（JSON）当会话配置交给 Codex。目录文件在时
 * 经它传 `model_catalog_json`；用户自己设了 `CODEX_CONFIG` 就不碰。
 */
export function codexConfigEnvironment(
  catalog: string | undefined,
  ambient: NodeJS.ProcessEnv,
): readonly (readonly [string, string])[] {
  if (catalog === undefined || (ambient.CODEX_CONFIG ?? "") !== "") return [];
  return [["CODEX_CONFIG", JSON.stringify({ model_catalog_json: catalog })]];
}

/** 目录文件此刻在不在（给 ACP 的 `CODEX_CONFIG` 用）。 */
function codexCatalogPath(dataDir: string): string | undefined {
  const path = catalogFile(dataDir);
  return existsSync(path) ? path : undefined;
}

/**
 * The environment a canvas node's terminal carries for its CLI
 * (docs/design/canvas-launcher.md §4.3), and the moment the artifacts and the
 * launcher are made current: a terminal is about to start this CLI.
 *
 * Two variables, whatever the CLI: `ARMADRA_SHIMS` and a `PATH` with that
 * directory first. The injection's own environment (`OPENCODE_CONFIG_DIR`,
 * `COPILOT_CUSTOM_INSTRUCTIONS_DIRS`) is not here: the launcher sets it for
 * the CLI process alone, so nothing else the shell starts inherits it.
 *
 * Nothing for an SSH node — the far host's shims are put on its `PATH` by the
 * remote shell command (`remote/integration.ts`) — and nothing for a CLI
 * without an injection. A failure to write the files never stops the
 * terminal: the launch simply goes without, and the log says why.
 */
export function canvasEnvironment(
  settings: AgentSettings,
  dataDir: string,
  agentId: string,
  log?: (message: string, fields: Record<string, unknown>) => void,
  options: {
    readonly ssh?: boolean;
    readonly ambient?: NodeJS.ProcessEnv;
  } = {},
): readonly (readonly [string, string])[] {
  const base = baseAgent(settings, agentId);
  if (!isInjected(base)) return [];
  if (base === "codex" && options.ssh !== true) {
    prepareCodexModelCatalog(dataDir, {
      ...(options.ambient === undefined ? {} : { env: options.ambient }),
    });
  }
  try {
    prepareInjection(base, { dataDir });
  } catch (error) {
    log?.("could not prepare the canvas injection", {
      agentId: base,
      error: error instanceof Error ? error.message : String(error),
    });
  }
  // 零注入（契约 §113）：启动器见 `ARMADRA_BARE` 非空就原样启动 CLI。SSH 节点
  // 的这个变量随 `ARMADRA_*` 转发到执行主机。
  const bare: readonly (readonly [string, string])[] =
    settings.bareLaunch?.(base) === true ? [[BARE_LAUNCH_ENV, "1"]] : [];
  if (options.ssh === true) return bare;
  const shims = shimDirectoryOf(dataDir);
  return [
    ...bare,
    ["ARMADRA_SHIMS", shims],
    ["PATH", canvasPath(shims, options.ambient)],
  ];
}

/* ------------------------------- ACP 驱动 -------------------------------- */

/** 适配器表里决定注入怎么复用的那两项（`core/acp/adapters.ts`）。 */
export interface AcpInjectionRule {
  readonly injection: {
    readonly reuse: readonly ("env" | "args")[];
    /** 挂 Claude Code mod（`core/acp/adapters.ts` 的 `injection.mods`）。 */
    readonly mods?: boolean;
  };
  /** ama：注入只有一个 `--profile <path>`，由适配器表单独接（`profileFlag`）。 */
  readonly profileFlag?: string;
}

/** {@link acpInjection} 的可选输入。 */
export interface AcpInjectionOptions {
  /** Codex 适配器自带的 `codex`（取它自己的目录来补）；缺席用 PATH 上的。 */
  readonly codexBinary?: string;
  /**
   * 适配器真正会起的 Claude Code 的版本（适配器自带 SDK 里的那份，不是 PATH
   * 上的 `claude`）；未知为 `null` / 缺席，mod 的门关着。
   */
  readonly claudeVersion?: string | null;
  /** 适配器进程原本的环境：`CLAUDE_CODE_PLUGIN_DIRS` 在它后面追加。 */
  readonly ambient?: NodeJS.ProcessEnv;
}

/** ACP 下 mod 的那一档（契约 §59）：`ARMADRA_MOD_PROFILE` 的值。 */
export const ACP_MOD_PROFILE = "acp";

export interface AcpInjection {
  readonly env: readonly (readonly [string, string])[];
  readonly args: readonly string[];
  /** `profileFlag` 的值（ama 的 profile 路径）；没有就缺席。 */
  readonly profilePath?: string;
}

/**
 * 画布注入在 ACP 驱动下还能用的那一半（ACP 会话视图设计 §5.8）。
 *
 * 终端驱动的注入由启动器 `run/<cli>` 接在 CLI 的 argv 与环境上；ACP 驱动由
 * core 直接起适配器，没有启动器，所以这里把同一份注入（`canvasInjection`，
 * 产物先确保为最新）按适配器表的 `reuse` 裁剪：只留这家的 ACP 入口真认的
 * 环境变量或 argv，其余（Hook 设置、插件目录、系统提示文件）在 ACP 下没有对应
 * 的参数，画布工具改由 `session/new.mcpServers` 承担。终端驱动的注入产物与
 * 启动行一个字节不改。
 */
export function acpInjection(
  settings: AgentSettings,
  dataDir: string,
  agentId: string,
  rule: AcpInjectionRule,
  log?: (message: string, fields: Record<string, unknown>) => void,
  options: AcpInjectionOptions = {},
): AcpInjection {
  const base = baseAgent(settings, agentId);
  if (!isInjected(base)) return { env: [], args: [] };
  if (base === "codex") {
    prepareCodexModelCatalog(dataDir, {
      ...(options.codexBinary === undefined
        ? {}
        : { binary: options.codexBinary }),
      ...(options.ambient === undefined ? {} : { env: options.ambient }),
    });
  }
  try {
    prepareInjection(base, { dataDir });
  } catch (error) {
    log?.("could not prepare the canvas injection", {
      agentId: base,
      error: error instanceof Error ? error.message : String(error),
    });
  }
  // The canvas MCP server comes with `session/new` (and its session binding),
  // not from the terminal launch line: two servers of one name otherwise.
  const injection = canvasInjection({ dataDir, agentId: base, mcp: false });
  if (rule.profileFlag !== undefined) {
    const at = injection.args.indexOf(rule.profileFlag);
    const profilePath = at >= 0 ? injection.args[at + 1] : undefined;
    return {
      env: [],
      args: [],
      ...(profilePath === undefined ? {} : { profilePath }),
    };
  }
  // Codex 的 ACP 适配器没有启动器，目录文件经它认的 `CODEX_CONFIG`（JSON，作
  // 会话配置）交给 Codex；用户自己设了 `CODEX_CONFIG` 就不碰。
  const catalog = base === "codex" ? codexCatalogPath(dataDir) : undefined;
  const ambient = options.ambient ?? process.env;
  const catalogEnv = codexConfigEnvironment(catalog, ambient);
  return {
    env: [
      ...(rule.injection.reuse.includes("env") ? injection.env : []),
      ...catalogEnv,
      ...(rule.injection.mods === true
        ? acpModEnvironment(dataDir, base, options)
        : []),
    ],
    args: rule.injection.reuse.includes("args") ? injection.args : [],
  };
}

/**
 * ACP 下挂 Claude Code mod 的环境（契约 §59，设计 claude-mods.md §5.2）。
 *
 * 适配器经 SDK 起 CLI，没有 `--plugin-dir`；`CLAUDE_CODE_PLUGIN_DIRS` 是同一件事
 * 给 SDK 宿主的写法，适配器把进程环境整体透传给 CLI。只挂 mod，不挂技能插件：
 * ACP 下画布工具走 MCP，再来一份技能说明就是两套。`ARMADRA_MOD_PROFILE=acp`
 * 让 mod 不转发状态、不画状态栏（节点状态由 ACP 会话写，再来一路 `hook` 就是
 * 两个写者），只注册斜杠命令并发 hello。
 *
 * 门与终端驱动同一个 {@link claudeLoadsMods}，但版本是适配器自带的那份 CLI 的；
 * 未知即关。适配器环境里原有的 `CLAUDE_CODE_PLUGIN_DIRS` 保留，mod 接在后面。
 */
export function acpModEnvironment(
  dataDir: string,
  agentId: string,
  options: AcpInjectionOptions = {},
): readonly (readonly [string, string])[] {
  if (agentId !== "claude") return [];
  if (!claudeLoadsMods(options.claudeVersion)) return [];
  const modDir = artifactLayout(dataDir, "claude").modDir;
  if (modDir === undefined) return [];
  const before = options.ambient?.CLAUDE_CODE_PLUGIN_DIRS ?? "";
  const dirs = before
    .split(delimiter)
    .filter((dir) => dir !== "" && dir !== modDir);
  return [
    ["CLAUDE_CODE_PLUGIN_DIRS", [...dirs, modDir].join(delimiter)],
    ["ARMADRA_MOD_PROFILE", ACP_MOD_PROFILE],
  ];
}
