import type { DatabaseSync } from "node:sqlite";
import { submitConfirms } from "../collab/submit-confirm";
import {
  cardNoticeOf,
  clearCardNotice,
  setCardNotice,
} from "../agent/pending-cards";
import { clearLimitSuspect, setLimitSuspect } from "../agent/limit-suspect";
import { allocateSourceRevision, recordTrustedReport } from "../runs/reports";
import type { EventBus } from "../bus";
import { baseAgent, hasCapability } from "./capabilities";
import { withStalled } from "../agent/stalled";
import type { AgentEvent } from "./normalize";
import { normalizeAs, serializeEvent } from "./normalize";
import { type Current, emptyCurrent, reduce } from "./reduce";
import { isRunnerDone, readRunnerDone } from "./runner-done";
import type { HookService } from "./service";
import {
  type AgentStatusRow,
  answerApproval,
  findNodeOwner,
  getAgentStatus,
  insertApproval,
  settleApproval,
  settleOpenApprovals,
  stateSourceFor,
  upsertAgentStatus,
} from "./store";
import { providerReportsInternally } from "../agent/state-source";
import { validAgentId } from "../settings/custom-agents";
import { validNodeId } from "./auth";
import { notePrompt } from "../collab/prompt-sink";

/**
 * `POST /hook/{agentId}` — the one route every CLI's hooks reach.
 *
 * The contract is deliberately blunt, because the caller is a fire-and-forget
 * client with a 1.5s deadline that must never slow a turn down:
 *
 *   * **204** on anything we accepted, including a payload we did not
 *     understand and a node we have never heard of. A hook that got a 4xx
 *     would print an error into the user's terminal for no benefit.
 *   * **403** only for the two cases that mean something is wrong with the
 *     caller rather than the payload: a bad app bearer, and a node token that
 *     was minted with our key id but the wrong MAC.
 *   * **400** only for a body we cannot parse at all.
 *
 * Everything else — an unknown event, a `{"raw": "..."}` wrapper around
 * non-JSON stdin, an event for a node with no workspace — is silently dropped.
 */

export const HOOK_TOKEN_HEADER = "x-armadra-hook-token";
export const NODE_TOKEN_HEADER = "x-armadra-node-token";
export const CLIENT_REVISION_HEADER = "x-armadra-hook-client";

/** The envelope the hook client posts; `payload` is the CLI's stdin, untouched. */
export interface HookRequest {
  readonly nodeId?: unknown;
  readonly version?: unknown;
  readonly payload?: unknown;
  readonly pendingId?: unknown;
  /**
   * Set on the *second* post of a permission round trip: the client has
   * already printed this decision back to the CLI (contract §5.5).
   */
  readonly answered?: unknown;
  readonly terminalBinding?: unknown;
}

export interface TerminalBinding {
  readonly sessionId: string;
  readonly generation: number;
  readonly sourceRevision: string;
}

/**
 * A binding as posted: `sourceRevision` may be absent (contract §57.2), and
 * the core then allocates it.
 */
interface PostedBinding {
  readonly sessionId: string;
  readonly generation: number;
  readonly sourceRevision?: string;
}

function readBinding(raw: unknown): PostedBinding | undefined | "invalid" {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "object" || Array.isArray(raw)) return "invalid";
  const value = raw as Record<string, unknown>;
  // `deny_unknown_fields` on the Rust side: a binding with a key we do not
  // know is a client we do not know, and the report is dropped rather than
  // half-read.
  const keys = Object.keys(value);
  const allocated = !("sourceRevision" in value);
  if (
    keys.length !== (allocated ? 2 : 3) ||
    typeof value.sessionId !== "string" ||
    typeof value.generation !== "number" ||
    (!allocated && typeof value.sourceRevision !== "string")
  ) {
    return "invalid";
  }
  return {
    sessionId: value.sessionId,
    generation: value.generation,
    ...(allocated ? {} : { sourceRevision: value.sourceRevision as string }),
  };
}

