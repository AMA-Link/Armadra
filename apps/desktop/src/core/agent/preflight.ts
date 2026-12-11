import type { DatabaseSync } from "node:sqlite";

import {
  type AgentBlockReason,
  type CatalogAgent,
  acpCliOutdated,
  catalogAgent,
  compareVersions,
  effectiveVerified,
  versionInRange,
} from "@armadra/shared";

import { adapterFor } from "../acp/adapters";
import { loadNode } from "../collab/nodes";
import { usageDomain } from "../usage";
import { capabilityOn } from "./node-capability";
import {
  type AgentProbe,
  storedAuth,
  storedDegraded,
  storedProbe,
} from "./probe";
import type { TargetInstall } from "./target-install";
import {
  type AgentSettings,
  baseAgent,
  customAgent,
  definition,
  resolveCatalogProgram,
  resolveCommand,
} from "./registry";
import { limitSuspectOf } from "./limit-suspect";

/**
 * 选执行者的事实面与选前预检（契约「`canvas agents` 与选前预检」）。
 *
 * 一家 Agent 此刻能不能被派活，取决于五类事实：装没装、版本与 Node 够不够、这种
 * 驱动下能不能带画布工具、登没登录、有没有节点停在额度上。这里只把它们收成一个
 * 纯数据的 {@link AgentFacts}，再按表判成 {@link Verdict}；不抛、不起进程、不写。
 * 抛 `Refused`、给替代名单是 `collab/control/agents.ts` 的事。
 *
 * 分档（设计 §7.2）：**state 档**的事实（探测、记忆、状态行）才能拒绝一次派发；
 * **display 档**（疑似限流、登录未核实、版本在核实区间外）只放行并带 `warnings`。
 */

export type AgentKind = "builtin" | "catalog" | "custom";
export type Login = "ok" | "required" | "unknown";
export type Driver = "terminal" | "acp";

export interface LimitFact {
  readonly reason: AgentBlockReason;
  readonly resetsAt?: string;
  /** 被限的那个节点用的模型；节点没指定模型时缺席。 */
  readonly model?: string;
}

export interface DriverFact {
  readonly available: boolean;
  /** 不可用或不能派活的原因词（snake_case）。 */
  readonly reasons: readonly string[];
  /** 这种驱动下能不能作为成员被派活（`capabilityOn(…, "contextLink")` 成立）。 */
  readonly dispatch: boolean;
  /** 只有 ACP：能不能接回会话、有哪几种权限模式。 */
  readonly resume?: boolean;
  readonly modes?: readonly string[];
}

export interface AgentFacts {
  readonly id: string;
  readonly label: string;
  readonly kind: AgentKind;
  readonly installed: boolean;
  readonly version: string | null;
  /** 低于下限时 `{ installed, minimum }`，否则 `null`。 */
  readonly outdated: { installed: string; minimum: string } | null;
  readonly nodeOutdated: boolean;
  /** 目录家：这一版在核实区间之外，所有核实位都按最保守的算。 */
  readonly unchecked: boolean;
  readonly drivers: { terminal: DriverFact; acp: DriverFact };
  readonly login: Login;
  /** 此刻最该看的一条限额（quota > auth > rate_limited）；没有答 `null`。 */
  readonly limit: LimitFact | null;
  /** 所有仍然有效的 state 档限额，每个有会话的受限节点一条。 */
  readonly limits: readonly LimitFact[];
  readonly suspect: AgentBlockReason | null;
  /** 装没装、版本与适配器来自这台目标机（契约 §155）；本机路径缺席。 */
  readonly host?: { readonly id: string; readonly name: string };
}

/** 取数的口子：用例注入；缺省读这台机器。 */
export interface PreflightDeps {
  readonly installed: (settings: AgentSettings, agentId: string) => boolean;
  readonly programInstalled: (program: string) => boolean;
  /** 用量域能佐证这家有凭据（只有三家有）。 */
  readonly usageLogin: (settings: AgentSettings, agentId: string) => boolean;
  readonly nodeVersion: () => string;
  readonly now: () => number;
}

/**
 * 测试里没有真装的 CLI：`testing/setup.ts` 设了这个变量，缺省的「装没装」与「适配器
 * 装没装」一律答装了，免得每个派发用例都得先摆一个假程序。要测装没装的用例经
 * {@link setPreflightDepsForTest} 显式注入。
 */
export const SKIP_PROBES_ENV = "ARMADRA_PREFLIGHT_PROBES";

