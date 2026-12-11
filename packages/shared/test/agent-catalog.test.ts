import { afterEach, describe, expect, it } from "vitest";

import {
  ACP_CLI_FLOOR,
  ACP_MODE_TABLE,
  AGENT_CATALOG,
  AGENT_IDS,
  AGENT_REGISTRY,
  CATALOG_AGENT_ID_PATTERN,
  CATALOG_PROTOCOL_MINOR,
  HOOK_EVENTS,
  acpCliFloor,
  acpCliOutdated,
  acpModeCandidates,
  acpModeIdOf,
  acpModeSource,
  acpReportsPermissionModes,
  acpTableModes,
  agentCliInstallable,
  acpAdapterInstallable,
  agentDefinition,
  agentIdSchema,
  catalogAgent,
  customAgentSchema,
  effectiveVerified,
  hookEventsFor,
  installablePackage,
  isAgentId,
  isCatalogAgentId,
  isVersionRange,
  npmPinProblem,
  modelSuggestions,
  permissionModeOfAcpMode,
  roleFlags,
  supportedPermissionModes,
  versionInRange,
  type CatalogAgent,
  type InstallSource,
} from "../src/index";

const MODES_DEFAULT_ONLY: CatalogAgent["modes"] = {
  default: {},
  "auto-edit": null,
  "full-auto": null,
  plan: null,
};

/** 一条合法的目录条目；用例里按需覆盖。 */
function entry(overrides: Partial<CatalogAgent> = {}): CatalogAgent {
  return {
    id: "acp:fixture",
    label: "Fixture",
    mark: "Fx",
    color: "#123456",
    stage: "verified",
    launch: { program: "fixture-cli", args: ["--acp"] },
    protocol: 1,
    cli: { checked: ">=1.2.0 <2.0.0" },
    install: [{ kind: "detect" }],
    docs: { install: "https://example.com/install" },
    modes: MODES_DEFAULT_ONLY,
    verified: {
      load: true,
      mcp: true,
      modes: false,
      models: true,
      login: false,
      limits: false,
      source: "fixture 1.2.3",
    },
    ...overrides,
  };
}

const SHA256 = /^[0-9a-f]{64}$/;

/** 目录守卫（设计 §2.1 末）：返回问题清单，空表示合格。 */
function catalogProblems(entries: readonly CatalogAgent[]): string[] {
  const problems: string[] = [];
  const ids = new Set<string>();
  const marks = new Set<string>(AGENT_IDS.map((id) => AGENT_REGISTRY[id].mark));
  for (const item of entries) {
    const at = item.id;
    if (!CATALOG_AGENT_ID_PATTERN.test(item.id)) problems.push(`${at}: id`);
    if (ids.has(item.id)) problems.push(`${at}: duplicate id`);
    ids.add(item.id);
    if (marks.has(item.mark)) problems.push(`${at}: mark collides`);
    marks.add(item.mark);
    for (const key of Object.keys(item.launch.env ?? {})) {
      if (key.startsWith("ARMADRA_")) problems.push(`${at}: env ${key}`);
    }
    for (const source of item.install as readonly InstallSource[]) {
      if (source.kind === "archive") {
        for (const [platform, asset] of Object.entries(source.assets)) {
          if (!asset.url.startsWith("https://")) {
            problems.push(`${at}: ${platform} url not https`);
          }
          if (!SHA256.test(asset.sha256)) {
            problems.push(`${at}: ${platform} sha256 shape`);
          }
        }
      }
      if (
        source.kind === "npm" &&
        source.ignoreScripts === false &&
        (source.scriptsReason ?? "") === ""
      ) {
        problems.push(`${at}: ignoreScripts false needs scriptsReason`);
      }
    }
    if (item.stage === "verified" && item.cli.checked === undefined) {
      problems.push(`${at}: verified stage needs cli.checked`);
    }
    if (item.cli.checked !== undefined && !isVersionRange(item.cli.checked)) {
      problems.push(`${at}: cli.checked unreadable`);
    }
  }
  return problems;
}

