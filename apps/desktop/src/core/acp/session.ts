/**
 * 一个以 ACP 驱动的节点会话（ACP 会话视图设计 §4、§5.4–§5.7；补全架构 §5.1）。
 *
 * 一个节点一个适配器进程、一个 ACP 会话，挂在 `terminal_sessions` 的一行
 * （`backend_kind = 'acp'`）的一代上。这里只管协议这一侧的语义，行、代次、
 * 租约、退出通知都是终端域的（`bridge.ts` 把它接成一个终端后端）：
 *
 *   * **回合**：`prompt` 排队、一次一个（ACP 不收并发的 `session/prompt`）；
 *     发出即 `working`（新回合），答复的 `stopReason` 落成 `done`
 *     （`normalize.ts`）。回合的结束另发一帧 `acp.turn`。
 *   * **只写时间线**：每条 `session/update` 经 `feed.ts` 写进会话时间线
 *     （契约 §82）；旧的 `.acp.jsonl` 镜像不再写，只在打开升级前的会话时读一次
 *     导入（`mirror-import.ts`）。`session/load` 的回放只进时间线。
 *   * **审批**：`session/request_permission` 进现有的 `agent_approvals`（经
 *     `blocked` 事件与 reducer，`request_json = { protocol: "acp", toolCall,
 *     options }`）；答复从 `agent/approvals.ts` 的 `"acp"` 路由回到这里。
 *     回合被取消、适配器退出、切换驱动、休眠：挂起的请求一律回 `cancelled`，
 *     审批行记 `cancelled` / `core`。core 从不替人选项——唯一的例外是
 *     Armadra 自己 MCP 服务器上的工具（`own-tools.ts`，契约 §98），按来源认出、
 *     只答 `allow_once`。
 *   * **elicitation**（契约 §26.1）：`elicitation/create` 同样进
 *     `agent_approvals`（`request_json = { protocol: "acp", elicitation }`），
 *     状态 `waiting`（带 `pendingId`）；答复经同一条审批路由回到这里，取消、
 *     退出、休眠一律回 `cancel`。core 从不替人填表。
 *   * **模型**（契约 §26.2）：目录来自开会话答的配置项，`config_option_update`
 *     与 `setModel` 更新它。
 */

import type { TimelineConfigOption } from "@armadra/shared";

import type { WorkspaceEvent } from "../bus";
import type { AttachmentBlocks, PromptCapabilities } from "./attachments";
import { AcpError } from "./client";
import type {
  AcpElicitationSettlement,
  AcpExit,
  AcpPendingElicitation,
  AcpPendingPermission,
  AcpPermissionSettlement,
  AcpTerminalHandler,
} from "./client";
import { type StoredElicitation, storedElicitation } from "./elicitation";
import {
  type AcpModelCatalog,
  type AcpModelState,
  configOptionsOf,
  configValueProblem,
  configViewOf,
  modelCatalogOf,
  modelStateOf,
  withConfigValue,
} from "./models";
import type { AcpFeed } from "./feed";
import { OwnToolCalls } from "./own-tools";
import type { AcpHostSession, AcpUpdateMeta } from "./host";
import type { AcpMirror } from "./mirror";
import { type LimitVerdict, classifyLimit } from "../agent/limit-reason";
import { forgetPendingCard, notePendingCard } from "../agent/pending-cards";
import { mirrorFrames } from "./mirror-import";
import { TerminalFeedLink } from "./terminal-feed";
import { AcpTerminals } from "./terminals";
import type { AcpSignal } from "./normalize";
import type {
  AcpElicitationResult,
  AcpPermissionOption,
  AcpSessionModeState,
  AcpSessionNotification,
  AcpSessionUpdate,
  AcpToolCallUpdate,
} from "./types";

/** 会话层对外说话的全部出口；装配在 `index.ts`，用例换成假的。 */
export interface AcpSessionSink {
  /** 一个信号 → 归一化 → reducer（`raw` 是审批的请求记录）。 */
  signal(signal: AcpSignal, raw?: unknown): void;
  /** 一帧工作空间事件（`acp.update` / `acp.turn`）。 */
  publish(event: WorkspaceEvent): void;
  /** 一条挂起审批没人答就结束了：审批行记 `cancelled` / `core`。 */
  cancelled(pendingId: string): void;
  /**
   * 镜像路径：`opened` 信号的 `transcriptPath`。缺席不带——让节点继续认 CLI
   * 自己的转录（`same` 且本地历史找得到时）。
   */
  transcriptPath?(acpSessionId: string, mirrorPath: string): string | undefined;
  log?(message: string, fields?: Record<string, unknown>): void;
}

export interface AcpSessionIdentity {
  /** `terminal_sessions.id`：页面、事件与路由认的会话 id。 */
  readonly rowId: string;
  readonly generation: number;
  readonly nodeId: string;
  readonly workspaceId: string;
  readonly agentId: string;
}

/** 起适配器时交给它的回调（`host.ts::startAdapter` 的那几项）。 */
export interface AcpSessionCallbacks {
  readonly onUpdate: (
    notification: AcpSessionNotification,
    meta: AcpUpdateMeta,
  ) => void;
  readonly onPermission: (pending: AcpPendingPermission) => void;
  readonly onPermissionSettled: (
    pending: AcpPendingPermission,
    settlement: AcpPermissionSettlement,
  ) => void;
  readonly onElicitation: (pending: AcpPendingElicitation) => void;
  readonly onElicitationSettled: (
    pending: AcpPendingElicitation,
    settlement: AcpElicitationSettlement,
  ) => void;
  /** 接 `terminal/*`；会话不给终端（只读模式、SSH 节点）时缺席。 */
  readonly onTerminal?: AcpTerminalHandler;
  readonly onExit: (exit: AcpExit) => void;
}

