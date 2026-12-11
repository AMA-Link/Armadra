import { execFileSync } from "node:child_process";
import {
  accessSync,
  constants,
  lstatSync,
  realpathSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, sep } from "node:path";
import {
  AGENT_CATALOG,
  type CatalogAgent,
  type CatalogAgentId,
  catalogAgent,
} from "@armadra/shared";
import { agentPath, hookClient } from "../terminal/environment";
import { type ShimTarget, fileProbe, shimTarget } from "./windows-shim";

/**
 * The nine built-in agent CLIs this build knows, plus the catalog's ACP-only
 * agents (`acp:<名>`, `packages/shared/src/agent-catalog/`), and what each of
 * them can do.
 *
 * Ported from the pre-merge implementation. Only what the core needs lives here
 * — ids, labels, launch programs and capabilities. The canonical registry
 * (flags, prompt assembly, hook events) stays in `packages/shared`; the launch
 * line is assembled in the web app and typed into the PTY.
 *
 * Gemini is not in the built-in list and is not coming back as one: migration
 * 0014 retired its terminal adapter (hooks, transcripts, quota queries). A
 * `acp:gemini` catalog entry, if the catalog ever carries one, is an ACP session
 * only and restores none of that.
 */

export const AGENT_IDS = [
  "claude",
  "codex",
  "opencode",
  "pi",
  "omp",
  "copilot",
  "ama",
  "agy",
  "grok",
] as const;

export type AgentId = (typeof AGENT_IDS)[number];

export const AGENT_CAPABILITIES = [
  "hooks",
  // May drive a linked browser node's session. A custom Agent can switch it
  // off; nothing can switch it on for a base adapter that does not declare it.
  "browser",
  "resume",
  "subagent",
  "contextLink",
  "usage",
  "nativeRecurrence",
  "structuredInputAck",
  "supportsModelSelection",
] as const;

export type AgentCapability = (typeof AGENT_CAPABILITIES)[number];

/* ------------------------------ state sources ----------------------------- */

// 词汇表、常量与「是否上报」判定都在 `./state-source`；这里只转出，旧的导入路径不变。
export {
  AGENT_STATE_SOURCES,
  OBSERVED,
  STATE_SOURCE_ACP,
  STATE_SOURCE_EXTENSION,
  STATE_SOURCE_HOOK,
  STATE_SOURCE_TRANSCRIPT,
  channelUnbound,
  markChannelUnbound,
  nodeStateChannel,
  refreshNodeState,
  registerNodeChannelGate,
  registerStateRefresher,
  stateSourceFor,
  stateSourceIsReported,
} from "./state-source";

/**
 * 这个 provider 启动完成时会不会一条 hook 事件都不发（`startsSilently`）。
 *
 * 与 {@link stateSourceFor} 并排放：两个都是「这家 CLI 的适配长什么样」的事实，
 * 与此刻的观测无关。自定义 Agent 按 base 问——换一个标签或程序名不会让 Codex
 * 突然开始发 `session_start`。
 *
 * 它**只**回答「第一次空闲能不能靠观察」。有这一位的 CLI 仍然有状态通道：第一
 * 条投递之后，`user_prompt_submit` 与 `stop` 照常到，此后每一条都走上报那条路。
 */
export function startsSilently(provider: string): boolean {
  return definition(provider)?.startsSilently === true;
}

/**
 * 这个 provider 每开始一轮都会上报一次提交信号（hook 的 `UserPromptSubmit` /
 * `newTurn`、grok 的事件文件、ACP 的 `newTurn`），投递后据此确认回车真的被
 * 提交了（契约 §131）。没有信号的 CLI（agy）不做确认。自定义 Agent 按 base 问。
 */
export function hasSubmitSignal(provider: string): boolean {
  return definition(provider)?.submitSignal === true;
}

/* -------------------------------- definitions ------------------------------ */

