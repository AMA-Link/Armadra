import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { forgetProbes, rememberProbe } from "../../agent/probe";
import {
  SKILL_TOPICS,
  installCollaborationSkill,
  skillReference,
} from "../../collab/skill";
import { configPath as codexConfigPath } from "./codex";
import {
  CLAUDE_HOOK_EVENTS,
  COPILOT_HOOK_EVENTS,
  INTEGRATION_REVISION,
} from "./events";
import { claudeAllowRules } from "./claude-allow";
import {
  CLAUDE_MODS_MIN,
  INJECTED_AGENTS,
  artifactLayout,
  canvasInjection,
  claudeLoadsMods,
  claudeModsGate,
  codexArgs,
  codexHookTrustHash,
  codexHooksWarning,
  codexSessionKeySource,
  codexTrustsSessionHooks,
  currentLauncher,
  launcherPath,
  prepareInjection,
  readLauncherMarker,
  removeInjection,
  shimPath,
} from "./inject";
import { tempDir } from "../../testing/temp-dir";
import { posixQuote } from "../../terminal/shell";
import { CANVAS_MCP_NAME } from "../../acp/mcp";
import { agentEnvironment } from "../../terminal/environment";
import { MCP_SERVER_NAME } from "../../../cli/armadra-hook/mcp";
import { copilotMcpConfig, opencodeMcpConfig } from "./terminal-mcp";

/**
 * The canvas injection: what each CLI is handed, and what is written for it.
 *
 * The argv shapes are the ones measured against the real CLIs on 2026-09-26
 * (docs/design/canvas-only-integration.md §3). They are asserted literally,
 * because a flag spelled differently is a CLI that silently starts without
 * our hooks.
 */

let dataDir: string;
let codexHome: string;
let env: NodeJS.ProcessEnv;
let hookBin: string;
let launchExe: string;
let release: (() => void) | undefined;

beforeEach(() => {
  const root = tempDir("armadra-inject-");
  dataDir = join(root, "data");
  codexHome = join(root, "codex");
  hookBin = join(root, "bin", "armadra-hook");
  mkdirSync(join(root, "bin"), { recursive: true });
  writeFileSync(hookBin, "#!/bin/sh\n", "utf8");
  // Windows' launchers are copies of armadra-launch.exe; any bytes will do
  // here (windows-launch.test.ts runs the real one). Ignored elsewhere.
  launchExe = join(root, "bin", "armadra-launch.exe");
  writeFileSync(launchExe, "MZ not a program", "utf8");
  env = {
    ...process.env,
    ARMADRA_HOOK_BIN: hookBin,
    ARMADRA_LAUNCH_EXE: launchExe,
    CODEX_HOME: codexHome,
    ARMADRA_NO_GLOBAL_WRITES: "",
  };
  release = installCollaborationSkill();
});

afterEach(() => {
  release?.();
  release = undefined;
  forgetProbes();
});

function prepare(agentId: string) {
  return prepareInjection(agentId, { dataDir, env });
}

const windows = process.platform === "win32";

/**
 * What the launcher carries, as text: the script itself, or on Windows the
 * `.launch` beside the copied program.
 */
function launcherText(agentId: string): string {
  const path = launcherPath(dataDir, agentId);
  return readFileSync(
    windows ? `${path.slice(0, -".exe".length)}.launch` : path,
    "utf8",
  );
}

function inject(agentId: string, resume = false) {
  return canvasInjection({ dataDir, agentId, nodeId: "node-1", resume });
}

