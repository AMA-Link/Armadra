/**
 * `/api/acp/*`（契约 §14.2；ACP 会话视图设计 §4.2、§9.2）。
 *
 * 会话就是 `terminal_sessions` 的一行，所以这里的每条路都落到终端管理器的
 * 原语上，不另起一套：起会话 = `spawn`（后端 `acp`），提示 = `writeSubmit`
 * （人类驾驶者，与终端里敲键同一条租约语义），取消 = `ESC`，接回 = 同一行上
 * 起下一代（`revive`）。驱动切换先结束当前驱动、再在同一行上以另一种驱动起
 * 下一代，用 CLI 自己的会话 id 接回，接不回就新开并如实答 `resumed: false`。
 */

import { hostKindOf } from "../terminal/node-host";
import type { DatabaseSync } from "node:sqlite";

import { MAX_ACP_ATTACHMENTS, sessionModeEnabled } from "@armadra/shared";

import { acpOnlyAgent } from "../agent/probe";
import {
  agentRoleOf,
  canvasLaunchLine,
  nodeDialect,
} from "../agent/canvas-launch";
import { PERMISSION_MODES, canResume } from "../agent/launch";
import type { AgentSettings } from "../agent/registry";
import { getAgentStatus } from "../agent/status";
import { loadNode, loadSession, workspaceRoot } from "../collab/nodes";
import { humanActor } from "../drive/lease";
import { resolveUpload } from "../files/uploads";
import { CoreFailure, failureResult } from "../http/errors";
import type { CoreRequest, HandlerResult, RouteMatch } from "../http/router";
import { type DomainHandlers, registerProcedures } from "../http/rpc";
import type { CoreContext } from "../main";
import { timelineDomainOf } from "../timeline";
import { hibernatedSession } from "../terminal/hibernate";
import { resumeLine } from "../terminal/hibernator";
import type { TerminalSession } from "../terminal/manager";
import {
  DomainError,
  badRequest,
  jsonObject,
  optionalString,
} from "../workspaces/support";
import type { AcpAdapter } from "./adapters";
import { type AttachmentBlocks, attachmentBlocks } from "./attachments";
import { AcpError } from "./client";
import { AcpFeed } from "./feed";
import type { AcpStartPlan, AcpTerminalWiring } from "./index";
import { type SessionListing, withinRoot } from "./session-list";
import type { AcpModelState } from "./models";
import { sshHostOf } from "./ssh";

export interface AcpRouteDeps {
  readonly wiring: () => AcpTerminalWiring | undefined;
  readonly prepare: (nodeId: string, plan: AcpStartPlan) => void;
  readonly settings: () => AgentSettings;
  readonly adapterFor: (
    settings: AgentSettings,
    agentId: string,
  ) => AcpAdapter | undefined;
  readonly cwdOf: (path: string) => string;
  /**
   * 契约 §51：预启动这家的适配器（不等它起好）。没装配时（只起部分域的用例）
   * 缺席，路由照样答 204。
   */
  readonly prestart?: (
    workspaceId: string,
    agentId: string,
    cwd: string,
  ) => void;
  /** 登录（P1-3）；缺席 = 没装配，路由答 `acp_unsupported`。 */
  readonly authenticate?: (
    agentId: string,
    methodId: string,
    cwd: string,
  ) => Promise<void>;
  readonly logout?: (agentId: string, cwd: string) => Promise<void>;
  /** 列 Agent 自己的会话（P2-7）。 */
  readonly listSessions?: (
    workspaceId: string,
    agentId: string,
    cwd: string,
    params: { readonly cwd?: string; readonly cursor?: string },
  ) => Promise<SessionListing>;
}

/** 正在切换驱动或接回的节点：这段时间里投递把「没有会话」当「还早」。 */
const busyNodes = new Map<string, Promise<unknown>>();

export function acpSwitching(nodeId: string): boolean {
  return busyNodes.has(nodeId);
}

/**
 * 投递时接回断掉的 ACP 会话（契约 §129.5）。core 重启（`failed`）或适配器自己
 * 退出（`exited`）、不是人停的（`termination_intent = 'none'`）才接；同一个节点
 * 一分钟最多一次，接起来就崩的适配器不会被投递反复拉起。
 */
let deliveryReviver:
  ((nodeId: string) => Promise<boolean> | undefined) | undefined;
const revivedAt = new Map<string, number>();
export const DELIVERY_REVIVE_COOLDOWN_MS = 60_000;

/** 有就开始接回并答它的结果；不该接的答 `undefined`。同步占住节点。 */
export function reviveAcpForDelivery(
  nodeId: string,
): Promise<boolean> | undefined {
  return deliveryReviver?.(nodeId);
}

/**
 * 协作域的 `canvas model` 与模型建议借用的两个 ACP 操作（契约 §135）：落模型走
 * 与 `PUT …/model` 同一份实现（会话行不活先接回），读目录只读活着的会话。
 */
interface AcpNodeModels {
  set(nodeId: string, modelId: string): Promise<void>;
  catalog(nodeId: string): AcpModelState | undefined;
}
let nodeModels: AcpNodeModels | undefined;

/** 给 ACP 驱动的节点落一个模型；没有装配答 `undefined`。 */
export function setAcpNodeModel(
  nodeId: string,
  modelId: string,
): Promise<void> | undefined {
  return nodeModels?.set(nodeId, modelId);
}

/** 活着的 ACP 会话报的模型目录；没有就是 `undefined`。 */
export function acpNodeModels(nodeId: string): AcpModelState | undefined {
  return nodeModels?.catalog(nodeId);
}

/** 用例之间清掉冷却。 */
export function resetDeliveryRevive(): void {
  revivedAt.clear();
}

