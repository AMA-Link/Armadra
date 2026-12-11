import { z } from "zod";

import { jsonValueSchema } from "../contract/json.js";
import {
  agentEventSchema,
  agentStatusSchema,
  timelineActivityEventSchema,
  timelineDeltaSchema,
} from "../domain/index.js";

import {
  browserActivitySchema,
  browserDialogSchema,
  browserDownloadSchema,
  browserFileChooserSchema,
  browserLeaseSchema,
  browserSessionSchema,
  browserTabListSchema,
} from "./browser.js";
import {
  acpDriverEventSchema,
  acpStartingEventSchema,
  acpTurnEventSchema,
} from "./acp.js";
import { boardPresenceSchema } from "./boards.js";
import { driveLeaseSchema } from "./drive.js";
import { fileChangeKindSchema } from "./files.js";
import {
  languageServerEventSchema,
  languageSessionEventSchema,
} from "./language.js";
import { boardCommentEventSchema } from "./realtime.js";
import { resourceSnapshotSchema } from "./resources.js";
import { sshPromptSchema } from "./ssh.js";
import { programStatusSchema } from "./terminals.js";
import {
  workflowDraftEventSchema,
  workflowGateEventSchema,
  workflowTaskEventSchema,
  workflowIntakeEventSchema,
  workflowIntegrationEventSchema,
  workflowReplyEventSchema,
  workflowRunEventSchema,
} from "./workflows.js";
import { deliveryChangedEventSchema } from "./delivery.js";
import { lazySchema } from "../lazy-schema.js";

/**
 * `agent.approval` 的 `request`：core 的审批行（`core/agent/approvals.ts` 的
 * `AgentApproval`，hook 面记的那份在 `core/hook/store.ts`，没答的字段缺席而不是
 * `null`）。新请求时没有 `answer`；答复与撤回复用同一个事件，带
 * `resolved: true`、`decision`、`route`（ACP 的 elicitation 再带 `elicitation`）。
 * 里面的 `request` 才是 CLI 或 ACP 适配器的原话（hook 载荷、权限请求），按原样
 * 的 JSON 透传（库里那一行解析不了时是 `null` 或原样的字符串）。
 */
export const agentApprovalRecordSchema = lazySchema(() =>
  z
    .object({
      id: z.string(),
      nodeId: z.string(),
      workspaceId: z.string(),
      request: jsonValueSchema,
      answer: z.string().nullish(),
      answeredBy: z.string().nullish(),
      createdAt: z.string(),
      answeredAt: z.string().nullish(),
      /** 答复的 CAS 修订号；hook 面记的审批行（`core/hook/store.ts`）没有它。 */
      revision: z.number().optional(),
      resolved: z.literal(true).optional(),
      decision: z.string().optional(),
      route: z.string().optional(),
      elicitation: z.object({ action: z.string() }).optional(),
    })
    .catchall(jsonValueSchema),
);

export type AgentApprovalRecord = z.infer<typeof agentApprovalRecordSchema>;

