import { afterEach, describe, expect, it } from "vitest";
import { fork, spawn } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type HealthResponse,
  READY_CEILING_MS,
  READY_TIMEOUT_MS,
  type RuntimeRecord,
  listenArgument,
} from "../shell-core/runtime/identity";
import { parseListenSpec } from "../core/listen";
import {
  RuntimeProcess,
  addressIsHeld,
  CORE_PROCESS_MARKER,
  coreEntry,
  coreEnvironment,
  coreExecArgv,
  externalRuntimeBase,
  localEndpoint,
  notReadyMessage,
  ownedRuntimeAddress,
  probeOwnedRuntime,
  runtimePipeName,
  processCommandLine,
  isPackagedShell,
  setPackagedShell,
  stopStaleRuntime,
  waitForExit,
  waitUntilAddressIsFree,
} from "./runtime-process";

/**
 * 这一半需要一个真的操作系统进程：公告从一根真的管道上读回来、SIGTERM 只发给
 * 认得出来的那个 core、以及「地址空出来了」到底是什么意思。这几件事对着假对象
 * 一文不值，所以它们真的起进程。
 */

const unix = process.platform !== "win32";
const directories: string[] = [];

function temporary(): string {
  const path = mkdtempSync(join(tmpdir(), "armadra-runtime-test-"));
  directories.push(path);
  return path;
}

afterEach(() => {
  for (const path of directories.splice(0))
    rmSync(path, { recursive: true, force: true });
});

/** Reaches into the holder the way `RuntimeProcess::holding` does in Rust. */
function holding(child: ReturnType<typeof spawn>): RuntimeProcess {
  const runtime = new RuntimeProcess();
  (runtime as unknown as { child: unknown }).child = child;
  const stdout = child.stdout;
  if (stdout) {
    (
      runtime as unknown as { watchOutput(s: NodeJS.ReadableStream): void }
    ).watchOutput(stdout);
  }
  return runtime;
}

