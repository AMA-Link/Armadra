import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { PROCESS_CAPABILITY, WORKER_CAPABILITIES } from "./capabilities";
import { OPERATIONS, type OperationContext, capabilityOf } from "./operations";
import { PROC_OPERATIONS, type ProcAdmission } from "./process-worker";
import { type RemotePush, WorkerSession } from "./session";

const unix = process.platform !== "win32";
const directories: string[] = [];
const sessions: WorkerSession[] = [];
afterEach(async () => {
  for (const session of sessions.splice(0)) await session.dispose();
  for (const one of directories.splice(0)) {
    rmSync(one, { recursive: true, force: true });
  }
});

const names = Object.keys(PROC_OPERATIONS);
const open: ProcAdmission = {
  executeGranted: () => true,
  switchOn: () => true,
};

function harness(
  extra: Partial<OperationContext> = {},
  admission: ProcAdmission | null = open,
) {
  const pushed: RemotePush[] = [];
  const session = new WorkerSession((event) => pushed.push(event));
  sessions.push(session);
  const context: OperationContext = {
    service: {} as never,
    freshDiscovery: false,
    session,
    ...(admission === null ? {} : { process: { admission } }),
    ...extra,
  };
  const run = (name: string, root: string, args: Record<string, unknown>) =>
    OPERATIONS[name]!.run(context, root, args);
  return { pushed, run, session, context };
}

async function until(ready: () => boolean): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (!ready()) {
    if (Date.now() > deadline) throw new Error("never became true");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const script = (source: string) => ["-e", source];
const textOf = (pushed: RemotePush[], type: string, procId: string) =>
  Buffer.concat(
    pushed
      .filter((event) => event.type === type && event.procId === procId)
      .map((event) => Buffer.from(event.data as string, "base64")),
  ).toString("utf8");
const exited = (pushed: RemotePush[], procId: string) =>
  pushed.find((event) => event.type === "proc.exit" && event.procId === procId);

describe("proc.* registration", () => {
  it("is in the operation table behind remote.process.v1 and never replayed", () => {
    expect(names.sort()).toEqual([
      "proc.closeStdin",
      "proc.kill",
      "proc.probe",
      "proc.spawn",
      "proc.stdin",
    ]);
    for (const name of names) {
      expect(OPERATIONS[name]).toBeDefined();
      // 只读的探测可以重放，其余是进程操作。
      expect(OPERATIONS[name]!.replay).toBe(name === "proc.probe");
      expect(capabilityOf(name)).toBe(PROCESS_CAPABILITY);
    }
    expect(WORKER_CAPABILITIES).toContain(PROCESS_CAPABILITY);
  });
});

describe("proc.* admission is the term.* admission", () => {
  const spawnArgs = { procId: "a", program: process.execPath, args: [] };

  it("refuses every operation without the host:execute grant", async () => {
    const { run } = harness(
      {},
      { executeGranted: () => false, switchOn: () => true },
    );
    for (const name of names) {
      await expect(run(name, "/", spawnArgs)).rejects.toMatchObject({
        status: 403,
        code: "host_forbidden",
      });
    }
  });

  it("refuses every operation while host.allowExecute is off", async () => {
    const { run } = harness(
      {},
      { executeGranted: () => true, switchOn: () => false },
    );
    for (const name of names) {
      await expect(run(name, "/", spawnArgs)).rejects.toMatchObject({
        status: 403,
        code: "host_disabled",
      });
    }
  });

  it("reads the switch afresh from the data directory on each request", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "armadra-proc-gate-"));
    directories.push(dataDir);
    const stateDir = join(dataDir, "worker-state", "device-1");
    mkdirSync(stateDir, { recursive: true });
    const settings = join(dataDir, "worker-settings.json");
    const { run } = harness({ stateDir, workerMode: "paired" }, null);
    const ask = () => run("proc.kill", "/", { procId: "nothing" });
    await expect(ask()).rejects.toMatchObject({ code: "host_disabled" });
    writeFileSync(settings, JSON.stringify({ host: { allowExecute: true } }));
    await expect(ask()).resolves.toBeNull();
    writeFileSync(settings, JSON.stringify({ host: { allowExecute: false } }));
    await expect(ask()).rejects.toMatchObject({ code: "host_disabled" });
  });

  it("fails closed on an unknown or missing worker mode", async () => {
    for (const mode of [undefined, "bogus", "PAIRED", ""]) {
      const { run } = harness(
        { stateDir: "/data/worker-state/dev", workerMode: mode as never },
        null,
      );
      for (const name of names) {
        await expect(run(name, "/", spawnArgs)).rejects.toMatchObject({
          status: 403,
          code: "host_forbidden",
        });
      }
    }
  });

  it("starts nothing when refused", async () => {
    const { run, pushed } = harness({ workerMode: "paired" }, null);
    await expect(
      run("proc.spawn", tmpdir(), {
        procId: "x",
        program: process.execPath,
        args: script("process.exit(0)"),
      }),
    ).rejects.toMatchObject({ code: "host_disabled" });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(pushed).toEqual([]);
  });

  it("ssh mode has no such gates", async () => {
    const { run, pushed } = harness({ workerMode: "ssh" }, null);
    await run("proc.spawn", tmpdir(), {
      procId: "s",
      program: process.execPath,
      args: script("process.stdout.write('ok')"),
    });
    await until(() => exited(pushed, "s") !== undefined);
    expect(textOf(pushed, "proc.stdout", "s")).toBe("ok");
  });
});