export interface AgentDefinition {
  readonly id: AgentId | CatalogAgentId;
  readonly label: string;
  readonly color: string;
  readonly launchCmd: string;
  readonly promptMode: string;
  readonly capabilities: readonly AgentCapability[];
  /**
   * argv[0] basenames that mean "this pane is still running that agent"
   * (`packages/shared`'s `expectedProcess`). A CLI the launcher execs into a
   * runner (ama on the bundled Electron) is seen by tmux as the runner.
   */
  readonly expectedProcess: readonly string[];
  /**
   * 这家 CLI **启动完成时一条 hook 事件都不发**。
   *
   * 不是「没装适配」，也不是「适配坏了」：事件全部 enabled，第一条仍然要等人
   * 在里面提交过一次输入。所以这种节点的第一次「空闲」不存在于任何上报里，
   * 只能靠观察（§4.3 的那条路），而后续每一条照常走 hook。
   */
  readonly startsSilently?: boolean;
  /** 每开始一轮都有提交信号可确认（{@link hasSubmitSignal}）。 */
  readonly submitSignal?: boolean;
}

export const AGENT_REGISTRY: readonly AgentDefinition[] = [
  {
    id: "claude",
    submitSignal: true,
    label: "Claude Code",
    color: "#d97757",
    launchCmd: "claude",
    promptMode: "argv",
    expectedProcess: ["claude"],
    capabilities: [
      "hooks",
      "resume",
      "subagent",
      "contextLink",
      "browser",
      "usage",
      "structuredInputAck",
      "supportsModelSelection",
    ],
  },
  {
    id: "codex",
    submitSignal: true,
    label: "Codex",
    color: "#10a37f",
    launchCmd: "codex",
    promptMode: "argv",
    expectedProcess: ["codex"],
    // 实测 0.155.1（2026-09-21，真机）：`session_start` 等六个事件全部 enabled，
    // 进程起到「Ask Codex to do anything」提示符也一条都不发；`agent_status`
    // 里根本没有这个节点的行，直到人手动提交一次输入
    // （`user_prompt_submit` → `stop`）。
    startsSilently: true,
    capabilities: [
      "hooks",
      "resume",
      "subagent",
      "contextLink",
      "browser",
      "structuredInputAck",
      "supportsModelSelection",
    ],
  },
  {
    id: "opencode",
    submitSignal: true,
    label: "OpenCode",
    color: "#a78bfa",
    launchCmd: "opencode",
    promptMode: "flag-prompt",
    expectedProcess: ["opencode"],
    capabilities: [
      "hooks",
      "resume",
      "contextLink",
      "browser",
      "structuredInputAck",
      "supportsModelSelection",
    ],
  },
  {
    id: "pi",
    submitSignal: true,
    label: "Pi",
    color: "#e8b86d",
    launchCmd: "pi",
    promptMode: "argv",
    expectedProcess: ["pi"],
    // `hooks` means "there is a status source", not "there is a hooks key in a
    // settings file": Pi's is an in-process extension on the same socket.
    capabilities: [
      "hooks",
      "resume",
      "browser",
      "contextLink",
      "structuredInputAck",
      "supportsModelSelection",
    ],
  },
  {
    id: "omp",
    submitSignal: true,
    label: "Oh My Pi",
    color: "#d4a373",
    launchCmd: "omp",
    promptMode: "argv",
    expectedProcess: ["omp"],
    // Same extension API as Pi, under its own config home.
    capabilities: [
      "hooks",
      "resume",
      "browser",
      "contextLink",
      "structuredInputAck",
      "supportsModelSelection",
    ],
  },
  {
    id: "copilot",
    submitSignal: true,
    label: "GitHub Copilot",
    color: "#a371f7",
    launchCmd: "copilot",
    promptMode: "flag-prompt",
    expectedProcess: ["copilot"],
    // A command hook like Claude's.
    capabilities: [
      "hooks",
      "resume",
      "browser",
      "contextLink",
      "structuredInputAck",
      "supportsModelSelection",
    ],
  },
  {
    id: "ama",
    submitSignal: true,
    label: "Armadra Agent",
    color: "#2f6fed",
    launchCmd: "ama",
    promptMode: "argv",
    // The launcher execs the bundled runtime, so tmux's `pane_current_command`
    // names the runner rather than `ama` (docs/design/coordinator-agent.md §2.2).
    expectedProcess: [
      "ama",
      "ama.cjs",
      "armadra",
      "Armadra",
      "Electron",
      "electron",
    ],
    // Our own agent. No `subagent`: the canvas rules want sibling nodes.
    capabilities: [
      "hooks",
      "resume",
      "contextLink",
      "browser",
      "usage",
      "structuredInputAck",
      "supportsModelSelection",
    ],
  },
  {
    id: "agy",
    label: "Antigravity",
    color: "#d6418b",
    launchCmd: "agy",
    promptMode: "flag-prompt",
    expectedProcess: ["agy"],
    // No status source and no injection: its terminal state is OSC 7501, which
    // is display-only (contract §53). The links and the canvas verbs are there
    // for the ACP-driven session (MCP); see `packages/shared/src/agents.ts`.
    capabilities: ["contextLink", "browser", "supportsModelSelection"],
  },
  {
    id: "grok",
    submitSignal: true,
    label: "Grok Build",
    color: "#a1a1aa",
    launchCmd: "grok",
    promptMode: "argv",
    expectedProcess: ["grok", "grok-native"],
    // `hooks` = 有状态源（会话文件，契约 §123）；说明见 packages/shared 同一处。
    capabilities: [
      "hooks",
      "resume",
      "contextLink",
      "browser",
      "supportsModelSelection",
    ],
  },
];

