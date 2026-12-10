import { describe, expect, it } from "vitest";

import {
  type AgentEvent,
  DONE,
  WORKING,
  newEvent,
  normalize,
  serializeEvent,
  stateEvent,
} from "./normalize";
import {
  type Current,
  type Memory,
  emptyCurrent,
  modelErrorEvent,
  newMemory,
  reduce,
} from "./reduce";

/**
 * 额度、限流、未登录（契约 §134）：各家归一化出来的事件，和 reducer 的三条规则。
 */

const EPOCH = 1_800_000_000_000;
const at = (seconds: number): number => EPOCH + seconds * 1000;

function current(overrides: Partial<Current> = {}): Current {
  return { ...emptyCurrent(), ...overrides };
}

function blockedByQuota(): Current {
  return current({
    state: "blocked",
    blockReason: "quota",
    blockSource: "hook",
    errored: true,
  });
}

function limited(reason: "quota" | "rate_limited" | "auth"): AgentEvent {
  const event = stateEvent("n", "claude", DONE);
  event.errored = true;
  event.blockReason = reason;
  event.blockSource = "hook";
  return event;
}

describe("normalizers", () => {
  it("claude: StopFailure names the class of the failure", () => {
    const event = normalize("claude", "n", {
      hook_event_name: "StopFailure",
      error: "rate_limit",
    });
    expect(event).toMatchObject({
      state: DONE,
      errored: true,
      blockReason: "rate_limited",
      blockSource: "hook",
    });
    expect(
      normalize("claude", "n", {
        hook_event_name: "StopFailure",
        error: "authentication_failed",
      })?.blockReason,
    ).toBe("auth");
    expect(
      normalize("claude", "n", {
        hook_event_name: "StopFailure",
        error: "billing_error",
      })?.blockReason,
    ).toBe("quota");
  });

  it("claude: an ordinary API failure is a failure and nothing more", () => {
    const event = normalize("claude", "n", {
      hook_event_name: "StopFailure",
      error: "server_error",
    });
    expect(event?.errored).toBe(true);
    expect(event?.blockReason).toBeUndefined();
    expect(event?.suspect).toBeUndefined();
  });

  it("claude: an unknown field shape falls back to the text, at display level", () => {
    const event = normalize("claude", "n", {
      hook_event_name: "StopFailure",
      last_assistant_message: "Claude usage limit reached. Resets at 3pm",
    });
    expect(event?.blockReason).toBeUndefined();
    expect(event?.suspect).toBe("quota");
  });

  it("codex: a failed Stop with limit text is only suspected", () => {
    const event = normalize("codex", "n", {
      hook_event_name: "Stop",
      error: "You've hit your usage limit",
    });
    expect(event).toMatchObject({ errored: true, suspect: "quota" });
    expect(event?.blockReason).toBeUndefined();
    const plain = normalize("codex", "n", {
      hook_event_name: "Stop",
      error: "stream disconnected",
    });
    expect(plain?.suspect).toBeUndefined();
  });

  it("opencode: the error name and statusCode decide", () => {
    const auth = normalize("opencode", "n", {
      event: "session.error",
      properties: { error: { name: "ProviderAuthError", data: {} } },
    });
    expect(auth).toMatchObject({ errored: true, blockReason: "auth" });
    const rate = normalize("opencode", "n", {
      event: "session.error",
      properties: { error: { name: "APIError", data: { statusCode: 429 } } },
    });
    expect(rate?.blockReason).toBe("rate_limited");
    const aborted = normalize("opencode", "n", {
      event: "session.error",
      properties: { error: { name: "MessageAbortedError" } },
    });
    expect(aborted?.blockReason).toBeUndefined();
    const other = normalize("opencode", "n", {
      event: "session.error",
      properties: { error: { name: "APIError", data: { statusCode: 500 } } },
    });
    expect(other?.blockReason).toBeUndefined();
  });

  for (const provider of ["pi", "omp", "ama"] as const) {
    it(`${provider}: agent_end with a structured error_kind decides, plain text is suspected`, () => {
      const structured = normalize(provider, "n", {
        hookEventName: "agent_end",
        stopReason: "error",
        errorKind: "quota",
      });
      expect(structured).toMatchObject({ errored: true, blockReason: "quota" });
      const text = normalize(provider, "n", {
        hookEventName: "agent_end",
        stopReason: "error",
        error: "429 Too Many Requests",
      });
      expect(text?.blockReason).toBeUndefined();
      expect(text?.suspect).toBe("rate_limited");
      const plain = normalize(provider, "n", {
        hookEventName: "agent_end",
        stopReason: "error",
        error: "tool crashed",
      });
      expect(plain).toMatchObject({ errored: true });
      expect(plain?.suspect).toBeUndefined();
    });
  }

  it("ama: error_kind and status from the host decide, in the three kinds", () => {
    for (const kind of ["quota", "rate_limited", "auth"] as const) {
      const end = normalize("ama", "n", {
        hookEventName: "agent_end",
        provider: "ama",
        stopReason: "error",
        errorKind: kind,
        status: 429,
      });
      expect(end).toMatchObject({
        state: DONE,
        errored: true,
        blockReason: kind,
        blockSource: "hook",
      });
      expect(end?.suspect).toBeUndefined();
    }
    const retry = normalize("ama", "n", {
      hookEventName: "auto_retry_start",
      provider: "ama",
      errorKind: "quota",
      status: 402,
    });
    expect(retry).toMatchObject({ state: WORKING, blockReason: "quota" });
  });

  it("ama: status alone decides; an older host without the fields falls back to text", () => {
    expect(
      normalize("ama", "n", {
        hookEventName: "agent_end",
        provider: "ama",
        stopReason: "error",
        status: 401,
      }),
    ).toMatchObject({ blockReason: "auth" });
    const old = normalize("ama", "n", {
      hookEventName: "agent_end",
      provider: "ama",
      stopReason: "error",
      error: "429 Too Many Requests",
    });
    expect(old?.blockReason).toBeUndefined();
    expect(old?.suspect).toBe("rate_limited");
  });

  it("pi: auto_retry_start stays working, a structured limit is only remembered", () => {
    const retry = normalize("pi", "n", {
      hookEventName: "auto_retry_start",
      errorKind: "rate_limited",
    });
    expect(retry?.state).toBe(WORKING);
    expect(retry?.blockReason).toBe("rate_limited");
  });

  it("copilot: a limit-shaped message is only suspected (unverified)", () => {
    const event = normalize("copilot", "n", {
      hookEventName: "errorOccurred",
      recoverable: false,
      error: { message: "Quota exceeded for this month" },
    });
    expect(event).toMatchObject({ errored: true, suspect: "quota" });
    expect(event?.blockReason).toBeUndefined();
  });

  it("serializes the reason but never the suspicion or its source", () => {
    const event = limited("quota");
    event.suspect = "auth";
    const json = serializeEvent(event);
    expect(json.blockReason).toBe("quota");
    expect("suspect" in json).toBe(false);
    expect("blockSource" in json).toBe(false);
  });
});

