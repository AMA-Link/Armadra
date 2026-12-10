import { z } from "zod";

import {
  agentIdSchema,
  agentStallKindSchema,
  agentStateSchema,
  agentStateSourceSchema,
  permissionModeSchema,
  sessionActivitySchema,
  sshTargetSchema,
} from "../domain/index.js";
import { lazySchema } from "../lazy-schema.js";

/** Agent block on `POST /api/terminals`; drives the injected `ARMADRA_*` env. */
export const createTerminalAgentSchema = lazySchema(() =>
  z.object({
    id: agentIdSchema,
    accountId: z.string().max(120).optional(),
    permissionMode: permissionModeSchema.optional(),
    model: z.string().max(120).optional(),
    sessionId: z.string().max(200).optional(),
    /**
     * A node credential to hand the CLI (contract §20): a **name** in the
     * execution host's credential store, never a value. The core checks the
     * entry exists and belongs to the node's base CLI, or refuses the launch.
     */
    credentialRef: z.string().min(1).max(200).optional(),
  }),
);

export const createTerminalRequestSchema = lazySchema(() =>
  z.object({
    workspaceId: z.string().uuid(),
    cwd: z.string(),
    shell: z.string().optional(),
    command: z.string().optional(),
    args: z.array(z.string()).default([]),
    /** Terminal node that owns this session; required for hook attribution. */
    nodeId: z.string().uuid().optional(),
    agent: createTerminalAgentSchema.optional(),
    /**
     * Runs `ssh …` instead of a shell. Only the id travels; the runtime builds
     * the argv from its own settings and refuses an id it does not know.
     */
    ssh: sshTargetSchema.optional(),
    /**
     * The core types the agent's launch line into the new shell itself, so a
     * node whose body is the session timeline starts without a terminal surface
     * mounted (contract §84). Needs `nodeId` and `agent`.
     */
    launch: z.boolean().optional(),
  }),
);

// The runtime also emits `kind` and `ownerNodeId` on this payload.
// A non-strict z.object drops unknown keys silently. Do NOT add `.strict()`:
// it would turn every terminal fetch into a parse error.
/**
 * `sessionHost` is the Windows backend of T01: the sessions belong to
 * `armadra-session-host`, which outlives the Worker the way a tmux server
 * does. It is a third value rather than a flavour of `direct`, because the
 * two differ in the one way that matters — whether a terminal survives a
 * restart — and the UI must not imply the wrong answer.
 *
 * `acp` is a session the core drives over the Agent Client Protocol
 * (docs/design/acp-session-view.md §4.1): a row in the same table, but no PTY
 * behind it — the page reads its log instead of attaching.
 */
export const TERMINAL_BACKENDS = [
  "direct",
  "tmux",
  "sessionHost",
  "acp",
] as const;
export const terminalBackendKindSchema = lazySchema(() =>
  z.enum(TERMINAL_BACKENDS),
);
export const TERMINAL_ATTACH_STATES = ["detached", "live", "exited"] as const;
export const terminalAttachStateSchema = lazySchema(() =>
  z.enum(TERMINAL_ATTACH_STATES),
);

export const terminalSessionSchema = lazySchema(() =>
  z.object({
    id: z.string().uuid(),
    workspaceId: z.string().uuid(),
    cwd: z.string(),
    shell: z.string(),
    agentId: z.string().nullable().optional(),
    command: z.string().nullable(),
    status: z.enum(["running", "exited", "failed", "terminated"]),
    exitCode: z.number().int().nullable(),
    pid: z.number().int().nullable().default(null),
    createdAt: z.string().datetime({ offset: true }),
    endedAt: z.string().datetime({ offset: true }).nullable(),
    /* plan §15.2 — absent on runtimes older than migration 0005 */
    sessionKey: z.string().optional(),
    backend: terminalBackendKindSchema.optional(),
    generation: z.number().int().nonnegative().optional(),
    attachState: terminalAttachStateSchema.optional(),
    lastOutputAt: z.string().datetime({ offset: true }).nullable().optional(),
    /**
     * 这一行以节能休眠结束（终端宿主设计 §7.2）：进程已经不在，用 CLI 的 resume
     * 可以在同一个会话 id 上接回来。旧 core 不报这个字段。
     */
    hibernation: z.enum(["hibernated"]).nullable().optional(),
    /**
     * 创建者 = 触发者（契约 §23）：服务器壳上「自己起的终端」按它判，空串是本机
     * owner。`GET /api/terminals/{id}` 带它，起会话的回答与旧 core 不带。
     */
    creatorPrincipalId: z.string().optional(),
  }),
);