/**
 * 目录家的定义（设计 §2.2）：由条目派生。没有 hook、转录、用量；能力只列上限
 * （画布工具、续接、选模型），是否成立按 `verified` 位与驱动另算。
 */
function catalogDefinition(entry: CatalogAgent): AgentDefinition {
  return {
    id: entry.id,
    label: entry.label,
    color: entry.color,
    launchCmd: entry.launch.program,
    promptMode: "argv",
    capabilities: [
      "contextLink",
      "browser",
      "resume",
      "supportsModelSelection",
    ],
    expectedProcess: entry.launch.expectedProcess ?? [entry.launch.program],
  };
}

/** 内置的定义；内置里没有时查目录；都没有答 `undefined`。 */
export function definition(agentId: string): AgentDefinition | undefined {
  const builtin = AGENT_REGISTRY.find((agent) => agent.id === agentId);
  if (builtin !== undefined) return builtin;
  const entry = catalogAgent(agentId);
  return entry === undefined ? undefined : catalogDefinition(entry);
}

/** Whether an id names a built-in agent, a catalog `acp:` entry or a `custom:` entry. */
export function validAgentId(agentId: string): boolean {
  if (definition(agentId) !== undefined) return true;
  // 目录家按表查（上面的 `definition`）：表里没有的 `acp:` 名字不是一家 Agent，
  // 工作流草案等处引用它要被拒。设置里记着的 id 只看写法（`settings/custom-agents.ts`）。
  const suffix = agentId.startsWith("custom:")
    ? agentId.slice("custom:".length)
    : undefined;
  return suffix !== undefined && suffix.length > 0 && suffix.length <= 64;
}

/* ------------------------------ custom agents ------------------------------ */

/**
 * A `settings.agents.custom[]` entry, as the settings domain stores it.
 *
 * Structural rather than imported so the agent domain does not have to know
 * which module the settings document is parsed in; the fields are the ones
 * the pre-merge implementation defines.
 */
export interface CustomAgent {
  readonly id: string;
  readonly label: string;
  readonly color?: string;
  readonly launchCmd: string;
  readonly args?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly baseAgent: string;
  readonly disabledCapabilities?: readonly string[];
  /**
   * How this entry's first prompt reaches it, overriding its base's shape.
   *
   * `packages/shared` has carried this field since custom agents existed
   * (`customAgentSchema`); the core did not, so an entry that declared
   * `stdin-after-start` — "never put it on the launch line" — got its prompt
   * put on the launch line (设计 `agent-delivery.md` §8.2 E2).
   */
  readonly promptMode?: "argv" | "flag-prompt" | "stdin-after-start";
  /** 缺席 = `cli`（借内置家）；`acp` 自己说 ACP，不借内置家（契约 §145.7）。 */
  readonly kind?: "acp";
  /** 只在 `kind: "acp"` 时有：人自己声明的 `mcp`、`load`，缺省都假。 */
  readonly acp?: { readonly mcp: boolean; readonly load: boolean };
}

/** 这个 `custom:` 条目是自己说 ACP 的那种吗。 */
export function isAcpCustom(custom: CustomAgent | undefined): boolean {
  return custom?.kind === "acp";
}