const realDeps: PreflightDeps = {
  installed: (settings, agentId) => {
    if (process.env[SKIP_PROBES_ENV] === "skip") return true;
    const entry = catalogAgent(agentId);
    if (entry !== undefined) return resolveCatalogProgram(entry) !== undefined;
    const custom = customAgent(settings, agentId);
    const command =
      custom?.launchCmd ?? definition(baseAgent(settings, agentId))?.launchCmd;
    return command !== undefined && resolveCommand(command) !== undefined;
  },
  programInstalled: (program) =>
    process.env[SKIP_PROBES_ENV] === "skip" ||
    resolveCommand(program) !== undefined,
  usageLogin: (settings, agentId) => {
    const provider = usageDomain()
      ?.service.snapshot()
      .providers.find((entry) => entry.id === baseAgent(settings, agentId));
    return provider !== undefined && provider.credentialSource !== "none";
  },
  nodeVersion: () => process.versions.node,
  now: () => Date.now(),
};

let deps: PreflightDeps = realDeps;

/** 仅测试用：换掉取数的口子（只给要换的）；不传则恢复。 */
export function setPreflightDepsForTest(next?: Partial<PreflightDeps>): void {
  deps = next === undefined ? realDeps : { ...realDeps, ...next };
}

export function preflightDeps(): PreflightDeps {
  return deps;
}

export function agentKind(agentId: string): AgentKind {
  if (agentId.startsWith("acp:")) return "catalog";
  return agentId.startsWith("custom:") ? "custom" : "builtin";
}

/* --------------------------------- 状态行 --------------------------------- */

interface LiveNode {
  readonly nodeId: string;
  readonly blockReason: AgentBlockReason | undefined;
  readonly resetsAt: string | undefined;
}

/** 这家 Agent 有活着的会话的节点，连同状态行上的受限原因。 */
function liveNodes(database: DatabaseSync, agentId: string): LiveNode[] {
  const rows = database
    .prepare(
      "SELECT a.node_id, a.block_reason, a.block_resets_at FROM agent_status a " +
        "WHERE a.agent_id = ? AND EXISTS (SELECT 1 FROM terminal_sessions s " +
        "WHERE s.owner_node_id = a.node_id AND s.status = 'running')",
    )
    .all(agentId) as {
    node_id: string;
    block_reason: string | null;
    block_resets_at: string | null;
  }[];
  return rows.map((row) => ({
    nodeId: row.node_id,
    blockReason:
      row.block_reason === "quota" ||
      row.block_reason === "rate_limited" ||
      row.block_reason === "auth"
        ? row.block_reason
        : undefined,
    resetsAt: row.block_resets_at ?? undefined,
  }));
}

const SEVERITY: Record<AgentBlockReason, number> = {
  quota: 0,
  auth: 1,
  rate_limited: 2,
};

function modelOf(database: DatabaseSync, nodeId: string): string | undefined {
  const agent = loadNode(database, nodeId)?.data.agent;
  if (agent === null || typeof agent !== "object") return undefined;
  const model = (agent as Record<string, unknown>).model;
  return typeof model === "string" && model !== "" ? model : undefined;
}

/** `resetsAt` 已过的不算。读不懂的时间戳当作还没过（宁可多拦一次，不放行）。 */
function stillLimited(resetsAt: string | undefined, now: number): boolean {
  if (resetsAt === undefined) return true;
  const at = Date.parse(resetsAt);
  return !Number.isFinite(at) || at > now;
}

/* ---------------------------------- 事实 ---------------------------------- */

function labelOf(settings: AgentSettings, agentId: string): string {
  const entry = catalogAgent(agentId);
  if (entry !== undefined) return entry.label;
  const custom = customAgent(settings, agentId);
  if (custom !== undefined) return custom.label;
  return definition(agentId)?.label ?? agentId;
}

function floorOf(
  agentId: string,
  entry: CatalogAgent | undefined,
  version: string | null,
): { installed: string; minimum: string } | null {
  if (version === null || !/^\d+\.\d+/.test(version)) return null;
  if (entry !== undefined) {
    const floor = entry.cli.floor;
    return floor !== undefined && compareVersions(version, floor) < 0
      ? { installed: version, minimum: floor }
      : null;
  }
  const outdated = acpCliOutdated(agentId, version);
  return outdated === undefined
    ? null
    : { installed: outdated.installed, minimum: outdated.minimum };
}