/** `WS /api/workspaces/{id}/events` — plan §5.4 / §7. */
export const workspaceEventSchema = lazySchema(() =>
  z.discriminatedUnion("type", [
    z.object({
      type: z.literal("agent.context"),
      nodeId: z.string(),
      sessionId: z.string(),
      generation: z.number().int().nonnegative(),
    }),
    z.object({ type: z.literal("agent.status"), status: agentStatusSchema }),
    z.object({ type: z.literal("agent.subagent"), event: agentEventSchema }),
    z.object({
      type: z.literal("agent.approval"),
      nodeId: z.string(),
      pendingId: z.string(),
      request: agentApprovalRecordSchema,
    }),
    z.object({
      type: z.literal("agent.delivery"),
      traceId: z.string(),
      sourceNodeId: z.string().nullable(),
      sourceKind: z.literal("controller").optional(),
      controllerId: z.string().optional(),
      runId: z.string().optional(),
      taskId: z.string().optional(),
      targetNodeId: z.string(),
      /**
       * `delivered` / `queued` / `unknown` / `refused`，以及排队项的终态
       * `expired` / `cancelled`（设计 `cli-collaboration.md` §4，终态的 `code` 是
       * 它最后一次没投出去的理由）。
       */
      outcome: z.string(),
      /**
       * 被拦下时的稳定码（`LOOP_DETECTED`、`RATE_LIMITED`…）。页面按它取文案，
       * core 的中文句子不上界面（设计 `agent-delivery.md` §3.5、§10）。
       */
      code: z.string().optional(),
    }),
    /** ACP sessions (contract §14.3): a turn's end, a driver switch. */
    acpTurnEventSchema,
    acpDriverEventSchema,
    /** §51: starting an ACP session, one frame per phase. */
    acpStartingEventSchema,
    z.object({
      type: z.literal("terminal.exit"),
      sessionId: z.string(),
      nodeId: z.string().optional(),
      exitCode: z.number().int().nullable().optional(),
    }),
    /**
     * 终端的驱动权换手了（`agent-delivery.md` §6）。
     *
     * 与 `browser.lease` 同形状、同四个错误码：节点头的徽标从这里同步，而不是
     * 各自根据「我刚才敲过」推断谁在驱动。`nodeId` 在会话属于一个画布节点时才
     * 有——一个不属于任何节点的终端没有节点头可画。
     */
    z.object({
      type: z.literal("terminal.lease"),
      sessionId: z.string(),
      nodeId: z.string().optional(),
      lease: driveLeaseSchema,
    }),
    /**
     * Eco 休眠的状态变了（终端宿主设计 §7.2）。`hibernated` 只在进程确认结束之后
     * 才发；`failed` 表示没能用 CLI 的 resume 接回来，要人处理。
     */
    z.object({
      type: z.literal("terminal.hibernation"),
      sessionId: z.string(),
      nodeId: z.string(),
      state: z.enum(["hibernated", "resuming", "running", "failed"]),
      reason: z.string().optional(),
    }),
    /**
     * 终端程序自报的状态变了（契约 §53）。`status` 缺席：这个终端不再有记录。
     * 每个会话最多 4 帧每秒；不进 outbox。
     */
    z.object({
      type: z.literal("terminal.program"),
      sessionId: z.string(),
      nodeId: z.string().optional(),
      status: programStatusSchema.optional(),
    }),
    /**
     * 会话时间线的一帧增量（契约 §82）：`from` 是上一次的 `headSeq`，`to` 是这一帧
     * 之后的。短时事件，不进 outbox；缺口由页面按 `timeline.sync` 补。
     */
    timelineDeltaSchema.extend({ type: z.literal("timeline.delta") }),
    /** 一条会话的活动（渐进式状态）变了（契约 §82）；短时事件，不进 outbox。 */
    timelineActivityEventSchema.extend({
      type: z.literal("timeline.activity"),
    }),
    z.object({
      type: z.literal("board.changed"),
      boardId: z.string(),
      updatedAt: z.string(),
    }),
    /**
     * 谁在看这块画布、谁持有写租约（core JSON §9.4）。有人来、有人走、租约
     * 换手时各一帧。
     */
    boardPresenceSchema.extend({ type: z.literal("canvas.presence") }),
    /** 一条评论变了（契约 §16.3）：页面重新拉评论，推送按提及叫人。 */
    boardCommentEventSchema,
    /**
     * A control verb added a node on behalf of `originNodeId` — the node whose
     * agent ran the verb.
     *
     * `board.changed` is what makes every client re-read the board; this frame
     * says which node appeared and who asked for it, which is what a page needs
     * in order to take the person to it the way the add menu does. Only a page
     * that is looking at `boardId` acts on it.
     */
    z.object({
      type: z.literal("node.created"),
      boardId: z.string(),
      nodeId: z.string(),
      nodeType: z.string(),
      originNodeId: z.string(),
    }),
    /**
     * `ssh` needs a password or a key passphrase and has no TTY to ask on
     * (remote completion design §3.6). Broadcast rather than answered by the
     * runtime: the secret belongs to a person, and the prompt text has already
     * been redacted by the time it reaches the wire.
     */
    z.object({ type: z.literal("ssh.prompt"), prompt: sshPromptSchema }),
    /**
     * The workspace changed in a way that invalidates everything the client
     * holds about it — today only an execution-host switch, which re-points
     * every path at a different machine (design §3.3). Carries no detail on
     * purpose: a partial patch is exactly what must not happen here.
     */
    z.object({ type: z.literal("workspace.updated"), workspaceId: z.string() }),
    /**
     * A control verb that must not run without a human (plan §5.8: `close`).
     * The runtime is blocked on `POST /api/control/confirm/{requestId}` while
     * this frame is on the wire, and gives up after 130 seconds.
     */
    z.object({
      type: z.literal("control.confirm"),
      requestId: z.string(),
      verb: z.string(),
      nodeId: z.string(),
      summary: z.string(),
    }),
    /**
     * A file an editor node registered through `POST …/file-watch` changed on
     * disk outside the app. `sha256` / `size` / `mtime` are null for a removal.
     */
    /**
     * A host / session resource sample (T02). Only sent while a client holds a
     * subscription for this workspace, so a closed panel produces no traffic.
     */
    z.object({
      type: z.literal("resource.sample"),
      snapshot: resourceSnapshotSchema,
    }),
    /** 会话状态变了：导航、标题、可前进/后退、崩溃或结束（设计 §9）。 */
    z.object({
      type: z.literal("browser.session"),
      session: browserSessionSchema,
    }),
    /** 下载队列的一条状态（设计 §6）。 */
    z.object({
      type: z.literal("browser.download"),
      download: browserDownloadSchema,
    }),
    /**
     * 控制租约换手了（§2.6）。所有客户端的徽标都从这里同步，而不是各自
     * 根据「我刚才点过」推断谁在控制。
     */
    z.object({
      type: z.literal("browser.lease"),
      sessionId: z.string(),
      lease: browserLeaseSchema,
    }),
    /**
     * 标签条变了：开了、关了、导航了，或者活动标签换了（§2.2）。
     *
     * 整张表一起送而不是逐条差分：一次 `window.open` 会同时改活动标签和标签
     * 数量，分两条推会让标签条在中间那一刻显示一个从未存在过的状态。
     */
    z.object({
      type: z.literal("browser.tabs"),
      sessionId: z.string(),
      tabs: browserTabListSchema,
    }),
    /**
     * 某个标签被 `alert` / `confirm` / `prompt` / `beforeunload` 挡住了，或者
     * 挡住它的对话框已经被答复（§2.4）。`dialog` 缺席就是后者。
     */
    z.object({
      type: z.literal("browser.dialog"),
      sessionId: z.string(),
      dialog: browserDialogSchema.optional(),
    }),
    /** 页面开了文件选择器，或者选择器已经被答复 / 超时（§2.3）。 */
    z.object({
      type: z.literal("browser.fileChooser"),
      sessionId: z.string(),
      chooser: browserFileChooserSchema.optional(),
    }),
    /** 节点头部的一行「谁做了什么」（§2.8）；一次动作一条，不是一帧一条。 */
    browserActivitySchema.extend({ type: z.literal("browser.activity") }),
    /**
     * A language session changed state (language service design §2.9). It rides
     * the workspace event stream rather than the session socket, so the status
     * line and the settings page can follow a server without opening one.
     */
    languageSessionEventSchema.extend({
      type: z.literal("language.session"),
    }),
    /** A server was probed, started, stopped or crashed (design §2.9). */
    languageServerEventSchema.extend({ type: z.literal("language.server") }),
    z.object({
      type: z.literal("file.changed"),
      workspaceId: z.string(),
      path: z.string(),
      kind: fileChangeKindSchema,
      sha256: z
        .string()
        .regex(/^[a-f0-9]{64}$/)
        .nullish(),
      size: z.number().int().nonnegative().nullish(),
      mtime: z.string().nullish(),
    }),
    /** Workflow drafts, runs and gates (contract §15.4). */
    workflowDraftEventSchema,
    workflowRunEventSchema,
    workflowGateEventSchema,
    workflowTaskEventSchema,
    workflowReplyEventSchema,
    workflowIntegrationEventSchema,
    workflowIntakeEventSchema,
    /** 节点的交付状态（栏或短语）变了，或名下的 PR 细节变了（#988）；不带 PR 正文。 */
    deliveryChangedEventSchema,
    /**
     * 自动化计划的三种时刻（契约 §27）：到点起跑、一次运行失败、连续失败到要人
     * 处理。只带标识与稳定码，不带命令与输出。
     */
    z.object({
      type: z.literal("schedule.fired"),
      planId: z.string(),
      runId: z.string(),
      nodeId: z.string().optional(),
    }),
    z.object({
      type: z.literal("schedule.failed"),
      planId: z.string(),
      runId: z.string(),
      nodeId: z.string().optional(),
      reasonCode: z.string(),
    }),
    z.object({
      type: z.literal("schedule.attention"),
      planId: z.string(),
      nodeId: z.string().optional(),
      reasonCode: z.string(),
    }),
    /** 出站中继隧道换了状态（契约 §32）；不进 outbox。 */
    z.object({
      type: z.literal("cloud.tunnel"),
      issuer: z.string(),
      state: z.enum([
        "disabled",
        "connecting",
        "authenticating",
        "ready",
        "draining",
        "backoff",
      ]),
    }),
    /**
     * 经中继端到端通道来的新设备等主人在本机核对校验码（契约 §77）；不进 outbox。
     * 只带标识与设备自报的名字，校验码不在事件里——主人看新设备屏幕上的那个。
     */
    z.object({
      type: z.literal("devices.pending"),
      pendingId: z.string(),
      deviceId: z.string(),
      label: z.string(),
      platform: z.string(),
    }),
    /**
     * 一台执行主机的控制连接起落（契约 §144）；不进 outbox，重连从机器列表补。
     * `outdated` 是握手见到的 Worker 过旧。
     */
    z.object({
      type: z.literal("host.status"),
      hostId: z.string(),
      online: z.boolean(),
      outdated: z.boolean(),
    }),
    /** 设备钥登记变了（批准、拒绝、撤销、改名，契约 §77）；不进 outbox。 */
    z.object({
      type: z.literal("devices.changed"),
      deviceId: z.string(),
    }),
    /**
     * 一台设备经别的受信设备背书放行（契约 §88.7）；不进 outbox。只带标识：名字由有
     * `devices.list` 权限的页面自己查。
     */
    z.object({
      type: z.literal("devices.endorsed"),
      deviceId: z.string(),
      principalId: z.string(),
      endorserDeviceId: z.string(),
      endorserPrincipalId: z.string(),
    }),
    /**
     * 「连接手机」的二维码被兑换了（契约 §99.4）：`route` 是被兑掉的那一半。不进 outbox，
     * 只扇给主机 owner；不带票、秘密与任何设备信息。
     */
    z.object({
      type: z.literal("connect.used"),
      route: z.enum(["direct", "relay"]),
    }),
    /** 一个会话的资源用量越过阈值（契约 §27）；`metric` 今天只有 `memory`（字节）。 */
    z.object({
      type: z.literal("resources.threshold"),
      sessionId: z.string(),
      nodeId: z.string().optional(),
      metric: z.string(),
      value: z.number().nonnegative(),
      threshold: z.number().nonnegative(),
    }),
  ]),
);