/**
 * 自己说 ACP 的自定义条目声明的能力：只有人打开的才算（没有 `verified` 位，默认
 * 保守）。画布通道（`contextLink`、`browser`）随 `mcp`，接回随 `load`。
 */
export function acpCustomCapabilities(
  custom: CustomAgent,
): readonly AgentCapability[] {
  return [
    ...(custom.acp?.mcp === true
      ? ([
          "contextLink",
          "browser",
        ] as const satisfies readonly AgentCapability[])
      : []),
    ...(custom.acp?.load === true ? (["resume"] as const) : []),
  ];
}

/** The settings this domain reads. Injected, so a test can pass a literal. */
export interface AgentSettings {
  customAgents(): readonly CustomAgent[];
  /**
   * 用户在设置里关掉的 Agent id（`settings.agents.disabled`，契约 §97）。缺席 =
   * 一个都没关。关掉只影响**发现与派发**：已有节点照常工作。
   */
  disabledAgents?(): readonly string[];
  /**
   * 人在设置里打开的 `preview` 目录条目（`settings.agents.catalog.enabled`，契约
   * §145）。缺席 = 一个都没开：`preview` 默认关，`verified` 不看它。
   */
  catalogEnabled?(): readonly string[];
  /**
   * 这家是否零注入启动（`settings.agents.<id>.bareLaunch`，契约 §113）。缺席 =
   * 关。只对有注入的内置 Agent 有意义。
   */
  bareLaunch?(agentId: string): boolean;
  /**
   * 在终端里替人答 grok 的审批卡（`settings.agents.grok.answerCards`，契约 §127）。
   * 缺席 = 关。
   */
  answerCards?(agentId: string): boolean;
  /**
   * 汇合后的检查命令（`settings.collab.integrateChecks[工作区 id]`，契约 §138.7）。
   * 只有人能写；缺席或没配 = 不检查。
   */
  integrateCheck?(workspaceId: string): string | undefined;
}

export const NO_CUSTOM_AGENTS: AgentSettings = { customAgents: () => [] };

/** 这家 Agent 被用户在设置里关掉了吗。 */
export function agentDisabled(
  settings: AgentSettings | undefined,
  agentId: string,
): boolean {
  return settings?.disabledAgents?.().includes(agentId) ?? false;
}

/**
 * 这台机器上 Agent 能发现、能派发的 id：内置的与设置里的自定义，去掉被关掉
 * 的。`canvas help` 的 `agents`、`open-agent` / `team` 的报错、ama 的 runner
 * 注册都读它——给 Agent 看的名单只有这一份。
 */
export function availableAgentIds(
  settings: AgentSettings | undefined,
  env: NodeJS.ProcessEnv = process.env,
  /** 目录条目「在不在」怎么判；缺省看本机，`canvas agents --host` 换成目标机的探测。 */
  present: (entry: CatalogAgent) => boolean = (entry) =>
    resolveCatalogProgram(entry, env) !== undefined,
): string[] {
  return [
    ...AGENT_IDS,
    ...AGENT_CATALOG.filter(
      (entry) => catalogEntryEnabled(settings, entry) && present(entry),
    ).map((entry) => entry.id),
    ...(settings?.customAgents().map((custom) => custom.id) ?? []),
  ].filter((id) => !agentDisabled(settings, id));
}

/**
 * 目录条目对人可见吗：`verified` 默认可见，`preview` 要人在设置里打开
 * （`agents.catalog.enabled`）。被 `agents.disabled` 关掉的另由 {@link agentDisabled} 管。
 */
export function catalogEntryEnabled(
  settings: AgentSettings | undefined,
  entry: CatalogAgent,
): boolean {
  return (
    entry.stage === "verified" ||
    (settings?.catalogEnabled?.().includes(entry.id) ?? false)
  );
}

/**
 * 目录条目的程序在本机的位置：补齐过的 PATH（不含工作目录）→ 条目的 `locate`
 * （相对主目录）。找不到答 `undefined`，不起任何进程。
 */
export function resolveCatalogProgram(
  entry: CatalogAgent,
  ambient: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const found = resolveCommand(entry.launch.program, ambient);
  if (found !== undefined) return found;
  for (const relative of entry.launch.locate ?? []) {
    const candidate = join(homedir(), relative);
    if (isExecutable(candidate)) return candidate;
  }
  return undefined;
}

