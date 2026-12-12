/**
 * ACP 域：以 Agent Client Protocol 驱动 Agent 的会话视图（ACP 会话视图设计；
 * 补全架构 §5.1）。
 *
 * 边界：
 *   * 协议栈只包装 `@armadra/agent/acp` 的 `AcpClient`（`client.ts`），不自写
 *     JSON-RPC；适配器表在 `adapters.ts`，与 `permissionFlag` 的模式集合一致。
 *   * 会话行复用 `terminal_sessions`（`backend_kind = 'acp'`），不另建表；节点
 *     仍是终端节点，驱动方式在节点数据 `agent.driver`。ACP 是终端管理器的一个
 *     **后端**（`bridge.ts`），所以行、代次、租约、退出、休眠只有一份实现。
 *   * 状态是第四种来源 `acp`：信号经 `hook/normalize` 的 `case "acp"` 与
 *     `hook/ingest.ts::apply` 进同一个 reducer；审批进同一张 `agent_approvals`，
 *     答复经 `agent/approvals.ts` 的 `"acp"` 路由回来。
 *   * 路由 `/api/acp/*` 的权限在 `http/route-scopes.ts` 与
 *     `identity/route-access.ts`；契约 §14。
 *   * 契约 §26：`elicitation/create` 进同一张审批表（答复经
 *     `agent/approvals.ts` 的 elicitation 路由回来）；模型目录与
 *     `PUT …/model`；节点凭据与 ama 模型密钥在起适配器
 *     之前由 core 兑换、只设给适配器进程的环境。
 *
 * 装配次序：终端域先装（`terminal/install.ts` 用 {@link createAcpBackend} 把后端
 * 放进管理器，再用 {@link provideAcpTerminal} 交出管理器与休眠执行者），本域
 * 后装，只登记路由与审批的送回路。
 */

import { resolve } from "node:path";
import { boardKindOfNode } from "../canvas/boards";

import { type AgentRole, defaultAgentRole } from "@armadra/shared";

import { collab } from "../agent";
import { amaCredentials } from "../agent/ama-credentials";
import {
  setAcpApprovalAnswerer,
  setAcpElicitationAnswerer,
  cancelOpenApproval,
} from "../agent/approvals";
import {
  CREDENTIAL_REF_ENV,
  CredentialError,
  credentialsDomain,
  persistedBinding,
} from "../agent/credentials";
import { expectedProcesses } from "../agent/launch";
import { configDirFor, launchGate } from "../agent/launch-gate";
import {
  type AgentSettings,
  baseAgent,
  customAgent,
  resolveCommand,
} from "../agent/registry";
import { acpInjection, agentRoleOf } from "../agent/canvas-launch";
import { acpCanvasRules } from "./canvas-rules";
import { getAgentStatus } from "../agent/status";
import { nodeRole } from "../canvas/context-links";
import { handleForNode } from "../canvas/handles";
import { loadNode, loadSession, workspaceRoot } from "../collab/nodes";
import { historyAdapter, setAcpTimelineSource } from "../history/registry";
import { hookService } from "../hook";
import { type IngestContext, apply } from "../hook/ingest";
import { normalizeAs } from "../hook/normalize";
import { newMemory, type Memory } from "../hook/reduce";
import type { HookService } from "../hook/service";
import { insertApproval } from "../hook/store";
import type { CoreContext } from "../main";
import { settingsDomain } from "../settings";
import { timelineDomainOf } from "../timeline";
import { liveAgentSettings } from "../settings/custom-agents";
import { TerminalError, type TerminalSpec } from "../terminal/backend";
import type { EnvPairs } from "../terminal/environment";
import type { Hibernator } from "../terminal/hibernator";
import type { TerminalManager } from "../terminal/manager";
import { ACP_ADAPTERS, type AcpAdapter, adapterFor } from "./adapters";
import { AcpBackend } from "./bridge";
import { AcpError } from "./client";
import { authenticateAdapter, logoutAdapter } from "./auth";
import {
  type AcpAdapterStart,
  type AcpStartPhase,
  type AcpStartTimings,
  adapterStartOptions,
  startAdapter,
  withAdapterProcess,
} from "./host";
import { sessionMetaDropped } from "./mcp";
import { type SessionListing, listSessionsOn } from "./session-list";
import {
  AcpPrestartPool,
  AcpWarmer,
  IDLE_WARM_DELAY_MS,
  type WarmTarget,
  adapterPhases,
  bundledCli,
  bundledClaudeCodeVersion,
  setAcpWarmer,
} from "./prestart";
import { AcpFeed } from "./feed";
import { AcpMirror, mirrorPath } from "./mirror";
import { installRoutes } from "./routes";
import { AcpSession, type AcpSessionSink } from "./session";
import { startPairedAdapter } from "./host-paired";
import { isPairedHostId } from "../terminal/node-host";
import { preparePairedCanvas, sshHostOf, startRemoteAdapter } from "./ssh";

