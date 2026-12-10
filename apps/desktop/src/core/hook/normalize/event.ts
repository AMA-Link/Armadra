/**
 * Provider payload → one normalized `AgentEvent` (contract §5.4).
 *
 * Every CLI reports something different: Claude and Codex send a flat object
 * keyed by `hook_event_name`, Copilot sends camelCase event names with its own
 * vocabulary, opencode sends a bus topic with a `properties` bag. The reducer
 * must not know any of that, so each provider gets a module here whose only
 * job is to answer one question: *what does this payload say about the node's
 * state?*
 *
 * Unknown events are not errors. A CLI is free to add hooks we never
 * subscribed to, and a client one revision ahead will send them; `undefined`
 * means "nothing to say", and the caller answers 204.
 */

import type { AgentBlockReason, AgentBlockSource } from "@armadra/shared";

import { type LimitInput, classifyLimit } from "../../agent/limit-reason";

/** Mirrors `agentEventKindSchema` in packages/shared. */
export type EventKind = "state" | "session" | "subagent-start" | "subagent-end";

export function isSubagent(kind: EventKind): boolean {
  return kind === "subagent-start" || kind === "subagent-end";
}

/** Mirrors `agentStateSchema`. */
export const WORKING = "working";
export const WAITING = "waiting";
export const BLOCKED = "blocked";
export const DONE = "done";

export type AgentState =
  typeof WORKING | typeof WAITING | typeof BLOCKED | typeof DONE;

export type SessionPhase = "start" | "end";

/**
 * Twin of `agentEventSchema` (packages/shared/src/domain.ts). Field names and
 * omission rules match it exactly: absent optionals are omitted from the
 * serialized form, never sent as `null`.
 */
