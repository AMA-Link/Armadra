import {
  chmodSync,
  existsSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { fakeAcpAgentPath } from "@armadra/agent/acp";
import type { AcpInitializeResult } from "@armadra/agent/acp";
import { afterEach, describe, expect, it, vi } from "vitest";

import { type AcpAdapter, acpAdapter } from "./adapters";
import { setHookClient } from "../terminal/environment";
import { acpCanvasRules } from "./canvas-rules";
import { AcpError } from "./client";
import {
  type AcpHostSession,
  type AcpStartOptions,
  type AcpStartPhase,
  type AcpStartTimings,
  type AcpUpdateMeta,
  adapterStartOptions,
  capabilitiesOf,
  capabilitiesWire,
  forgetAcpVersions,
  piMetaOf,
  probeAcp,
  rememberedAcpVersion,
  resumeMethod,
  startAcp,
  startAdapter,
  withDeadline,
  withSilence,
} from "./host";
import { forgetCliVersions } from "./cli-floor";
import { spawnPrestarted } from "./prestart";
import type { AcpSessionNotification } from "./types";

/**
 * 起会话：协商、新开 / 接回、模式、能力探测。对 `@armadra/agent/acp` 的假 ACP
 * Agent（真子进程），`--minimal` 跑降级路径。
 */

const sessions: AcpHostSession[] = [];
const cleanup: string[] = [];

afterEach(async () => {
  await Promise.all(sessions.splice(0).map((s) => s.process.terminate()));
  for (const dir of cleanup.splice(0))
    rmSync(dir, { recursive: true, force: true });
  forgetAcpVersions();
  forgetCliVersions();
});

function fakeLaunch(minimal = false) {
  return {
    program: process.execPath,
    args: [fakeAcpAgentPath(), ...(minimal ? ["--minimal"] : [])],
    cwd: tmpdir(),
  };
}

async function start(
  options: Partial<AcpStartOptions> & { minimal?: boolean } = {},
): Promise<AcpHostSession> {
  const { minimal, ...rest } = options;
  const session = await startAcp({ ...fakeLaunch(minimal), ...rest });
  sessions.push(session);
  return session;
}

async function startError(
  options: Partial<AcpStartOptions> & { minimal?: boolean },
): Promise<AcpError> {
  try {
    await start(options);
  } catch (error) {
    expect(error).toBeInstanceOf(AcpError);
    return error as AcpError;
  }
  throw new Error("expected start to fail");
}

describe("resumeMethod", () => {
  it("takes the table's preference, falls back to the other, and never resumes a 'none' adapter", () => {
    const both = { load: true, resume: true };
    expect(resumeMethod("load", both)).toBe("load");
    expect(resumeMethod("resume", both)).toBe("resume");
    expect(resumeMethod("resume", { load: true, resume: false })).toBe("load");
    expect(resumeMethod("load", { load: false, resume: true })).toBe("resume");
    expect(resumeMethod("load", { load: false, resume: false })).toBe("none");
    // Copilot：同一进程内的 load 不算跨进程接回。
    expect(resumeMethod("none", both)).toBe("none");
  });
});

describe("resumeMethod without replay", () => {
  it("prefers session/resume when the history is already in the timeline", () => {
    const both = { load: true, resume: true };
    expect(resumeMethod("load", both, false)).toBe("resume");
    expect(resumeMethod("load", { load: true, resume: false }, false)).toBe(
      "load",
    );
    expect(resumeMethod("load", both, true)).toBe("load");
    expect(resumeMethod("none", both, false)).toBe("none");
  });
});

describe("withSilence", () => {
  // 假定时钟：窗口与节拍都由测试推进，机器再忙也不会把「一直有动静」饿成超时。
  it("rejects after the silence window and each touch restarts it", async () => {
    vi.useFakeTimers();
    try {
      let touch: () => void = () => undefined;
      const never = new Promise<never>(() => undefined);
      let outcome: unknown = "pending";
      const pending = withSilence(never, 300, (fn) => {
        touch = fn;
      }).catch((error: unknown) => {
        outcome = error;
      });
      // 一直有动静的 600 ms（每 50 ms 一拍，窗口 300 ms）里不会超时。
      for (let beat = 0; beat < 12; beat += 1) {
        await vi.advanceTimersByTimeAsync(50);
        touch();
      }
      expect(outcome).toBe("pending");
      // 停了之后，窗口差 1 ms 还不拒，满窗口才拒。
      await vi.advanceTimersByTimeAsync(299);
      expect(outcome).toBe("pending");
      await vi.advanceTimersByTimeAsync(1);
      await pending;
      expect(outcome).toMatchObject({ code: "acp_resume_timeout" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("passes the result through when the work finishes first", async () => {
    await expect(
      withSilence(Promise.resolve(7), 1000, () => undefined),
    ).resolves.toBe(7);
  });
});

describe("withDeadline", () => {
  it("rejects with acp_resume_timeout when a resumed opener hangs past the deadline", async () => {
    vi.useFakeTimers();
    try {
      const never = new Promise<never>(() => undefined);
      let outcome: unknown = "pending";
      const pending = withDeadline(
        never,
        250,
        "acp_resume_timeout",
        "the agent did not resume the session in time",
      ).catch((error: unknown) => {
        outcome = error;
      });
      await vi.advanceTimersByTimeAsync(249);
      expect(outcome).toBe("pending");
      await vi.advanceTimersByTimeAsync(1);
      await pending;
      expect(outcome).toBeInstanceOf(AcpError);
      expect(outcome).toMatchObject({
        code: "acp_resume_timeout",
        message: "the agent did not resume the session in time",
      });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("resolves cleanly and clears its timer when work settles before the deadline", async () => {
    vi.useFakeTimers();
    try {
      const result = await withDeadline(
        Promise.resolve("ok"),
        1_000,
        "acp_resume_timeout",
      );
      expect(result).toBe("ok");
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("startAcp", () => {
  it("negotiates, opens a new session and reports what the agent can do", async () => {
    const session = await start({ agentId: "opencode" });
    expect(session.opened).toBe("new");
    expect(session.resumed).toBe(false);
    expect(session.sessionId).toMatch(/^fake-/);
    expect(session.capabilities).toMatchObject({
      protocolVersion: 1,
      agent: { name: "fake-acp-agent", version: "1.0.0" },
      load: true,
      resume: true,
      list: true,
      close: true,
      images: false,
      authMethods: [],
    });
    expect(session.modes?.currentModeId).toBe("default");
    expect(rememberedAcpVersion("opencode")).toBe("1.0.0");
    const result = await session.process.prompt(session.sessionId, [
      { type: "text", text: "hi" },
    ]);
    expect(result.stopReason).toBe("end_turn");
  });

  it("drops the modes of an agent whose `modes` are not permission modes", async () => {
    // 当前没有哪家的 `modes` 不是权限模式；表里标 `ignore` 的才丢（含接回时）。
    const pi = await start({ agentId: "pi" });
    expect(pi.modes).not.toBeNull();
    const resumed = await start({
      agentId: "pi",
      resume: { sessionId: "fake-3", method: "load" },
    });
    expect(resumed.modes).not.toBeNull();
  });

  it("resumes with session/resume when the table prefers it: no replay", async () => {
    const seen: [AcpSessionNotification, AcpUpdateMeta][] = [];
    const session = await start({
      resume: { sessionId: "fake-41", method: "resume" },
      onUpdate: (n, meta) => seen.push([n, meta]),
    });
    expect(session).toMatchObject({
      sessionId: "fake-41",
      opened: "resume",
      resumed: true,
    });
    expect(session.resumeError).toBeUndefined();
    expect(seen).toEqual([]);
  });

  it("loads with session/load and marks the replayed history, then live updates are not replay", async () => {
    const seen: [AcpSessionNotification, AcpUpdateMeta][] = [];
    const session = await start({
      resume: { sessionId: "fake-7", method: "load" },
      onUpdate: (n, meta) => seen.push([n, meta]),
    });
    expect(session).toMatchObject({ opened: "load", resumed: true });
    expect(seen.map(([n, m]) => [n.update.sessionUpdate, m.replay])).toEqual([
      ["user_message_chunk", true],
      ["agent_message_chunk", true],
    ]);
    await session.process.prompt(session.sessionId, [
      { type: "text", text: "now" },
    ]);
    const live = seen.slice(2);
    expect(live.length).toBeGreaterThan(0);
    expect(live.every(([, m]) => !m.replay)).toBe(true);
  });

  it("opens a new session and says so when the agent refuses the old one", async () => {
    const session = await start({
      resume: { sessionId: "not-a-fake-id", method: "load" },
    });
    expect(session.opened).toBe("new");
    expect(session.resumed).toBe(false);
    expect(session.resumeError?.code).toBe("acp_resume_failed");
  });

  it("never resumes an adapter whose table says none, even if the agent declares load", async () => {
    const session = await start({
      resume: { sessionId: "fake-3", method: "none" },
    });
    expect(session.opened).toBe("new");
    expect(session.resumed).toBe(false);
    expect(session.resumeError?.code).toBe("acp_resume_unsupported");
  });

  it("applies a permission mode with session/set_mode", async () => {
    const updates: string[] = [];
    const session = await start({
      modeId: "plan",
      requireMode: true,
      onUpdate: (n) => updates.push(n.update.sessionUpdate),
    });
    expect(session.modeApplied).toBe(true);
    expect(session.modes?.currentModeId).toBe("plan");
    expect(updates).toContain("current_mode_update");
  });

  // agy 接回之后 `currentModeId` 回到 `default`（`session/load` 与 `session/resume`
  // 的答复里都是；2026-11-24 实测）：模式不跨进程保存，接回后必须重设，否则
  // 一个说了 `plan` 的节点会以默认模式继续。
  it.each(["load", "resume"] as const)(
    "re-applies the permission mode after a session/%s",
    async (method) => {
      const session = await start({
        resume: { sessionId: "fake-3", method },
        modeId: "plan",
        requireMode: true,
      });
      expect(session).toMatchObject({
        opened: method,
        resumed: true,
        modeApplied: true,
      });
      expect(session.modes?.currentModeId).toBe("plan");
    },
  );

  it("does not report a mode the agent does not offer as applied", async () => {
    const session = await start({ modeId: "acceptEdits" });
    expect(session.modeApplied).toBe(false);
    expect(session.modes?.currentModeId).toBe("default");
  });

  it("refuses a read-only start whose mode the agent does not offer, and leaves no process behind", async () => {
    const exits: unknown[] = [];
    const error = await startError({
      modeId: "read-only",
      requireMode: true,
      onExit: (exit) => exits.push(exit),
    });
    expect(error.code).toBe("acp_mode_unavailable");
    expect(exits).toHaveLength(1);
  });

  describe("--minimal (an agent that declares nothing)", () => {
    it("falls back to a new session when asked to resume", async () => {
      const session = await start({
        minimal: true,
        resume: { sessionId: "fake-1", method: "load" },
      });
      expect(session.capabilities).toMatchObject({
        load: false,
        resume: false,
        list: false,
        close: false,
      });
      expect(session.opened).toBe("new");
      expect(session.resumed).toBe(false);
      expect(session.resumeError?.code).toBe("acp_resume_unsupported");
      expect(session.modes).toBeNull();
    });

    it("starts without a mode table unless the mode is required", async () => {
      const session = await start({ minimal: true, modeId: "default" });
      expect(session.modeApplied).toBe(false);
      const error = await startError({
        minimal: true,
        modeId: "plan",
        requireMode: true,
      });
      expect(error.code).toBe("acp_mode_unavailable");
    });
  });

  it("answers acp_exited when the program is not an ACP agent", async () => {
    const error = await startError({
      program: process.execPath,
      args: ["-e", "process.exit(3)"],
    });
    expect(error.code).toBe("acp_exited");
    expect(error.message).toContain("code 3");
  });

  it("answers acp_initialize_timeout when the agent never answers", async () => {
    const error = await startError({
      program: process.execPath,
      args: ["-e", "setInterval(() => {}, 1000)"],
      initializeTimeoutMs: 200,
    });
    expect(error.code).toBe("acp_initialize_timeout");
  });
});

describe("capabilitiesOf", () => {
  const initialized = (
    extra: Partial<AcpInitializeResult>,
  ): AcpInitializeResult => ({ protocolVersion: 1, ...extra });

  it("keeps the full auth methods and a derived id list (P3-10)", () => {
    const capabilities = capabilitiesOf(
      initialized({
        authMethods: [
          { id: "key", name: "API key", description: "paste a key" },
          {
            type: "terminal",
            id: "login",
            name: "Log in",
            args: ["--login"],
            env: { A: "1" },
          },
        ],
      }),
    );
    expect(capabilities.authMethodIds).toEqual(["key", "login"]);
    expect(capabilities.authMethods).toEqual([
      { id: "key", name: "API key", description: "paste a key", type: "agent" },
      {
        id: "login",
        name: "Log in",
        type: "terminal",
        args: ["--login"],
        env: { A: "1" },
      },
    ]);
  });

  it("reads promptCapabilities.audio, mcpCapabilities and auth.logout (P3-6, P3-9)", () => {
    expect(capabilitiesOf(initialized({}))).toMatchObject({
      audio: false,
      mcp: { http: false, sse: false },
      logout: false,
    });
    const capabilities = capabilitiesOf(
      initialized({
        agentCapabilities: {
          promptCapabilities: { audio: true, image: true },
          mcpCapabilities: { http: true, sse: false },
          auth: { logout: {} },
        },
      }),
    );
    expect(capabilities).toMatchObject({
      audio: true,
      images: true,
      mcp: { http: true, sse: false },
      logout: true,
    });
  });

  it("puts the capabilities on the wire without terminal args or env", () => {
    const capabilities = capabilitiesOf(
      initialized({
        agentCapabilities: {
          promptCapabilities: { audio: true },
          mcpCapabilities: { sse: true },
          auth: { logout: {} },
        },
        authMethods: [
          { type: "terminal", id: "login", name: "Log in", args: ["--x"] },
        ],
      }),
    );
    const wire = capabilitiesWire(capabilities, true);
    expect(wire).toMatchObject({
      audio: true,
      mcpSse: true,
      mcpHttp: false,
      logout: true,
      authMethods: [
        { id: "login", name: "Log in", type: "terminal", supported: true },
      ],
    });
    expect(JSON.stringify(wire)).not.toContain("--x");
    // 旧客户端跑不了认证：方法照列，但标记不可用，登出收起。
    const old = capabilitiesWire(capabilities, false);
    expect(old.logout).toBe(false);
    expect(old.authMethods[0]?.supported).toBe(false);
  });
});

describe("probeAcp", () => {
  it("initializes, reports capabilities and leaves no process", async () => {
    const capabilities = await probeAcp({
      ...fakeLaunch(),
      agentId: "omp",
    });
    expect(capabilities.load).toBe(true);
    expect(rememberedAcpVersion("omp")).toBe("1.0.0");
  });
});

describe.skipIf(process.platform === "win32")("startAdapter", () => {
  /** 一个在 PATH 上、名字是适配器程序名的假 Agent。 */
  function onPath(program: string): NodeJS.ProcessEnv {
    const bin = mkdtempSync(join(tmpdir(), "armadra-acp-bin-"));
    cleanup.push(bin);
    const script = join(bin, program);
    writeFileSync(
      script,
      `#!/bin/sh\nexec "${process.execPath}" "${fakeAcpAgentPath()}" "$@"\n`,
      "utf8",
    );
    chmodSync(script, 0o755);
    return { ...process.env, PATH: bin, HOME: bin };
  }

  const adapter: AcpAdapter = {
    ...(acpAdapter("opencode") as AcpAdapter),
    program: "armadra-fake-acp",
    // 假 Agent 不认 `acp` 子命令也不在乎：多余的 argv 它不看。
  };

  it("finds the program on the augmented PATH and maps the permission mode", async () => {
    const session = await startAdapter(adapter, {
      cwd: tmpdir(),
      env: onPath("armadra-fake-acp"),
      mode: "plan",
    });
    sessions.push(session);
    expect(session.modeApplied).toBe(true);
    expect(session.modes?.currentModeId).toBe("plan");
    expect(rememberedAcpVersion("opencode")).toBe("1.0.0");
  });

  it("puts armadra-hook on the adapter's PATH and in ARMADRA_HOOK_BIN", () => {
    const bin = mkdtempSync(join(tmpdir(), "armadra-acp-hook-"));
    cleanup.push(bin);
    const hook = join(bin, "armadra-hook");
    writeFileSync(hook, "#!/bin/sh\n", "utf8");
    chmodSync(hook, 0o755);
    setHookClient(hook);
    try {
      const options = adapterStartOptions(adapter, {
        cwd: tmpdir(),
        env: onPath("armadra-fake-acp"),
      });
      if (options instanceof AcpError) throw options;
      expect(options.env?.PATH?.split(":")).toContain(bin);
      expect(options.env?.ARMADRA_HOOK_BIN).toBe(hook);
    } finally {
      setHookClient(undefined);
    }
  });

  describe("grok 的画布规则（_meta.rules）", () => {
    const grok = acpAdapter("grok") as AcpAdapter;
    const canvasMcp = { nodeId: "n", agentId: "grok", dataDir: tmpdir() };
    const instructions = acpCanvasRules();
    const start = (extra: Record<string, unknown>) => {
      const options = adapterStartOptions(grok, {
        cwd: tmpdir(),
        env: onPath("grok"),
        metaInput: { instructions },
        ...extra,
      } as never);
      if (options instanceof AcpError) throw options;
      return options;
    };
    const withHook = <T>(run: () => T): T => {
      const bin = mkdtempSync(join(tmpdir(), "armadra-test-grok-hook-"));
      cleanup.push(bin);
      const hook = join(bin, "armadra-hook");
      writeFileSync(hook, "#!/bin/sh\n", "utf8");
      chmodSync(hook, 0o755);
      setHookClient(hook);
      try {
        return run();
      } finally {
        setHookClient(undefined);
      }
    };

    it("有画布 MCP 时：sessionMeta.rules 是这段规则，且只在 session/new 时带", () => {
      const options = withHook(() => start({ canvasMcp }));
      expect(options.mcpServers).toHaveLength(1);
      expect(options.sessionMeta).toEqual({ rules: instructions });
      expect(options.sessionMetaOnNew).toBe(true);
    });

    it("给了 mcpServers（SSH 准备好的那份）也算", () => {
      const options = start({
        mcpServers: [
          {
            name: "armadra",
            command: "/bin/armadra-hook",
            args: ["mcp"],
            env: [],
          },
        ],
      });
      expect(options.sessionMeta).toEqual({ rules: instructions });
    });

    it("没有画布 MCP 就没有 rules：本机没有 armadra-hook，或 SSH 的远端准备失败（mcpServers 为空）", () => {
      // 本机：没有 armadra-hook，`canvasMcpServer` 答 undefined。
      setHookClient(undefined);
      expect(start({ canvasMcp }).sessionMeta).toBeUndefined();
      expect(start({}).sessionMeta).toBeUndefined();
      // SSH：`prepareRemote` 失败，传进来的是空数组。
      expect(start({ mcpServers: [] }).sessionMeta).toBeUndefined();
      expect(start({ mcpServers: [] }).sessionMetaOnNew).toBeUndefined();
    });
  });

  it("grok：全自动旗标与 MCP 启动参数都在 stdio 之前，trailingArgs 随选项带出去", () => {
    const grok = acpAdapter("grok") as AcpAdapter;
    const options = adapterStartOptions(
      { ...grok, injection: { mcp: true, mcpViaArgs: true, reuse: [] } },
      {
        cwd: tmpdir(),
        env: onPath("grok"),
        mode: "full-auto",
        mcpServers: [
          {
            name: "armadra",
            command: "/bin/armadra-hook",
            args: ["mcp"],
            env: [{ name: "ARMADRA_NODE_ID", value: "n" }],
          },
        ],
      } as never,
    );
    if (options instanceof AcpError) throw options;
    expect(options.args.at(-1)).toBe("stdio");
    expect(options.args.slice(0, 3)).toEqual([
      "agent",
      "--no-leader",
      "--always-approve",
    ]);
    expect(options.args.length).toBeGreaterThan(4);
    expect(options.trailingArgs).toEqual(["stdio"]);
    expect(options.mcpServers).toBeUndefined();
  });

  it("没有 trailingArgs 的家（Copilot）：MCP 启动参数仍在最后，与以前一致", () => {
    const copilot = acpAdapter("copilot") as AcpAdapter;
    const options = adapterStartOptions(copilot, {
      cwd: tmpdir(),
      env: onPath("copilot"),
      mcpServers: [
        {
          name: "armadra",
          command: "/bin/armadra-hook",
          args: ["mcp"],
          env: [{ name: "ARMADRA_NODE_ID", value: "n" }],
        },
      ],
    } as never);
    if (options instanceof AcpError) throw options;
    expect(options.args.slice(0, 2)).toEqual(["--acp", "--stdio"]);
    expect(options.args.length).toBeGreaterThan(2);
    expect(options.trailingArgs).toBeUndefined();
  });

  it("derives the session _meta from the adapter row, and sends none without one", () => {
    const withMeta: AcpAdapter = {
      ...adapter,
      sessionMeta: ({ instructions, mode }) =>
        instructions === undefined
          ? undefined
          : { vendor: { rules: instructions, mode } },
    };
    const given = adapterStartOptions(withMeta, {
      cwd: tmpdir(),
      env: onPath("armadra-fake-acp"),
      metaInput: { instructions: "canvas rules" },
      // 画布说明只在会话真的带了画布 MCP 时才给。
      mcpServers: [
        { name: "armadra", command: "/bin/armadra-hook", args: [], env: [] },
      ],
    } as never);
    if (given instanceof AcpError) throw given;
    expect(given.sessionMeta).toEqual({
      vendor: { rules: "canvas rules", mode: "default" },
    });
    // The input itself never leaks into the start options.
    expect(given).not.toHaveProperty("metaInput");
    // No input, no `_meta`; and an adapter without the hook never has one.
    for (const [row, metaInput] of [
      [withMeta, undefined],
      [adapter, { instructions: "x" }],
    ] as const) {
      const none = adapterStartOptions(row, {
        cwd: tmpdir(),
        env: onPath("armadra-fake-acp"),
        ...(metaInput === undefined ? {} : { metaInput }),
      });
      if (none instanceof AcpError) throw none;
      expect(none).not.toHaveProperty("sessionMeta");
    }
  });

  it("refuses a permission mode the adapter has no mapping for", async () => {
    await expect(
      startAdapter(adapter, {
        cwd: tmpdir(),
        env: onPath("armadra-fake-acp"),
        mode: "full-auto",
      }),
    ).rejects.toMatchObject({ code: "acp_mode_unsupported" });
  });

  it("answers acp_not_installed when the program is not on PATH", async () => {
    const empty = mkdtempSync(join(tmpdir(), "armadra-acp-empty-"));
    cleanup.push(empty);
    await expect(
      startAdapter(
        { ...adapter, program: "armadra-no-such-acp-agent" },
        { cwd: tmpdir(), env: { PATH: empty, HOME: empty } },
      ),
    ).rejects.toMatchObject({ code: "acp_not_installed" });
  });

  describe("a CLI older than the adapter needs (#710)", () => {
    const pi = acpAdapter("pi") as AcpAdapter;

    /** PATH 上有假的 `ama`（假 Agent，桥的入口）和一个只打印版本的假 `pi`。 */
    function withPi(banner: string): NodeJS.ProcessEnv {
      const env = onPath("ama");
      const bin = env.PATH as string;
      const script = join(bin, "pi");
      writeFileSync(script, `#!/bin/sh\necho "${banner}"\n`, "utf8");
      chmodSync(script, 0o755);
      return env;
    }

    it("fails at once with the versions and the package to install", async () => {
      // 适配器程序一旦被起来就会留下这个标记：版本过旧要在起进程之前拒掉。
      const env = withPi("1.0.4");
      const marker = join(env.PATH as string, "adapter-started");
      writeFileSync(
        join(env.PATH as string, "ama"),
        `#!/bin/sh\ntouch "${marker}"\nexec "${process.execPath}" "${fakeAcpAgentPath()}" "$@"\n`,
        "utf8",
      );
      const error = await startAdapter(pi, {
        cwd: tmpdir(),
        env,
      }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(AcpError);
      expect(error).toMatchObject({
        code: "acp_cli_outdated",
        details: {
          agentId: "pi",
          installed: "1.0.4",
          minimum: "1.1.0",
          package: "@earendil-works/pi-coding-agent",
        },
      });
      // 没有起适配器进程挂到超时：不比墙钟，看进程根本没被起过。
      expect(existsSync(marker)).toBe(false);
      expect(rememberedAcpVersion("pi")).toBeUndefined();
    });

    it("starts when the CLI is new enough, and shows the bridge's modes for pi", async () => {
      const session = await startAdapter(pi, {
        cwd: tmpdir(),
        env: withPi("1.5.0"),
      });
      sessions.push(session);
      expect(session.modes).not.toBeNull();
    });

    it("does not block when the version cannot be read", async () => {
      const session = await startAdapter(pi, {
        cwd: tmpdir(),
        env: withPi("pi: command banner without a version"),
      });
      sessions.push(session);
      expect(session.sessionId).toMatch(/^fake-/);
    });
  });

  it("resumes by the adapter's preferred method", async () => {
    const session = await startAdapter(adapter, {
      cwd: tmpdir(),
      env: onPath("armadra-fake-acp"),
      resumeSessionId: "fake-9",
    });
    sessions.push(session);
    expect(session).toMatchObject({ opened: "load", resumed: true });
  });
});

/**
 * 一个只答 `initialize`、对 `session/new` 永远不答的 ACP Agent：模拟 CLI 启动
 * 卡在网络探测上。
 */
function hangingAgent(): { program: string; args: string[]; cwd: string } {
  const dir = mkdtempSync(join(tmpdir(), "armadra-acp-hang-"));
  cleanup.push(dir);
  const script = join(dir, "hang.cjs");
  writeFileSync(
    script,
    [
      'const rl = require("node:readline").createInterface({ input: process.stdin });',
      'rl.on("line", (line) => {',
      "  const message = JSON.parse(line);",
      '  if (message.method === "initialize") {',
      '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: 1, agentCapabilities: {} } }) + "\\n");',
      "  }",
      "});",
      'process.stdin.on("end", () => process.exit(0));',
    ].join("\n"),
  );
  return { program: process.execPath, args: [script], cwd: tmpdir() };
}

/** 桥式的 Agent：`initialize` 照答，`session/new` 答带 `error.data` 的 JSON-RPC 错误。 */
function bridgeRefusing(data: Record<string, unknown>): {
  program: string;
  args: string[];
  cwd: string;
} {
  const dir = mkdtempSync(join(tmpdir(), "armadra-acp-bridge-"));
  cleanup.push(dir);
  const script = join(dir, "bridge.cjs");
  writeFileSync(
    script,
    [
      'const rl = require("node:readline").createInterface({ input: process.stdin });',
      "const send = (value) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\\n');",
      'rl.on("line", (line) => {',
      "  const message = JSON.parse(line);",
      '  if (message.method === "initialize") {',
      "    send({ id: message.id, result: { protocolVersion: 1, agentCapabilities: {} } });",
      '  } else if (message.method === "session/new") {',
      `    send({ id: message.id, error: { code: -32603, message: "refused", data: ${JSON.stringify(data)} } });`,
      "  }",
      "});",
      'process.stdin.on("end", () => process.exit(0));',
    ].join("\n"),
  );
  return { program: process.execPath, args: [script], cwd: tmpdir() };
}

describe("the pi bridge's refusals (error.data.code)", () => {
  it("passes pi_outdated through with the versions and the package", async () => {
    const error = await startError(
      bridgeRefusing({
        code: "pi_outdated",
        installed: "1.0.4",
        minimum: "1.1.0",
        package: "@earendil-works/pi-coding-agent",
        secret: "dropped",
      }),
    );
    expect(error.code).toBe("pi_outdated");
    expect(error.details).toEqual({
      agentId: "pi",
      installed: "1.0.4",
      minimum: "1.1.0",
      package: "@earendil-works/pi-coding-agent",
    });
  });

  it("passes pi_missing and pi_no_model through; other codes stay acp_session_failed", async () => {
    expect(
      (
        await startError(
          bridgeRefusing({
            code: "pi_missing",
            package: "@earendil-works/pi-coding-agent",
          }),
        )
      ).code,
    ).toBe("pi_missing");
    expect(
      (await startError(bridgeRefusing({ code: "pi_no_model" }))).code,
    ).toBe("pi_no_model");
    expect((await startError(bridgeRefusing({ code: "other" }))).code).toBe(
      "acp_session_failed",
    );
  });
});

describe("startAcp: phases, timings and the session/new deadline (contract §51)", () => {
  it("reports the four phases in order and only numbers as timings", async () => {
    const phases: AcpStartPhase[] = [];
    let timings: AcpStartTimings | undefined;
    await start({
      modeId: "plan",
      onPhase: (phase) => phases.push(phase),
      onTimings: (value) => {
        timings = value;
      },
    });
    expect(phases).toEqual(["spawn", "initialize", "session", "configure"]);
    expect(timings).toMatchObject({ prestarted: false });
    for (const value of Object.values(timings ?? {})) {
      expect(["number", "boolean"]).toContain(typeof value);
    }
    expect(timings?.totalMs).toBeGreaterThanOrEqual(timings?.sessionMs ?? 0);
  });

  it("gives up on session/new after the deadline with acp_session_timeout and reaps the process", async () => {
    const exits: unknown[] = [];
    const phases: AcpStartPhase[] = [];
    let timings: AcpStartTimings | undefined;
    const error = await startError({
      ...hangingAgent(),
      sessionTimeoutMs: 300,
      onPhase: (phase) => phases.push(phase),
      onTimings: (value) => {
        timings = value;
      },
      onExit: (exit) => exits.push(exit),
    });
    expect(error.code).toBe("acp_session_timeout");
    expect(phases).toEqual(["spawn", "initialize", "session"]);
    expect(timings?.sessionMs).toBeGreaterThanOrEqual(250);
    expect(exits).toHaveLength(1);
  });

  it("defaults the deadline to 60 s", async () => {
    const { SESSION_NEW_TIMEOUT_MS } = await import("./host");
    expect(SESSION_NEW_TIMEOUT_MS).toBe(60_000);
  });

  it("times out a hung session/resume opener instead of hanging forever and falls back to session/new", async () => {
    const dir = mkdtempSync(join(tmpdir(), "armadra-acp-resume-hang-"));
    cleanup.push(dir);
    const script = join(dir, "resume-hang.cjs");
    writeFileSync(
      script,
      [
        'const rl = require("node:readline").createInterface({ input: process.stdin });',
        "const send = (value) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\\n');",
        'rl.on("line", (line) => {',
        "  const message = JSON.parse(line);",
        '  if (message.method === "initialize") {',
        "    send({ id: message.id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } } });",
        '  } else if (message.method === "session/resume") {',
        "    // Intentionally never answer to simulate a hung resumeSession opener.",
        '  } else if (message.method === "session/new") {',
        '    send({ id: message.id, result: { sessionId: "fresh-after-timeout" } });',
        "  }",
        "});",
        'process.stdin.on("end", () => process.exit(0));',
      ].join("\n"),
    );

    const session = await start({
      program: process.execPath,
      args: [script],
      cwd: tmpdir(),
      resume: { sessionId: "stale-id", method: "resume" },
      sessionTimeoutMs: 200,
    });
    expect(session.opened).toBe("new");
    expect(session.resumed).toBe(false);
    expect(session.sessionId).toBe("fresh-after-timeout");
    expect(session.resumeError).toEqual({
      code: "acp_resume_failed",
      message: "the agent did not resume the session in time",
    });
  });

  it("opens a session on a prestarted process without spawning or negotiating again", async () => {
    const prestarted = await spawnPrestarted(fakeLaunch());
    const phases: AcpStartPhase[] = [];
    const updates: AcpSessionNotification[] = [];
    let timings: AcpStartTimings | undefined;
    const session = await start({
      program: "/nonexistent/should-not-spawn",
      prestarted,
      onPhase: (phase) => phases.push(phase),
      onTimings: (value) => {
        timings = value;
      },
      onUpdate: (notification) => updates.push(notification),
    });
    expect(session.process).toBe(prestarted.process);
    expect(session.sessionId).toMatch(/^fake-/);
    expect(phases).toEqual(["spawn", "initialize", "session", "configure"]);
    expect(timings).toMatchObject({
      prestarted: true,
      spawnMs: 0,
      initializeMs: 0,
    });
    // 领走之后回调接到了会话这一套上。
    await session.process.prompt(session.sessionId, [
      { type: "text", text: "hi" },
    ]);
    expect(updates.length).toBeGreaterThan(0);
  });
});

describe('piMetaOf (_meta["armadra.pi"], contract §100.2)', () => {
  const meta = (pi: unknown) => ({ _meta: { "armadra.pi": pi } });

  it("reads verified true and false with the version", () => {
    expect(piMetaOf(meta({ version: "1.2.0", verified: true }))).toEqual({
      version: "1.2.0",
      verified: true,
    });
    expect(piMetaOf(meta({ version: "2.1.0", verified: false }))).toEqual({
      version: "2.1.0",
      verified: false,
    });
  });

  it("keeps verified false when the version could not be read", () => {
    expect(piMetaOf(meta({ version: null, verified: false }))).toEqual({
      version: null,
      verified: false,
    });
  });

  it("answers undefined when missing or malformed", () => {
    expect(piMetaOf({})).toBeUndefined();
    expect(piMetaOf(undefined)).toBeUndefined();
    expect(piMetaOf({ _meta: {} })).toBeUndefined();
    expect(piMetaOf(meta({ version: "1.2.0" }))).toBeUndefined();
    expect(piMetaOf(meta({ verified: "no" }))).toBeUndefined();
  });
});