export {
  ACP_ADAPTERS,
  type AcpAdapter,
  acpAdapter,
  adapterFor,
  acpLaunchPlan,
  acpPermissionModes,
} from "./adapters";
export {
  AcpError,
  type AcpErrorCode,
  type AcpExit,
  type AcpPendingElicitation,
  type AcpPendingPermission,
  type AcpPermissionSettlement,
  AcpProcess,
  acpClientFeatures,
} from "./client";
export {
  type AcpSessionOpener,
  type AcpStdioMcpServer,
  CANVAS_MCP_NAME,
  type CanvasMcpInput,
  acpMcpServers,
  canvasMcpServer,
  clientAcceptsMcpServers,
  sessionMetaDropped,
  sessionOpener,
} from "./mcp";
export {
  type AcpCapabilities,
  type AcpHostSession,
  type AcpStartOptions,
  probeAcp,
  rememberedAcpCapabilities,
  rememberedAcpVersion,
  startAcp,
  startAdapter,
} from "./host";
export { AcpBackend } from "./bridge";
export { AcpSession } from "./session";
export {
  type AcpSshDeps,
  remoteAcpCommand,
  setAcpSshDeps,
  sshHostOf,
  startRemoteAdapter,
} from "./ssh";

/* ------------------------------ 起会话的计划 ------------------------------ */

/** 一次起会话要知道、而 `TerminalSpec` 里没有的东西。 */
export interface AcpStartPlan {
  readonly agentId: string;
  readonly permissionMode?: string | undefined;
  readonly model?: string | undefined;
  /** 接回这个 CLI 会话 id；`null` = 明确新开。 */
  readonly resume?: string | null;
}

/** 终端域交给本域的那几样（装配顺序见文件头）。 */
export interface AcpTerminalWiring {
  readonly manager: TerminalManager;
  readonly hibernator: Hibernator;
  readonly backend: AcpBackend;
  /** 终端域的启动对账：路由先等它。 */
  readonly ready: Promise<void>;
  /**
   * 节点会话的环境：节点令牌、地址变量、凭据条目名。`acp` 时不带画布启动器的
   * `PATH` 与 Hook 等答复的变量——适配器起的 CLI 不该再经启动器挂一套 Hook，
   * 一个节点只有一个状态来源。
   */
  readonly environment: (
    nodeId: string,
    agentId: string,
    options: { readonly acp: boolean; readonly ssh?: boolean },
  ) => EnvPairs;
  /** 在一个刚起的 shell 里敲启动行（切回终端驱动）。 */
  readonly typeLaunchLine: (
    sessionId: string,
    generation: number,
    line: string,
  ) => Promise<void>;
  /** 本机解析到的 CLI 程序路径（`GET /api/agents` 的 `resolvedPath`）。 */
  readonly program: (agentId: string) => { readonly path?: string };
}

let wiring: AcpTerminalWiring | undefined;

export function provideAcpTerminal(next: AcpTerminalWiring | undefined): void {
  wiring = next;
}

export function acpTerminal(): AcpTerminalWiring | undefined {
  return wiring;
}

/** 当前装配的设置（自定义条目每次现读）。 */
export function agentSettings(): AgentSettings {
  return (
    collab()?.settings ??
    liveAgentSettings(() => settingsDomain()?.settings.snapshot() ?? {})
  );
}

/* --------------------------------- 运行时 --------------------------------- */

/** 本机起适配器的那一份（不含节点自己的环境与密钥）：起会话与预启动共用。 */
interface LocalLaunch {
  readonly adapter: AcpAdapter;
  readonly baseAgentId: string;
  /** core 的环境 + 自定义条目的 `env` + 注入的环境。 */
  readonly baseEnv: NodeJS.ProcessEnv;
  readonly customEnv: Readonly<Record<string, string>>;
  readonly injection: {
    readonly profilePath?: string;
    readonly args: readonly string[];
    readonly env: readonly (readonly [string, string])[];
  };
}

class AcpRuntime {
  private readonly prepared = new Map<string, AcpStartPlan>();
  private readonly memory = new Map<string, Memory>();
  /** 菜单打开时预启动的适配器（契约 §51）。 */
  readonly pool: AcpPrestartPool;
  readonly warmer: AcpWarmer;

  constructor(private readonly context: CoreContext) {
    this.pool = new AcpPrestartPool({
      log: (message, fields) => context.log.info(message, fields),
    });
    this.warmer = new AcpWarmer({
      targets: () => this.warmTargets(),
      log: (message, fields) => context.log.info(message, fields),
      gate: async (agentId, run) => {
        const nodeId = `warm:${agentId}`;
        await launchGate().acquire({
          agentId,
          configDir: configDirFor(agentId),
          nodeId,
        });
        try {
          await run();
        } finally {
          launchGate().release(nodeId);
        }
      },
    });
  }