describe("reducer: a turn refused by the provider", () => {
  it("rule 1: a done carrying a reason becomes blocked, with no approval to answer", () => {
    const memory = newMemory();
    const next = reduce(
      at(0),
      current({ state: WORKING, pendingId: "stale" }),
      memory,
      limited("rate_limited"),
    );
    expect(next).toMatchObject({
      state: "blocked",
      pendingId: undefined,
      errored: true,
      interrupted: false,
      blockReason: "rate_limited",
      blockSource: "hook",
    });
  });

  it("an interrupt is not a limit", () => {
    const event = limited("quota");
    event.interrupted = true;
    const next = reduce(at(0), current({ state: WORKING }), newMemory(), event);
    expect(next?.state).toBe(DONE);
    expect(next?.blockReason).toBeUndefined();
  });

  it("rule 2: a new turn, a working report and a session event clear the reason", () => {
    const turn = stateEvent("n", "claude", WORKING);
    turn.newTurn = true;
    expect(reduce(at(10), blockedByQuota(), newMemory(), turn)).toMatchObject({
      state: WORKING,
      blockReason: undefined,
      errored: undefined,
    });

    // a plain working report after the holdoff
    const memory: Memory = { ...newMemory(), doneAt: at(0) };
    const working = stateEvent("n", "claude", WORKING);
    expect(reduce(at(10), blockedByQuota(), memory, working)).toMatchObject({
      state: WORKING,
      blockReason: undefined,
      blockSource: undefined,
    });

    const session = newEvent("n", "claude", "session");
    session.sessionPhase = "start";
    session.sessionId = "other";
    expect(
      reduce(at(10), blockedByQuota(), newMemory(), session),
    ).toMatchObject({ state: undefined, blockReason: undefined });
  });

  it("a late working report inside the holdoff cannot revive the turn", () => {
    const memory = newMemory();
    reduce(at(0), current({ state: WORKING }), memory, limited("quota"));
    const late = stateEvent("n", "claude", WORKING);
    expect(reduce(at(1), blockedByQuota(), memory, late)).toBeUndefined();
  });

  it("OpenCode's error then idle: the idle that follows does not clear the reason", () => {
    const idle = stateEvent("n", "opencode", DONE);
    idle.keepsVerdict = true;
    expect(reduce(at(1), blockedByQuota(), newMemory(), idle)).toBeUndefined();
  });

  it("an idle rescue cannot touch a limit block either", () => {
    const idle = stateEvent("n", "claude", DONE);
    idle.idle = true;
    expect(
      reduce(at(100), blockedByQuota(), newMemory(), idle),
    ).toBeUndefined();
  });

  it("a permission request after the limit replaces it", () => {
    const ask = stateEvent("n", "claude", "blocked");
    ask.pendingId = "p1";
    const next = reduce(at(100), blockedByQuota(), newMemory(), ask);
    expect(next).toMatchObject({
      state: "blocked",
      pendingId: "p1",
      blockReason: undefined,
    });
  });

  it("rule 3: a retry in flight changes nothing and is used if the CLI gives up", () => {
    const memory = newMemory();
    const retry = stateEvent("n", "pi", WORKING);
    retry.blockReason = "rate_limited";
    retry.blockSource = "hook";
    retry.modelError = true;
    const next = reduce(at(0), current({ state: WORKING }), memory, retry);
    expect(next?.state).toBe(WORKING);
    expect(next?.blockReason).toBeUndefined();
    expect(memory.pendingLimit).toMatchObject({ reason: "rate_limited" });

    const closed = modelErrorEvent("n", "pi", memory.pendingLimit);
    expect(closed.blockReason).toBe("rate_limited");
    const after = reduce(at(130), current({ state: WORKING }), memory, closed);
    expect(after).toMatchObject({
      state: "blocked",
      blockReason: "rate_limited",
      errored: true,
    });

    // Anything else the CLI says drops the remembered limit.
    const other = stateEvent("n", "pi", WORKING);
    reduce(at(131), current({ state: WORKING }), memory, other);
    expect(memory.pendingLimit).toBeUndefined();
  });

  it("modelErrorEvent without a remembered limit stays a plain failure", () => {
    const event = modelErrorEvent("n", "copilot");
    expect(event.blockReason).toBeUndefined();
    expect(event.endedBy).toBe("modelError");
  });
});
