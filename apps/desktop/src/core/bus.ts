/**
 * The in-process event bus, and the shape a WebSocket broadcast takes.
 *
 * Every domain publishes here and nothing publishes anywhere else. That is the
 * whole point of the merge: the Rust Runtime fanned events out through an
 * `EventHub` and the Go Host through a durable `eventstream` with an outbox
 * table, because a business write and its event were in two processes. In one
 * process a subscriber is a function call away, and the outbox becomes a
 * question only about *reconnecting* clients — which is R1's problem, not this
 * one.
 *
 * R0 defines one event, `runtime.hello`, so the transport can be proven before
 * a domain exists to fill it. The 21 `WorkspaceEvent` type strings are
 * contractual and arrive verbatim in R1 (contract §5).
 */

/**
 * A payload this bus carries but does not read.
 *
 * Six of the 21 workspace events are large records owned by domains that land
 * in R4 and R5 — a resource sample, five browser records, two language ones.
 * Spelling their fields out here would put a second definition of each beside
 * the one its own domain will bring, and the two would drift. What the event
 * stream actually needs from them is that they are JSON objects, and that is
 * what this says.
 */
export type OpaquePayload = Readonly<Record<string, unknown>>;

/**
 * The workspace events, by their `type` string: the 21 contractual ones
 * (contract §5, last paragraph: "21 个 `WorkspaceEvent` 的 `type` 字符串逐字
 * 不变" — a rename is the break, an addition is not), plus `node.created`,
 * which a control verb publishes beside `board.changed` when it adds a node,
 * and `canvas.presence`, the in-memory who-is-watching frame (core JSON §9).
 *
 * The value of each entry is the event's **own fields**, not a wrapper. The
 * Rust enum is `#[serde(tag = "type")]` — internally tagged — so a frame on the
 * wire is `{"type":"board.changed","boardId":…,"updatedAt":…}` with the fields
 * beside the tag, never nested under a `payload` key. `workspaceEventSchema` in
 * `packages/shared` is a `discriminatedUnion` over exactly that shape, and
 * `apps/web/src/api/events.ts` parses every frame through it before dispatching.
 *
 * An optional field here is one the Rust side marks
 * `skip_serializing_if = "Option::is_none"`: the key is **absent**, not null.
 * `terminal.exit` and `file.changed` differ on this deliberately — a removal
 * keeps `sha256` / `size` / `mtime` and nulls them, so a client never has to
 * tell "absent" from "gone".
 */
