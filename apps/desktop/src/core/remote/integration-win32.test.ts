/**
 * Windows 执行主机的注入与中继（设计 docs/armadra/drafts/cross-machine-agents.md §3.3）。
 *
 * 在任何平台上都能跑的部分：
 *
 *  * win32 产物按路径规则生成（传 `platform: "win32"`，不碰磁盘）；
 *  * Worker 的 `integration.locate` / `integration.materialize` 用注入的主机事实；
 *  * 命名管道中继的握手与 `relayKey`：非 Windows 上把管道换成 unix socket，同一道
 *    `armadra-pipe/1` 握手照样在前面；Windows 作业再跑真管道；
 *  * 控制端对中继请求的节点归属核对。
 */

import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { type Server, createServer } from "node:http";
import { join, posix, win32 } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { collaborationSkill } from "../collab/skill";
import { parse as parseEndpoint } from "../hook/endpoint";
import { INJECTED_AGENTS } from "../hook/install/inject";
import {
  type RemoteIntegrationSite,
  remoteClientBin,
  remoteIntegrationFiles,
  remoteMaterialization,
  shimDirectory,
  targetOf,
} from "../hook/install/remote";
import { registerSkillContent } from "../hook/install/skills";
import { PIPE_PREFIX, bind } from "../listen";
import {
  PrivatePipeError,
  channelKey,
  connectPrivate,
  guardServer,
} from "../private-pipe";
import { HOOK_LABEL } from "../private-pipe/labels";
import { tempDir } from "../testing/temp-dir";
import { type HostFacts, type RelayDeps } from "./integration-worker";
import {
  listenHooks,
  locate,
  materialize,
  replyHook,
} from "./integration-worker";
import { RemoteIntegration } from "./integration";
import { WorkerSession } from "./session";

const NODE_ID = "0192f1a0-7c1e-7b7a-8a55-3a1c2d3e4f50";
const OTHER_NODE = "0192f1a0-7c1e-7b7a-8a55-3a1c2d3e4f99";
const ROOT = "C:\\Users\\me\\.armadra-worker\\integration\\0.1.0";

function windowsSite(
  overrides: Partial<RemoteIntegrationSite> = {},
): RemoteIntegrationSite {
  return {
    root: ROOT,
    node: "C:\\Program Files\\Armadra\\Armadra.exe",
    pipe: `${PIPE_PREFIX}armadra-relay-ctl-0011223344556677`,
    endpointFile: `${ROOT}\\endpoints\\ctl.env`,
    tokenDir: `${ROOT}\\node-tokens`,
    platform: "win32",
    launchExe: "C:\\Program Files\\Armadra\\resources\\cli\\armadra-launch.exe",
    hookExe: "C:\\Program Files\\Armadra\\resources\\cli\\armadra-hook.exe",
    electron: true,
    ...overrides,
  };
}

function withSkill<T>(body: () => T): T {
  const release = registerSkillContent(collaborationSkill);
  try {
    return body();
  } finally {
    release();
  }
}