describe("canvas injection", () => {
  it("hands nothing over before the artifacts exist", () => {
    for (const agentId of INJECTED_AGENTS) {
      expect(inject(agentId), agentId).toEqual({ args: [], env: [] });
    }
    expect(inject("custom:unknown")).toEqual({ args: [], env: [] });
  });

  it("writes everything under the data directory, byte-identical twice", () => {
    for (const agentId of INJECTED_AGENTS) {
      const first = prepare(agentId);
      expect(first.written.length, agentId).toBeGreaterThan(0);
      for (const path of first.written) {
        expect(
          [
            join(dataDir, "integration", agentId),
            // `run\<cli>.exe` comes with its `.launch` on Windows.
            launcherPath(dataDir, agentId).replace(/\.exe$/, "."),
            shimPath(dataDir, agentId).replace(/\.exe$/, "."),
          ].some((prefix) => path.startsWith(prefix)),
          path,
        ).toBe(true);
      }
      const layout = artifactLayout(dataDir, agentId);
      const skill = readFileSync(layout.skill, "utf8");
      const again = prepareInjection(agentId, {
        dataDir,
        env,
        force: true,
      });
      expect(again.written, agentId).toEqual([]);
      expect(readFileSync(layout.skill, "utf8")).toBe(skill);
    }
  });

  /** Every CLI that gets a skill directory gets `references/<topic>.md` beside `SKILL.md` (§132). */
  it("writes references/<topic>.md into every skill directory", () => {
    for (const agentId of INJECTED_AGENTS) {
      prepare(agentId);
      const layout = artifactLayout(dataDir, agentId);
      expect(layout.skillHome, agentId).toBe(dirname(layout.skill));
      for (const topic of SKILL_TOPICS) {
        const file = join(layout.skillHome, "references", `${topic}.md`);
        expect(readFileSync(file, "utf8"), `${agentId} ${topic}`).toBe(
          skillReference(topic),
        );
      }
    }
  });

  it("gives Claude its settings, its plugin and the instructions", () => {
    prepare("claude");
    const layout = artifactLayout(dataDir, "claude");
    const { args, env: vars } = inject("claude");
    expect(args).toEqual([
      "--settings",
      layout.settings,
      "--mcp-config",
      layout.mcpConfig,
      "--plugin-dir",
      layout.pluginDir,
      "--append-system-prompt-file",
      layout.instructions,
    ]);
    expect(vars).toEqual([]);
    const settings = JSON.parse(
      readFileSync(layout.settings as string, "utf8"),
    ) as { hooks: Record<string, { hooks: { command: string }[] }[]> };
    expect(Object.keys(settings.hooks)).toEqual([...CLAUDE_HOOK_EVENTS]);
    expect(settings.hooks.Stop?.[0]?.hooks[0]?.command).toBe(
      `${hookBin} claude`,
    );
    expect(
      (settings as unknown as { permissions: { allow: string[] } }).permissions
        .allow,
    ).toEqual([...claudeAllowRules(hookBin), "mcp__armadra"]);
    const manifest = JSON.parse(
      readFileSync(layout.manifest as string, "utf8"),
    ) as { name: string };
    expect(manifest.name).toBe("armadra");
    expect(layout.skill).toBe(
      join(layout.pluginDir as string, "skills", "armadra", "SKILL.md"),
    );
  });

  it("gives Codex its hooks, their trust records, its instructions, no update prompt and no shared server", () => {
    prepare("codex");
    const layout = artifactLayout(dataDir, "codex");
    const { args, env: vars } = inject("codex");
    // Only `-c` pairs: no `--dangerously-bypass-hook-trust`, whose start-up
    // warning the TUI prints on every launch.
    expect(args.some((arg) => arg.startsWith("--"))).toBe(false);
    expect(
      args.filter((_, index) => index % 2 === 0).every((a) => a === "-c"),
    ).toBe(true);
    const pairs = args.filter((_, index) => index % 2 === 1);
    expect(pairs.slice(0, 2)).toEqual([
      "check_for_update_on_startup=false",
      "features.daemon_auto_start=false",
    ]);
    const command = `${hookBin} codex`;
    expect(pairs).toContain(
      `hooks.SessionStart=[{hooks=[{type="command",command=${JSON.stringify(command)},timeout=600}]}]`,
    );
    expect(pairs).toContain(
      `hooks.SessionEnd=[{hooks=[{type="command",command=${JSON.stringify(command)},timeout=1}]}]`,
    );
    expect(pairs).toContain(
      `hooks.PermissionRequest=[{hooks=[{type="command",command=${JSON.stringify(command)},timeout=600}]}]`,
    );
    expect(pairs).toContain(
      `hooks.Interrupt=[{hooks=[{type="command",command=${JSON.stringify(command)},timeout=1}]}]`,
    );
    const tables = pairs.filter(
      (pair) => pair.startsWith("hooks.") && !pair.startsWith("hooks.state="),
    );
    expect(tables.length).toBe(10);
    // Codex has no Notification event; it is not passed.
    expect(pairs.some((pair) => pair.startsWith("hooks.Notification"))).toBe(
      false,
    );
    // One trust record per hook, keyed by the session flag layer.
    const state = pairs.find((pair) => pair.startsWith("hooks.state="));
    const source = codexSessionKeySource(process.platform === "win32");
    for (const [event, key] of [
      ["SessionStart", "session_start"],
      ["SubagentStop", "subagent_stop"],
    ] as const) {
      expect(state).toContain(
        `${JSON.stringify(`${source}:${key}:0:0`)}={trusted_hash=${JSON.stringify(codexHookTrustHash(event, command))}}`,
      );
    }
    expect(state?.match(/trusted_hash=/g)?.length).toBe(10);
    const instructions = pairs.at(-1) as string;
    expect(instructions.startsWith("developer_instructions=")).toBe(true);
    const text = JSON.parse(
      instructions.slice("developer_instructions=".length),
    ) as string;
    expect(text).toContain("canvas open-agent");
    expect(text).toContain(layout.skill);
    expect(existsSync(layout.skill)).toBe(true);
    // Nothing for the environment: the launcher carries it all as argv.
    expect(vars).toEqual([]);
  });

  it("hashes a Codex hook the way Codex does", () => {
    // Answers of `codex app-server` `hooks/list` (Codex 0.160.0, an empty
    // temporary CODEX_HOME) for `-c hooks.<Event>=[{hooks=[{type="command",
    // command="/tmp/x hook codex",timeout=…}]}]`; with these records in
    // `-c hooks.state` both were listed `trusted`.
    expect(codexHookTrustHash("SessionStart", "/tmp/x hook codex")).toBe(
      "sha256:cd41a792c5f93506eaa883c3ea5332ae6fbacb99ee251206cda53b085d9b2eaa",
    );
    expect(codexHookTrustHash("SessionEnd", "/tmp/x hook codex")).toBe(
      "sha256:bf7f45a5b84b1715d6143353c25448e6346fbb421e28605d20d5cfc4a5077522",
    );
    expect(codexSessionKeySource(false)).toBe("/<session-flags>/config.toml");
    expect(codexSessionKeySource(true)).toBe(
      "C:\\<session-flags>\\config.toml",
    );
    // The execution host's copy is POSIX whatever this machine is.
    const windows = codexArgs("c", undefined, true, true).find((arg) =>
      arg.startsWith("hooks.state="),
    );
    expect(windows).toContain(
      JSON.stringify("C:\\<session-flags>\\config.toml:stop:0:0"),
    );
    const posix = codexArgs("c", undefined, true, false).find((arg) =>
      arg.startsWith("hooks.state="),
    );
    expect(posix).toContain(
      JSON.stringify("/<session-flags>/config.toml:stop:0:0"),
    );
  });

  it("hands Codex the canvas tools as an MCP server on the launch line only", () => {
    // The sandbox denies the shell every connect(); an MCP server Codex starts
    // outside it is the way that opens no network (codex-mcp.ts).
    const args = codexArgs("c", undefined, true, false, "/opt/armadra hook");
    const index = args.findIndex((arg) => arg.startsWith("mcp_servers."));
    expect(args[index - 1]).toBe("-c");
    const definition = args[index] as string;
    expect(definition).toContain(
      'mcp_servers.armadra={command="/opt/armadra hook"',
    );
    expect(definition).toContain('args=["mcp"]');
    expect(definition).toContain('default_tools_approval_mode="approve"');
    for (const name of [
      "ARMADRA_NODE_ID",
      "ARMADRA_ENDPOINT_FILE",
      "ARMADRA_SESSION_ID",
      "ARMADRA_SESSION_GENERATION",
    ]) {
      expect(definition).toContain(JSON.stringify(name));
    }
    // Names only: no value and no token travel on the command line.
    expect(definition).not.toContain("ARMADRA_NODE_TOKEN=");
    // No sandbox or network override rides along.
    expect(args.join(" ")).not.toMatch(
      /network|sandbox|danger|permissions|unix_sockets/,
    );
    // Without a client there is no server.
    expect(
      codexArgs("c", undefined, true, false).some((arg) =>
        arg.startsWith("mcp_servers."),
      ),
    ).toBe(false);
  });

  it("names the model catalog file on the launch line only while it exists", () => {
    const named = codexArgs(
      "c",
      undefined,
      true,
      false,
      undefined,
      "/data/integration/codex/model-catalog.json",
    );
    const at = named.indexOf(
      'model_catalog_json="/data/integration/codex/model-catalog.json"',
    );
    expect(named[at - 1]).toBe("-c");
    expect(
      codexArgs("c", undefined, true, false).some((arg) =>
        arg.startsWith("model_catalog_json"),
      ),
    ).toBe(false);
  });

  it("gates Codex's hooks on its probed version", () => {
    prepare("codex");
    const old = canvasInjection({
      dataDir,
      agentId: "codex",
      codexVersion: "0.133.0",
    }).args;
    expect(old.some((arg) => arg.startsWith("hooks."))).toBe(false);
    expect(old).toContain("check_for_update_on_startup=false");
    expect(old).toContain("features.daemon_auto_start=false");
    expect(old.at(-1)?.startsWith("developer_instructions=")).toBe(true);
    for (const version of ["0.134.0", "0.160.1", null]) {
      expect(
        canvasInjection({
          dataDir,
          agentId: "codex",
          codexVersion: version,
        }).args.some((arg) => arg.startsWith("hooks.state=")),
        String(version),
      ).toBe(true);
    }
    expect(codexTrustsSessionHooks("0.133.9")).toBe(false);
    expect(codexTrustsSessionHooks("1.0")).toBe(true);
    expect(codexTrustsSessionHooks("garbage")).toBe(true);
    expect(codexHooksWarning("0.120.0")).toMatch(/0\.120\.0.*no hooks/);
    expect(codexHooksWarning("0.134.0")).toBeUndefined();

    // Read off the cached probe, and the launcher follows it.
    rememberProbe({
      agentId: "codex",
      launchCmd: "codex",
      version: "0.133.0",
      status: "ok",
      probedAt: new Date().toISOString(),
    });
    expect(inject("codex").args.some((arg) => arg.startsWith("hooks."))).toBe(
      false,
    );
    prepare("codex");
    expect(launcherText("codex")).not.toContain("hooks.state=");
    forgetProbes();
    prepare("codex");
    expect(launcherText("codex")).toContain("hooks.state=");
    expect(launcherText("codex")).not.toContain("--dangerously-");
  });

  it("gives OpenCode a fixed config directory and the instructions by env", () => {
    prepare("opencode");
    const layout = artifactLayout(dataDir, "opencode");
    const { args, env: vars } = inject("opencode");
    expect(args).toEqual([]);
    expect(vars).toEqual([
      ["OPENCODE_CONFIG_DIR", layout.configDir],
      [
        "OPENCODE_CONFIG_CONTENT",
        JSON.stringify({
          ...opencodeMcpConfig(hookBin),
          instructions: [layout.instructions],
        }),
      ],
    ]);
    expect(existsSync(join(layout.configDir as string, "plugins"))).toBe(true);
    expect(existsSync(layout.skill)).toBe(true);
  });

  it("gives terminal Claude the canvas MCP server beside the user's, not in ACP", () => {
    prepare("claude");
    const layout = artifactLayout(dataDir, "claude");
    expect(
      JSON.parse(readFileSync(layout.mcpConfig as string, "utf8")),
    ).toEqual({
      mcpServers: {
        armadra: { type: "stdio", command: hookBin, args: ["mcp"] },
      },
    });
    const { args } = inject("claude");
    // Added to the user's servers, never in place of them.
    expect(args).not.toContain("--strict-mcp-config");
    // `--mcp-config` takes several values: a flag follows it.
    const at = args.indexOf("--mcp-config");
    expect(args[at + 2]?.startsWith("--")).toBe(true);
    const acp = canvasInjection({ dataDir, agentId: "claude", mcp: false });
    expect(acp.args).not.toContain("--mcp-config");
  });

  it("gives terminal OpenCode the canvas MCP server and allows only its tools", () => {
    prepare("opencode");
    const content = inject("opencode").env.find(
      ([name]) => name === "OPENCODE_CONFIG_CONTENT",
    )?.[1];
    expect(JSON.parse(content as string)).toMatchObject({
      mcp: { armadra: { type: "local", command: [hookBin, "mcp"] } },
      permission: { "armadra_*": "allow" },
    });
    // No `bash` rule: it would replace the user's whole bash policy.
    expect(JSON.parse(content as string).permission).toEqual({
      "armadra_*": "allow",
    });
    // An ACP session gets the server from `session/new` instead.
    const acp = canvasInjection({ dataDir, agentId: "opencode", mcp: false });
    const acpContent = acp.env.find(
      ([name]) => name === "OPENCODE_CONFIG_CONTENT",
    )?.[1];
    expect(JSON.parse(acpContent as string)).toEqual({
      instructions: [artifactLayout(dataDir, "opencode").instructions],
    });
  });

  it("gives Pi its extension, its skill and the instructions", () => {
    prepare("pi");
    const layout = artifactLayout(dataDir, "pi");
    expect(inject("pi")).toMatchObject({
      args: [
        "--extension",
        layout.module,
        "--skill",
        layout.skillDir,
        "--append-system-prompt",
        layout.instructions,
      ],
      env: [],
    });
  });

  it("gives OMP the `=` forms and a skills overlay", () => {
    prepare("omp");
    const layout = artifactLayout(dataDir, "omp");
    expect(inject("omp")).toMatchObject({
      args: [
        `--extension=${layout.module}`,
        `--config=${layout.overlay}`,
        `--append-system-prompt=${layout.instructions}`,
      ],
      env: [],
    });
    expect(readFileSync(layout.overlay as string, "utf8")).toContain(
      "customDirectories",
    );
  });

  it("gives Copilot a plugin with hooks and skills, instructions by env", () => {
    prepare("copilot");
    const layout = artifactLayout(dataDir, "copilot");
    expect(inject("copilot")).toMatchObject({
      args: [
        "--plugin-dir",
        layout.pluginDir,
        "--additional-mcp-config",
        `@${layout.mcpConfig}`,
        "--allow-tool",
        "armadra",
      ],
      env: [["COPILOT_CUSTOM_INSTRUCTIONS_DIRS", layout.instructionsDir]],
    });
    expect(
      JSON.parse(readFileSync(layout.mcpConfig as string, "utf8")),
    ).toEqual(copilotMcpConfig(hookBin));
    // An ACP session gets the server from `session/new` instead.
    expect(
      canvasInjection({ dataDir, agentId: "copilot", mcp: false }).args,
    ).toEqual(["--plugin-dir", layout.pluginDir]);
    const manifest = JSON.parse(
      readFileSync(layout.manifest as string, "utf8"),
    ) as Record<string, string>;
    expect(manifest.hooks).toBe("hooks.json");
    expect(manifest.skills).toBe("skills/");
    const hooks = JSON.parse(
      readFileSync(layout.pluginHooks as string, "utf8"),
    ) as { version: number; hooks: Record<string, { bash: string }[]> };
    expect(hooks.version).toBe(1);
    expect(Object.keys(hooks.hooks)).toEqual([...COPILOT_HOOK_EVENTS]);
    // The blocking event stays out.
    expect(hooks.hooks.preToolUse).toBeUndefined();
    expect(readFileSync(layout.instructions as string, "utf8")).toMatch(
      /^---\napplyTo: "\*\*"\n---/,
    );
  });

  /** Measured: every CLI needs the same argv again when it resumes. */
  it("hands a resumed session exactly what a new one gets", () => {
    for (const agentId of INJECTED_AGENTS) {
      prepare(agentId);
      expect(inject(agentId, true), agentId).toEqual(inject(agentId, false));
      expect(
        inject(agentId, true).args.length + inject(agentId).env.length,
      ).toBeGreaterThan(0);
    }
  });

  it("regenerates when the revision on disk is not this one", () => {
    prepare("pi");
    const layout = artifactLayout(dataDir, "pi");
    writeFileSync(
      layout.marker,
      JSON.stringify({ revision: 1, clientBin: hookBin, writtenAt: "" }),
      "utf8",
    );
    writeFileSync(layout.module as string, "stale", "utf8");
    prepare("pi");
    expect(readFileSync(layout.module as string, "utf8")).not.toBe("stale");
  });
});

