import { join, resolve } from "node:path";
import type { SessionActivity } from "@armadra/shared";
import { CoreFailure } from "../http/errors";
import { type DomainHandlers, registerProcedures } from "../http/rpc";
import { allows } from "../identity/gate";
import { scope } from "../identity/scopes";
import { VERSION } from "../instance";
import type { CoreContext } from "../main";
import type { StopReason } from "../quit";
import { completionSettings, settingsDomain } from "../settings";
import {
  type BackendKind,
  TerminalError,
  type TerminalBackend,
  type TerminateMode,
} from "./backend";
import { remoteDomain } from "../remote";
import { DirectBackend } from "./direct";
import { nodeAgentEnvironment, setHookClient } from "./environment";
import {
  agentLauncherBinary,
  launcherClientBinary,
} from "../hook/install/shared";
import { collab, setTerminalBridge } from "../agent";
import {
  adapterFor,
  agentSettings as acpAgentSettings,
  createAcpBackend,
  provideAcpTerminal,
} from "../acp";
import {
  acpNodeModels,
  acpSwitching,
  reviveAcpForDelivery,
  setAcpNodeModel,
} from "../acp/routes";
import { type AcpNodeSpawnRequest, spawnAcpNode } from "./acp-node-spawn";
import { timelineDomainOf } from "../timeline";
import { capabilityOn } from "../agent/node-capability";
import { loadNode } from "../collab/nodes";
import { canvasEnvironment } from "../agent/canvas-launch";
import { cardFields } from "../agent/pending-cards";
import { type StallKind, stalledOf } from "../agent/stalled";
import {
  CredentialError,
  CredentialsDomain,
  persistedBinding,
  setCredentialsDomain,
} from "../agent/credentials";
import { installRoutes as installCredentialRoutes } from "../agent/credentials/routes";
import { type SecretBackend, secretsFor } from "../secrets";
import { listAgents } from "../agent/list";
import { type AgentSettings, baseAgent } from "../agent/registry";
import { liveAgentSettings } from "../settings/custom-agents";
import {
  HIBERNATE_INTERVAL_MS,
  ecoPolicy,
  ecoTestOverride,
  hibernatedSession,
  setHibernationWaker,
} from "./hibernate";
import { Hibernator } from "./hibernator";
import { setAgentLauncher } from "../schedule/cold-start";
import { launchInSession } from "./node-launch";
import { releaseDriveAtTurnEnd } from "./turn-end";
import { terminalBridge } from "./bridge";
import { SshBackend } from "./ssh/backend";
import { createWorkerBackend } from "./worker-backend";
import { permissionWaitEnvironment } from "../hook/approvals";
import { issueNodeToken } from "../hook/tokens";
import { TerminalManager } from "./manager";
import { linkTimeline, sessionStarted } from "./timeline-link";
import type { ProgramStatusWire } from "./program-status-book";
import { humanActor } from "../drive/lease";
import {
  type BackendChoice,
  type BackendInfo,
  parseChoice,
  selectBackend,
} from "./select";
import { SessionHostBackend } from "./session-host/backend";
import {
  TERMINAL_MAX_PAYLOAD_BYTES,
  serveTerminalSocket,
  validWriter,
} from "./socket";
import { TmuxBackend } from "./tmux/backend";
import { detect } from "./tmux/config";

/**
 * The terminal domain's one assembly point: the backends, the manager, the
 * nine routes and the socket.
 *
 * ## Which backends exist, and which one is used
 *
 * All the ones this platform can reach are **built**, and exactly one is the
 * `effective` kind new sessions are created with (`select.ts`, contract
 * §15.1). Building the others is not waste: a database row created by an
 * earlier run under a different setting still names its own backend, and
 * `GET /api/terminals/{id}` and the reconciliation have to be able to reach
 * it. Serving such a row from whichever backend happens to be effective would
 * start a second process behind a key that already has one.
 *
 * ## The routes
 *
 * Nine of the ten terminal paths in the table are claimed here. The tenth,
 * `/api/terminals/{sessionId}/node-token/refresh`, belongs to R3: the token it
 * refreshes is issued by the hook service, which does not exist yet.
 *
 * `DELETE` on `/api/terminals/{sessionId}` is **not** claimed: the route table
 * lists that path as `GET` only, because the Rust Runtime has no DELETE there
 * — closing a terminal node posts `terminate` with `mode: "session"`.
 */

export interface TerminalDomain {
  readonly manager: TerminalManager;
  readonly backends: ReadonlyMap<BackendKind, TerminalBackend>;
  readonly hibernator: Hibernator;
  stop(reason?: StopReason): Promise<void>;
}

/** Lines a capture may return, and the ceiling a request may ask for. */
const DEFAULT_CAPTURE_LINES = 200;
const MAX_CAPTURE_LINES = 10_000;
/** A paste larger than this is a bug or an attempt to stall the core. */
const MAX_PASTE_CHARACTERS = 200_000;
/** One screenful per notch is already generous. */
const MAX_SCROLL_LINES = 10_000;

export interface TerminalInstallOptions {
  /**
   * Overrides `terminal.backend`.
   *
   * For the tests, and for them only: which backend is in effect changes what
   * every route does, and a suite whose answer depended on whether the machine
   * running it has tmux would be a suite that proves nothing.
   */
  readonly configured?: BackendChoice;
  /**
   * The secret backend node credentials use, for the tests: the suite's
   * default is the `file` backend, which this domain refuses on purpose.
   */
  readonly credentialSecrets?: SecretBackend;
  /** Platform the credential domain judges availability by (tests). */
  readonly platform?: NodeJS.Platform;
}

/** 节点数据里写明以 ACP 驱动的 Agent 节点（缺省按终端，ACP 设计 §4.1）；目录家与内置家一样按 `adapterFor` 判。 */
export function isDrivenOverAcp(
  agent: unknown,
  settings: AgentSettings,
  agentId: string,
): boolean {
  return (
    agent !== null &&
    typeof agent === "object" &&
    (agent as { driver?: unknown }).driver === "acp" &&
    adapterFor(settings, agentId) !== undefined
  );
}