  /** 本机起这家适配器要的程序、环境与注入；不是 ACP 入口时 `undefined`。 */
  private localLaunch(
    agentId: string,
    options: { readonly inject?: boolean } = {},
  ): LocalLaunch | undefined {
    const settings = agentSettings();
    const adapter = adapterFor(settings, agentId);
    if (adapter === undefined) return undefined;
    const custom = customAgent(settings, agentId);
    const customEnv = custom?.env ?? {};
    const baseEnv: NodeJS.ProcessEnv = { ...process.env };
    for (const [name, value] of Object.entries(customEnv)) {
      baseEnv[name] = value;
    }
    // 预热只为把程序跑一遍：不准备注入产物。
    const injection =
      options.inject === false
        ? { env: [] as [string, string][], args: [] as string[] }
        : acpInjection(
            settings,
            this.context.dataDir,
            agentId,
            adapter,
            (message, fields) => this.context.log.warn(message, fields),
            adapter.injection.mods === true
              ? {
                  claudeVersion: bundledClaudeVersion(adapter.program, baseEnv),
                  ambient: baseEnv,
                }
              : baseAgent(settings, agentId) === "codex"
                ? {
                    ambient: baseEnv,
                    ...codexBinaryOf(adapter.program, baseEnv),
                  }
                : {},
          );
    for (const [name, value] of injection.env) baseEnv[name] = value;
    return {
      adapter,
      baseAgentId: baseAgent(settings, agentId),
      baseEnv,
      customEnv,
      injection: {
        ...("profilePath" in injection && injection.profilePath !== undefined
          ? { profilePath: injection.profilePath }
          : {}),
        args: injection.args,
        env: injection.env,
      },
    };
  }

  /**
   * 预启动与领走比的那一份计划（缺省模式、没有节点身份）。角色取新建节点的
   * 缺省（ama 是协调者）：预启动等的就是菜单里新建的那个节点，按别的角色起，
   * 领的时候签名对不上，只能白起一个。
   */
  private prestartPlan(
    launch: LocalLaunch,
    cwd: string,
    role: AgentRole | undefined = defaultAgentRole(launch.baseAgentId),
  ) {
    const options: AcpAdapterStart = {
      cwd,
      env: launch.baseEnv,
      ...(role === undefined ? {} : { role }),
      ...(launch.injection.profilePath === undefined
        ? {}
        : { profilePath: launch.injection.profilePath }),
      ...(launch.injection.args.length === 0
        ? {}
        : { injectionArgs: launch.injection.args }),
    };
    return adapterStartOptions(launch.adapter, options);
  }

  /**
   * 契约 §51 的预启动：只给注入不靠节点身份的那几家（`injection.reuse` 为空、
   * 也没挂 mod：mod 靠节点身份找端点，§59），没装、不是 ACP 入口时什么都不做。
   */
  prestart(workspaceId: string, agentId: string, cwd: string): void {
    const launch = this.localLaunch(agentId);
    if (launch === undefined) return;
    if (!prestartable(launch)) return;
    const plan = this.prestartPlan(launch, cwd);
    if (plan instanceof AcpError) return;
    this.pool.prestart(AcpPrestartPool.key(agentId, workspaceId), plan);
    const target = { agentId: launch.adapter.agentId, plan };
    if (this.warmer.stale(target)) {
      void this.warmer.warm("changed", target.agentId);
    }
  }

  /**
   * 登录 / 登出 / 列会话用的短命适配器：本机，缺省模式，不带节点身份与注入
   * 产物。不是 ACP 入口的 `acp_unsupported`，没装的 `acp_not_installed`。
   */
  private shortLived(agentId: string, cwd: string) {
    const launch = this.localLaunch(agentId, { inject: false });
    if (launch === undefined) {
      throw new AcpError(
        "acp_unsupported",
        `${agentId} has no ACP entry point`,
      );
    }
    const plan = this.prestartPlan(launch, cwd);
    if (plan instanceof AcpError) throw plan;
    return plan;
  }

  /** 完成一次登录（P1-3）。成功后这家预启动的进程作废。 */
  async authenticate(
    agentId: string,
    methodId: string,
    cwd: string,
  ): Promise<void> {
    const plan = this.shortLived(agentId, cwd);
    try {
      await authenticateAdapter(plan, { methodId });
    } finally {
      this.pool.dropAgent(agentId);
    }
  }

  async logout(agentId: string, cwd: string): Promise<void> {
    const plan = this.shortLived(agentId, cwd);
    try {
      await logoutAdapter(plan);
    } finally {
      this.pool.dropAgent(agentId);
    }
  }

  /**
   * Agent 自己历史里的会话（P2-7）。菜单打开时预启动的那个进程同家同工作空间
   * 时直接领来用（省掉启动与协商），否则起一个短命的。
   */
  async listSessions(
    workspaceId: string,
    agentId: string,
    cwd: string,
    params: { readonly cwd?: string; readonly cursor?: string },
  ): Promise<SessionListing> {
    const launch = this.localLaunch(agentId);
    if (launch === undefined) {
      throw new AcpError(
        "acp_unsupported",
        `${agentId} has no ACP entry point`,
      );
    }
    const reference = this.prestartPlan(launch, cwd);
    if (reference instanceof AcpError) throw reference;
    const claimed = prestartable(launch)
      ? await this.pool.claim(
          AcpPrestartPool.key(agentId, workspaceId),
          reference,
        )
      : undefined;
    const plan =
      claimed === undefined ? this.shortLived(agentId, cwd) : reference;
    return withAdapterProcess(
      { ...plan, ...(claimed === undefined ? {} : { prestarted: claimed }) },
      (context) => listSessionsOn(context, { ...params, root: cwd }),
    );
  }