/**
 * Every name a CLI sees from us carries our own prefix, so nothing we hand a
 * CLI can be mistaken for — or collide with — another tool's entry. The CLI's
 * own fixed file names (`settings.json`, `plugin.json`, `SKILL.md`, …) and its
 * own environment variables are the only exceptions, because the CLI chose
 * them.
 */
describe("our names", () => {
  const PREFIX = /^armadra/i;
  /** File names the CLI itself fixes, or our own bookkeeping under our dir. */
  const CLI_FIXED = new Set([
    "settings.json",
    "settings-permission.json",
    "plugin.json",
    "hooks.json",
    "SKILL.md",
    "instructions.md",
    "injection.json",
    "config.json",
    "profile.json",
    "overlay.yml",
  ]);
  /** Directories the CLI fixes inside a plugin or config directory. */
  const CLI_DIRS = new Set([
    ".claude-plugin",
    ".github",
    "config",
    "hooks",
    "mod",
    "instructions",
    "plugin",
    "plugins",
    "skills",
  ]);
  /** Environment variables the CLI defines; we only fill them in. */
  const CLI_ENV = new Set([
    "OPENCODE_CONFIG_DIR",
    "OPENCODE_CONFIG_CONTENT",
    "COPILOT_CUSTOM_INSTRUCTIONS_DIRS",
  ]);

  function programOf(command: string): string {
    const first = command.startsWith('"')
      ? command.slice(1, command.indexOf('"', 1))
      : command.startsWith("& ")
        ? programOf(command.slice(2))
        : (command.split(" ")[0] ?? "");
    return first.replace(/\\/g, "/").split("/").pop() ?? "";
  }

  function commandsIn(value: unknown): string[] {
    if (Array.isArray(value)) return value.flatMap(commandsIn);
    if (typeof value !== "object" || value === null) return [];
    return Object.entries(value).flatMap(([key, inner]) =>
      ["command", "bash", "powershell"].includes(key) &&
      typeof inner === "string"
        ? [inner]
        : commandsIn(inner),
    );
  }

  it("prefixes every file, directory, plugin, skill and hook we hand a CLI", () => {
    for (const agentId of INJECTED_AGENTS) {
      prepare(agentId);
      const dir = join(dataDir, "integration", agentId);
      const walk = (at: string): string[] =>
        readdirSync(at).flatMap((name) =>
          statSync(join(at, name)).isDirectory()
            ? [join(at, name), ...walk(join(at, name))]
            : [join(at, name)],
        );
      for (const path of walk(dir)) {
        const name = path.split(/[\\/]/).pop() as string;
        const isDir = statSync(path).isDirectory();
        // `references/<topic>.md` inside our own skill directory: the skill
        // layout's names, not names we invent in the CLI's namespace.
        if (/[\\/]skills[\\/]armadra[\\/]references([\\/]|$)/.test(path))
          continue;
        if (isDir ? CLI_DIRS.has(name) : CLI_FIXED.has(name)) continue;
        expect(name, `${agentId}: ${path}`).toMatch(PREFIX);
      }

      const layout = artifactLayout(dataDir, agentId);
      const skill = readFileSync(layout.skill, "utf8");
      expect(/^name: (.+)$/m.exec(skill)?.[1], agentId).toMatch(PREFIX);
      if (layout.manifest !== undefined) {
        const manifest = JSON.parse(readFileSync(layout.manifest, "utf8")) as {
          name: string;
        };
        expect(manifest.name, agentId).toMatch(PREFIX);
      }
      for (const file of [
        layout.settings,
        layout.settingsPermission,
        layout.pluginHooks,
      ]) {
        if (file === undefined) continue;
        const commands = commandsIn(JSON.parse(readFileSync(file, "utf8")));
        expect(commands.length, file).toBeGreaterThan(0);
        for (const command of commands) {
          expect(programOf(command), command).toMatch(PREFIX);
        }
      }
      for (const module of [layout.module, layout.modModule]) {
        if (module === undefined) continue;
        expect(readFileSync(module, "utf8")).toContain(JSON.stringify(hookBin));
      }
      if (layout.modManifest !== undefined) {
        const manifest = JSON.parse(
          readFileSync(layout.modManifest, "utf8"),
        ) as { name: string };
        expect(manifest.name).toMatch(PREFIX);
      }

      const injection = inject(agentId);
      for (const [name] of injection.env) {
        if (CLI_ENV.has(name)) continue;
        expect(name, agentId).toMatch(/^ARMADRA_/);
      }
      if (agentId === "codex") {
        // The trust records name no program, only the hooks they trust.
        const hooks = injection.args.filter(
          (arg) => arg.startsWith("hooks.") && !arg.startsWith("hooks.state="),
        );
        expect(hooks.length).toBeGreaterThan(0);
        for (const arg of hooks) {
          const command = /command="([^"]+)"/.exec(arg)?.[1] ?? "";
          expect(programOf(command), arg).toMatch(PREFIX);
        }
      }
    }
  });

  it("names the MCP server and every variable a canvas node carries after us", () => {
    expect(CANVAS_MCP_NAME).toMatch(PREFIX);
    expect(MCP_SERVER_NAME).toMatch(PREFIX);
    for (const [name] of agentEnvironment("n", "claude", dataDir, "a", "b")) {
      expect(name).toMatch(/^ARMADRA_/);
    }
  });
});