export interface AcpSessionOptions extends AcpSessionIdentity {
  readonly sink: AcpSessionSink;
  /** ACP 会话 id → 镜像。接回时 id 已知，回放据此判断镜像空不空。 */
  readonly mirrorFor: (acpSessionId: string) => AcpMirror;
  /** 接回这个 ACP 会话（回放进空镜像用）。 */
  readonly resumeSessionId?: string | undefined;
  /** 适配器自己退了（不是我们要它退的）。 */
  readonly onExit?: (exit: AcpExit) => void;
  /** SSH 节点：适配器在执行主机上，本机路径对它没有意义（契约 §56）。 */
  readonly remote?: boolean;
  /** 时间线与活动的写入侧（契约 §82）；没装时间线域时缺席。 */
  readonly feed?: AcpFeed | undefined;
  /**
   * 给 Agent 终端（`terminal/*`，B9）：`roots` 是允许的 cwd（第一个是缺省），
   * `env` 是子进程的基础环境。缺席 = 不给（只读模式、SSH 节点）。
   */
  readonly terminal?: {
    readonly roots: readonly string[];
    readonly env?: NodeJS.ProcessEnv;
  };
}

/** 页面重载时要画的那张卡。 */
export interface AcpPendingView {
  readonly pendingId: string;
  readonly protocol: "acp";
  readonly toolCall: AcpToolCallUpdate;
  readonly options: readonly AcpPermissionOption[];
}

/** 页面重载时要画的那张 elicitation 卡（契约 §26.1，`…/log` 的 `elicitations`）。 */
export interface AcpPendingElicitationView {
  readonly pendingId: string;
  readonly protocol: "acp";
  readonly elicitation: StoredElicitation;
}

/**
 * 一个最近的回合（契约 §39.9，`…/log` 的 `turns`）。页面发 prompt 的那次 POST
 * 没拿到答复时，凭 `clientTurnId` 在这里认出 core 到底收没收到、结局是什么。
 */
export interface AcpTurnRecord {
  readonly turnId: string;
  readonly clientTurnId?: string;
  readonly state: "queued" | "running" | "ended";
  readonly stopReason?: string;
  readonly error?: { readonly code: string; readonly message: string };
}

/**
 * 活进程说过、镜像不记的那几样（契约 §49，`…/log` 的 `snapshot`）：页面重载后
 * 计划、用量、斜杠命令与标题照样画得出来。
 */
export interface AcpSessionSnapshot {
  readonly plan: readonly Record<string, unknown>[];
  readonly usage: {
    readonly used: number;
    readonly size: number;
    readonly cost?: { readonly amount: number; readonly currency: string };
  } | null;
  readonly availableCommands: readonly {
    readonly name: string;
    readonly description: string;
    /** `input.hint`（有才带）。 */
    readonly hint?: string;
  }[];
  readonly title: string | null;
}

/** 斜杠命令最多记这么多条：一家给几百条也不撑大 `…/log`。 */
const MAX_COMMANDS = 200;

/** 记多少个最近的回合：够页面对账断线那一会儿，不随会话变长。 */
const RECENT_TURNS = 32;

let permissionSeq = 0;

/** `<nodeId>-<epochMs>-acp-<n>`：过 `validPendingId`，全局唯一。 */
function pendingIdFor(nodeId: string): string {
  permissionSeq += 1;
  return `${nodeId}-${Date.now()}-acp-${permissionSeq}`;
}

export class AcpSession implements AcpSessionIdentity {
  readonly rowId: string;
  readonly generation: number;
  readonly nodeId: string;
  readonly workspaceId: string;
  readonly agentId: string;

  private readonly sink: AcpSessionSink;
  private readonly options: AcpSessionOptions;
  private host: AcpHostSession | undefined;
  /** 开会话之前到的更新：开完再按次序处理。 */
  private early: { update: AcpSessionUpdate; replay: boolean }[] = [];
  /** 恢复的会话在升级前留下的旧镜像：时间线为空时导入（B10）。 */
  private replayMirror: AcpMirror | undefined;
  /** pendingId → 挂起表里的 id。 */
  private readonly permissions = new Map<string, AcpPendingPermission>();
  private readonly byProcessId = new Map<string, string>();
  /** pendingId → 挂起表里的 elicitation 与存进审批行的那一份。 */
  private readonly elicitations = new Map<
    string,
    {
      readonly pending: AcpPendingElicitation;
      readonly stored: StoredElicitation;
    }
  >();
  private turns = 0;
  private readonly recent: AcpTurnRecord[] = [];
  private queue: Promise<void> = Promise.resolve();
  private running: string | undefined;
  private queued = 0;
  private closed = false;
  private modeState: AcpSessionModeState | null = null;
  /** 模式目录来自兼容表（host 的 `modesFromTable`）。 */
  private modesFromTable = false;
  private modelCatalog: AcpModelCatalog | null = null;
  /** 完整配置项（清洗过）与「模式以配置项给出」时的那一项 id（P2-4）。 */
  private configView: TimelineConfigOption[] = [];
  private modeConfigId: string | undefined;
  /** 这一回合里有没有收到 `usage_update`（没有才用 prompt 响应的 usage 补，P3-8）。 */
  private usageSeen = false;
  private plan: Record<string, unknown>[] = [];
  private usage: AcpSessionSnapshot["usage"] = null;
  private commands: AcpSessionSnapshot["availableCommands"] = [];
  private title: string | null = null;
  private readonly feed: AcpFeed | undefined;
  private readonly terminals: AcpTerminals | undefined;
  private readonly terminalLink: TerminalFeedLink;
  /** 状态 reducer 眼里此刻是不是 `working`：工具信号只在它变了才走 `apply`（L5）。 */
  private workingSignalled = false;
  private lastExecuteTitle: string | undefined;
  /** Armadra 自己 MCP 工具的调用来源与放行计数（#768，契约 §98）。 */
  private readonly ownTools = new OwnToolCalls();