describe("proc.spawn", () => {
  it("runs a program and pushes its output in order, then the exit", async () => {
    const { run, pushed } = harness();
    const answer = (await run("proc.spawn", tmpdir(), {
      procId: "p1",
      program: process.execPath,
      args: script(
        "process.stdout.write('out');process.stderr.write('err');process.exitCode=3",
      ),
    })) as { pid: number };
    expect(answer.pid).toBeGreaterThan(0);
    await until(() => exited(pushed, "p1") !== undefined);
    expect(textOf(pushed, "proc.stdout", "p1")).toBe("out");
    expect(textOf(pushed, "proc.stderr", "p1")).toBe("err");
    expect(exited(pushed, "p1")).toMatchObject({ code: 3 });
    // 退出是最后一帧。
    expect(pushed[pushed.length - 1]?.type).toBe("proc.exit");
    expect(pushed.filter((event) => event.type === "proc.stdout")[0]?.seq).toBe(
      1,
    );
  });

  it("slices large output into numbered frames", async () => {
    const { run, pushed } = harness();
    await run("proc.spawn", tmpdir(), {
      procId: "big",
      program: process.execPath,
      args: script("process.stdout.write('x'.repeat(200000))"),
    });
    await until(() => exited(pushed, "big") !== undefined);
    const frames = pushed.filter((event) => event.type === "proc.stdout");
    expect(frames.length).toBeGreaterThan(3);
    expect(frames.map((event) => event.seq)).toEqual(
      frames.map((_, index) => index + 1),
    );
    expect(textOf(pushed, "proc.stdout", "big")).toHaveLength(200000);
  });

  it("writes stdin in order and closes it", async () => {
    const { run, pushed } = harness();
    await run("proc.spawn", tmpdir(), {
      procId: "cat",
      program: process.execPath,
      args: script("process.stdin.pipe(process.stdout)"),
    });
    for (const part of ["one ", "two ", "three"]) {
      await run("proc.stdin", "/", {
        procId: "cat",
        data: Buffer.from(part).toString("base64"),
      });
    }
    await run("proc.closeStdin", "/", { procId: "cat" });
    await until(() => exited(pushed, "cat") !== undefined);
    expect(textOf(pushed, "proc.stdout", "cat")).toBe("one two three");
  });

  it("passes the argument array as is, without a shell", async () => {
    const { run, pushed } = harness();
    const dangerous = "a b; touch /tmp/never-created-by-armadra $(id) `id` '\"";
    await run("proc.spawn", tmpdir(), {
      procId: "argv",
      program: process.execPath,
      args: [
        ...script("console.log(JSON.stringify(process.argv.slice(1)))"),
        dangerous,
        "*",
      ],
    });
    await until(() => exited(pushed, "argv") !== undefined);
    expect(JSON.parse(textOf(pushed, "proc.stdout", "argv"))).toEqual([
      dangerous,
      "*",
    ]);
  });

  it("layers the request env over the host's own, without ELECTRON_RUN_AS_NODE", async () => {
    const { run, pushed } = harness({
      process: {
        admission: open,
        environment: {
          PATH: process.env.PATH,
          ELECTRON_RUN_AS_NODE: "1",
          FROM_HOST: "host",
          OVERRIDDEN: "host",
        },
      },
    });
    await run("proc.spawn", tmpdir(), {
      procId: "env",
      program: process.execPath,
      args: script(
        "const e=process.env;console.log([String(e.ELECTRON_RUN_AS_NODE),e.FROM_HOST,e.OVERRIDDEN,e.FROM_CONTROLLER].join('|'))",
      ),
      env: [
        ["OVERRIDDEN", "request"],
        ["FROM_CONTROLLER", "yes"],
      ],
    });
    await until(() => exited(pushed, "env") !== undefined);
    expect(textOf(pushed, "proc.stdout", "env").trim()).toBe(
      "undefined|host|request|yes",
    );
  });

  it("never puts an env value or an argument in a refusal", async () => {
    const { run } = harness();
    const secret = "tok-SECRET-0123456789";
    const failures = await Promise.all([
      run("proc.spawn", tmpdir(), {
        procId: "bad",
        program: process.execPath,
        env: [["BAD-NAME", secret]],
      }).catch((error: Error) => error),
      run("proc.spawn", join(tmpdir(), "no-such-dir"), {
        procId: "bad2",
        program: process.execPath,
        args: [secret],
        env: [["OK", secret]],
      }).catch((error: Error) => error),
      run("proc.spawn", tmpdir(), {
        procId: "bad3",
        program: "no-such-program-armadra",
        args: [secret],
        env: [["OK", secret]],
      }).catch((error: Error) => error),
    ]);
    for (const failure of failures) {
      expect(failure).toBeInstanceOf(Error);
      expect((failure as Error).message).not.toContain(secret);
    }
  });

  it("refuses a missing directory instead of starting in the home directory", async () => {
    const { run } = harness();
    await expect(
      run("proc.spawn", join(tmpdir(), "armadra-no-such-dir"), {
        procId: "nodir",
        program: process.execPath,
      }),
    ).rejects.toMatchObject({ status: 404, code: "cwd_missing" });
  });

  it("answers program_not_found for an uninstalled program", async () => {
    const { run } = harness();
    await expect(
      run("proc.spawn", tmpdir(), {
        procId: "nop",
        program: "armadra-no-such-adapter",
      }),
    ).rejects.toMatchObject({ status: 404, code: "program_not_found" });
  });

  it("only takes a name or an absolute path as the program", async () => {
    const { run } = harness();
    for (const program of ["./adapter", "bin/adapter", "..\\adapter", "a\nb"]) {
      await expect(
        run("proc.spawn", tmpdir(), { procId: "rel", program }),
      ).rejects.toMatchObject({ status: 400 });
    }
    await expect(
      run("proc.spawn", tmpdir(), { procId: "bad id!", program: "x" }),
    ).rejects.toMatchObject({ status: 400 });
  });

  it("refuses a reused procId", async () => {
    const { run } = harness();
    const args = {
      procId: "dup",
      program: process.execPath,
      args: script("setInterval(()=>{},1000)"),
    };
    await run("proc.spawn", tmpdir(), args);
    await expect(run("proc.spawn", tmpdir(), args)).rejects.toMatchObject({
      status: 409,
    });
  });
});

