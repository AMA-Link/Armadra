import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AGENT_CATALOG, type CatalogAgent } from "@armadra/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { acpAdapter, adapterFor } from "../acp/adapters";
import { availabilityOf } from "../history/availability";
import { historyAdapter } from "../history/registry";
import { noInjectionState, state } from "../hook/install/integration";
import { costSource } from "../usage/cost-sources";
import { dialectFor } from "./dialects";
import { listAgents } from "./list";
import { forgetProbes, knownAgents, rememberProbe, sweepProbes } from "./probe";
import {
  type AgentSettings,
  availableAgentIds,
  baseAgent,
  definition,
  hasCapability,
  hasSubmitSignal,
  startsSilently,
  stateSourceFor,
  validAgentId,
} from "./registry";

/**
 * 目录 Agent 的 core 一侧（设计 `agent-catalog-acp.md` §2、§11.1 A1）。目录表在
 * 发版里是空的，所以这里往里放一条夹具条目，用完取出来；其余用例证明表为空时
 * 一切照旧。
 */

const PROGRAM = "armadra-catalog-fixture";

function entry(overrides: Partial<CatalogAgent> = {}): CatalogAgent {
  return {
    id: "acp:fixture",
    label: "Fixture",
    mark: "Fx",
    color: "#123456",
    stage: "verified",
    launch: { program: PROGRAM, args: ["--acp"] },
    protocol: 1,
    cli: { checked: ">=1.2.0 <2.0.0" },
    install: [{ kind: "detect" }],
    docs: { install: "https://example.com/install" },
    modes: {
      default: {},
      "auto-edit": null,
      "full-auto": null,
      plan: null,
    },
    verified: {
      load: true,
      mcp: true,
      modes: false,
      models: false,
      login: false,
      limits: false,
      source: "fixture 1.2.3",
    },
    ...overrides,
  };
}

let root: string;
let bin: string;
let env: NodeJS.ProcessEnv;
const catalog = AGENT_CATALOG as CatalogAgent[];
const added: CatalogAgent[] = [];

function register(item: CatalogAgent): CatalogAgent {
  catalog.push(item);
  added.push(item);
  return item;
}

function install(program: string = PROGRAM): void {
  const path = join(bin, program);
  writeFileSync(path, "#!/bin/sh\n", "utf8");
  chmodSync(path, 0o755);
}

function settings(
  extra: Partial<AgentSettings> & { enabled?: string[] } = {},
): AgentSettings {
  const { enabled, ...rest } = extra;
  return {
    customAgents: () => [],
    ...(enabled === undefined ? {} : { catalogEnabled: () => enabled }),
    ...rest,
  };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "armadra-catalog-"));
  bin = join(root, "bin");
  mkdirSync(bin, { recursive: true });
  // `bin` 在 PATH 上；HOME 指向临时目录，找不到真实机器上的 CLI。
  env = { PATH: bin, HOME: join(root, "home") };
});

afterEach(() => {
  for (const item of added.splice(0)) {
    catalog.splice(catalog.indexOf(item), 1);
  }
  forgetProbes();
  rmSync(root, { recursive: true, force: true });
});

describe("the registry's view of an acp: id", () => {
  it("answers 'none' for every acp: id the catalog table does not hold", () => {
    expect(AGENT_CATALOG.map((item) => item.id)).not.toContain("acp:fixture");
    expect(definition("acp:fixture")).toBeUndefined();
    expect(dialectFor("acp:fixture")).toBeUndefined();
    expect(acpAdapter("acp:fixture")).toBeUndefined();
    expect(adapterFor(settings(), "acp:fixture")).toBeUndefined();
    expect(stateSourceFor("acp:fixture")).toBeUndefined();
    expect(hasSubmitSignal("acp:fixture")).toBe(false);
    expect(startsSilently("acp:fixture")).toBe(false);
    expect(hasCapability(settings(), "acp:fixture", "contextLink")).toBe(false);
    expect(baseAgent(settings(), "acp:fixture")).toBe("acp:fixture");
  });

  it("does not throw, and answers 'unsupported', in the history and cost tables", () => {
    expect(historyAdapter("acp:fixture")).toBeUndefined();
    expect(costSource("acp:fixture")).toBeUndefined();
    expect(availabilityOf("acp:fixture", settings(), env)).toEqual({
      index: "unsupported",
      cost: "unsupported",
      transcript: "unsupported",
    });
  });

  it("looks an acp: id up in the table: an unknown name is not an agent", () => {
    expect(validAgentId("acp:anything-at-all")).toBe(false);
    expect(validAgentId("gemini")).toBe(false);
    register(entry());
    expect(validAgentId("acp:fixture")).toBe(true);
  });

  it("derives a definition and a dialect from an entry, never from a table row", () => {
    register(
      entry({
        launch: { program: PROGRAM, args: [], expectedProcess: ["fx"] },
      }),
    );
    expect(definition("acp:fixture")).toMatchObject({
      id: "acp:fixture",
      launchCmd: PROGRAM,
      expectedProcess: ["fx"],
      capabilities: [
        "contextLink",
        "browser",
        "resume",
        "supportsModelSelection",
      ],
    });
    // 目录家没有终端驱动：没有状态源、没有 hook 能力、没有可盲发的答复键。
    const dialect = dialectFor("acp:fixture");
    expect(dialect).toMatchObject({
      id: "acp:fixture",
      approvalKeys: { allow: "", deny: "" },
      capabilities: { hooks: false, subagent: false },
    });
    expect(dialect?.stateSource).toBeUndefined();
    expect(dialect?.screen).toBeUndefined();
    expect(dialect?.acp).toBeUndefined();
    expect(stateSourceFor("acp:fixture")).toBeUndefined();
    expect(hasSubmitSignal("acp:fixture")).toBe(false);
    // 这一层答的是定义里的上限；按驱动与 `verified` 位的收窄在后面那一层。
    expect(hasCapability(settings(), "acp:fixture", "contextLink")).toBe(true);
    expect(hasCapability(settings(), "acp:fixture", "hooks")).toBe(false);
    expect(hasCapability(settings(), "acp:fixture", "usage")).toBe(false);
    // 仍没有历史、成本。
    expect(historyAdapter("acp:fixture")).toBeUndefined();
  });

  it("carries the entry's limit signatures on its dialect", () => {
    const limits = [
      {
        id: "fixture.quota",
        pattern: /quota exceeded/,
        reason: "quota" as const,
        verified: false,
        source: "fixture",
      },
    ];
    register(entry({ limits }));
    expect(dialectFor("acp:fixture")?.limits).toEqual(limits);
  });
});