  constructor(options: AcpSessionOptions) {
    this.options = options;
    this.rowId = options.rowId;
    this.generation = options.generation;
    this.nodeId = options.nodeId;
    this.workspaceId = options.workspaceId;
    this.agentId = options.agentId;
    this.sink = options.sink;
    this.feed = options.feed;
    if (options.terminal !== undefined) {
      const terminals = new AcpTerminals({
        roots: options.terminal.roots,
        ...(options.terminal.env === undefined
          ? {}
          : { env: options.terminal.env }),
        sessionId: () => this.host?.sessionId,
        // 回合在跑才开新终端：命令由 Agent 在人发起的回合里、过了审批才会下。
        authorize: () => !this.closed && this.running !== undefined,
        onChange: (snapshot) => {
          const update = this.terminalLink.updateFor(snapshot);
          if (update !== undefined) this.feed?.update(update, false);
        },
      });
      this.terminals = terminals;
    }
    // 客户端终端与 Agent 自己跑的命令（`_meta` 里的输出与退出）都在这里并进时间线。
    this.terminalLink = new TerminalFeedLink(
      (id) => this.terminals?.snapshot(id),
      (update) => this.feed?.update(update, false),
    );
    if (options.resumeSessionId !== undefined) {
      this.replayMirror = options.mirrorFor(options.resumeSessionId);
    }
  }

  /** 交给 `startAdapter` 的回调。 */
  callbacks(): AcpSessionCallbacks {
    return {
      onUpdate: (notification, meta) => this.onUpdate(notification, meta),
      onPermission: (pending) => this.onPermission(pending),
      onPermissionSettled: (pending, settlement) =>
        this.onPermissionSettled(pending, settlement),
      onElicitation: (pending) => this.onElicitation(pending),
      onElicitationSettled: (pending, settlement) =>
        this.onElicitationSettled(pending, settlement),
      ...(this.terminals === undefined
        ? {}
        : {
            onTerminal: (
              method: string,
              params: unknown,
              signal: AbortSignal,
            ) => this.terminals!.handle(method, params, signal),
          }),
      onExit: (exit) => this.onExit(exit),
    };
  }

  /**
   * 会话开好了：记下进程、镜像，说一句 `session` / `start`，再把开会话期间
   * 到的更新补上。
   */
  opened(host: AcpHostSession): void {
    this.host = host;
    this.modeState = host.modes;
    this.modesFromTable = host.modesFromTable === true;
    this.modelCatalog = host.models;
    this.configView = [...(host.configOptions ?? [])];
    this.modeConfigId = host.modeConfigId;
    const mirror = this.options.mirrorFor(host.sessionId);
    this.sink.signal({
      signal: "opened",
      sessionId: host.sessionId,
      transcriptPath: this.sink.transcriptPath?.(host.sessionId, mirror.path),
    });
    const early = this.early;
    this.early = [];
    for (const item of early) this.consume(item.update, item.replay);
    this.importLegacyMirror();
    this.publishCatalog();
    if (this.options.resumeSessionId !== undefined) {
      this.feed?.notice(host.resumed ? "resumed" : "not_resumed");
    }
    // Pi 不在已验证区间：每个新开的会话说一次（接回的会话时间线里已有）。
    if (host.pi?.verified === false && host.opened === "new") {
      this.feed?.notice(
        "pi_unverified",
        host.pi.version === null ? undefined : { version: host.pi.version },
      );
    }
    this.feed?.ready();
  }

  /** 模式、模型目录与提示能力进时间线头部（B10）；配置变了再调一次。 */
  private publishCatalog(): void {
    const models = this.models;
    this.feed?.catalog({
      modes: this.modeState,
      models: models && {
        currentModelId: models.currentModelId,
        availableModels: [...models.availableModels],
      },
      configOptions: this.configView.length > 0 ? this.configView : null,
      promptCapabilities: this.promptCapabilities,
    });
  }

  /**
   * 时间线为空而旧镜像有内容（升级前的会话、适配器又没有 `session/load`）：把镜像
   * 导入时间线。时间线已有内容或回放写过时 `importFrames` 什么都不做（B10）。
   */
  private importLegacyMirror(): void {
    const mirror = this.replayMirror;
    if (this.feed === undefined || mirror === undefined) return;
    if (this.feed.hadHistory || mirror.empty) return;
    try {
      this.feed.importFrames(mirrorFrames(mirror.read(0).entries));
    } catch (error) {
      this.sink.log?.("could not import the ACP mirror", {
        nodeId: this.nodeId,
        error: messageOf(error),
      });
    }
  }