describe("the artifacts generated for a Windows execution host", () => {
  it("uses Windows paths and writes no POSIX launcher or relay endpoint", () => {
    const files = withSkill(() =>
      remoteIntegrationFiles(windowsSite(), "// bundle\n"),
    );
    expect(files.length).toBeGreaterThan(5);
    for (const entry of files) {
      expect(entry.path.startsWith(`${ROOT}\\`)).toBe(true);
      // 路径里不混 POSIX 分隔符。
      expect(entry.path).not.toContain("/");
      expect(entry.content).not.toContain("#!/bin/sh");
    }
    const paths = files.map((entry) => entry.path);
    expect(paths).toContain(`${ROOT}\\cli\\armadra-hook.js`);
    expect(paths).toContain(`${ROOT}\\bin\\armadra-hook.cmd`);
    expect(paths).toContain(`${ROOT}\\bin\\armadra-hook.launch`);
    // 端点文件由 Worker 在开管道时自己写（令牌是它生成的 relayKey）。
    expect(paths).not.toContain(`${ROOT}\\endpoints\\ctl.env`);
    expect(files.some((entry) => entry.content.includes("relay'"))).toBe(false);
    // `.exe` 与启动器、垫片不由控制端同步：它们是主机上程序的副本。
    expect(paths.some((path) => path.toLowerCase().endsWith(".exe"))).toBe(
      false,
    );
    expect(paths.some((path) => path.includes("\\run\\"))).toBe(false);
    expect(paths.some((path) => path.includes("\\shims\\"))).toBe(false);
    const launch = files.find((entry) => entry.path.endsWith(".launch"));
    expect(launch?.content).toBe(
      `${windowsSite().node}\r\n${ROOT}\\cli\\armadra-hook.js\r\n`,
    );
    const cmd = files.find((entry) => entry.path.endsWith("armadra-hook.cmd"));
    expect(cmd?.content).toContain('set "ELECTRON_RUN_AS_NODE=1"');
  });

  it("names the .exe as the hook command when the host has one, else the .cmd", () => {
    const site = windowsSite();
    expect(remoteClientBin(ROOT, targetOf(site))).toBe(
      `${ROOT}\\bin\\armadra-hook.exe`,
    );
    const bare = windowsSite({ hookExe: undefined });
    expect(remoteClientBin(ROOT, targetOf(bare))).toBe(
      `${ROOT}\\bin\\armadra-hook.cmd`,
    );
    const files = withSkill(() => remoteIntegrationFiles(bare, "// b\n"));
    expect(
      files.some((entry) => entry.path.endsWith("armadra-hook.launch")),
    ).toBe(false);
    // POSIX 不变。
    expect(remoteClientBin("/far/integration/1")).toBe(
      "/far/integration/1/bin/armadra-hook",
    );
    expect(shimDirectory("/far/integration/1")).toBe(
      "/far/integration/1/shims",
    );
  });

  it("hands the launchers to the host's own materialize, with Windows paths", () => {
    const site = windowsSite();
    const plan = withSkill(() => remoteMaterialization(site, "// b\n"));
    expect(plan?.hook).toEqual({ path: `${ROOT}\\bin\\armadra-hook.exe` });
    const agents = plan?.launchers.map((entry) => entry.agentId) ?? [];
    for (const agentId of INJECTED_AGENTS) {
      // 有注入的 CLI 都在；没有注入的（没有产物）才会缺。
      if (agentId === "claude" || agentId === "codex") {
        expect(agents).toContain(agentId);
      }
    }
    for (const entry of plan?.launchers ?? []) {
      expect(entry.runDir).toBe(`${ROOT}\\run`);
      expect(entry.shimDir).toBe(`${ROOT}\\shims`);
    }
    // Claude 的 argv 里的路径都是 win32 的，Hook 命令指向 `.exe`。
    const claude = plan?.launchers.find((entry) => entry.agentId === "claude");
    const settings = claude?.args[claude.args.indexOf("--settings") + 1];
    expect(settings?.startsWith(`${ROOT}\\`)).toBe(true);
    // 没有 `armadra-hook.exe` 就没有要复制的客户端。
    const without = withSkill(() =>
      remoteMaterialization(windowsSite({ hookExe: undefined }), "// b\n"),
    );
    expect(without?.hook).toBeUndefined();
    // POSIX 主机没有这一半。
    expect(
      withSkill(() =>
        remoteMaterialization(
          {
            root: "/far/i",
            node: "/usr/bin/node",
            socket: "/far/run/c.sock",
            endpointFile: "/far/i/endpoints/c.env",
            tokenDir: "/far/i/node-tokens",
          },
          "// b\n",
        ),
      ),
    ).toBeUndefined();
  });

  it("changes the fingerprint when the launcher inputs change", () => {
    const one = withSkill(() =>
      remoteIntegrationFiles(windowsSite(), "// b\n"),
    );
    const two = withSkill(() =>
      remoteIntegrationFiles(windowsSite({ hookExe: undefined }), "// b\n"),
    );
    const manifest = (files: typeof one) =>
      files.find((entry) => entry.path.endsWith("launchers.json"))?.sha256;
    expect(manifest(one)).toBeDefined();
    expect(manifest(one)).not.toBe(manifest(two));
  });
});