export interface AgentEvent {
  nodeId: string;
  agentId: string;
  kind: EventKind;
  state?: AgentState;
  /**
   * Which channel this report arrived on (协作通道 §3.2). Set by the ingest
   * route from the provider, never parsed out of the payload: an extension and
   * a command Hook post identical bodies, so a payload that could name its own
   * source could name the strongest one.
   */
  stateSource?: string;
  newTurn?: boolean;
  interrupted?: boolean;
  errored?: boolean;
  idle?: boolean;
  awaitingInput?: boolean;
  pendingId?: string;
  askKind?: string;
  sessionId?: string;
  sessionPhase?: SessionPhase;
  lastMessage?: string;
  /**
   * When the CLI said this (RFC 3339), for a channel where core reads the CLI's
   * own file and the read happens later than the speaking (grok's transcript:
   * the first read replays history). Ingest uses it for `lastEventAt` / `doneAt`
   * in place of the read's clock, never later than now.
   *
   * Never serialized, for the same reason as `silent`.
   */
  reportedAt?: string;
  /**
   * The turn this `done` ends was refused by the provider — quota, rate limit or
   * sign-in (contract §134). The reducer turns it into `blocked` with this reason.
   * On a `working` report (a retry in flight) it is only remembered, for the
   * synthetic close when the CLI gives up.
   */
  blockReason?: AgentBlockReason;
  /** Where {@link blockReason} was read from; hook reports say `hook`, ACP says `acp`. */
  blockSource?: AgentBlockSource;
  /** When the provider says the limit lifts (RFC 3339), only when it gave a time. */
  blockResetsAt?: string;
  /**
   * An unverified error-text signature matched (display level): shown as
   * "suspected" on the node header, never changes the state.
   *
   * Never serialized, for the same reason as `silent`.
   */
  suspect?: AgentBlockReason;
  /** Set only by the synthetic closes (stale sweep, dead terminal, model error). */
  endedBy?: "stale" | "terminated" | "modelError";
  toolUseId?: string;
  /**
   * The tool a PreToolUse / PostToolUse / PermissionRequest names and a
   * one-line summary of its input, for the activity line ("运行：pnpm test").
   * Never serialized: timeline-only, not part of the shared schema.
   */
  toolName?: string;
  toolSummary?: string;
  /** The hook's own name (`PreToolUse`, `Stop`…), timeline-only like the two above. */
  hookEvent?: string;
  subagentType?: string;
  taskLabel?: string;
  durationMs?: number;
  tokens?: number;
  toolUses?: number;
  result?: string;
  verified?: boolean;
  clientRevision?: number;
  /**
   * Not part of the shared schema: where the CLI keeps this session's
   * transcript. The context-link verbs need it and only the hook knows.
   */
  transcriptPath?: string;
  /**
   * A synthetic end the user has nothing to read — today, a terminal that
   * exited. The terminal's own exit badge already says what happened, so
   * raising the unread badge on top of it would be noise.
   *
   * Never serialized: this is a reducer control, not part of the shared
   * `AgentEvent`, and no hook client can set it.
   */
  silent?: boolean;
  /**
   * A session start that the prompt already in flight created, rather than one
   * that precedes any work. Copilot CLI opens the session *from* the first
   * prompt and echoes that prompt back as `initialPrompt`, so its
   * `sessionStart` lands after the turn it belongs to has begun.
   *
   * Never serialized, for the same reason as `silent`.
   */
  sessionOpenedByPrompt?: boolean;
  /**
   * The question the turn was waiting on has been answered, refused or
   * abandoned, so the `done` that ends this turn is a real end (§5.4 rule 3).
   *
   * Never serialized, for the same reason as `silent`.
   */
  questionClosed?: boolean;
  /**
   * This `done` says the session settled and nothing about how the turn ended:
   * it must not overwrite the verdict of a `done` already on the row. OpenCode
   * follows `session.error` with `session.idle`.
   *
   * Never serialized, for the same reason as `silent`.
   */
  keepsVerdict?: boolean;
  /**
   * The turn is over: a permission prompt still open on the row was declined,
   * so this end counts as interrupted.
   *
   * Never serialized, for the same reason as `silent`.
   */
  closesPrompt?: boolean;
  /**
   * The approval record this report's `pendingId` named is over: the person
   * answered on the terminal (`allow` / `deny`) or the turn ended with nobody
   * answering (`cancelled`). Only a state slot that reads the CLI's own files
   * says it; ingest closes the record if it is still open.
   *
   * Never serialized, for the same reason as `silent`.
   */
  settlesApproval?: {
    /** One record by id, or every open record of this node with `protocol`. */
    readonly pendingId?: string;
    readonly protocol?: string;
    readonly answer: "allow" | "deny" | "cancelled";
  };
  /**
   * A line the node header keeps showing about a terminal card: this card has
   * no approval record because the grok version is not on the verified list or
   * the node was not launched in a gated mode (contract §127). Cleared when the
   * turn leaves the wait. Only the state slot says it.
   *
   * Never serialized, for the same reason as `silent`.
   */
  cardNotice?: "unverified_version" | "mode_excluded";
  /**
   * A model request failed and the CLI may still retry it. Copilot reports
   * every such failure as recoverable and sends no `agentStop` once it gives
   * up, so only continued silence can say the turn is over.
   *
   * Never serialized, for the same reason as `silent`.
   */
  modelError?: boolean;
}

/** The two keys that never travel on the wire. */
const UNSERIALIZED = new Set([
  "silent",
  "sessionOpenedByPrompt",
  "questionClosed",
  "keepsVerdict",
  "closesPrompt",
  "settlesApproval",
  "cardNotice",
  "modelError",
  "blockSource",
  "suspect",
  "toolName",
  "toolSummary",
  "hookEvent",
]);

/**
 * The event as the canvas sees it: absent optionals omitted, reducer controls
 * dropped.
 */
export function serializeEvent(event: AgentEvent): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(event)) {
    if (value === undefined || UNSERIALIZED.has(key)) continue;
    out[key] = value;
  }
  return out;
}

export function newEvent(
  nodeId: string,
  agentId: string,
  kind: EventKind,
): AgentEvent {
  return { nodeId, agentId, kind };
}

export function stateEvent(
  nodeId: string,
  agentId: string,
  state: AgentState,
): AgentEvent {
  return { nodeId, agentId, kind: "state", state };
}

export function sessionEvent(
  nodeId: string,
  agentId: string,
  phase: SessionPhase,
): AgentEvent {
  const event = newEvent(nodeId, agentId, "session");
  event.sessionPhase = phase;
  return event;
}