export function customAgent(
  settings: AgentSettings,
  agentId: string,
): CustomAgent | undefined {
  return settings.customAgents().find((custom) => custom.id === agentId);
}

/** The built-in whose adapter an id borrows. A built-in is its own base. */
export function baseAgent(settings: AgentSettings, agentId: string): string {
  return customAgent(settings, agentId)?.baseAgent ?? agentId;
}

/**
 * Capability narrowing concerns application features, not manual CLI commands
 * and not workspace authorization (which remains a separate check).
 *
 * A custom entry may disable its base's capabilities; it cannot grant another
 * adapter's abilities merely by changing its label or launch program, and an
 * entry whose base is not a known agent has no capabilities at all.
 */
export function hasCapability(
  settings: AgentSettings,
  agentId: string,
  capability: string,
): boolean {
  if (!agentId.startsWith("custom:")) {
    // 目录家（`acp:`）：这里答的是定义里的上限；按驱动与 `verified` 位的收窄在后面
    // 那一层（设计 §6），这一层不读探测缓存。
    return (
      definition(agentId)?.capabilities.includes(
        capability as AgentCapability,
      ) === true
    );
  }
  const custom = customAgent(settings, agentId);
  if (custom === undefined) return false;
  if (isAcpCustom(custom)) {
    return acpCustomCapabilities(custom).includes(
      capability as AgentCapability,
    );
  }
  const base = definition(custom.baseAgent);
  if (base === undefined) return false;
  if (!base.capabilities.includes(capability as AgentCapability)) return false;
  return !(custom.disabledCapabilities ?? []).includes(capability);
}

/* -------------------------------- detection -------------------------------- */

/** One `GET /api/agents` row, as far as this domain fills it in. */
export interface AgentInfo {
  readonly id: string;
  readonly label: string;
  readonly color: string;
  readonly launchCmd: string;
  readonly promptMode: string;
  readonly capabilities: readonly string[];
  /** Extra argv the launch line appends after the flags. Built-ins: empty. */
  readonly args: readonly string[];
  /** The built-in a `custom:` entry borrows from; absent on the built-ins. */
  readonly baseAgent?: string;
  readonly resolvedPath: string | null;
  readonly installed: boolean;
  /**
   * 这一行从哪来：内置、目录（`acp:`）还是用户的 `custom:`（契约 §145）。
   */
  readonly kind: "builtin" | "catalog" | "custom";
  /** 只有目录行：`verified` 默认可用，`preview` 默认关。 */
  readonly stage?: CatalogAgent["stage"];
  /** 只有目录行：人在设置里打开了它（`agents.catalog.enabled`）。 */
  readonly catalogEnabled?: boolean;
  /**
   * What to start instead of {@link resolvedPath} when that is an npm / pnpm
   * wrapper on Windows (`claude.cmd`): the program behind it and the words
   * that go in front of the CLI's own (`node.exe <cli.js>`). Absent when the
   * path is the program itself, or the wrapper could not be read.
   *
   * 自协议 1.24 起也用于版本管理器的垫片（mise / asdf，契约 §52）：
   * `program` 是垫片背后那份真实的 CLI，`args` 为空。
   */
  readonly launchTarget?: ShimTarget;
}

/** The two detection fields plus the wrapper's target, for one command. */
function located(
  command: string,
): Pick<AgentInfo, "resolvedPath" | "installed" | "launchTarget"> {
  const resolved = resolveCommand(command);
  const target = launchTargetOf(resolved) ?? versionManagerTarget(resolved);
  return {
    resolvedPath: resolved ?? null,
    installed: resolved !== undefined,
    ...(target === undefined ? {} : { launchTarget: target }),
  };
}

function infoOf(agent: AgentDefinition): AgentInfo {
  return {
    id: agent.id,
    label: agent.label,
    color: agent.color,
    launchCmd: agent.launchCmd,
    promptMode: agent.promptMode,
    capabilities: [...agent.capabilities],
    args: [],
    kind: "builtin",
    ...located(agent.launchCmd),
  };
}

/**
 * 目录条目的一行。`capabilities` 由调用方按生效的 `verified` 位算好传进来：这里
 * 不读探测缓存，行里写的是「这一版现在能做什么」，不是定义里的上限。
 */