/** What the ingest handler needs from the rest of the core. */
export interface IngestContext {
  readonly database: DatabaseSync;
  readonly bus: EventBus;
  readonly hooks: HookService;
  readonly log: {
    warn(message: string, detail?: unknown): void;
    debug(message: string, detail?: unknown): void;
  };
  /**
   * Called after an accepted report has been reduced and published: the
   * timeline's transcript tailer rings on it (设计 §5.1). Never throws into the
   * request.
   */
  readonly onHook?: (nodeId: string, event: AgentEvent) => void;
  /** Wall clock, injectable so the reducer's windows can be driven in tests. */
  readonly now?: () => Date;
}

/** The answer an ingest produces, in the shape the hook router sends. */
export interface IngestResult {
  readonly status: number;
  readonly body?: { readonly code: string; readonly message: string };
}

const ACCEPTED: IngestResult = { status: 204 };

export function ingest(
  context: IngestContext,
  pathAgentId: string,
  request: HookRequest,
  headers: Readonly<Record<string, string | undefined>>,
): IngestResult {
  const nodeId = typeof request.nodeId === "string" ? request.nodeId : "";
  if (!validNodeId(nodeId)) {
    // Not a 400: a malformed id is a broken client, and a broken client must
    // not make the CLI print anything.
    context.log.debug("hook report with an unusable node id", { nodeId });
    return ACCEPTED;
  }
  const verdict = context.hooks.verdict(nodeId, headers[NODE_TOKEN_HEADER]);
  if (verdict === "forged") {
    return {
      status: 403,
      body: {
        code: "forbidden",
        message:
          "The node token was minted by this core but does not match the node",
      },
    };
  }

  const owner = findNodeOwner(context.database, nodeId);
  if (owner === undefined) {
    // A node the canvas never created, or one that has been deleted. The CLI
    // is still running; there is simply nothing to attribute this to.
    context.log.debug("hook report for an unknown node", { nodeId });
    return ACCEPTED;
  }

  // A report from another CLI than the node's: `ARMADRA_NODE_ID` leaked into
  // a nested process, or the user started a different CLI by hand in the
  // node's terminal. Its hooks must not rewrite this node's state; dropped
  // like a report for an unknown node, without an error the CLI would print
  // (docs/design/canvas-launcher.md §12). A `custom:` entry compares as its
  // base CLI.
  if (
    validAgentId(pathAgentId) &&
    owner.agentId !== undefined &&
    baseAgent(owner.agentId) !== baseAgent(pathAgentId)
  ) {
    context.log.debug("hook report from another CLI than the node's", {
      nodeId,
      provider: pathAgentId,
      agentId: owner.agentId,
    });
    return ACCEPTED;
  }

  // The path names the provider whose hook fired; the session's own agent id
  // is the fallback for a client invoked without one.
  let provider = validAgentId(pathAgentId)
    ? pathAgentId
    : (owner.agentId ?? "claude");
  // A custom agent has no hooks of its own: the installed hook line runs
  // `armadra-hook <base>`, so the path says `claude` while the node is
  // `custom:…`. The node wins for attribution and its configured base picks
  // the parser (contract §24.1).
  let agentId = provider;
  if (owner.agentId?.startsWith("custom:") === true) {
    agentId = owner.agentId;
    provider = baseAgent(owner.agentId);
  }

  // 没有 hook 通道的 CLI（grok：状态由 core 内部读它的会话文件）：整条丢掉，先于
  // 下面的绑定——抽修订号会推进会话的计数器，一个不该来的上报不能耗它。
  if (!hasCapability(agentId, "hooks") || providerReportsInternally(provider)) {
    return ACCEPTED;
  }

  const posted = readBinding(request.terminalBinding);
  if (posted === "invalid") return ACCEPTED;
  let binding: TerminalBinding | undefined;
  if (posted !== undefined && posted.sourceRevision !== undefined) {
    const revision = Number(posted.sourceRevision);
    const usable =
      verdict === "verified" &&
      /^\d+$/.test(posted.sourceRevision) &&
      Number.isFinite(revision) &&
      revision > 0 &&
      isCurrentNodeSession(context.database, nodeId, posted, agentId);
    if (!usable) return ACCEPTED;
    binding = posted as TerminalBinding;
  } else if (posted !== undefined) {
    // No revision: the core draws one from the session's own counter, after
    // the same gates (contract §57.2). One it cannot draw (no counter file)
    // leaves the report without a binding, as the hook client's would be.
    if (verdict !== "verified") return ACCEPTED;
    const drawn = drawBinding(context, nodeId, agentId, posted);
    if (drawn === "refused") return ACCEPTED;
    binding = drawn;
  }

  const payload = request.payload ?? null;

  // A canvas runner's round ended (contract §15.5): not a state of this node,
  // so it skips the reducer. Only ama's adapter sends it, with a verified node
  // token; task-watch checks that this node is the task's coordinator.
  if (isRunnerDone(payload)) {
    const done = provider === "ama" ? readRunnerDone(payload) : undefined;
    if (done !== undefined && verdict === "verified") {
      context.bus.emit("runner.done", {
        workspaceId: owner.workspaceId,
        nodeId,
        ...done,
      });
    }
    return ACCEPTED;
  }

  const event = normalizeAs(provider, agentId, nodeId, payload);
  if (event === undefined) return ACCEPTED;

  event.verified = verdict === "verified";
  // Derived from the provider, not read out of the body. An in-process
  // extension and a forked hook client post the same JSON with the same
  // headers, so a payload that could name its own channel could name the
  // strongest one (协作通道 §3.2).
  event.stateSource = stateSourceFor(provider);
  const revisionHeader = Number(headers[CLIENT_REVISION_HEADER]);
  if (Number.isInteger(revisionHeader)) event.clientRevision = revisionHeader;
  // The envelope's pendingId is authoritative: only the client knows which
  // file it wrote the request to.
  if (typeof request.pendingId === "string" && request.pendingId !== "") {
    event.pendingId = request.pendingId;
  }

  if (typeof request.answered === "string") {
    recordAnswer(context, event, request.answered);
  }

  apply(context, owner.workspaceId, agentId, event, payload);
  settleReport(context, {
    nodeId,
    agentId,
    event,
    payload,
    verified: verdict === "verified",
    binding,
  });
  return ACCEPTED;
}