/** `GET /api/terminals/backend` — which backend is in effect (plan §15.1). */
export const TERMINAL_BACKEND_CHOICES = [
  "auto",
  "tmux",
  "direct",
  "sessionHost",
] as const;

export const terminalBackendInfoSchema = lazySchema(() =>
  z.object({
    effective: terminalBackendKindSchema,
    configured: z.enum(TERMINAL_BACKEND_CHOICES),
    tmuxVersion: z.string().nullable(),
    tmuxSocket: z.string().nullable(),
    reason: z.string().nullable(),
  }),
);

/** `GET /api/terminals/{id}/capture?lines=&escapes=` */
export const terminalCaptureResponseSchema = lazySchema(() =>
  z.object({
    generation: z.number().int().nonnegative(),
    lines: z.number().int().nonnegative(),
    data: z.string(),
  }),
);

/** `POST /api/terminals/{id}/paste` — bracketed paste, optional Enter. */
export const terminalPasteRequestSchema = lazySchema(() =>
  z.object({
    text: z.string().max(200_000),
    enter: z.boolean().default(false),
  }),
);

/**
 * `POST /api/terminals/{id}/drive` — 人显式接管或交还这块屏幕
 * （设计 `agent-delivery.md` §6.1）。
 *
 * 只有两个动词，因为只有两件事：接管是「现在归我」，Agent 一律被拒直到交还；
 * 抢占（人敲一个键）不在这里，它是输入路径的副作用，十秒后自己过期。
 */
export const TERMINAL_DRIVE_ACTIONS = ["takeover", "release"] as const;
export const terminalDriveRequestSchema = lazySchema(() =>
  z.object({
    action: z.enum(TERMINAL_DRIVE_ACTIONS),
  }),
);

export const TERMINATE_MODES = ["interrupt", "process", "session"] as const;
export const terminateModeSchema = lazySchema(() => z.enum(TERMINATE_MODES));
/** `POST /api/terminals/{id}/terminate` */
export const terminalTerminateRequestSchema = lazySchema(() =>
  z.object({
    mode: terminateModeSchema.default("process"),
  }),
);

/**
 * 终端程序自报的状态（契约 §53）：OSC 7501（Program Status Protocol）的
 * 记录摘要，或映射到根记录的 OSC 9;4 进度。展示级提示，不作任何判据；程序
 * 的 `msg` / `title` 是终端输出正文，不在这里。
 */
export const PROGRAM_STATES = [
  "idle",
  "working",
  "blocked",
  "done",
  "error",
] as const;
export const programStatusSchema = lazySchema(() =>
  z.object({
    state: z.enum(PROGRAM_STATES),
    /** 只随 `blocked`：等的是授权、回答还是登录。 */
    kind: z.enum(["permission", "question", "auth"]).optional(),
    /** 0–100；缺席是不定进度。 */
    progress: z.number().int().min(0).max(100).optional(),
    /** 程序自报的机读名（`[A-Za-z0-9_.+-]{1,32}`）。 */
    app: z.string().max(32).optional(),
    source: z.enum(["osc7501", "osc9"]),
    updatedAt: z.string(),
  }),
);
export type ProgramStatus = z.infer<typeof programStatusSchema>;