  get acpSessionId(): string | undefined {
    return this.host?.sessionId;
  }

  get pid(): number | undefined {
    // 配对主机上的适配器：进程号是那台机器的，本机不能拿它发信号（`killAllSync`）。
    if (this.host?.process.remote === true) return undefined;
    return this.host?.process.pid;
  }

  get alive(): boolean {
    return this.host?.process.alive === true && !this.closed;
  }

  get resumed(): boolean {
    return this.host?.resumed === true;
  }

  /** 一个回合正在跑或排着。 */
  get busy(): boolean {
    return this.running !== undefined || this.queued > 0;
  }

  get modes(): AcpSessionModeState | null {
    return this.modeState;
  }

  /** 模型目录（`…/log` 的 `models`）；不给选时为 `null`。 */
  get models(): AcpModelState | null {
    return modelStateOf(this.modelCatalog);
  }

  /** `initialize` 里声明的 `promptCapabilities`（契约 §56）；会话没开好时为 `null`。 */
  get promptCapabilities(): PromptCapabilities | null {
    const capabilities = this.host?.capabilities;
    if (capabilities === undefined) return null;
    return {
      image: capabilities.images,
      embeddedContext: capabilities.embeddedContext,
    };
  }

  /** SSH 节点的会话（适配器不在这台机器上）。 */
  get remote(): boolean {
    return this.options.remote === true;
  }

  /** 时间线渲染出的最后几行（桥的 `capture`）。 */
  capture(lines: number): string {
    return this.feed?.capture(lines) ?? "";
  }

  /** 最近的回合，旧的在前（`…/log` 的 `turns`，契约 §39.9）。 */
  recentTurns(): AcpTurnRecord[] {
    return [...this.recent];
  }

  private record(turnId: string, next: Partial<AcpTurnRecord>): void {
    const index = this.recent.findIndex((turn) => turn.turnId === turnId);
    if (index < 0) return;
    this.recent[index] = { ...(this.recent[index] as AcpTurnRecord), ...next };
  }

  private clientTurnOf(turnId: string): string | undefined {
    return this.recent.find((turn) => turn.turnId === turnId)?.clientTurnId;
  }

  /** 计划、用量、斜杠命令与标题的此刻值（`…/log` 的 `snapshot`，契约 §49）。 */
  snapshot(): AcpSessionSnapshot {
    return {
      plan: [...this.plan],
      usage: this.usage,
      availableCommands: [...this.commands],
      title: this.title,
    };
  }

  /** 镜像不记的那几种 update：记下此刻值给 `snapshot`。 */
  private remember(update: AcpSessionUpdate): void {
    const body = update as unknown as Record<string, unknown>;
    switch (update.sessionUpdate as string) {
      case "plan":
        if (Array.isArray(body.entries)) {
          this.plan = body.entries.filter(
            (entry): entry is Record<string, unknown> =>
              typeof entry === "object" &&
              entry !== null &&
              typeof (entry as { content?: unknown }).content === "string",
          );
        }
        return;
      case "usage_update": {
        if (typeof body.used !== "number" || typeof body.size !== "number") {
          return;
        }
        const cost = body.cost as { amount?: unknown; currency?: unknown };
        this.usageSeen = true;
        this.usage = {
          used: body.used,
          size: body.size,
          ...(typeof cost?.amount === "number" &&
          typeof cost.currency === "string"
            ? { cost: { amount: cost.amount, currency: cost.currency } }
            : {}),
        };
        return;
      }
      case "available_commands_update":
        if (Array.isArray(body.availableCommands)) {
          this.commands = body.availableCommands
            .flatMap((item: unknown) => {
              const command = item as {
                name?: unknown;
                description?: unknown;
                input?: { hint?: unknown } | null;
              };
              const hint = command?.input?.hint;
              return typeof command?.name === "string" && command.name !== ""
                ? [
                    {
                      name: command.name,
                      description:
                        typeof command.description === "string"
                          ? command.description
                          : "",
                      ...(typeof hint === "string" && hint !== ""
                        ? { hint: hint.slice(0, 500) }
                        : {}),
                    },
                  ]
                : [];
            })
            .slice(0, MAX_COMMANDS);
        }
        return;
      case "session_info_update":
        if (typeof body.title === "string") {
          this.title = body.title === "" ? null : body.title;
        } else if (body.title === null) {
          this.title = null;
        }
        return;
      default:
        return;
    }
  }

  /** 挂起的审批（`…/log` 的 `pending`）。 */
  pending(): AcpPendingView[] {
    return [...this.permissions.entries()].map(([pendingId, pending]) => ({
      pendingId,
      protocol: "acp",
      toolCall: pending.toolCall,
      options: pending.options,
    }));
  }

  /** 挂起的 elicitation（`…/log` 的 `elicitations`）。 */
  pendingElicitations(): AcpPendingElicitationView[] {
    return [...this.elicitations.entries()].map(([pendingId, entry]) => ({
      pendingId,
      protocol: "acp",
      elicitation: entry.stored,
    }));
  }

  /* --------------------------------- 回合 --------------------------------- */