export function install(
  context: CoreContext,
  options: TerminalInstallOptions = {},
): TerminalDomain {
  publishHookClient(context);
  const settings = settingsDomain()?.settings;
  const configured =
    options.configured ??
    parseChoice(
      typeof settings?.terminal().backend === "string"
        ? (settings?.terminal().backend as string)
        : "auto",
    );
  const detection = detect();
  const selection = selectBackend({ configured, detection });

  const backends = new Map<BackendKind, TerminalBackend>();
  backends.set("direct", new DirectBackend());
  let tmux: TmuxBackend | undefined;
  if (process.platform !== "win32") {
    tmux = new TmuxBackend({ dataDir: context.dataDir, version: VERSION });
    backends.set("tmux", tmux);
  }
  if (process.platform === "win32") {
    backends.set(
      "sessionHost",
      new SessionHostBackend({ dataDir: context.dataDir, version: VERSION }),
    );
  }
  // An SSH terminal is a normal session whose command is `ssh …`, so the
  // decorator goes *around* a backend rather than beside it: a spec with no
  // `sshHostId` passes straight through, and the row still names the backend
  // that is really behind the session.
  //
  // **Every** backend is wrapped, not just the persistent one. A terminal
  // created with an `ssh` host under a backend the decorator had skipped would
  // silently run a local shell instead — a "remote" pane that is quietly on
  // this machine is the one outcome that must not happen.
  for (const [kind, backend] of [...backends]) {
    backends.set(kind, wrapSsh(context, backend));
  }
  // ACP 驱动（ACP 设计 §4.1）：同一张表里的另一种后端，不经 SSH 装饰——ACP 会话
  // 第一版只在本机起（§5.3 最后一条）。从不是 effective：只有点名它的请求拿到。
  const acpBackend = createAcpBackend(context);
  backends.set("acp", acpBackend);
  backends.set("worker", createWorkerBackend(context.db.database)); // §148
  // An unusable selection falls back: throwing here would take the core down.
  const effective: BackendKind = backends.has(selection.effective)
    ? selection.effective
    : "direct";

  const manager = new TerminalManager({
    database: context.db.database,
    sequenceDirectory: join(context.dataDir, "context-sequences"),
    backends,
    effective,
    ...(settings === undefined
      ? {}
      : {
          policy: () => {
            const terminal = settings.terminal();
            return {
              detachedGraceMinutes: terminal.detachedGraceMinutes,
              dormantAfterSeconds: terminal.dormantAfterSeconds,
            };
          },
        }),
    ...(settings === undefined
      ? {}
      : {
          limits: () => completionSettings(settings.snapshot()).limits,
        }),
    log: (message, fields) => context.log.info(message, fields),
    onLease: (event) => {
      context.bus.emit("workspace.event", {
        workspaceId: event.workspaceId,
        event: {
          type: "terminal.lease",
          sessionId: event.sessionId,
          ...(event.nodeId === null ? {} : { nodeId: event.nodeId }),
          lease: event.lease as unknown as Record<string, unknown>,
        },
      });
    },
    // 程序自报的状态（契约 §53）。只带状态、种类、进度与程序名：`msg` /
    // `title` 是终端输出的正文，不出 core。
    onProgramStatus: (event) => {
      context.bus.emit("workspace.event", {
        workspaceId: event.workspaceId,
        event: {
          type: "terminal.program",
          sessionId: event.sessionId,
          ...(event.nodeId === null ? {} : { nodeId: event.nodeId }),
          ...(event.status === undefined
            ? {}
            : {
                status: event.status as unknown as Record<string, unknown>,
              }),
        },
      });
    },
    onStart: (event) => sessionStarted(context, event.nodeId, event.sessionId),
    onExit: (event) => {
      timelineDomainOf(context.server)?.writer.evict(event.sessionId);
      context.bus.emit("workspace.event", {
        workspaceId: event.workspaceId,
        event: {
          type: "terminal.exit",
          sessionId: event.sessionId,
          ...(event.nodeId === null ? {} : { nodeId: event.nodeId }),
          ...(event.exitCode === null ? {} : { exitCode: event.exitCode }),
        },
      });
    },
  });
  linkTimeline(context, manager);

  /**
   * Start-up recovery, and the gate every terminal answer waits behind.
   *
   * `install` is synchronous — that is the `DOMAINS` contract — and recovery
   * is not: it asks a tmux server what it still holds. The listeners bind as
   * soon as `install` returns, so without this gate the first request after a
   * restart races the adoption, and the page that reconnected half a second
   * too early is told its live pane is not running. That is not a test
   * artefact; it is what a user sees on every restart.
   *
   * So the promise is kept and awaited, once, by every handler below and by
   * the socket's guard. It never rejects: a recovery that fails leaves the
   * rows exactly as they are — they may describe sessions alive under a
   * backend this process merely failed to reach — and the log says why.
   */
  // 先处理 tmux server（结束旧版本留在这条 socket 路径上的孤儿、换掉空的外来
  // server），再对账：对账问的是此刻连得上的那一个。
  const adopted: Promise<void> =
    tmux === undefined
      ? Promise.resolve()
      : tmux
          .adoptServer()
          .then((note) => {
            if (note !== undefined) context.log.info(note);
          })
          .catch(() => {
            // A server that cannot be interrogated is left alone; the next
            // `new-session` stamps whatever is there.
          });
  const ready: Promise<void> = adopted
    .then(() => manager.start())
    .then((report) => {
      context.log.info("终端启动对账完成", {
        detached: report.detached,
        exited: report.exited,
        orphansDestroyed: report.orphansDestroyed,
      });
    })
    .catch((error: unknown) => {
      context.log.warn("终端启动对账失败", { error: describe(error) });
    });
  const route = (
    method: string,
    path: string,
    handler: (
      params: Readonly<Record<string, string>>,
      request: import("../http/router").CoreRequest,
    ) => Promise<Answer> | Answer,
  ): void => {
    context.server.router.handle(method, path, async (match, request) => {
      await ready;
      try {
        return await handler(match.params, request);
      } catch (failure) {
        return error(failure);
      }
    });
  };

  /* --------------------------------- create -------------------------------- */

  // The agent's four address variables, when a node owns this terminal. The
  // per-node token is *minted* here and never travels here: it goes into
  // `<data>/node-tokens/<nodeId>`, 0600, because any process of the same
  // user can read another process' environment (contract §5 item 5).
  //
  // Shared by the route and the scheduler's cold start: a session the core
  // starts on its own has to report exactly like one the page started, or the
  // delivery gate would wait for a status that never comes.
  // 自定义 Agent 的注册表每次现读：设置里刚加的条目下一次启动就认得。
  const agentSettings = () =>
    collab()?.settings ??
    liveAgentSettings(() => settingsDomain()?.settings.snapshot() ?? {});
  // `ssh`：这个终端是 SSH 会话——本机的垫片目录在执行主机上不存在，那边的
  // `PATH` 由远端 shell 命令前置远端的垫片（`remote/integration.ts`）。
  // 节点凭据（契约 §20）：校验在起终端之前；环境里只有条目名，值由画布启动器
  // 在 CLI 启动时经 hook 通道现取。
  const credentials = new CredentialsDomain({
    database: context.db.database,
    secrets: options.credentialSecrets ?? secretsFor(context).backend,
    ...(options.platform === undefined ? {} : { platform: options.platform }),
    baseOf: (id) => baseAgent(agentSettings(), id),
    log: (message, fields) => context.log.info(message, fields),
  });
  setCredentialsDomain(credentials);
  installCredentialRoutes(context.server, credentials);
  // `credential`：`POST /api/terminals` 带来的那个（`requested` 缺席就是没绑定）；
  // 其余几条路（唤醒、依赖编排、冷启动）不传，读节点数据里的绑定。
  // `acp`：节点以 ACP 驱动。适配器不经画布启动器、不在 shell 里，所以不给它
  // 垫片目录在前的 `PATH`（否则它起的 CLI 会经启动器再挂一套 Hook，一个节点
  // 两个状态来源），也不给 Hook 等答复的变量——ACP 的审批走协议本身。
  const ownedEnvironment = (
    nodeId: string,
    agentId: string,
    ssh: boolean,
    credential?: { readonly requested: string | undefined },
    options: { readonly acp?: boolean } = {},
  ) => {
    const acp = options.acp === true;
    const bound =
      credential === undefined
        ? persistedBinding(context.db.database, nodeId).ref
        : undefined;
    // 节点凭据是 owner 的账号（契约 §20.3）：共享角色里没有 `credential:use`，
    // 成员起的终端 / ACP 会话不能带上它——否则节点 shell 经 hook 面就能把值
    // 兑换出来。本机壳与 core 自己的动作没有请求身份，问到的是 owner，照旧。
    if (
      (credential?.requested ?? bound) !== undefined &&
      !allows([scope("credential:use")])
    ) {
      throw new TerminalError(
        403,
        "credential_forbidden",
        "Launching with a node credential requires credential:use",
      );
    }
    let credentialEnv: readonly (readonly [string, string])[];
    try {
      credentialEnv = credentials.environment(
        nodeId,
        agentId,
        ssh,
        credential?.requested,
        bound,
      );
    } catch (failure) {
      if (failure instanceof CredentialError) {
        throw new TerminalError(failure.status, failure.code, failure.message);
      }
      throw failure;
    }
    try {
      issueNodeToken(context.dataDir, nodeId);
    } catch (failure) {
      // A token we could not write downgrades every report from this
      // terminal to `legacy`; it must not stop the terminal opening.
      context.log.warn("could not mint the node token", {
        nodeId,
        error: failure instanceof Error ? failure.message : String(failure),
      });
    }
    return [
      ...nodeAgentEnvironment(
        context.db.database,
        nodeId,
        agentId,
        context.dataDir,
      ),
      // Contract §5.5: the one variable that switches the hook client from
      // "report and exit" to "wait for the canvas' answer".
      ...(acp
        ? []
        : permissionWaitEnvironment(
            agentId,
            settingsDomain()?.settings.get("hooks.replyApprovals") !== false,
            (id) => baseAgent(agentSettings(), id),
          )),
      // 画布启动器的终端半边：`ARMADRA_SHIMS` 与把垫片目录放在最前的 `PATH`
      // （画布启动器设计 §4.3）；也是注入产物与启动器确保为最新的时刻——这个
      // 终端就要起这个 CLI 了。注入自己的环境变量只由启动器给 CLI 进程设。
      ...(acp
        ? []
        : canvasEnvironment(
            agentSettings(),
            context.dataDir,
            agentId,
            (message, fields) => context.log.warn(message, fields),
            { ssh },
          )),
      ...credentialEnv,
    ];
  };

  /* ------------------------------ Eco 休眠 -------------------------------- */

  // 终端宿主设计 §7.2。设置每次现读：开关与阈值改了下一轮巡检就生效。
  // 探针的秒级阈值（`hibernate.ts::ecoTestOverride`）：开关仍听设置的。
  const ecoOverride = ecoTestOverride();
  const hibernator = new Hibernator({
    database: context.db.database,
    manager,
    settings: agentSettings,
    policy: () => {
      const policy = ecoPolicy(
        (path) => settingsDomain()?.settings.get(path) ?? undefined,
      );
      return ecoOverride === undefined
        ? policy
        : { ...policy, idleMinutes: ecoOverride.idleMinutes };
    },
    environment: (nodeId, agentId, ssh, options) =>
      ownedEnvironment(nodeId, agentId, ssh, undefined, options),
    // 与依赖编排拼启动行时同一个来源：本机解析到的程序路径；画布注入的 argv
    // 由恢复行经 `agent/canvas-launch.ts` 从数据目录取。
    program: (agentId) => {
      try {
        const row = listAgents({
          dataDir: context.dataDir,
          settings: agentSettings(),
        }).find((entry) => entry.id === agentId);
        return { path: row?.resolvedPath ?? undefined };
      } catch {
        return {};
      }
    },
    dataDir: context.dataDir,
    publish: (workspaceId, event) => {
      context.bus.emit("workspace.event", { workspaceId, event });
    },
    nudge: (nodeId) => collab()?.nudge?.(nodeId),
    log: (message, fields) => context.log.info(message, fields),
  });
  setHibernationWaker((nodeId, reason) => hibernator.wake(nodeId, reason));
  const hibernateTimer = setInterval(() => {
    void ready
      .then(() => hibernator.tick())
      .catch((failure: unknown) => {
        context.log.warn("Eco 休眠巡检失败", { error: describe(failure) });
      });
  }, ecoOverride?.intervalMs ?? HIBERNATE_INTERVAL_MS);
  hibernateTimer.unref?.();

  // 本机解析到的 CLI 程序路径：与休眠恢复行、依赖编排同一个来源。
  const programOf = (agentId: string): { path?: string } => {
    try {
      const row = listAgents({
        dataDir: context.dataDir,
        settings: agentSettings(),
      }).find((entry) => entry.id === agentId);
      return row?.resolvedPath ? { path: row.resolvedPath } : {};
    } catch {
      return {};
    }
  };
  // ACP 域在本域之后装配：交给它管理器、休眠执行者与节点环境（ACP 设计 §4）。
  provideAcpTerminal({
    manager,
    hibernator,
    backend: acpBackend,
    ready,
    environment: (nodeId, agentId, options) =>
      ownedEnvironment(nodeId, agentId, options.ssh === true, undefined, {
        acp: options.acp,
      }),
    typeLaunchLine: (sessionId, generation, line) =>
      typeLaunchLine(manager, sessionId, generation, line),
    program: programOf,
  });
  const drivenOverAcp = (nodeId: string, agentId: string): boolean =>
    isDrivenOverAcp(
      loadNode(context.db.database, nodeId)?.data.agent,
      acpAgentSettings(),
      agentId,
    );
  const spawnAcpForNode = (request: AcpNodeSpawnRequest) =>
    spawnAcpNode(
      context.db.database,
      manager,
      (nodeId, agentId, ssh) =>
        ownedEnvironment(nodeId, agentId, ssh, undefined, { acp: true }),
      request,
    );

  /*
   * 每个操作一份实现：路由表里的旧 handler（先把查询串与体解析成这里的入参）
   * 与契约 §38 的 procedure 都调它，拒绝的码与原话由这里决定，两条路一样。
   * 终端的输出只在 `capture` 的返回值里过，这里不记日志、不落盘。
   */
  const refuseManualLaunch = (nodeId: string | null | undefined) => {
    if (
      nodeId &&
      loadNode(context.db.database, nodeId)?.data.launchPolicy === "manual"
    ) {
      throw new TerminalError(
        409,
        "manual_launch_required",
        "Use an explicit controller run to start this node",
      );
    }
  };
  const operations = {
    create: async (body: CreateTerminalRequest) => {
      const invalid = validateCreate(body);
      if (invalid !== undefined) {
        throw new TerminalError(400, "bad_request", invalid);
      }
      refuseManualLaunch(body.nodeId);
      const owned = body.agent !== undefined && body.nodeId !== undefined;
      const env = owned
        ? ownedEnvironment(
            body.nodeId as string,
            (body.agent as { id: string }).id,
            body.ssh !== undefined,
            { requested: body.agent?.credentialRef },
          )
        : [];
      const spawned = await manager.spawn({
        workspaceId: body.workspaceId as string,
        // Resolved, so a relative `cwd` cannot mean two directories. The
        // root-confinement check needs the workspace row, which is R1's; until
        // then a cwd outside the workspace is refused by the filesystem.
        cwd: resolve(body.cwd as string),
        ...(body.shell === undefined ? {} : { shell: body.shell }),
        ...(body.command === undefined ? {} : { command: body.command }),
        args: body.args ?? [],
        kind: "terminal",
        ...(body.nodeId === undefined ? {} : { ownerNodeId: body.nodeId }),
        ...(body.agent === undefined ? {} : { agentId: body.agent.id }),
        ...(body.ssh === undefined ? {} : { sshHostId: body.ssh.hostId }),
        env,
      });
      // 会话体的节点没有终端表面替它敲启动行：core 自己敲（契约 §84）。
      if (body.launch === true && body.nodeId && body.agent) {
        launchInSession(context, manager, {
          sessionId: spawned.id,
          generation: spawned.generation,
          nodeId: body.nodeId,
          agentId: body.agent.id,
          shell: spawned.shell,
        });
      }
      return spawned;
    },

    backend: (): BackendInfo & { platform: "unix" | "windows" } => ({
      effective,
      configured,
      tmuxVersion: detection.version ?? null,
      tmuxSocket: tmux?.socket ?? null,
      reason: selection.reason ?? null,
      platform: process.platform === "win32" ? "windows" : "unix",
    }),

    get: (sessionId: string) => manager.session(sessionId),

    capture: async (
      sessionId: string,
      requested: number | undefined,
      escapes: boolean,
    ) => {
      // The row is read first so an unknown session is a 404 rather than
      // "nothing is running", which is what a session that ended looks like.
      manager.session(sessionId);
      const lines = Math.min(
        requested ?? DEFAULT_CAPTURE_LINES,
        MAX_CAPTURE_LINES,
      );
      return manager.capture(sessionId, lines, escapes);
    },

    sessions: (workspaceId: string) =>
      listSessions(
        context.db.database,
        workspaceId,
        (id) => manager.isAlive(id),
        (id) => manager.programStatus(id),
        (id) =>
          timelineDomainOf(context.server)?.summaryOf(id, manager.isAlive(id)),
        (agentId, driver) =>
          capabilityOn(agentSettings(), { agentId, driver }, "contextLink"),
      ),

    paste: async (sessionId: string, text: unknown, enter: boolean) => {
      if (typeof text !== "string") {
        throw new TerminalError(400, "bad_request", "缺少 text");
      }
      if ([...text].length > MAX_PASTE_CHARACTERS) {
        throw new TerminalError(400, "bad_request", "Pasted text is too large");
      }
      // 页面上的「粘贴」是人在驱动，与键盘上来的字节同一条语义。
      await manager.paste(sessionId, text, enter, humanActor("local", ""));
      return manager.session(sessionId);
    },

    scroll: async (sessionId: string, value: unknown): Promise<void> => {
      const lines = typeof value === "number" ? Math.trunc(value) : NaN;
      if (!Number.isFinite(lines)) {
        throw new TerminalError(400, "bad_request", "缺少 lines");
      }
      if (Math.abs(lines) > MAX_SCROLL_LINES) {
        throw new TerminalError(
          400,
          "bad_request",
          "Scroll distance is too large",
        );
      }
      await manager.scroll(sessionId, lines);
    },

    terminate: async (sessionId: string, mode: TerminateMode) => {
      if (!manager.exists(sessionId)) {
        throw new TerminalError(404, "not_found", "没有这个终端会话");
      }
      try {
        await manager.terminate(sessionId, mode);
      } catch (failure) {
        // A session that already finished is not an error for the caller.
        const alreadyOver =
          failure instanceof TerminalError &&
          failure.status === 404 &&
          manager.session(sessionId).status !== "running";
        if (!alreadyOver) throw failure;
      }
      return manager.session(sessionId);
    },

    recycle: async (sessionId: string) => {
      // The row, not the record: recycling a session this core never attached to
      // is a 404 about the session, not about the process behind it.
      refuseManualLaunch(manager.session(sessionId).ownerNodeId);
      return manager.recycle(sessionId);
    },

    /**
     * 页面上点了（或聚焦了）一个休眠中的节点：用 CLI 自己的 resume 在同一个会话
     * id 上接回来（终端宿主设计 §7.2）。已经醒着就答它现在的样子——两台设备同时
     * 点、或者投递先一步叫醒了它，都不会起第二个 CLI。
     */
    wake: async (sessionId: string) => {
      const row = manager.session(sessionId);
      refuseManualLaunch(row.ownerNodeId);
      if (row.ownerNodeId === null) {
        throw new TerminalError(
          409,
          "not_hibernated",
          "This terminal does not belong to a node",
        );
      }
      const woken = await hibernator.wake(row.ownerNodeId, "focus");
      return manager.session(woken.sessionId);
    },

    /**
     * 人按节点头的「接管」/「交还」（设计 `agent-delivery.md` §6.1、§10）。
     *
     * 接管与抢占不是一回事，所以它需要一条自己的门而不是一次空写入：抢占是人
     * 敲键的副作用、十秒后自然过期；接管是一句明确的「现在归我」，Agent 一律
     * 收 `LEASE_REVOKED` 直到有人按「交还」。租约的变化由 `TerminalDriveBook`
     * 的 `onChange` 广播成一帧 `terminal.lease`，所以按下之后每台看着这块画布
     * 的设备都会同时翻徽标——不靠各自按「我刚点过」推断。
     */
    drive: (sessionId: string, action: unknown) => {
      manager.session(sessionId);
      if (action !== "takeover" && action !== "release") {
        throw new TerminalError(
          400,
          "bad_request",
          "action 只能是 takeover 或 release",
        );
      }
      // 「谁在交还」不是「谁按了按钮」。人的抢占是**敲键那一侧**记下的，持有者
      // 于是是那条 socket 的设备 id，而按钮来自同一个人的另一条路（HTTP）。按
      // `local` 去交还会被状态机当成「放别人的租约」而拒绝，于是按钮一按什么都
      // 不发生——真机上就是这么撞出来的。所以这里认的是**当前持有者**：这台壳
      // 前面只有一个人，他敲键与他按钮是同一个人。Agent 的租约不在此列，它仍然
      // 只能由 Agent 自己放掉，或者由人「接管」撤销。
      const lease = manager.driveLease(sessionId);
      // 没人握着时交还是空操作（失焦与提交各发一次，后到的碰上空闲不是错误）。
      if (action === "release" && lease.state === "free") return lease;
      const held = lease.holder;
      const actor =
        held?.kind === "human"
          ? humanActor(held.id, held.displayName)
          : humanActor("local", "");
      return action === "takeover"
        ? manager.takeoverDrive(sessionId, actor)
        : manager.releaseDrive(sessionId, actor);
    },
  };

  // 契约 §38：与下面的旧路径同一份实现；同样等启动对账完成再答。
  const gated =
    <A extends unknown[], R>(operation: (...args: A) => R | Promise<R>) =>
    async (...args: A): Promise<R> => {
      await ready;
      return operation(...args);
    };
  const handlers = {
    create: gated((input: CreateTerminalRequest) => operations.create(input)),
    backend: gated(() => operations.backend()),
    get: gated(({ sessionId }: { sessionId: string }) =>
      operations.get(sessionId),
    ),
    capture: gated(
      ({
        sessionId,
        lines,
        escapes,
      }: {
        sessionId: string;
        lines?: number | undefined;
        escapes?: boolean | "true" | "false" | undefined;
      }) =>
        operations.capture(
          sessionId,
          countOrUndefined(lines),
          escapes === true || escapes === "true",
        ),
    ),
    sessions: gated(({ workspaceId }: { workspaceId: string }) =>
      operations.sessions(workspaceId),
    ),
    paste: gated(
      ({
        sessionId,
        text,
        enter,
      }: {
        sessionId: string;
        text: string;
        enter?: boolean | undefined;
      }) => operations.paste(sessionId, text, enter === true),
    ),
    scroll: gated(
      ({ sessionId, lines }: { sessionId: string; lines: number }) =>
        operations.scroll(sessionId, lines),
    ),
    terminate: gated(
      ({
        sessionId,
        mode,
      }: {
        sessionId: string;
        mode?: TerminateMode | undefined;
      }) => operations.terminate(sessionId, mode ?? "process"),
    ),
    recycle: gated(({ sessionId }: { sessionId: string }) =>
      operations.recycle(sessionId),
    ),
    wake: gated(({ sessionId }: { sessionId: string }) =>
      operations.wake(sessionId),
    ),
    drive: gated(
      ({ sessionId, action }: { sessionId: string; action: string }) =>
        operations.drive(sessionId, action),
    ),
  };
  registerProcedures(
    context.server,
    "terminals",
    handlers as unknown as DomainHandlers<"terminals">,
  );

  route("POST", "/api/terminals", async (_params, request) => ({
    status: 200,
    body: await operations.create(json<CreateTerminalRequest>(request)),
  }));

  /* ---------------------------------- reads -------------------------------- */

  route("GET", "/api/terminals/backend", () => ({
    status: 200,
    body: operations.backend(),
  }));

  route("GET", "/api/terminals/{sessionId}", (params) => ({
    status: 200,
    body: operations.get(params.sessionId as string),
  }));

  route(
    "GET",
    "/api/terminals/{sessionId}/capture",
    async (params, request) => ({
      status: 200,
      body: await operations.capture(
        params.sessionId as string,
        positive(request.query.get("lines")),
        request.query.get("escapes") === "true",
      ),
    }),
  );

  route("GET", "/api/workspaces/{workspaceId}/sessions", (params) => ({
    status: 200,
    body: operations.sessions(params.workspaceId as string),
  }));

  /* ---------------------------------- writes ------------------------------- */

  route("POST", "/api/terminals/{sessionId}/paste", async (params, request) => {
    const body = json<{ text?: unknown; enter?: unknown }>(request);
    return {
      status: 200,
      body: await operations.paste(
        params.sessionId as string,
        body?.text,
        body?.enter === true,
      ),
    };
  });

  route(
    "POST",
    "/api/terminals/{sessionId}/scroll",
    async (params, request) => {
      const body = json<{ lines?: unknown }>(request);
      await operations.scroll(params.sessionId as string, body?.lines);
      return { status: 204 };
    },
  );

  route(
    "POST",
    "/api/terminals/{sessionId}/terminate",
    async (params, request) => {
      let mode: TerminateMode = "process";
      if (request.body.byteLength > 0) {
        const parsed = json<{ mode?: TerminateMode }>(request);
        if (parsed?.mode !== undefined) mode = parsed.mode;
      }
      return {
        status: 200,
        body: await operations.terminate(params.sessionId as string, mode),
      };
    },
  );

  route("POST", "/api/terminals/{sessionId}/recycle", async (params) => ({
    status: 200,
    body: await operations.recycle(params.sessionId as string),
  }));

  route("POST", "/api/terminals/{sessionId}/wake", async (params) => ({
    status: 200,
    body: await operations.wake(params.sessionId as string),
  }));

  route("POST", "/api/terminals/{sessionId}/drive", (params, request) => ({
    status: 200,
    body: operations.drive(
      params.sessionId as string,
      json<{ action?: unknown }>(request)?.action,
    ),
  }));

  /* ---------------------------------- socket ------------------------------- */

  context.server.stream(
    "/api/terminals/{sessionId}/ws",
    (connection, params, request, access) => {
      const sessionId = params.sessionId as string;
      void serveTerminalSocket(connection, {
        manager,
        sessionId,
        writer: validWriter(request.query.get("writer")) ?? "",
        readOnly: access.readOnly,
        marksReplies: request.query.get("replies") === "1",
        onError: (failure) =>
          context.log.warn("terminal socket", {
            sessionId,
            error: describe(failure),
          }),
      });
    },
    // Refused before the upgrade, the way the Rust face does it: an unknown
    // session is an HTTP 404, not a socket that opens and closes, and a
    // malformed `writer` is a 400 rather than a label nobody validated.
    async (params, request) => {
      // Behind the same gate as the routes: a socket that opened before the
      // adoption finished would be told its live pane is not running.
      await ready;
      if (!manager.exists(params.sessionId as string)) {
        return { status: 404, reason: "Not Found" };
      }
      // ACP 驱动的会话没有 PTY 可附着（契约 §14.2 的 `acp_session`）。
      if (manager.session(params.sessionId as string).backend === "acp") {
        return { status: 409, reason: "Conflict" };
      }
      if (validWriter(request.query.get("writer")) === undefined) {
        return { status: 400, reason: "Bad Request" };
      }
      return undefined;
    },
    { maxPayload: TERMINAL_MAX_PAYLOAD_BYTES },
  );

  // The seam the agent domain published before this one was assembled. Until
  // it is handed a bridge, every verb that needs a pane — `context terminal`,
  // `canvas interrupt`, `canvas close`, the title suggestion, and every
  // scheduled delivery — refuses with "the terminal domain is not assembled",
  // on a canvas whose panes are running.
  setTerminalBridge({
    ...terminalBridge(manager, context.db.database),
    ready: () => ready.then(() => {}),
    // 投给休眠节点或断掉的 ACP 会话（§129.5，await 前同步占住）：先叫醒再走
    // `send` 的整条门链（§7.2）。都不是的立刻答 `false`，只多一次库查询。
    wakeNode: async (nodeId) => {
      const revived = reviveAcpForDelivery(nodeId);
      if (revived !== undefined) return revived;
      await ready;
      if (hibernatedSession(context.db.database, nodeId) === undefined) {
        return false;
      }
      await hibernator.wake(nodeId, "delivery");
      return true;
    },
    // 休眠着或正在接回，或正在切换驱动方式（ACP 设计 §4.2）：`send` 的门链把
    // 这段时间的「没有会话」当「还早」排队。
    sleeping: (nodeId) => hibernator.sleeping(nodeId) || acpSwitching(nodeId),
    // 就地换模型（契约 §135）：终端驱动的重启走休眠执行者，ACP 驱动的落进会话。
    restartForModel: async (nodeId) => {
      await ready;
      await hibernator.restartWith(nodeId, "modelSwitch");
    },
    setAcpModel: async (nodeId, model) => {
      await ready;
      await setAcpNodeModel(nodeId, model);
    },
    acpModels: (nodeId) => acpNodeModels(nodeId),
    // 依赖编排在页面没开时替节点起终端（Agent 自动化设计 §6）。与
    // `POST /api/terminals` 同一套环境与令牌，只是请求来自 core 自己。
    spawnForNode: async (request) => {
      await ready;
      // 以 ACP 驱动的节点起的是适配器（ACP 设计 §4.4 依赖编排一行）：会话开好
      // 就能收 prompt，第一条任务照旧经投递队列，不敲启动行。
      // SSH 节点也一样：适配器经 `ssh` 起在执行主机上（契约 §26 的 SSH 小节）。
      if (drivenOverAcp(request.nodeId, request.agentId)) {
        const session = await spawnAcpForNode(request);
        return {
          sessionId: session.id,
          generation: session.generation,
          driver: "acp" as const,
        };
      }
      const session = await manager.spawn({
        workspaceId: request.workspaceId,
        cwd: resolve(request.cwd),
        ...(request.shell === undefined ? {} : { shell: request.shell }),
        args: [],
        kind: "terminal",
        ownerNodeId: request.nodeId,
        agentId: request.agentId,
        ...(request.sshHostId === undefined
          ? {}
          : { sshHostId: request.sshHostId }),
        env: ownedEnvironment(
          request.nodeId,
          request.agentId,
          request.sshHostId !== undefined,
        ),
      });
      return { sessionId: session.id, generation: session.generation };
    },
  });
  // 定时任务的冷启动（自动化设计 §4.2）：同一条建会话的路，外加敲一行启动行。
  setAgentLauncher(async (request) => {
    // ACP 节点：起适配器即可，任务由调度随后经 `writeSubmit` 投成一次 prompt。
    if (drivenOverAcp(request.nodeId, request.agentId)) {
      const session = await spawnAcpForNode(request);
      return { sessionId: session.id, generation: session.generation };
    }
    const session = await manager.spawn({
      workspaceId: request.workspaceId,
      cwd: resolve(request.cwd),
      args: [],
      kind: "terminal",
      ownerNodeId: request.nodeId,
      agentId: request.agentId,
      // 冷启动起的是本机缺省的 shell，启动行（`schedule/cold-start.ts`）也按它写。
      env: ownedEnvironment(request.nodeId, request.agentId, false),
    });
    void typeLaunchLine(
      manager,
      session.id,
      session.generation,
      request.line,
    ).catch((failure: unknown) => {
      context.log.warn("could not type the cold-start launch line", {
        nodeId: request.nodeId,
        error: failure instanceof Error ? failure.message : String(failure),
      });
    });
    return { sessionId: session.id, generation: session.generation };
  });

  // 工作空间删除：行随外键删掉之前把它的会话杀干净（tmux 会话本来活得比我们
  // 久，没了行就没人再指着它）。不等启动对账：`destroyWorkspace` 在第一个
  // await 之前就读完了行，紧接着的删除才不会让它漏掉谁。
  // 归档（契约 §89）：行留着，活会话结束，恢复后节点照常显示已退出、可重开。
  const offRemoving = context.bus.on(
    "workspace.removing",
    ({ workspaceId }) => {
      void manager.destroyWorkspace(workspaceId).catch((failure: unknown) => {
        context.log.warn("移除工作空间时结束终端失败", {
          error: describe(failure),
        });
      });
    },
  );
  const offTurnEnd = releaseDriveAtTurnEnd(context.bus, manager);
  const offArchived = context.bus.on(
    "workspace.archived",
    ({ workspaceId }) => {
      void ready
        .then(() =>
          Promise.allSettled(
            manager
              .liveRecords()
              .filter((record) => record.workspaceId === workspaceId)
              .map((record) => manager.terminate(record.id, "session")),
          ),
        )
        .catch((failure: unknown) => {
          context.log.warn("归档工作空间时结束终端失败", {
            error: describe(failure),
          });
        });
    },
  );

  const domain: TerminalDomain = {
    manager,
    backends,
    hibernator,
    stop: async (reason?: StopReason) => {
      offRemoving();
      offArchived();
      offTurnEnd();
      // Withdrawn before the panes go: a verb that reached a bridge over a
      // manager that is shutting down would be told a session is missing
      // rather than that there is nothing to talk to.
      setTerminalBridge(undefined);
      provideAcpTerminal(undefined);
      setCredentialsDomain(undefined);
      setAgentLauncher(undefined);
      setHibernationWaker(undefined);
      clearInterval(hibernateTimer);
      // 启动对账还在途时不抢先关：它问完后端要回写行，关停排在它之后。
      await ready;
      await manager.shutdown({ reap: reason?.reapSessions === true });
    },
  };
  context.onStop?.((reason) => domain.stop(reason));
  return domain;
}

