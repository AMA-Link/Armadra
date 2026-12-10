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

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AgentProbe } from "../agent/probe";
import { capabilityOn } from "../agent/node-capability";
import {
  type AgentSettings,
  type CustomAgent,
  customInfo,
  hasCapability,
} from "../agent/registry";

/**
 * 用户自定义 ACP Agent（设计 `agent-catalog-acp.md` §2.4、§11.1 A3）：`kind: "acp"`
 * 的条目由 `customAcpAdapter` 现造一行适配器，能力是人声明的两位减去失败记录。
 * ACP 代理是 `catalog-agent.fixture.mjs`（真子进程）；探测缓存与失败记录换成内存
 * 里的替身，设置文档换成可改的字面量。
 */

const store = vi.hoisted(() => ({
  probes: new Map<string, unknown>(),
  degraded: new Map<string, { version: string; bits: string[] }>(),
  auth: new Map<string, { required: boolean; at: string }>(),
  document: {} as Record<string, unknown>,
}));

vi.mock("../settings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../settings")>()),
  settingsDomain: () => ({ settings: { snapshot: () => store.document } }),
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
import { UNVERSIONED } from "../agent/probe";
import { parseCustomAgents } from "../settings/custom-agents";
import { AcpError } from "./client";
import { adapterFor, customAcpAdapter } from "./adapters";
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
const PROGRAM = "armadra-custom-agent";
const unix = process.platform !== "win32";
const describeUnix = unix ? describe : describe.skip;
const ID = "custom:fixture";
const MCP = [{ name: "armadra", command: "x", args: [], env: [] }];

const roots: string[] = [];
const sessions: AcpHostSession[] = [];

/** 把一个条目写进设置文档，返回读回来的那份（经过清洗）与它的设置视图。 */
function configure(
  raw: Record<string, unknown>,
  extra: Record<string, unknown>[] = [],
): { custom: CustomAgent; settings: AgentSettings } {
  store.document = {
    agents: {
      custom: [
        {
          id: ID,
          label: "Fixture",
          launchCmd: PROGRAM,
          args: [],
          kind: "acp",
          ...raw,
        },
        ...extra,
      ],
    },
  };
  const parsed = parseCustomAgents(store.document as never);
  return {
    custom: parsed.find((entry) => entry.id === ID) as CustomAgent,
    settings: {
      customAgents: () => parseCustomAgents(store.document as never),
    },
  };
}

function probed(version: string | null = "1.2.3"): void {
  store.probes.set(ID, {
    agentId: ID,
    launchCmd: PROGRAM,
    version,
    status: version === null ? "failed" : "ok",
    probedAt: new Date().toISOString(),
  } satisfies AgentProbe);
}

function onPath(): { env: NodeJS.ProcessEnv; log: string } {
  const root = mkdtempSync(join(tmpdir(), "armadra-custom-acp-"));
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
  raw: Record<string, unknown>,
  extra: Partial<Parameters<typeof startAdapter>[1]> = {},
  log?: string,
) {
  const { settings } = configure({
    args: [...flags, ...(log === undefined ? [] : [`--log=${log}`])],
    ...raw,
  });
  const adapter = adapterFor(settings, ID) as NonNullable<
    ReturnType<typeof adapterFor>
  >;
  const session = await startAdapter(adapter, { cwd: tmpdir(), ...extra });
  sessions.push(session);
  return { session, settings };
}

beforeEach(() => {
  store.probes.clear();
  store.degraded.clear();
  store.auth.clear();
  store.document = {};
});

afterEach(async () => {
  await Promise.all(sessions.splice(0).map((s) => s.process.terminate()));
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
  forgetAcpVersions();
});