  /**
   * 一条 prompt。排进队列，答回合 id；回合的结局经 `acp.turn` 说。适配器已经
   * 不在了就当场拒绝。`clientTurnId` 是页面给这一轮起的 id（§39.9），随回合
   * 记下、随 `acp.turn` 带回；去重在路由那一层。
   */
  prompt(
    text: string,
    clientTurnId?: string,
    attachments?: AttachmentBlocks,
  ): string {
    if (!this.alive) {
      throw new AcpError("acp_exited", "the ACP agent is not running");
    }
    this.turns += 1;
    const turnId = `${this.generation}-${this.turns}`;
    this.recent.push({
      turnId,
      ...(clientTurnId === undefined ? {} : { clientTurnId }),
      state: "queued",
    });
    if (this.recent.length > RECENT_TURNS) this.recent.shift();
    this.queued += 1;
    this.queue = this.queue.then(async () => {
      this.queued -= 1;
      await this.runTurn(turnId, text, attachments);
    });
    return turnId;
  }

  private async runTurn(
    turnId: string,
    text: string,
    attachments?: AttachmentBlocks,
  ): Promise<void> {
    const host = this.host;
    if (host === undefined || !this.alive) {
      this.endTurn(turnId, {
        error: { code: "acp_exited", message: "the ACP agent is not running" },
      });
      return;
    }
    this.running = turnId;
    this.record(turnId, { state: "running" });
    // 附件只记链接（契约 §56）：图片与文件正文不进时间线。
    const links = attachments?.links ?? [];
    this.feed?.beginTurn(turnId, {
      text,
      ...(links.length === 0
        ? {}
        : {
            attachments: links.map((link) => ({
              kind: "file" as const,
              name: link.name,
              uri: link.uri,
              ...(typeof (link as { mimeType?: unknown }).mimeType === "string"
                ? { mimeType: (link as { mimeType: string }).mimeType }
                : {}),
            })),
          }),
      ...(this.clientTurnOf(turnId) === undefined
        ? {}
        : { clientTurnId: this.clientTurnOf(turnId) as string }),
    });
    this.workingSignalled = true;
    this.lastExecuteTitle = undefined;
    this.usageSeen = false;
    this.sink.signal({ signal: "prompt", text });
    try {
      const result = await host.process.prompt(host.sessionId, [
        ...(text === "" ? [] : [{ type: "text" as const, text }]),
        ...(attachments?.blocks ?? []),
      ]);
      this.fillUsage(result);
      this.endTurn(turnId, { stopReason: result.stopReason });
    } catch (error) {
      const gone = !host.process.alive;
      this.endTurn(turnId, {
        error: gone
          ? { code: "acp_exited", message: "the ACP agent exited" }
          : { code: "acp_protocol", message: messageOf(error) },
        ...(gone ? {} : { limit: limitOf(this.agentId, error) }),
      });
    } finally {
      this.running = undefined;
    }
  }

  /**
   * `session/prompt` 响应里的 `usage`（unstable）：这一回合没有 `usage_update`、
   * 又已经知道窗口大小时，用它补头部的用量；窗口大小不明就什么都不做。
   *
   * 头部的「用量」是上下文占用。响应里常见的 `totalTokens` / `inputTokens` /
   * `outputTokens` 是**本回合**的消耗（一回合里多次调用模型会叠加），不是占用，
   * 一概不采信；只认明确给出累计或上下文的字段（`contextTokens`、`cumulativeTokens`）。
   */
  private fillUsage(result: unknown): void {
    const size = this.usage?.size;
    if (this.usageSeen || size === undefined || size <= 0) return;
    const raw = (result as { usage?: unknown } | null)?.usage;
    if (typeof raw !== "object" || raw === null) return;
    const usage = raw as Record<string, unknown>;
    const count = (value: unknown): number | undefined =>
      typeof value === "number" && Number.isFinite(value) && value >= 0
        ? Math.trunc(value)
        : undefined;
    const total = count(usage.contextTokens) ?? count(usage.cumulativeTokens);
    if (total === undefined) return;
    const update = {
      sessionUpdate: "usage_update",
      used: Math.min(total, size),
      size,
      ...(this.usage?.cost ? { cost: this.usage.cost } : {}),
    } as unknown as AcpSessionUpdate;
    this.remember(update);
    this.feed?.update(update, false);
  }

  private endTurn(
    turnId: string,
    end: {
      readonly stopReason?: string;
      readonly error?: { readonly code: string; readonly message: string };
      /** 这个错误是额度 / 限流 / 未登录吗（契约 §134）；不进时间线与 `acp.turn`。 */
      readonly limit?: LimitVerdict | undefined;
    },
  ): void {
    this.record(turnId, {
      state: "ended",
      ...(end.stopReason === undefined ? {} : { stopReason: end.stopReason }),
      ...(end.error === undefined ? {} : { error: end.error }),
    });
    const clientTurnId = this.clientTurnOf(turnId);
    this.workingSignalled = false;
    const approved = this.ownTools.takeTurnCounts();
    if (approved.turn > 0) {
      // 只记次数：工具名、参数与节点内容都不进日志。
      this.sink.log?.("ACP own MCP tools auto-approved", {
        count: approved.turn,
        total: approved.total,
      });
    }
    this.feed?.endTurn(end, this.usage);
    if (end.error === undefined) {
      this.sink.signal({ signal: "turn", stopReason: end.stopReason });
    } else if (end.error.code !== "acp_exited") {
      // 进程没了的那一种不在这里落 `done`：退出走终端域的退出通知
      // （`terminalGoneEvent`），与 PTY 死掉同一条路。
      this.sink.signal({
        signal: "turn",
        error: end.error.message,
        ...(end.limit === undefined ? {} : { limit: end.limit }),
      });
    }
    this.sink.publish({
      type: "acp.turn",
      sessionId: this.rowId,
      nodeId: this.nodeId,
      turnId,
      ...(clientTurnId === undefined ? {} : { clientTurnId }),
      ...(end.stopReason === undefined ? {} : { stopReason: end.stopReason }),
      ...(end.error === undefined ? {} : { error: end.error }),
    });
  }