export function catalogInfo(
  entry: CatalogAgent,
  capabilities: readonly AgentCapability[],
  settings: AgentSettings | undefined,
  ambient: NodeJS.ProcessEnv = process.env,
): AgentInfo {
  const resolved = resolveCatalogProgram(entry, ambient);
  return {
    id: entry.id,
    label: entry.label,
    color: entry.color,
    launchCmd: entry.launch.program,
    promptMode: "argv",
    capabilities: [...capabilities],
    args: [],
    kind: "catalog",
    stage: entry.stage,
    catalogEnabled: settings?.catalogEnabled?.().includes(entry.id) ?? false,
    resolvedPath: resolved ?? null,
    installed: resolved !== undefined,
  };
}

/**
 * A `settings.agents.custom[]` entry as a row.
 *
 * The base supplies prompt behaviour, colour and available capabilities. The
 * colour in particular is the base's, so a custom Claude reads as Claude on
 * the canvas; `settings.color` is only the settings-page dot.
 */
export function customInfo(custom: CustomAgent): AgentInfo {
  if (isAcpCustom(custom)) {
    return {
      id: custom.id,
      label: custom.label,
      color: custom.color ?? "#a78bfa",
      launchCmd: custom.launchCmd,
      promptMode: "argv",
      capabilities: [...acpCustomCapabilities(custom)],
      args: [...(custom.args ?? [])],
      kind: "custom",
      ...located(custom.launchCmd),
    };
  }
  const base = definition(custom.baseAgent);
  const disabled = custom.disabledCapabilities ?? [];
  const info: AgentInfo = {
    id: custom.id,
    label: custom.label,
    color: base?.color ?? (AGENT_REGISTRY[0] as AgentDefinition).color,
    launchCmd: custom.launchCmd,
    promptMode: base?.promptMode ?? "argv",
    capabilities:
      base === undefined
        ? []
        : base.capabilities.filter(
            (capability) => !disabled.includes(capability),
          ),
    args: [...(custom.args ?? [])],
    kind: "custom",
    ...located(custom.launchCmd),
  };
  return base === undefined ? info : { ...info, baseAgent: base.id };
}

/** Probe every built-in agent against the augmented PATH. */
export function detect(): AgentInfo[] {
  return AGENT_REGISTRY.map(infoOf);
}

/**
 * Resolve `command` against the same PATH used to launch agent CLIs.
 *
 * A command that already carries a path separator (`/opt/bin/claude`,
 * `./wrapper.sh`) is never searched for on PATH — that is what a custom agent
 * pointing at a script outside PATH looks like, and joining it onto every PATH
 * entry would only produce nonsense.
 */
export function resolveCommand(
  command: string,
  ambient: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (command === "") return undefined;
  const looksLikePath =
    isAbsolute(command) || command.includes("/") || command.includes(sep);
  if (looksLikePath) {
    return isExecutable(command) ? command : withPlatformSuffix(command);
  }
  // `<data>/bin` holds the `armadra-hook` launcher and the bundled `ama`'s,
  // and is searched first: an `ama` some other install put on PATH is not the
  // pinned one, and a host API it does not speak makes it refuse to start.
  // Nothing else of ours lives there, so no other CLI is shadowed.
  const client = hookClient();
  const directories = agentPath(ambient).split(delimiter);
  if (client !== undefined) directories.unshift(dirname(client));
  for (const directory of directories) {
    if (directory === "") continue;
    const candidate = join(directory, command);
    if (isExecutable(candidate)) return candidate;
    const suffixed = withPlatformSuffix(candidate);
    if (suffixed !== undefined) return suffixed;
  }
  return undefined;
}

/**
 * The program behind an npm / pnpm wrapper (`agent/windows-shim.ts`), or
 * `undefined` when `resolved` is the program itself or the wrapper could not
 * be read. `node` is looked up on the same PATH as the CLI.
 */
export function launchTargetOf(
  resolved: string | undefined,
  ambient: NodeJS.ProcessEnv = process.env,
): ShimTarget | undefined {
  if (resolved === undefined) return undefined;
  return shimTarget(
    resolved,
    fileProbe((name) => resolveCommand(name, ambient)),
  );
}

