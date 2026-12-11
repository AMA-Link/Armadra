import { tmpdir } from "node:os";

import { fakeAcpAgentPath } from "@armadra/agent/acp";
import { afterEach, describe, expect, it } from "vitest";

import type { RemoteSpawn } from "../remote/process-worker-client";
import {
  procLoopback,
  type ProcLoopback,
} from "../remote/process-worker.fixture";
import { ACP_ADAPTERS, customAcpAdapter } from "./adapters";
import { AcpError, type AcpExit } from "./client";
import {
  type AcpHostSession,
  type AcpStartOptions,
  isStreamTransport,
  startAcp,
} from "./host";
import { acpErrorOf, pairedTransport, startPairedAdapter } from "./host-paired";

/**
 * 配对主机上的 ACP（契约 §150）：适配器经 Worker 的 `proc.*` 起在「目标机」上，
 * 这里目标机就是这台机器（回路，`process-worker.fixture.ts`），适配器是
 * `@armadra/agent/acp` 的假 Agent（真子进程）。
 */

const sessions: AcpHostSession[] = [];
const loops: ProcLoopback[] = [];
afterEach(async () => {
  await Promise.all(sessions.splice(0).map((s) => s.process.terminate()));
  for (const loop of loops.splice(0)) {
    loop.client.close();
    await loop.session.dispose();
  }
});

function loopback(mode: "ssh" | "paired" = "ssh"): ProcLoopback {
  const loop = procLoopback("p-test", mode);
  loops.push(loop);
  return loop;
}

const spawnOn = (loop: ProcLoopback) => (hostId: string, spawn: RemoteSpawn) =>
  loop.client.spawn(hostId, spawn);

function fakeLaunch(loop: ProcLoopback) {
  return {
    program: process.execPath,
    args: [fakeAcpAgentPath()],
    cwd: tmpdir(),
    env: {},
    transport: pairedTransport(loop.hostId, spawnOn(loop)),
  } satisfies Partial<AcpStartOptions>;
}

describe("the stream transport", () => {
  it("is told apart from an argv rewrite", () => {
    const loop = loopback();
    expect(isStreamTransport(pairedTransport(loop.hostId))).toBe(true);
    expect(isStreamTransport(() => ({ program: "", args: [], cwd: "" }))).toBe(
      false,
    );
    expect(isStreamTransport(undefined)).toBe(false);
  });

  it("opens a session over proc.* and prompts through it", async () => {
    const loop = loopback();
    const session = await startAcp(fakeLaunch(loop));
    sessions.push(session);
    expect(session.process.remote).toBe(true);
    expect(session.sessionId).not.toBe("");
    const result = await session.process.prompt(session.sessionId, [
      { type: "text", text: "hi" },
    ]);
    expect(result.stopReason).toBe("end_turn");
    expect(loop.calls.map((call) => call.operation)).toContain("proc.spawn");
  });

  it("ends the remote process when the session is terminated", async () => {
    const loop = loopback();
    const session = await startAcp(fakeLaunch(loop));
    const exit = await session.process.terminate();
    expect(exit.requested).toBe(true);
    expect(session.process.alive).toBe(false);
  });

  it("treats a dropped link as an unexpected exit, not a requested one", async () => {
    const loop = loopback();
    const exits: AcpExit[] = [];
    const session = await startAcp({
      ...fakeLaunch(loop),
      onExit: (exit) => exits.push(exit),
    });
    sessions.push(session);
    await loop.drop();
    const exit = await session.process.exited;
    expect(exit.requested).toBe(false);
    expect(session.process.alive).toBe(false);
    expect(exits).toHaveLength(1);
    expect(exits[0]?.requested).toBe(false);
    // 驱动意外退出：复活路径据此起下一代（同一行 `session/load`），不在这里。
    await expect(
      session.process.prompt(session.sessionId, [{ type: "text", text: "x" }]),
    ).rejects.toBeDefined();
  });

  it("revives: a new generation on a rebuilt link opens the same session again", async () => {
    const first = loopback();
    const one = await startAcp(fakeLaunch(first));
    sessions.push(one);
    await first.drop();
    await one.process.exited;
    const second = loopback();
    const two = await startAcp({
      ...fakeLaunch(second),
      resume: { sessionId: one.sessionId, method: "load" },
    });
    sessions.push(two);
    expect(two.process.alive).toBe(true);
    const result = await two.process.prompt(two.sessionId, [
      { type: "text", text: "again" },
    ]);
    expect(result.stopReason).toBe("end_turn");
  });

  it("never passes the controller's environment to the target", async () => {
    const loop = loopback();
    process.env.ARMADRA_PAIRED_TEST_ONLY_HERE = "controller-secret";
    try {
      const session = await startAcp({
        ...fakeLaunch(loop),
        env: { GIVEN: "1" },
      });
      sessions.push(session);
      const sent = JSON.stringify(
        loop.calls.filter((call) => call.operation === "proc.spawn"),
      );
      expect(sent).not.toContain("controller-secret");
    } finally {
      delete process.env.ARMADRA_PAIRED_TEST_ONLY_HERE;
    }
  });
});