const POSIX_FACTS: HostFacts = {
  platform: "linux",
  execPath: "/usr/bin/node",
  electron: false,
  random: () => "deadbeefdeadbeef",
  launchExe: () => undefined,
  hookExe: () => undefined,
  shimTarget: () => undefined,
};

describe("integration.locate", () => {
  it("answers a named pipe and the host's launchers on Windows", () => {
    const answer = locate(
      "C:\\state",
      { controlId: "ctl", version: "0.1.0" },
      {
        ...POSIX_FACTS,
        platform: "win32",
        execPath: "C:\\Armadra\\Armadra.exe",
        electron: true,
        launchExe: () => "C:\\Armadra\\cli\\armadra-launch.exe",
        hookExe: () => "C:\\Armadra\\cli\\armadra-hook.exe",
      },
    );
    expect(answer.platform).toBe("win32");
    expect(answer.root).toBe("C:\\state\\integration\\0.1.0");
    expect(answer.pipe).toBe(
      `${PIPE_PREFIX}armadra-relay-ctl-deadbeefdeadbeef`,
    );
    expect(answer.socket).toBeUndefined();
    expect(answer.endpointFile).toBe(
      "C:\\state\\integration\\0.1.0\\endpoints\\ctl.env",
    );
    expect(answer.tokenDir).toBe("C:\\state\\integration\\0.1.0\\node-tokens");
    expect(answer.launchExe).toBe("C:\\Armadra\\cli\\armadra-launch.exe");
    expect(answer.hookExe).toBe("C:\\Armadra\\cli\\armadra-hook.exe");
    expect(answer.electron).toBe(true);
  });

  it("leaves out the launchers a Windows host does not have", () => {
    const answer = locate(
      "C:\\state",
      { controlId: "ctl", version: "0.1.0" },
      { ...POSIX_FACTS, platform: "win32" },
    );
    expect(answer).not.toHaveProperty("launchExe");
    expect(answer).not.toHaveProperty("hookExe");
  });

  it("still answers a unix socket on POSIX", () => {
    const answer = locate(
      "/state",
      { controlId: "ctl", version: "0.1.0" },
      POSIX_FACTS,
    );
    expect(answer.socket).toBe("/state/run/ctl.sock");
    expect(answer.pipe).toBeUndefined();
    expect(answer.root).toBe(posix.join("/state", "integration", "0.1.0"));
  });
});

