import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  type Attachment,
  type BackendNotice,
  type BackendRef,
  type SessionKey,
  type TerminalBackend,
  type TerminalSpec,
  type AdoptableBackend,
  type BackendKind,
  type BackendCapabilities,
  type ForegroundInfo,
  notFound,
  sessionKey,
} from "./backend";
import { DirectBackend } from "./direct";
import { OPERATIONS, type OperationContext } from "../remote/operations";
import type { RemoteListener } from "../remote/execute";
import { WorkerSession } from "../remote/session";
import {
  type WorkerTerminalSpec,
  WorkerBackend,
  composeRef,
  parseRef,
} from "./worker-backend";

const HOST = "p-" + "a".repeat(32);

/** 假会话宿主：进程内、活得比 Worker 久、attach 时回放历史。 */
class FakeSessionHost implements AdoptableBackend {
  readonly kind: BackendKind = "sessionHost";
  readonly sessions = new Map<
    string,
    { screen: string; generation: number; size: string }
  >();
  private readonly watchers = new Map<
    number,
    { key: string; sink: (chunk: Buffer, replay?: boolean) => void }
  >();
  private sinks: ((notice: BackendNotice) => void)[] = [];
  private next = 1;
  detachAllCalls = 0;

  async create(spec: TerminalSpec) {
    this.sessions.set(spec.sessionKey, {
      screen: "",
      generation: spec.generation,
      size: `${spec.size.cols}x${spec.size.rows}`,
    });
    return {
      sessionKey: spec.sessionKey,
      generation: spec.generation,
      backendRef: spec.sessionKey,
      pid: 4242,
    };
  }
  async list(): Promise<BackendRef[]> {
    return [...this.sessions.keys()].map((name) => ({
      name,
      attached: false,
    }));
  }
  async adopt(key: SessionKey): Promise<number | undefined> {
    return this.sessions.has(key) ? 4242 : undefined;
  }
  private need(key: string) {
    const session = this.sessions.get(key);
    if (session === undefined) throw notFound("gone");
    return session;
  }
  async attach(
    key: SessionKey,
    _generation: number,
    _size: unknown,
  ): Promise<Attachment> {
    const session = this.need(key);
    const id = this.next++;
    return {
      attachmentId: id,
      generation: session.generation,
      onData: (sink) => {
        this.watchers.set(id, { key, sink });
        if (session.screen !== "") sink(Buffer.from(session.screen), true);
      },
      onExit: () => {},
    };
  }
  async detach(_key: SessionKey, id: number): Promise<void> {
    this.watchers.delete(id);
  }
  private emit(key: string, text: string): void {
    const session = this.need(key);
    session.screen += text;
    for (const watcher of this.watchers.values()) {
      if (watcher.key === key) watcher.sink(Buffer.from(text));
    }
  }
  async input(key: SessionKey, bytes: Buffer): Promise<void> {
    this.emit(key, bytes.toString("utf8"));
  }
  async paste(key: SessionKey, text: string): Promise<void> {
    this.emit(key, `[paste:${text}]`);
  }
  async resize(key: SessionKey, size: { cols: number; rows: number }) {
    this.need(key).size = `${size.cols}x${size.rows}`;
  }
  async capture(key: SessionKey): Promise<string> {
    return this.need(key).screen;
  }
  async signal(key: SessionKey): Promise<void> {
    this.emit(key, "^C");
  }
  async terminate(key: SessionKey, mode: string): Promise<void> {
    if (mode !== "session") return;
    this.need(key);
    this.sessions.delete(key);
    for (const sink of this.sinks) {
      sink({ type: "exited", key, generation: 1, exitCode: 0 });
    }
  }
  async getForeground(): Promise<ForegroundInfo> {
    return { pid: 7, command: "fake", children: [] };
  }
  getCapabilities(): BackendCapabilities {
    return {
      kind: "sessionHost",
      persistent: true,
      redrawsOnAttach: true,
      usable: true,
    };
  }
  async scroll(): Promise<void> {}
  async destroyByReference(ref: string): Promise<void> {
    this.sessions.delete(ref);
  }
  async setDormant(): Promise<void> {}
  notices(listener: (notice: BackendNotice) => void): void {
    this.sinks.push(listener);
  }
  async detachAll(): Promise<void> {
    this.detachAllCalls += 1;
    this.watchers.clear();
  }
}