/** How long a fresh shell may stay silent before the launch line goes in anyway. */
const LAUNCH_COLD_MS = 3_000;
/** How long its output has to settle once it has said something. */
const LAUNCH_QUIET_MS = 400;
const LAUNCH_POLL_MS = 100;

/**
 * 在一个刚起的 shell 里敲启动行——页面挂载终端节点时做的同一件事
 * （`apps/web/src/terminal/surface/use-launch.ts`）：等提示符画完、安静下来再
 * 敲；一直不出声就在冷启动上限到了之后照敲。敲早了，有些 shell 的初始化会把
 * 预输入的字吞掉。
 */
async function typeLaunchLine(
  manager: TerminalManager,
  sessionId: string,
  generation: number,
  line: string,
): Promise<void> {
  const started = Date.now();
  for (;;) {
    await new Promise((resolve) => setTimeout(resolve, LAUNCH_POLL_MS));
    const activity = manager.observedActivity(sessionId);
    if (activity === undefined) return;
    const now = Date.now();
    const last = activity.lastOutputAt;
    if (last !== undefined && now - last >= LAUNCH_QUIET_MS) break;
    if (now - started >= LAUNCH_COLD_MS) break;
  }
  await manager.input(sessionId, generation, `${line}\r`);
}

/**
 * Writes the `armadra-hook` launcher and records where it went.
 *
 * Every terminal opened from the board is supposed to carry that directory at
 * the end of its PATH and the absolute path in `ARMADRA_HOOK_BIN` — the skill
 * tells the model to run the bare command and to fall back to the variable
 * when a shell profile has rewritten PATH. Neither was ever set, so
 * `armadra-hook` was `command not found` in every canvas terminal and none of
 * the three verb families could be reached: the hooks installed fine and were
 * unusable.
 *
 * It is done here rather than in the hook domain because of the order in
 * `DOMAINS`: hooks are assembled **last**, and by then this domain has already
 * built its backends — a tmux server started before the path was known would
 * carry the old PATH for as long as it lives. Writing the launcher is a pure
 * file operation with no service behind it, so doing it early costs nothing.
 *
 * No bundle on this box (a source checkout with no build) leaves it unset,
 * which is the truth; an empty `ARMADRA_HOOK_BIN` would point the skill's
 * fallback at a path that resolves to nothing.
 */