describe("startPairedAdapter", () => {
  const adapter = ACP_ADAPTERS.find((entry) => entry.agentId === "codex")!;

  it("answers acp_not_installed when the target does not have the adapter", async () => {
    const loop = loopback();
    await expect(
      startPairedAdapter(
        { ...adapter, program: "armadra-no-such-adapter" },
        { hostId: loop.hostId, cwd: tmpdir(), spawn: spawnOn(loop) },
      ),
    ).rejects.toMatchObject({ code: "acp_not_installed" });
  });

  it("answers acp_cwd_missing for a directory the target does not have", async () => {
    const loop = loopback();
    await expect(
      startPairedAdapter(
        { ...adapter, program: process.execPath },
        {
          hostId: loop.hostId,
          cwd: "/armadra/no/such/dir",
          spawn: spawnOn(loop),
        },
      ),
    ).rejects.toMatchObject({ code: "acp_cwd_missing" });
  });

  it("is refused by a paired Worker whose switch is off", async () => {
    // 回路里的 paired Worker 没有数据目录：开关按关，两道门里的第二道拦下。
    const loop = loopback("paired");
    await expect(
      startPairedAdapter(adapter, {
        hostId: loop.hostId,
        cwd: tmpdir(),
        spawn: spawnOn(loop),
      }),
    ).rejects.toMatchObject({ code: "acp_spawn_failed" });
  });
});

describe("a custom ACP entry on a paired host (#1188)", () => {
  const custom = () =>
    customAcpAdapter(
      {
        id: "custom:fxpaired",
        launchCmd: process.execPath,
        args: [fakeAcpAgentPath()],
      },
      { mcp: false, load: false },
    );
  const SECRET = "fx-secret-value-1188";

  it("starts through proc.* with the entry's env sent along", async () => {
    const loop = loopback();
    const sent: RemoteSpawn[] = [];
    const session = await startPairedAdapter(custom(), {
      hostId: loop.hostId,
      cwd: tmpdir(),
      remoteEnv: [["FX_TOKEN", SECRET]],
      spawn: async (hostId, spawn) => {
        sent.push(spawn);
        return await loop.client.spawn(hostId, spawn);
      },
    });
    sessions.push(session);
    const result = await session.process.prompt(session.sessionId, [
      { type: "text", text: "hi" },
    ]);
    expect(result.stopReason).toBe("end_turn");
    expect(sent).toHaveLength(1);
    expect(sent[0]?.env).toEqual([["FX_TOKEN", SECRET]]);
    expect(sent[0]?.program).toBe(process.execPath);
  });

  it("keeps the env value out of the error text", async () => {
    const loop = loopback();
    const failure = await startPairedAdapter(
      { ...custom(), program: "armadra-no-such-adapter" },
      {
        hostId: loop.hostId,
        cwd: tmpdir(),
        remoteEnv: [["FX_TOKEN", SECRET]],
        spawn: spawnOn(loop),
      },
    ).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(AcpError);
    expect(
      JSON.stringify([(failure as AcpError).message, failure]),
    ).not.toContain(SECRET);
  });
});

describe("acpErrorOf", () => {
  it("maps the Worker's refusals onto the ACP codes", () => {
    const failure = (status: number, code: string) =>
      Object.assign(new Error("x"), { status, code });
    expect(acpErrorOf(failure(501, "unsupported"), "p").code).toBe(
      "acp_unsupported",
    );
    expect(acpErrorOf(failure(404, "program_not_found"), "p").code).toBe(
      "acp_not_installed",
    );
    expect(acpErrorOf(failure(404, "cwd_missing"), "p").code).toBe(
      "acp_cwd_missing",
    );
    const off = acpErrorOf(failure(403, "host_disabled"), "p");
    expect(off.code).toBe("acp_spawn_failed");
    expect(off.message).toContain("allowExecute");
    expect(acpErrorOf(failure(503, "host_offline"), "p").code).toBe(
      "acp_spawn_failed",
    );
    const own = new AcpError("acp_unsupported", "x");
    expect(acpErrorOf(own, "p")).toBe(own);
  });
});