describe("integration.materialize", () => {
  function layout() {
    const state = tempDir("armadra-w3-state-");
    const root = join(state, "integration", "0.1.0");
    const tools = tempDir("armadra-w3-tools-");
    const launchExe = join(tools, "armadra-launch.exe");
    const hookExe = join(tools, "armadra-hook.exe");
    writeFileSync(launchExe, "LAUNCH-BINARY");
    writeFileSync(hookExe, "HOOK-BINARY");
    const facts: HostFacts = {
      ...POSIX_FACTS,
      platform: "win32",
      launchExe: () => launchExe,
      hookExe: () => hookExe,
      shimTarget: (agentId) =>
        agentId === "claude"
          ? { program: "C:\\npm\\node.exe", args: ["C:\\npm\\claude.js"] }
          : undefined,
    };
    const launcher = (agentId: string) => ({
      agentId,
      runDir: join(root, "run"),
      shimDir: join(root, "shims"),
      args: ["--settings", join(root, "x.json")],
      env: [["OPENCODE_CONFIG_DIR", join(root, "opencode")]],
    });
    return { state, root, facts, launcher };
  }

  it("copies the host's own programs and writes the .launch files beside them", () => {
    const { state, root, facts, launcher } = layout();
    const result = materialize(
      state,
      {
        hook: { path: join(root, "bin", "armadra-hook.exe") },
        launchers: [launcher("claude"), launcher("opencode")],
      },
      facts,
    );
    expect(readFileSync(join(root, "bin", "armadra-hook.exe"), "utf8")).toBe(
      "HOOK-BINARY",
    );
    expect(readFileSync(join(root, "run", "claude.exe"), "utf8")).toBe(
      "LAUNCH-BINARY",
    );
    const run = readFileSync(join(root, "run", "claude.launch"), "utf8");
    expect(run).toContain("armadra-launch 1");
    expect(run).toContain(`arg=--settings`);
    expect(run).toContain("bare=ARMADRA_BARE");
    expect(run).not.toContain("credential=");
    // 垫片的目标在主机上解析；解析不到的 CLI 没有垫片。
    const shim = readFileSync(join(root, "shims", "claude.launch"), "utf8");
    expect(shim).toContain("program=C:\\npm\\node.exe");
    expect(shim).toContain("lead=C:\\npm\\claude.js");
    expect(readdirSync(join(root, "shims"))).not.toContain("opencode.exe");
    expect(result.written.length).toBeGreaterThan(4);

    // 字节一样的不重写。
    expect(
      materialize(
        state,
        {
          hook: { path: join(root, "bin", "armadra-hook.exe") },
          launchers: [launcher("claude"), launcher("opencode")],
        },
        facts,
      ).written,
    ).toEqual([]);
  });

  it("writes only inside the integration directory", () => {
    const { state, root, facts, launcher } = layout();
    const outside = tempDir("armadra-w3-outside-");
    expect(() =>
      materialize(
        state,
        { hook: { path: join(outside, "armadra-hook.exe") } },
        facts,
      ),
    ).toThrow(/outside the integration directory/u);
    expect(() =>
      materialize(
        state,
        {
          launchers: [{ ...launcher("claude"), shimDir: join(outside, "s") }],
        },
        facts,
      ),
    ).toThrow(/outside the integration directory/u);
    expect(() =>
      materialize(
        state,
        { hook: { path: join(root, "..", "..", "evil.exe") } },
        facts,
      ),
    ).toThrow(/outside the integration directory/u);
  });

  it("refuses an unknown agent, a bad environment name and a POSIX host", () => {
    const { state, facts, launcher } = layout();
    expect(() =>
      materialize(
        state,
        { launchers: [{ ...launcher("claude"), agentId: "bash" }] },
        facts,
      ),
    ).toThrow(/injected agent/u);
    expect(() =>
      materialize(
        state,
        {
          launchers: [{ ...launcher("claude"), env: [["A=B; rm", "x"]] }],
        },
        facts,
      ),
    ).toThrow(/environment variable name/u);
    expect(() =>
      materialize(state, { launchers: [] }, { ...facts, platform: "linux" }),
    ).toThrow(/Windows host/u);
  });

  it("says so when the host has no launcher program", () => {
    const { state, root, facts, launcher } = layout();
    expect(() =>
      materialize(
        state,
        { launchers: [launcher("claude")] },
        { ...facts, launchExe: () => undefined },
      ),
    ).toThrow(/armadra-launch\.exe/u);
    expect(() =>
      materialize(
        state,
        { hook: { path: join(root, "bin", "armadra-hook.exe") } },
        { ...facts, hookExe: () => undefined },
      ),
    ).toThrow(/armadra-hook\.exe/u);
  });
});

/* ------------------------------ 管道与 relayKey ----------------------------- */

const RELAY_KEY = "k".repeat(64);

interface Rig {
  readonly session: WorkerSession;
  readonly pushed: Record<string, unknown>[];
  readonly warnings: string[];
  readonly state: string;
  readonly endpointFile: string;
  readonly pipe: string;
  readonly args: Record<string, unknown>;
  readonly deps: RelayDeps;
  /** 客户端连接的地址：真管道，或（非 Windows）一个 unix socket。 */
  readonly address: string;
}