/**
 * Draws the source revision for a binding that came without one (contract
 * §57.2), after the gates a posted binding passes: the session must be the one
 * this node is running, for this agent. `"refused"` is a binding the gates
 * rejected; `undefined` is one that passed but has no counter to draw from, so
 * the report goes on without a binding.
 *
 * Shared by `ingest` (a hook client that posted `{sessionId, generation}`) and
 * {@link import("./report").reportInternal} (a core-side source that knows its
 * own terminal session).
 */
export function drawBinding(
  context: Pick<IngestContext, "database" | "hooks">,
  nodeId: string,
  agentId: string,
  posted: Pick<PostedBinding, "sessionId" | "generation">,
): TerminalBinding | undefined | "refused" {
  const usable =
    /^[A-Za-z0-9_-]{1,80}$/.test(posted.sessionId) &&
    Number.isSafeInteger(posted.generation) &&
    posted.generation >= 0 &&
    isCurrentNodeSession(context.database, nodeId, posted, agentId);
  if (!usable) return "refused";
  const revision = allocateSourceRevision(
    context.hooks.dataDir,
    posted.sessionId,
    posted.generation,
  );
  if (revision === undefined) return undefined;
  return {
    sessionId: posted.sessionId,
    generation: posted.generation,
    sourceRevision: String(revision),
  };
}

/**
 * What follows an applied report, the same for a posted one and a core-side
 * one: the coordinator's prompt follow-up, the timeline's doorbell, and the run
 * report a bound, verified source also writes. Never throws.
 */
