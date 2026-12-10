/**
 * 控制端这一侧的远端画布注入：SSH 终端要起的时候，把注入产物同步到执行主机、
 * 算出远端 shell 要带的环境，并把远端 Hook 客户端经 Worker 中继回来的请求交给
 * 本机的 Hook 服务（设计见 docs/design/remote-canvas-injection.md）。
 *
 * 一台主机一份状态：
 *
 *  * 位置（`integration.locate`）与上次同步的指纹按主机记住，指纹没变不再同步；
 *    连接断了两样都清掉——对面换了一个 Worker，重新确认一次很便宜；
 *  * 中继 socket 活在 Worker 会话里：每次控制连接握手成功都重开一次；连接断了
 *    而这台主机上开过画布 SSH 终端，隔几秒自己拉起连接，而不是等下一个文件请求。
 *
 * 任何一步失败都只让这个终端「不带注入」：SSH 终端照常打开，CLI 照常启动。
 */

import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { type IncomingHttpHeaders, request as httpRequest } from "node:http";
import type { DatabaseSync } from "node:sqlite";
import { hostname } from "node:os";
import { posix, win32 } from "node:path";
import { parse as parseEndpoint } from "../hook/endpoint";
import { issueNodeToken } from "../hook/tokens";
import {
  type RemoteFile,
  type RemoteIntegrationSite,
  fingerprint,
  remoteClientBin,
  remoteIntegrationFiles,
  remoteInjectionReady,
  remoteMaterialization,
  shimDirectory,
  targetOf,
} from "../hook/install/remote";
import {
  agentHostBundle,
  defaultBundleCandidates,
} from "../hook/install/shared";
import { hookEndpointFile } from "../paths";
import type { RemoteChannel, RemoteListener, RemotePushEvent } from "./execute";
import {
  INTEGRATION_V2_CAPABILITY,
  INTEGRATION_V3_CAPABILITY,
} from "./operations";
import { sshHostOfNode } from "../terminal/ssh-host";

type EnvPairs = readonly (readonly [string, string])[];

/** 发给某台执行主机上 Worker 的一个动作（`remote/execute.ts` 的 `executeRemote`）。 */
export type IntegrationCaller = (
  hostId: string,
  operation: string,
  args: Record<string, unknown>,
) => Promise<unknown>;

/** 本机 Hook 服务在哪、令牌是什么。 */
export interface LocalHookEndpoint {
  readonly socket?: string | undefined;
  readonly port?: number | undefined;
  readonly token: string;
}

export interface RemoteIntegrationOptions {
  readonly dataDir: string;
  readonly version: string;
  readonly call: IntegrationCaller;
  /** `armadra-hook.js` 的内容；缺省按打包与构建树的位置找。 */
  readonly hookBundle?: () => string | undefined;
  /**
   * ama 宿主适配器包（`agent-host/ama-armadra.cjs`）的内容；缺省按打包与构建树
   * 的位置找。没有就不同步，远端 ama 的 profile 不带 `host`（G5-06）。
   */
  readonly amaHostBundle?: () => string | undefined;
  /** 本机 Hook 服务；缺省读 `<数据目录>/hook-endpoint.env`。 */
  readonly hookEndpoint?: () => LocalHookEndpoint | undefined;
  /**
   * 这台主机上活着的 Worker 是否声明了某个能力；还没握手是 `undefined`。用来
   * 认出只有 `remote.integration.v1` 的旧 Worker。缺省当作不知道。
   */
  readonly capability?: (
    hostId: string,
    capability: string,
  ) => boolean | undefined;
  /**
   * 这个节点分派在哪台执行主机上（`undefined`：不在任何执行主机上）。远端的
   * Hook 中继请求只能作用于分派到**这条链路的主机**的节点：目标机被攻破，也不能
   * 冒充本机或别的主机上的节点（设计 §3.9）。
   */
  readonly nodeHost: (nodeId: string) => string | undefined;
  /** 断线后隔多久自己重连；测试调短。 */
  readonly reconnectMs?: number;
  readonly log?: (message: string, fields: Record<string, unknown>) => void;
}

/**
 * 从本机终端环境转到远端 shell 的变量：节点身份、会话代次、权限等待。路径类的
 * 换成远端的，Codex 那两个长值不转——远端的在垫片里。
 */