function publishHookClient(context: CoreContext): void {
  let path: string | undefined;
  try {
    path = launcherClientBinary({ dataDir: context.dataDir });
  } catch (error) {
    context.log.warn("could not write the armadra-hook launcher", {
      error: describe(error),
    });
  }
  setHookClient(path);
  if (path === undefined) {
    context.log.info("no armadra-hook bundle: the canvas verbs have no client");
  } else {
    context.log.debug("armadra-hook client", { path });
  }
  // The bundled `ama` gets the same kind of launcher in the same directory
  // (docs/design/coordinator-agent.md §2.5).
  try {
    const ama = agentLauncherBinary({ dataDir: context.dataDir });
    if (ama !== undefined) context.log.debug("ama launcher", { path: ama });
  } catch (error) {
    context.log.warn("could not write the ama launcher", {
      error: describe(error),
    });
  }
}

/**
 * The SSH decorator, when this core has a remote domain to decorate with.
 *
 * `remoteDomain()` is `undefined` in the suites that install the terminal
 * domain alone. A missing remote domain is not an error: it means this build
 * has no askpass service and no host registry, so an SSH terminal could not be
 * started anyway, and the undecorated backend is exactly right. What must not
 * happen is the opposite — an `ssh` that silently runs a local shell — and
 * that cannot: `create` refuses an unknown host id rather than falling back.
 */
