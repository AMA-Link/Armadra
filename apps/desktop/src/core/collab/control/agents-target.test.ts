import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { AGENT_CATALOG, type CatalogAgent } from "@armadra/shared";

import {
  type AgentFixture,
  agentFixture,
  callerFor,
} from "../../agent/fixture";
import { setPreflightDepsForTest } from "../../agent/preflight";
import { availableAgentIds, definition } from "../../agent/registry";
import {
  TARGET_CACHE_MS,
  invalidateTargetInstalls,
  setTargetProbeDepsForTest,
} from "../../agent/target-install";
import {
  GIT_CAPABILITY,
  GIT_OPERATIONS_CAPABILITY,
  TERMINAL_CAPABILITY,
} from "../../remote/capabilities";
import {
  type HostDirectory,
  type HostFacts,
  type Machine,
  setHostDirectory,
} from "../../remote/host-directory";
import { RemoteError } from "../../remote/worker";
import { VERSION } from "../../instance";
import { setAdapterProbeForTest } from "./agent-driver";
import { controlDispatcher, type ControlOutcome } from "./index";

/**
 * `canvas agents --host` 与目标机上的安装事实（契约 §155）：已装、没装、版本过旧、
 * 目标机离线、缓存与失效、旧 Worker 的退路，以及本机路径不变。「目标机的 Worker」是
 * 注入的替身，不起任何进程。
 */

const PAIRED = `p-${"a".repeat(32)}`;
const ALL = [GIT_CAPABILITY, GIT_OPERATIONS_CAPABILITY, TERMINAL_CAPABILITY];
const FIXTURE_ID = "acp:fixture-target";

interface Seen {
  readonly operation: string;
  readonly hostId: string;
  readonly programs: string[];
}

let fixture: AgentFixture;
let boss: string;
let localInstalled: Set<string>;
/** 目标机上程序 → 探测结果；没列的当作没装。 */
let onTarget: Record<string, { path: string | null; version: string | null }>;
let seen: Seen[];
let probeFailure: unknown;
let clock: number;
let online: boolean;
let withProcProbe: boolean;
let fixtureEntry: CatalogAgent;

const claudeProgram = definition("claude")?.launchCmd ?? "claude";

function directory(): HostDirectory {
  const machines: Machine[] = [
    {
      hostId: PAIRED,
      name: "mac-mini",
      kind: "paired",
      enabled: true,
      workerConfigured: true,
    },
  ];
  return {
    list: () => machines,
    facts: async (): Promise<HostFacts> => {
      if (!online) throw new RemoteError(503, "host_offline", "no link");
      return {
        platform: "linux",
        version: VERSION,
        capabilities: ALL,
        outdated: false,
      };
    },
  };
}

async function run(
  verb: string,
  args: Record<string, unknown> = {},
): Promise<ControlOutcome> {
  const dispatcher = controlDispatcher();
  if (dispatcher === undefined) throw new Error("no dispatcher");
  return dispatcher.dispatch(verb, callerFor(fixture, boss), args);
}

function ok(outcome: ControlOutcome): Record<string, unknown> {
  if (!outcome.ok)
    throw new Error(`refused: ${outcome.code} ${outcome.message}`);
  return outcome.body;
}

type Row = {
  id: string;
  installed: boolean;
  version: string | null;
  outdated: { installed: string; minimum: string } | null;
  drivers: Record<string, { available: boolean; reasons: string[] }>;
};

async function listing(args: Record<string, unknown>) {
  const body = ok(await run("agents", args));
  return body.result as { agents: Row[]; host?: Record<string, unknown> };
}

beforeEach(() => {
  localInstalled = new Set(availableAgentIds(undefined));
  setPreflightDepsForTest({
    installed: (_settings, id) => localInstalled.has(id),
    programInstalled: () => true,
    usageLogin: () => false,
  });
  setAdapterProbeForTest(() => undefined);
  onTarget = {};
  seen = [];
  probeFailure = undefined;
  clock = 1_000_000;
  online = true;
  withProcProbe = true;
  setTargetProbeDepsForTest({
    now: () => clock,
    call: async (hostId, operation, args) => {
      const asked = (args.programs as unknown[]).map((entry) =>
        typeof entry === "string"
          ? entry
          : (entry as { program: string }).program,
      );
      seen.push({ operation, hostId, programs: asked });
      if (probeFailure !== undefined) throw probeFailure;
      if (operation === "proc.probe" && !withProcProbe) {
        throw new RemoteError(501, "unsupported", "too old");
      }
      const programs: Record<string, unknown> = {};
      for (const program of asked) {
        const found = onTarget[program] ?? { path: null, version: null };
        programs[program] = operation === "proc.probe" ? found : found.path;
      }
      return { platform: "linux", programs };
    },
  });
  setHostDirectory(directory());
  fixtureEntry = {
    id: FIXTURE_ID,
    label: "Fixture",
    mark: "Fx",
    color: "#123456",
    stage: "verified",
    launch: { program: "fixture-target-cli", args: [] },
    protocol: 1,
    cli: { floor: "2.0.0" },
    install: [{ kind: "detect" }],
    docs: { install: "https://example.com" },
    modes: { default: {}, "auto-edit": null, "full-auto": null, plan: null },
    verified: {
      load: false,
      mcp: false,
      modes: false,
      models: false,
      login: false,
      limits: false,
      source: "fixture",
    },
  } as unknown as CatalogAgent;
  (AGENT_CATALOG as CatalogAgent[]).push(fixtureEntry);
  fixture = agentFixture();
  boss = fixture.agentNode("Boss", "claude");
  fixture.session(boss, "claude");
});