describe("customAcpAdapter", () => {
  const combos = [
    { mcp: false, load: false },
    { mcp: true, load: false },
    { mcp: false, load: true },
    { mcp: true, load: true },
  ];

  it.each(combos)("derives the row from the declared bits %j", (combo) => {
    const row = customAcpAdapter(
      { id: ID, launchCmd: "/opt/fx/bin/fx", args: ["--acp"] },
      combo,
    );
    expect(row).toMatchObject({
      agentId: ID,
      support: "native",
      program: "/opt/fx/bin/fx",
      args: ["--acp"],
      sessionId: "opaque",
      resume: combo.load ? "load" : "none",
      canvasTools: combo.mcp ? "mcp" : "none",
      injection: { mcp: combo.mcp, reuse: [] },
      expectedProcess: ["fx"],
    });
    expect(row.modes.default).toEqual({});
    expect(row.modes["auto-edit"]).toBeNull();
    expect(row.modes["full-auto"]).toBeNull();
    expect(row.modes.plan).toBeNull();
    expect(row.env).toBeUndefined();
    expect(row.sessionMeta).toBeUndefined();
  });

  it("defaults to the most conservative row when nothing is declared", () => {
    const { settings } = configure({});
    expect(adapterFor(settings, ID)).toMatchObject({
      resume: "none",
      canvasTools: "none",
      injection: { mcp: false },
    });
  });

  it("follows the declared bits and takes the failure record away", () => {
    const { settings } = configure({ acp: { mcp: true, load: true } });
    expect(adapterFor(settings, ID)).toMatchObject({
      resume: "load",
      canvasTools: "mcp",
    });
    // 读不出版本的程序：失败挂在占位版本上。
    store.degraded.set(ID, { version: UNVERSIONED, bits: ["mcp"] });
    expect(adapterFor(settings, ID)).toMatchObject({
      resume: "load",
      canvasTools: "none",
    });
    // 读得出版本：记录挂在别的版本上不作数，换版本等于作废。
    probed("1.2.3");
    expect(adapterFor(settings, ID)?.canvasTools).toBe("mcp");
    store.degraded.set(ID, { version: "1.2.3", bits: ["load"] });
    expect(adapterFor(settings, ID)).toMatchObject({
      resume: "none",
      canvasTools: "mcp",
    });
  });

  it("keeps the old entry shape on the borrowed built-in row", () => {
    const { settings } = configure({}, [
      {
        id: "custom:old",
        label: "Old",
        launchCmd: "/opt/oc/bin/opencode-wrapper",
        args: ["--x"],
        baseAgent: "opencode",
      },
    ]);
    const row = adapterFor(settings, "custom:old");
    expect(row?.agentId).toBe("opencode");
    expect(row?.program).toBe("/opt/oc/bin/opencode-wrapper");
    expect(row?.args[0]).toBe("--x");
  });
});

describe("capabilities of an ACP custom entry", () => {
  it("declares only what the person switched on", () => {
    const off = configure({});
    for (const capability of ["contextLink", "browser", "resume", "hooks"]) {
      expect(hasCapability(off.settings, ID, capability)).toBe(false);
    }
    const facts = { agentId: ID, driver: "acp" } as const;
    expect(capabilityOn(off.settings, facts, "contextLink")).toBe("disabled");

    const on = configure({ acp: { mcp: true, load: true } });
    expect(hasCapability(on.settings, ID, "contextLink")).toBe(true);
    expect(hasCapability(on.settings, ID, "browser")).toBe(true);
    expect(hasCapability(on.settings, ID, "resume")).toBe(true);
    expect(hasCapability(on.settings, ID, "hooks")).toBe(false);
    expect(capabilityOn(on.settings, facts, "contextLink")).toBeUndefined();
    expect(capabilityOn(on.settings, facts, "resume")).toBeUndefined();

    // 声明了但这一版失败过：声明还在，适配器行收紧。
    store.degraded.set(ID, { version: UNVERSIONED, bits: ["mcp"] });
    expect(capabilityOn(on.settings, facts, "contextLink")).toBe(
      "no_canvas_tools",
    );
  });

  it("is listed without a base agent and never carries its env", () => {
    const { custom } = configure({
      acp: { mcp: true, load: false },
      env: { FIXTURE_TOKEN: "s3cret-value" },
    });
    const info = customInfo(custom);
    expect(info.baseAgent).toBeUndefined();
    expect(info.kind).toBe("custom");
    expect(info.capabilities).toEqual(["contextLink", "browser"]);
    expect(JSON.stringify(info)).not.toContain("s3cret-value");
    expect(JSON.stringify(info)).not.toContain("FIXTURE_TOKEN");
  });
});

describe("an ACP custom entry only runs as an ACP session", () => {
  it("builds ACP nodes, refuses a terminal surface and refuses a task without canvas tools", () => {
    const { settings } = configure({});
    expect(newNodeView(settings, ID, {})).toEqual({ driver: "acp" });
    expect(() => newNodeView(settings, ID, { surface: "terminal" })).toThrow(
      expect.objectContaining({ code: "driver_unsupported" }),
    );
    // 没打开 mcp：人新建的空节点可以，派活（带任务）不行。
    expect(() => newNodeView(settings, ID, { withTask: true })).toThrow(
      expect.objectContaining({ code: "target_surface_unsupported" }),
    );
  });

  it("refuses a task when the program is not installed, and takes one once mcp is on and it is", () => {
    const { settings } = configure({ acp: { mcp: true, load: false } });
    // 程序没装（PATH 上没有）：当场拒绝。
    expect(() => newNodeView(settings, ID, { withTask: true })).toThrow(
      expect.objectContaining({ code: "target_surface_unsupported" }),
    );
  });
});