  /** `session/cancel`：挂起的审批由客户端回 `cancelled`。 */
  async cancel(): Promise<void> {
    const host = this.host;
    if (host === undefined || !host.process.alive) return;
    // 上游 cancel 只让挂着的 wait_for_exit 返回，不会杀终端：这里收掉本会话还活着
    // 的终端，免得孤儿子进程一直占名额（#1045）。
    this.terminals?.terminateAll();
    await host.process.cancel(host.sessionId);
  }

  /** `session/set_mode`。模式不在这家的列表里答 `acp_mode_unavailable`。 */
  async setMode(modeId: string): Promise<void> {
    const host = this.host;
    if (host === undefined || !this.alive) {
      throw new AcpError("acp_exited", "the ACP agent is not running");
    }
    const modes = this.modeState;
    if (
      modes === null ||
      !modes.availableModes.some((mode) => mode.id === modeId)
    ) {
      throw new AcpError(
        "acp_mode_unavailable",
        `the agent has no mode ${modeId}`,
      );
    }
    if (this.modeConfigId === undefined) {
      await host.process.setMode(host.sessionId, modeId);
    } else {
      // 模式以配置项给出：走 `session/set_config_option`。
      await host.process.setConfigOption(
        host.sessionId,
        this.modeConfigId,
        modeId,
      );
      this.configView = withConfigValue(
        this.configView,
        this.modeConfigId,
        modeId,
      );
    }
    this.modeState = { ...modes, currentModeId: modeId };
    this.publishCatalog();
  }

  /**
   * 落模型（`session/set_config_option`）。目录里没有答 `acp_model_unavailable`，
   * 客户端没有这个能力答 `acp_model_unsupported`。
   */
  async setModel(modelId: string): Promise<void> {
    const host = this.host;
    if (host === undefined || !this.alive) {
      throw new AcpError("acp_exited", "the ACP agent is not running");
    }
    const catalog = this.modelCatalog;
    if (
      catalog === null ||
      !catalog.availableModels.some((model) => model.modelId === modelId)
    ) {
      throw new AcpError(
        "acp_model_unavailable",
        `the agent offers no model ${modelId}`,
      );
    }
    const answer = await host.process.setConfigOption(
      host.sessionId,
      catalog.configId,
      modelId,
    );
    this.modelCatalog = modelCatalogOf(answer) ?? {
      ...catalog,
      currentModelId: modelId,
    };
    this.configView = Array.isArray(answer)
      ? configViewOf(answer)
      : withConfigValue(this.configView, catalog.configId, modelId);
    this.syncModeFromConfig();
    this.publishCatalog();
  }

  /**
   * 落任意一个会话配置项（`session/set_config_option`：推理强度、其他 select 与
   * boolean）。项不在列表里、类型或值不合答 `acp_config_unavailable`；客户端没有
   * 这个能力答 `acp_model_unsupported`。答复带新列表就整份换上。
   */
  async setConfigOption(
    configId: string,
    value: string | boolean,
  ): Promise<void> {
    const host = this.host;
    if (host === undefined || !this.alive) {
      throw new AcpError("acp_exited", "the ACP agent is not running");
    }
    const problem = configValueProblem(this.configView, configId, value);
    if (problem !== null) throw new AcpError("acp_config_unavailable", problem);
    const answer = await host.process.setConfigOption(
      host.sessionId,
      configId,
      value,
    );
    this.adoptConfig(Array.isArray(answer) ? answer : undefined, {
      configId,
      value,
    });
  }

  /**
   * 配置项变了（改完的答复或 `config_option_update`）：整份换上，模型目录与以
   * 配置项给出的模式跟着；没有新列表时只改那一项的现值。
   */
  private adoptConfig(
    raw: unknown,
    changed?: { readonly configId: string; readonly value: string | boolean },
  ): void {
    const view = Array.isArray(raw) ? configViewOf(raw) : null;
    this.configView =
      view ??
      (changed
        ? withConfigValue(this.configView, changed.configId, changed.value)
        : this.configView);
    if (this.modelCatalog !== null) {
      const next = modelCatalogOf(raw);
      if (next !== null) this.modelCatalog = next;
      else if (changed?.configId === this.modelCatalog.configId) {
        this.modelCatalog = {
          ...this.modelCatalog,
          currentModelId: String(changed.value),
        };
      }
    }
    this.syncModeFromConfig();
    this.publishCatalog();
  }

  /** 模式以配置项给出时，模式现值跟配置项现值。 */
  private syncModeFromConfig(): void {
    if (this.modeConfigId === undefined || this.modeState === null) return;
    const option = this.configView.find(
      (entry) => entry.id === this.modeConfigId,
    );
    const modeId = option?.currentValue;
    if (
      typeof modeId === "string" &&
      modeId !== this.modeState.currentModeId &&
      this.modeState.availableModes.some((mode) => mode.id === modeId)
    ) {
      this.modeState = { ...this.modeState, currentModeId: modeId };
    }
  }

