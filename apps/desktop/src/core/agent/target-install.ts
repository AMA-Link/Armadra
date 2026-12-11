import { catalogAgent } from "@armadra/shared";

import { adapterFor } from "../acp/adapters";
import { executeRemote } from "../remote/execute";
import { SKIP_PROBES_ENV } from "./preflight";
import {
  type AgentSettings,
  baseAgent,
  customAgent,
  definition,
} from "./registry";

/**
 * 目标机上的安装事实（契约 §155）：派活带 `--host` / `host=` 时，选前预检与
 * `canvas agents --host` 要问的是那台机器装没装、什么版本，不是控制端本机。
 *
 * 经目标机 Worker 的只读 `proc.probe` 问（程序按目标机的规则解析，对找到的程序跑
 * 一次 `--version`），旧 Worker 没有它时退到 `agents.probe`（只答装没装，版本未知）。
 * 答案按主机、按程序缓存一小会儿；`host.status` 到了就整台主机丢掉（见
 * {@link invalidateTargetInstalls}），免得离线再上线、或装了新版之后还看旧事实。
 * 连不上不是「没装」：抛 {@link TargetProbeError}，带稳定码，由调用方换成动词拒绝。
 */

/** 探测结果缓存多久；`host.status` 会更早让它失效。 */
export const TARGET_CACHE_MS = 60_000;
/** 一次 `proc.probe` 最多问几个程序（与 Worker 的上限一致）。 */
const CHUNK = 32;

export interface TargetProgram {
  readonly path: string | null;
  readonly version: string | null;
}

interface ProgramSpec {
  readonly program: string;
  readonly locate?: readonly string[];
}

export interface TargetInstall {
  readonly hostId: string;
  readonly hostName: string;
  /** 内置 / 目录 / 自定义条目的 CLI 程序在目标机上找得到。 */
  readonly installed: boolean;
  /** 那个 CLI 的 `--version`；没问到、读不懂或没装为 `null`。 */
  readonly version: string | null;
  /** ACP 适配器程序在目标机上找得到；这家没有适配器时为 `false`。 */
  readonly adapter: boolean;
}

/** 连不上、没权限或 Worker 不会答：由调用方换成 `host_offline` 等拒绝。 */
export class TargetProbeError extends Error {
  constructor(
    readonly status: number,
    readonly code: "host_offline" | "host_forbidden" | "host_disabled",
    message: string,
  ) {
    super(message);
    this.name = "TargetProbeError";
  }
}

/** 取数的口子：用例换成替身。 */
export interface TargetProbeDeps {
  readonly call: (
    hostId: string,
    operation: "proc.probe" | "agents.probe",
    args: Record<string, unknown>,
  ) => Promise<unknown>;
  readonly now: () => number;
}

const realDeps: TargetProbeDeps = {
  call: async (hostId, operation, args) =>
    await executeRemote(hostId, operation, "/", args),
  now: () => Date.now(),
};

let deps: TargetProbeDeps = realDeps;

/** 仅测试用：换掉取数的口子；不传则恢复，并清掉缓存。 */
export function setTargetProbeDepsForTest(
  next?: Partial<TargetProbeDeps>,
): void {
  deps = next === undefined ? realDeps : { ...realDeps, ...next };
  cache.clear();
}

interface Cached {
  readonly at: number;
  readonly value: TargetProgram;
}

const cache = new Map<string, Map<string, Cached>>();

/** 这台主机的探测缓存作废（`host.status` 到了、重新配对、升级之后）。 */
export function invalidateTargetInstalls(hostId?: string): void {
  if (hostId === undefined) cache.clear();
  else cache.delete(hostId);
}

/* --------------------------------- 要问的 --------------------------------- */

function specsOf(settings: AgentSettings, agentId: string) {
  const entry = catalogAgent(agentId);
  let cli: ProgramSpec | undefined;
  if (entry !== undefined) {
    cli = {
      program: entry.launch.program,
      ...(entry.launch.locate === undefined
        ? {}
        : { locate: entry.launch.locate }),
    };
  } else {
    const command =
      customAgent(settings, agentId)?.launchCmd ??
      definition(baseAgent(settings, agentId))?.launchCmd;
    if (command !== undefined) cli = { program: command };
  }
  const adapterProgram = adapterFor(settings, agentId)?.program;
  const adapter: ProgramSpec | undefined =
    adapterProgram === undefined
      ? undefined
      : cli !== undefined && cli.program === adapterProgram
        ? cli
        : { program: adapterProgram };
  return { cli, adapter };
}

/** 能交给 Worker 问的程序：裸名或绝对路径；别的当作找不到，不问。 */
function askable(program: string): boolean {
  if (program === "" || program.length > 4096) return false;
  // eslint-disable-next-line no-control-regex -- 有意匹配控制字符以拒绝它们
  if (/[\u0000-\u001f\u007f]/u.test(program)) return false;
  return (
    !/[\\/]/u.test(program) ||
    program.startsWith("/") ||
    /^[A-Za-z]:[\\/]/u.test(program)
  );
}

/* --------------------------------- 问目标机 -------------------------------- */