export interface WorkspaceEventPayloads {
  "agent.context": {
    readonly nodeId: string;
    readonly sessionId: string;
    readonly generation: number;
  };
  "agent.status": { readonly status: OpaquePayload };
  "agent.subagent": { readonly event: OpaquePayload };
  "agent.approval": {
    readonly nodeId: string;
    readonly pendingId: string;
    readonly request: unknown;
  };
  "agent.delivery": {
    readonly traceId: string;
    readonly sourceNodeId: string | null;
    readonly sourceKind?: "controller";
    readonly controllerId?: string;
    readonly runId?: string;
    readonly taskId?: string;
    readonly targetNodeId: string;
    readonly outcome: string;
    /**
     * `outcome === "refused"` 时的稳定码（`LOOP_DETECTED` 之类）。页面按它取
     * 文案并决定要不要在顶部说一句（设计 `agent-delivery.md` §10）。
     */
    readonly code?: string;
  };
  "terminal.exit": {
    readonly sessionId: string;
    readonly nodeId?: string;
    readonly exitCode?: number;
  };
  /**
   * 终端的驱动权换手了（`agent-delivery.md` §6）。
   *
   * 与 `browser.lease` 同形状：节点头的徽标从这里同步，而不是各自根据「我刚才
   * 敲过」推断谁在驱动。人按一个键就抢占，停手十秒自然到期，两次都是一帧。
   */
  "terminal.lease": {
    readonly sessionId: string;
    readonly nodeId?: string;
    readonly lease: OpaquePayload;
  };
  /**
   * Eco 休眠的状态变了（终端宿主设计 §7.2）：`hibernated` 是进程已经确认结束，
   * `resuming` 是正在用 CLI 的 resume 接回来，`running` 是接回来了，`failed`
   * 是没接回来、要人处理。节点头的「休眠中」从这里翻，不靠页面自己猜。
   */
  "terminal.hibernation": {
    readonly sessionId: string;
    readonly nodeId: string;
    readonly state: "hibernated" | "resuming" | "running" | "failed";
    readonly reason?: string;
  };
  /**
   * 终端程序自报的状态变了（契约 §53：OSC 7501 / OSC 9;4）。`status` 缺席是
   * 这个终端不再有记录。只在内存里，不进 outbox（`events/stream.ts`）：重连
   * 的页面从会话列表的 `programStatus` 补。
   */
  "terminal.program": {
    readonly sessionId: string;
    readonly nodeId?: string;
    readonly status?: OpaquePayload;
  };
  /**
   * 会话时间线的一帧增量与活动变化（契约 §82）。短时事件，不进 outbox
   * （`events/stream.ts`）：缺口由页面按 `timeline.sync` 补，活动从会话列表补。
   * 形状是共享层的 `timelineDeltaSchema` / `timelineActivityEventSchema`。
   */
  "timeline.delta": {
    readonly timelineId: string;
    readonly nodeId: string;
    readonly from: number;
    readonly to: number;
    readonly ops: readonly OpaquePayload[];
  };
  "timeline.activity": {
    readonly timelineId: string;
    readonly nodeId: string;
    readonly activity: OpaquePayload;
  };
  "board.changed": { readonly boardId: string; readonly updatedAt: string };
  /**
   * 谁在看这块画布、谁持有写租约（契约 §9.4）。有人来、有人走、租约换手时
   * 各一帧；普通的续期心跳不发。不进 outbox（`events/stream.ts`）。
   */
  "canvas.presence": {
    readonly boardId: string;
    readonly clients: readonly {
      readonly clientId: string;
      readonly deviceName: string;
      readonly lastSeenAt: string;
    }[];
    readonly lease: {
      readonly clientId: string;
      readonly deviceName: string;
      readonly acquiredAt: string;
    } | null;
  };
  /**
   * A control verb added a node to a board on behalf of `originNodeId`.
   *
   * `board.changed` already says the board moved on, and it is what makes the
   * clients re-read it; this one says *what appeared and who asked for it*, so
   * a page that is looking at that board can take the person to the new node
   * the same way it does when they add one from the menu. A page that has the
   * board closed, or is in the background, ignores it.
   */
  "node.created": {
    readonly boardId: string;
    readonly nodeId: string;
    readonly nodeType: string;
    readonly originNodeId: string;
  };
  /**
   * `ssh` is asking for a password or a key passphrase and there is no TTY to
   * ask on. Broadcast rather than answered: the secret belongs to a person, and
   * the prompt text is already redacted by the time it reaches this event.
   */
  "ssh.prompt": { readonly prompt: OpaquePayload };
  /**
   * The workspace itself changed in a way that invalidates everything the
   * client is holding about it — today only an execution-host switch. Carries
   * no other field on purpose: a partial patch is exactly what must not happen
   * here.
   */
  "workspace.updated": { readonly workspaceId: string };
  /** A control verb waiting for a human; the verb gives up after 130 s. */
  "control.confirm": {
    readonly requestId: string;
    readonly verb: string;
    readonly nodeId: string;
    readonly summary: string;
  };
  /**
   * A host / session resource sample. Only published while somebody holds a
   * subscription for this workspace, so a closed panel produces no traffic and
   * no sampling.
   */
  "resource.sample": { readonly snapshot: OpaquePayload };
  "browser.session": { readonly session: OpaquePayload };
  "browser.download": { readonly download: OpaquePayload };
  "browser.lease": {
    readonly sessionId: string;
    readonly lease: OpaquePayload;
  };
  "browser.tabs": { readonly sessionId: string; readonly tabs: OpaquePayload };
  /** Absent `dialog` means the dialog has been answered or has timed out. */
  "browser.dialog": {
    readonly sessionId: string;
    readonly dialog?: OpaquePayload;
  };
  "browser.fileChooser": {
    readonly sessionId: string;
    readonly chooser?: OpaquePayload;
  };
  /**
   * One line of "who did what" for the node header. The activity record is
   * `#[serde(flatten)]`ed into the frame, so its own keys sit beside `type`
   * rather than under an `activity` key.
   */
  "browser.activity": OpaquePayload;
  "language.session": {
    readonly workspaceId: string;
    readonly sessionId: string;
    readonly serverId: string;
    readonly generation: number;
    readonly state: string;
    readonly reason?: string;
    readonly restartCount: number;
    readonly progress?: OpaquePayload;
  };
  "language.server": {
    readonly workspaceId: string;
    readonly executionHostId: string;
    readonly server: OpaquePayload;
    readonly stderrTail?: string;
  };
  "file.changed": {
    readonly workspaceId: string;
    readonly path: string;
    readonly kind: "modified" | "removed" | "replaced";
    readonly sha256: string | null;
    readonly size: number | null;
    readonly mtime: string | null;
  };
  /**
   * 工作流（契约 §15.4）：草案出现或换了状态、一次运行或它的某一步换了状态、
   * 一个关卡开始等人或被答复。页面据此重读 `/api/workflows/*`，帧里不带正文。
   */
  "workflow.draft": {
    readonly draftId: string;
    readonly boardId: string;
    readonly status: string;
  };
  "workflow.run": {
    readonly runId: string;
    readonly boardId: string;
    readonly status: string;
    readonly stepId?: string;
    readonly stepStatus?: string;
    /** 该步骤当前第几轮（被退回重做一次 +1）。 */
    readonly round?: number;
  };
  "workflow.gate": {
    readonly runId: string;
    readonly boardId: string;
    readonly stepId: string;
    readonly label: string;
    readonly state: "waiting" | "approved" | "rejected" | "cancelled";
    /** 运行的 Frame：推送的深链打开它（契约 §15.4）。 */
    readonly nodeId?: string;
    /** `collect` 升级成关卡的原因（`verifyFailed` / `verdictMissing`）。 */
    readonly reason?: string;
  };
  /**
   * 协调者分派出去的一个任务换了状态（契约 §15.4、§15.7）：起任务、换绑、结束、
   * 重试各一帧。分派抽屉据此重读 `/api/workflows/tasks`，帧里不带正文。
   */
  "workflow.task": {
    readonly taskId: string;
    readonly boardId: string;
    readonly coordinatorNodeId: string;
    readonly nodeId: string;
    readonly status: "running" | "done" | "failed" | "stopped";
  };
  /**
   * 协调者经 `canvas notify` 对人说了一句话（契约 §101）：页面据此重读任务行、推送
   * 规则据此对 `result` / `attention` 叫人。帧里不带 `--text`。
   */
  /**
   * 一个 Agent 节点的交付状态变了（栏或短语），或栏与短语没变而名下的 PR 细节变了
   * （`pullsChanged`，页面据此重读 `…/boards/{boardId}/delivery`）。不带 PR 正文。
   */
  "delivery.changed": {
    readonly boardId: string;
    readonly nodeId: string;
    readonly lane:
      "working" | "needsYou" | "inReview" | "readyToMerge" | "offBoard";
    readonly phrase: string;
    readonly pullsChanged?: boolean;
    /** 子任务计数（只有计数，子节点列表读路由）；没有子任务时缺省。 */
    readonly children?: {
      readonly total: number;
      readonly finished: number;
      readonly needsYou: number;
    };
  };
  /** 一次运行的汇合状态变了（契约 §138）；页面据此重读 `/api/workflows/integrations`。 */
  "workflow.integration": {
    readonly runId: string;
    readonly boardId: string;
    readonly status: "idle" | "merged" | "partial" | "conflicted";
    readonly headOid: string;
  };
  "workflow.reply": {
    readonly replyId: string;
    readonly taskId: string;
    readonly boardId: string;
    readonly coordinatorNodeId: string;
    /** 成员节点：推送的深链指向它。 */
    readonly nodeId: string;
    readonly purpose: "answer" | "result" | "attention";
  };
  /**
   * 协调者的来源里出了新候选、候选有了判定、复核或接单（契约 §104.4）：页面据此
   * 重读来源与候选。帧里不带标题与正文。
   */
  "workflow.intake": {
    readonly boardId: string;
    readonly coordinatorNodeId: string;
    readonly candidateId: string;
    readonly sourceId: string;
  };
  /*
   * ACP 驱动的会话（契约 §14.3）。`sessionId` 是 `terminal_sessions.id`；会话内容
   * 走 `timeline.*`（契约 §82），不在这里。
   */
  "acp.turn": {
    readonly sessionId: string;
    readonly nodeId: string;
    readonly turnId: string;
    /** 契约 §39.9：prompt 带了页面的回合 id 时原样带回。 */
    readonly clientTurnId?: string;
    readonly stopReason?: string;
    readonly error?: { readonly code: string; readonly message: string };
  };
  "acp.driver": {
    readonly nodeId: string;
    readonly driver: "terminal" | "acp";
    readonly sessionId: string;
    readonly resumed: boolean;
  };
  /** 起 ACP 会话的阶段（契约 §51）：每阶段开始时一次，`acp.driver` 之前。 */
  "acp.starting": {
    readonly nodeId: string;
    readonly phase: "spawn" | "initialize" | "session" | "configure";
    readonly at: string;
  };
  /*
   * 自动化计划（契约 §27，G5-00 只定义形状，G5-10 发）：到点起跑一次、一次
   * 运行失败、计划连续失败到要人处理。只带标识与稳定码，不带命令、参数与
   * 输出——推送正文按种类写死，深链指向 `nodeId`。
   */
  "schedule.fired": {
    readonly planId: string;
    readonly runId: string;
    readonly nodeId?: string;
  };
  "schedule.failed": {
    readonly planId: string;
    readonly runId: string;
    readonly nodeId?: string;
    readonly reasonCode: string;
  };
  "schedule.attention": {
    readonly planId: string;
    readonly nodeId?: string;
    readonly reasonCode: string;
  };
  /*
   * 一个会话的资源用量越过设置里的阈值（契约 §27，G5-10 发）。越线那一下发
   * 一次，回落之后再越线才再发；`metric` 今天只有 `memory`，单位是字节。
   */
  "resources.threshold": {
    readonly sessionId: string;
    readonly nodeId?: string;
    readonly metric: string;
    readonly value: number;
    readonly threshold: number;
  };
  /*
   * 一条评论变了（契约 §16.3）。不带正文：页面据此重新拉列表，推送域按
   * `mentions`（被提及的 principal，不含作者）叫人。
   */
  /**
   * 出站中继隧道换了状态（契约 §32）：设置页据此实时显示。发给每块正被人看着的
   * 画布（`events:read`），不进 outbox——续订的页面重新读一次
   * `identity.cloud.status` 就是当前那一份。
   */
  "cloud.tunnel": {
    readonly issuer: string;
    readonly state:
      | "disabled"
      | "connecting"
      | "authenticating"
      | "ready"
      | "draining"
      | "backoff";
  };
  /**
   * 经中继端到端通道来的新设备等主人核对校验码（契约 §77）。不进 outbox；校验码
   * 不在事件里。
   */
  "devices.pending": {
    readonly pendingId: string;
    readonly deviceId: string;
    readonly label: string;
    readonly platform: string;
  };
  /** 设备钥登记变了（契约 §77）；不进 outbox。 */
  "devices.changed": { readonly deviceId: string };
  /** 「连接手机」的二维码被兑换了（契约 §99.4）；只扇给 owner，不进 outbox。 */
  "connect.used": { readonly route: "direct" | "relay" };
  /** 一台设备经别的受信设备背书放行（契约 §88.7）；只带标识，不进 outbox。 */
  "devices.endorsed": {
    readonly deviceId: string;
    readonly principalId: string;
    readonly endorserDeviceId: string;
    readonly endorserPrincipalId: string;
  };
  /**
   * 一台执行主机的控制连接起落（契约 §144）；与工作空间无关，不进 outbox。
   * `outdated` 是握手时判的「过旧」。
   */
  "host.status": {
    readonly hostId: string;
    readonly online: boolean;
    readonly outdated: boolean;
  };
  "board.comment": {
    readonly boardId: string;
    readonly action:
      "created" | "updated" | "resolved" | "reopened" | "deleted";
    readonly comment: {
      readonly id: string;
      readonly parentId: string | null;
      readonly anchorKind: "node" | "item" | "point";
      readonly anchorId?: string;
    };
    readonly mentions: readonly string[];
  };
}