describe.runIf(unix)("停掉这个壳自己起的 core", () => {
  it("SIGTERM，而且等它真的退出来", async () => {
    const child = spawn("/bin/sh", ["-c", "sleep 30"], {
      stdio: ["pipe", "ignore", "ignore"],
    });
    const runtime = holding(child);
    await expect(runtime.stop()).resolves.toBeUndefined();
    expect(child.signalCode).toBe("SIGTERM");
    // 手上没有子进程时再停一次是空操作，不是失败。
    await expect(runtime.stop()).resolves.toBeUndefined();
  });

  it("退出意图经 fork 通道在信号之前送到：用户退出带 reapSessions，缺省不带", async () => {
    const directory = mkdtempSync(join(tmpdir(), "armadra-quit-intent-"));
    try {
      const received = join(directory, "received");
      const script = join(directory, "core.js");
      writeFileSync(
        script,
        `process.on("message", (m) => require("node:fs").appendFileSync(${JSON.stringify(received)}, JSON.stringify(m) + "\\n"));
process.on("SIGTERM", () => setTimeout(() => process.exit(0), 150));
process.send("up");
setInterval(() => {}, 1000);`,
      );
      for (const reapSessions of [true, false]) {
        const child = fork(script, [], { silent: true });
        await new Promise((done) => child.once("message", done));
        const runtime = holding(child);
        await runtime.stop(reapSessions ? { reapSessions } : {});
      }
      expect(
        readFileSync(received, "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line)),
      ).toEqual([
        { type: "armadra:quit", reapSessions: true },
        { type: "armadra:quit", reapSessions: false },
      ]);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("一次超时的停止只挡住那一次退出，用户看过之后再退就放行", async () => {
    // 走过 SIGKILL 那一支的 core 留下的状态：这里直接摆出那个状态，因为触发它
    // 要等满 12 秒的预算，而这条用例守的是**那之后**的事。超时那一次已经抛出
    // 并弹过对话框；之后 core 早没了，再拒绝就只剩强杀一条路。
    const runtime = new RuntimeProcess();
    (runtime as unknown as { shutdownFailed: boolean }).shutdownFailed = true;
    await expect(runtime.stop()).resolves.toBeUndefined();
    expect(
      (runtime as unknown as { shutdownFailed: boolean }).shutdownFailed,
    ).toBe(false);
  });
});

describe.runIf(unix)("the instance announcement", () => {
  it("is learned from the child's own stdout, among log lines", async () => {
    const child = spawn(
      "/bin/sh",
      [
        "-c",
        "echo 'armadra-runtime instance fake-run-7 build test'; " +
          "echo '  INFO armadra_runtime: listening'; sleep 5",
      ],
      { stdio: ["pipe", "pipe", "ignore"] },
    );
    const runtime = holding(child);
    const deadline = Date.now() + 5_000;
    while (runtime.announcedInstance() === undefined && Date.now() < deadline) {
      await new Promise((done) => setTimeout(done, 20));
    }
    expect(runtime.announcedInstance()).toBe("fake-run-7");
    child.kill("SIGKILL");
    await waitForExit(child, 2_000);
  });
});

describe.runIf(unix)("taking the address back", () => {
  /**
   * A stand-in for the Runtime a previous shell left behind: a script named
   * like the real binary, started with the flag only the shell's own spawn
   * passes, so the process-table check sees what it would see in production.
   */
  function staleStandIn(directory: string): ReturnType<typeof spawn> {
    // 命令行要同时有 `core/main.js` 与 `--desktop-control-stdin`，进程表那一关
    // 看到的就和生产里一样。
    mkdirSync(join(directory, "core"), { recursive: true });
    const program = join(directory, "core", "main.js");
    writeFileSync(program, "#!/bin/sh\nsleep 30\n");
    chmodSync(program, 0o700);
    return spawn(
      program,
      ["--desktop-control-stdin", "--listen", "unix:/tmp/x.sock"],
      {
        stdio: ["ignore", "ignore", "ignore"],
      },
    );
  }

  it("recognises a core a previous shell left, and stops it with SIGTERM", async () => {
    const stale = staleStandIn(temporary());
    const pid = stale.pid as number;
    const commandLine = await processCommandLine(pid);
    expect(commandLine, "the stand-in should be running").toBeDefined();
    expect(commandLine).toContain("--desktop-control-stdin");

    const record: RuntimeRecord = {
      instanceId: "run-0",
      processId: pid,
      socket: "/tmp/x.sock",
      pipe: undefined,
      http: undefined,
    };
    await stopStaleRuntime(record);
    const exit = await waitForExit(stale, 5_000);
    expect(exit, "the stale core ignored the stop request").toBeDefined();
    // SIGTERM，不是 SIGKILL：core 自己的处理才会把 tmux 会话解绑而不是结束掉。
    expect(exit?.signal).toBe("SIGTERM");
  });

  it("never signals a process that is not one of our cores", async () => {
    const other = spawn("/bin/sleep", ["30"], {
      stdio: ["ignore", "ignore", "ignore"],
    });
    const record: RuntimeRecord = {
      instanceId: "run-0",
      processId: other.pid as number,
      socket: "/tmp/x.sock",
      pipe: undefined,
      http: undefined,
    };
    await expect(stopStaleRuntime(record)).rejects.toThrow(
      /not an Armadra core/,
    );
    expect(
      await waitForExit(other, 300),
      "an unrelated process was signalled",
    ).toBeUndefined();
    other.kill("SIGKILL");
    await waitForExit(other, 2_000);

    // A pid nobody holds is a dead record, not a licence to signal pid reuse.
    await expect(
      stopStaleRuntime({
        instanceId: "",
        processId: 0x7fff_fffe,
        socket: undefined,
        pipe: undefined,
        http: undefined,
      }),
    ).rejects.toThrow(/no longer running/);
  });

  it("reads an address as held only while something accepts on it", async () => {
    const socket = join(temporary(), "runtime.sock");
    const address = { kind: "socket", path: socket } as const;
    expect(await addressIsHeld(address)).toBe(false);

    const server = createServer();
    await new Promise<void>((done) => server.listen(socket, done));
    expect(await addressIsHeld(address)).toBe(true);

    // A Runtime that exits leaves the inode behind; a refused connection is
    // what tells the shell the address is its to take.
    await new Promise<void>((done) => server.close(() => done()));
    await expect(waitUntilAddressIsFree(address)).resolves.toBeUndefined();
  });
});

describe("where the shell asks its own Runtime to listen", () => {
  it("is a socket in the data directory off Windows", () => {
    expect(ownedRuntimeAddress("darwin", "/data/armadra")).toEqual({
      kind: "socket",
      path: join("/data/armadra", "runtime.sock"),
    });
  });

  /**
   * Windows: the core refuses `unix:` there (core/listen.ts), so the packaged
   * app asked for one and never opened a window. The pipe name has to be
   * one `parseListenSpec` accepts, stable for a data directory, and different
   * for another directory or another user.
   */
  it("is a named pipe per user and data directory on Windows", () => {
    const address = ownedRuntimeAddress(
      "win32",
      "C:\\Users\\me\\AppData\\Roaming\\Armadra",
    );
    expect(address.kind).toBe("pipe");
    if (address.kind !== "pipe") return;
    expect(address.name).toMatch(/^armadra-runtime-[0-9a-f]{16}$/);
    expect(parseListenSpec(listenArgument(address))).toEqual({
      ok: true,
      spec: { kind: "pipe", name: address.name },
    });
    expect(runtimePipeName("C:\\data", "me")).toBe(
      runtimePipeName("c:\\DATA", "ME"),
    );
    expect(runtimePipeName("C:\\data", "me")).not.toBe(
      runtimePipeName("C:\\other", "me"),
    );
    expect(runtimePipeName("C:\\data", "me")).not.toBe(
      runtimePipeName("C:\\data", "you"),
    );
    expect(localEndpoint(address)).toBe(`\\\\.\\pipe\\${address.name}`);
  });

  it.runIf(process.platform === "win32")(
    "reads a pipe as held only while something accepts on it",
    async () => {
      const address = {
        kind: "pipe",
        name: `armadra-runtime-test-${process.pid}`,
      } as const;
      expect(await addressIsHeld(address)).toBe(false);
      const server = createServer();
      await new Promise<void>((done) =>
        server.listen(localEndpoint(address), done),
      );
      expect(await addressIsHeld(address)).toBe(true);
      await new Promise<void>((done) => server.close(() => done()));
      await expect(waitUntilAddressIsFree(address)).resolves.toBeUndefined();
    },
  );
});

describe("是不是一份打好包的应用", () => {
  it("答案来自 Electron，不是环境变量", () => {
    setPackagedShell(false);
    try {
      expect(isPackagedShell({})).toBe(false);
      expect(isPackagedShell({ ARMADRA_DESKTOP_PACKAGED: "1" })).toBe(true);
      expect(isPackagedShell({ ARMADRA_DESKTOP_PACKAGED: "0" })).toBe(false);
      setPackagedShell(true);
      expect(isPackagedShell({})).toBe(true);
    } finally {
      setPackagedShell(false);
    }
  });
});

describe("the external development Runtime", () => {
  it("defaults to the documented loopback port and honours the override", () => {
    expect(externalRuntimeBase({})).toBe("http://127.0.0.1:43120");
    expect(externalRuntimeBase({ ARMADRA_RUNTIME_PORT: "51000" })).toBe(
      "http://127.0.0.1:51000",
    );
    // Nonsense is not a port; the default is safer than guessing.
    expect(externalRuntimeBase({ ARMADRA_RUNTIME_PORT: "nope" })).toBe(
      "http://127.0.0.1:43120",
    );
    expect(externalRuntimeBase({ ARMADRA_RUNTIME_PORT: "0" })).toBe(
      "http://127.0.0.1:43120",
    );
  });
});

describe("壳启动的 core", () => {
  it("finds the core bundle beside the main bundle in both layouts", () => {
    expect(coreEntry({}, "/app/out/main")).toBe(
      join("/app/out", "core", "main.js"),
    );
    expect(coreEntry({ ARMADRA_CORE_ENTRY: "/elsewhere/main.js" })).toBe(
      "/elsewhere/main.js",
    );
  });

  it("不把回环匿名按主人的开关带给 core（安全审查 L9）", () => {
    const env = coreEnvironment(
      { PATH: "/bin", ARMADRA_LOOPBACK_OWNER: "1" },
      { ARMADRA_BROWSER_DRIVE: "x" },
    );
    expect(env.ARMADRA_LOOPBACK_OWNER).toBeUndefined();
    expect(env.PATH).toBe("/bin");
    expect(env.ARMADRA_BROWSER_DRIVE).toBe("x");
    expect(
      coreEnvironment({}, { ARMADRA_LOOPBACK_OWNER: "1" })
        .ARMADRA_LOOPBACK_OWNER,
    ).toBeUndefined();
  });

  it("孤儿清扫认的是 core 的那段命令行", () => {
    expect(CORE_PROCESS_MARKER).toBe("core/main.js");
  });

  it("coreExecArgv 默认限制新生代半空间，且不覆盖已有配置", () => {
    expect(coreExecArgv([], {})).toEqual(["--max-semi-space-size=16"]);
    expect(coreExecArgv(["--max-semi-space-size=32"], {})).toEqual([
      "--max-semi-space-size=32",
    ]);
    expect(
      coreExecArgv([], { NODE_OPTIONS: "--max-semi-space-size=64" }),
    ).toEqual([]);
  });
});

/**
 * 等自己起的 core 就绪（#656）：慢但一直在输出启动日志的 core 要等到它应答，
 * 只有连续 READY_TIMEOUT_MS 既不应答也不输出才判卡死，另有总上限兜底。
 * 假时钟：每次 sleep 推进时钟，「core」在给定时刻输出、应答或退出。
 */
describe("waiting for the shell's own core", () => {
  const address = { kind: "tcp", authority: "127.0.0.1:1" } as const;
  const ok = (instanceId: string): HealthResponse => ({
    status: "ok",
    version: "0.0.0",
    instanceId,
  });

  function fakeCore(script: {
    /** Clock times (ms since start) at which the core prints a line. */
    outputs?: number[];
    /** Clock time from which `/health` answers as this core. */
    healthyAt?: number;
    /** Clock time at which the child exits. */
    exitsAt?: number;
    /** Something else answering `/health` from the start. */
    foreign?: HealthResponse;
  }) {
    let clock = 0;
    const printed = () =>
      (script.outputs ?? []).filter((at) => at <= clock).at(-1);
    return {
      runtime: {
        announcedInstance: () =>
          (script.outputs ?? []).some((at) => at <= clock) ? "ours" : undefined,
        exitedEarly: () =>
          script.exitsAt !== undefined && clock >= script.exitsAt,
        lastOutputAt: printed,
      },
      deps: {
        now: () => clock,
        health: async () =>
          script.foreign ??
          (script.healthyAt !== undefined && clock >= script.healthyAt
            ? ok("ours")
            : undefined),
        sleep: async (ms: number) => {
          clock += ms;
        },
      },
      elapsed: () => clock,
    };
  }

  it("一个启动慢、但一直在输出的 core 等到它应答为止", async () => {
    // 失败那晚的形态：6 秒才第一行，11 秒才监听，比固定 10 秒的旧期限晚。
    const core = fakeCore({
      outputs: [6_000, 6_500, 9_000, 11_000],
      healthyAt: 11_500,
    });
    const probe = await probeOwnedRuntime(core.runtime, address, core.deps);
    expect(probe).toEqual({ kind: "ours" });
    expect(core.elapsed()).toBeGreaterThan(READY_TIMEOUT_MS);
  });

  it("一个一声不吭的 core 静默满 READY_TIMEOUT_MS 判卡死", async () => {
    const core = fakeCore({});
    const probe = await probeOwnedRuntime(core.runtime, address, core.deps);
    expect(probe).toEqual({ kind: "timedOut", reason: "silent" });
    expect(core.elapsed()).toBe(READY_TIMEOUT_MS);
  });

  it("输出之后再静默，从最后一行起算", async () => {
    const core = fakeCore({ outputs: [3_000, 8_000] });
    const probe = await probeOwnedRuntime(core.runtime, address, core.deps);
    expect(probe).toEqual({ kind: "timedOut", reason: "silent" });
    expect(core.elapsed()).toBe(8_000 + READY_TIMEOUT_MS);
  });

  it("一直输出却始终不应答，到总上限为止", async () => {
    const outputs = Array.from({ length: 200 }, (_, i) => (i + 1) * 1_000);
    const core = fakeCore({ outputs });
    const probe = await probeOwnedRuntime(core.runtime, address, core.deps);
    expect(probe).toEqual({ kind: "timedOut", reason: "ceiling" });
    expect(core.elapsed()).toBe(READY_CEILING_MS);
  });

  it("子进程退出就不再等", async () => {
    const core = fakeCore({ outputs: [1_000], exitsAt: 2_000 });
    const probe = await probeOwnedRuntime(core.runtime, address, core.deps);
    expect(probe).toEqual({ kind: "childExited" });
    expect(core.elapsed()).toBe(2_000);
  });

  it("别的 Runtime 占着地址，自己的 core 一报 id 就判 foreign", async () => {
    const other = ok("someone-else");
    const core = fakeCore({ outputs: [1_000], foreign: other });
    const probe = await probeOwnedRuntime(core.runtime, address, core.deps);
    expect(probe).toEqual({ kind: "foreign", health: other });
    expect(core.elapsed()).toBe(1_000);
  });

  it("两种超时给出不同的说明", () => {
    expect(notReadyMessage({ kind: "timedOut", reason: "silent" })).toMatch(
      /no answer and no output for 10 seconds/,
    );
    expect(notReadyMessage({ kind: "timedOut", reason: "ceiling" })).toMatch(
      /within 60 seconds/,
    );
  });

  it("wakes immediately when runtime progress fires instead of waiting out the poll interval", async () => {
    let healthy = false;
    const listeners = new Set<() => void>();
    let checks = 0;
    const runtime = {
      announcedInstance: () => (healthy ? "ours" : undefined),
      exitedEarly: () => false,
      lastOutputAt: () => Date.now(),
      onProgress: (listener: () => void) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    };
    const started = Date.now();
    const probePromise = probeOwnedRuntime(runtime, address, {
      health: async () => {
        checks += 1;
        if (checks === 1) {
          queueMicrotask(() => {
            healthy = true;
            for (const fn of [...listeners]) fn();
          });
          return undefined;
        }
        return healthy ? ok("ours") : undefined;
      },
    });
    const probe = await probePromise;
    expect(probe).toEqual({ kind: "ours" });
    expect(checks).toBe(2);
    expect(listeners.size).toBe(0);
    expect(Date.now() - started).toBeLessThan(1_000);
  });
});