function failureOf(failure: unknown, hostName: string): TargetProbeError {
  const status = (failure as { status?: unknown } | null)?.status;
  const code = (failure as { code?: unknown } | null)?.code;
  const message = failure instanceof Error ? failure.message : String(failure);
  if (
    status === 403 &&
    (code === "host_forbidden" || code === "host_disabled")
  ) {
    return new TargetProbeError(403, code, message);
  }
  return new TargetProbeError(
    503,
    "host_offline",
    `机器「${hostName}」连不上，没法确认那里装了什么：${message}`,
  );
}

function parseProbe(answer: unknown): Record<string, TargetProgram> {
  const programs = (answer as { programs?: unknown } | null)?.programs;
  const out: Record<string, TargetProgram> = {};
  if (programs === null || typeof programs !== "object") return out;
  for (const [name, raw] of Object.entries(programs)) {
    if (typeof raw === "string") {
      out[name] = { path: raw, version: null };
    } else if (raw !== null && typeof raw === "object") {
      const entry = raw as { path?: unknown; version?: unknown };
      out[name] = {
        path:
          typeof entry.path === "string" && entry.path !== ""
            ? entry.path
            : null,
        version: typeof entry.version === "string" ? entry.version : null,
      };
    } else {
      out[name] = { path: null, version: null };
    }
  }
  return out;
}

async function ask(
  hostId: string,
  hostName: string,
  specs: readonly ProgramSpec[],
): Promise<Record<string, TargetProgram>> {
  const merged: Record<string, TargetProgram> = {};
  for (let at = 0; at < specs.length; at += CHUNK) {
    const chunk = specs.slice(at, at + CHUNK);
    let answer: unknown;
    try {
      answer = await deps.call(hostId, "proc.probe", { programs: chunk });
    } catch (failure) {
      if ((failure as { status?: unknown } | null)?.status !== 501) {
        throw failureOf(failure, hostName);
      }
      // 旧 Worker 没有 `proc.probe`：只问装没装，版本未知。
      try {
        answer = await deps.call(hostId, "agents.probe", {
          programs: chunk.map((spec) => spec.program),
        });
      } catch (second) {
        throw failureOf(second, hostName);
      }
    }
    Object.assign(merged, parseProbe(answer));
  }
  return merged;
}

async function lookup(
  host: { hostId: string; name: string },
  specs: readonly ProgramSpec[],
): Promise<Map<string, TargetProgram>> {
  const now = deps.now();
  const known = cache.get(host.hostId) ?? new Map<string, Cached>();
  cache.set(host.hostId, known);
  const wanted = new Map<string, ProgramSpec>();
  for (const spec of specs) {
    if (!askable(spec.program)) continue;
    const hit = known.get(spec.program);
    if (hit !== undefined && now - hit.at < TARGET_CACHE_MS) continue;
    const earlier = wanted.get(spec.program);
    wanted.set(spec.program, {
      program: spec.program,
      locate: [
        ...new Set([...(earlier?.locate ?? []), ...(spec.locate ?? [])]),
      ],
    });
  }
  if (wanted.size > 0) {
    const answered = await ask(host.hostId, host.name, [...wanted.values()]);
    const at = deps.now();
    for (const spec of wanted.values()) {
      const value = answered[spec.program] ?? { path: null, version: null };
      known.set(spec.program, { at, value });
    }
  }
  const out = new Map<string, TargetProgram>();
  for (const spec of specs) {
    out.set(spec.program, known.get(spec.program)?.value ?? NOT_FOUND);
  }
  return out;
}

const NOT_FOUND: TargetProgram = { path: null, version: null };

/**
 * 这些 Agent 在目标机上的安装事实；一次探测问全部程序。目标机连不上抛
 * {@link TargetProbeError}。
 */
export async function targetInstalls(
  settings: AgentSettings,
  host: { readonly hostId: string; readonly name: string },
  agentIds: readonly string[],
): Promise<Map<string, TargetInstall>> {
  // 测试里没有真装的 CLI，也没有真的目标机：与本机的缺省一致，答装了。要测装没装的
  // 用例经 {@link setTargetProbeDepsForTest} 注入。
  if (deps === realDeps && process.env[SKIP_PROBES_ENV] === "skip") {
    return new Map(
      agentIds.map((id) => [
        id,
        {
          hostId: host.hostId,
          hostName: host.name,
          installed: true,
          version: null,
          adapter: adapterFor(settings, id) !== undefined,
        },
      ]),
    );
  }
  const per = agentIds.map((id) => ({ id, ...specsOf(settings, id) }));
  const specs = per.flatMap(({ cli, adapter }) =>
    [cli, adapter].filter((spec): spec is ProgramSpec => spec !== undefined),
  );
  const found = await lookup(host, specs);
  const result = new Map<string, TargetInstall>();
  for (const { id, cli, adapter } of per) {
    const program =
      cli === undefined ? undefined : (found.get(cli.program) ?? NOT_FOUND);
    result.set(id, {
      hostId: host.hostId,
      hostName: host.name,
      installed: program !== undefined && program.path !== null,
      version:
        program !== undefined && program.path !== null ? program.version : null,
      adapter:
        adapter !== undefined &&
        (found.get(adapter.program) ?? NOT_FOUND).path !== null,
    });
  }
  return result;
}
