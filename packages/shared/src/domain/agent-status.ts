import { z } from "zod";

import { timestampSchema } from "./internal.js";
import { agentIdSchema } from "./node-data.js";
import { agentStateSchema, agentStateSourceSchema } from "./primitives.js";
import { lazySchema } from "../lazy-schema.js";

/**
 * The progress watchdog's verdict on a node (contract §91), rule-based and
 * advisory only: `stalled` = working but silent (no hook event, no output),
 * `idleWaiting` = idle with a dispatched task that has no conclusion yet,
 * `needsHuman` = waiting for a person for too long.
 */
export const AGENT_STALL_KINDS = [
  "stalled",
  "idleWaiting",
  "needsHuman",
  "allWaiting",
] as const;
export const agentStallKindSchema = lazySchema(() => z.enum(AGENT_STALL_KINDS));
export type AgentStallKind = (typeof AGENT_STALL_KINDS)[number];

export const AGENT_ENDED_BY = ["stale", "terminated", "modelError"] as const;
export const agentEndedBySchema = lazySchema(() => z.enum(AGENT_ENDED_BY));
export type AgentEndedBy = (typeof AGENT_ENDED_BY)[number];

/**
 * Why a node is `blocked` with no approval to answer (contract §134): the
 * provider refused the turn for quota, for rate limiting, or because the CLI is
 * not signed in. Only the enum is stored, never the provider's own text.
 */
export const AGENT_BLOCK_REASONS = ["quota", "rate_limited", "auth"] as const;
export const agentBlockReasonSchema = lazySchema(() =>
  z.enum(AGENT_BLOCK_REASONS),
);
export type AgentBlockReason = (typeof AGENT_BLOCK_REASONS)[number];

/** Where the reason was read from: a hook report, an ACP error, or the screen. */
export const AGENT_BLOCK_SOURCES = ["screen", "hook", "acp"] as const;
export const agentBlockSourceSchema = lazySchema(() =>
  z.enum(AGENT_BLOCK_SOURCES),
);
export type AgentBlockSource = (typeof AGENT_BLOCK_SOURCES)[number];

