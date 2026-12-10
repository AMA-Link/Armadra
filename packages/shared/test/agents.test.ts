import { describe, expect, it } from "vitest";
import {
  AGENT_IDS,
  AGENT_LIST,
  AGENT_REGISTRY,
  CLAUDE_HOOK_EVENTS,
  HOOK_CLIENT_REVISION,
  HOOK_EVENTS,
  NON_INJECTED_AGENT_IDS,
  PERMISSION_MODES,
  assembleLaunchArgv,
  assembleLaunchCommand,
  collapsePrompt,
  customAgentSchema,
  defaultAgentRole,
  hookEventsFor,
  inheritedAgentCapabilities,
  isAgentId,
  roleFlags,
  shellQuote,
  terminalAgentSchema,
} from "../src/index.js";

describe("agent registry", () => {
  it("custom capabilities can only narrow a real base adapter", () => {
    expect(() => assembleLaunchCommand({ agentId: "custom:missing" })).toThrow(
      /Unknown agent/,
    );
    const custom = customAgentSchema.parse({
      id: "custom:narrow",
      label: "Narrow",
      launchCmd: "wrapper",
      baseAgent: "claude",
      disabledCapabilities: ["resume", "usage"],
    });
    expect(inheritedAgentCapabilities(custom)).not.toContain("resume");
    expect(inheritedAgentCapabilities(custom)).not.toContain("usage");
    expect(inheritedAgentCapabilities(custom)).toContain("hooks");
    expect(() =>
      assembleLaunchCommand({
        agentId: custom.id,
        custom,
        resume: "provider-session",
      }),
    ).toThrow(/resume is disabled/);
    expect(
      assembleLaunchCommand({ agentId: custom.id, custom, prompt: "hello" })
        .command,
    ).toContain("hello");
    expect(
      customAgentSchema.safeParse({
        ...custom,
        disabledCapabilities: ["invented"],
      }).success,
    ).toBe(false);
    expect(
      customAgentSchema.safeParse({ ...custom, baseAgent: "invented" }).success,
    ).toBe(false);
    // A base adapter that has the capability keeps it; disabling is the only
    // direction a custom entry may move it.
    expect(
      inheritedAgentCapabilities({
        baseAgent: "codex",
        disabledCapabilities: [],
      }),
    ).toContain("subagent");
    expect(
      inheritedAgentCapabilities({
        baseAgent: "codex",
        disabledCapabilities: ["subagent"],
      }),
    ).not.toContain("subagent");
    // …and one the base adapter never declared stays absent either way.
    expect(
      inheritedAgentCapabilities({
        baseAgent: "codex",
        disabledCapabilities: [],
      }),
    ).not.toContain("nativeRecurrence");
  });
  it("covers every built-in CLI with a full permission table", () => {
    // The list itself is the registry's own; what is asserted is that the
    // table and the list say the same thing and each row is whole.
    expect(AGENT_LIST.map((agent) => agent.id)).toEqual([...AGENT_IDS]);
    expect(Object.keys(AGENT_REGISTRY).sort()).toEqual([...AGENT_IDS].sort());
    expect(AGENT_LIST).toHaveLength(AGENT_IDS.length);
    for (const agent of AGENT_LIST) {
      expect(agent.launchCmd.length).toBeGreaterThan(0);
      expect(agent.color).toMatch(/^#[0-9a-f]{6}$/);
      expect(agent.expectedProcess.length).toBeGreaterThan(0);
      // The context link and the browser verb ride the status source's
      // channel: every agent that has one (`hooks`) declares both. A built-in
      // without a status source has neither.
      if (agent.capabilities.includes("hooks")) {
        expect(agent.capabilities).toContain("contextLink");
        expect(agent.capabilities).toContain("browser");
      }
      for (const mode of PERMISSION_MODES) {
        expect(Array.isArray(agent.permissionFlag[mode])).toBe(true);
      }
    }
    expect(AGENT_REGISTRY.opencode.promptFlag).toBeDefined();
    expect(AGENT_REGISTRY.claude.sessionIdFlag).toBe("--session-id");
  });

  // #997: agy is the first built-in without a status
  // source or an injection; its terminal state is OSC 7501 and nothing else.
  it("registers Antigravity as a display-only terminal agent", () => {
    const agy = AGENT_REGISTRY.agy;
    expect(agy).toMatchObject({
      id: "agy",
      label: "Antigravity",
      mark: "AG",
      launchCmd: "agy",
      promptMode: "flag-prompt",
      promptFlag: "--prompt-interactive",
      modelFlag: "--model",
      exitCommand: "/exit",
      expectedProcess: ["agy"],
    });
    // No hook, resume or usage; links and the browser verb ride ACP's MCP.
    expect([...agy.capabilities].sort()).toEqual(
      ["browser", "contextLink", "supportsModelSelection"].sort(),
    );
    expect(agy.capabilities).not.toContain("hooks");
    expect(agy.capabilities).not.toContain("resume");
    // No session id to pre-mint, and nothing to resume a terminal with.
    expect(agy.sessionIdFlag).toBeUndefined();
    expect(agy.resume).toBeUndefined();
    expect(agy.roleFlag).toBeUndefined();
    expect(agy.permissionFlag).toEqual({
      default: [],
      "auto-edit": ["--mode", "accept-edits"],
      "full-auto": ["--dangerously-skip-permissions"],
      plan: ["--mode", "plan"],
    });
    expect(HOOK_EVENTS.agy).toEqual([]);
    expect(NON_INJECTED_AGENT_IDS).toContain("agy");
    expect(
      assembleLaunchArgv({
        agentId: "agy",
        permissionMode: "plan",
        model: "gemini-4-neon-high",
        prompt: "review this",
        // A resume id is dropped, not turned into a flag agy would ignore.
        resume: "11111111-2222-3333-4444-555555555555",
      }),
    ).toEqual({
      program: "agy",
      args: [
        "--mode",
        "plan",
        "--model",
        "gemini-4-neon-high",
        "--prompt-interactive",
        "review this",
      ],
    });
  });

  // coordinator-agent.md §2.2: every permission mode has a real flag, there
  // is no `subagent`, and the process gate accepts the bundled runner the
  // launcher execs into.
  it("registers Armadra's own agent with a flag for every mode", () => {
    const ama = AGENT_REGISTRY.ama;
    expect(ama.launchCmd).toBe("ama");
    expect(ama.color).toBe("#2f6fed");
    for (const mode of PERMISSION_MODES.filter((one) => one !== "default")) {
      expect(ama.permissionFlag[mode]).toEqual(["--permission-mode", mode]);
    }
    expect(ama.capabilities).not.toContain("subagent");
    expect(ama.capabilities).toContain("usage");
    expect(ama.expectedProcess).toEqual(
      expect.arrayContaining(["ama", "ama.cjs", "Electron"]),
    );
    expect(
      assembleLaunchCommand({
        agentId: "ama",
        permissionMode: "plan",
        prompt: "hi",
      }),
    ).toEqual({ command: "ama --permission-mode plan hi" });
  });

  // docs/design/coordinator-agent.md §4: a coordinator dispatches and runs
  // nothing itself — ama's own preset enforces it.
  it("starts an ama coordinator with ama's coordinator preset", () => {
    expect(defaultAgentRole("ama")).toBe("coordinator");
    expect(roleFlags("ama", "coordinator")).toEqual([
      "--tools-preset",
      "coordinator",
    ]);
    expect(
      assembleLaunchCommand({
        agentId: "ama",
        permissionMode: "auto-edit",
        model: "m",
        role: "coordinator",
        prompt: "hi",
      }),
    ).toEqual({
      command:
        "ama --permission-mode auto-edit --model m --tools-preset coordinator hi",
    });
    expect(
      assembleLaunchArgv({ agentId: "ama", resume: "s1", role: "coordinator" })
        .args,
    ).toEqual(["--resume", "s1", "--tools-preset", "coordinator"]);
  });

  it("gives other CLIs no role and no role argv", () => {
    for (const id of AGENT_IDS.filter((one) => one !== "ama")) {
      expect(defaultAgentRole(id)).toBeUndefined();
      expect(roleFlags(id, "coordinator")).toEqual([]);
      expect(
        assembleLaunchArgv({ agentId: id, role: "coordinator" }).args,
      ).toEqual(assembleLaunchArgv({ agentId: id }).args);
    }
    expect(roleFlags("ama", undefined)).toEqual([]);
  });

  it("keeps the role on the node only as a known value", () => {
    expect(
      terminalAgentSchema.parse({ id: "ama", role: "coordinator" }).role,
    ).toBe("coordinator");
    expect(
      terminalAgentSchema.safeParse({ id: "ama", role: "worker" }).success,
    ).toBe(false);
  });

  it("recognises built-in ids only", () => {
    expect(isAgentId("claude")).toBe(true);
    expect(isAgentId("custom:abc")).toBe(false);
    expect(isAgentId(42)).toBe(false);
  });

  it("validates custom agents", () => {
    const parsed = customAgentSchema.parse({
      id: "custom:my-cli",
      label: "My CLI",
      launchCmd: "my-cli",
    });
    expect(parsed.baseAgent).toBe("claude");
    expect(
      customAgentSchema.safeParse({ id: "my-cli", label: "x", launchCmd: "y" })
        .success,
    ).toBe(false);
  });
});

describe("hook events", () => {
  it("lists every provider's event names exactly once", () => {
    expect(HOOK_CLIENT_REVISION).toBe(5);
    for (const id of AGENT_IDS) {
      const events = hookEventsFor(id);
      expect(events.length > 0).toBe(
        AGENT_REGISTRY[id].capabilities.includes("hooks"),
      );
      expect(new Set(events).size).toBe(events.length);
      expect(HOOK_EVENTS[id]).toBe(events);
    }
    expect(CLAUDE_HOOK_EVENTS).toContain("PermissionRequest");
    expect(CLAUDE_HOOK_EVENTS).toContain("SubagentStop");
    expect(HOOK_EVENTS.opencode).toContain("session.idle");
    // Codex has no Notification event; the installer skipped it on every run.
    expect(HOOK_EVENTS.codex).not.toContain("Notification");
  });

  // Pi documents `agent_settled` as the event a status integration should use,
  // and it is the only one of Pi's that says the CLI is idle rather than
  // between two of its own steps. Without it the idle gate has nothing to read
  // and handoff delivery stays refused.
  it("subscribes the events each new adapter's state actually comes from", () => {
    expect(HOOK_EVENTS.pi).toContain("agent_settled");
    expect(HOOK_EVENTS.omp).toContain("agent_settled");
    // OMP is a fork with its own settle and compaction events, so its list is
    // not Pi's: 18.1.8 emits `session_stop` where Pi emits `agent_settled`,
    // and losing it would leave that CLI with no idle evidence at all.
    expect(HOOK_EVENTS.omp).toContain("session_stop");
    expect(HOOK_EVENTS.pi).not.toContain("session_stop");
    expect(HOOK_EVENTS.omp).toContain("auto_compaction_end");
    expect(HOOK_EVENTS.pi).not.toContain("auto_compaction_end");
    expect(HOOK_EVENTS.copilot).toContain("agentStop");
    // ama reports in Pi's vocabulary plus its own two approval events, and
    // the end of a canvas runner's round (host-api 1.1).
    for (const event of HOOK_EVENTS.pi) {
      expect(HOOK_EVENTS.ama).toContain(event);
    }
    expect(HOOK_EVENTS.ama).toContain("tool_approval_requested");
    expect(HOOK_EVENTS.ama).toContain("tool_approval_resolved");
    expect(HOOK_EVENTS.ama).toContain("runner_done");
    expect(HOOK_EVENTS.pi).not.toContain("runner_done");
  });

  // Copilot reads a non-zero exit or a crash on `preToolUse` as a denial. A
  // missing binary or a moved path would then refuse every tool call, on a
  // channel whose whole contract is that it fails open.
  it("never subscribes Copilot's one blocking event", () => {
    expect(HOOK_EVENTS.copilot).not.toContain("preToolUse");
  });
});

describe("assembleLaunchCommand", () => {
  it("puts the prompt on argv for claude and codex", () => {
    expect(
      assembleLaunchCommand({ agentId: "claude", prompt: "fix the build" }),
    ).toEqual({ command: "claude 'fix the build'" });
    expect(
      assembleLaunchCommand({ agentId: "codex", prompt: "hello" }),
    ).toEqual({ command: "codex hello" });
  });

  it("uses OpenCode’s supported interactive prompt flag", () => {
    expect(
      assembleLaunchCommand({ agentId: "opencode", prompt: "run the tests" }),
    ).toEqual({ command: "opencode --prompt 'run the tests'" });
  });

  it("orders permission mode, model and session id before the prompt", () => {
    expect(
      assembleLaunchCommand({
        agentId: "claude",
        permissionMode: "plan",
        model: "opus",
        sessionId: "019ff7d1-5c48-7d75-a0ed-64b52f44e214",
        prompt: "go",
      }).command,
    ).toBe(
      "claude --permission-mode plan --model opus --session-id 019ff7d1-5c48-7d75-a0ed-64b52f44e214 go",
    );
    expect(
      assembleLaunchCommand({ agentId: "claude", permissionMode: "full-auto" })
        .command,
    ).toBe("claude --dangerously-skip-permissions");
    expect(
      assembleLaunchCommand({ agentId: "codex", permissionMode: "auto-edit" })
        .command,
    ).toBe("codex --full-auto");
  });

  it("ignores a session id flag the CLI does not have", () => {
    expect(
      assembleLaunchCommand({ agentId: "opencode", sessionId: "abc" }).command,
    ).toBe("opencode");
  });

  it("honours a program override and quotes it", () => {
    expect(
      assembleLaunchCommand({
        agentId: "custom:mine",
        baseAgent: "claude",
        programOverride: "/opt/my tools/claude",
        prompt: "hi",
      }).command,
    ).toBe("'/opt/my tools/claude' hi");
  });

  it("collapses a multi-line prompt into one shell-safe line", () => {
    const { command } = assembleLaunchCommand({
      agentId: "claude",
      prompt: "line one\nline two\ttabbed\r\n  spaced  ",
    });
    expect(command).toBe("claude 'line one line two tabbed spaced'");
    expect(command).not.toContain("\n");
  });

  it("escapes single quotes the POSIX way", () => {
    expect(shellQuote("it's")).toBe(`'it'\\''s'`);
    expect(shellQuote("plain-value_1.2/3")).toBe("plain-value_1.2/3");
    expect(shellQuote("")).toBe("''");
    expect(
      assembleLaunchCommand({ agentId: "claude", prompt: "don't `rm -rf /`" })
        .command,
    ).toBe(`claude 'don'\\''t \`rm -rf /\`'`);
    expect(collapsePrompt("a\u0000b")).toBe("a b");
  });

  it("rejects unknown agents", () => {
    expect(() => assembleLaunchCommand({ agentId: "nope" })).toThrow(
      /Unknown agent id/,
    );
  });
});

describe("resuming a conversation", () => {
  it("puts codex's resume verb ahead of every flag", () => {
    // `codex resume <id> --sandbox read-only` parses; a subcommand after a
    // flag does not, which is why resume is emitted first.
    const { command } = assembleLaunchCommand({
      agentId: "codex",
      resume: "019edf45-4c81-7d30-a950-9d7a7cc853c7",
      permissionMode: "plan",
      model: "gpt-5",
    });
    expect(command).toBe(
      "codex resume 019edf45-4c81-7d30-a950-9d7a7cc853c7 --sandbox read-only --model gpt-5",
    );
  });

  it("uses --resume for claude and copilot", () => {
    expect(
      assembleLaunchCommand({ agentId: "claude", resume: "abc-123" }).command,
    ).toBe("claude --resume abc-123");
    expect(
      assembleLaunchCommand({
        agentId: "copilot",
        resume: "abc-123",
        prompt: "carry on",
      }).command,
    ).toBe("copilot --resume abc-123 --interactive 'carry on'");
  });

  it("resumes OpenCode via its session flag", () => {
    expect(
      assembleLaunchCommand({
        agentId: "opencode",
        resume: "abc-123",
        prompt: "hello",
      }),
    ).toEqual({
      command: "opencode --session abc-123 --prompt hello",
    });
  });

  it("advertises resume exactly where the launch line supports it", () => {
    for (const agent of AGENT_LIST) {
      expect(agent.capabilities.includes("resume")).toBe(
        agent.resume !== undefined,
      );
    }
  });

  it("wins over a pre-minted session id and survives quoting", () => {
    // `--session-id` mints a new session; claude rejects the pair outright.
    const { command } = assembleLaunchCommand({
      agentId: "claude",
      resume: "abc 123",
      sessionId: "should-not-appear",
    });
    expect(command).toBe("claude --resume 'abc 123'");
    expect(command).not.toContain("--session-id");
  });

  it("ignores a blank resume id", () => {
    expect(
      assembleLaunchCommand({ agentId: "claude", resume: "   " }).command,
    ).toBe("claude");
  });

  it("resumes through a custom agent's base adapter", () => {
    expect(
      assembleLaunchCommand({
        agentId: "custom:mine",
        baseAgent: "codex",
        programOverride: "/opt/bin/mycodex",
        resume: "abc-123",
      }).command,
    ).toBe("/opt/bin/mycodex resume abc-123");
  });
});

describe("自定义 Agent", () => {
  const echo = customAgentSchema.parse({
    id: "custom:echo",
    label: "Echo",
    launchCmd: "/bin/echo",
    args: ["hello", "two words"],
    baseAgent: "claude",
    env: { API_KEY: "k" },
  });

  it("fills in the defaults and refuses the reserved env names", () => {
    expect(echo.color).toBe("#a78bfa");
    expect(echo.baseAgent).toBe("claude");
    expect(
      customAgentSchema.safeParse({ id: "nope", label: "x", launchCmd: "x" })
        .success,
    ).toBe(false);
    // `ARMADRA_*` belongs to the hook client; a custom agent may not set it.
    for (const key of ["ARMADRA_NODE_ID", "lower", "9LIVES", "HAS-DASH"]) {
      expect(
        customAgentSchema.safeParse({ ...echo, env: { [key]: "v" } }).success,
      ).toBe(false);
    }
  });

  it("launches the custom program with its own args before the prompt", () => {
    const { command } = assembleLaunchCommand({
      agentId: "custom:echo",
      custom: echo,
      permissionMode: "plan",
      prompt: "go",
    });
    // Base agent flags, then the entry's argv, then the prompt.
    expect(command).toBe(
      "/bin/echo --permission-mode plan hello 'two words' go",
    );
  });

  it("takes the prompt mode and the flags from the base agent", () => {
    const copilot = { ...echo, baseAgent: "copilot" as const };
    expect(
      assembleLaunchCommand({
        agentId: "custom:echo",
        custom: copilot,
        prompt: "go",
      }).command,
    ).toContain("--interactive go");

    const opencode = { ...echo, baseAgent: "opencode" as const, args: [] };
    const launch = assembleLaunchCommand({
      agentId: "custom:echo",
      custom: opencode,
      prompt: "go",
    });
    expect(launch.command).toBe("/bin/echo --prompt go");
    expect(launch.stdinPrompt).toBeUndefined();
  });

  it("never puts the environment on the launch line", () => {
    // The runtime merges `env` into the PTY; a `VAR=value` prefix here would
    // land in the user's shell history.
    const { command } = assembleLaunchCommand({
      agentId: "custom:echo",
      custom: echo,
    });
    expect(command).not.toContain("API_KEY");
  });

  it("still honours a launch-command override", () => {
    const { command } = assembleLaunchCommand({
      agentId: "custom:echo",
      custom: echo,
      programOverride: "/opt/wrapper",
    });
    expect(command).toBe("/opt/wrapper hello 'two words'");
  });
});

describe("additional interactive CLIs", () => {
  it("uses real provider resume and prompt flags without noninteractive switches", () => {
    expect(
      assembleLaunchCommand({
        agentId: "pi",
        resume: "session.jsonl",
        prompt: "review",
      }).command,
    ).toBe("pi --session session.jsonl review");
    expect(
      assembleLaunchCommand({
        agentId: "omp",
        resume: "123",
        model: "opus",
        permissionMode: "auto-edit",
      }).command,
    ).toBe("omp --resume 123 --approval-mode write --model opus");
    expect(
      assembleLaunchCommand({
        agentId: "copilot",
        resume: "123",
        prompt: "review",
        permissionMode: "plan",
      }).command,
    ).toBe("copilot --resume 123 --plan --interactive review");
  });
  it("honors an explicit custom stdin prompt mode", () => {
    const custom = customAgentSchema.parse({
      id: "custom:local",
      label: "Local",
      launchCmd: "local-cli",
      baseAgent: "pi",
      promptMode: "stdin-after-start",
    });
    expect(
      assembleLaunchCommand({ agentId: custom.id, custom, prompt: "hello" }),
    ).toEqual({ command: "local-cli", stdinPrompt: "hello" });
  });
});

describe("unsupported permission modes", () => {
  it("never silently starts an unrestricted Pi/OMP/OpenCode session when plan was requested", () => {
    for (const agentId of ["pi", "omp", "opencode"]) {
      expect(() =>
        assembleLaunchCommand({ agentId, permissionMode: "plan" }),
      ).toThrow(/does not support permission mode/);
    }
  });
});

describe("assembleLaunchArgv", () => {
  it("returns the values a CLI receives, not the shell text around them", () => {
    const argv = assembleLaunchArgv({
      agentId: "claude",
      permissionMode: "plan",
      model: "sonnet",
    });
    expect(argv.program).toBe("claude");
    // Nothing here is quoted: quoting belongs to writing into a shell, and a
    // frozen plan that stored quotes would pass them to the CLI verbatim.
    expect(argv.args.some((arg) => arg.includes("'"))).toBe(false);
    expect(argv.args).toContain("sonnet");
  });

  it("agrees with the shell line it is quoted into", () => {
    const input = {
      agentId: "claude",
      permissionMode: "auto-edit" as const,
      model: "a model",
    };
    const argv = assembleLaunchArgv(input);
    expect(assembleLaunchCommand(input).command).toBe(
      [argv.program, ...argv.args]
        .map((part) =>
          /^[A-Za-z0-9_@%+=:,./-]+$/.test(part) ? part : `'${part}'`,
        )
        .join(" "),
    );
  });

  it("keeps a stdin prompt out of the argv, exactly as the shell line does", () => {
    const custom = customAgentSchema.parse({
      id: "custom:local",
      label: "Local",
      launchCmd: "local-cli",
      baseAgent: "pi",
      promptMode: "stdin-after-start",
    });
    const argv = assembleLaunchArgv({
      agentId: custom.id,
      custom,
      prompt: "hello",
    });
    expect(argv.args).toEqual([]);
    expect(argv.stdinPrompt).toBe("hello");
  });
});

describe("promptSeparator（grok）", () => {
  it("prompt 前隔一个 `--`，其它旗标都在它前面", () => {
    const argv = assembleLaunchArgv({
      agentId: "grok",
      permissionMode: "plan",
      model: "grok-4.7",
      prompt: "version",
    });
    expect(argv).toEqual({
      program: "grok",
      args: [
        "--permission-mode",
        "plan",
        "--model",
        "grok-4.7",
        "--",
        "version",
      ],
    });
  });

  it("以 `-` 开头的 prompt 也在 `--` 之后；没有 prompt 就没有 `--`", () => {
    expect(
      assembleLaunchArgv({ agentId: "grok", prompt: "--rules x" }).args,
    ).toEqual(["--", "--rules x"]);
    expect(assembleLaunchArgv({ agentId: "grok" }).args).toEqual([]);
  });

  it("续接与预铸 id 仍在 `--` 之前；shell 行与 argv 一致", () => {
    const input = {
      agentId: "grok",
      resume: "s-1",
      prompt: "fix it",
    };
    const argv = assembleLaunchArgv(input);
    expect(argv.args).toEqual(["--resume", "s-1", "--", "fix it"]);
    expect(assembleLaunchCommand(input).command).toBe(
      "grok --resume s-1 -- 'fix it'",
    );
  });

  it("以 grok 为 base 的自定义条目继承 `--`；别的 CLI 不加", () => {
    const custom = customAgentSchema.parse({
      id: "custom:g",
      label: "G",
      launchCmd: "grok-wrapper",
      baseAgent: "grok",
    });
    expect(
      assembleLaunchArgv({ agentId: custom.id, custom, prompt: "hi" }).args,
    ).toEqual(["--", "hi"]);
    expect(
      assembleLaunchArgv({ agentId: "claude", prompt: "hi" }).args,
    ).toEqual(["hi"]);
  });

  it("flag 式 prompt（copilot）不受影响", () => {
    expect(
      assembleLaunchArgv({ agentId: "copilot", prompt: "hi" }).args,
    ).toEqual(["--interactive", "hi"]);
  });
});

/** docs/design/canvas-launcher.md §2.2 / §8.1: the line starts the launcher. */
describe("a launch line through the canvas launcher", () => {
  it("puts the launcher first, then the program and its words, then the flags", () => {
    expect(
      assembleLaunchCommand({
        agentId: "codex",
        programOverride:
          "/Users/me/Library/Application Support/Armadra/integration/run/codex",
        programArgs: ["/opt/homebrew/bin/codex"],
        resume: "019a",
        model: "gpt-5",
      }).command,
    ).toBe(
      "'/Users/me/Library/Application Support/Armadra/integration/run/codex' /opt/homebrew/bin/codex resume 019a --model gpt-5",
    );
    expect(
      assembleLaunchCommand({
        agentId: "codex",
        programOverride:
          "C:\\Users\\me\\AppData\\Roaming\\Armadra\\integration\\run\\codex.exe",
        programArgs: [
          "C:\\Program Files\\nodejs\\node.exe",
          "C:\\npm\\codex.js",
        ],
        model: "gpt-5",
        dialect: "powershell",
      }).command,
    ).toBe(
      "C:\\Users\\me\\AppData\\Roaming\\Armadra\\integration\\run\\codex.exe 'C:\\Program Files\\nodejs\\node.exe' C:\\npm\\codex.js --model gpt-5",
    );
  });

  it("keeps a prompt on the line after the CLI's flags", () => {
    expect(
      assembleLaunchCommand({
        agentId: "claude",
        programOverride: "/d/run/claude",
        programArgs: ["/bin/claude"],
        model: "opus",
        prompt: "hi there",
      }).command,
    ).toBe("/d/run/claude /bin/claude --model opus 'hi there'");
  });
});

describe("Windows npm wrappers and Eco quitting", () => {
  it("puts the program's own words first, and only on the typed line", () => {
    const input = {
      agentId: "codex",
      programOverride: "C:\\nodejs\\node.exe",
      programArgs: ["C:\\npm\\node_modules\\@openai\\codex\\bin\\codex.js"],
      resume: "t-1",
      prompt: "go",
      dialect: "cmd" as const,
    };
    expect(assembleLaunchCommand(input).command).toBe(
      "C:\\nodejs\\node.exe C:\\npm\\node_modules\\@openai\\codex\\bin\\codex.js resume t-1 go",
    );
    expect(assembleLaunchArgv(input).args).toEqual(["resume", "t-1", "go"]);
  });

  it("names every CLI's own quit command", () => {
    expect(
      Object.fromEntries(
        AGENT_LIST.map((agent) => [agent.id, agent.exitCommand]),
      ),
    ).toEqual({
      claude: "/exit",
      codex: "/quit",
      opencode: "/exit",
      pi: "/quit",
      omp: "/exit",
      copilot: "/exit",
      ama: "/exit",
      agy: "/exit",
      grok: "/quit",
    });
  });
});

describe("customAgentSchema kinds", () => {
  const base = { id: "custom:fx", label: "Fx", launchCmd: "/opt/fx/bin/fx" };

  it("leaves the old shape alone: no kind, no acp, base defaults to claude", () => {
    const parsed = customAgentSchema.parse(base);
    expect(parsed.kind).toBeUndefined();
    expect(parsed.acp).toBeUndefined();
    expect(parsed.baseAgent).toBe("claude");
  });

  it("accepts kind acp with both bits defaulting to false", () => {
    const parsed = customAgentSchema.parse({ ...base, kind: "acp", acp: {} });
    expect(parsed.kind).toBe("acp");
    expect(parsed.acp).toEqual({ mcp: false, load: false });
    expect(
      customAgentSchema.parse({ ...base, kind: "acp" }).acp,
    ).toBeUndefined();
  });

  it("rejects an unknown kind", () => {
    expect(customAgentSchema.safeParse({ ...base, kind: "pty" }).success).toBe(
      false,
    );
  });

  it("only constrains the command of an acp entry to a program", () => {
    for (const launchCmd of ["fx; ls", "fx | y", "$(fx)", "fx\nls"]) {
      expect(
        customAgentSchema.safeParse({ ...base, launchCmd, kind: "acp" })
          .success,
      ).toBe(false);
      expect(customAgentSchema.safeParse({ ...base, launchCmd }).success).toBe(
        true,
      );
    }
  });
});