function reviveAllowed(nodeId: string, now: number): boolean {
  const last = revivedAt.get(nodeId);
  if (last !== undefined && now - last < DELIVERY_REVIVE_COOLDOWN_MS) {
    return false;
  }
  revivedAt.set(nodeId, now);
  return true;
}

/** 节点当前那一行：ACP、已结束、不是人停的、也不是休眠。 */
export function revivableRow(
  database: DatabaseSync,
  nodeId: string,
): { readonly id: string; readonly agentId: string } | undefined {
  const sessionId = loadSession(database, nodeId)?.sessionId;
  if (sessionId === undefined) return undefined;
  const row = database
    .prepare(
      "SELECT backend_kind, status, termination_intent, agent_id FROM terminal_sessions WHERE id = ?",
    )
    .get(sessionId) as
    | {
        backend_kind: string;
        status: string;
        termination_intent: string;
        agent_id: string | null;
      }
    | undefined;
  if (
    row === undefined ||
    row.backend_kind !== "acp" ||
    row.agent_id === null ||
    (row.status !== "failed" && row.status !== "exited") ||
    row.termination_intent !== "none"
  ) {
    return undefined;
  }
  return { id: sessionId, agentId: row.agent_id };
}

/**
 * 依赖编排替 ACP 节点起会话（会话页新建、工作流起角色）与页面挂载时的
 * `createSession` 走同一把节点锁：后到的那一个看到活着的 ACP 行就复用它。
 * 以前两条路各起一个适配器，同一个节点两个进程、一条成了孤儿（#1077）。
 */
export function acpSpawnOnce(
  database: DatabaseSync,
  manager: {
    isAlive(sessionId: string): boolean;
    session(sessionId: string): TerminalSession;
  },
  nodeId: string,
  spawn: () => Promise<TerminalSession>,
): Promise<TerminalSession> {
  return exclusive(nodeId, async () => {
    const latest = loadSession(database, nodeId);
    if (latest !== undefined && manager.isAlive(latest.sessionId)) {
      const row = manager.session(latest.sessionId);
      if (row.backend === "acp") return row;
    }
    return spawn();
  });
}

/** 同一个节点上的起、停、切换一次一个。 */
function exclusive<T>(nodeId: string, job: () => Promise<T>): Promise<T> {
  const previous = busyNodes.get(nodeId) ?? Promise.resolve();
  const next = previous.then(job, job);
  const settled = next.then(
    () => undefined,
    () => undefined,
  );
  busyNodes.set(nodeId, settled);
  void settled.then(() => {
    if (busyNodes.get(nodeId) === settled) busyNodes.delete(nodeId);
  });
  return next;
}

/**
 * 契约 §39.9：页面给一轮起的 `clientTurnId` → 那一次投递。同一会话同一 id 答同一
 * 个结果、只投递一次；投递失败（拒绝、会话没了）的删掉，好让重发真的再投。只记
 * 最近 {@link PROMPT_IDS} 个，core 重启后从空开始。
 */
const promptsById = new Map<string, Promise<{ turnId: string }>>();
const PROMPT_IDS = 512;

/** 同一会话行上的提示一次一个：记页面回合 id、投递、读回合 id 之间不插队。 */
const promptLocks = new Map<string, Promise<unknown>>();

function promptLocked<T>(rowId: string, job: () => Promise<T>): Promise<T> {
  const previous = promptLocks.get(rowId) ?? Promise.resolve();
  const next = previous.then(job, job);
  const settled = next.then(
    () => undefined,
    () => undefined,
  );
  promptLocks.set(rowId, settled);
  void settled.then(() => {
    if (promptLocks.get(rowId) === settled) promptLocks.delete(rowId);
  });
  return next;
}

function failure(error: unknown): HandlerResult {
  // `DomainError` 与 `TerminalError` 都是 `CoreFailure`。
  if (error instanceof CoreFailure) {
    // 带细节的拒绝（`acp_auth_required` 的登录方式）与 RPC 门面同一个形状。
    const { status, body } = failureResult(error);
    return { status, body };
  }
  if (error instanceof AcpError) {
    return {
      status: acpStatus(error.code),
      body:
        error.details === undefined
          ? error.toJSON()
          : { ...error.toJSON(), details: error.details },
    };
  }
  if (error instanceof SyntaxError) {
    return {
      status: 400,
      body: { code: "bad_request", message: "Request body is not valid JSON" },
    };
  }
  throw error;
}

function acpStatus(code: string): number {
  switch (code) {
    case "acp_not_installed":
    case "acp_unsupported":
    case "acp_mode_unsupported":
    case "acp_no_raw_write":
      return 400;
    case "acp_image_unsupported":
    case "acp_attachment_unsupported":
    case "acp_auth_unsupported":
    case "acp_list_unsupported":
    case "acp_mode_unavailable":
    case "acp_model_unavailable":
    case "acp_config_unavailable":
    case "acp_model_unsupported":
    case "acp_auth_required":
    case "acp_cli_outdated":
    case "acp_node_outdated":
    case "acp_protocol_unsupported":
    case "acp_cwd_missing":
    case "pi_outdated":
    case "pi_missing":
    case "pi_no_model":
    case "acp_session":
    case "awaiting_approval":
      return 409;
    case "acp_session_timeout":
      return 504;
    case "acp_attachment_too_large":
      return 413;
    default:
      return 502;
  }
}

const domain = (status: number, code: string, message: string) =>
  new DomainError(status, code, message);

function param(match: RouteMatch, name: string): string {
  const value = match.params[name];
  if (value === undefined) throw badRequest(`${name} is missing`);
  return value;
}