export type WorkspaceEventType = keyof WorkspaceEventPayloads;

/** One frame of `WS /api/workspaces/{id}/events`, tag and fields together. */
export type WorkspaceEvent = {
  [Type in WorkspaceEventType]: { readonly type: Type } & Omit<
    WorkspaceEventPayloads[Type],
    "type"
  >;
}[WorkspaceEventType];

/**
 * Every `type` string, in the order the pre-merge implementation declares its
 * variants. Exported so a test can assert the set rather than trusting that
 * nobody renamed one while moving code around.
 */
export const WORKSPACE_EVENT_TYPES = [
  "agent.context",
  "agent.status",
  "agent.subagent",
  "agent.approval",
  "agent.delivery",
  "terminal.exit",
  "terminal.lease",
  "terminal.hibernation",
  "terminal.program",
  "board.changed",
  "canvas.presence",
  "node.created",
  "ssh.prompt",
  "workspace.updated",
  "control.confirm",
  "resource.sample",
  "browser.session",
  "browser.download",
  "browser.lease",
  "browser.tabs",
  "browser.dialog",
  "browser.fileChooser",
  "browser.activity",
  "language.session",
  "language.server",
  "file.changed",
  "workflow.draft",
  "workflow.run",
  "workflow.gate",
  "workflow.task",
  "workflow.reply",
  "workflow.integration",
  "delivery.changed",
  "workflow.intake",
  "schedule.fired",
  "schedule.failed",
  "schedule.attention",
  "resources.threshold",
  "cloud.tunnel",
  "devices.pending",
  "devices.changed",
  "devices.endorsed",
  "connect.used",
  "host.status",
] as const satisfies readonly WorkspaceEventType[];

