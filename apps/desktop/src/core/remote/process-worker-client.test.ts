import { tmpdir } from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import { type ProcLoopback, procLoopback } from "./process-worker.fixture";

const loops: ProcLoopback[] = [];
afterEach(async () => {
  for (const loop of loops.splice(0)) {
    loop.client.close();
    await loop.session.dispose();
  }
});

const loopback = () => {
  const loop = procLoopback();
  loops.push(loop);
  return loop;
};
const script = (source: string) => ["-e", source];
const read = async (stream: NodeJS.ReadableStream): Promise<string> => {
  const parts: Buffer[] = [];
  for await (const chunk of stream) parts.push(chunk as Buffer);
  return Buffer.concat(parts).toString("utf8");
};

describe("RemoteProcesses", () => {
  it("gives a process with stdin, stdout and stderr streams", async () => {
    const loop = loopback();
    const proc = await loop.client.spawn(loop.hostId, {
      program: process.execPath,
      args: script(
        "process.stdin.on('data',d=>process.stdout.write(String(d).toUpperCase()));process.stdin.on('end',()=>{process.stderr.write('bye');process.exitCode=7})",
      ),
      cwd: tmpdir(),
      env: [],
    });
    expect(proc.pid).toBeGreaterThan(0);
    const out = read(proc.stdout);
    const err = read(proc.stderr);
    proc.stdin.write("hello ");
    proc.stdin.write(Buffer.alloc(2_500_000, "a")); // 跨过 1 MiB 的切片
    proc.stdin.end("tail");
    const exit = await proc.exited;
    expect(exit).toMatchObject({ code: 7 });
    const text = await out;
    expect(text.startsWith("HELLO A")).toBe(true);
    expect(text).toHaveLength(6 + 2_500_000 + 4);
    expect(text.endsWith("AAATAIL")).toBe(true);
    expect(await err).toBe("bye");
    // 切片按顺序落地：每次 proc.stdin 都在上一次答复之后。
    expect(
      loop.calls.filter((call) => call.operation === "proc.stdin").length,
    ).toBeGreaterThanOrEqual(3);
    expect(
      loop.calls.filter((call) => call.operation === "proc.closeStdin"),
    ).toHaveLength(1);
  });

  it("carries only the given environment across, not the controller's", async () => {
    const loop = loopback();
    process.env.ARMADRA_PROC_TEST_CONTROLLER_ONLY = "secret";
    try {
      const proc = await loop.client.spawn(loop.hostId, {
        program: process.execPath,
        args: script(
          "console.log(process.env.GIVEN, process.env.ARMADRA_PROC_TEST_CONTROLLER_ONLY)",
        ),
        cwd: tmpdir(),
        env: [["GIVEN", "yes"]],
      });
      // Worker 与控制端在这个回路里是同一个进程，所以子进程会看到它的环境；
      // 这里验的是线上的请求：控制端没有把自己的环境放进 `proc.spawn`。
      expect(await read(proc.stdout)).toContain("yes");
      const sent = JSON.stringify(
        loop.calls.filter((call) => call.operation === "proc.spawn"),
      );
      expect(sent).not.toContain("secret");
    } finally {
      delete process.env.ARMADRA_PROC_TEST_CONTROLLER_ONLY;
    }
  });

  it("kills the remote tree and settles exited", async () => {
    const loop = loopback();
    const proc = await loop.client.spawn(loop.hostId, {
      program: process.execPath,
      args: script("setInterval(()=>{},1000)"),
      cwd: tmpdir(),
      env: [],
    });
    await proc.kill();
    const exit = await proc.exited;
    expect(exit.linkLost).toBeUndefined();
    // Windows 的 taskkill 让进程以退出码 1 结束，POSIX 是信号：只看它确实结束了。
    expect(exit.error).toBeUndefined();
  });

  it("ends every process of a host as linkLost when the link drops", async () => {
    const loop = loopback();
    const proc = await loop.client.spawn(loop.hostId, {
      program: process.execPath,
      args: script("setInterval(()=>{},1000)"),
      cwd: tmpdir(),
      env: [],
    });
    await loop.drop();
    await expect(proc.exited).resolves.toEqual({
      code: null,
      signal: null,
      linkLost: true,
    });
    expect(await read(proc.stdout)).toBe("");
  });

  it("ends a stream that lost a frame instead of handing over a hole", async () => {
    const loop = loopback();
    let seen = 0;
    loop.filter = (event) => {
      if (event.type !== "proc.stdout") return true;
      seen += 1;
      return seen !== 2; // 丢第二帧
    };
    const proc = await loop.client.spawn(loop.hostId, {
      program: process.execPath,
      args: script(
        "process.stdout.write('a'.repeat(100000));setInterval(()=>{},1000)",
      ),
      cwd: tmpdir(),
      env: [],
    });
    await expect(proc.exited).resolves.toMatchObject({ error: "stream_gap" });
    await loop.session.dispose();
  });

  it("passes the Worker's refusal on as is", async () => {
    const loop = loopback();
    await expect(
      loop.client.spawn(loop.hostId, {
        program: "armadra-no-such-adapter",
        args: [],
        cwd: tmpdir(),
        env: [],
      }),
    ).rejects.toMatchObject({ code: "program_not_found" });
    await expect(
      loop.client.spawn(loop.hostId, {
        program: process.execPath,
        args: [],
        cwd: "/armadra/no/such/dir",
        env: [],
      }),
    ).rejects.toMatchObject({ code: "cwd_missing" });
  });
});