/**
 * `target` 给了：装没装、版本与适配器程序按那台目标机的探测算（契约 §155），本机的
 * 探测缓存与 `PATH` 不参与；Node 版本门不判（Worker 的运行时不是用户的 Node）。登录
 * 与限额仍是控制端的事实。
 */
export function agentFacts(
  context: { database: DatabaseSync; settings: AgentSettings },
  agentId: string,
  target?: TargetInstall,
): AgentFacts {
  const { database, settings } = context;
  const kind = agentKind(agentId);
  const entry = catalogAgent(agentId);
  const now = deps.now();
  const installed =
    target === undefined ? deps.installed(settings, agentId) : target.installed;
  const probe: AgentProbe | undefined =
    target === undefined
      ? storedProbe(agentId)
      : {
          agentId,
          launchCmd: "",
          version: target.version,
          status: target.installed && target.version !== null ? "ok" : "failed",
          probedAt: new Date(now).toISOString(),
        };
  const version =
    probe !== undefined && probe.status === "ok" ? probe.version : null;
  const outdated = installed ? floorOf(agentId, entry, version) : null;
  const nodeOutdated =
    target === undefined &&
    entry?.node !== undefined &&
    !versionInRange(deps.nodeVersion(), entry.node);
  const effective =
    entry === undefined
      ? undefined
      : effectiveVerified(entry, probe, storedDegraded(agentId));
  const unchecked =
    entry !== undefined &&
    Object.values(entry.verified).some((bit) => bit === true) &&
    effective !== undefined &&
    !Object.values(effective).some((bit) => bit === true);

  // 终端驱动：目录家没有；内置与自定义要 CLI 在，且有画布注入才能派活。
  const terminalReasons: string[] = [];
  let terminalDispatch = false;
  if (kind === "catalog") {
    terminalReasons.push("no_terminal_driver");
    if (!installed) terminalReasons.push("cli_missing");
  } else {
    if (!installed) terminalReasons.push("cli_missing");
    const denied = capabilityOn(
      settings,
      { agentId, driver: "terminal" },
      "contextLink",
    );
    if (denied !== undefined) terminalReasons.push(denied);
    terminalDispatch = installed && denied === undefined;
  }
  const terminalAvailable = kind !== "catalog" && installed;

  // ACP 驱动：要适配器程序在、版本与 Node 够。
  const adapter = adapterFor(settings, agentId);
  const acpReasons: string[] = [];
  const adapterFound =
    adapter !== undefined &&
    (target === undefined
      ? deps.programInstalled(adapter.program)
      : target.adapter);
  if (!adapterFound) {
    acpReasons.push("acp_missing");
  }
  if (outdated !== null) acpReasons.push("cli_outdated");
  if (nodeOutdated) acpReasons.push("node_outdated");
  const acpAvailable = acpReasons.length === 0;
  const canvasDenied = capabilityOn(
    settings,
    { agentId, driver: "acp" },
    "contextLink",
  );
  if (acpAvailable && canvasDenied !== undefined) {
    acpReasons.push(
      kind === "catalog"
        ? "mcp_unverified"
        : canvasDenied === "no_canvas_tools"
          ? "mcp_not_wired"
          : canvasDenied,
    );
  }
  const modes =
    adapter === undefined
      ? []
      : Object.entries(adapter.modes)
          .filter(([, mapping]) => mapping !== null)
          .map(([mode]) => mode);

  // 登录与限额：只看有活着会话的节点。
  const live = liveNodes(database, agentId);
  const limits: LimitFact[] = live
    .filter(
      (node) =>
        node.blockReason !== undefined && stillLimited(node.resetsAt, now),
    )
    .map((node) => {
      const model = modelOf(database, node.nodeId);
      return {
        reason: node.blockReason as AgentBlockReason,
        ...(node.resetsAt === undefined ? {} : { resetsAt: node.resetsAt }),
        ...(model === undefined ? {} : { model }),
      };
    })
    .sort((left, right) => SEVERITY[left.reason] - SEVERITY[right.reason]);
  const suspects = live
    .map((node) => limitSuspectOf(node.nodeId))
    .filter((reason): reason is AgentBlockReason => reason !== undefined)
    .sort((left, right) => SEVERITY[left] - SEVERITY[right]);
  const stored = storedAuth(agentId);
  const login: Login =
    limits.some((limit) => limit.reason === "auth") || stored?.required === true
      ? "required"
      : stored?.required === false || deps.usageLogin(settings, agentId)
        ? "ok"
        : "unknown";

  return {
    id: agentId,
    label: labelOf(settings, agentId),
    kind,
    installed,
    version,
    outdated,
    nodeOutdated,
    unchecked,
    drivers: {
      terminal: {
        available: terminalAvailable,
        reasons: terminalReasons,
        dispatch: terminalDispatch,
      },
      acp: {
        available: acpAvailable,
        reasons: acpReasons,
        dispatch: acpAvailable && canvasDenied === undefined,
        resume:
          acpAvailable &&
          capabilityOn(settings, { agentId, driver: "acp" }, "resume") ===
            undefined,
        modes,
      },
    },
    login,
    limit: limits[0] ?? null,
    limits,
    suspect: suspects[0] ?? null,
    ...(target === undefined
      ? {}
      : { host: { id: target.hostId, name: target.hostName } }),
  };
}