export interface CoreEvents {
  "run.report": { readonly nodeId: string; readonly seq: number };
  /**
   * Emitted once per run, right after the listeners are published. It carries
   * the instance id so a subscriber that attached to the wrong core can tell.
   */
  "runtime.hello": { readonly instanceId: string; readonly version: string };
  /**
   * One workspace event, on its way to whoever is watching that workspace.
   *
   * Every domain emits this and nothing else: the fan-out by `workspaceId`, the
   * per-connection queue and the WebSocket writing all live in `core/events`,
   * so a domain that saved a board does not have to know whether anybody is
   * listening — or care that one of the listeners is slow. The Rust Runtime
   * split the same way (`EventHub::publish` returns a count nobody checks); the
   * difference is only that there is no longer a second process on the far side
   * of it.
   */
  "workspace.event": {
    readonly workspaceId: string;
    readonly event: WorkspaceEvent;
    /** Core-internal: already committed with its business write. */
    readonly persistedSequence?: number;
  };
  /**
   * One round of a canvas runner ended: the coordinator `nodeId` reported
   * `runner_done` for its task `taskId` on `/hook/ama` (contract §15.5).
   * Core-internal, never sent to a client: `workflow/task-watch.ts` stops
   * holding the task for that coordinator's `wait` and looks at it at once.
   */
  "runner.done": {
    readonly workspaceId: string;
    readonly nodeId: string;
    readonly taskId: string;
    readonly round: number;
    readonly status: string;
  };
  /**
   * A workspace is about to be removed — its row and everything cascading off
   * it still exist. Core-internal: a domain that keeps something outside the
   * database for the workspace (the forge domain's tokens in the secret store)
   * reads what it must clean up here, and does so once `workspace.grants` with
   * `permissions: null` says the removal went through.
   */
  "workspace.removing": { readonly workspaceId: string };
  /**
   * A workspace was archived (契约 §89): its row and records stay, but nothing
   * should keep running for it — the terminal domain ends its live sessions.
   * `workspace.grants` with `permissions: null` follows, as for a removal.
   */
  "workspace.archived": { readonly workspaceId: string };
  /**
   * A workspace's grants changed, or the workspace is gone — removed or
   * archived (`permissions: null`). Core-internal, never sent to a client: it
   * is how a domain that started something under the old grants — a language
   * server needs `execute` — hears that it has to stop now rather than at the
   * next idle sweep.
   */
  "workspace.grants": {
    readonly workspaceId: string;
    readonly permissions: {
      readonly read: boolean;
      readonly write: boolean;
      readonly execute: boolean;
    } | null;
    /**
     * 只在工作空间换了执行主机或根目录时出现，是新的执行主机（本机为空串）。
     * 授权没变也要说：按旧根起的进程——语言服务器——看的已经不是这个工作空间了。
     */
    readonly executionHostId?: string;
  };
}

