/**
 * 配对通道上的 Worker（契约 §143），不需要真的两台电脑：被控端是本进程里的
 * `WorkerLinkHost`，挂在回环 `ws` 服务器上；Worker 是本机的真子进程（core 的真
 * 入口打成的包）；控制端是真的 `RemoteWorker`，传输换成 `PairedTransport`。
 * 帧、握手、重放规则与 SSH 那条路是同一份代码，这里测的是传输之上的一切仍成立，
 * 以及准入、替换、断开这些只属于配对通道的规矩。
 */

import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import type { AddressInfo } from "node:net";

import { WebSocketServer, WebSocket as Ws } from "ws";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "vitest";

import { CoreFailure } from "../http/errors";
import type { CoreRequest } from "../http/router";
import { runAs, type RequestIdentity } from "../identity/gate";
import { temporary, type Temporary } from "../files/workspace.fixture";
import { LINK_CAPABILITY, WorkerLinkHost } from "./link-host";
import { type LinkSupport, PairedTransport } from "./paired-transport";
import type { SocketLike } from "./transport";
import { RemoteError, RemoteWorker } from "./worker";
import { disposeWorkerBundle, spawnWorker } from "./worker.fixture";

const SOURCE = "a".repeat(32);

const owner: RequestIdentity = {
  subject: { principalId: "", kind: "owner", scopes: [] },
  device: { deviceId: "controller-1", deviceName: "Mac" },
};

let start: () => ChildProcess;
beforeAll(async () => {
  start = await spawnWorker();
}, 120_000);
afterAll(() => disposeWorkerBundle());

/** 一个不说话的 Worker：只为看进程的起落。 */
function idleChild(): ChildProcess {
  return spawn(process.execPath, ["-e", "process.stdin.resume()"], {
    stdio: ["pipe", "pipe", "pipe"],
  });
}

interface Harness {
  server: Server;
  sockets: WebSocketServer;
  host: WorkerLinkHost;
  allowed: { value: boolean };
  children: ChildProcess[];
  closed: { code: number; reason: string }[];
  url: string;
}