describe("proc.kill and the session's end", () => {
  const alive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  it.runIf(unix)("ends the whole process tree", async () => {
    const { run, pushed } = harness();
    await run("proc.spawn", tmpdir(), {
      procId: "tree",
      program: process.execPath,
      args: script(
        "const c=require('node:child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});console.log(c.pid);setInterval(()=>{},1000)",
      ),
    });
    await until(() => textOf(pushed, "proc.stdout", "tree").includes("\n"));
    const child = Number(textOf(pushed, "proc.stdout", "tree").trim());
    expect(alive(child)).toBe(true);
    await run("proc.kill", "/", { procId: "tree" });
    await until(() => exited(pushed, "tree") !== undefined);
    await until(() => !alive(child));
    expect(exited(pushed, "tree")).toMatchObject({ signal: "SIGTERM" });
  });

  it("answers success for a process that is already gone", async () => {
    const { run } = harness();
    await expect(run("proc.kill", "/", { procId: "gone" })).resolves.toBeNull();
    await expect(
      run("proc.stdin", "/", { procId: "gone", data: "AA==" }),
    ).rejects.toMatchObject({ status: 404, code: "proc_gone" });
  });

  it.runIf(unix)("leaves no orphan when the Worker session ends", async () => {
    const { run, pushed, session } = harness();
    const { pid } = (await run("proc.spawn", tmpdir(), {
      procId: "orphan",
      program: process.execPath,
      args: script("setInterval(()=>{},1000)"),
    })) as { pid: number };
    expect(alive(pid)).toBe(true);
    await session.dispose();
    await until(() => !alive(pid));
    expect(pushed.filter((event) => event.type === "proc.exit")).toEqual([]);
  });
});