/** 人在会话视图里发的：与终端里敲键同一个人类驾驶者（`/drive` 同一条规矩）。 */
function humanOf(wiring: AcpTerminalWiring, sessionId: string) {
  const held = wiring.manager.driveLease(sessionId).holder;
  return held?.kind === "human"
    ? humanActor(held.id, held.displayName)
    : humanActor("local", "");
}

function agentOf(node: { readonly data: Record<string, unknown> }) {
  const agent = node.data.agent;
  return agent !== null && typeof agent === "object"
    ? (agent as Record<string, unknown>)
    : {};
}

/** 终端侧起在这台远端主机上要带的请求字段：SSH 主机经 `ssh`，配对主机经 `worker` 后端。 */
function terminalHostOf(
  hostId: string | undefined,
): { sshHostId: string } | { workerHostId: string } | Record<string, never> {
  if (hostId === undefined) return {};
  return hostKindOf(hostId) === "ssh"
    ? { sshHostId: hostId }
    : { workerHostId: hostId };
}

/** 这个节点是不是 SSH 节点（节点还没落盘时不是）。 */
function sshOf(database: DatabaseSync, nodeId: string): string | undefined {
  return sshHostOf(loadNode(database, nodeId)?.data);
}

/** 契约 §56：`attachments: [{ uploadId }]`，最多 {@link MAX_ACP_ATTACHMENTS} 个。 */
function uploadIdsOf(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > MAX_ACP_ATTACHMENTS) {
    throw badRequest(
      `attachments must be a list of at most ${MAX_ACP_ATTACHMENTS} uploads`,
    );
  }
  return value.map((item) => {
    const id =
      item !== null && typeof item === "object"
        ? (item as Record<string, unknown>).uploadId
        : undefined;
    if (typeof id !== "string" || !/^[0-9a-f]{32}$/.test(id)) {
      throw badRequest("attachments[].uploadId is invalid");
    }
    return id;
  });
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