/**
 * Classifies what a failed turn said and writes the verdict on the event: a
 * state-level hit sets `blockReason`, a display-level one `suspect`. A `working`
 * report only ever remembers the reason (the CLI may still retry), so it gets no
 * `suspect`.
 */
export function applyLimit(event: AgentEvent, input: LimitInput): void {
  const verdict = classifyLimit(input);
  if (verdict === undefined) return;
  if (verdict.level === "state") {
    event.blockReason = verdict.reason;
    event.blockSource = "hook";
  } else if (event.state === DONE) {
    event.suspect = verdict.reason;
  }
}

/* ------------------------- shared payload accessors ------------------------ */

export type Payload = unknown;

function asObject(payload: Payload): Record<string, unknown> | undefined {
  return typeof payload === "object" &&
    payload !== null &&
    !Array.isArray(payload)
    ? (payload as Record<string, unknown>)
    : undefined;
}

/**
 * Field lookup that tolerates both snake_case and camelCase. The CLIs are not
 * consistent with each other and some are not consistent with themselves
 * across versions; a report is worth more than a purity argument.
 */
export function field(
  payload: Payload,
  snake: string,
  camel: string,
): unknown | undefined {
  const object = asObject(payload);
  if (object === undefined) return undefined;
  const value = object[snake] ?? object[camel];
  return value === null ? undefined : value;
}

/**
 * The shared schema caps `lastMessage` / `result` at 20,000 characters; a
 * transcript tail can be far longer than that, so it is cut on a code-point
 * boundary before it ever reaches SQLite or a WebSocket frame.
 */
export function truncate(value: string, limit: number): string {
  const characters = [...value];
  return characters.length <= limit
    ? value
    : characters.slice(0, limit).join("");
}

export function text(
  payload: Payload,
  snake: string,
  camel: string,
): string | undefined {
  const value = field(payload, snake, camel);
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed === "" ? undefined : truncate(trimmed, 20_000);
}

export function number(
  payload: Payload,
  snake: string,
  camel: string,
): number | undefined {
  const value = field(payload, snake, camel);
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return undefined;
  }
  return Math.trunc(value);
}

export function flag(
  payload: Payload,
  snake: string,
  camel: string,
): boolean | undefined {
  const value = field(payload, snake, camel);
  return typeof value === "boolean" ? value : undefined;
}

const SUMMARY_KEYS = [
  "command",
  "cmd",
  "file_path",
  "filePath",
  "path",
  "notebook_path",
  "pattern",
  "query",
  "url",
  "description",
  "prompt",
];

/**
 * One line out of a tool's input (`tool_input`): the command, path, pattern or
 * URL, whichever the tool has. Bounded, because it ends up in an activity
 * label and a frame.
 */
export function toolSummaryOf(payload: Payload): string | undefined {
  return summaryOfInput(field(payload, "tool_input", "toolInput"));
}

/** {@link toolSummaryOf} for a tool input a provider names differently. */
export function summaryOfInput(input: unknown): string | undefined {
  if (typeof input === "string") {
    const line = input.trim().split("\n")[0] ?? "";
    return line === "" ? undefined : truncate(line, 200);
  }
  const object = asObject(input);
  if (object === undefined) return undefined;
  for (const key of SUMMARY_KEYS) {
    const value = object[key];
    if (typeof value !== "string") continue;
    const line = value.trim().split("\n")[0] ?? "";
    if (line !== "") return truncate(line, 200);
  }
  return undefined;
}

/**
 * Common to Claude and Codex: the transcript and session identity ride along
 * on every event, whatever the event says.
 */
export function applyCommon(event: AgentEvent, payload: Payload): void {
  if (event.hookEvent === undefined) {
    event.hookEvent = text(payload, "hook_event_name", "hookEventName");
  }
  if (event.toolName === undefined) {
    event.toolName = text(payload, "tool_name", "toolName");
    const summary = toolSummaryOf(payload);
    if (summary !== undefined) event.toolSummary = summary;
  }
  if (event.sessionId === undefined) {
    const id = text(payload, "session_id", "sessionId");
    if (id !== undefined) event.sessionId = truncate(id, 200);
  }
  if (event.transcriptPath === undefined) {
    event.transcriptPath = text(payload, "transcript_path", "transcriptPath");
  }
}