describe("proc.probe", () => {
  it.skipIf(!unix)(
    "answers path and version from the target's own PATH, null when absent",
    async () => {
      const bin = mkdtempSync(join(tmpdir(), "armadra-probe-"));
      directories.push(bin);
      writeFileSync(
        join(bin, "fakecli"),
        "#!/bin/sh\necho 'fakecli 2.5.1 (test)'\n",
        { mode: 0o755 },
      );
      const { run } = harness({
        process: {
          admission: open,
          environment: { PATH: bin, HOME: bin },
        },
      });
      const answer = (await run("proc.probe", "/", {
        programs: [{ program: "fakecli" }, { program: "nothing-here" }],
      })) as {
        platform: string;
        programs: Record<
          string,
          { path: string | null; version: string | null }
        >;
      };
      expect(answer.platform).toBe(process.platform);
      expect(answer.programs.fakecli?.path).toBe(join(bin, "fakecli"));
      expect(answer.programs.fakecli?.version).toBe("2.5.1");
      expect(answer.programs["nothing-here"]).toEqual({
        path: null,
        version: null,
      });
    },
  );

  it("is refused by the same two doors as every proc.* operation", async () => {
    const closed = harness(
      {},
      { executeGranted: () => true, switchOn: () => false },
    );
    await expect(
      closed.run("proc.probe", "/", { programs: [{ program: "x" }] }),
    ).rejects.toMatchObject({ status: 403, code: "host_disabled" });
    const denied = harness(
      {},
      { executeGranted: () => false, switchOn: () => true },
    );
    await expect(
      denied.run("proc.probe", "/", { programs: [] }),
    ).rejects.toMatchObject({ status: 403, code: "host_forbidden" });
  });

  it("rejects relative paths, escaping locate entries and oversized lists", async () => {
    const { run } = harness();
    await expect(
      run("proc.probe", "/", { programs: [{ program: "./x" }] }),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      run("proc.probe", "/", {
        programs: [{ program: "x", locate: ["../escape"] }],
      }),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      run("proc.probe", "/", {
        programs: Array.from({ length: 33 }, () => ({ program: "x" })),
      }),
    ).rejects.toMatchObject({ status: 400 });
  });
});