describe("catalog guard", () => {
  it("passes for every entry the catalog ships (the table starts empty)", () => {
    expect(catalogProblems(AGENT_CATALOG)).toEqual([]);
  });

  it("ships Gemini CLI and Qwen Code as preview entries with pinned npm installs", () => {
    const shipped = AGENT_CATALOG.filter((item) =>
      ["acp:gemini", "acp:qwen"].includes(item.id),
    );
    expect(shipped.map((item) => item.id).sort()).toEqual([
      "acp:gemini",
      "acp:qwen",
    ]);
    for (const item of shipped) {
      expect(item.stage).toBe("preview");
      expect(item.launch.args).toEqual(["--acp"]);
      // 登录与额度没有账号核不到：留假，等 `--real-home` 的维护者核实。
      expect(item.verified.login).toBe(false);
      expect(item.verified.limits).toBe(false);
      for (const source of item.install) {
        if (source.kind === "npm") {
          expect(npmPinProblem(source.package)).toBeNull();
        }
      }
    }
    // 核实过的版本里位生效，升级到区间外全部退回假。
    const gemini = catalogAgent("acp:gemini")!;
    expect(
      effectiveVerified(gemini, { version: "0.73.0", status: "ok" }).mcp,
    ).toBe(true);
    expect(
      effectiveVerified(gemini, { version: "1.0.0", status: "ok" }).mcp,
    ).toBe(false);
    const qwen = catalogAgent("acp:qwen")!;
    expect(
      effectiveVerified(qwen, { version: "0.29.9", status: "ok" }).models,
    ).toBe(false);
  });

  it("ships Cursor (detect only, all bits false) and Kimi Code (npm pinned) as preview entries", () => {
    const cursor = catalogAgent("acp:cursor")!;
    expect(cursor.stage).toBe("preview");
    expect(cursor.install).toEqual([{ kind: "detect" }]);
    expect(Object.values(cursor.verified).slice(0, 6)).toEqual(
      Array(6).fill(false),
    );
    const kimi = catalogAgent("acp:kimi")!;
    expect(kimi.stage).toBe("preview");
    expect(kimi.launch.args).toEqual(["acp"]);
    for (const source of kimi.install) {
      if (source.kind === "npm")
        expect(npmPinProblem(source.package)).toBeNull();
    }
    expect(kimi.verified.login).toBe(false);
    expect(kimi.verified.models).toBe(false);
    expect(
      effectiveVerified(kimi, { version: "2.10.0", status: "ok" }).mcp,
    ).toBe(true);
    expect(
      effectiveVerified(kimi, { version: "3.0.0", status: "ok" }).mcp,
    ).toBe(false);
  });

  it("ships Kilo, Cline, Droid and Goose as preview entries; only Kilo has bits on", () => {
    const rows = ["kilo", "cline", "droid", "goose"].map((name) =>
      catalogAgent(`acp:${name}`)!,
    );
    for (const item of rows) {
      expect(item.stage).toBe("preview");
      expect(item.verified.login).toBe(false);
      expect(item.verified.limits).toBe(false);
      expect(item.verified.models).toBe(false);
      expect(item.verified.modes).toBe(false);
      for (const source of item.install) {
        if (source.kind === "npm") {
          expect(source.ignoreScripts).toBeUndefined();
          expect(npmPinProblem(source.package)).toBeNull();
        }
      }
    }
    const [kilo, cline, droid, goose] = rows;
    expect([kilo!.verified.load, kilo!.verified.mcp]).toEqual([true, true]);
    for (const item of [cline!, droid!, goose!]) {
      expect(item.verified.load).toBe(false);
      expect(item.verified.mcp).toBe(false);
    }
    expect(goose!.install).toEqual([{ kind: "detect" }]);
    expect(cline!.launch.env).toEqual({ CLINE_NO_AUTO_UPDATE: "1" });
    expect(droid!.launch.args).toEqual([
      "exec",
      "--output-format",
      "acp-daemon",
    ]);
  });

  it("accepts a well-formed entry", () => {
    expect(catalogProblems([entry()])).toEqual([]);
  });

  it("rejects duplicate ids, bad names and colliding marks", () => {
    expect(
      catalogProblems([entry(), entry()]).filter((p) => /duplicate/.test(p)),
    ).toHaveLength(1);
    expect(catalogProblems([entry({ id: "acp:Bad_Name" })])).toContain(
      "acp:Bad_Name: id",
    );
    expect(catalogProblems([entry({ mark: "CC" })])).toContain(
      "acp:fixture: mark collides",
    );
    expect(
      catalogProblems([
        entry({ id: "acp:a", mark: "Zz" }),
        entry({ id: "acp:b", mark: "Zz" }),
      ]),
    ).toContain("acp:b: mark collides");
  });

  it("rejects archive addresses that are not https and malformed digests", () => {
    const asset = {
      url: "http://example.com/a.tar.gz",
      sha256: "ABC",
      format: "tar.gz" as const,
      bin: "bin/x",
    };
    const problems = catalogProblems([
      entry({
        install: [
          {
            kind: "archive",
            version: "1.0.0",
            assets: { "darwin-arm64": asset },
          },
        ],
      }),
    ]);
    expect(problems).toContain("acp:fixture: darwin-arm64 url not https");
    expect(problems).toContain("acp:fixture: darwin-arm64 sha256 shape");
  });

  it("requires a reason when an npm entry runs install scripts", () => {
    expect(
      catalogProblems([
        entry({
          install: [{ kind: "npm", package: "x", ignoreScripts: false }],
        }),
      ]),
    ).toContain("acp:fixture: ignoreScripts false needs scriptsReason");
    expect(
      catalogProblems([
        entry({
          install: [
            {
              kind: "npm",
              package: "x",
              ignoreScripts: false,
              scriptsReason: "pulls a platform binary",
            },
          ],
        }),
      ]),
    ).toEqual([]);
  });

  it("requires cli.checked on a verified-stage entry and rejects ARMADRA_ env", () => {
    expect(catalogProblems([entry({ cli: {} })])).toContain(
      "acp:fixture: verified stage needs cli.checked",
    );
    expect(catalogProblems([entry({ cli: {}, stage: "preview" })])).toEqual([]);
    expect(
      catalogProblems([
        entry({
          launch: { program: "x", args: [], env: { ARMADRA_NODE_ID: "1" } },
        }),
      ]),
    ).toContain("acp:fixture: env ARMADRA_NODE_ID");
  });
});