function wrapSsh(
  context: CoreContext,
  inner: TerminalBackend,
): TerminalBackend {
  const remote = remoteDomain();
  if (remote === undefined) return inner;
  return new SshBackend({
    dataDir: context.dataDir,
    inner,
    hosts: remote.host,
    askpass: remote.askpass,
    remote: (hostId, env) => remote.integration.terminal(hostId, env),
    // 远端工作空间里的 SSH 终端开在执行主机上的工作目录（G5-07）。
    executionHost: (workspaceId) => {
      try {
        const row = context.db.database
          .prepare("SELECT execution_host_id FROM workspaces WHERE id = ?")
          .get(workspaceId) as { execution_host_id?: unknown } | undefined;
        const hostId = row?.execution_host_id;
        return typeof hostId === "string" && hostId !== "" ? hostId : undefined;
      } catch {
        // 没有工作空间表（只装终端域的套件）：当本机工作空间。
        return undefined;
      }
    },
  });
}

/* --------------------------------- sessions -------------------------------- */

export interface SessionSummary {
  readonly nodeId: string;
  readonly boardId: string;
  readonly sessionId: string;
  readonly kind: string;
  readonly title: string;
  readonly cwd: string;
  readonly agentId?: string;
  readonly state?: string;
  readonly stateSource?: string;
  readonly unread: boolean;
  readonly pendingId?: string;
  readonly pendingCard?: string;
  /**
   * `start` / `end` of the agent session the last hook event belonged to.
   * Rule 4 of the hook reducer clears `state` on both, so without this a
   * freshly started CLI and one that has already exited look the same — the
   * Agent panel needs it to tell "idle" from "gone".
   */
  readonly sessionPhase?: string;
  /** 最近一个回合出错结束（契约 §81：与 `unread` 一起决定「出错」是否还要人处理）。 */
  readonly errored?: boolean;
  /** 最近一个回合被人打断（与 `errored` 一起决定状态点的色调）。 */
  readonly interrupted?: boolean;
  /** 进展看门狗的标记（契约 §91）；没有标记省略。 */
  readonly stalled?: StallKind;
  readonly updatedAt: string;
  readonly alive: boolean;
  /** 节点连线在这个驱动下不成立（只在不成立时出现），原因见 `linkReason`。 */
  readonly link?: false;
  readonly linkReason?: string;
  /** 契约 §53：程序此刻自报的状态，只在会话活在这个进程里时有。 */
  readonly programStatus?: ProgramStatusWire;
  /** 会话时间线的活动与已写到的序号（契约 §82）；没有时间线的会话省略。 */
  readonly activity?: SessionActivity;
  readonly timelineSeq?: number;
}