  /** 已装的内置适配器：预热的对象。 */
  private warmTargets(): WarmTarget[] {
    const out: WarmTarget[] = [];
    for (const adapter of ACP_ADAPTERS) {
      const launch = this.localLaunch(adapter.agentId, { inject: false });
      if (launch === undefined) continue;
      const plan = this.prestartPlan(launch, this.context.dataDir);
      if (plan instanceof AcpError) continue;
      out.push({ agentId: adapter.agentId, plan });
    }
    return out;
  }

  private phase(
    workspaceId: string,
    nodeId: string,
    phase: AcpStartPhase,
    feed?: AcpFeed,
  ) {
    feed?.starting(phase);
    this.context.bus.emit("workspace.event", {
      workspaceId,
      event: {
        type: "acp.starting",
        nodeId,
        phase,
        at: new Date().toISOString(),
      },
    });
  }

  private timings(nodeId: string, agentId: string, timings: AcpStartTimings) {
    this.context.log.info("ACP session start timings", {
      nodeId,
      agentId,
      ...timings,
    });
  }

  prepare(nodeId: string, plan: AcpStartPlan): void {
    this.prepared.set(nodeId, plan);
  }

  private secrets(
    nodeId: string,
    agentId: string,
    env: readonly (readonly [string, string])[],
  ): Promise<[string, string][]> {
    return adapterSecrets(this.context, nodeId, agentId, env);
  }

  /** 节点数据与状态行推出来的计划（休眠唤醒、重启后接回）。 */
  private derive(nodeId: string, agentId: string): AcpStartPlan {
    const node = loadNode(this.context.db.database, nodeId);
    const agent =
      node?.data.agent !== null && typeof node?.data.agent === "object"
        ? (node.data.agent as Record<string, unknown>)
        : {};
    const text = (value: unknown) =>
      typeof value === "string" && value !== "" ? value : undefined;
    return {
      agentId,
      permissionMode: text(agent.permissionMode),
      model: text(agent.model),
      resume:
        getAgentStatus(this.context.db.database, nodeId)?.sessionId ?? null,
    };
  }

  private ingest(): IngestContext {
    const shared = hookService();
    const hooks =
      shared ??
      ({
        withMemory: <T>(nodeId: string, action: (memory: Memory) => T): T => {
          let memory = this.memory.get(nodeId);
          if (memory === undefined) {
            memory = newMemory();
            this.memory.set(nodeId, memory);
          }
          return action(memory);
        },
      } as unknown as HookService);
    return {
      database: this.context.db.database,
      bus: this.context.bus,
      hooks,
      log: {
        warn: (message, detail) =>
          this.context.log.warn(message, { detail: String(detail) }),
        debug: (message, detail) =>
          this.context.log.debug(message, { detail: String(detail) }),
      },
    };
  }