async function harness(
  spawnChild: () => ChildProcess,
  identity: RequestIdentity | undefined = owner,
): Promise<Harness> {
  const allowed = { value: true };
  const children: ChildProcess[] = [];
  const host = new WorkerLinkHost({
    allowed: () => allowed.value,
    dataDir: "/nonexistent",
    graceMs: 200,
    spawnWorker: () => {
      const child = spawnChild();
      children.push(child);
      return child;
    },
  });
  const server = createServer();
  const sockets = new WebSocketServer({ server });
  sockets.on("connection", (socket, request) => {
    const query = new URL(request.url ?? "/", "http://x").searchParams;
    const core = { query } as unknown as CoreRequest;
    const attach = () => host.attach(socket, core);
    if (identity === undefined) attach();
    else runAs(identity, attach);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    server,
    sockets,
    host,
    allowed,
    children,
    closed: [],
    url: `ws://127.0.0.1:${port}`,
  };
}

function stop(h: Harness): void {
  for (const client of h.sockets.clients) client.terminate();
  h.sockets.close();
  h.server.close();
  for (const child of h.children) if (child.exitCode === null) child.kill();
}

function support(h: Harness, over: Partial<LinkSupport> = {}): LinkSupport {
  return {
    endpoint: async () => ({
      address: { base: "https://peer.test", fingerprint: "" },
      session: {
        accessToken: "access-secret",
        httpBase: "https://peer.test",
        wsBase: h.url,
        via: "direct",
      },
    }),
    peer: {
      capabilities: async () => [LINK_CAPABILITY],
      authed: async (_address, method, path) =>
        method === "POST" && path.endsWith("ws-ticket")
          ? { ticket: "ticket-1" }
          : { enabled: h.allowed.value },
    },
    connect: async (url) => new Ws(url) as unknown as SocketLike,
    ...over,
  };
}

function worker(h: Harness, over: Partial<LinkSupport> = {}): RemoteWorker {
  const resolved = support(h, over);
  return new RemoteWorker({
    dataDir: "/nonexistent",
    host: { id: `p-${SOURCE}`, name: "Windows" },
    version: "0.1.0",
    transport: new PairedTransport(SOURCE, "Windows", () => resolved),
  });
}

describe("Worker over the paired channel", () => {
  let h: Harness;
  let dir: Temporary;
  beforeEach(async () => {
    h = await harness(() => start());
    dir = temporary("armadra-link-");
  });
  afterEach(() => {
    stop(h);
    dir.remove();
  });

  it("runs file operations on the host's own disk through the real Worker", async () => {
    const remote = worker(h);
    try {
      const probe = await remote.probe();
      expect(probe.runtimeVersion).not.toBe("");
      expect(remote.kind).toBe("paired");
      await remote.request(
        "files.write",
        { root: dir.path, args: { path: "note.md", content: "# hi\n" } },
        false,
      );
      expect(readFileSync(join(dir.path, "note.md"), "utf8")).toBe("# hi\n");
      const listed = (await remote.request(
        "files.list",
        { root: dir.path, args: { path: "" } },
        true,
      )) as { entries?: { name: string }[] };
      expect(JSON.stringify(listed)).toContain("note.md");
    } finally {
      remote.close();
    }
  }, 60_000);

  it("ends the Worker child when the link closes", async () => {
    const remote = worker(h);
    await remote.probe();
    expect(h.host.open).toBe(1);
    const child = h.children[0] as ChildProcess;
    const exited = new Promise((resolve) => child.once("exit", resolve));
    remote.close();
    for (const client of h.sockets.clients) client.close();
    await exited;
    expect(h.host.open).toBe(0);
  }, 30_000);
});

describe("link admission and lifecycle", () => {
  it("refuses without an owner session bound to a device", () => {
    const host = new WorkerLinkHost({
      allowed: () => true,
      dataDir: "/x",
      spawnWorker: idleChild,
    });
    const request = { query: new URLSearchParams() } as unknown as CoreRequest;
    expect(runAs(owner, () => host.admit(request))).toBeUndefined();
    expect(host.admit(request)).toEqual({
      status: 403,
      reason: "host_forbidden",
    });
    const member: RequestIdentity = {
      ...owner,
      subject: { principalId: "p", kind: "member", scopes: [] },
    };
    expect(runAs(member, () => host.admit(request))?.reason).toBe(
      "host_forbidden",
    );
    const { device: _device, ...browser } = owner;
    expect(runAs(browser, () => host.admit(request))?.reason).toBe(
      "host_forbidden",
    );
  });

  it("refuses while the host-side toggle is off, which is the default", () => {
    const host = new WorkerLinkHost({
      allowed: () => false,
      dataDir: "/x",
      spawnWorker: idleChild,
    });
    const request = { query: new URLSearchParams() } as unknown as CoreRequest;
    expect(runAs(owner, () => host.admit(request))).toEqual({
      status: 403,
      reason: "host_disabled",
    });
  });

  it("lets a later link from the same controller replace the earlier one", async () => {
    const h = await harness(idleChild);
    try {
      const first = new Ws(h.url);
      const firstClosed = new Promise<number>((resolve) =>
        first.once("close", (code) => resolve(code)),
      );
      await new Promise((resolve) => first.once("open", resolve));
      const second = new Ws(h.url);
      await new Promise((resolve) => second.once("open", resolve));
      expect(await firstClosed).toBe(4409);
      expect(second.readyState).toBe(Ws.OPEN);
      // 语言连接是另一种连接：不顶掉控制连接。
      const language = new Ws(`${h.url}/?language=1`);
      await new Promise((resolve) => language.once("open", resolve));
      expect(second.readyState).toBe(Ws.OPEN);
      language.close();
      second.close();
    } finally {
      stop(h);
    }
  });

  it("drops every link when the toggle is turned off", async () => {
    const h = await harness(idleChild);
    try {
      const socket = new Ws(h.url);
      const closed = new Promise<number>((resolve) =>
        socket.once("close", (code) => resolve(code)),
      );
      await new Promise((resolve) => socket.once("open", resolve));
      h.allowed.value = false;
      h.host.closeAll();
      expect(await closed).toBe(4403);
      const child = h.children[0] as ChildProcess;
      await new Promise((resolve) =>
        child.exitCode === null ? child.once("exit", resolve) : resolve(null),
      );
    } finally {
      stop(h);
    }
  }, 15_000);

  it("does not hand the shell's private ARMADRA_* environment to the Worker", async () => {
    const { workerEnvironment } = await import("./link-host");
    const env = workerEnvironment({
      PATH: "/bin",
      ARMADRA_SECRET_CHANNEL: "x",
      ARMADRA_DATA_DIR: "/d",
    });
    expect(env.PATH).toBe("/bin");
    expect(env.ARMADRA_SECRET_CHANNEL).toBeUndefined();
    expect(env.ARMADRA_DATA_DIR).toBeUndefined();
    expect(env.ELECTRON_RUN_AS_NODE).toBe("1");
  });
});

describe("paired preflight", () => {
  const h = {
    url: "ws://127.0.0.1:1",
    allowed: { value: true },
  } as unknown as Harness;

  async function code(over: Partial<LinkSupport>): Promise<string> {
    const transport = new PairedTransport(SOURCE, "Windows", () =>
      support(h, over),
    );
    try {
      await transport.preflight();
      return "ok";
    } catch (error) {
      expect(error).toBeInstanceOf(RemoteError);
      return (error as RemoteError).code;
    }
  }

  it("passes when the peer declares the capability and the toggle is on", async () => {
    expect(await code({})).toBe("ok");
  });

  it("says the peer is outdated when it lacks remote.link.v1", async () => {
    expect(
      await code({
        peer: { capabilities: async () => [], authed: async () => ({}) },
      }),
    ).toBe("host_outdated");
  });

  it("says the host has not allowed control", async () => {
    h.allowed.value = false;
    expect(await code({})).toBe("host_disabled");
    h.allowed.value = true;
  });

  it("maps a revoked or foreign session to host_forbidden and offline to host_offline", async () => {
    const failing = (failure: CoreFailure): Partial<LinkSupport> => ({
      peer: {
        capabilities: async () => {
          throw failure;
        },
        authed: async () => ({}),
      },
    });
    expect(
      await code(failing(new CoreFailure(401, "source_unauthorized", "x"))),
    ).toBe("host_forbidden");
    expect(
      await code(failing(new CoreFailure(503, "source_offline", "x"))),
    ).toBe("host_offline");
  });

  it("has no plaintext fallback: a relayed route without an end-to-end channel is refused", async () => {
    const transport = new PairedTransport("a".repeat(32), "Windows", () => ({
      ...support(h),
      endpoint: async () => ({
        address: {
          base: "https://relay.test/s/x",
          fingerprint: "",
          relayToken: "t",
          sourceId: "a".repeat(32),
        },
        session: {
          accessToken: "access-secret",
          httpBase: "https://relay.test/s/x",
          wsBase: "wss://relay.test/s/x",
          via: "relayed" as const,
        },
      }),
      channels: undefined,
      connect: undefined,
    }));
    const error = await transport
      .open({ languageLink: false })
      .catch((failure: unknown) => failure);
    expect(error).toBeInstanceOf(RemoteError);
    expect((error as RemoteError).code).toBe("unavailable");
  });

  it("never puts the access token or the ticket in an error message", async () => {
    const transport = new PairedTransport(SOURCE, "Windows", () =>
      support(h, {
        connect: async () => {
          throw new Error("access-secret ticket-1");
        },
      }),
    );
    const error = await transport
      .open({ languageLink: false })
      .catch((failure: unknown) => failure);
    expect(error).toBeInstanceOf(RemoteError);
    expect((error as RemoteError).message).not.toContain("access-secret");
    expect((error as RemoteError).message).not.toContain("ticket-1");
  });
});