const NOT_FORWARDED = new Set([
  "ARMADRA_ENDPOINT_FILE",
  "ARMADRA_CODEX_HOOK",
  "ARMADRA_CODEX_INSTRUCTIONS",
  "ARMADRA_DATA_DIR",
]);

/**
 * 能原样放进 `ssh` 远端命令的值：不管远端登录 shell 是 sh、fish 还是 csh，
 * 单引号里没有 `'`、`\`、`!` 与控制字符就都是字面量。放不进去的变量不转
 * （目前只可能是节点名），而不是冒险让远端 shell 解释它。
 */
// eslint-disable-next-line no-control-regex -- 有意匹配控制字符以拒绝或剥离它们
const FORWARDABLE = /^[^'\\!\u0000-\u001f\u007f]*$/u;

/** 远端 Hook 客户端的总时限：中继多一趟 ssh 往返，本机的 1.5 秒不够。 */
const REMOTE_HOOK_TIMEOUT_MS = "4000";

/** 一个中继请求交给本机 Hook 服务时的时限：权限请求会等人回答。 */
const FORWARD_TIMEOUT_MS = 15 * 60_000;

interface HostState {
  site?: RemoteIntegrationSite;
  synced?: string;
  listening?: Promise<void>;
  wanted: boolean;
  timer?: NodeJS.Timeout;
  /** 上次同步时 Worker 只有 v1：它之前写的 Codex 信任记录要升级后才会清。 */
  outdated?: boolean;
}

export class RemoteIntegration implements RemoteListener {
  private readonly hosts = new Map<string, HostState>();
  private readonly inflight = new Set<Promise<void>>();
  readonly controlId: string;

  constructor(private readonly options: RemoteIntegrationOptions) {
    this.controlId = createHash("sha256")
      .update(`${hostname()}\0${options.dataDir}`)
      .digest("hex")
      .slice(0, 16);
  }

  private state(hostId: string): HostState {
    let state = this.hosts.get(hostId);
    if (state === undefined) {
      state = { wanted: false };
      this.hosts.set(hostId, state);
    }
    return state;
  }

  /**
   * 一个画布 SSH 终端要在 `hostId` 上起：确保注入产物与节点令牌在那边、中继
   * 开着，答远端 shell 要带的环境。不是 Agent 终端、没有 Hook 客户端包、Worker
   * 不支持或任何一步失败，答 `undefined`。
   */
  async terminal(hostId: string, env: EnvPairs): Promise<EnvPairs | undefined> {
    return (await this.node(hostId, env))?.env;
  }

  /**
   * SSH 节点的 ACP 会话要的画布工具（契约 §26 的 SSH 小节）：与 {@link terminal}
   * 同一套准备（产物、节点令牌、中继），答执行主机上 Hook 客户端的路径与它要
   * 带的环境。`armadra-hook mcp` 经同一条中继 socket 回到本机 Hook 服务。
   */
  async canvas(
    hostId: string,
    env: EnvPairs,
  ): Promise<
    | {
        readonly client: string;
        readonly env: EnvPairs;
        /** 注入产物的根：ACP 适配器据此算远端的注入（G5-06）。 */
        readonly root: string;
      }
    | undefined
  > {
    const prepared = await this.node(hostId, env);
    if (prepared === undefined) return undefined;
    return {
      client: remoteClientBin(prepared.site.root, targetOf(prepared.site)),
      env: prepared.env,
      root: prepared.site.root,
    };
  }

  private async node(
    hostId: string,
    env: EnvPairs,
  ): Promise<{ site: RemoteIntegrationSite; env: EnvPairs } | undefined> {
    const lookup = new Map(env.map(([key, value]) => [key, value]));
    const nodeId = lookup.get("ARMADRA_NODE_ID");
    if (nodeId === undefined || lookup.get("ARMADRA_AGENT_ID") === undefined) {
      return undefined;
    }
    if (!remoteInjectionReady()) return undefined;
    const bundle = (this.options.hookBundle ?? readHookBundle)();
    if (bundle === undefined) {
      this.options.log?.("no hook client bundle to sync to the host", {
        hostId,
      });
      return undefined;
    }
    try {
      const state = this.state(hostId);
      state.wanted = true;
      const site = await this.prepare(hostId, state, bundle);
      const token = issueNodeToken(this.options.dataDir, nodeId);
      await this.sync(hostId, [tokenFile(site, nodeId, token)]);
      await this.listen(hostId, state);
      return { site, env: remoteEnvironment(env, site) };
    } catch (failure) {
      this.options.log?.("could not prepare the remote canvas injection", {
        hostId,
        error: failure instanceof Error ? failure.message : String(failure),
      });
      return undefined;
    }
  }

  /** 定位、按指纹同步产物，并记下这台主机的 Worker 是否只有 v1。 */
  private async prepare(
    hostId: string,
    state: HostState,
    bundle: string,
  ): Promise<RemoteIntegrationSite> {
    const site = await this.site(hostId, state);
    const ama = (this.options.amaHostBundle ?? readAmaHostBundle)();
    const files = remoteIntegrationFiles(site, bundle, ama);
    const print = fingerprint(files);
    if (state.synced !== print) {
      await this.sync(hostId, files);
      // win32：`.exe` 副本、启动器与垫片由 Worker 在本机做（二进制不跨机同步）。
      const materialization = remoteMaterialization(site, bundle, ama);
      if (materialization !== undefined) {
        await this.options.call(hostId, "integration.materialize", {
          ...materialization,
        });
      }
      state.synced = print;
    }
    state.outdated =
      this.options.capability?.(hostId, INTEGRATION_V2_CAPABILITY) === false;
    return site;
  }

  /**
   * 「重新同步」（`POST /api/execution-hosts/{id}/resync`，契约 §21.2）：忘掉这台
   * 主机的位置、指纹与「待升级」记号，开过画布 SSH 终端的主机立刻重新定位、
   * 同步产物并重开中继——升级后的 Worker 在这一次同步里清掉旧版的信任记录。
   * 没开过的主机只清记号，下一次开终端时照常同步。失败照实抛出，由路由答复。
   */
  async resync(hostId: string): Promise<void> {
    const state = this.hosts.get(hostId);
    if (state === undefined) return;
    state.site = undefined;
    state.synced = undefined;
    state.listening = undefined;
    state.outdated = undefined;
    if (!state.wanted || !remoteInjectionReady()) return;
    const bundle = (this.options.hookBundle ?? readHookBundle)();
    if (bundle === undefined) return;
    await this.prepare(hostId, state, bundle);
    await this.listen(hostId, state);
  }

  private async site(
    hostId: string,
    state: HostState,
  ): Promise<RemoteIntegrationSite> {
    if (state.site !== undefined) return state.site;
    const answer = (await this.options.call(hostId, "integration.locate", {
      controlId: this.controlId,
      version: this.options.version.replace(/[^A-Za-z0-9._-]/gu, "_"),
    })) as RemoteIntegrationSite;
    const windows = answer.platform === "win32";
    if (
      windows &&
      (answer.pipe === undefined ||
        this.options.capability?.(hostId, INTEGRATION_V3_CAPABILITY) === false)
    ) {
      // 旧 Worker 不认 win32：没有管道、没有 `integration.materialize`。
      throw new Error(
        "The Worker on this Windows host is too old for canvas injection",
      );
    }
    const site: RemoteIntegrationSite = {
      root: answer.root,
      node: answer.node,
      endpointFile: answer.endpointFile,
      tokenDir: answer.tokenDir,
      ...(windows ? { platform: "win32" } : {}),
      ...(answer.socket === undefined ? {} : { socket: answer.socket }),
      ...(answer.pipe === undefined ? {} : { pipe: answer.pipe }),
      ...(answer.launchExe === undefined
        ? {}
        : { launchExe: answer.launchExe }),
      ...(answer.hookExe === undefined ? {} : { hookExe: answer.hookExe }),
      ...(answer.electron === true ? { electron: true } : {}),
    };
    state.site = site;
    return site;
  }

  /**
   * 同步过注入、而 Worker 只有 `remote.integration.v1` 的主机：旧 Worker 收到
   * `codexCommand` 时写过 Codex 信任记录，只有升级后的 Worker 才清（集成页据此
   * 提示升级）。连接断了不清——换 Worker 要等下一次同步才知道。
   */
  outdatedWorkers(): string[] {
    return [...this.hosts]
      .filter(([, state]) => state.outdated === true)
      .map(([hostId]) => hostId);
  }

  /**
   * 先只报哈希，再只发缺的那些。不带 `codexCommand`：旧 Worker 只在收到它时
   * 写 Codex 信任，所以同步只要 v1。
   */
  private async sync(
    hostId: string,
    files: readonly RemoteFile[],
  ): Promise<void> {
    const manifest = files.map(({ path, sha256, mode }) => ({
      path,
      sha256,
      mode,
    }));
    const first = (await this.options.call(hostId, "integration.sync", {
      files: manifest,
    })) as { missing?: string[] };
    const missing = new Set(first.missing ?? []);
    if (missing.size === 0) return;
    const second = (await this.options.call(hostId, "integration.sync", {
      files: files.map((entry) =>
        missing.has(entry.path)
          ? {
              path: entry.path,
              sha256: entry.sha256,
              mode: entry.mode,
              content: entry.content,
            }
          : { path: entry.path, sha256: entry.sha256, mode: entry.mode },
      ),
    })) as { missing?: string[] };
    if ((second.missing ?? []).length > 0) {
      throw new Error("The execution host did not take the injection files");
    }
  }

  private async listen(hostId: string, state: HostState): Promise<void> {
    state.listening ??= (async () => {
      const site = await this.site(hostId, state);
      await this.options.call(
        hostId,
        "hook.listen",
        site.pipe !== undefined
          ? // win32：管道名与端点文件的位置；relayKey 由 Worker 生成，不经过这里。
            {
              pipe: site.pipe,
              endpointFile: site.endpointFile,
              tokenDir: site.tokenDir,
            }
          : { socket: site.socket },
      );
    })().catch((failure: unknown) => {
      state.listening = undefined;
      throw failure;
    });
    await state.listening;
  }

  /* ------------------------------ 远端事件 ------------------------------ */

  event(hostId: string, channel: RemoteChannel, event: RemotePushEvent): void {
    if (channel !== "control" || event.type !== "hook.request") return;
    const pending = this.forward(hostId, event).finally(() =>
      this.inflight.delete(pending),
    );
    this.inflight.add(pending);
  }

  /** 等在途的中继答复送完。给测试与关停用。 */
  async settled(): Promise<void> {
    await Promise.allSettled([...this.inflight]);
  }

  connected(hostId: string, channel: RemoteChannel): void {
    if (channel !== "control") return;
    const state = this.hosts.get(hostId);
    if (state === undefined || !state.wanted) return;
    // 新的 Worker 会话没有中继：重开。
    void this.listen(hostId, state).catch(() => undefined);
  }

  disconnected(hostId: string, channel: RemoteChannel): void {
    if (channel !== "control") return;
    const state = this.hosts.get(hostId);
    if (state === undefined) return;
    state.site = undefined;
    state.synced = undefined;
    state.listening = undefined;
    if (!state.wanted || state.timer !== undefined) return;
    // 画布上还可能有这台主机的 Agent 在跑：自己把连接拉起来，Hook 才有地方报。
    state.timer = setTimeout(() => {
      state.timer = undefined;
      void this.listen(hostId, state).catch(() => {
        // 连不上：下一次有请求把连接拉起来时，`connected` 会再开中继。
      });
    }, this.options.reconnectMs ?? 3_000);
    state.timer.unref?.();
  }

  /** 关停：不再重连。 */
  stop(): void {
    for (const state of this.hosts.values()) {
      if (state.timer !== undefined) clearTimeout(state.timer);
      state.timer = undefined;
      state.wanted = false;
    }
  }

  /**
   * 这条中继请求能不能交给本机 Hook 服务：它作用的节点必须正好分派在这条链路的
   * 主机上。执行主机只是替控制端跑进程——令牌与节点 id 都由它那边的进程带来，
   * 一台被攻破的主机可以编出任何 `nodeId`，所以归属由控制端按自己的库判定，不信
   * 请求里的任何声明。不作用于节点的请求只放行 `GET /verify`。拒绝时答原因（不含
   * 令牌），并记一条日志。
   */
  private refusal(hostId: string, event: RemotePushEvent): string | undefined {
    const nodeId = relayedNodeId(event);
    if (nodeId === "verify") return undefined;
    const owner =
      nodeId === undefined ? undefined : this.options.nodeHost(nodeId);
    if (nodeId !== undefined && owner === hostId) return undefined;
    this.options.log?.(
      "refused a relayed hook request for a node that is not on this host",
      {
        hostId,
        ...(nodeId === undefined ? {} : { nodeId }),
        ...(owner === undefined ? {} : { ownerHostId: owner }),
      },
    );
    return "The node is not placed on this execution host";
  }

  /** 把一条中继请求交给本机 Hook 服务，再把答复送回 Worker。 */
  private async forward(hostId: string, event: RemotePushEvent): Promise<void> {
    const relayId = event.relayId;
    if (typeof relayId !== "string") return;
    let status = 502;
    let headers: [string, string][] = [];
    let body: Buffer = Buffer.alloc(0);
    const refusal = this.refusal(hostId, event);
    const endpoint = (
      this.options.hookEndpoint ??
      (() => readLocalEndpoint(this.options.dataDir))
    )();
    if (refusal !== undefined) {
      status = 403;
      headers = [["content-type", "application/json"]];
      body = Buffer.from(
        JSON.stringify({ code: "forbidden", message: refusal }),
        "utf8",
      );
    } else if (endpoint !== undefined) {
      try {
        ({ status, headers, body } = await forwardTo(endpoint, event));
      } catch {
        status = 502;
      }
    }
    try {
      await this.options.call(hostId, "hook.reply", {
        relayId,
        status,
        headers,
        body: body.toString("base64"),
      });
    } catch (failure) {
      this.options.log?.("could not answer a relayed hook request", {
        hostId,
        error: failure instanceof Error ? failure.message : String(failure),
      });
    }
  }
}

/**
 * 一条中继请求声称作用于哪个节点：JSON 体里的 `nodeId`（Hook 上报、协作动词、
 * 模组问候、凭据）或查询串里的 `nodeId`（节点概览）。`"verify"` 是不作用于节点的
 * 健康探测；认不出来答 `undefined`。
 */
function relayedNodeId(event: RemotePushEvent): string | undefined {
  const target = typeof event.path === "string" ? event.path : "/";
  const method = typeof event.method === "string" ? event.method : "GET";
  const [path = "/", query = ""] = target.split("?", 2);
  if (method === "GET" && path === "/verify") return "verify";
  const fromQuery = new URLSearchParams(query).get("nodeId");
  if (fromQuery !== null && fromQuery !== "") return fromQuery;
  if (typeof event.body !== "string" || event.body === "") return undefined;
  try {
    const parsed = JSON.parse(
      Buffer.from(event.body, "base64").toString("utf8"),
    ) as { nodeId?: unknown } | null;
    const nodeId = parsed?.nodeId;
    return typeof nodeId === "string" && nodeId !== "" ? nodeId : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 节点分派在哪台执行主机上：节点数据里的 `ssh.hostId`，或配对主机的
 * `host.hostId`（设计 §3.4）。节点不存在、库读不了都答 `undefined`。
 */
export function nodeHostOfNode(
  database: DatabaseSync,
  nodeId: string,
): string | undefined {
  const ssh = sshHostOfNode(database, nodeId);
  if (ssh !== undefined) return ssh;
  try {
    const row = database
      .prepare(
        "SELECT json_extract(data_json, '$.host.hostId') AS host_id FROM nodes WHERE id = ?",
      )
      .get(nodeId) as { host_id?: unknown } | undefined;
    const hostId = row?.host_id;
    return typeof hostId === "string" && hostId !== "" ? hostId : undefined;
  } catch {
    return undefined;
  }
}

function tokenFile(
  site: RemoteIntegrationSite,
  nodeId: string,
  token: string,
): RemoteFile {
  return {
    path: (site.platform === "win32" ? win32 : posix).join(
      site.tokenDir,
      nodeId,
    ),
    content: token,
    mode: 0o600,
    sha256: createHash("sha256").update(token, "utf8").digest("hex"),
  };
}

/** 远端 shell 带的环境：身份照转，端点换成远端的，再加垫片目录与客户端时限。 */
export function remoteEnvironment(
  env: EnvPairs,
  site: RemoteIntegrationSite,
): EnvPairs {
  const forwarded: [string, string][] = [];
  for (const [key, value] of env) {
    if (!key.startsWith("ARMADRA_") || NOT_FORWARDED.has(key)) continue;
    if (!FORWARDABLE.test(value)) continue;
    forwarded.push([key, value]);
  }
  forwarded.push(
    ["ARMADRA_ENDPOINT_FILE", site.endpointFile],
    ["ARMADRA_HOOK_TIMEOUT_MS", REMOTE_HOOK_TIMEOUT_MS],
    ["ARMADRA_SHIMS", shimDirectory(site.root, targetOf(site))],
  );
  return forwarded;
}

/** 构建产物里的 Hook 客户端包；源码树里没有就是 `undefined`。 */
/** 本机的 ama 宿主适配器包；找不到答 `undefined`。 */
export function readAmaHostBundle(): string | undefined {
  const path = agentHostBundle();
  if (path === undefined) return undefined;
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

export function readHookBundle(
  candidates: readonly string[] = defaultBundleCandidates(),
): string | undefined {
  for (const candidate of candidates) {
    try {
      if (!statSync(candidate).isFile()) continue;
      return readFileSync(candidate, "utf8");
    } catch {
      // 下一个。
    }
  }
  return undefined;
}

function readLocalEndpoint(dataDir: string): LocalHookEndpoint | undefined {
  let values: Map<string, string>;
  try {
    values = parseEndpoint(readFileSync(hookEndpointFile(dataDir), "utf8"));
  } catch {
    return undefined;
  }
  const token = values.get("ARMADRA_HOOK_TOKEN");
  if (token === undefined) return undefined;
  const port = Number(values.get("ARMADRA_HOOK_PORT"));
  return {
    token,
    socket: values.get("ARMADRA_HOOK_SOCK"),
    port: Number.isInteger(port) && port > 0 ? port : undefined,
  };
}

/** 中继请求原样发给本机 Hook 服务，只把令牌换成真的。 */
async function forwardTo(
  endpoint: LocalHookEndpoint,
  event: RemotePushEvent,
): Promise<{ status: number; headers: [string, string][]; body: Buffer }> {
  const method = typeof event.method === "string" ? event.method : "GET";
  const path =
    typeof event.path === "string" && event.path.startsWith("/")
      ? event.path
      : "/";
  const body =
    typeof event.body === "string"
      ? Buffer.from(event.body, "base64")
      : Buffer.alloc(0);
  const headers: Record<string, string> = {};
  for (const pair of Array.isArray(event.headers) ? event.headers : []) {
    if (!Array.isArray(pair)) continue;
    const [name, value] = pair as unknown[];
    if (typeof name !== "string" || typeof value !== "string") continue;
    const lower = name.toLowerCase();
    if (
      lower === "host" ||
      lower === "connection" ||
      lower === "content-length" ||
      lower === "transfer-encoding" ||
      lower === "x-armadra-hook-token"
    ) {
      continue;
    }
    headers[name] = value;
  }
  headers["X-Armadra-Hook-Token"] = endpoint.token;
  headers["Content-Length"] = String(body.byteLength);
  headers.Connection = "close";
  if (endpoint.socket === undefined && endpoint.port === undefined) {
    throw new Error("The hook service has no address");
  }
  return await new Promise((resolve, reject) => {
    const outgoing = httpRequest(
      {
        method,
        path,
        headers,
        ...(endpoint.socket !== undefined
          ? { socketPath: endpoint.socket }
          : { host: "127.0.0.1", port: endpoint.port }),
        timeout: FORWARD_TIMEOUT_MS,
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () => {
          resolve({
            status: response.statusCode ?? 502,
            headers: headerPairs(response.headers),
            body: Buffer.concat(chunks),
          });
        });
        response.on("error", reject);
      },
    );
    outgoing.on("timeout", () => outgoing.destroy(new Error("timeout")));
    outgoing.on("error", reject);
    outgoing.end(body);
  });
}

function headerPairs(headers: IncomingHttpHeaders): [string, string][] {
  const pairs: [string, string][] = [];
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const one of value) pairs.push([name, one]);
    } else {
      pairs.push([name, value]);
    }
  }
  return pairs;
}