  private sink(
    workspaceId: string,
    nodeId: string,
    agentId: string,
    adapter: AcpAdapter,
    cwd: string,
    remote: boolean,
  ): AcpSessionSink {
    const context = this.context;
    return {
      signal: (signal, raw) => {
        const event = normalizeAs("acp", agentId, nodeId, signal);
        if (event === undefined) return;
        if (signal.signal === "elicitation") {
          // 契约 §26.1：elicitation 的状态是 `waiting`，reducer 只给 `blocked`
          // 记审批行，所以这一条由这里记、这里发，形状与权限请求的审批相同。
          try {
            const record = insertApproval(
              context.db.database,
              signal.pendingId,
              nodeId,
              workspaceId,
              raw ?? null,
            );
            context.bus.emit("workspace.event", {
              workspaceId,
              event: {
                type: "agent.approval",
                nodeId,
                pendingId: signal.pendingId,
                request: record,
              },
            });
          } catch (error) {
            context.log.warn("could not record the ACP elicitation", {
              nodeId,
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }
        try {
          apply(this.ingest(), workspaceId, agentId, event, raw ?? null);
        } catch (error) {
          context.log.warn("could not apply an ACP state report", {
            nodeId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      },
      publish: (event) => {
        context.bus.emit("workspace.event", { workspaceId, event });
      },
      cancelled: (pendingId) => {
        cancelOpenApproval(
          {
            database: context.db.database,
            publish: (target, event) =>
              context.bus.emit("workspace.event", {
                workspaceId: target,
                event,
              }),
          },
          pendingId,
        );
      },
      // §4.3：ACP 会话 id 就是 CLI 自己的、本地历史又找得到这个会话时，认
      // CLI 的转录（与终端驱动字节相同）；否则认镜像。
      transcriptPath: (acpSessionId, mirror) => {
        // SSH 节点：CLI 的转录在执行主机上，本机认镜像。
        if (remote) return mirror;
        if (adapter.sessionId === "same") {
          try {
            const located = historyAdapter(adapter.agentId)?.locate({
              agentId: adapter.agentId,
              sessionId: acpSessionId,
              cwd,
            });
            if (located?.path !== undefined) return located.path;
          } catch {
            // 找不到就是找不到：镜像总在。
          }
        }
        return mirror;
      },
      log: (message, fields) => context.log.warn(message, fields),
    };
  }

  /** `AcpBackend` 的开会话：spec → 起好的会话。 */
  async open(
    spec: TerminalSpec,
    onExit: Parameters<ConstructorParameters<typeof AcpBackend>[0]>[1],
  ): Promise<{
    session: AcpSession;
    program: string;
    agentNames: readonly string[];
  }> {
    const env = new Map(spec.env);
    const nodeId = env.get("ARMADRA_NODE_ID") ?? String(spec.sessionKey);
    const rowId = env.get("ARMADRA_SESSION_ID") ?? "";
    const settings = agentSettings();
    const plan =
      this.prepared.get(nodeId) ??
      this.derive(nodeId, env.get("ARMADRA_AGENT_ID") ?? "");
    this.prepared.delete(nodeId);
    const agentId = plan.agentId;
    const adapter = adapterFor(settings, agentId);
    if (adapter === undefined) {
      throw new AcpError(
        "acp_unsupported",
        `${agentId} has no ACP entry point`,
      );
    }
    const dataDir = this.context.dataDir;
    const database = this.context.db.database;
    const custom = customAgent(settings, agentId);
    // SSH 节点（契约 §26 的 SSH 小节）：适配器在执行主机上，经 `ssh` 起。
    const nodeData = loadNode(database, nodeId)?.data;
    const sshHostId = spec.sshHostId ?? sshHostOf(nodeData);
    const remote = sshHostId !== undefined;

    const resume =
      typeof plan.resume === "string" && plan.resume !== ""
        ? plan.resume
        : undefined;
    // 时间线先登记：启动各阶段、恢复历史都从这一刻起能被看到（契约 §82）。
    const timeline = timelineDomainOf(this.context.server);
    const feed =
      timeline === undefined || rowId === ""
        ? undefined
        : new AcpFeed(timeline, {
            rowId,
            nodeId,
            workspaceId: spec.workspaceId,
            generation: spec.generation,
          });
    const mode = plan.permissionMode as
      "default" | "auto-edit" | "full-auto" | "plan" | undefined;
    // Agent 的终端（B9）在本机跑：SSH 节点的适配器在执行主机上，只读模式的会话
    // 不许改任何东西，两种都不给。cwd 限会话 cwd 与工作空间根之内。
    const terminalRoots = [
      spec.cwd,
      workspaceRoot(database, spec.workspaceId),
    ].filter((root): root is string => typeof root === "string" && root !== "");
    const terminal =
      remote || mode === "plan"
        ? undefined
        : {
            roots: terminalRoots,
            env: { ...process.env, ...Object.fromEntries(spec.env) },
          };
    try {
      const session = new AcpSession({
        rowId,
        generation: spec.generation,
        nodeId,
        workspaceId: spec.workspaceId,
        agentId,
        sink: this.sink(
          spec.workspaceId,
          nodeId,
          agentId,
          adapter,
          spec.cwd,
          remote,
        ),
        mirrorFor: (acpSessionId) =>
          new AcpMirror(mirrorPath(dataDir, nodeId, acpSessionId)),
        resumeSessionId: resume,
        onExit,
        remote,
        feed,
        ...(terminal === undefined ? {} : { terminal }),
      });
      // 角色读节点现在的设置（与权限模式同理）：协调者以 ama 的 coordinator
      // 预设起（coordinator-agent §4）。
      const role = agentRoleOf(
        nodeData?.agent !== null && typeof nodeData?.agent === "object"
          ? (nodeData.agent as Record<string, unknown>)
          : {},
      );
      const common = {
        cwd: spec.cwd,
        // 适配器表的 `sessionMeta` 据此算开会话的 `_meta`（没有 `sessionMeta` 或没核实的
        // 适配器不发）。
        metaInput: { instructions: acpCanvasRules() },
        ...(mode === undefined ? {} : { mode }),
        ...(role === undefined ? {} : { role }),
        ...(plan.model === undefined ? {} : { modelId: plan.model }),
        ...(resume === undefined ? {} : { resumeSessionId: resume }),
        needReplay: feed === undefined || !feed.hadHistory,
        ...(feed === undefined ? {} : { onRestoring: () => feed.restoring() }),
        ...session.callbacks(),
        onStderr: (text: string) => {
          this.context.log.debug("ACP agent stderr", {
            nodeId,
            bytes: text.length,
          });
          for (const phase of adapterPhases(text)) {
            this.context.log.info("ACP adapter phase", {
              nodeId,
              agentId,
              ...phase,
            });
          }
        },
        onTimings: (timings: AcpStartTimings) =>
          this.timings(nodeId, agentId, timings),
      };
      const onPhase = (phase: AcpStartPhase) =>
        this.phase(spec.workspaceId, nodeId, phase, feed);

      let host;
      if (sshHostId !== undefined) {
        // 凭据在远端不兑换（契约 §20）：条目名不带过去，值更不取。
        // 会话的工作目录是执行主机上的：节点的 `cwd`，没有就是工作空间根。
        // 行上的 `cwd` 可能是这一行当初以终端起时本机 `ssh` 的起点。
        const remoteCwd =
          (typeof nodeData?.cwd === "string" && nodeData.cwd !== ""
            ? nodeData.cwd
            : undefined) ??
          workspaceRoot(database, spec.workspaceId) ??
          spec.cwd;
        if (isPairedHostId(sshHostId)) {
          // 配对主机（契约 §152）：适配器经目标机 Worker 的 `proc.*` 起，没有 `ssh`
          // 与 shell 拼接；画布注入与 SSH 同一套准备。
          const prepared = await preparePairedCanvas(
            adapter,
            sshHostId,
            spec.env,
            dataDir,
          );
          host = await startPairedAdapter(adapter, {
            ...common,
            onPhase,
            cwd: remoteCwd,
            hostId: sshHostId,
            remoteEnv: [...prepared.env, ...Object.entries(custom?.env ?? {})],
            mcpServers: prepared.mcpServers,
            ...(prepared.profilePath === undefined
              ? {}
              : { profilePath: prepared.profilePath }),
            ...(prepared.injectionArgs === undefined
              ? {}
              : { injectionArgs: prepared.injectionArgs }),
          });
        } else {
          host = await startRemoteAdapter(adapter, {
            ...common,
            onPhase,
            cwd: remoteCwd,
            hostId: sshHostId,
            dataDir,
            remoteEnv: Object.entries(custom?.env ?? {}),
            nodeEnv: spec.env,
          });
        }
      } else {
        const launch = this.localLaunch(agentId) as LocalLaunch;
        const processEnv: NodeJS.ProcessEnv = { ...process.env };
        for (const [name, value] of spec.env) processEnv[name] = value;
        for (const [name, value] of Object.entries(launch.customEnv)) {
          processEnv[name] = value;
        }
        const injected = launch.injection;
        for (const [name, value] of injected.env) processEnv[name] = value;
        // §26.4：适配器不经画布启动器，兑换由 core 在这里做。值只进这个进程的
        // 环境：不进节点数据、镜像、日志，也不进任何答复。
        const secrets = await this.secrets(nodeId, agentId, spec.env);
        for (const [name, value] of secrets) processEnv[name] = value;
        // 菜单打开时预启动的那一个（契约 §51）：节点没带凭据、注入不靠节点身份、
        // 启动签名相同才领。
        const reference =
          secrets.length === 0 && prestartable(launch)
            ? this.prestartPlan(launch, spec.cwd, role)
            : undefined;
        const prestarted =
          reference === undefined || reference instanceof AcpError
            ? undefined
            : await this.pool.claim(
                AcpPrestartPool.key(agentId, spec.workspaceId),
                reference,
              );
        // 启动闸门（契约 §52）：Codex 一次一个；`session/new` 答了（进入落设置
        // 那一段）就放下一个。
        const gate = launchGate();
        await gate.acquire({
          agentId: launch.baseAgentId,
          configDir: configDirFor(launch.baseAgentId, processEnv),
          nodeId,
        });
        try {
          host = await startAdapter(adapter, {
            ...common,
            onPhase: (phase) => {
              onPhase(phase);
              if (phase === "configure") gate.release(nodeId);
            },
            env: processEnv,
            ...(prestarted === undefined ? {} : { prestarted }),
            ...(injected.profilePath === undefined
              ? {}
              : { profilePath: injected.profilePath }),
            ...(injected.args.length === 0
              ? {}
              : { injectionArgs: injected.args }),
            canvasMcp: {
              nodeId,
              agentId,
              dataDir,
              ...(() => {
                const name = handleForNode(database, nodeId);
                return name === undefined ? {} : { nodeName: name };
              })(),
              ...(() => {
                const role = nodeRole(database, nodeId);
                return role === undefined ? {} : { nodeRole: role };
              })(),
              ...(() => {
                const kind = boardKindOfNode(database, nodeId);
                return kind === undefined ? {} : { boardKind: kind };
              })(),
              ...(rowId === ""
                ? {}
                : { session: { id: rowId, generation: spec.generation } }),
            },
          });
        } finally {
          gate.release(nodeId);
        }
      }
      if (sessionMetaDropped(host)) {
        this.context.log.warn(
          "the ACP client cannot send the session _meta; the adapter's instructions were not applied (armadra-agent#327)",
          { agentId },
        );
      }
      session.opened(host);
      return {
        session,
        program: adapter.program,
        agentNames: expectedProcesses(baseAgent(settings, agentId)),
      };
    } catch (error) {
      feed?.failed(error instanceof AcpError ? error.code : "acp_start_failed");
      throw error;
    }
  }
}

/**
 * 这一家的注入不靠节点身份、可以先起好进程等节点来领（契约 §51）：终端注入的
 * 环境或 argv 在 CLI 里按节点身份生效（`injection.reuse`），mod 也是（它读
 * 进程环境里的 `ARMADRA_NODE_ID` 找端点，预启动的进程还没有节点，§59）。
 */
function prestartable(launch: LocalLaunch): boolean {
  return (
    launch.adapter.injection.reuse.length === 0 &&
    launch.injection.env.length === 0
  );
}

/** 适配器自带的 `codex`（补模型目录时取它自己的目录）；找不到就不给，用 PATH 上的。 */
function codexBinaryOf(
  program: string,
  env: NodeJS.ProcessEnv,
): { readonly codexBinary?: string } {
  const resolved = resolveCommand(program, env);
  const cli = resolved === undefined ? undefined : bundledCli([resolved]);
  return cli !== undefined && /[\\/]codex(\.exe)?$/.test(cli)
    ? { codexBinary: cli }
    : {};
}

/** 适配器 `program` 自带的 Claude Code 版本；装不上、找不到时 `undefined`。 */
function bundledClaudeVersion(
  program: string,
  env: NodeJS.ProcessEnv,
): string | undefined {
  const resolved = resolveCommand(program, env);
  return resolved === undefined
    ? undefined
    : bundledClaudeCodeVersion([resolved], env);
}

/**
 * 起适配器前要设给它的密钥（契约 §26.4）：
 *
 *   * 节点凭据：节点环境里有条目名（`ownedEnvironment` 已按 §20.3 校验过、
 *     成员没有 `credential:use` 时已经拒了），这里按 §20.4 同一个兑换取值；
 *   * ama 的模型密钥：节点的基础 CLI 是 ama 时，与 `run/ama` 经 hook 面兑换的
 *     同一份（§12.4）。
 *
 * 兑换失败与启动器一样拒绝起会话，不悄悄用默认登录起。
 */
async function adapterSecrets(
  context: CoreContext,
  nodeId: string,
  agentId: string,
  env: readonly (readonly [string, string])[],
): Promise<[string, string][]> {
  const out: [string, string][] = [];
  const ref = env.find(([name]) => name === CREDENTIAL_REF_ENV)?.[1];
  if (ref !== undefined && ref !== "") {
    const credentials = credentialsDomain();
    if (credentials === undefined) {
      throw new TerminalError(
        503,
        "credential_unavailable",
        "Node credentials are not assembled in this core",
      );
    }
    try {
      const redeemed = await credentials.redeem(
        nodeId,
        ref,
        persistedBinding(context.db.database, nodeId),
      );
      out.push([redeemed.variable, redeemed.value]);
    } catch (failure) {
      if (failure instanceof CredentialError) {
        throw new TerminalError(failure.status, failure.code, failure.message);
      }
      throw failure;
    }
  }
  if (baseAgent(agentSettings(), agentId) === "ama") {
    const keys = amaCredentials();
    if (keys !== undefined) {
      try {
        for (const key of await keys.variables()) {
          out.push([key.variable, key.value]);
        }
      } catch {
        throw new TerminalError(
          503,
          "secret_unavailable",
          "The secret store is unavailable",
        );
      }
    }
  }
  return out;
}

let runtime: AcpRuntime | undefined;
let backend: AcpBackend | undefined;

/**
 * 终端域装配时调用：本域的终端后端。一个 core 一个（模块级，与终端桥同一种
 * 接缝）。
 */
export function createAcpBackend(context: CoreContext): AcpBackend {
  runtime = new AcpRuntime(context);
  const owner = runtime;
  backend = new AcpBackend((spec, onExit) => owner.open(spec, onExit));
  return backend;
}

/** 预启动池（用例看）。 */
export function acpPrestartPool(): AcpPrestartPool | undefined {
  return runtime?.pool;
}

/** 下一次为这个节点起 ACP 会话时用这份计划（起会话、切换驱动）。 */
export function prepareAcpStart(nodeId: string, plan: AcpStartPlan): void {
  runtime?.prepare(nodeId, plan);
}

/* --------------------------------- 装配 --------------------------------- */

/** 退出钩子只挂一次：同一进程里起第二个 core 的用例不该叠第二个。 */
let exitHooked = false;

export function install(context: CoreContext): void {
  const database = context.db.database;
  // 上一个进程留下的 ACP 审批：进程早已不在，请求也就不在了（不落库的那半
  // 挂起表随进程没了）。一律记 `cancelled` / `core`，别让节点头一直挂着
  // 两个答不出去的按钮。
  try {
    const open = database
      .prepare(
        'SELECT id FROM agent_approvals WHERE answer IS NULL AND request_json LIKE \'%"protocol":"acp"%\'',
      )
      .all() as { id: string }[];
    for (const row of open) {
      cancelOpenApproval(
        {
          database,
          publish: (workspaceId, event) =>
            context.bus.emit("workspace.event", { workspaceId, event }),
        },
        row.id,
      );
    }
  } catch (error) {
    context.log.warn("could not settle stale ACP approvals", {
      error: error instanceof Error ? error.message : String(error),
    });
  }

  // 节点的转录路径是旧镜像路径时，上下文读取、摘要、交接从会话时间线派生记录
  // （B10）；时间线为空时读取方退回按文件读旧镜像。
  setAcpTimelineSource((path) => {
    try {
      const timeline = timelineDomainOf(context.server);
      if (timeline === undefined) return undefined;
      const owner = database
        .prepare(
          "SELECT node_id FROM agent_status WHERE transcript_path = ? LIMIT 1",
        )
        .get(path) as { node_id: string } | undefined;
      if (owner === undefined) return undefined;
      const row = loadSession(database, owner.node_id);
      if (row === undefined) return undefined;
      timeline.writer.flush(row.sessionId);
      return timeline.store.allItems(row.sessionId);
    } catch {
      // 库已关或时间线没装：读取方退回按文件读旧镜像。
      return undefined;
    }
  });
  context.onStop?.(() => setAcpTimelineSource(undefined));

  setAcpApprovalAnswerer((approval, optionId) => {
    const session = backend
      ?.sessions()
      .find((candidate) => candidate.owns(approval.id));
    return session?.answer(approval.id, optionId) ?? false;
  });
  setAcpElicitationAnswerer((approval, result) => {
    const session = backend
      ?.sessions()
      .find((candidate) => candidate.owns(approval.id));
    return session?.answerElicitation(approval.id, result) ?? false;
  });

  // Eco 休眠与唤醒（契约 §82）：ACP 会话在休眠时整个结束，没有会话对象可以写提示，
  // 所以从终端域的 `terminal.hibernation` 事件上写（只管已经有时间线的会话）。
  const offHibernation = context.bus.on("workspace.event", ({ event }) => {
    if (event.type !== "terminal.hibernation") return;
    const note = event as unknown as {
      sessionId: string;
      nodeId: string;
      state: string;
      workspaceId?: string;
    };
    const timeline = timelineDomainOf(context.server);
    const row = timeline?.store.get(note.sessionId);
    if (timeline === undefined || row === undefined) return;
    if (note.state !== "hibernated" && note.state !== "running") return;
    try {
      const feed = new AcpFeed(timeline, {
        rowId: note.sessionId,
        nodeId: row.nodeId,
        workspaceId: row.workspaceId,
        generation: 0,
      });
      if (note.state === "hibernated") feed.sleeping();
      else feed.notice("woke");
    } catch (error) {
      context.log.warn("could not record the hibernation on the timeline", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });
  context.onStop?.(offHibernation);

  if (!exitHooked) {
    exitHooked = true;
    // 适配器是自成进程组起的（一棵子树一次收掉），core 退出时它们不会跟着
    // PTY 一起没：同步地各发一个 SIGTERM。
    process.once("exit", () => {
      backend?.killAllSync();
      runtime?.pool.killAllSync();
    });
  }

  // 冷启动预热（契约 §51）：core 起来空闲一会儿之后，每家已装的适配器跑一次
  // `initialize` 与自带 CLI 的 `--version`。用例与探针里不做（不替人起真 CLI，
  // `ARMADRA_NO_GLOBAL_WRITES=1` 时不碰操作员的 CLI），`ARMADRA_ACP_WARMUP=0`
  // 关掉。
  const owner = runtime;
  setAcpWarmer(owner?.warmer);
  let warmTimer: ReturnType<typeof setTimeout> | undefined;
  // core 关停时撤掉还没到点的预热，收掉预启动池里的适配器：它们起来之后要读
  // 设置与库，而库马上就关了。
  context.onStop?.(() => {
    if (warmTimer !== undefined) clearTimeout(warmTimer);
    owner?.pool.killAllSync();
  });
  if (
    owner !== undefined &&
    process.env.VITEST === undefined &&
    process.env.ARMADRA_NO_GLOBAL_WRITES !== "1" &&
    process.env.ARMADRA_ACP_WARMUP !== "0"
  ) {
    warmTimer = setTimeout(() => {
      void owner.warmer.warm("idle");
    }, IDLE_WARM_DELAY_MS);
    warmTimer.unref?.();
  }

  installRoutes(context, {
    wiring: () => wiring,
    prepare: (nodeId, plan) => prepareAcpStart(nodeId, plan),
    settings: agentSettings,
    adapterFor,
    cwdOf: (path) => resolve(path),
    prestart: (workspaceId, agentId, cwd) =>
      runtime?.prestart(workspaceId, agentId, cwd),
    authenticate: (agentId, methodId, cwd) =>
      runtime === undefined
        ? Promise.reject(
            new AcpError("acp_unsupported", "ACP is not assembled"),
          )
        : runtime.authenticate(agentId, methodId, cwd),
    logout: (agentId, cwd) =>
      runtime === undefined
        ? Promise.reject(
            new AcpError("acp_unsupported", "ACP is not assembled"),
          )
        : runtime.logout(agentId, cwd),
    listSessions: (workspaceId, agentId, cwd, params) =>
      runtime === undefined
        ? Promise.reject(
            new AcpError("acp_unsupported", "ACP is not assembled"),
          )
        : runtime.listSessions(workspaceId, agentId, cwd, params),
  });
}
