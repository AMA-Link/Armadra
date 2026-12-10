import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  AGENT_CATALOG,
  type CatalogAgent,
  type CatalogDegraded,
  effectiveVerified,
} from "@armadra/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AgentProbe } from "../agent/probe";
import { capabilityOn } from "../agent/node-capability";
import type { AgentSettings } from "../agent/registry";

/**
 * 目录家的 ACP 会话（设计 `agent-catalog-acp.md` §11.1 A2）。目录表在发版里是空
 * 的，这里往里放测试内的条目，用完取出来；ACP 代理是 `catalog-agent.fixture.mjs`
 * （真子进程）。探测缓存、失败记录与登录记忆换成内存里的替身，不碰设置域。
 */

const store = vi.hoisted(() => ({
  probes: new Map<string, unknown>(),
  degraded: new Map<string, { version: string; bits: string[] }>(),
  auth: new Map<string, { required: boolean; at: string }>(),
}));

vi.mock("../agent/probe", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agent/probe")>()),
  storedProbe: (id: string) => store.probes.get(id),
  storedDegraded: (id: string) => store.degraded.get(id),
  rememberDegraded: (id: string, version: string, bit: string) => {
    const known = store.degraded.get(id);
    const bits = new Set(known?.version === version ? known.bits : []);
    bits.add(bit);
    store.degraded.set(id, { version, bits: [...bits] });
  },
  rememberAuth: (id: string, required: boolean, at: Date) => {
    store.auth.set(id, { required, at: at.toISOString() });
  },
}));

import { newNodeView } from "../collab/control/agent-driver";
import { AcpError } from "./client";
import { catalogAdapter, adapterFor } from "./adapters";
import {
  checkCatalogNode,
  checkCliFloor,
  forgetCliVersions,
} from "./cli-floor";
import {
  type AcpHostSession,
  adapterStartOptions,
  forgetAcpVersions,
  startAdapter,
} from "./host";

const FIXTURE = join(
  dirname(fileURLToPath(import.meta.url)),
  "catalog-agent.fixture.mjs",
);
const PROGRAM = "armadra-catalog-agent";
const unix = process.platform !== "win32";
const describeUnix = unix ? describe : describe.skip;

const catalog = AGENT_CATALOG as CatalogAgent[];
const added: CatalogAgent[] = [];

function entry(overrides: Partial<CatalogAgent> = {}): CatalogAgent {
  return {
    id: "acp:fixture",
    label: "Fixture",
    mark: "Fx",
    color: "#123456",
    stage: "verified",
    launch: { program: PROGRAM, args: [] },
    protocol: 1,
    cli: { checked: ">=1.2.0 <2.0.0" },
    install: [{ kind: "detect" }],
    docs: { install: "https://example.com/install" },
    modes: {
      default: {},
      "auto-edit": null,
      "full-auto": null,
      plan: { modeId: "plan" },
    },
    verified: {
      load: true,
      mcp: true,
      modes: true,
      models: false,
      login: false,
      limits: false,
      source: "fixture 1.2.3",
    },
    ...overrides,
  };
}

function register(item: CatalogAgent): CatalogAgent {
  catalog.push(item);
  added.push(item);
  return item;
}

function probed(version: string | null = "1.2.3"): void {
  store.probes.set("acp:fixture", {
    agentId: "acp:fixture",
    launchCmd: PROGRAM,
    version,
    status: version === null ? "failed" : "ok",
    probedAt: new Date().toISOString(),
  } satisfies AgentProbe);
}

const settings: AgentSettings = { customAgents: () => [] };
const roots: string[] = [];
const sessions: AcpHostSession[] = [];
const MCP = [{ name: "armadra", command: "x", args: [], env: [] }];