/** 一个进程内的「目标机」：每次 restart 是一个新 Worker 会话，内层后端按工厂来。 */
function loopback(makeInner: () => TerminalBackend) {
  const listeners = new Set<RemoteListener>();
  let session = new WorkerSession(push);
  let inner = makeInner();
  let reachable = true;
  function push(event: { type: string; [field: string]: unknown }): void {
    for (const listener of listeners) listener.event?.(HOST, "control", event);
  }
  const context = (): OperationContext => ({
    service: {} as never,
    freshDiscovery: false,
    session,
    terminal: {
      backend: () => inner,
      admission: { executeGranted: () => true, switchOn: () => true },
    },
  });
  const backend = new WorkerBackend({
    call: async (hostId, operation, root, args) => {
      if (!reachable) {
        throw Object.assign(new Error("offline"), {
          status: 503,
          code: "unavailable",
        });
      }
      expect(hostId).toBe(HOST);
      const entry = OPERATIONS[operation];
      if (entry === undefined) throw new Error(`no ${operation}`);
      return await entry.run(context(), root, args);
    },
    listen: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  });
  return {
    backend,
    get inner() {
      return inner;
    },
    setReachable(value: boolean) {
      reachable = value;
    },
    /** 链路断了又起来：Worker 是新进程，目标机后端按 keepInner 决定还在不在。 */
    async reconnect(keepInner: boolean) {
      await session.dispose();
      session = new WorkerSession(push);
      if (!keepInner) inner = makeInner();
      for (const listener of listeners) listener.connected?.(HOST, "control");
      await backend.resync(HOST);
    },
    inject(event: { type: string; [field: string]: unknown }) {
      push(event);
    },
  };
}

function spec(cwd: string, command?: string): WorkerTerminalSpec {
  return {
    sessionKey: sessionKey("node-w"),
    workspaceId: "ws",
    generation: 1,
    cwd,
    shell: "/bin/sh",
    ...(command === undefined ? {} : { command }),
    args: [],
    env: [["ARMADRA_NODE_ID", "node-w"]],
    size: { cols: 80, rows: 24 },
    workerHostId: HOST,
  };
}

async function waitFor(
  check: () => boolean,
  what: string,
  timeoutMs = 5000,
): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function collect(attachment: Attachment) {
  const chunks: { text: string; replay: boolean }[] = [];
  const exits: (number | undefined)[] = [];
  attachment.onData((chunk, replay) =>
    chunks.push({ text: chunk.toString("utf8"), replay: replay === true }),
  );
  attachment.onExit((code) => exits.push(code));
  return {
    text: () => chunks.map((one) => one.text).join(""),
    chunks,
    exits,
  };
}

const unix = process.platform !== "win32";
let directory: string | undefined;
afterEach(() => {
  if (directory !== undefined)
    rmSync(directory, { recursive: true, force: true });
  directory = undefined;
});

const inners: {
  name: string;
  skip: boolean;
  make: () => TerminalBackend;
  command: string | undefined;
}[] = [
  {
    name: "direct",
    skip: !unix,
    make: () => new DirectBackend(),
    command: "cat",
  },
  {
    name: "fake sessionHost",
    skip: false,
    make: () => new FakeSessionHost(),
    command: undefined,
  },
];

describe("worker reference", () => {
  it("round-trips host, inner kind and inner name", () => {
    const ref = composeRef(HOST, "tmux", "armadra-ws-key-1");
    expect(parseRef(ref)).toEqual({
      hostId: HOST,
      kind: "tmux",
      inner: "armadra-ws-key-1",
    });
    expect(parseRef("nonsense")).toBeUndefined();
    expect(parseRef(`${HOST}:tmux:`)).toBeUndefined();
  });
});