describe("availableAgentIds", () => {
  it("lists an installed verified entry by default, between the built-ins and the custom ones", () => {
    register(entry());
    install();
    const custom = {
      id: "custom:x",
      label: "x",
      launchCmd: "x",
      baseAgent: "claude",
    };
    const ids = availableAgentIds(
      settings({ customAgents: () => [custom] }),
      env,
    );
    expect(ids.indexOf("acp:fixture")).toBeGreaterThan(ids.indexOf("grok"));
    expect(ids.indexOf("acp:fixture")).toBeLessThan(ids.indexOf("custom:x"));
  });

  it("leaves out an entry that is not installed", () => {
    register(entry());
    expect(availableAgentIds(settings(), env)).not.toContain("acp:fixture");
  });

  it("keeps a preview entry off until a person turns it on", () => {
    register(entry({ stage: "preview" }));
    install();
    expect(availableAgentIds(settings(), env)).not.toContain("acp:fixture");
    expect(
      availableAgentIds(settings({ enabled: ["acp:fixture"] }), env),
    ).toContain("acp:fixture");
  });

  it("honours settings.agents.disabled for a catalog entry too", () => {
    register(entry());
    install();
    expect(
      availableAgentIds(
        settings({ disabledAgents: () => ["acp:fixture"] }),
        env,
      ),
    ).not.toContain("acp:fixture");
  });

  it("finds a program under the entry's locate paths, relative to the home directory", () => {
    const home = mkdtempSync(join(root, "home-"));
    mkdirSync(join(home, ".fx", "bin"), { recursive: true });
    const path = join(home, ".fx", "bin", "fixture-in-home");
    writeFileSync(path, "#!/bin/sh\n", "utf8");
    chmodSync(path, 0o755);
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    try {
      register(
        entry({
          launch: {
            program: "fixture-in-home",
            args: [],
            locate: [".fx/bin/fixture-in-home"],
          },
        }),
      );
      expect(availableAgentIds(settings(), env)).toContain("acp:fixture");
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("GET /api/agents rows", () => {
  const options = (overrides: { protocolMinor?: number } = {}) => ({
    dataDir: root,
    settings: settings(),
    env,
    ...overrides,
  });

  it("tags every row with where it came from", () => {
    const rows = listAgents(
      options({ protocolMinor: 54 }) as Parameters<typeof listAgents>[0],
    );
    expect(rows.filter((row) => row.kind === "builtin")).toHaveLength(9);
    const withCustom = listAgents({
      ...options(),
      settings: settings({
        customAgents: () => [
          { id: "custom:x", label: "x", launchCmd: "x", baseAgent: "claude" },
        ],
      }),
    });
    expect(withCustom.find((row) => row.id === "custom:x")?.kind).toBe(
      "custom",
    );
  });

  it("differs between old and new pages only by the catalog rows", () => {
    const old = listAgents(options());
    const current = listAgents(options({ protocolMinor: 54 }));
    expect(current.filter((row) => !row.id.startsWith("acp:"))).toEqual(old);
    expect(old.some((row) => row.id.startsWith("acp:"))).toBe(false);
  });

  it("sends catalog rows only to a page that reported protocol 54 or newer", () => {
    register(entry());
    install();
    const idsOf = (protocolMinor?: number) =>
      listAgents(
        options(protocolMinor === undefined ? {} : { protocolMinor }),
      ).map((row) => row.id);
    expect(idsOf()).not.toContain("acp:fixture");
    expect(idsOf(53)).not.toContain("acp:fixture");
    expect(idsOf(0)).not.toContain("acp:fixture");
    expect(idsOf(54)).toContain("acp:fixture");
    expect(idsOf(60)).toContain("acp:fixture");
    // 旧页面的列表里一行 `acp:` 都没有——否则它的 id 校验会让整张列表解析失败。
    expect(idsOf(53).some((id) => id.startsWith("acp:"))).toBe(false);
  });

  it("describes a catalog row with its ACP half but no integration", () => {
    register(entry({ stage: "preview" }));
    install();
    const row = listAgents(options({ protocolMinor: 54 })).find(
      (candidate) => candidate.id === "acp:fixture",
    );
    expect(row).toMatchObject({
      kind: "catalog",
      stage: "preview",
      catalogEnabled: false,
      label: "Fixture",
      launchCmd: PROGRAM,
      installed: true,
      args: [],
      history: {
        index: "unsupported",
        cost: "unsupported",
        transcript: "unsupported",
      },
    });
    // A2 之后目录家有 ACP 适配器行：只有 ACP 会话，没有 hook 注入的那一半。
    expect(row?.acp).toMatchObject({
      support: "native",
      program: PROGRAM,
      installed: true,
    });
    expect(row?.clientRevision).toBeUndefined();
    expect(row?.launcher).toBeUndefined();
    const enabled = listAgents({
      ...options({ protocolMinor: 54 }),
      settings: settings({ enabled: ["acp:fixture"] }),
    }).find((candidate) => candidate.id === "acp:fixture");
    expect(enabled?.catalogEnabled).toBe(true);
  });

  it("narrows a row's capabilities by the effective verified bits", () => {
    register(entry());
    install();
    const capabilities = () =>
      listAgents(options({ protocolMinor: 54 })).find(
        (row) => row.id === "acp:fixture",
      )?.capabilities;
    // 没探过：没有版本，全部为假。
    expect(capabilities()).toEqual([]);
    rememberProbe({
      agentId: "acp:fixture",
      launchCmd: PROGRAM,
      version: "1.3.0",
      status: "ok",
      probedAt: new Date().toISOString(),
    });
    expect(capabilities()).toEqual(["contextLink", "browser", "resume"]);
    // 升到没核实过的新版：回落到最保守。
    rememberProbe({
      agentId: "acp:fixture",
      launchCmd: PROGRAM,
      version: "2.0.0",
      status: "ok",
      probedAt: new Date().toISOString(),
    });
    expect(capabilities()).toEqual([]);
  });
});

describe("the integration of a catalog agent", () => {
  const options = () => ({
    dataDir: join(root, "data"),
    env,
    clientMcp: () => true,
  });

  it("answers the mode:none shape with no terminal form", () => {
    register(entry());
    install();
    for (const answer of [
      state("acp:fixture", options()),
      noInjectionState("acp:fixture", options()),
    ]) {
      expect(answer).toMatchObject({
        agentId: "acp:fixture",
        mode: "none",
        hook: { installed: false },
        skill: { installed: false },
        launchArgs: [],
        launchEnv: [],
        globalWrites: [],
        canvasAgents: {
          terminal: "unavailable",
          // 目录家的 ACP 半边按 `adapterFor` 的适配器行读（契约 §145）：
          // 条目没核实 mcp，所以是 limited。
          acp: "limited",
          reasons: ["no_terminal_driver", "mcp_not_wired"],
        },
      });
    }
  });

  it("adds cli_missing when the program is not installed", () => {
    register(entry());
    expect(state("acp:fixture", options()).canvasAgents.reasons).toEqual([
      "cli_missing",
      "no_terminal_driver",
      "acp_missing",
    ]);
  });

  it("keeps the built-in none shape for agy", () => {
    expect(state("agy", options()).canvasAgents.reasons).toContain(
      "no_injection",
    );
    expect(state("agy", options()).canvasAgents.reasons).not.toContain(
      "no_terminal_driver",
    );
  });
});

describe("version probing", () => {
  it("includes catalog entries without starting anything for an uninstalled one", async () => {
    register(entry());
    expect(knownAgents().map((target) => target.id)).toContain("acp:fixture");
    const run = vi.fn(async () => "fixture 1.3.0");
    const [probe] = await sweepProbes(
      [{ id: "acp:fixture", launchCmd: PROGRAM }],
      { run, env },
    );
    expect(probe).toMatchObject({ status: "failed", version: null });
    expect(run).not.toHaveBeenCalled();
  });

  it("asks an installed entry's program for its version", async () => {
    register(entry());
    install();
    const run = vi.fn(async () => "fixture 1.3.0");
    const [probe] = await sweepProbes(
      [{ id: "acp:fixture", launchCmd: PROGRAM }],
      { run, env },
    );
    expect(run).toHaveBeenCalledTimes(1);
    expect(probe).toMatchObject({ status: "ok", version: "1.3.0" });
  });
});