/** PATH 上放一个名叫 `PROGRAM` 的脚本，把固定 argv 与调用方给的都交给假代理。 */
function onPath(nodeVersion?: string): { env: NodeJS.ProcessEnv; log: string } {
  const root = mkdtempSync(join(tmpdir(), "armadra-catalog-session-"));
  roots.push(root);
  const bin = join(root, "bin");
  mkdirSync(bin);
  const script = join(bin, PROGRAM);
  writeFileSync(
    script,
    `#!/bin/sh\nexec "${process.execPath}" "${FIXTURE}" "$@"\n`,
    "utf8",
  );
  chmodSync(script, 0o755);
  if (nodeVersion !== undefined) {
    // PATH 上的 `node`：只答版本（目录家的 Node 核对读它）。
    const node = join(bin, "node");
    writeFileSync(node, `#!/bin/sh\necho ${nodeVersion}\n`, "utf8");
    chmodSync(node, 0o755);
  }
  return {
    env: { ...process.env, PATH: bin, HOME: root },
    log: join(root, "requests.jsonl"),
  };
}

function requests(log: string): { method: string; mcpServers: number }[] {
  return readFileSync(log, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
}

async function start(
  flags: readonly string[],
  extra: Partial<Parameters<typeof startAdapter>[1]> = {},
  log?: string,
) {
  const item = register(
    entry({
      launch: {
        program: PROGRAM,
        args: [...flags, ...(log === undefined ? [] : [`--log=${log}`])],
      },
    }),
  );
  probed();
  const adapter = adapterFor(settings, item.id) as NonNullable<
    ReturnType<typeof adapterFor>
  >;
  const session = await startAdapter(adapter, {
    cwd: tmpdir(),
    ...extra,
  });
  sessions.push(session);
  return session;
}

beforeEach(() => {
  store.probes.clear();
  store.degraded.clear();
  store.auth.clear();
});

afterEach(async () => {
  await Promise.all(sessions.splice(0).map((s) => s.process.terminate()));
  for (const item of added.splice(0)) catalog.splice(catalog.indexOf(item), 1);
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
  forgetAcpVersions();
  forgetCliVersions();
});

describe("catalogAdapter", () => {
  const bits = ["load", "mcp", "modes"] as const;
  const combos = Array.from({ length: 8 }, (_, mask) => ({
    load: (mask & 1) !== 0,
    mcp: (mask & 2) !== 0,
    modes: (mask & 4) !== 0,
  }));

  it.each(combos)("derives the row from verified bits %j", (combo) => {
    const effective = {
      ...effectiveVerified(entry(), { version: "1.2.3" }),
      ...combo,
    };
    const row = catalogAdapter(entry(), effective);
    expect(row).toMatchObject({
      agentId: "acp:fixture",
      support: "native",
      program: PROGRAM,
      sessionId: "opaque",
      resume: combo.load ? "load" : "none",
      canvasTools: combo.mcp ? "mcp" : "none",
      injection: { mcp: combo.mcp, reuse: [] },
      expectedProcess: [PROGRAM],
    });
    expect(row.modes.default).toEqual({});
    expect(row.modes.plan).toEqual(combo.modes ? { modeId: "plan" } : null);
    expect(row.sessionMeta).toBeUndefined();
    expect(row.injection.mods).toBeUndefined();
    expect(row.injection.mcpViaArgs).toBeUndefined();
    expect(row.injection.passthrough).toBeUndefined();
    for (const bit of bits) void bit;
  });

  it("carries the entry's fixed env and expectedProcess", () => {
    const row = catalogAdapter(
      entry({
        launch: {
          program: PROGRAM,
          args: ["--acp"],
          env: { NO_UPDATE: "1" },
          expectedProcess: ["node"],
        },
      }),
      effectiveVerified(entry(), { version: "1.2.3" }),
    );
    expect(row.env).toEqual({ NO_UPDATE: "1" });
    expect(row.args).toEqual(["--acp"]);
    expect(row.expectedProcess).toEqual(["node"]);
  });
});

describe("adapterFor order", () => {
  it("reads the probe cache and the failure record for a catalog id", () => {
    register(entry());
    expect(adapterFor(settings, "acp:fixture")).toMatchObject({
      resume: "none",
      canvasTools: "none",
    });
    probed("1.2.3");
    expect(adapterFor(settings, "acp:fixture")).toMatchObject({
      resume: "load",
      canvasTools: "mcp",
    });
    // 这一版记过 mcp 失败：收紧；版本变了记录作废。
    store.degraded.set("acp:fixture", { version: "1.2.3", bits: ["mcp"] });
    expect(adapterFor(settings, "acp:fixture")).toMatchObject({
      resume: "load",
      canvasTools: "none",
    });
    probed("1.2.4");
    expect(adapterFor(settings, "acp:fixture")?.canvasTools).toBe("mcp");
    // 升到区间外：全部回落。
    probed("2.0.0");
    expect(adapterFor(settings, "acp:fixture")).toMatchObject({
      resume: "none",
      canvasTools: "none",
    });
  });

  it("keeps builtin ids on the builtin row and answers nothing for unlisted ones", () => {
    expect(adapterFor(settings, "agy")?.agentId).toBe("agy");
    expect(adapterFor(settings, "acp:ghost")).toBeUndefined();
  });
});

describe("capabilityOn for a catalog agent", () => {
  it("no longer answers no_canvas_tools once the row carries mcp", () => {
    register(entry());
    const facts = { agentId: "acp:fixture", driver: "acp" } as const;
    // 没探测过：全部没核实，行不带画布工具。
    expect(capabilityOn(settings, facts, "contextLink")).toBe(
      "no_canvas_tools",
    );
    probed("1.2.3");
    expect(capabilityOn(settings, facts, "contextLink")).toBeUndefined();
    expect(capabilityOn(settings, facts, "browser")).toBeUndefined();
    expect(capabilityOn(settings, facts, "resume")).toBeUndefined();
    // 失败记录只收紧：mcp 失败后又回到 no_canvas_tools。
    store.degraded.set("acp:fixture", {
      version: "1.2.3",
      bits: ["mcp"],
    } satisfies CatalogDegraded);
    expect(capabilityOn(settings, facts, "contextLink")).toBe(
      "no_canvas_tools",
    );
  });
});

describeUnix("catalog agent session", () => {
  it("rejects a protocol version other than 1 with details", async () => {
    const { env } = onPath();
    const error = await start(["--protocol=2"], { env }).catch((e) => e);
    expect(error).toBeInstanceOf(AcpError);
    expect(error).toMatchObject({
      code: "acp_protocol_unsupported",
      details: { agentId: "acp:fixture", offered: "2" },
    });
  });

  it("falls back to a new session and records load when session/load is rejected", async () => {
    const { env } = onPath();
    const session = await start(["--load", "--load-fail"], {
      env,
      resumeSessionId: "old",
    });
    expect(session.opened).toBe("new");
    expect(session.resumeError?.code).toBe("acp_resume_failed");
    expect(store.degraded.get("acp:fixture")).toEqual({
      version: "1.2.3",
      bits: ["load"],
    });
    expect(adapterFor(settings, "acp:fixture")?.resume).toBe("none");
  });

  it("records load when the replay goes silent", async () => {
    const { env } = onPath();
    const session = await start(["--load", "--load-hang"], {
      env,
      resumeSessionId: "old",
      replaySilenceMs: 150,
    });
    expect(session.opened).toBe("new");
    expect(session.resumeError?.message).toContain("went silent");
    expect(store.degraded.get("acp:fixture")?.bits).toEqual(["load"]);
  });

  it("retries without mcpServers when they are rejected, and records mcp", async () => {
    const { env, log } = onPath();
    const session = await start(
      ["--reject-mcp"],
      { env, mcpServers: MCP },
      log,
    );
    const news = requests(log).filter((r) => r.method === "session/new");
    expect(news.map((r) => r.mcpServers)).toEqual([1, 0]);
    expect(session.mcpInjected).toBe(false);
    expect(store.degraded.get("acp:fixture")).toEqual({
      version: "1.2.3",
      bits: ["mcp"],
    });
    expect(adapterFor(settings, "acp:fixture")?.canvasTools).toBe("none");
    expect(
      capabilityOn(
        settings,
        { agentId: "acp:fixture", driver: "acp" },
        "contextLink",
      ),
    ).toBe("no_canvas_tools");
  });

  it("sends mcpServers once and records nothing when they are accepted", async () => {
    const { env, log } = onPath();
    const session = await start([], { env, mcpServers: MCP }, log);
    expect(
      requests(log)
        .filter((r) => r.method === "session/new")
        .map((r) => r.mcpServers),
    ).toEqual([1]);
    expect(session.mcpInjected).toBe(true);
    expect(store.degraded.size).toBe(0);
  });

  it("remembers sign-in required, then clears it after a good session/new", async () => {
    const { env } = onPath();
    const error = await start(["--auth-required"], { env }).catch((e) => e);
    expect(error).toMatchObject({ code: "acp_auth_required" });
    expect(store.auth.get("acp:fixture")?.required).toBe(true);
    for (const item of added.splice(0))
      catalog.splice(catalog.indexOf(item), 1);
    await start([], { env });
    expect(store.auth.get("acp:fixture")?.required).toBe(false);
  });

  it("merges the entry's env into the child and never into a log line", async () => {
    const { env, log } = onPath();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const item = register(
      entry({
        launch: {
          program: PROGRAM,
          args: ["--env=CATALOG_SECRET_FLAG", `--log=${log}`],
          env: { CATALOG_SECRET_FLAG: "s3cret-value" },
        },
      }),
    );
    probed();
    const adapter = adapterFor(settings, item.id)!;
    const options = adapterStartOptions(adapter, { cwd: tmpdir(), env });
    expect(options).not.toBeInstanceOf(AcpError);
    expect(
      (options as { env: NodeJS.ProcessEnv }).env.CATALOG_SECRET_FLAG,
    ).toBe("s3cret-value");
    const session = await startAdapter(adapter, { cwd: tmpdir(), env });
    sessions.push(session);
    const init = readFileSync(log, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l))
      .find((r) => r.method === "initialize");
    expect(init.env).toBe("s3cret-value");
    for (const call of warn.mock.calls) {
      expect(JSON.stringify(call)).not.toContain("s3cret-value");
    }
    warn.mockRestore();
  });

  it("does not start a process when the Node range is not met", async () => {
    const { env, log } = onPath("v18.0.0");
    const item = register(
      entry({
        node: ">=20.0.0",
        launch: { program: PROGRAM, args: [`--log=${log}`] },
      }),
    );
    probed();
    const adapter = adapterFor(settings, item.id)!;
    const error = await startAdapter(adapter, { cwd: tmpdir(), env }).catch(
      (e) => e,
    );
    expect(error).toMatchObject({
      code: "acp_node_outdated",
      details: {
        agentId: "acp:fixture",
        required: ">=20.0.0",
        installed: "18.0.0",
      },
    });
    expect(() => readFileSync(log, "utf8")).toThrow();
  });
});