/** `GET /api/workspaces/{id}/sessions` — the sessions sidebar payload. */
export const sessionSummarySchema = lazySchema(() =>
  z.object({
    nodeId: z.string(),
    boardId: z.string(),
    sessionId: z.string(),
    kind: z.literal("terminal"),
    title: z.string(),
    cwd: z.string(),
    agentId: agentIdSchema.optional(),
    state: agentStateSchema.optional(),
    /**
     * The channel `state` was learned through, mirroring `agentStatus.stateSource`
     * (docs/design/agent-collaboration-channels.md §3.2). It travels here as well
     * as on the `agent.status` event because this list is what rebuilds the
     * mirror after a reload: without it the source badge on a node header would
     * vanish on every refresh and only come back with the node's next turn.
     * Absent means nothing has reported, which a header draws as unknown.
     */
    stateSource: agentStateSourceSchema.optional(),
    unread: z.boolean().default(false),
    pendingId: z.string().optional(),
    /**
     * The kind of card the pending approval is (`plan` = plan approval), written
     * by the core only. Same field as on the `agent.status` frame: this list
     * rebuilds the mirror after a reload, and without it the header would offer a
     * one-click allow for a plan until the next frame.
     */
    pendingCard: z.string().max(40).optional(),
    /** Same field as on the `agent.status` frame (contract §127). */
    cardNotice: z.string().max(40).optional(),
    /**
     * `start` / `end` of the agent session the last hook event belonged to. The
     * hook reducer clears `state` on both, so this is what tells a freshly
     * started CLI (idle) from one that has exited (no longer an agent).
     */
    sessionPhase: z.enum(["start", "end"]).optional(),
    /**
     * The last turn ended in an error (§81). Together with `unread` it decides
     * whether the node still needs a person; absent means no verdict yet.
     */
    errored: z.boolean().optional(),
    /**
     * The last turn was stopped by the user (§81 / acp-progressive-view S1):
     * with `errored` it is the verdict a row's status dot is drawn from, so the
     * sidebar can tell a paused turn from a clean one after a reload.
     */
    interrupted: z.boolean().optional(),
    /** The progress watchdog's mark (contract §91); absent means no mark. */
    stalled: agentStallKindSchema.optional(),
    updatedAt: z.string().datetime({ offset: true }),
    /** The PTY is still running in this runtime instance. */
    alive: z.boolean(),
    /** How the session is driven; the sidebar marks `acp` rows. */
    backend: terminalBackendKindSchema.optional(),
    /**
     * Node links (and so the link and handoff menu entries) do not hold for this
     * node's agent in the way it is driven now, e.g. a terminal agy with no canvas
     * injection (contract "capability by driver"). Absent means they hold.
     */
    link: z.literal(false).optional(),
    /** Why `link` is false: a `CAPABILITY_DENIALS` value of the core. */
    linkReason: z.string().max(40).optional(),
    /** 契约 §53：会话活在这个 core 里、且程序自报过状态时才有。 */
    programStatus: programStatusSchema.optional(),
    /**
     * 细粒度活动（会话时间线，设计 acp-progressive-view §2.4）：core 在内存里算，
     * 冷启动和重连从这里补；没有时间线的会话省略。
     */
    activity: sessionActivitySchema.optional(),
    /** 这条会话时间线已写到的序号，页面据此决定要不要 `timeline.sync`。 */
    timelineSeq: z.number().int().nonnegative().optional(),
  }),
);

export const sessionsResponseSchema = lazySchema(() =>
  z.array(sessionSummarySchema),
);