export const agentStatusSchema = lazySchema(() =>
  z.object({
    nodeId: z.string().uuid(),
    workspaceId: z.string().uuid(),
    agentId: agentIdSchema,
    state: agentStateSchema.optional(),
    /**
     * Which channel `state` was learned through — migration `0013`,
     * docs/design/agent-collaboration-channels.md §3.2. Absent means nothing has
     * reported: a node header draws that as unknown, not as idle. `observed` is
     * a hint only; §3.4 forbids it from standing in for a hook report anywhere a
     * decision is taken.
     */
    stateSource: agentStateSourceSchema.optional(),
    unread: z.boolean().default(false),
    sessionId: z.string().max(200).optional(),
    pendingId: z.string().max(200).optional(),
    /**
     * Which kind of card the pending approval is, written by the core only
     * (`plan` = plan approval). The node header reads it so that no one-click
     * allow is offered for a plan nobody has seen. Not a column: the core looks
     * it up when it builds the frame.
     */
    pendingCard: z.string().max(40).optional(),
    /**
     * A line the node header keeps showing about a terminal card (contract §127):
     * keys that were not seen to take effect, or why no approval record was made.
     * Not a column: the core looks it up when it builds the frame.
     */
    cardNotice: z.string().max(40).optional(),
    /** The reporting hook presented a node token minted by this runtime instance. */
    verified: z.boolean().default(false),
    /** The row was read back from SQLite after a runtime restart. */
    restored: z.boolean().default(false),
    /** Absolute path of the CLI transcript the last report came from, when it
     * reported one. The transcript viewer opens this. */
    transcriptPath: z.string().max(4_000).optional(),
    /** When the last hook event arrived, as opposed to when the row was written. */
    lastEventAt: timestampSchema.optional(),
    /** `start` / `end` of the session the last event belonged to. */
    sessionPhase: z.enum(["start", "end"]).optional(),
    /** Last assistant message, for the session list preview. */
    lastMessage: z.string().max(20_000).optional(),
    /**
     * How the last turn ended — plan §5.4, migration `0007`. Deliberately
     * tri-state: absent means "no verdict yet" (the turn is still open, or the
     * row predates the column), `false` means it ended cleanly, `true` drives
     * the `TURN FAILED` / `PAUSED` pills. Both are cleared back to absent on a
     * new turn, so a pill can never sit over live work.
     */
    errored: z.boolean().optional(),
    interrupted: z.boolean().optional(),
    /**
     * Why a synthetic close ended the turn (Armadra#988): no hook report for a
     * while, the terminal died mid-turn, or the model failed and the CLI said
     * nothing more. Absent for a real end or an open turn.
     */
    endedBy: agentEndedBySchema.optional(),
    /**
     * Why `state = blocked` is not an approval (contract §134): the provider
     * ran out of quota, rate limited the turn, or wants a sign-in. Cleared by
     * the next turn, any `working` report and any session event.
     */
    blockReason: agentBlockReasonSchema.optional(),
    blockSource: agentBlockSourceSchema.optional(),
    /** When the provider says the limit lifts (RFC 3339), only when it gave a time. */
    blockResetsAt: timestampSchema.optional(),
    /**
     * A screen feature that was not verified against a real CLI matched: shown
     * on the node header as "suspected", never changes the state (contract §134).
     * Not a column: it rides on the `agent.status` frame like `stalled`.
     */
    suspect: agentBlockReasonSchema.optional(),
    /**
     * The paired machine this node runs on is unreachable (contract §153). The
     * state is the last reported one, not a guess. Not a column.
     */
    hostOffline: z.literal(true).optional(),
    /** The host no longer has this node's terminal (`end_reason = host_lost`). Not a column. */
    hostLost: z.literal(true).optional(),
    /**
     * The watchdog's mark on this node (contract §91). Absent means no mark;
     * any later report from the node drops it again.
     */
    stalled: agentStallKindSchema.optional(),
    updatedAt: timestampSchema,
  }),
);

export const AGENT_EVENT_KINDS = [
  "state",
  "session",
  "subagent-start",
  "subagent-end",
] as const;

export const agentEventKindSchema = lazySchema(() => z.enum(AGENT_EVENT_KINDS));

/** Normalized hook event — plan §5.4. */
export const agentEventSchema = lazySchema(() =>
  z.object({
    nodeId: z.string().uuid(),
    agentId: agentIdSchema,
    kind: agentEventKindSchema,
    state: agentStateSchema.optional(),
    /** The channel this report arrived on; the runtime derives it from the
     * provider rather than trusting the payload, so a client cannot claim a
     * stronger source than the one it used. */
    stateSource: agentStateSourceSchema.optional(),
    newTurn: z.boolean().optional(),
    interrupted: z.boolean().optional(),
    errored: z.boolean().optional(),
    /** Set with `state = done` when the turn ended on a quota / rate limit / sign-in error. */
    blockReason: agentBlockReasonSchema.optional(),
    blockResetsAt: timestampSchema.optional(),
    idle: z.boolean().optional(),
    awaitingInput: z.boolean().optional(),
    pendingId: z.string().max(200).optional(),
    askKind: z.string().max(80).optional(),
    sessionId: z.string().max(200).optional(),
    sessionPhase: z.enum(["start", "end"]).optional(),
    lastMessage: z.string().max(20_000).optional(),
    toolUseId: z.string().max(200).optional(),
    subagentType: z.string().max(120).optional(),
    taskLabel: z.string().max(400).optional(),
    durationMs: z.number().int().nonnegative().optional(),
    tokens: z.number().int().nonnegative().optional(),
    toolUses: z.number().int().nonnegative().optional(),
    result: z.string().max(20_000).optional(),
    verified: z.boolean().optional(),
    clientRevision: z.number().int().nonnegative().optional(),
  }),
);

export type AgentStatus = z.infer<typeof agentStatusSchema>;
export type AgentEvent = z.infer<typeof agentEventSchema>;
export type AgentEventKind = (typeof AGENT_EVENT_KINDS)[number];