describe("effectiveVerified", () => {
  const bits = (value: ReturnType<typeof effectiveVerified>) =>
    Object.entries(value)
      .filter(([, on]) => on)
      .map(([bit]) => bit)
      .sort();
  const ok = (version: string | null) => ({ version, status: "ok" as const });

  it("rule 1: no readable version means every bit is off", () => {
    expect(bits(effectiveVerified(entry(), undefined))).toEqual([]);
    expect(bits(effectiveVerified(entry(), ok(null)))).toEqual([]);
    expect(
      bits(effectiveVerified(entry(), { version: "1.2.3", status: "failed" })),
    ).toEqual([]);
  });

  it("rule 2: below the floor is all off, even inside the checked range", () => {
    const gated = entry({ cli: { floor: "1.5.0", checked: ">=1.2.0 <2.0.0" } });
    expect(bits(effectiveVerified(gated, ok("1.4.9")))).toEqual([]);
    expect(bits(effectiveVerified(gated, ok("1.5.0")))).toEqual([
      "load",
      "mcp",
      "models",
    ]);
  });

  it("rule 3: outside the checked range, or no range at all, is all off", () => {
    expect(bits(effectiveVerified(entry(), ok("2.0.0")))).toEqual([]);
    expect(bits(effectiveVerified(entry(), ok("1.1.9")))).toEqual([]);
    expect(bits(effectiveVerified(entry({ cli: {} }), ok("1.2.3")))).toEqual(
      [],
    );
  });

  it("rule 4: inside the range it is the entry's bits minus this version's failures", () => {
    expect(bits(effectiveVerified(entry(), ok("1.2.3")))).toEqual([
      "load",
      "mcp",
      "models",
    ]);
    expect(
      bits(
        effectiveVerified(entry(), ok("1.2.3"), {
          version: "1.2.3",
          bits: ["load", "mcp"],
        }),
      ),
    ).toEqual(["models"]);
  });

  it("drops a failure record made on another version and never widens", () => {
    expect(
      bits(
        effectiveVerified(entry(), ok("1.2.4"), {
          version: "1.2.3",
          bits: ["load"],
        }),
      ),
    ).toEqual(["load", "mcp", "models"]);
    // 记录里列了条目本来就没核实的位：不会把它打开。
    expect(
      bits(
        effectiveVerified(entry(), ok("1.2.3"), {
          version: "1.2.3",
          bits: ["login"],
        }),
      ),
    ).toEqual(["load", "mcp", "models"]);
  });
});

describe("versionInRange", () => {
  it("reads comparators, intersections and alternatives", () => {
    expect(versionInRange("0.73.0", ">=0.73.0 <1.0.0")).toBe(true);
    expect(versionInRange("0.99.0", ">=0.73.0 <1.0.0")).toBe(true);
    expect(versionInRange("1.0.0", ">=0.73.0 <1.0.0")).toBe(false);
    expect(versionInRange("0.72.9", ">=0.73.0 <1.0.0")).toBe(false);
    expect(versionInRange("2.1.0", "<1.0.0 || >=2.0.0")).toBe(true);
    expect(versionInRange("1.5.0", "<1.0.0 || >=2.0.0")).toBe(false);
    expect(versionInRange("1.2.3", "1.2.3")).toBe(true);
    expect(versionInRange("1.2.3", "=1.2.4")).toBe(false);
  });

  it("treats anything it cannot read as outside the range", () => {
    for (const range of ["", "^1.2.0", "~1.2", "latest", ">=1.x"]) {
      expect(versionInRange("1.2.3", range), range).toBe(false);
      expect(isVersionRange(range), range).toBe(false);
    }
  });
});