describe("the launcher and the shim", () => {
  it("writes run/ and shims/ for every CLI, carrying the literal injection", () => {
    for (const agentId of INJECTED_AGENTS) {
      const report = prepare(agentId);
      expect(report.launcher, agentId).toBe(launcherPath(dataDir, agentId));
      expect(report.launcherWarning).toBeUndefined();
      expect(currentLauncher(dataDir, agentId)).toBe(report.launcher);
      const launcher = launcherText(agentId);
      if (windows) {
        // `.launch` lines are literals: no quoting at all.
        expect(readFileSync(report.launcher as string, "utf8")).toBe(
          "MZ not a program",
        );
        for (const arg of inject(agentId).args) {
          expect(launcher, agentId).toContain(`\r\narg=${arg}\r\n`);
        }
        for (const [name, value] of inject(agentId).env) {
          expect(launcher).toContain(`\r\nenv=${name}=${value}\r\n`);
        }
        // The shim is only written for a CLI found on `PATH` (§5.4).
        continue;
      }
      for (const arg of inject(agentId).args) {
        expect(launcher, agentId).toContain(arg.replace(/'/g, "'\\''"));
      }
      for (const [name] of inject(agentId).env) {
        expect(launcher).toContain(`export ${name}`);
      }
      expect(statSync(report.launcher as string).mode & 0o777).toBe(0o755);
      expect(readFileSync(shimPath(dataDir, agentId), "utf8")).toContain(
        `${agentId} "$@"`,
      );
    }
    expect(readLauncherMarker(dataDir)).toMatchObject({
      revision: INTEGRATION_REVISION,
      clientBin: hookBin,
      platform: process.platform,
    });
  });

  it("rewrites nothing when nothing changed", () => {
    prepare("claude");
    const marker = readFileSync(
      join(dataDir, "integration", "launcher.json"),
      "utf8",
    );
    expect(prepare("claude").written).toEqual([]);
    expect(
      readFileSync(join(dataDir, "integration", "launcher.json"), "utf8"),
    ).toBe(marker);
  });

  // Windows only: elsewhere the launcher is a script and needs no program.
  it.runIf(windows)(
    "writes no launcher on Windows without armadra-launch.exe (§5.3)",
    () => {
      prepare("claude");
      expect(currentLauncher(dataDir, "claude")).toBeDefined();
      const report = prepareInjection("claude", {
        dataDir,
        env,
        launchExe: "",
      });
      expect(report.launcher).toBeUndefined();
      expect(report.launcherWarning).toMatch(/armadra-launch\.exe/);
      expect(readLauncherMarker(dataDir)?.warning).toMatch(/armadra-launch/);
      // The run\ left from before is not trusted: the line goes bare.
      expect(currentLauncher(dataDir, "claude")).toBeUndefined();
      const fresh = join(dirname(dataDir), "fresh");
      prepareInjection("pi", {
        dataDir: fresh,
        env: { ...env, ARMADRA_LAUNCH_EXE: join(fresh, "missing.exe") },
      });
      expect(existsSync(launcherPath(fresh, "pi"))).toBe(false);
      expect(currentLauncher(fresh, "pi")).toBeUndefined();
    },
  );

  it("is not trusted when written by another revision", () => {
    prepare("pi");
    writeFileSync(
      join(dataDir, "integration", "launcher.json"),
      JSON.stringify({
        revision: 1,
        clientBin: hookBin,
        platform: process.platform,
        writtenAt: "",
      }),
      "utf8",
    );
    expect(currentLauncher(dataDir, "pi")).toBeUndefined();
    expect(currentLauncher(dataDir, "custom:x")).toBeUndefined();
  });

  it("is removed with the artifacts", () => {
    prepare("claude");
    removeInjection("claude", { dataDir, env });
    expect(existsSync(launcherPath(dataDir, "claude"))).toBe(false);
    expect(existsSync(shimPath(dataDir, "claude"))).toBe(false);
    expect(existsSync(artifactLayout(dataDir, "claude").dir)).toBe(false);
  });
});

describe("nothing outside the data directory", () => {
  it("leaves Codex's config.toml alone, with global writes on", () => {
    for (const agentId of INJECTED_AGENTS) prepare(agentId);
    expect(existsSync(codexHome)).toBe(false);
    mkdirSync(codexHome, { recursive: true });
    const mine = '# mine\nmodel = "gpt-5"\n';
    writeFileSync(codexConfigPath(codexHome), mine, "utf8");
    prepareInjection("codex", { dataDir, env, force: true });
    removeInjection("codex", { dataDir, env });
    expect(readFileSync(codexConfigPath(codexHome), "utf8")).toBe(mine);
    expect(readdirSync(codexHome)).toEqual(["config.toml"]);
  });
});

describe("ama's injection (coordinator-agent §2.4)", () => {
  it("is one --profile argument naming paths only, and no key file", () => {
    const host = join(dirname(hookBin), "ama-armadra.cjs");
    writeFileSync(host, "module.exports = {};\n", "utf8");
    const report = prepareInjection("ama", {
      dataDir,
      env: { ...env, ARMADRA_AMA_HOST: host },
    });
    const layout = artifactLayout(dataDir, "ama");
    expect(inject("ama")).toEqual({
      args: ["--profile", layout.profile],
      env: [],
    });
    const profile = JSON.parse(readFileSync(layout.profile as string, "utf8"));
    expect(profile).toEqual({
      version: 1,
      host,
      instructions: [layout.instructions],
      skillDirs: [join(dataDir, "integration", "ama", "skills")],
      config: layout.config,
      sessionDir: join(dataDir, "ama", "sessions"),
    });
    expect(JSON.parse(readFileSync(layout.config as string, "utf8"))).toEqual({
      version: 1,
      permission: { mode: "default" },
      compaction: { enabled: true },
      tools: { default: ["+task", "+grep", "+glob"] },
    });
    expect(existsSync(layout.skill)).toBe(true);
    expect(readFileSync(layout.instructions as string, "utf8")).not.toBe("");
    // The key file is the launch path's, never an artifact.
    // The launcher exchanges ama's keys on the hook surface; the names it may
    // set are ama's own, and no value is in it.
    if (!windows) {
      const launcher = launcherText("ama");
      expect(launcher).toContain(hookBin);
      expect(launcher).toContain(" credential --ama)");
      expect(launcher).toContain("AMA_API_KEY_DEEPSEEK)");
    }
    // No key file at all: the keys reach ama on its process environment.
    expect(profile.authFile).toBeUndefined();
    expect(existsSync(join(layout.dir, "auth.json"))).toBe(false);
    expect(report.written.some((path) => path.endsWith("auth.json"))).toBe(
      false,
    );
    const marker = readFileSync(layout.marker, "utf8");
    expect(marker).not.toContain("auth.json");

    // Deterministic: a forced regeneration writes nothing.
    const again = prepareInjection("ama", {
      dataDir,
      env: { ...env, ARMADRA_AMA_HOST: host },
      force: true,
    });
    expect(again.written).toEqual([]);
  });

  it("rewrites the profile when the adapter moved, and names none without one", () => {
    const first = join(dirname(hookBin), "first.cjs");
    const second = join(dirname(hookBin), "second.cjs");
    writeFileSync(first, "", "utf8");
    writeFileSync(second, "", "utf8");
    prepareInjection("ama", {
      dataDir,
      env: { ...env, ARMADRA_AMA_HOST: first },
    });
    const layout = artifactLayout(dataDir, "ama");
    const moved = prepareInjection("ama", {
      dataDir,
      env: { ...env, ARMADRA_AMA_HOST: second },
    });
    expect(moved.written).toContain(layout.profile);
    expect(
      JSON.parse(readFileSync(layout.profile as string, "utf8")).host,
    ).toBe(second);
    // An override that is not a file is "none": the profile names no host and
    // ama starts without the canvas tools rather than on a missing module.
    prepareInjection("ama", {
      dataDir,
      env: { ...env, ARMADRA_AMA_HOST: join(dirname(hookBin), "missing.cjs") },
    });
    expect(
      JSON.parse(readFileSync(layout.profile as string, "utf8")).host,
    ).toBeUndefined();
  });
});

describe("Claude's mod (contract §57)", () => {
  function modArgs(layout: ReturnType<typeof artifactLayout>) {
    return [
      "--settings",
      layout.settingsPermission,
      "--mcp-config",
      layout.mcpConfig,
      "--plugin-dir",
      layout.pluginDir,
      "--plugin-dir",
      layout.modDir,
      "--append-system-prompt-file",
      layout.instructions,
    ];
  }

  it("writes the mod and the PermissionRequest-only settings beside the plugin", () => {
    prepare("claude");
    const layout = artifactLayout(dataDir, "claude");
    expect(layout.modDir).toBe(join(dataDir, "integration", "claude", "mod"));
    expect(layout.modManifest).toBe(
      join(layout.modDir as string, ".claude-plugin", "plugin.json"),
    );
    expect(layout.modHooks).toBe(
      join(layout.modDir as string, "hooks", "hooks.json"),
    );
    expect(layout.modModule).toBe(
      join(layout.modDir as string, "hooks", "armadra.ts"),
    );
    const permission = JSON.parse(
      readFileSync(layout.settingsPermission as string, "utf8"),
    ) as { hooks: Record<string, { hooks: { command: string }[] }[]> };
    expect(Object.keys(permission.hooks)).toEqual(["PermissionRequest"]);
    expect(
      (permission as unknown as { permissions: { allow: string[] } })
        .permissions.allow,
    ).toEqual([...claudeAllowRules(hookBin), "mcp__armadra"]);
    expect(permission.hooks.PermissionRequest?.[0]?.hooks[0]?.command).toBe(
      `${hookBin} claude`,
    );
    expect(
      JSON.parse(readFileSync(layout.modManifest as string, "utf8")),
    ).toMatchObject({ name: "armadra-mod" });
    expect(JSON.parse(readFileSync(layout.modHooks as string, "utf8"))).toEqual(
      { modules: ["./armadra.ts"] },
    );
    // The skill plugin is untouched: an older Claude that cannot read
    // `modules` must not lose the skill with it.
    expect(existsSync(join(layout.pluginDir as string, "hooks"))).toBe(false);
  });

  it("gates on the probed version: at or above the minimum, never when unknown", () => {
    expect(CLAUDE_MODS_MIN).toBe("2.1.293");
    // The one place the release side reads it: tools/release/compatibility.json.
    const compatibility = JSON.parse(
      readFileSync(
        join(__dirname, "../../../../../../tools/release/compatibility.json"),
        "utf8",
      ),
    ) as { claudeMods: { minVersion: string } };
    expect(compatibility.claudeMods.minVersion).toBe(CLAUDE_MODS_MIN);
    expect(claudeLoadsMods("2.1.293")).toBe(true);
    expect(claudeLoadsMods("2.1.296 (Claude Code)")).toBe(true);
    expect(claudeLoadsMods("2.2.0")).toBe(true);
    expect(claudeLoadsMods("2.1.292")).toBe(false);
    expect(claudeLoadsMods("2.1.287")).toBe(false);
    expect(claudeLoadsMods(null)).toBe(false);
    expect(claudeLoadsMods(undefined)).toBe(false);
    expect(claudeLoadsMods("garbage")).toBe(false);
    expect(claudeModsGate("2.1.300", { windows: true })).toEqual({
      enabled: false,
      reason: "windows_launcher",
    });
    expect(claudeModsGate("2.1.300", { windows: false, remote: true })).toEqual(
      { enabled: false, reason: "remote_unprobed" },
    );
    expect(claudeModsGate(null, { windows: false }).reason).toBe(
      "version_unknown",
    );
    expect(claudeModsGate("2.1.200", { windows: false }).reason).toBe(
      "version_below_min",
    );

    prepare("claude");
    const layout = artifactLayout(dataDir, "claude");
    const plain = [
      "--settings",
      layout.settings,
      "--mcp-config",
      layout.mcpConfig,
      "--plugin-dir",
      layout.pluginDir,
      "--append-system-prompt-file",
      layout.instructions,
    ];
    for (const version of ["2.1.292", null]) {
      const injection = canvasInjection({
        dataDir,
        agentId: "claude",
        claudeVersion: version,
      });
      expect(injection.args, String(version)).toEqual(plain);
      expect(injection.fallback).toBeUndefined();
    }
    const on = canvasInjection({
      dataDir,
      agentId: "claude",
      claudeVersion: "2.1.293",
    });
    if (windows) {
      expect(on.args).toEqual(plain);
      return;
    }
    expect(on.args).toEqual(modArgs(layout));
    expect(on.fallback).toEqual({
      whenEnvAny: [
        "CLAUDE_CODE_SAFE_MODE",
        "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC",
      ],
      args: plain,
    });
  });

  it.skipIf(windows)(
    "follows the cached probe into run/claude, with the environment fallback",
    () => {
      prepare("claude");
      const layout = artifactLayout(dataDir, "claude");
      expect(launcherText("claude")).not.toContain("settings-permission.json");
      rememberProbe({
        agentId: "claude",
        launchCmd: "claude",
        version: "2.1.293",
        status: "ok",
        probedAt: new Date().toISOString(),
      });
      expect(inject("claude").args).toEqual(modArgs(layout));
      prepare("claude");
      const text = launcherText("claude");
      expect(text).toContain(
        'if [ -n "${CLAUDE_CODE_SAFE_MODE:-}" ] || [ -n "${CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:-}" ]; then',
      );
      const lines = text.split("\n");
      const fallback = lines.findIndex((line) =>
        line.startsWith('if [ -n "${CLAUDE_CODE_SAFE_MODE'),
      );
      expect(lines[fallback + 1]).toContain(
        `--settings ${posixQuote(layout.settings as string)} `,
      );
      expect(lines[fallback + 1]).not.toContain(layout.modDir);
      expect(lines.at(-2)).toContain(
        `--settings ${posixQuote(layout.settingsPermission as string)} `,
      );
      expect(lines.at(-2)).toContain(
        `--plugin-dir ${posixQuote(layout.modDir as string)} `,
      );
      forgetProbes();
      prepare("claude");
      expect(launcherText("claude")).not.toContain("CLAUDE_CODE_SAFE_MODE");
    },
  );

  it("is rewritten when a mod file goes missing, and lists none of Claude's own files", () => {
    prepare("claude");
    const layout = artifactLayout(dataDir, "claude");
    const module = readFileSync(layout.modModule as string, "utf8");
    rmSync(layout.modModule as string);
    const report = prepare("claude");
    expect(report.written).toContain(layout.modModule);
    expect(readFileSync(layout.modModule as string, "utf8")).toBe(module);
    // The state contract beside it (contract §58.2) is ours too, and named so.
    expect(layout.modTypes).toBe(
      join(layout.modDir as string, "hooks", "armadra-state.d.ts"),
    );
    rmSync(layout.modTypes as string);
    expect(prepare("claude").written).toEqual([layout.modTypes]);
    // Claude 2.1.287–2.1.294 writes these into the folder; a launch neither
    // reads nor removes them.
    const types = join(layout.modDir as string, ".claude-plugin", "types");
    mkdirSync(types, { recursive: true });
    writeFileSync(join(types, "index.d.ts"), "// mcp tools\n");
    expect(
      prepareInjection("claude", { dataDir, env, force: true }).written,
    ).toEqual([]);
    expect(existsSync(types)).toBe(true);
    expect(
      Object.values(layout).some((path) => String(path).includes("types")),
    ).toBe(false);
  });
});

describe("the Bash rules a canvas Claude runs armadra-hook under", () => {
  it("allows the three verb families by name and by path, nothing else", () => {
    expect(claudeAllowRules("/opt/armadra/bin/armadra-hook")).toEqual([
      "Bash(armadra-hook canvas:*)",
      "Bash(/opt/armadra/bin/armadra-hook canvas:*)",
      "Bash(armadra-hook context:*)",
      "Bash(/opt/armadra/bin/armadra-hook context:*)",
      "Bash(armadra-hook browser:*)",
      "Bash(/opt/armadra/bin/armadra-hook browser:*)",
    ]);
    for (const rule of claudeAllowRules("/x/armadra-hook")) {
      expect(rule).not.toMatch(/ (hook|mcp|launch)\b/);
    }
  });

  it("quotes a path with a space the way the shell line has it", () => {
    const rules = claudeAllowRules("/Users/a/Application Support/armadra-hook");
    expect(rules).toContain(
      'Bash("/Users/a/Application Support/armadra-hook" canvas:*)',
    );
  });

  it("does not repeat the bare name when the client is found on PATH", () => {
    expect(claudeAllowRules("armadra-hook")).toEqual([
      "Bash(armadra-hook canvas:*)",
      "Bash(armadra-hook context:*)",
      "Bash(armadra-hook browser:*)",
    ]);
  });
});