/**
 * `GET /api/workspaces/{id}/sessions` — the Sessions panel's whole feed.
 *
 * Only node-owned sessions appear: the list is a list of *cards on a board*,
 * and a terminal with no node has none. `alive` is the one field that does not
 * come from the database — a row can say `running` while the process behind it
 * belongs to a core that is no longer here, and only the manager knows which.
 *
 * **One row per node.** A node accumulates a `terminal_sessions` row every
 * time it is restarted, recycled or reclaimed after a crash, and the packaged
 * build showed what listing all of them looks like: a Sessions panel where the
 * same node appears four times and three of them are dead. The panel's
 * question is "what is this node running *now*", which has exactly one answer
 * — so each node keeps the session that is alive, and failing that the newest
 * row, which is the one a reattach would pick up.
 *
 * `agent_status` is R3's table but exists in the schema from migration 0001
 * onwards, so the join is written now and simply finds nothing until then.
 *
 * The node's board must belong to the same workspace as the session: the list
 * is "cards on this workspace's boards", and a row whose card sits on a board
 * elsewhere would show up under a canvas the panel cannot name.
 */
export function listSessions(
  database: import("node:sqlite").DatabaseSync,
  workspaceId: string,
  alive: (sessionId: string) => boolean,
  program: (sessionId: string) => ProgramStatusWire | undefined = () =>
    undefined,
  timeline: (
    sessionId: string,
  ) => { activity: SessionActivity; timelineSeq: number } | undefined = () =>
    undefined,
  linkDenial: (a: string, d: "terminal" | "acp") => string | undefined = () =>
    undefined,
): SessionSummary[] {
  const rows = database
    .prepare(
      `SELECT s.id AS session_id, s.cwd AS cwd, s.owner_node_id AS node_id,
              s.agent_id AS session_agent_id, s.created_at AS created_at,
              s.backend_kind AS backend_kind,
              n.board_id AS board_id, n.title AS title,
              st.agent_id AS status_agent_id, st.state AS state,
              st.state_source AS state_source, st.unread AS unread,
              st.pending_id AS pending_id, st.session_phase AS session_phase,
              st.errored AS errored, st.interrupted AS interrupted,
              st.updated_at AS status_updated_at,
              st.last_event_at AS last_event_at
         FROM terminal_sessions s
         JOIN nodes n ON n.id = s.owner_node_id
         JOIN boards b ON b.id = n.board_id AND b.workspace_id = s.workspace_id
         LEFT JOIN agent_status st ON st.node_id = s.owner_node_id
        WHERE s.workspace_id = ? AND s.owner_node_id IS NOT NULL
        ORDER BY s.created_at DESC LIMIT 500`,
    )
    .all(workspaceId) as Record<string, unknown>[];
  // 行按 `created_at DESC` 来，所以每个节点第一次见到的就是最新那行；后面的只
  // 有在它活着而先前留下的那行已经死了的时候才顶掉它。
  const perNode = new Map<string, Record<string, unknown>>();
  for (const row of rows) {
    const nodeId = String(row.node_id);
    const kept = perNode.get(nodeId);
    if (kept === undefined) {
      perNode.set(nodeId, row);
      continue;
    }
    if (!alive(String(kept.session_id)) && alive(String(row.session_id))) {
      perNode.set(nodeId, row);
    }
  }
  return [...perNode.values()].map((row) => {
    const sessionId = String(row.session_id);
    const agentId =
      (row.status_agent_id as string | null) ??
      (row.session_agent_id as string | null);
    const state = row.state as string | null;
    const stateSource = row.state_source as string | null;
    const pendingId = row.pending_id as string | null;
    const sessionPhase = row.session_phase as string | null;
    const programStatus = program(sessionId);
    const timelineSummary = timeline(sessionId);
    const driver = row.backend_kind === "acp" ? "acp" : "terminal";
    const linkReason = agentId ? linkDenial(agentId, driver) : undefined; // §147
    const stalled = stalledOf({
      nodeId: String(row.node_id),
      ...(state === null ? {} : { state }),
      ...(row.last_event_at == null
        ? {}
        : { lastEventAt: String(row.last_event_at) }),
    });
    return {
      nodeId: String(row.node_id),
      boardId: String(row.board_id),
      sessionId,
      kind: "terminal",
      title: String(row.title ?? ""),
      cwd: String(row.cwd),
      ...(agentId === null || agentId === undefined ? {} : { agentId }),
      ...(state === null ? {} : { state }),
      ...(stateSource === null ? {} : { stateSource }),
      unread: Number(row.unread ?? 0) !== 0,
      ...(pendingId === null ? {} : { pendingId }),
      ...cardFields(pendingId, String(row.node_id)),
      ...(sessionPhase === null || sessionPhase === undefined
        ? {}
        : { sessionPhase }),
      ...(row.errored === null || row.errored === undefined
        ? {}
        : { errored: Number(row.errored) !== 0 }),
      ...(row.interrupted === null || row.interrupted === undefined
        ? {}
        : { interrupted: Number(row.interrupted) !== 0 }),
      ...(stalled === undefined ? {} : { stalled }),
      updatedAt: String(
        (row.status_updated_at as string | null) ?? row.created_at,
      ),
      alive: alive(sessionId),
      ...(linkReason === undefined ? {} : { link: false, linkReason }),
      ...(programStatus === undefined ? {} : { programStatus }),
      ...(timelineSummary === undefined ? {} : timelineSummary),
    };
  });
}