function rig(real: boolean): Rig {
  const state = tempDir("armadra-w3-relay-");
  const root = join(state, "integration", "0.1.0");
  const endpointFile = join(root, "endpoints", "ctl.env");
  const name = `armadra-relay-test-${process.pid}-${Math.random()
    .toString(16)
    .slice(2, 10)}`;
  const pipe = `${PIPE_PREFIX}${name}`;
  const socketPath = join(tempDir("armadra-w3-sock-"), "relay.sock");
  const pushed: Record<string, unknown>[] = [];
  const warnings: string[] = [];
  const session = new WorkerSession((event) => pushed.push({ ...event }));
  const deps: RelayDeps = {
    platform: "win32",
    // 真管道只在 Windows 上；别处用 unix socket 顶替，握手那一层是同一个。
    bind: real
      ? bind
      : async (server: Server, spec, secured) => {
          if (spec.kind !== "pipe" || secured === undefined) {
            throw new Error("a pipe was expected");
          }
          guardServer(server, {
            channel: { ...secured.channel, pipe: spec.name },
          });
          await new Promise<void>((resolve) =>
            server.listen(socketPath, resolve),
          );
          return spec;
        },
    newKey: () => RELAY_KEY,
    warn: (message, detail) => warnings.push(`${message} ${String(detail)}`),
  };
  return {
    session,
    pushed,
    warnings,
    state,
    endpointFile,
    pipe,
    args: { pipe, endpointFile, tokenDir: join(root, "node-tokens") },
    deps,
    address: real ? pipe : socketPath,
  };
}

