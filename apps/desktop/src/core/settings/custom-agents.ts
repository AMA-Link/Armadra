/**
 * `settings.agents.custom[]` — sanitising user-defined CLI entries.
 *
 * Ported from the pre-merge implementation. The rules enforced here
 * are the ones `customAgentSchema` states in `packages/shared/src/agents.ts`;
 * entries that break them are **dropped** rather than rejected, so one bad
 * hand-edit cannot make the whole settings file unreadable.
 *
 * The `${env:…}` expansion the Rust module also carries belongs to whoever
 * starts a PTY, and arrives with the terminal domain. Only the part the
 * settings document itself needs — what survives a load — is here.
 */

import {
  ACP_LAUNCH_FORBIDDEN,
  bareLaunchOf,
  isCatalogAgentId,
  supportsBareLaunch,
} from "@armadra/shared";
import { parseIntegrateChecks } from "./integrate-checks";
import { clone, isJsonObject, type JsonObject, type JsonValue } from "./local";

/**
 * The built-in agents a `custom:` entry may borrow its hook adapter, prompt
 * mode and permission flags from. The registry itself (launch lines, flags)
 * belongs to the agent domain; a custom entry only needs to know that the base
 * exists.
 */
export const BUILTIN_AGENT_IDS = [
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

/** What a base adapter may declare, and therefore what a custom entry may narrow. */
export const AGENT_CAPABILITIES = [
  "hooks",
  "browser",
  "resume",
  "subagent",
  "contextLink",
  "usage",
  "nativeRecurrence",
  "structuredInputAck",
  "supportsModelSelection",
] as const;

/**
 * How the first prompt reaches a custom entry's CLI, mirroring
 * `customAgentSchema.promptMode` in `packages/shared`. An entry that declares
 * `stdin-after-start` must never see its prompt on the launch line.
 */
export const PROMPT_MODES = [
  "argv",
  "flag-prompt",
  "stdin-after-start",
] as const;

export type PromptMode = (typeof PROMPT_MODES)[number];

/** How many custom agents a settings file may hold. */
export const MAX_CUSTOM_AGENTS = 64;
const MAX_CUSTOM_LABEL = 80;
const MAX_CUSTOM_COMMAND = 1_024;
const MAX_CUSTOM_ARGS = 64;
const MAX_CUSTOM_ENV_VARS = 64;
/**
 * Cap on one environment value. A PTY child's whole environment has an OS
 * limit; one variable must not eat it.
 */
export const MAX_CUSTOM_ENV_VALUE = 4_096;
const DEFAULT_CUSTOM_COLOR = "#a78bfa";
const DEFAULT_BASE_AGENT = "claude";

export interface CustomAgent {
  readonly id: string;
  readonly label: string;
  readonly color: string;
  readonly launchCmd: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly baseAgent: string;
  readonly disabledCapabilities: readonly string[];
  /** Overrides the base adapter's prompt shape; absent means "inherit". */
  readonly promptMode?: PromptMode;
  /**
   * 缺席 = `cli`（今天的形状：借内置家）。`acp`（契约 §145.7）自己说 ACP：不借内置家，
   * 内存里的 `baseAgent` 就是 id 本身，`disabledCapabilities` 恒空。
   */
  readonly kind?: "acp";
  /** 只在 `kind: "acp"` 时有：人自己声明的两位，缺省都假。 */
  readonly acp?: { readonly mcp: boolean; readonly load: boolean };
}

/**
 * `^[A-Z_][A-Z0-9_]*$`, minus the names the hook client owns: a custom agent
 * must not be able to redirect hook reports by shadowing `ARMADRA_*`.
 */
export function validEnvKey(key: string): boolean {
  if (key.length === 0 || key.length > 128 || key.startsWith("ARMADRA_")) {
    return false;
  }
  return /^[A-Z_][A-Z0-9_]*$/.test(key);
}

/** The id rule `db::valid_agent_id` applies to a `custom:` entry, plus the catalog's `acp:` ids. */
export function validAgentId(value: string): boolean {
  if ((BUILTIN_AGENT_IDS as readonly string[]).includes(value)) return true;
  if (isCatalogAgentId(value)) return true;
  if (!value.startsWith("custom:")) return false;
  const suffix = value.slice("custom:".length);
  return (
    suffix.length > 0 &&
    suffix.length <= 64 &&
    /^[A-Za-z0-9.:_-]+$/.test(suffix)
  );
}

function trimmed(entry: JsonObject, key: string): string | undefined {
  const value = entry[key];
  return typeof value === "string" ? value.trim() : undefined;
}

/** One entry of the raw array → the normalized entry, or `undefined` to drop it. */
export function sanitizeCustomAgent(raw: JsonValue): CustomAgent | undefined {
  if (!isJsonObject(raw)) return undefined;

  const id = trimmed(raw, "id");
  if (id === undefined) return undefined;
  if (!id.startsWith("custom:") || !validAgentId(id)) return undefined;

  const label = trimmed(raw, "label");
  if (label === undefined || label.length === 0) return undefined;
  if ([...label].length > MAX_CUSTOM_LABEL) return undefined;

  const launchCmd = trimmed(raw, "launchCmd");
  if (launchCmd === undefined || launchCmd.length === 0) return undefined;
  if (launchCmd.length > MAX_CUSTOM_COMMAND) return undefined;
  if (/[\n\r\0]/.test(launchCmd)) return undefined;

  const acpKind = raw.kind === "acp";
  // ACP 条目的命令只是一个程序：参数另放数组，不经 shell，拼接符一律不收。
  if (acpKind && ACP_LAUNCH_FORBIDDEN.test(launchCmd)) return undefined;

  const baseAgent = acpKind
    ? id
    : (trimmed(raw, "baseAgent") ?? DEFAULT_BASE_AGENT);
  if (
    !acpKind &&
    !(BUILTIN_AGENT_IDS as readonly string[]).includes(baseAgent)
  ) {
    return undefined;
  }

  const rawColor = trimmed(raw, "color");
  const color =
    rawColor !== undefined && rawColor.length > 0 && rawColor.length <= 32
      ? rawColor
      : DEFAULT_CUSTOM_COLOR;

  const rawArgs = raw.args;
  const args = Array.isArray(rawArgs)
    ? rawArgs
        .filter(
          (argument): argument is string =>
            typeof argument === "string" &&
            argument.length <= MAX_CUSTOM_COMMAND &&
            !argument.includes("\0"),
        )
        .slice(0, MAX_CUSTOM_ARGS)
    : [];

  // An unusable key or an oversized value drops that variable, not the agent:
  // the CLI still starts, it just starts without that one setting.
  const env: Record<string, string> = {};
  const rawEnv = raw.env;
  if (isJsonObject(rawEnv)) {
    for (const [key, value] of Object.entries(rawEnv)) {
      if (Object.keys(env).length >= MAX_CUSTOM_ENV_VARS) break;
      if (typeof value !== "string") continue;
      if (
        validEnvKey(key) &&
        value.length <= MAX_CUSTOM_ENV_VALUE &&
        !value.includes("\0")
      ) {
        env[key] = value;
      }
    }
  }

  const rawDisabled = raw.disabledCapabilities;
  const disabledCapabilities = acpKind
    ? []
    : Array.isArray(rawDisabled)
      ? rawDisabled
          .filter(
            (value): value is string =>
              typeof value === "string" &&
              (AGENT_CAPABILITIES as readonly string[]).includes(value),
          )
          .slice(0, AGENT_CAPABILITIES.length)
      : [];

  // An unreadable value inherits the base's shape rather than dropping the
  // agent: "I do not understand this field" is not a reason to make the CLI
  // unstartable.
  const rawPromptMode = trimmed(raw, "promptMode");
  const promptMode =
    !acpKind &&
    (PROMPT_MODES as readonly string[]).includes(rawPromptMode ?? "")
      ? (rawPromptMode as PromptMode)
      : undefined;

  if (acpKind) {
    const rawAcp = isJsonObject(raw.acp) ? raw.acp : {};
    return {
      id,
      label,
      color,
      launchCmd,
      args,
      env,
      baseAgent,
      disabledCapabilities,
      kind: "acp",
      acp: { mcp: rawAcp.mcp === true, load: rawAcp.load === true },
    };
  }

  return {
    id,
    label,
    color,
    launchCmd,
    args,
    env,
    baseAgent,
    disabledCapabilities,
    ...(promptMode === undefined ? {} : { promptMode }),
  };
}

export function parseCustomAgents(document: JsonValue): CustomAgent[] {
  if (!isJsonObject(document)) return [];
  const agentsSection = document.agents;
  if (!isJsonObject(agentsSection)) return [];
  const list = agentsSection.custom;
  if (!Array.isArray(list)) return [];
  const agents: CustomAgent[] = [];
  for (const raw of list) {
    if (agents.length >= MAX_CUSTOM_AGENTS) break;
    const agent = sanitizeCustomAgent(raw);
    if (agent === undefined) continue;
    // Two entries with the same id would make `GET /api/agents` ambiguous and
    // the launch line non-deterministic; the first one wins.
    if (agents.every((kept) => kept.id !== agent.id)) agents.push(agent);
  }
  return agents;
}

/**
 * The serialised form. Empty collections are omitted exactly as serde's
 * `skip_serializing_if` omits them, and the keys are written in the order the
 * Rust struct declares its fields — two documents that describe the same
 * agents have to be the same bytes, or a round trip through one side would
 * show up as a change on the other.
 */
export function customAgentToJson(agent: CustomAgent): JsonObject {
  const json: JsonObject = {
    id: agent.id,
    label: agent.label,
    color: agent.color,
    launchCmd: agent.launchCmd,
    args: [...agent.args],
  };
  if (Object.keys(agent.env).length > 0) json.env = { ...agent.env };
  if (agent.kind === "acp") {
    json.kind = "acp";
    json.acp = { mcp: agent.acp?.mcp === true, load: agent.acp?.load === true };
    return json;
  }
  json.baseAgent = agent.baseAgent;
  if (agent.disabledCapabilities.length > 0) {
    json.disabledCapabilities = [...agent.disabledCapabilities];
  }
  if (agent.promptMode !== undefined) json.promptMode = agent.promptMode;
  return json;
}

/**
 * `settings.agents.disabled[]` —— 用户在设置里关掉的 Agent（契约 §97）。
 *
 * 页面把「关」的那几家同步到这里，core 据此不再把它们列给 Agent、也不再替
 * Agent 建它们的节点。只收合法的 id（内置或 `custom:`），去重，最多
 * {@link MAX_DISABLED_AGENTS} 个；不是数组、不是字符串的条目一律当没写。
 */
export function parseDisabledAgents(document: JsonValue): string[] {
  if (!isJsonObject(document)) return [];
  const section = document.agents;
  if (!isJsonObject(section)) return [];
  const list = section.disabled;
  if (!Array.isArray(list)) return [];
  const ids: string[] = [];
  for (const raw of list) {
    if (ids.length >= MAX_DISABLED_AGENTS) break;
    if (typeof raw !== "string" || !validAgentId(raw)) continue;
    if (!ids.includes(raw)) ids.push(raw);
  }
  return ids;
}

/**
 * `settings.agents.catalog.enabled[]` —— 人在设置里打开的 `preview` 目录条目
 * （契约 §145）。只收 `acp:<名>` 写法的 id，去重，最多 {@link MAX_CATALOG_ENABLED}
 * 个；不是数组、不是字符串的条目一律当没写。表里有没有这一家不在这里查：条目换名
 * 之后记着的 id 只是不再起作用，不该让设置读不进来。
 */
export function parseCatalogEnabled(document: JsonValue): string[] {
  if (!isJsonObject(document)) return [];
  const agents = document.agents;
  if (!isJsonObject(agents)) return [];
  const catalog = agents.catalog;
  if (!isJsonObject(catalog)) return [];
  const list = catalog.enabled;
  if (!Array.isArray(list)) return [];
  const ids: string[] = [];
  for (const raw of list) {
    if (ids.length >= MAX_CATALOG_ENABLED) break;
    if (typeof raw !== "string" || !isCatalogAgentId(raw)) continue;
    if (!ids.includes(raw)) ids.push(raw);
  }
  return ids;
}

/**
 * `agents.catalog` 段：只留 `enabled`，清洗之后空了就删掉整段，回到「一家都没开」。
 * 没写过的设置不长出这一段。
 */
function normalizeCatalog(section: JsonObject): void {
  if (!("catalog" in section)) return;
  const enabled = parseCatalogEnabled({ agents: section });
  if (enabled.length === 0) delete section.catalog;
  else section.catalog = { enabled };
}

/**
 * 内置 Agent 的 `agents.<id>` 段里，`bareLaunch` 不是布尔就丢掉键（回到缺省关）；
 * 没写过的 Agent 不长出一段。
 */
function normalizeBareLaunch(section: JsonObject): void {
  for (const id of Object.keys(section)) {
    if (!supportsBareLaunch(id)) continue;
    const entry = section[id];
    if (!isJsonObject(entry)) continue;
    if ("bareLaunch" in entry && typeof entry.bareLaunch !== "boolean") {
      delete entry.bareLaunch;
    }
  }
}

/**
 * `agents.grok.answerCards`（契约 §127）：在终端里替人答 grok 的审批卡。不是布尔
 * 就丢掉键，回到缺省关。
 */
function normalizeGrokAnswerCards(section: JsonObject): void {
  const entry = section.grok;
  if (!isJsonObject(entry)) return;
  if ("answerCards" in entry && typeof entry.answerCards !== "boolean") {
    delete entry.answerCards;
  }
}

/** `settings.agents.<id>.bareLaunch`（契约 §113）：这家是否零注入启动。 */
export function parseBareLaunch(document: JsonValue, agentId: string): boolean {
  return bareLaunchOf(document, agentId);
}

/** `settings.agents.grok.answerCards`（契约 §127）：只有 grok，缺省关。 */
export function parseAnswerCards(
  document: JsonValue,
  agentId: string,
): boolean {
  if (agentId !== "grok" || !isJsonObject(document)) return false;
  const agents = document.agents;
  if (!isJsonObject(agents)) return false;
  const entry = agents.grok;
  return isJsonObject(entry) && entry.answerCards === true;
}

/**
 * 每次现读的 Agent 设置：自定义条目与关掉的 Agent 都按设置文档此刻的样子给，
 * 不留快照——刚改的下一次调用就认。
 */
export function liveAgentSettings(snapshot: () => JsonValue): {
  customAgents(): CustomAgent[];
  disabledAgents(): string[];
  catalogEnabled(): string[];
  bareLaunch(agentId: string): boolean;
  answerCards(agentId: string): boolean;
  integrateCheck(workspaceId: string): string | undefined;
} {
  return {
    customAgents: () => parseCustomAgents(snapshot()),
    disabledAgents: () => parseDisabledAgents(snapshot()),
    catalogEnabled: () => parseCatalogEnabled(snapshot()),
    bareLaunch: (agentId) => parseBareLaunch(snapshot(), agentId),
    answerCards: (agentId) => parseAnswerCards(snapshot(), agentId),
    integrateCheck: (workspaceId) =>
      parseIntegrateChecks(snapshot())[workspaceId],
  };
}

/** 人最多能打开的 `preview` 目录条目数；也是「全关」里目录家的名额。 */
export const MAX_CATALOG_ENABLED = 64;

/** 内置 9 家、目录 64 家加自定义 64 个，是「全关」的上界。 */
export const MAX_DISABLED_AGENTS =
  BUILTIN_AGENT_IDS.length + MAX_CATALOG_ENABLED + MAX_CUSTOM_AGENTS;

/**
 * The section is only written when it already exists, so a settings file that
 * never had a custom agent does not grow an empty one.
 */
export function normalizeCustomAgents(document: JsonObject): void {
  if (!("agents" in document)) return;
  const agents = parseCustomAgents(document);
  const existing = document.agents;
  const section: JsonObject = isJsonObject(existing) ? clone(existing) : {};
  section.custom = agents.map(customAgentToJson);
  normalizeBareLaunch(section);
  normalizeGrokAnswerCards(section);
  normalizeCatalog(section);
  // `disabled` 只在写过时才有；清洗后空了就删掉键，回到「没关过」。
  if ("disabled" in section) {
    const disabled = parseDisabledAgents({ agents: section });
    if (disabled.length === 0) delete section.disabled;
    else section.disabled = disabled;
  }
  document.agents = section;
}