/** Client → runtime on `WS /api/terminals/{id}/ws` (mirrors pty.rs ClientMessage). */
export const terminalClientMessageSchema = lazySchema(() =>
  z.discriminatedUnion("type", [
    z.object({
      type: z.literal("input"),
      data: z.string(),
      /**
       * Monotonic per writer. The runtime answers each applied input with an
       * `ack`, and reports the highest it already applied in `hello`, so a
       * reconnecting client resends only what never landed instead of replaying
       * keystrokes into a live shell (client platforms, mobile reconnect).
       */
      inputId: z.number().int().positive().optional(),
      /**
       * The bytes are the page's terminal answering a query the program sent
       * (DA, DSR/CPR, DECRQM, OSC colours), not keystrokes. Sent without an
       * `inputId`: a reply is never resent. When several views watch one
       * session the runtime keeps one view's answer and drops the others
       * (issue #518).
       */
      reply: z.literal(true).optional(),
    }),
    z.object({
      type: z.literal("resize"),
      cols: z.number().int().positive(),
      rows: z.number().int().positive(),
    }),
    /** Three-level semantics (plan §15.5); `mode` defaults to `process`. */
    z.object({
      type: z.literal("terminate"),
      mode: terminateModeSchema.optional(),
    }),
  ]),
);

/**
 * Runtime → client. `status` carries the terminal lifecycle
 * (`running` / `exited` / `failed` / `terminated`); an exit is a
 * `status` frame with `exitCode` set, and is mirrored workspace-wide as
 * `terminal.exit` on the workspace event socket.
 */
export const terminalServerMessageSchema = lazySchema(() =>
  z.discriminatedUnion("type", [
    /** First frame after connect = attach (plan §15.5). */
    z.object({
      type: z.literal("hello"),
      sessionId: z.string(),
      generation: z.number().int().nonnegative(),
      backend: terminalBackendKindSchema,
      rows: z.number().int().positive(),
      cols: z.number().int().positive(),
      alive: z.boolean(),
      /**
       * The highest `inputId` this session already applied for the writer named
       * in the socket's `writer` query. Absent when the client did not name one,
       * and `0` when this session has never seen that writer.
       */
      acknowledgedInput: z.number().int().nonnegative().optional(),
    }),
    /** One applied input. Never sent for an input the session refused. */
    z.object({
      type: z.literal("ack"),
      inputId: z.number().int().positive(),
    }),
    /** Replay/screen snapshot; direct backend only (a tmux client redraws the
     * pane itself, and the session host sends its replay inside the attach). */
    z.object({ type: z.literal("snapshot"), data: z.string() }),
    /** The generation the client attached with is gone; clear and rebuild. */
    z.object({
      type: z.literal("stale"),
      generation: z.number().int().nonnegative(),
    }),
    z.object({ type: z.literal("output"), data: z.string() }),
    z.object({
      type: z.literal("status"),
      status: z.enum(["running", "exited", "failed", "terminated"]),
      exitCode: z.number().int().nullable().optional(),
    }),
    z.object({ type: z.literal("warning"), message: z.string() }),
  ]),
);

export type CreateTerminalRequest = z.infer<typeof createTerminalRequestSchema>;
export type CreateTerminalAgent = z.infer<typeof createTerminalAgentSchema>;
export type TerminalSession = z.infer<typeof terminalSessionSchema>;
export type SessionSummary = z.infer<typeof sessionSummarySchema>;
export type TerminalClientMessage = z.infer<typeof terminalClientMessageSchema>;
export type TerminalBackendKind = z.infer<typeof terminalBackendKindSchema>;
export type TerminalBackendInfo = z.infer<typeof terminalBackendInfoSchema>;
export type TerminalCaptureResponse = z.infer<
  typeof terminalCaptureResponseSchema
>;
export type TerminalPasteRequest = z.infer<typeof terminalPasteRequestSchema>;
export type TerminateMode = z.infer<typeof terminateModeSchema>;
export type TerminalDriveAction = (typeof TERMINAL_DRIVE_ACTIONS)[number];
export type TerminalServerMessage = z.infer<typeof terminalServerMessageSchema>;