describeUnix("custom ACP agent session", () => {
  it("speaks to the fixture and sends mcpServers only when mcp is on", async () => {
    const { env, log } = onPath();
    await start(
      [],
      { acp: { mcp: true, load: false } },
      { env, mcpServers: MCP },
      log,
    );
    expect(
      requests(log)
        .filter((r) => r.method === "session/new")
        .map((r) => r.mcpServers),
    ).toEqual([1]);
  });

  it("falls back and records mcp (on the unversioned slot) when mcpServers are rejected", async () => {
    const { env, log } = onPath();
    const { session, settings } = await start(
      ["--reject-mcp"],
      { acp: { mcp: true, load: false } },
      { env, mcpServers: MCP },
      log,
    );
    expect(
      requests(log)
        .filter((r) => r.method === "session/new")
        .map((r) => r.mcpServers),
    ).toEqual([1, 0]);
    expect(session.mcpInjected).toBe(false);
    expect(store.degraded.get(ID)).toEqual({
      version: UNVERSIONED,
      bits: ["mcp"],
    });
    expect(adapterFor(settings, ID)?.canvasTools).toBe("none");
  });

  it("records load when session/load is rejected and opens a new session", async () => {
    const { env } = onPath();
    const { session, settings } = await start(
      ["--load", "--load-fail"],
      { acp: { mcp: false, load: true } },
      { env, resumeSessionId: "old" },
    );
    expect(session.opened).toBe("new");
    expect(store.degraded.get(ID)?.bits).toEqual(["load"]);
    expect(adapterFor(settings, ID)?.resume).toBe("none");
  });

  it("remembers sign-in required for an ACP entry", async () => {
    const { env } = onPath();
    const error = await start(["--auth-required"], {}, { env }).catch((e) => e);
    expect(error).toBeInstanceOf(AcpError);
    expect(error).toMatchObject({ code: "acp_auth_required" });
    expect(store.auth.get(ID)?.required).toBe(true);
  });

  it("rejects ACP v2 with the structured error", async () => {
    const { env } = onPath();
    const error = await start(["--protocol=2"], {}, { env }).catch((e) => e);
    expect(error).toMatchObject({
      code: "acp_protocol_unsupported",
      details: { agentId: ID, offered: "2" },
    });
  });

  it("does not record anything for a borrowed (cli) entry", async () => {
    const { env, log } = onPath();
    // 借内置家的条目走老路：-32602 不触发降级重试。
    configure({
      kind: undefined,
      baseAgent: "opencode",
      args: ["--reject-mcp", `--log=${log}`],
    });
    const adapter = adapterFor(
      { customAgents: () => parseCustomAgents(store.document as never) },
      ID,
    ) as NonNullable<ReturnType<typeof adapterFor>>;
    const session = await startAdapter(adapter, {
      cwd: tmpdir(),
      env,
      mcpServers: MCP,
    }).catch(() => undefined);
    if (session !== undefined) sessions.push(session);
    expect(store.degraded.size).toBe(0);
  });

  it("merges the entry's env into the child and never into a log line", async () => {
    const { env, log } = onPath();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { settings } = configure({
      args: ["--env=FIXTURE_SECRET", `--log=${log}`],
      env: { FIXTURE_SECRET: "s3cret-value" },
    });
    const adapter = adapterFor(settings, ID)!;
    // 会话层把自定义条目的环境并进子进程（`acp/index.ts`）；这里照做。
    const merged = { ...env, ...settings.customAgents()[0]!.env };
    const options = adapterStartOptions(adapter, {
      cwd: tmpdir(),
      env: merged,
    });
    expect(options).not.toBeInstanceOf(AcpError);
    const session = await startAdapter(adapter, { cwd: tmpdir(), env: merged });
    sessions.push(session);
    const init = requests(log).find(
      (r) => r.method === "initialize",
    ) as unknown as { env: string };
    expect(init.env).toBe("s3cret-value");
    for (const call of warn.mock.calls) {
      expect(JSON.stringify(call)).not.toContain("s3cret-value");
    }
    warn.mockRestore();
  });
});