describeUnix("catalog version gates", () => {
  it("answers acp_cli_outdated from the entry's floor", async () => {
    const { env } = onPath();
    register(
      entry({
        cli: {
          floor: "1.5.0",
          checked: ">=1.5.0 <2.0.0",
          updateCommand: "fx update",
        },
      }),
    );
    const error = await checkCliFloor(
      "acp:fixture",
      env,
      async () => "fixture 1.4.0\n",
    );
    expect(error).toMatchObject({
      code: "acp_cli_outdated",
      details: {
        agentId: "acp:fixture",
        installed: "1.4.0",
        minimum: "1.5.0",
        updateCommand: "fx update",
      },
    });
    forgetCliVersions();
    expect(
      await checkCliFloor("acp:fixture", env, async () => "fixture 1.5.0\n"),
    ).toBeUndefined();
  });

  it("checks Node only for entries that declare a range", async () => {
    const { env } = onPath();
    register(entry());
    expect(
      await checkCatalogNode("acp:fixture", env, async () => "v1.0.0\n"),
    ).toBeUndefined();
  });
});

describe("a catalog agent only runs as an ACP session", () => {
  it("builds ACP nodes, refuses an explicit terminal surface, and refuses a task when the entry is not installed", () => {
    register(entry());
    expect(newNodeView(settings, "acp:fixture", {})).toEqual({ driver: "acp" });
    expect(newNodeView(settings, "acp:fixture", { resume: true })).toEqual({
      driver: "acp",
    });
    expect(() =>
      newNodeView(settings, "acp:fixture", { surface: "terminal" }),
    ).toThrow(expect.objectContaining({ code: "driver_unsupported" }));
    expect(() =>
      newNodeView(settings, "acp:fixture", { withTask: true }),
    ).toThrow(expect.objectContaining({ code: "target_surface_unsupported" }));
  });
});