  /**
   * 答一条挂起的 elicitation（内容已由审批层按 schema 校验）。不认识或已经
   * 结束的答 `false`。
   */
  answerElicitation(pendingId: string, result: AcpElicitationResult): boolean {
    const entry = this.elicitations.get(pendingId);
    const host = this.host;
    if (entry === undefined || host === undefined) return false;
    return host.process.answerElicitation(entry.pending.id, result);
  }

  /**
   * 答一条挂起的审批。`optionId` 必须是 Agent 给的选项之一；`null` = 回
   * `cancelled`。不认识或已经结束的答 `false`。
   */
  answer(pendingId: string, optionId: string | null): boolean {
    const pending = this.permissions.get(pendingId);
    const host = this.host;
    if (pending === undefined || host === undefined) return false;
    return host.process.answerPermission(pending.id, optionId);
  }

  /** 这条审批归不归这个会话管。 */
  owns(pendingId: string): boolean {
    return this.permissions.has(pendingId) || this.elicitations.has(pendingId);
  }

  /**
   * 结束：回合里先 `session/cancel`，再收掉进程（及其子树）。挂起的审批在
   * 进程退出时由客户端一律回 `cancelled`。
   */
  async terminate(): Promise<void> {
    this.closed = true;
    this.terminalLink.dispose();
    const host = this.host;
    if (host === undefined) {
      await this.terminals?.dispose();
      return;
    }
    if (this.running !== undefined) {
      await host.process.cancel(host.sessionId).catch(() => undefined);
    }
    // Agent 声明了 `session/close` 就先让它自己收尾（尽力而为，有短时限）。
    await host.process.closeSession(host.sessionId).catch(() => undefined);
    await host.process.terminate();
    await this.terminals?.dispose();
  }

  /* -------------------------------- 回调 --------------------------------- */

  private onUpdate(
    notification: AcpSessionNotification,
    meta: AcpUpdateMeta,
  ): void {
    if (this.host === undefined) {
      this.early.push({ update: notification.update, replay: meta.replay });
      return;
    }
    if (notification.sessionId !== this.host.sessionId) return;
    this.consume(notification.update, meta.replay);
  }

  private consume(update: AcpSessionUpdate, replay: boolean): void {
    if (replay) {
      // 回放只进时间线（时间线已有内容时由写入侧忽略）；不进状态。
      this.feed?.update(update, true);
      return;
    }
    this.remember(update);
    this.ownTools.record(update);
    if (update.sessionUpdate === "current_mode_update") {
      const modeId = (update as { currentModeId?: unknown }).currentModeId;
      const outside =
        this.modesFromTable &&
        this.modeState !== null &&
        !this.modeState.availableModes.some((mode) => mode.id === modeId);
      if (typeof modeId === "string" && this.modeState !== null && outside) {
        // 目录来自兼容表、而 agent 切到了表外的 id（grok 的 `agent`、`ask` 是 agent
        // 角色，不是权限模式）：现在是哪个权限模式不知道了。不保留旧值——界面写
        // `plan` 而实际已经不在 plan 里，比「未知」更糟。置为空串（未知），并推一次
        // 目录让界面跟上。
        this.modeState = { ...this.modeState, currentModeId: "" };
        this.publishCatalog();
      } else if (typeof modeId === "string" && this.modeState !== null) {
        this.modeState = { ...this.modeState, currentModeId: modeId };
        if (this.modeConfigId !== undefined) {
          this.configView = withConfigValue(
            this.configView,
            this.modeConfigId,
            modeId,
          );
        }
      }
    }
    if (
      (update.sessionUpdate as string) === "config_option_update" &&
      (this.modelCatalog !== null || this.configView.length > 0)
    ) {
      // 只在已经有目录 / 配置项时跟：没有 `configOptions` 能力就没有改的路，跟了
      // 也只是画一个改不了的 Select。
      const raw = configOptionsOf(update);
      if (Array.isArray(raw)) {
        this.configView = configViewOf(raw);
        const next = modelCatalogOf(raw);
        if (next !== null && this.modelCatalog !== null) {
          this.modelCatalog = next;
        }
        // 头部由随后的帧经 reducer 更新（模型变更提示也在那里写），这里不重发。
        this.syncModeFromConfig();
      }
    }
    // 时间线拿到的是补了终端输出的那一份。
    this.feed?.update(this.terminalLink.decorate(update), false);
    if (
      update.sessionUpdate === "tool_call" ||
      update.sessionUpdate === "tool_call_update"
    ) {
      // 工具调用不改状态（仍是 working），只在回合里续上「还活着」；回合外到
      // 的迟到更新（取消之后的最后几条）不把 done 掀回 working。已经是 working
      // 且 `lastMessage` 不会变时不走 `apply`（L5）：工具粒度的变化只更新活动。
      if (this.running !== undefined) {
        const body = update as { title?: unknown; kind?: unknown };
        const title = typeof body.title === "string" ? body.title : undefined;
        const toolKind = typeof body.kind === "string" ? body.kind : undefined;
        const executeTitle =
          toolKind === "execute" && title !== undefined ? title : undefined;
        const changed =
          executeTitle !== undefined && executeTitle !== this.lastExecuteTitle;
        if (!this.workingSignalled || changed) {
          if (executeTitle !== undefined) this.lastExecuteTitle = executeTitle;
          this.workingSignalled = true;
          this.sink.signal({ signal: "tool", title, toolKind });
        }
      }
    }
  }