export function settleReport(
  context: IngestContext,
  report: {
    readonly nodeId: string;
    readonly agentId: string;
    readonly event: AgentEvent;
    readonly payload: unknown;
    readonly verified: boolean;
    readonly binding?: TerminalBinding | undefined;
  },
): void {
  const { nodeId, event } = report;
  // A new turn's prompt: the coordinator's follow-up routing reads it for
  // work-item references (contract §93.4). Never throws into the request.
  if (
    report.verified &&
    event.newTurn === true &&
    event.lastMessage !== undefined
  ) {
    try {
      notePrompt(nodeId, event.lastMessage);
    } catch (error) {
      context.log.debug("prompt follow-up failed", { nodeId, error });
    }
  }
  // 新一轮开始：投递后的提交确认（契约 §131）。
  if (report.verified && event.newTurn === true) {
    submitConfirms().confirm(nodeId);
  }
  try {
    context.onHook?.(nodeId, event);
  } catch (error) {
    context.log.debug("timeline source hook failed", { nodeId, error });
  }
  if (report.binding !== undefined) {
    try {
      recordTrustedReport(
        context.database,
        report.binding,
        event,
        report.payload,
        context.bus,
      );
    } catch (error) {
      context.log.debug("运行关联报告无法持久化", {
        nodeId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

/**
 * Whether this binding names the terminal session the node is actually
 * running, and one that belongs to this agent.
 *
 * The Rust route asks the live terminal manager; the same question is
 * answerable from the row, which is what keeps the hook surface independent of
 * whether a backend is attached at this instant.
 */
function isCurrentNodeSession(
  database: DatabaseSync,
  nodeId: string,
  binding: Pick<TerminalBinding, "sessionId" | "generation">,
  agentId: string,
): boolean {
  const row = database
    .prepare(
      "SELECT agent_id, generation, status FROM terminal_sessions " +
        "WHERE id = ? AND owner_node_id = ?",
    )
    .get(binding.sessionId, nodeId) as Record<string, unknown> | undefined;
  if (row === undefined) return false;
  return (
    Number(row.generation) === binding.generation &&
    row.agent_id === agentId &&
    row.status === "running"
  );
}

/** Reduce → persist → publish. Split out so the sweep can reuse it. */
export function apply(
  context: IngestContext,
  workspaceId: string,
  agentId: string,
  event: AgentEvent,
  rawPayload: unknown,
): AgentStatusRow | undefined {
  if (event.kind === "subagent-start" || event.kind === "subagent-end") {
    if (!hasCapability(agentId, "subagent")) return undefined;
    // A subagent card is transient canvas state: published, never stored.
    context.bus.emit("workspace.event", {
      workspaceId,
      event: { type: "agent.subagent", event: serializeEvent(event) },
    });
    return undefined;
  }

  if (event.settlesApproval !== undefined) {
    const { pendingId, protocol, answer } = event.settlesApproval;
    const nowIso = (context.now ?? (() => new Date()))().toISOString();
    const settled =
      pendingId !== undefined
        ? [settleApproval(context.database, pendingId, answer, nowIso)]
        : protocol !== undefined
          ? settleOpenApprovals(
              context.database,
              event.nodeId,
              protocol,
              nowIso,
            )
          : [];
    for (const record of settled) {
      if (record === undefined) continue;
      context.bus.emit("workspace.event", {
        workspaceId,
        event: {
          type: "agent.approval",
          nodeId: event.nodeId,
          pendingId: record.id,
          request: {
            ...record,
            resolved: true,
            decision: record.answer ?? answer,
            answer: record.answer ?? answer,
            route: "none",
          },
        },
      });
    }
  }

  const existing = getAgentStatus(context.database, event.nodeId);
  const current: Current =
    existing === undefined
      ? emptyCurrent()
      : {
          state: existing.state,
          unread: existing.unread,
          sessionId: existing.sessionId,
          pendingId: existing.pendingId,
          stateSource: existing.stateSource,
          transcriptPath: existing.transcriptPath,
          sessionPhase: existing.sessionPhase,
          errored: existing.errored,
          interrupted: existing.interrupted,
          endedBy: existing.endedBy,
          blockReason: existing.blockReason,
          blockSource: existing.blockSource,
          blockResetsAt: existing.blockResetsAt,
          restored: existing.restored,
        };

  const now = (context.now ?? (() => new Date()))();
  const next = context.hooks.withMemory(event.nodeId, (memory) =>
    reduce(now.getTime(), current, memory, event),
  );
  if (next === undefined) return undefined;

  // Terminal-card notices (contract §127): the slot's "no record, and why" lasts
  // while the turn waits; a keys-not-confirmed notice lasts to the turn's end.
  if (event.cardNotice !== undefined) {
    setCardNotice(event.nodeId, event.cardNotice);
  } else if (event.kind === "session" || next.state === "done") {
    // A session start or end (grok exiting included) ends whatever was said about
    // the card on it.
    clearCardNotice(event.nodeId);
  } else if (next.state !== "waiting" && next.state !== "blocked") {
    const shown = cardNoticeOf(event.nodeId);
    if (shown === "unverified_version" || shown === "mode_excluded") {
      clearCardNotice(event.nodeId);
    }
  }

  // 「疑似」只活在内存里（契约 §134）：这一轮报了没核实的特征就记下，新一轮、
  // 任何别的上报、会话事件、真正定了状态的原因都撤掉。
  if (event.suspect !== undefined && next.blockReason === undefined) {
    setLimitSuspect(event.nodeId, event.suspect);
  } else if (event.kind === "session" || event.suspect === undefined) {
    clearLimitSuspect(event.nodeId);
  }

  const approval = next.state === "blocked" ? next.pendingId : undefined;
  const status = upsertAgentStatus(
    context.database,
    {
      nodeId: event.nodeId,
      workspaceId,
      agentId,
      state: next.state,
      stateSource: next.stateSource,
      unread: next.unread,
      sessionId: next.sessionId,
      pendingId: next.pendingId,
      verified: event.verified ?? false,
      transcriptPath: next.transcriptPath,
      sessionPhase: next.sessionPhase,
      errored: next.errored,
      interrupted: next.interrupted,
      endedBy: next.endedBy,
      blockReason: next.blockReason,
      blockSource: next.blockSource,
      blockResetsAt: next.blockResetsAt,
      lastEventAt: reportedTime(event.reportedAt, now),
    },
    now.toISOString(),
  );
  // Not a column: the message travels with the published copy only.
  const published: AgentStatusRow = {
    ...status,
    ...(next.lastMessage === undefined
      ? {}
      : { lastMessage: next.lastMessage }),
  };

  if (approval !== undefined) {
    // The raw hook payload is the audit record — it is what the CLI asked, in
    // the CLI's own words.
    try {
      const record = insertApproval(
        context.database,
        approval,
        event.nodeId,
        workspaceId,
        rawPayload,
        now.toISOString(),
      );
      context.bus.emit("workspace.event", {
        workspaceId,
        event: {
          type: "agent.approval",
          nodeId: event.nodeId,
          pendingId: approval,
          request: record,
        },
      });
    } catch (error) {
      context.log.warn("could not record the pending approval", { error });
    }
  }

  context.bus.emit("workspace.event", {
    workspaceId,
    event: {
      type: "agent.status",
      status: withStalled(published) as unknown as Readonly<
        Record<string, unknown>
      >,
    },
  });
  return published;
}

/**
 * The client already answered the CLI; we only close the audit record. A
 * double answer is expected (the user's own POST got there first) and is not
 * an error worth surfacing.
 */
function recordAnswer(
  context: IngestContext,
  event: AgentEvent,
  decision: string,
): void {
  if (event.pendingId === undefined) return;
  const outcome = answerApproval(
    context.database,
    event.pendingId,
    decision,
    "hook",
  );
  if (!outcome.ok && outcome.reason === "bad_request") {
    context.log.warn("could not record the hook's approval answer", {
      message: outcome.message,
    });
  }
}

/** 通道自己带的上报时间（取不出、或比现在还晚就用现在）。 */
function reportedTime(reportedAt: string | undefined, now: Date): string {
  const at = reportedAt === undefined ? NaN : Date.parse(reportedAt);
  return Number.isFinite(at) && at <= now.getTime()
    ? new Date(at).toISOString()
    : now.toISOString();
}