export function installRoutes(context: CoreContext, deps: AcpRouteDeps): void {
  const database: DatabaseSync = context.db.database;

  const need = async (): Promise<AcpTerminalWiring> => {
    const wiring = deps.wiring();
    if (wiring === undefined) {
      throw domain(
        503,
        "unavailable",
        "The terminal domain is not assembled in this core",
      );
    }
    await wiring.ready;
    return wiring;
  };

  const route = (
    method: string,
    path: string,
    handler: (
      match: RouteMatch,
      request: CoreRequest,
    ) => Promise<HandlerResult>,
  ) => {
    context.server.router.handle(method, path, async (match, request) => {
      try {
        return await handler(match, request);
      } catch (error) {
        return failure(error);
      }
    });
  };

  /**
   * 契约 §43.1（`acp.*`）：旧路径的 handler 先把路径参数、查询串与体读出来，再调
   * 下面同一份操作；procedure 的入参已由门面按契约解析。拒绝一律抛 `CoreFailure`，
   * ACP 自己的错误（`AcpError`）在这里换成同码同状态的 `CoreFailure`。
   */
  const guarded =
    <A extends unknown[], R>(operation: (...args: A) => Promise<R>) =>
    async (...args: A): Promise<R> => {
      try {
        return await operation(...args);
      } catch (error) {
        if (error instanceof AcpError) {
          throw new CoreFailure(
            acpStatus(error.code),
            error.code,
            error.message,
            error.details,
          );
        }
        throw error;
      }
    };

  /** 节点上这一行的下一代（接回）。休眠着的走休眠执行者，好让它的状态机对得上。 */
  const relaunchNow = async (
    wiring: AcpTerminalWiring,
    nodeId: string,
    rowId: string,
    agentId: string,
  ): Promise<TerminalSession> => {
    if (wiring.manager.isAlive(rowId)) return wiring.manager.session(rowId);
    if (hibernatedSession(database, nodeId)?.sessionId === rowId) {
      await wiring.hibernator.wake(nodeId, "focus");
      return wiring.manager.session(rowId);
    }
    return wiring.manager.revive(
      rowId,
      wiring.environment(nodeId, agentId, {
        acp: true,
        ssh: sshOf(database, nodeId) !== undefined,
      }),
      { ended: true },
    );
  };
  const relaunch = (
    wiring: AcpTerminalWiring,
    nodeId: string,
    rowId: string,
    agentId: string,
  ): Promise<TerminalSession> =>
    exclusive(nodeId, () => relaunchNow(wiring, nodeId, rowId, agentId));

  // 投递接回（契约 §129.5）：占住节点是同步的，调用者这一拍里就看得到
  // `acpSwitching`，门链把「没有会话」当「还早」排队。
  deliveryReviver = (nodeId) => {
    const wiring = deps.wiring();
    const row =
      wiring === undefined ? undefined : revivableRow(database, nodeId);
    if (wiring === undefined || row === undefined) return undefined;
    if (wiring.manager.isAlive(row.id) || !reviveAllowed(nodeId, Date.now())) {
      return undefined;
    }
    return exclusive(nodeId, async () => {
      await wiring.ready;
      await relaunchNow(wiring, nodeId, row.id, row.agentId);
      return true;
    });
  };

  /** 一个活着的 ACP 会话行；结束了的（休眠、重启、适配器退出）先接回。 */
  const live = async (
    wiring: AcpTerminalWiring,
    rowId: string,
  ): Promise<TerminalSession> => {
    const row = wiring.manager.session(rowId);
    if (row.backend !== "acp") {
      throw domain(409, "acp_session", "This session is not driven over ACP");
    }
    if (wiring.manager.isAlive(rowId)) return row;
    const nodeId = row.ownerNodeId;
    if (nodeId === null || row.agentId === null) {
      throw domain(409, "acp_exited", "The ACP session has ended");
    }
    if (loadSession(database, nodeId)?.sessionId !== rowId) {
      throw domain(
        409,
        "conflict",
        "This node has moved on to another session",
      );
    }
    return relaunch(wiring, nodeId, rowId, row.agentId);
  };

  /* -------------------------------- 起会话 -------------------------------- */

  const createSession = guarded(async (body: Record<string, unknown>) => {
    const wiring = await need();
    const workspaceId = optionalString(body, "workspaceId");
    const nodeId = optionalString(body, "nodeId");
    const cwd = optionalString(body, "cwd");
    const agentId = optionalString(body, "agentId");
    if (!workspaceId || !nodeId || !cwd || !agentId) {
      throw badRequest("workspaceId, nodeId, cwd and agentId are required");
    }
    if (!sessionModeEnabled()) {
      throw domain(
        409,
        "driver_unsupported",
        "Session mode is turned off; only the terminal driver is available",
      );
    }
    const permissionMode = optionalString(body, "permissionMode");
    if (
      permissionMode !== undefined &&
      !(PERMISSION_MODES as readonly string[]).includes(permissionMode)
    ) {
      throw badRequest("permissionMode is not a known mode");
    }
    const model = optionalString(body, "model");
    const resume = optionalString(body, "resume");
    const prompt = optionalString(body, "prompt");
    const settings = deps.settings();
    if (deps.adapterFor(settings, agentId) === undefined) {
      throw new AcpError(
        "acp_unsupported",
        `${agentId} has no ACP entry point`,
      );
    }

    // SSH 节点：适配器起在执行主机上，`cwd` 是那边的路径，不按本机规则解析。
    const ssh = sshOf(database, nodeId) !== undefined;
    const row = await exclusive(nodeId, async () => {
      const latest = loadSession(database, nodeId);
      if (latest !== undefined) {
        const existing = wiring.manager.session(latest.sessionId);
        if (wiring.manager.isAlive(latest.sessionId)) {
          // 两台设备同时挂载、或者重试：同一个节点只有一个活会话。
          if (existing.backend === "acp") return existing;
          throw domain(
            409,
            "conflict",
            "A terminal is running for this node; switch its driver instead",
          );
        }
        if (existing.backend === "acp") {
          deps.prepare(nodeId, {
            agentId,
            permissionMode,
            model,
            resume:
              resume ?? getAgentStatus(database, nodeId)?.sessionId ?? null,
          });
          return wiring.manager.revive(
            latest.sessionId,
            wiring.environment(nodeId, agentId, { acp: true, ssh }),
            { ended: true },
          );
        }
      }
      deps.prepare(nodeId, {
        agentId,
        permissionMode,
        model,
        resume: resume ?? null,
      });
      const adapter = deps.adapterFor(settings, agentId) as AcpAdapter;
      return wiring.manager.spawn({
        workspaceId,
        cwd: ssh ? cwd : deps.cwdOf(cwd),
        command: adapter.program,
        kind: "terminal",
        ownerNodeId: nodeId,
        agentId,
        backend: "acp",
        env: wiring.environment(nodeId, agentId, { acp: true, ssh }),
      });
    });
    if (prompt !== undefined && prompt.trim() !== "") {
      await wiring.manager.writeSubmit(
        row.id,
        row.generation,
        prompt,
        humanOf(wiring, row.id),
      );
    }
    return wiring.manager.session(row.id);
  });

  /* -------------------------------- 预启动 -------------------------------- */

  // 契约 §51：菜单打开时页面对默认 Agent 调一次。只是提速：工作空间没有根目录、
  // 不是 ACP 入口时同样答 204，不报错。
  const prestart = guarded(async (body: Record<string, unknown>) => {
    const workspaceId = optionalString(body, "workspaceId");
    const agentId = optionalString(body, "agentId");
    if (!workspaceId || !agentId) {
      throw badRequest("workspaceId and agentId are required");
    }
    const root = workspaceRoot(database, workspaceId);
    if (root === undefined) {
      throw domain(404, "not_found", "Workspace not found");
    }
    if (deps.adapterFor(deps.settings(), agentId) === undefined) return;
    // 接回已有节点：按节点自己的目录预启动。节点在别的工作空间、是 SSH 节点
    // （适配器起在执行主机上，本机预启动没有意义）时只当没这回事。
    const nodeId = optionalString(body, "nodeId");
    let cwd = root;
    if (nodeId !== undefined && nodeId !== "") {
      const node = loadNode(database, nodeId);
      if (node === undefined || node.workspaceId !== workspaceId) {
        throw domain(404, "not_found", "Node not found");
      }
      if (sshHostOf(node.data) !== undefined) return;
      const own = node.data.cwd;
      if (typeof own === "string" && own !== "") cwd = own;
    }
    deps.prestart?.(workspaceId, agentId, deps.cwdOf(cwd));
  });

  /* --------------------- 登录、登出与 Agent 自己的会话 --------------------- */

  /**
   * 这几条都对着「这块画布所在机器上的 CLI」：按体里的工作空间取根目录作适配器
   * 的工作目录。SSH 节点的 CLI 在执行主机上，本机登录 / 列会话没有意义，直接
   * 拒绝；节点缺省不带。
   */
  const hostScope = (
    body: Record<string, unknown>,
    unsupported: "acp_auth_unsupported" | "acp_list_unsupported",
  ): { workspaceId: string; agentId: string; cwd: string } => {
    const workspaceId = optionalString(body, "workspaceId");
    const agentId = optionalString(body, "agentId");
    if (!workspaceId || !agentId) {
      throw badRequest("workspaceId and agentId are required");
    }
    const root = workspaceRoot(database, workspaceId);
    if (root === undefined) {
      throw domain(404, "not_found", "Workspace not found");
    }
    const nodeId = optionalString(body, "nodeId");
    if (nodeId !== undefined && nodeId !== "") {
      const node = loadNode(database, nodeId);
      if (node === undefined || node.workspaceId !== workspaceId) {
        throw domain(404, "not_found", "Node not found");
      }
      if (sshHostOf(node.data) !== undefined) {
        throw new AcpError(
          unsupported,
          "this agent runs on another host; do it there",
        );
      }
    }
    return { workspaceId, agentId, cwd: deps.cwdOf(root) };
  };

  /** 同一家的登录 / 登出一次一个。 */
  const authBusy = new Set<string>();
  const authExclusive = async (
    agentId: string,
    job: () => Promise<void>,
  ): Promise<void> => {
    if (authBusy.has(agentId)) {
      throw domain(409, "conflict", "A sign-in is already running");
    }
    authBusy.add(agentId);
    try {
      await job();
    } finally {
      authBusy.delete(agentId);
    }
  };

  const authenticate = guarded(async (body: Record<string, unknown>) => {
    const scope = hostScope(body, "acp_auth_unsupported");
    const methodId = optionalString(body, "methodId");
    if (!methodId) throw badRequest("methodId is required");
    if (deps.authenticate === undefined) {
      throw new AcpError("acp_unsupported", "ACP is not assembled");
    }
    const run = deps.authenticate;
    await authExclusive(scope.agentId, () =>
      run(scope.agentId, methodId, scope.cwd),
    );
  });

  const logout = guarded(async (body: Record<string, unknown>) => {
    const scope = hostScope(body, "acp_auth_unsupported");
    if (deps.logout === undefined) {
      throw new AcpError("acp_unsupported", "ACP is not assembled");
    }
    const run = deps.logout;
    await authExclusive(scope.agentId, () => run(scope.agentId, scope.cwd));
  });

  const agentSessions = guarded(
    async (body: Record<string, unknown>): Promise<SessionListing> => {
      const scope = hostScope(body, "acp_list_unsupported");
      if (deps.listSessions === undefined) {
        throw new AcpError("acp_unsupported", "ACP is not assembled");
      }
      const asked = optionalString(body, "cwd");
      const cursor = optionalString(body, "cursor");
      // 目录只能是工作空间根或它之下：空 = 根；根以外的一律拒绝，免得拿这条路
      // 去看这台主机上别的项目的会话（权限只核对了这个工作空间）。
      const cwd =
        asked === undefined || asked === "" ? scope.cwd : deps.cwdOf(asked);
      if (!withinRoot(scope.cwd, cwd)) {
        throw badRequest("cwd must be inside the workspace root");
      }
      return deps.listSessions(scope.workspaceId, scope.agentId, scope.cwd, {
        cwd,
        ...(cursor === undefined || cursor === "" ? {} : { cursor }),
      });
    },
  );

  /* --------------------------------- 回合 --------------------------------- */

  /** 契约 §56：上传 id → 这一轮的内容块。上传按会话所在的工作空间找。 */
  const attachmentsFor = (
    wiring: AcpTerminalWiring,
    row: TerminalSession,
    uploadIds: readonly string[],
  ): AttachmentBlocks | undefined => {
    if (uploadIds.length === 0) return undefined;
    const session = wiring.backend.sessionByRow(row.id);
    if (session === undefined) {
      throw domain(409, "acp_exited", "The ACP session has ended");
    }
    const uploads = uploadIds.map((id) =>
      resolveUpload(context.dataDir, row.workspaceId, id),
    );
    return attachmentBlocks(
      uploads,
      session.promptCapabilities,
      session.remote,
    );
  };

  const deliverPrompt = (
    sessionId: string,
    prompt: string,
    clientTurnId: string | undefined,
    uploadIds: readonly string[] = [],
  ) =>
    promptLocked(sessionId, async () => {
      const wiring = await need();
      const row = await live(wiring, sessionId);
      const attachments = attachmentsFor(wiring, row, uploadIds);
      wiring.backend.expectClientTurn(row.sessionKey, clientTurnId);
      wiring.backend.expectAttachments(row.sessionKey, attachments);
      try {
        await wiring.manager.writeSubmit(
          row.id,
          row.generation,
          prompt,
          humanOf(wiring, row.id),
        );
      } finally {
        wiring.backend.expectClientTurn(row.sessionKey, undefined);
        wiring.backend.expectAttachments(row.sessionKey, undefined);
      }
      const turnId = wiring.backend.lastTurn(row.sessionKey) ?? "";
      return { turnId };
    });

  const sendPrompt = guarded(
    async (
      sessionId: string,
      text: unknown,
      clientTurn?: unknown,
      attachments?: unknown,
    ) => {
      const uploadIds = uploadIdsOf(attachments);
      const prompt =
        text === undefined || text === null || text === ""
          ? ""
          : optionalString({ text }, "text");
      if (
        prompt === undefined ||
        (prompt.trim() === "" && uploadIds.length === 0)
      ) {
        throw badRequest("text is required");
      }
      if (
        clientTurn !== undefined &&
        clientTurn !== null &&
        (typeof clientTurn !== "string" ||
          clientTurn === "" ||
          clientTurn.length > 128)
      ) {
        throw badRequest("clientTurnId must be a string of 1 to 128 chars");
      }
      const clientTurnId =
        typeof clientTurn === "string" ? clientTurn : undefined;
      if (clientTurnId === undefined) {
        return deliverPrompt(sessionId, prompt, undefined, uploadIds);
      }
      const key = `${sessionId}\n${clientTurnId}`;
      const seen = promptsById.get(key);
      if (seen !== undefined) return seen;
      const delivery = deliverPrompt(
        sessionId,
        prompt,
        clientTurnId,
        uploadIds,
      );
      promptsById.set(key, delivery);
      if (promptsById.size > PROMPT_IDS) {
        const oldest = promptsById.keys().next().value;
        if (oldest !== undefined) promptsById.delete(oldest);
      }
      delivery.catch(() => {
        if (promptsById.get(key) === delivery) promptsById.delete(key);
      });
      return delivery;
    },
  );

  const cancel = guarded(async (rowId: string) => {
    const wiring = await need();
    const row = wiring.manager.session(rowId);
    if (row.backend !== "acp") {
      throw domain(409, "acp_session", "This session is not driven over ACP");
    }
    // 与节点头「打断这一轮」、`interrupt` 动词同一个原语：一个 ESC。
    await wiring.backend.sessionByRow(rowId)?.cancel();
  });

  const setMode = guarded(async (sessionId: string, value: unknown) => {
    const wiring = await need();
    const modeId = optionalString({ modeId: value }, "modeId");
    if (modeId === undefined || modeId === "") {
      throw badRequest("modeId is required");
    }
    const row = await live(wiring, sessionId);
    const session = wiring.backend.sessionByRow(row.id);
    if (session === undefined) {
      throw domain(409, "acp_exited", "The ACP session has ended");
    }
    await session.setMode(modeId);
  });

  // 契约 §26.2：`session/set_config_option` 落模型。目录里没有、或客户端没有
  // 这个能力时 409；节点数据里的 `agent.model` 由页面写回。
  const setModel = guarded(async (sessionId: string, value: unknown) => {
    const wiring = await need();
    const modelId = optionalString({ modelId: value }, "modelId");
    if (modelId === undefined || modelId === "") {
      throw badRequest("modelId is required");
    }
    const row = await live(wiring, sessionId);
    const session = wiring.backend.sessionByRow(row.id);
    if (session === undefined) {
      throw domain(409, "acp_exited", "The ACP session has ended");
    }
    await session.setModel(modelId);
  });

  nodeModels = {
    set: async (nodeId, modelId) => {
      const sessionId = loadSession(database, nodeId)?.sessionId;
      if (sessionId === undefined) {
        throw domain(409, "acp_exited", "The ACP session has ended");
      }
      await setModel(sessionId, modelId);
    },
    catalog: (nodeId) => {
      const wiring = deps.wiring();
      const sessionId = loadSession(database, nodeId)?.sessionId;
      if (wiring === undefined || sessionId === undefined) return undefined;
      return wiring.backend.sessionByRow(sessionId)?.models ?? undefined;
    },
  };

  // 任意一个会话配置项（推理强度、其他 select 与 boolean）；不在 Agent 给的列表里
  // 或值不合时 409。
  const setConfigOption = guarded(
    async (sessionId: string, configId: unknown, value: unknown) => {
      const wiring = await need();
      if (typeof configId !== "string" || configId === "") {
        throw badRequest("configId is required");
      }
      if (typeof value !== "string" && typeof value !== "boolean") {
        throw badRequest("value must be a string or a boolean");
      }
      const row = await live(wiring, sessionId);
      const session = wiring.backend.sessionByRow(row.id);
      if (session === undefined) {
        throw domain(409, "acp_exited", "The ACP session has ended");
      }
      await session.setConfigOption(configId, value);
    },
  );

  /* ------------------------------- 驱动切换 ------------------------------- */

  const changeDriver = guarded(async (nodeId: string, value: unknown) => {
    const wiring = await need();
    const driver = optionalString({ driver: value }, "driver");
    if (driver !== "acp" && driver !== "terminal") {
      throw badRequest("driver must be acp or terminal");
    }
    // 会话模式关着（Armadra#1208）：不再起 ACP 驱动。
    if (driver === "acp" && !sessionModeEnabled()) {
      throw domain(
        409,
        "driver_unsupported",
        "Session mode is turned off; only the terminal driver is available",
      );
    }
    // 目录家只有 ACP 驱动（设计 D2）：没有终端启动行、权限旗标与画面特征。
    const nodeAgent = loadNode(database, nodeId)?.agentId;
    if (
      driver === "terminal" &&
      nodeAgent !== null &&
      nodeAgent !== undefined &&
      acpOnlyAgent(nodeAgent)
    ) {
      throw domain(
        400,
        "driver_unsupported",
        `${nodeAgent} only runs as an ACP session; it has no terminal driver`,
      );
    }
    // 时间线（契约 §82）：切换期间活动是 `switching`，切完写一条 `driver_switched`。
    // 同一行同一条时间线，所以切换前后的内容连在一起。
    const timeline = timelineDomainOf(context.server);
    const before = loadSession(database, nodeId);
    const owner = loadNode(database, nodeId);
    const current =
      before === undefined
        ? undefined
        : wiring.manager.session(before.sessionId);
    const noop =
      current !== undefined &&
      wiring.manager.isAlive(current.id) &&
      (current.backend === "acp") === (driver === "acp");
    const marked =
      timeline !== undefined &&
      owner !== undefined &&
      current !== undefined &&
      !noop &&
      timeline.store.get(current.id) !== undefined
        ? { timeline, rowId: current.id, workspaceId: owner.workspaceId }
        : undefined;
    if (marked !== undefined) {
      marked.timeline.open({
        timelineId: marked.rowId,
        workspaceId: marked.workspaceId,
        nodeId,
      });
      marked.timeline.activity.switching(marked.rowId);
    }
    let result: Awaited<ReturnType<typeof switchDriver>>;
    try {
      result = await switchDriver(wiring, nodeId, driver);
    } catch (error) {
      marked?.timeline.activity.ready(marked.rowId);
      throw error;
    }
    if (marked !== undefined) {
      new AcpFeed(marked.timeline, {
        rowId: result.sessionId,
        nodeId,
        workspaceId: result.workspaceId,
        generation: wiring.manager.session(result.sessionId)?.generation ?? 0,
      }).notice("driver_switched", { driver });
      // ACP 的新会话自己 `ready`；切到终端的由终端来源接手，这里先回到空闲。
      if (driver === "terminal")
        marked.timeline.activity.ready(result.sessionId);
    }
    context.bus.emit("workspace.event", {
      workspaceId: result.workspaceId,
      event: {
        type: "acp.driver",
        nodeId,
        driver,
        sessionId: result.sessionId,
        resumed: result.resumed,
      },
    });
    return { sessionId: result.sessionId, resumed: result.resumed };
  });

  /* ------------------------ 契约 §43.1 与旧路径的登记 ----------------------- */

  const procedures = {
    createSession: (input: Record<string, unknown>) => createSession(input),
    prompt: ({
      sessionId,
      text,
      clientTurnId,
      attachments,
    }: {
      sessionId: string;
      text?: unknown;
      clientTurnId?: unknown;
      attachments?: unknown;
    }) => sendPrompt(sessionId, text, clientTurnId, attachments),
    cancel: ({ sessionId }: { sessionId: string }) => cancel(sessionId),
    setMode: ({ sessionId, modeId }: { sessionId: string; modeId?: unknown }) =>
      setMode(sessionId, modeId),
    setModel: ({
      sessionId,
      modelId,
    }: {
      sessionId: string;
      modelId?: unknown;
    }) => setModel(sessionId, modelId),
    setConfigOption: ({
      sessionId,
      configId,
      value,
    }: {
      sessionId: string;
      configId?: unknown;
      value?: unknown;
    }) => setConfigOption(sessionId, configId, value),
    switchDriver: ({ nodeId, driver }: { nodeId: string; driver?: unknown }) =>
      changeDriver(nodeId, driver),
  };
  registerProcedures(
    context.server,
    "acp",
    procedures as unknown as DomainHandlers<"acp">,
  );

  route("POST", "/api/acp/prestart", async (_match, request) => {
    await prestart(jsonObject(request.body));
    return { status: 204 };
  });
  route("POST", "/api/acp/auth/authenticate", async (_match, request) => {
    await authenticate(jsonObject(request.body));
    return { status: 204 };
  });
  route("POST", "/api/acp/auth/logout", async (_match, request) => {
    await logout(jsonObject(request.body));
    return { status: 204 };
  });
  route("POST", "/api/acp/agent-sessions", async (_match, request) => ({
    status: 200,
    body: await agentSessions(jsonObject(request.body)),
  }));
  route("POST", "/api/acp/sessions", async (_match, request) => ({
    status: 200,
    body: await createSession(jsonObject(request.body)),
  }));
  route(
    "POST",
    "/api/acp/sessions/{sessionId}/prompt",
    async (match, request) => ({
      status: 200,
      body: await sendPrompt(
        param(match, "sessionId"),
        jsonObject(request.body).text,
        jsonObject(request.body).clientTurnId,
        jsonObject(request.body).attachments,
      ),
    }),
  );
  route("POST", "/api/acp/sessions/{sessionId}/cancel", async (match) => {
    await cancel(param(match, "sessionId"));
    return { status: 204 };
  });
  route(
    "POST",
    "/api/acp/sessions/{sessionId}/mode",
    async (match, request) => {
      await setMode(param(match, "sessionId"), jsonObject(request.body).modeId);
      return { status: 204 };
    },
  );
  route(
    "PUT",
    "/api/acp/sessions/{sessionId}/model",
    async (match, request) => {
      await setModel(
        param(match, "sessionId"),
        jsonObject(request.body).modelId,
      );
      return { status: 204 };
    },
  );
  route(
    "PUT",
    "/api/acp/sessions/{sessionId}/config",
    async (match, request) => {
      const body = jsonObject(request.body);
      await setConfigOption(
        param(match, "sessionId"),
        body.configId,
        body.value,
      );
      return { status: 204 };
    },
  );
  route("POST", "/api/acp/nodes/{nodeId}/driver", async (match, request) => ({
    status: 200,
    body: await changeDriver(
      param(match, "nodeId"),
      jsonObject(request.body).driver,
    ),
  }));

  /**
   * 设计 §4.2 的五步：审批挂着就拒；结束当前驱动（行记 `switch`）；读 CLI 的
   * 会话 id；在**同一行**上以另一种驱动起下一代（能接回就接回）；投递队列不
   * 动，出队门链在新驱动下重跑。第二步做完之前第四步不开始，这段时间里节点
   * 「睡着」（`acpSwitching`），`send` 排队。
   */
  const switchDriver = (
    wiring: AcpTerminalWiring,
    nodeId: string,
    driver: "acp" | "terminal",
  ) =>
    exclusive(nodeId, async () => {
      const node = loadNode(database, nodeId);
      if (node === undefined) {
        throw domain(404, "not_found", "Node not found");
      }
      const agentId = node.agentId ?? undefined;
      if (agentId === undefined) {
        throw badRequest("This node does not run an agent");
      }
      const settings = deps.settings();
      const adapter = deps.adapterFor(settings, agentId);
      if (adapter === undefined) {
        throw new AcpError(
          "acp_unsupported",
          `${agentId} has no ACP entry point`,
        );
      }
      const status = getAgentStatus(database, nodeId);
      if (status?.state === "blocked" || status?.state === "waiting") {
        throw new AcpError(
          "awaiting_approval",
          "Answer the pending approval before switching",
        );
      }
      const agent = agentOf(node);
      // SSH 节点（契约 §26 的 SSH 小节）：ACP 侧的适配器、终端侧的 shell 都经
      // `ssh` 起在执行主机上；工作目录是那边的路径。
      const sshHostId = sshHostOf(node.data);
      const ssh = sshHostId !== undefined;
      const cwdFor = (path: string) => (ssh ? path : deps.cwdOf(path));

      // 1. 结束当前驱动。
      const latest = loadSession(database, nodeId);
      let current: TerminalSession | undefined =
        latest === undefined
          ? undefined
          : wiring.manager.session(latest.sessionId);
      const wanted = driver === "acp" ? "acp" : "terminal";
      const currentDriver =
        current === undefined
          ? undefined
          : current.backend === "acp"
            ? "acp"
            : "terminal";
      if (
        current !== undefined &&
        currentDriver === wanted &&
        wiring.manager.isAlive(current.id)
      ) {
        return {
          workspaceId: node.workspaceId,
          sessionId: current.id,
          resumed: true,
        };
      }
      if (current !== undefined && wiring.manager.isAlive(current.id)) {
        if (current.backend !== "acp") {
          // 终端 → ACP：先礼后兵，敲 CLI 自己的退出命令等它把会话写完。
          await wiring.hibernator.quitForSwitch(current.id);
        }
        try {
          await wiring.manager.terminate(current.id, "session");
        } catch (error) {
          if (wiring.manager.isAlive(current.id)) throw error;
        }
        database
          .prepare(
            "UPDATE terminal_sessions SET termination_intent = 'switch' WHERE id = ?",
          )
          .run(current.id);
        current = wiring.manager.session(current.id);
      }

      // 旧驱动留下的那条状态属于上一个会话：记成 restored，投递门把它当 `starting`
      // ——等新驱动自己报一条再投（与 Eco 休眠接回同一条规矩，
      // `terminal/hibernator.ts`）。没有状态通道的 CLI（无注入的内置）终端里永远
      // 等不到那一条，门因此一直拒绝，只剩显式的 `--unverified`。
      database
        .prepare("UPDATE agent_status SET restored = 1 WHERE node_id = ?")
        .run(nodeId);

      // 2. CLI 自己的会话 id。
      const provider = getAgentStatus(database, nodeId)?.sessionId;
      const cwd =
        text(node.data.cwd) ?? workspaceRoot(database, node.workspaceId);
      if (cwd === undefined) {
        throw badRequest("The node has no working directory");
      }

      // 3. 起下一代。
      if (driver === "acp") {
        deps.prepare(nodeId, {
          agentId,
          permissionMode: text(agent.permissionMode),
          model: text(agent.model),
          resume: adapter.resume === "none" ? null : (provider ?? null),
        });
        const env = wiring.environment(nodeId, agentId, { acp: true, ssh });
        const row =
          current === undefined
            ? await wiring.manager.spawn({
                workspaceId: node.workspaceId,
                cwd: cwdFor(cwd),
                command: adapter.program,
                kind: "terminal",
                ownerNodeId: nodeId,
                agentId,
                backend: "acp",
                env,
              })
            : await wiring.manager.revive(current.id, env, {
                ended: true,
                backend: "acp",
                command: adapter.program,
              });
        const session = wiring.backend.sessionByRow(row.id);
        return {
          workspaceId: node.workspaceId,
          sessionId: row.id,
          resumed: provider !== undefined && session?.resumed === true,
        };
      }

      const env = wiring.environment(nodeId, agentId, { acp: false, ssh });
      const row =
        current === undefined
          ? await wiring.manager.spawn({
              workspaceId: node.workspaceId,
              // 终端侧本机跑的是 `ssh`：从本机能进的目录起。
              cwd: ssh
                ? hostKindOf(sshHostId as string) === "ssh"
                  ? context.dataDir
                  : cwd
                : deps.cwdOf(cwd),
              shell: text(node.data.shell),
              kind: "terminal",
              ownerNodeId: nodeId,
              agentId,
              ...terminalHostOf(sshHostId),
              env,
            })
          : await wiring.manager.revive(current.id, env, {
              ended: true,
              backend: wiring.manager.effectiveKind(),
              command: null,
              ...(sshHostId === undefined
                ? {}
                : {
                    ...terminalHostOf(sshHostId),
                    // SSH 终端本机跑的是 `ssh`，从数据目录起；配对主机的 PTY 在目标机上，起点是那边的目录。
                    cwd:
                      hostKindOf(sshHostId) === "ssh" ? context.dataDir : cwd,
                  }),
            });
      const resumable =
        provider !== undefined &&
        provider !== "" &&
        canResume(settings, agentId);
      // 本机解析到的程序路径在执行主机上不存在：SSH 节点只敲程序名。
      const program = ssh ? undefined : wiring.program(agentId).path;
      const dialect = nodeDialect(text(node.data.shell), ssh);
      const role = agentRoleOf(agent);
      const line = resumable
        ? resumeLine(settings, agentId, node.data, provider, {
            ...(program === undefined ? {} : { path: program }),
            dataDir: context.dataDir,
            nodeId,
            dialect,
          })
        : canvasLaunchLine({
            settings,
            agentId,
            dataDir: context.dataDir,
            nodeId,
            dialect,
            ...(ssh ? { ssh: true } : {}),
            ...(program === undefined ? {} : { program }),
            ...(text(agent.permissionMode) === undefined
              ? {}
              : { permissionMode: text(agent.permissionMode) as string }),
            ...(text(agent.model) === undefined
              ? {}
              : { model: text(agent.model) as string }),
            ...(role === undefined ? {} : { role }),
          });
      void wiring
        .typeLaunchLine(row.id, row.generation, line)
        .catch((error: unknown) => {
          context.log.warn("could not type the launch line after a switch", {
            nodeId,
            error: error instanceof Error ? error.message : String(error),
          });
        });
      return {
        workspaceId: node.workspaceId,
        sessionId: row.id,
        resumed: resumable,
      };
    });
}