/** 经 `armadra-pipe/1` 握手连上去，发一个 HTTP 请求，读回状态码。 */
async function request(
  address: string,
  pipe: string,
  key: string,
  body: string,
  answer: () => Promise<void>,
): Promise<number> {
  const socket = await connectPrivate(address, {
    label: HOOK_LABEL,
    pipe: pipe.slice(PIPE_PREFIX.length),
    key: channelKey(key, HOOK_LABEL),
  });
  const chunks: Buffer[] = [];
  const done = new Promise<void>((resolve) => {
    socket.on("data", (chunk: Buffer) => chunks.push(chunk));
    socket.on("close", () => resolve());
  });
  socket.write(
    `POST /hook/claude HTTP/1.1\r\nHost: x\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
  );
  await answer();
  await done;
  const status = /^HTTP\/1\.1 (\d{3})/u.exec(
    Buffer.concat(chunks).toString("utf8"),
  );
  return Number(status?.[1]);
}

function relayCases(real: boolean): void {
  const rigs: Rig[] = [];
  afterEach(async () => {
    for (const one of rigs.splice(0)) await one.session.dispose();
  });
  const make = (): Rig => {
    const one = rig(real);
    rigs.push(one);
    return one;
  };

  it("serves the hook client behind a per-link key and writes the endpoint file", async () => {
    const one = make();
    const answer = await listenHooks(
      one.session,
      one.args,
      one.state,
      one.deps,
    );
    // 钥匙不返回给控制端，也不写日志。
    expect(JSON.stringify(answer)).not.toContain(RELAY_KEY);
    expect(one.warnings.join("\n")).not.toContain(RELAY_KEY);
    const endpoint = parseEndpoint(readFileSync(one.endpointFile, "utf8"));
    expect(endpoint.get("ARMADRA_HOOK_PIPE")).toBe(one.pipe);
    expect(endpoint.get("ARMADRA_HOOK_TOKEN")).toBe(RELAY_KEY);
    expect(endpoint.has("ARMADRA_HOOK_SOCK")).toBe(false);
    expect(endpoint.has("ARMADRA_HOOK_PORT")).toBe(false);

    // 用端点文件里的令牌握手、发请求，Worker 把它推给控制端，答复原路回来。
    const status = await request(
      one.address,
      one.pipe,
      endpoint.get("ARMADRA_HOOK_TOKEN") as string,
      '{"nodeId":"n"}',
      async () => {
        const event = await waitFor(() =>
          one.pushed.find((entry) => entry.type === "hook.request"),
        );
        expect(event.path).toBe("/hook/claude");
        const reply = replyHook(one.session, {
          relayId: event.relayId,
          status: 204,
        });
        expect(reply.delivered).toBe(true);
      },
    );
    expect(status).toBe(204);
  });

  it("refuses a handshake made with another key", async () => {
    const one = make();
    await listenHooks(one.session, one.args, one.state, one.deps);
    await expect(
      request(one.address, one.pipe, "z".repeat(64), "{}", async () => {}),
    ).rejects.toBeInstanceOf(PrivatePipeError);
    // 一条请求也没到控制端。
    expect(one.pushed.some((entry) => entry.type === "hook.request")).toBe(
      false,
    );
  });

  it("removes the endpoint file, and with it the key, when the link goes", async () => {
    const one = make();
    await listenHooks(one.session, one.args, one.state, one.deps);
    expect(readFileSync(one.endpointFile, "utf8")).toContain(RELAY_KEY);
    await one.session.dispose();
    expect(() => readFileSync(one.endpointFile, "utf8")).toThrow();
  });
}

async function waitFor<T>(read: () => T | undefined): Promise<T> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const value = read();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error("timed out waiting");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe.skipIf(process.platform === "win32")(
  "the Windows relay's handshake and key (unix socket stand-in)",
  () => {
    relayCases(false);
  },
);

describe.skipIf(process.platform !== "win32")(
  "the Windows relay on a real named pipe",
  () => {
    relayCases(true);
  },
);

describe("hook.listen arguments", () => {
  it("refuses a pipe on a POSIX host, a malformed name and files outside the integration directory", async () => {
    const one = rig(false);
    await expect(
      listenHooks(one.session, one.args, one.state, {
        ...one.deps,
        platform: "linux",
      }),
    ).rejects.toThrow(/Windows host/u);
    await expect(
      listenHooks(
        one.session,
        { ...one.args, pipe: "\\\\.\\pipe\\someone-elses" },
        one.state,
        one.deps,
      ),
    ).rejects.toThrow(/pipe is invalid/u);
    const outside = tempDir("armadra-w3-outside-");
    await expect(
      listenHooks(
        one.session,
        { ...one.args, endpointFile: join(outside, "e.env") },
        one.state,
        one.deps,
      ),
    ).rejects.toThrow(/outside the integration directory/u);
    mkdirSync(one.state, { recursive: true });
    await one.session.dispose();
  });
});

/* --------------------------- 控制端的节点归属核对 --------------------------- */

describe("a relayed hook request may only act on a node placed on its host", () => {
  let server: Server | undefined;
  afterEach(async () => {
    const closing = server;
    server = undefined;
    if (closing !== undefined) {
      await new Promise<void>((resolve) => closing.close(() => resolve()));
    }
  });

  async function setup() {
    const forwarded: { method: string; url: string; body: string }[] = [];
    server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        forwarded.push({
          method: request.method ?? "",
          url: request.url ?? "",
          body: Buffer.concat(chunks).toString("utf8"),
        });
        response.writeHead(204);
        response.end();
      });
    });
    const listening = server;
    const port = await new Promise<number>((resolve) =>
      listening.listen(0, "127.0.0.1", () =>
        resolve((listening.address() as { port: number }).port),
      ),
    );
    const replies: { hostId: string; args: Record<string, unknown> }[] = [];
    const logs: [string, Record<string, unknown>][] = [];
    const placement = new Map<string, string>([
      [NODE_ID, "win"],
      [OTHER_NODE, "ssh-box"],
    ]);
    const integration = new RemoteIntegration({
      dataDir: tempDir("armadra-w3-control-"),
      version: "0.1.0",
      call: (hostId, operation, args) => {
        if (operation === "hook.reply") replies.push({ hostId, args });
        return Promise.resolve({});
      },
      hookEndpoint: () => ({ port, token: "control-bearer" }),
      nodeHost: (nodeId) => placement.get(nodeId),
      log: (message, fields) => logs.push([message, fields]),
    });
    const send = async (
      hostId: string,
      method: string,
      path: string,
      body?: unknown,
    ) => {
      const before = replies.length;
      integration.event(hostId, "control", {
        type: "hook.request",
        relayId: `r-${before}`,
        method,
        path,
        headers: [["X-Armadra-Node-Token", "t"]],
        body:
          body === undefined
            ? ""
            : Buffer.from(
                typeof body === "string" ? body : JSON.stringify(body),
              ).toString("base64"),
      });
      await integration.settled();
      return replies.at(-1);
    };
    return { forwarded, replies, logs, send };
  }

  it("forwards a request for a node on the link's own host, with the real token", async () => {
    const { forwarded, send } = await setup();
    const reply = await send("win", "POST", "/hook/claude", {
      nodeId: NODE_ID,
    });
    expect(reply?.args.status).toBe(204);
    expect(forwarded).toHaveLength(1);
    expect(forwarded[0]?.url).toBe("/hook/claude");
  });

  it("refuses a request that names a node placed on another host", async () => {
    const { forwarded, logs, send } = await setup();
    const reply = await send("win", "POST", "/control/send", {
      nodeId: OTHER_NODE,
      args: {},
    });
    expect(reply?.args.status).toBe(403);
    expect(forwarded).toHaveLength(0);
    const body = JSON.parse(
      Buffer.from(reply?.args.body as string, "base64").toString("utf8"),
    ) as { code: string };
    expect(body.code).toBe("forbidden");
    // 审计：记下哪条链路、哪个节点、节点实际在哪；没有令牌。
    expect(logs).toHaveLength(1);
    expect(logs[0]?.[1]).toEqual({
      hostId: "win",
      nodeId: OTHER_NODE,
      ownerHostId: "ssh-box",
    });
    expect(JSON.stringify(logs)).not.toContain("control-bearer");
  });

  it("refuses a node the controller does not know, one on this machine, and a request naming none", async () => {
    const { forwarded, send } = await setup();
    const unknown = "0192f1a0-0000-7000-8000-000000000001";
    for (const body of [
      { nodeId: unknown },
      { args: {} },
      "not json",
      { nodeId: 7 },
    ]) {
      const reply = await send("win", "POST", "/context-link/read", body);
      expect(reply?.args.status).toBe(403);
    }
    // 查询串里的 nodeId 也一样核对。
    expect(
      (await send("win", "GET", `/node/overlay?nodeId=${OTHER_NODE}`))?.args
        .status,
    ).toBe(403);
    expect(forwarded).toHaveLength(0);
    // 本机的节点不在任何执行主机上：同样被拒。
    expect(
      (await send("win", "POST", "/hook/codex", { nodeId: unknown }))?.args
        .status,
    ).toBe(403);
  });

  it("checks the node named in the query string and lets a health probe through", async () => {
    const { forwarded, send } = await setup();
    expect(
      (await send("win", "GET", `/node/overlay?nodeId=${NODE_ID}`))?.args
        .status,
    ).toBe(204);
    expect((await send("win", "GET", "/verify"))?.args.status).toBe(204);
    expect(forwarded.map((entry) => entry.url)).toEqual([
      `/node/overlay?nodeId=${NODE_ID}`,
      "/verify",
    ]);
  });

  it("does not let one host act for a node placed on another, whatever it presents", async () => {
    const { forwarded, send } = await setup();
    // 同一个节点，从另一条链路来：同样被拒。
    const reply = await send("ssh-box-2", "POST", "/hook/claude", {
      nodeId: NODE_ID,
    });
    expect(reply?.args.status).toBe(403);
    expect(forwarded).toHaveLength(0);
  });
});

// 防止测试文件里漏用的导入被当成未使用。
void win32;