/* ---------------------------------- 预检 ---------------------------------- */

export interface PreflightOptions {
  /** 这个节点将要用的驱动；目录家恒 `acp`。 */
  readonly driver: Driver;
  /** 指定的模型；没指定时任何一条 `quota` 限额都拒。 */
  readonly model?: string | undefined;
  /** 带着任务派活：这种驱动下不能带画布工具的要拒；只开空节点不拦。 */
  readonly dispatch: boolean;
  /** `--ignore-limit`：只跳过 `limited` 这一条。 */
  readonly ignoreLimit?: boolean;
}

export interface PreflightRefusal {
  readonly status: number;
  readonly code: "agent_unavailable" | "target_surface_unsupported";
  /** `not_installed` / `cli_outdated` / `node_outdated` / `login_required` / `limited` 或驱动的原因词。 */
  readonly reason: string;
  readonly details: Record<string, unknown>;
}

export interface Verdict {
  readonly refusal?: PreflightRefusal;
  /** display 档：放行，答复里带上。 */
  readonly warnings: readonly string[];
}

function limitedBy(
  facts: AgentFacts,
  model: string | undefined,
): LimitFact | undefined {
  return facts.limits.find((limit) => {
    if (limit.reason === "rate_limited") return false;
    // `auth` 不分模型；`quota` 只有没指定模型、或指定的就是被限的那个才拒。
    if (limit.reason === "auth") return true;
    return model === undefined || limit.model === model;
  });
}

/** 纯函数：按设计 §7.2 的表判一次派发。 */
export function preflightVerdict(
  facts: AgentFacts,
  options: PreflightOptions,
): Verdict {
  const driver = facts.kind === "catalog" ? "acp" : options.driver;
  const fact = facts.drivers[driver];
  const refuse = (
    code: PreflightRefusal["code"],
    reason: string,
    status: number,
    details: Record<string, unknown> = {},
  ): Verdict => ({
    warnings: [],
    refusal: {
      status,
      code,
      reason,
      details: { agent: facts.id, driver, reason, ...details },
    },
  });

  const missing =
    driver === "terminal"
      ? !facts.installed
      : fact.reasons.includes("acp_missing");
  if (missing) return refuse("agent_unavailable", "not_installed", 409);
  if (driver === "acp" && facts.outdated !== null) {
    return refuse("agent_unavailable", "cli_outdated", 409, {
      installed: facts.outdated.installed,
      minimum: facts.outdated.minimum,
    });
  }
  if (driver === "acp" && facts.nodeOutdated) {
    return refuse("agent_unavailable", "node_outdated", 409);
  }
  if (options.dispatch && !fact.dispatch) {
    return refuse("target_surface_unsupported", "dispatch_unsupported", 400, {
      reasons: fact.reasons,
    });
  }
  if (facts.login === "required") {
    return refuse("agent_unavailable", "login_required", 409);
  }
  if (options.ignoreLimit !== true) {
    const limit = limitedBy(facts, options.model);
    if (limit !== undefined) {
      return refuse("agent_unavailable", "limited", 409, {
        limit: limit.reason,
        ...(limit.resetsAt === undefined ? {} : { resetsAt: limit.resetsAt }),
      });
    }
  }

  const warnings: string[] = [];
  if (facts.limits.some((limit) => limit.reason === "rate_limited")) {
    warnings.push("rate_limited");
  }
  if (facts.suspect !== null) warnings.push("suspect_limit");
  // 内置与自定义的家大多没有登录的佐证，每次派发都带这条只是噪音；只有目录家
  // （登录要走 ACP 的 `authenticate`）才提醒。
  if (facts.login === "unknown" && facts.kind === "catalog") {
    warnings.push("login_unknown");
  }
  if (facts.unchecked) warnings.push("version_unchecked");
  return { warnings };
}