/* ---------------------------------- helpers -------------------------------- */

interface Answer {
  readonly status: number;
  readonly body?: unknown;
}

interface CreateTerminalRequest {
  readonly workspaceId?: string;
  readonly cwd?: string;
  readonly shell?: string;
  readonly command?: string;
  readonly args?: readonly string[];
  readonly nodeId?: string;
  readonly agent?: { readonly id: string; readonly credentialRef?: string };
  /**
   * `ssh: { hostId }` — the session runs `ssh …` instead of a shell.
   *
   * **Only the id travels.** Everything else comes from
   * `settings.ssh.hosts[]`, so a client can never dictate the command line,
   * and an unknown id is refused by the backend rather than quietly falling
   * back to a local shell.
   */
  readonly ssh?: { readonly hostId?: string };
  /** The core types the launch line itself (contract §84). */
  readonly launch?: boolean;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function validateCreate(body: CreateTerminalRequest): string | undefined {
  if (typeof body?.workspaceId !== "string" || body.workspaceId === "") {
    return "缺少 workspaceId";
  }
  if (typeof body.cwd !== "string" || body.cwd === "") return "缺少 cwd";
  if (body.nodeId !== undefined && !UUID.test(body.nodeId)) {
    return "Terminal node id is invalid";
  }
  if (body.agent !== undefined && body.nodeId === undefined) {
    // Without a node there is nothing to attribute hook reports to, and the
    // hook client would refuse to report anyway.
    return "An agent terminal requires the owning nodeId";
  }
  const credentialRef = body.agent?.credentialRef;
  if (
    credentialRef !== undefined &&
    (typeof credentialRef !== "string" ||
      credentialRef === "" ||
      credentialRef.length > 200)
  ) {
    return "credentialRef is invalid";
  }
  if (
    body.ssh !== undefined &&
    (typeof body.ssh.hostId !== "string" || body.ssh.hostId === "")
  ) {
    return "Unknown SSH host";
  }
  return undefined;
}

function json<T>(request: import("../http/router").CoreRequest): T {
  try {
    return request.json<T>();
  } catch {
    throw new TerminalError(400, "bad_request", "请求体不是 JSON");
  }
}

/** 非负整数才算数；其余按没给。procedure 的数字与旧路径的查询串同一个判据。 */
function countOrUndefined(value: number | undefined): number | undefined {
  return value !== undefined && Number.isInteger(value) && value >= 0
    ? value
    : undefined;
}

function positive(value: string | null): number | undefined {
  if (value === null) return undefined;
  const parsed = Number.parseInt(value, 10);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : undefined;
}

function describe(failure: unknown): string {
  return failure instanceof Error ? failure.message : String(failure);
}

/** A backend failure, in the one error shape the core has (contract §5.1). */
function error(failure: unknown): {
  status: number;
  body: {
    code: string;
    message: string;
    details?: Readonly<Record<string, unknown>>;
  };
} {
  if (failure instanceof CoreFailure) {
    return {
      status: failure.status,
      body: {
        code: failure.code,
        message: failure.message,
        // `limit_reached` 带 { scope, limit, current }（A6-2）。
        ...(failure.details === undefined ? {} : { details: failure.details }),
      },
    };
  }
  return {
    status: 500,
    body: { code: "internal", message: describe(failure) },
  };
}

/** Typed asserted by `install`; `CoreContext` is the only thing it needs. */
export type { CoreContext };