for (const inner of inners) {
  describe.skipIf(inner.skip)(`worker backend over ${inner.name}`, () => {
    it("create, attach, input, paste, resize, capture, terminate", async () => {
      directory = mkdtempSync(join(tmpdir(), "armadra-worker-term-"));
      const rig = loopback(inner.make);
      const backend = rig.backend;
      const exited: BackendNotice[] = [];
      backend.notices((notice) => exited.push(notice));
      const key = sessionKey("node-w");

      const handle = await backend.create(spec(directory, inner.command));
      expect(handle.backendRef?.startsWith(`${HOST}:`)).toBe(true);
      expect(backend.getCapabilities().kind).toBe("worker");
      expect((await backend.list()).map((one) => one.name)).toContain(
        handle.backendRef,
      );

      const attachment = await backend.attach(key, 1, { cols: 80, rows: 24 });
      const seen = collect(attachment);
      await backend.input(key, Buffer.from("hello-worker\n"));
      await waitFor(() => seen.text().includes("hello-worker"), "echo");

      await backend.paste(key, "pasted-text", false);
      await waitFor(() => seen.text().includes("pasted-text"), "paste");

      await backend.resize(key, { cols: 100, rows: 30 });
      const screen = await backend.capture(key, 50, false);
      expect(screen).toContain("hello-worker");

      await backend.detach(key, attachment.attachmentId);
      await backend.terminate(key, "session");
      if (inner.name !== "direct") expect(exited.length).toBeGreaterThan(0);
      await expect(backend.input(key, Buffer.from("x"))).rejects.toMatchObject({
        status: 404,
      });
      await backend.detachAll();
    });

    it("resumes after the link drops and comes back", async () => {
      directory = mkdtempSync(join(tmpdir(), "armadra-worker-term-"));
      const rig = loopback(inner.make);
      const backend = rig.backend;
      const key = sessionKey("node-w");
      await backend.create(spec(directory, inner.command));
      const seen = collect(
        await backend.attach(key, 1, { cols: 80, rows: 24 }),
      );
      await backend.input(key, Buffer.from("before\n"));
      await waitFor(() => seen.text().includes("before"), "first echo");

      // 链路断：请求答 503，会话不动。
      rig.setReachable(false);
      await expect(backend.input(key, Buffer.from("x"))).rejects.toMatchObject({
        status: 503,
      });
      rig.setReachable(true);

      if (inner.name === "direct") {
        // direct 的会话随 Worker 进程一起没了：接回对账里没有它。
        const notices: BackendNotice[] = [];
        backend.notices((notice) => notices.push(notice));
        await rig.reconnect(false);
        expect(notices).toMatchObject([
          { type: "exited", reason: "host_lost" },
        ]);
        expect(seen.exits).toEqual([undefined]);
        return;
      }
      await rig.reconnect(true);
      await backend.input(key, Buffer.from("after\n"));
      await waitFor(() => seen.text().includes("after"), "echo after resume");
      // 续接先复位，再重画一次旧屏幕，旧内容不叠两份。
      const reset = seen.chunks.findIndex((one) => one.text === "\u001bc");
      expect(reset).toBeGreaterThan(0);
      const replayed = seen.chunks
        .slice(reset + 1)
        .filter((one) => one.replay)
        .map((one) => one.text)
        .join("");
      expect(replayed).toContain("before");
      await backend.detachAll();
    });
  });
}

describe("worker backend: reconciliation", () => {
  it("ends a session the host no longer has as host_lost", async () => {
    const rig = loopback(() => new FakeSessionHost());
    const backend = rig.backend;
    const key = sessionKey("node-w");
    const notices: BackendNotice[] = [];
    backend.notices((notice) => notices.push(notice));
    await backend.create(spec("/"));
    const seen = collect(await backend.attach(key, 1, { cols: 80, rows: 24 }));
    // 目标机重启：会话没了，内层后端是新的。
    await rig.reconnect(false);
    expect(notices).toEqual([
      { type: "exited", key, generation: 1, reason: "host_lost" },
    ]);
    expect(seen.exits).toEqual([undefined]);
    await expect(backend.capture(key, 10, false)).rejects.toMatchObject({
      status: 404,
    });
  });

  it("adopts a surviving session by reference after a restart of this core", async () => {
    const shared = new FakeSessionHost();
    const first = loopback(() => shared);
    const key = sessionKey("node-w");
    const handle = await first.backend.create(spec("/"));
    await first.backend.input(key, Buffer.from("kept"));

    // 控制端重启：新的 WorkerBackend，只剩数据库里的 backend_ref。
    const second = loopback(() => shared);
    // 没有登记的主机时启动对账什么也不问。
    expect(await second.backend.list()).toEqual([]);
    const pid = await second.backend.adopt(key, handle.backendRef as string, 1);
    expect(pid).toBe(4242);
    expect(await second.backend.capture(key, 10, false)).toContain("kept");
    await expect(
      second.backend.adopt(
        sessionKey("other"),
        composeRef(HOST, "sessionHost", "other"),
        1,
      ),
    ).rejects.toMatchObject({ status: 404 });
  });

  it("re-attaches when an output frame is missing", async () => {
    const rig = loopback(() => new FakeSessionHost());
    const key = sessionKey("node-w");
    await rig.backend.create(spec("/"));
    const attachment = await rig.backend.attach(key, 1, { cols: 80, rows: 24 });
    const seen = collect(attachment);
    await rig.backend.input(key, Buffer.from("one"));
    await waitFor(() => seen.text().includes("one"), "first frame");
    rig.inject({
      type: "term.output",
      key,
      attachmentId: attachment.attachmentId,
      seq: 99,
      data: Buffer.from("hole").toString("base64"),
      replay: false,
    });
    await waitFor(() => seen.text().includes("\u001bc"), "reset after a gap");
    expect(seen.text()).not.toContain("hole");
  });
});
