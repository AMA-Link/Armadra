import {
  type AgentEvent,
  BLOCKED,
  DONE,
  type Payload,
  WAITING,
  WORKING,
  applyCommon,
  applyLimit,
  field,
  flag,
  number,
  sessionEvent,
  stateEvent,
  summaryOfInput,
  text,
} from "./event";

/**
 * Pi and Oh My Pi extension payloads — 协作通道 §3.3.
 *
 * One module for both: OMP is a fork of Pi's extension API and the overlap is
 * nearly total, so the difference is an alias table rather than a second
 * parser. The generated extension posts the flat `hookEventName` shape the
 * other adapters use, which is why `applyCommon` works here unchanged.
 *
 * Two mappings deserve their own sentence:
 *
 *   * **settling.** `agent_settled` (Pi) and `session_stop` (OMP 18.x) are the
 *     only events that mean "the CLI is genuinely idle" rather than "between
 *     two of its own steps", so they are the ones that carry `idle`.
 *     `agent_end` closes the turn but does not claim idleness — Pi can start
 *     another loop straight after it, and OMP even says so with
 *     `willContinue`.
 *   * **compaction.** `session_compact`, `auto_compaction_end` and
 *     `model_select` say nothing about what the node is doing and are
 *     deliberately dropped: reporting `working` for a background compaction
 *     would drag an idle node out of the state the idle gate reads.
 *
 * `tool_call` is observed and never blocked. Pi lets a handler stop a tool,
 * but Armadra's permission semantics are "the CLI is asking"; §3.5 forbids
 * manufacturing a dialog the CLI never opened.
 */
const OMP_ASK_TOOL = "ask";

/** Custom agents keep their base's reports, so `provider` names OMP for them. */
function isOmpAsk(agentId: string, payload: Payload): boolean {
  return (
    (agentId === "omp" || text(payload, "provider", "provider") === "omp") &&
    text(payload, "tool_name", "toolName") === OMP_ASK_TOOL
  );
}

export function normalize(
  nodeId: string,
  agentId: string,
  payload: Payload,
): AgentEvent | undefined {
  const hook = text(payload, "hook_event_name", "hookEventName");
  if (hook === undefined) return undefined;

  let event: AgentEvent;
  switch (hook) {
    case "session_start":
      event = sessionEvent(nodeId, agentId, "start");
      break;
    case "session_shutdown":
      event = sessionEvent(nodeId, agentId, "end");
      break;
    case "before_agent_start":
      event = stateEvent(nodeId, agentId, WORKING);
      event.newTurn = true;
      event.lastMessage = text(payload, "prompt", "prompt");
      break;
    // `input` is not subscribed by the installer — the prompt already arrives
    // with `before_agent_start` — but a user who registers it by hand should
    // not put the node into an unknown state.
    case "tool_call":
    case "tool_execution_start":
      // OMP's `ask` waits for the person with no event of its own.
      if (isOmpAsk(agentId, payload)) {
        event = stateEvent(nodeId, agentId, WAITING);
        event.awaitingInput = true;
        event.askKind = OMP_ASK_TOOL;
        break;
      }
      event = stateEvent(nodeId, agentId, WORKING);
      break;
    case "tool_result":
    case "tool_execution_end":
      event = stateEvent(nodeId, agentId, WORKING);
      if (isOmpAsk(agentId, payload)) event.questionClosed = true;
      break;
    case "agent_start":
    case "turn_start":
    case "turn_end":
    case "tool_execution_update":
    case "input":
      event = stateEvent(nodeId, agentId, WORKING);
      break;
    // The CLI is retrying a failed request: still working. A limit-shaped error
    // is only remembered, for when it gives up (contract §133).
    case "auto_retry_start":
      event = stateEvent(nodeId, agentId, WORKING);
      applyLimit(event, limitInput(agentId, payload));
      break;
    case "agent_end":
      // OMP schedules its own continuation and says so; the turn is not over
      // for the user, so it must not enter the done holdoff.
      if (flag(payload, "will_continue", "willContinue") === true) {
        return stateEvent(nodeId, agentId, WORKING);
      }
      event = stateEvent(nodeId, agentId, DONE);
      {
        const reason = text(payload, "stop_reason", "stopReason");
        event.lastMessage = reason;
        if (reason === "error") {
          event.errored = true;
          applyLimit(event, limitInput(agentId, payload));
        }
        if (reason === "aborted") {
          event.interrupted = true;
          event.questionClosed = true;
        }
      }
      break;
    case "agent_settled":
    case "session_stop":
      event = stateEvent(nodeId, agentId, DONE);
      event.idle = true;
      break;
    // Raised by ama and OMP, observed only (§3.5 keeps the adapter
    // observational): the wait shows on the canvas, the answer stays the
    // CLI's own prompt.
    case "tool_approval_requested":
      event = stateEvent(nodeId, agentId, BLOCKED);
      event.askKind = text(payload, "tool_name", "toolName");
      break;
    case "tool_approval_resolved":
      event = stateEvent(nodeId, agentId, WORKING);
      break;
    // Events that say nothing about the node's state: see the module note.
    default:
      return undefined;
  }

  if (event.askKind === undefined) {
    event.askKind = text(payload, "tool_name", "toolName");
  }
  event.hookEvent = TIMELINE_HOOK[hook];
  event.toolName = text(payload, "tool_name", "toolName");
  if (event.toolName !== undefined) {
    const summary = summaryOfInput(
      field(payload, "tool_input", "toolInput") ??
        field(payload, "input", "args"),
    );
    if (summary !== undefined) event.toolSummary = summary;
  }
  event.toolUseId = text(payload, "tool_use_id", "toolCallId");
  applyCommon(event, payload);
  return event;
}

/**
 * What a Pi-family failure says. ama's host reports a structured `error_kind` and
 * `status` once armadra-agent sends them (older builds do not); the text is the
 * fallback and stays at display level.
 */
function limitInput(agentId: string, payload: Payload) {
  const failure = field(payload, "error", "error");
  return {
    agentId: baseOf(agentId, payload),
    kind: text(payload, "error_kind", "errorKind"),
    status: number(payload, "status", "status"),
    text:
      (typeof failure === "string"
        ? failure
        : text(failure, "message", "message")) ??
      text(payload, "error_message", "errorMessage") ??
      text(payload, "message", "message"),
  };
}

/** Custom agents keep their base's reports, so `provider` names the family. */
function baseOf(agentId: string, payload: Payload): string {
  return text(payload, "provider", "provider") ?? agentId;
}

/**
 * The hook name the timeline's activity layer reads (`PreToolUse`…), for each
 * native event. Timeline-only: `hookEvent` never leaves the process. Events
 * absent here carry no activity of their own.
 */
const TIMELINE_HOOK: Record<string, string | undefined> = {
  before_agent_start: "UserPromptSubmit",
  tool_call: "PreToolUse",
  tool_execution_start: "PreToolUse",
  tool_result: "PostToolUse",
  tool_execution_end: "PostToolUse",
  tool_approval_requested: "PermissionRequest",
  tool_approval_resolved: "PostToolUse",
  agent_end: "Stop",
  agent_settled: "Stop",
  session_stop: "Stop",
};