export type EventName = keyof CoreEvents;

export type Subscriber<Name extends EventName> = (
  payload: CoreEvents[Name],
) => void;

/** What a subscriber sends back over the wire. camelCase, like everything else. */
export interface BusFrame<Name extends EventName = EventName> {
  readonly type: Name;
  readonly payload: CoreEvents[Name];
}

export class EventBus {
  private readonly subscribers = new Map<EventName, Set<Subscriber<never>>>();

  /** Returns the unsubscribe function; calling it twice is harmless. */
  on<Name extends EventName>(
    name: Name,
    subscriber: Subscriber<Name>,
  ): () => void {
    const existing = this.subscribers.get(name) ?? new Set();
    existing.add(subscriber as Subscriber<never>);
    this.subscribers.set(name, existing);
    return () => {
      existing.delete(subscriber as Subscriber<never>);
    };
  }

  /**
   * One subscriber that throws must not stop the others, and must not take the
   * publisher's write down with it: a board that saved is saved whether or not
   * a WebSocket client could be told about it.
   */
  emit<Name extends EventName>(
    name: Name,
    payload: CoreEvents[Name],
    onError: (error: unknown) => void = () => {},
  ): void {
    for (const subscriber of this.subscribers.get(name) ?? []) {
      try {
        (subscriber as Subscriber<Name>)(payload);
      } catch (error) {
        onError(error);
      }
    }
  }

  frame<Name extends EventName>(
    name: Name,
    payload: CoreEvents[Name],
  ): BusFrame<Name> {
    return { type: name, payload };
  }

  subscriberCount(name: EventName): number {
    return this.subscribers.get(name)?.size ?? 0;
  }
}