afterEach(() => {
  (AGENT_CATALOG as CatalogAgent[]).splice(
    AGENT_CATALOG.indexOf(fixtureEntry),
    1,
  );
  fixture.close();
  setHostDirectory(undefined);
  setTargetProbeDepsForTest();
  setPreflightDepsForTest();
  setAdapterProbeForTest();
});

describe("canvas agents --host", () => {
  it("answers install facts from the target: installed there, not here", async () => {
    localInstalled.delete("claude");
    onTarget[claudeProgram] = {
      path: `/usr/bin/${claudeProgram}`,
      version: "9.9.9",
    };
    const answer = await listing({ host: "mac-mini", agent: "claude" });
    expect(answer.host).toMatchObject({ id: PAIRED, name: "mac-mini" });
    const row = answer.agents[0] as Row;
    expect(row.installed).toBe(true);
    expect(row.version).toBe("9.9.9");
    expect(row.drivers.terminal?.reasons).not.toContain("cli_missing");
  });

  it("installed here but not on the target: installed false, cli_missing", async () => {
    onTarget = {};
    const row = (await listing({ host: "mac-mini", agent: "claude" }))
      .agents[0] as Row;
    expect(row.installed).toBe(false);
    expect(row.version).toBeNull();
    expect(row.drivers.terminal?.reasons).toContain("cli_missing");
    // 本机路径同一个 Agent 仍是装了的。
    expect(
      ((await listing({ agent: "claude" })).agents[0] as Row).installed,
    ).toBe(true);
  });

  it("a version below the floor is outdated on the target", async () => {
    onTarget["fixture-target-cli"] = {
      path: "/opt/fixture-target-cli",
      version: "1.4.0",
    };
    const row = (await listing({ host: "mac-mini", agent: FIXTURE_ID }))
      .agents[0] as Row;
    expect(row.installed).toBe(true);
    expect(row.outdated).toEqual({ installed: "1.4.0", minimum: "2.0.0" });
    expect(row.drivers.acp?.reasons).toContain("cli_outdated");
    onTarget["fixture-target-cli"] = {
      path: "/opt/fixture-target-cli",
      version: "2.3.0",
    };
    invalidateTargetInstalls(PAIRED);
    const fresh = (await listing({ host: "mac-mini", agent: FIXTURE_ID }))
      .agents[0] as Row;
    expect(fresh.outdated).toBeNull();
  });

  it("an offline target is host_offline, never not_installed", async () => {
    online = false;
    const refused = await run("agents", { host: "mac-mini" });
    expect(refused).toMatchObject({
      ok: false,
      status: 503,
      code: "host_offline",
    });
    online = true;
    probeFailure = new RemoteError(503, "host_offline", "link dropped");
    const dropped = await run("agents", { host: "mac-mini" });
    expect(dropped).toMatchObject({
      ok: false,
      status: 503,
      code: "host_offline",
    });
  });

  it("--host local and no --host never ask the target", async () => {
    await listing({});
    await listing({ host: "local" });
    expect(seen).toEqual([]);
  });

  it("an old worker without proc.probe falls back to agents.probe (version unknown)", async () => {
    withProcProbe = false;
    onTarget[claudeProgram] = {
      path: `/usr/bin/${claudeProgram}`,
      version: "9.9.9",
    };
    const row = (await listing({ host: "mac-mini", agent: "claude" }))
      .agents[0] as Row;
    expect(row.installed).toBe(true);
    expect(row.version).toBeNull();
    expect(seen.map((entry) => entry.operation)).toEqual([
      "proc.probe",
      "agents.probe",
    ]);
  });
});

describe("the per-host cache", () => {
  it("one probe serves repeated questions until host.status invalidates it", async () => {
    onTarget[claudeProgram] = { path: "/usr/bin/x", version: "1.0.0" };
    await listing({ host: "mac-mini", agent: "claude" });
    await listing({ host: "mac-mini", agent: "claude" });
    expect(seen).toHaveLength(1);
    // 离线再上线：目标机上可能装了新版。
    invalidateTargetInstalls(PAIRED);
    onTarget[claudeProgram] = { path: "/usr/bin/x", version: "2.0.0" };
    const row = (await listing({ host: "mac-mini", agent: "claude" }))
      .agents[0] as Row;
    expect(seen).toHaveLength(2);
    expect(row.version).toBe("2.0.0");
  });

  it("expires on its own after the TTL", async () => {
    onTarget[claudeProgram] = { path: "/usr/bin/x", version: "1.0.0" };
    await listing({ host: "mac-mini", agent: "claude" });
    clock += TARGET_CACHE_MS + 1;
    await listing({ host: "mac-mini", agent: "claude" });
    expect(seen).toHaveLength(2);
  });

  it("one probe covers every agent; a second listing asks nothing", async () => {
    onTarget[claudeProgram] = { path: "/usr/bin/x", version: "1.0.0" };
    await listing({ host: "mac-mini", agent: "claude" });
    await listing({ host: "mac-mini" });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.programs).toContain(claudeProgram);
    expect(seen[0]?.programs.length).toBeGreaterThan(3);
  });
});