/* --------------------------- version-manager shims -------------------------- */

/** 解析垫片最多等这么久。 */
const SHIM_WHICH_TIMEOUT_MS = 10_000;

/** 跑一次 `<manager> which <cli>`，答标准输出；失败答 `undefined`。 */
export type ShimWhich = (
  manager: string,
  args: readonly string[],
) => string | undefined;

const runWhich: ShimWhich = (manager, args) => {
  try {
    return execFileSync(manager, [...args], {
      encoding: "utf8",
      timeout: SHIM_WHICH_TIMEOUT_MS,
      stdio: ["ignore", "pipe", "ignore"],
      // 在家目录里问：答的是全局那一版，不受 core 恰好站在哪个项目里影响。
      cwd: homedir(),
      windowsHide: true,
    });
  } catch {
    return undefined;
  }
};

/** `(垫片路径, mtime)` → 背后的程序；`null` 是问过但没问出来。 */
const shimCache = new Map<string, ShimTarget | null>();

/** 用例之间换一份干净的。 */
export function clearShimCache(): void {
  shimCache.clear();
}

/**
 * 垫片是哪家版本管理器的：mise 的垫片是指向 `mise` 本体的符号链接，asdf 的是
 * `~/.asdf/shims/` 下的脚本。都不是答 `undefined`。
 */
function shimManager(
  path: string,
): { readonly name: "mise" | "asdf"; readonly program?: string } | undefined {
  const posix = path.split(sep).join("/");
  let target: string | undefined;
  try {
    if (lstatSync(path).isSymbolicLink()) target = realpathSync(path);
  } catch {
    target = undefined;
  }
  const real = target === undefined ? "" : basename(target);
  if (real === "mise" || real === "mise.exe")
    return { name: "mise", program: target as string };
  if (real === "asdf") return { name: "asdf", program: target as string };
  if (posix.includes("/mise/shims/")) return { name: "mise" };
  if (posix.includes("/.asdf/shims/")) return { name: "asdf" };
  return undefined;
}

/**
 * 穿透 mise / asdf 的垫片（界面第二波 §8.4、契约 §52）。
 *
 * 启动行若用 PATH 上第一个命中的垫片，每次启动都要多一层版本解析进程；几个节点
 * 同时起时这一层也一起并发。这里问一次 `mise which <cli>`（asdf 同理），把真实
 * 路径作为 `launchTarget.program`。只读：不写任何 CLI 或版本管理器的配置，问不
 * 出来就维持原样。真实路径是 node 脚本时不再往下穿（`node` 本身也可能是垫片）。
 */
export function versionManagerTarget(
  resolved: string | undefined,
  which: ShimWhich = runWhich,
  ambient: NodeJS.ProcessEnv = process.env,
): ShimTarget | undefined {
  if (resolved === undefined || process.platform === "win32") return undefined;
  const manager = shimManager(resolved);
  if (manager === undefined) return undefined;
  let mtime: number;
  try {
    mtime = lstatSync(resolved).mtimeMs;
  } catch {
    return undefined;
  }
  const key = `${resolved}\u0000${mtime}`;
  const cached = shimCache.get(key);
  if (cached !== undefined) return cached ?? undefined;
  const program =
    manager.program ?? resolveCommand(manager.name, ambient) ?? undefined;
  let found: ShimTarget | undefined;
  if (program !== undefined) {
    const answer = which(program, ["which", basename(resolved)]);
    const line = answer
      ?.split(/\r?\n/)
      .map((entry) => entry.trim())
      .find((entry) => entry !== "");
    if (
      line !== undefined &&
      isAbsolute(line) &&
      line !== resolved &&
      shimManager(line) === undefined &&
      isExecutable(line)
    ) {
      found = { program: line, args: [] };
    }
  }
  shimCache.set(key, found ?? null);
  return found;
}

function isExecutable(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
  } catch {
    return false;
  }
  if (process.platform === "win32") return true;
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function withPlatformSuffix(candidate: string): string | undefined {
  if (process.platform !== "win32") return undefined;
  for (const extension of [".exe", ".cmd", ".bat"]) {
    const path = `${candidate}${extension}`;
    try {
      if (statSync(path).isFile()) return path;
    } catch {
      // Not there: try the next one.
    }
  }
  return undefined;
}