  private onPermission(pending: AcpPendingPermission): void {
    if (this.autoApproveOwnTool(pending)) return;
    const pendingId = pendingIdFor(this.nodeId);
    this.permissions.set(pendingId, pending);
    this.byProcessId.set(pending.id, pendingId);
    this.workingSignalled = false;
    // 计划审批：core 自己写的卡片种类，状态帧（`pendingCard`）与审批记录
    // （`request.card`，答复时要求显式 `optionId`）都带上。
    if (pending.card !== undefined) notePendingCard(pendingId, pending.card);
    this.feed?.permission(pendingId, pending);
    this.sink.signal(
      { signal: "permission", pendingId },
      {
        protocol: "acp",
        toolCall: pending.toolCall,
        options: pending.options,
        ...(pending.card === undefined ? {} : { card: pending.card }),
      },
    );
  }

  /**
   * Armadra 自己的 MCP 工具（契约 §98）：按来源认出来、有 `allow_once` 就当场
   * 答掉，不进审批表、不上时间线、状态不离开 working。别的一律交给人。
   */
  private autoApproveOwnTool(pending: AcpPendingPermission): boolean {
    const host = this.host;
    if (host === undefined) return false;
    // 扩展请求（计划审批）永远交给人：它的卡片是 core 自己挂的，不是 Agent 的工具调用，
    // 同一个 `toolCallId` 先到过自家工具的 `tool_call` 也不行。
    if (pending.origin === "ext") return false;
    if (pending.sessionId !== "" && pending.sessionId !== host.sessionId) {
      return false;
    }
    const optionId = this.ownTools.decide(pending.toolCall, pending.options);
    if (optionId === undefined) return false;
    if (!host.process.answerPermission(pending.id, optionId)) return false;
    this.ownTools.noteApproved();
    return true;
  }

  private onPermissionSettled(
    pending: AcpPendingPermission,
    settlement: AcpPermissionSettlement,
  ): void {
    const pendingId = this.byProcessId.get(pending.id);
    if (pendingId === undefined) return;
    this.byProcessId.delete(pending.id);
    this.permissions.delete(pendingId);
    forgetPendingCard(pendingId);
    this.feed?.permissionSettled(pendingId, pending, settlement);
    if (settlement.by === "cancelled") this.sink.cancelled(pendingId);
    // 答了（或被取消了）：回合还在就回到 working，直到它的 stopReason。
    if (this.running !== undefined && this.host?.process.alive === true) {
      this.workingSignalled = true;
      this.sink.signal({ signal: "permissionSettled" });
    }
  }

  private onElicitation(pending: AcpPendingElicitation): void {
    // 一个进程一个会话：没带 sessionId 的也是这个会话的。
    if (
      pending.sessionId !== "" &&
      this.host !== undefined &&
      pending.sessionId !== this.host.sessionId
    ) {
      // 不是这个会话的：不展示，但也不能让 Agent 一直等，答 `cancel`。
      this.host.process.answerElicitation(pending.id, { action: "cancel" });
      return;
    }
    const pendingId = pendingIdFor(this.nodeId);
    const stored = storedElicitation(pending.request);
    this.elicitations.set(pendingId, { pending, stored });
    this.byProcessId.set(pending.id, pendingId);
    this.workingSignalled = false;
    this.feed?.elicitation(pendingId, pending);
    this.sink.signal(
      { signal: "elicitation", pendingId },
      { protocol: "acp", elicitation: stored },
    );
  }

  private onElicitationSettled(
    pending: AcpPendingElicitation,
    settlement: AcpElicitationSettlement,
  ): void {
    const pendingId = this.byProcessId.get(pending.id);
    if (pendingId === undefined) return;
    this.byProcessId.delete(pending.id);
    this.elicitations.delete(pendingId);
    this.feed?.elicitationSettled(pendingId, settlement);
    // 没有人答的（取消、带外完成）审批行由这里收掉；人答的由审批层记。
    if (settlement.by !== "answer") this.sink.cancelled(pendingId);
    if (this.running !== undefined && this.host?.process.alive === true) {
      this.workingSignalled = true;
      this.sink.signal({ signal: "permissionSettled" });
    }
  }

  private onExit(exit: AcpExit): void {
    this.closed = true;
    this.terminalLink.dispose();
    // Agent 没了：它起的终端子进程按 pid 一并收掉（不留孤儿）。
    void this.terminals?.dispose();
    // 我们要它退的（休眠、切换驱动、结束）由发起方写提示；自己没的才是退出。
    if (!exit.requested) {
      this.feed?.exited(exit.code === null ? {} : { code: exit.code });
    }
    this.options.onExit?.(exit);
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * `session/prompt` 的 JSON-RPC 错误是不是额度 / 限流 / 未登录（契约 §134）：保留
 * `code` 与 `data` 里的 HTTP 状态交给 `classifyLimit`，原文只留第一行供特征匹配，
 * 不进任何持久化。
 */
export function limitOf(
  agentId: string,
  error: unknown,
): LimitVerdict | undefined {
  const rpc = error as { code?: unknown; data?: unknown } | null;
  const code = typeof rpc?.code === "number" ? rpc.code : undefined;
  const data =
    typeof rpc?.data === "object" && rpc.data !== null
      ? (rpc.data as Record<string, unknown>)
      : undefined;
  const status = [data?.status, data?.statusCode, data?.httpStatus].find(
    (value): value is number => typeof value === "number",
  );
  return classifyLimit({
    agentId,
    rpcCode: code,
    status,
    text: messageOf(error),
  });
}