describe("the acp: id namespace", () => {
  it("is accepted by the id schema next to the built-ins and custom ids", () => {
    for (const id of ["acp:gemini", "acp:qwen-code", "claude", "custom:x"]) {
      expect(agentIdSchema.safeParse(id).success, id).toBe(true);
    }
    for (const id of [
      "acp:",
      "acp:Gemini",
      "acp:a_b",
      `acp:${"a".repeat(41)}`,
      "gemini",
    ]) {
      expect(agentIdSchema.safeParse(id).success, id).toBe(false);
    }
  });

  it("is not a built-in id, and the closed set is unchanged", () => {
    expect(isAgentId("acp:gemini")).toBe(false);
    expect(AGENT_IDS).toHaveLength(9);
    expect(isCatalogAgentId("acp:gemini")).toBe(true);
    expect(isCatalogAgentId("gemini")).toBe(false);
    expect(isCatalogAgentId(undefined)).toBe(false);
    // 写法对、表里没有：查表答 undefined。
    expect(catalogAgent("acp:not-in-table")).toBeUndefined();
    expect(CATALOG_PROTOCOL_MINOR).toBe(54);
  });

  it("does not let a custom entry borrow a catalog id as its base", () => {
    const parsed = customAgentSchema.safeParse({
      id: "custom:x",
      label: "x",
      launchCmd: "x",
      baseAgent: "acp:gemini",
    });
    expect(parsed.success).toBe(false);
  });
});

/**
 * 每张 `Record<BuiltinAgentId, …>` 的表对 `acp:` id 答「没有」而不是抛错或答出
 * 别人的行（设计 §2.2、§11.1 A1）。
 */
describe("built-in tables answer 'none' for an acp: id", () => {
  const ID = "acp:fixture";

  it("mode table and reported-modes source", () => {
    expect(acpModeCandidates(ID)).toEqual([]);
    expect(acpTableModes(ID)).toEqual([]);
    expect(acpModeIdOf(ID, "default")).toBeUndefined();
    expect(permissionModeOfAcpMode(ID, "default")).toBeUndefined();
    expect(acpModeSource(ID)).toBe("permission");
    expect(acpReportsPermissionModes(ID)).toBe(true);
    expect(Object.keys(ACP_MODE_TABLE)).not.toContain(ID);
  });

  it("CLI floor table", () => {
    expect(acpCliFloor(ID)).toBeUndefined();
    expect(acpCliOutdated(ID, "0.0.1")).toBeUndefined();
    expect(Object.keys(ACP_CLI_FLOOR)).not.toContain(ID);
  });

  it("package tables", () => {
    expect(agentCliInstallable(ID)).toBe(false);
    expect(acpAdapterInstallable(ID)).toBe(false);
    expect(installablePackage(ID, "cli")).toBeNull();
    expect(installablePackage(ID, "adapter")).toBeNull();
  });

  it("hook events, model suggestions, registry and role flags", () => {
    expect(hookEventsFor(ID)).toEqual([]);
    expect(Object.keys(HOOK_EVENTS)).not.toContain(ID);
    expect(modelSuggestions(ID)).toEqual([]);
    expect(agentDefinition(ID)).toBeUndefined();
    expect(roleFlags(ID, "coordinator")).toEqual([]);
    expect(supportedPermissionModes(ID)).toEqual(["default"]);
  });
});

describe("a catalog entry's derived definition", () => {
  const added: CatalogAgent[] = [];
  afterEach(() => {
    for (const item of added.splice(0)) {
      (AGENT_CATALOG as CatalogAgent[]).splice(AGENT_CATALOG.indexOf(item), 1);
    }
  });

  it("has no flags, no resume and only the capability ceiling", () => {
    const item = entry({
      launch: {
        program: "fixture-cli",
        args: ["--acp"],
        expectedProcess: ["fx", "fixture-cli"],
      },
    });
    (AGENT_CATALOG as CatalogAgent[]).push(item);
    added.push(item);
    const definition = agentDefinition("acp:fixture");
    expect(definition).toMatchObject({
      id: "acp:fixture",
      label: "Fixture",
      mark: "Fx",
      launchCmd: "fixture-cli",
      expectedProcess: ["fx", "fixture-cli"],
    });
    expect(definition?.permissionFlag).toEqual({
      default: [],
      "auto-edit": [],
      "full-auto": [],
      plan: [],
    });
    expect(definition?.resume).toBeUndefined();
    expect(definition?.fork).toBeUndefined();
    expect(definition?.modelFlag).toBeUndefined();
    expect(definition?.capabilities).toEqual([
      "contextLink",
      "browser",
      "resume",
      "supportsModelSelection",
    ]);
  });
});