export type FileChangedEvent = Extract<
  WorkspaceEvent,
  { type: "file.changed" }
>;
export type WorkspaceEvent = z.infer<typeof workspaceEventSchema>;
export type LanguageSessionWorkspaceEvent = Extract<
  WorkspaceEvent,
  { type: "language.session" }
>;
export type LanguageServerWorkspaceEvent = Extract<
  WorkspaceEvent,
  { type: "language.server" }
>;
export type ResourceSampleEvent = Extract<
  WorkspaceEvent,
  { type: "resource.sample" }
>;
export type BoardCommentEvent = Extract<
  WorkspaceEvent,
  { type: "board.comment" }
>;
export type CanvasPresenceEvent = Extract<
  WorkspaceEvent,
  { type: "canvas.presence" }
>;
export type TerminalLeaseEvent = Extract<
  WorkspaceEvent,
  { type: "terminal.lease" }
>;
export type TerminalProgramEvent = Extract<
  WorkspaceEvent,
  { type: "terminal.program" }
>;
export type TerminalHibernationEvent = Extract<
  WorkspaceEvent,
  { type: "terminal.hibernation" }
>;
export type BrowserLeaseEvent = Extract<
  WorkspaceEvent,
  { type: "browser.lease" }
>;
export type BrowserActivityEvent = Extract<
  WorkspaceEvent,
  { type: "browser.activity" }
>;
export type BrowserTabsEvent = Extract<
  WorkspaceEvent,
  { type: "browser.tabs" }
>;
export type BrowserDialogEvent = Extract<
  WorkspaceEvent,
  { type: "browser.dialog" }
>;
export type BrowserFileChooserEvent = Extract<
  WorkspaceEvent,
  { type: "browser.fileChooser" }
>;
export type ScheduleEvent = Extract<
  WorkspaceEvent,
  { type: "schedule.fired" | "schedule.failed" | "schedule.attention" }
>;
export type ResourcesThresholdEvent = Extract<
  WorkspaceEvent,
  { type: "resources.threshold" }
>;
export type SshPromptEvent = Extract<WorkspaceEvent, { type: "ssh.prompt" }>;
export type WorkspaceUpdatedEvent = Extract<
  WorkspaceEvent,
  { type: "workspace.updated" }
>;
