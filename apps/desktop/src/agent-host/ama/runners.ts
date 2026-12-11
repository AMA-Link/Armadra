/**
 * `HostApi.runners`: ama's `task(agent=<id>)` as a node on the canvas
 * (completion architecture §5.3, contract §15.5).
 *
 * One runner per agent id the core launches — the built-ins and every
 * `custom:*` entry (`canvas help` lists them). With a host, ama runs no
 * external CLI of its own (its D17), so these are the only way a coordinator
 * hands work to claude or codex — and the user sees every one of them on the
 * board.
 *
 *   * `start` = `open-agent --agent <id> --task <prompt> --task-id <id>`: the
 *     core builds the node, links it, launches it and queues the task; the
 *     same `--task-id` answers the same node (ama retrying after a crash
 *     starts nothing twice). ama's `cwd` and `resume` go along as `--cwd` /
 *     `--resume`; one the core turns down (`cwd_outside_workspace`,
 *     `resume_unsupported`) is dropped and the call repeated, so the member
 *     starts in the workspace root or fresh instead of not at all.
 *   * `wait()` loops the `wait` verb until `done` or `failed`; `blocked` and
 *     `needsInput` only update ama's status line. `hostOffline` (contract
 *     §153.3) is told to ama explicitly: a permanent loss ends the task as
 *     failed with the cause, a temporary one is announced once and the wait
 *     goes on — **the runner never answers
 *     an approval**, a person does, on the canvas or in the member's terminal.
 *   * `send` = `send --to <node>` (queued like any other delivery); `stop` and
 *     an aborted `signal` = `interrupt` — the node stays on the board.
 *   * On ama ≥ 0.11.0 (host-api 1.1) every round's end comes back through
 *     `runners.onDone` and is reported to the core as `runner_done` with the
 *     board's task key, so the core settles the task row at once instead of
 *     waiting for its fallback sweep (contract §15.5). An older ama — also one
 *     on a remote host — has no `onDone`; nothing is subscribed and the core
 *     falls back to its events and sweep as before.
 *
 * The result text is the member's `task:<id>:result` post (the instruction is
 * appended to every prompt), else its `context summary`.
 *
 * `ama` is one of them: since `@armadra/agent` 0.6.7 a host runner whose id
 * is `ama` is called for `task(agent="ama")` (another ama node on the board),
 * while ama's own sub-agent types (`general` / `explore` / `plan`) stay
 * in-process sub-sessions.
 */

import { randomUUID } from "node:crypto";
import type {
  HostApi,
  HostRunner,
  RunnerDoneEvent,
  RunnerHandle,
  SubagentEvent,
  SubagentRunRequest,
} from "@armadra/agent/host";
import type { JsonValue } from "../../hook-client/json.js";
import {
  type ControlAnswer,
  callContext,
  callControl,
  report,
} from "./client.js";

/** The built-ins a runner is registered for, `ama` included (see the header). */
export const BUILTIN_RUNNER_IDS = [
  "ama",
  "claude",
  "codex",
  "opencode",
  "pi",
  "omp",
  "copilot",
] as const;

/** Seconds one `wait` call holds; the HTTP budget adds a margin. */
export const WAIT_TIMEOUT_SECONDS = 30;
const WAIT_BUDGET_MS = (WAIT_TIMEOUT_SECONDS + 15) * 1000;
/** Consecutive unanswered `wait` calls before the task is given up. */
export const MAX_UNREACHABLE = 10;
const RETRY_MS = 2000;
/** The status-line key; one per task. */
const STATUS_KEY = "armadra-task";
/** The hook event a finished round is reported as (`/hook/ama`). */
export const RUNNER_DONE_EVENT = "runner_done";
/** Started handles remembered for `runner_done`; the oldest go first. */
const MAX_TRACKED = 256;

type PermissionMode = SubagentRunRequest["mode"];

/**
 * ama 请求的档位（`SubagentRunRequest.tier`，@armadra/agent 0.22 起）原样转成
 * `open-agent --tier`；解释交给 core（`model` 同给时 `model` 优先）。
 * 0.21 的类型里没有这个字段，所以用一个窄的本地类型读，两边都能编译。
 */
function tierArg(request: SubagentRunRequest): Record<string, JsonValue> {
  const tier = (request as { readonly tier?: unknown }).tier;
  return typeof tier === "string" && tier !== "" ? { tier } : {};
}

/**
 * 派发声明（设计稿 §2.1、§3.1）：`SubagentRunRequest` 的 `expect`（字符串数组）、
 * `owns`、`run`、`isolation === "worktree"` 原样转成同名参数。探测式：这些字段在
 * 当前的 ama 类型里还没有，缺了就不传，核心照旧同目录、不校验；等 @armadra/agent
 * 加上之后这里不用再改。
 */
function deliveryArgs(request: SubagentRunRequest): Record<string, JsonValue> {
  const present = request as {
    readonly expect?: unknown;
    readonly owns?: unknown;
    readonly run?: unknown;
    readonly isolation?: unknown;
  };
  const texts = (value: unknown): string[] =>
    Array.isArray(value)
      ? value.filter(
          (entry): entry is string => typeof entry === "string" && entry !== "",
        )
      : [];
  const expect = texts(present.expect);
  const owns = texts(present.owns);
  return {
    ...(expect.length === 0 ? {} : { expect }),
    ...(owns.length === 0 ? {} : { owns }),
    ...(typeof present.run === "string" && present.run !== ""
      ? { run: present.run }
      : {}),
    ...(present.isolation === "worktree" ? { worktree: "auto" } : {}),
    ...helperArgs(request),
    ...forkArgs(request),
  };
}

/**
 * 成员加帮手（契约 §140）：`SubagentRunRequest.helper`（`verifier` / `writer`）原样转成
 * `--helper`。探测式：旧版 ama 的类型里没有这个字段，缺了就不传。
 */
function helperArgs(request: SubagentRunRequest): Record<string, JsonValue> {
  const helper = (request as { readonly helper?: unknown }).helper;
  return helper === "verifier" || helper === "writer" ? { helper } : {};
}

/**
 * 分叉（契约 §141）：`SubagentRunRequest.fork` 是字符串（分叉来源的会话引用）原样转成
 * `--fork`。探测式：旧版 ama 没有这个字段就不传。
 */
function forkArgs(request: SubagentRunRequest): Record<string, JsonValue> {
  const fork = (request as { readonly fork?: unknown }).fork;
  return typeof fork === "string" && fork !== "" ? { fork } : {};
}

/**
 * Cross-machine dispatch (contract §152.7): ama's `task(host=, at=)` becomes
 * `open-agent --host --at`, verbatim. The machine name and the start point are
 * the core's to resolve; every refusal (`host_offline`, `checkout_missing`, …)
 * goes back to ama as the core worded it. `at` without `host` is not sent: the
 * core would turn it down, and ama's own `task` already refuses that.
 * Probing, like the fields above: an older ama has neither field.
 */
function hostArgs(request: SubagentRunRequest): Record<string, JsonValue> {
  const present = request as { readonly host?: unknown; readonly at?: unknown };
  const text = (value: unknown): string =>
    typeof value === "string" ? value.trim() : "";
  const host = text(present.host);
  if (host === "") return {};
  const at = text(present.at);
  return { host, ...(at === "" ? {} : { at }) };
}

/** ama's permission mode → the canvas CLI's (§5.3's table). */
export function canvasMode(mode: PermissionMode): string {
  switch (mode) {
    case "plan":
      return "plan";
    case "auto-edit":
      return "auto-edit";
    case "auto":
    case "full-auto":
      return "full-auto";
    default:
      return "default";
  }
}

/** The idempotency key: ama's task id is per session, the board's is global. */
export function taskKey(sessionId: string, taskId: string | undefined): string {
  const clean = (value: string): string =>
    value.replace(/[^A-Za-z0-9._-]/g, "").slice(0, 60);
  const session = clean(sessionId) || "session";
  const task = clean(taskId ?? "") || randomUUID().slice(0, 13);
  return `${session}:${task}`.slice(0, 100);
}

/** The post key a round's result comes back under. */
export function resultKeyFor(key: string, round: number): string {
  return round <= 1 ? `task:${key}:result` : `task:${key}:result:${round}`;
}

/** The line appended to every prompt: how the member reports back. */
export function resultInstruction(
  coordinatorNodeId: string,
  key: string,
): string {
  return (
    `When done, report the result with: armadra-hook canvas post --to ${coordinatorNodeId} ` +
    `--key ${key} --body '<result; file paths>' (or the canvas_post tool). ` +
    `完成后用这个键回报结果。`
  );
}

export interface RunnerDeps {
  readonly coordinatorNodeId: string;
  readonly sessionId: () => string;
  readonly control: typeof callControl;
  readonly context: typeof callContext;
  readonly setStatus: (key: string, text?: string) => void;
  readonly log: HostApi["log"];
  /** Retry pause after an unanswered call; tests shorten it. */
  readonly retryMs?: number;
  /** Told the board's task key of every handle `start` answers. */
  readonly track?: (handleId: string, key: string) => void;
  /** Sends a `/hook/ama` report; tests replace it. */
  readonly report?: (payload: Record<string, JsonValue>) => Promise<unknown>;
}

interface WaitAnswer {
  status:
    "running" | "done" | "failed" | "blocked" | "needsInput" | "hostOffline";
  since: string;
  /** Present with `status: "hostOffline"` (contract §153.3). */
  hostOffline?: { hostId?: string; permanent?: boolean; cause?: string };
  events: {
    type: string;
    state?: string;
    key?: string;
    body?: string;
  }[];
  approvalId?: string;
  reason?: string;
  result?: { text: string };
}

const ZERO_USAGE = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
} as unknown as Awaited<ReturnType<RunnerHandle["wait"]>>["usage"];

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted === true) {
      resolve();
      return;
    }
    const timer = setTimeout(done, ms);
    function done(): void {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    signal?.addEventListener("abort", done, { once: true });
  });
}

function refusalText(answer: ControlAnswer): string {
  if (answer.kind === "refused") return `${answer.message} (${answer.code})`;
  if (answer.kind === "unreachable") return answer.error;
  return "";
}

/** One canvas member: the handle ama holds for the task. */
class CanvasTask implements RunnerHandle {
  private since = "";
  private round = 1;
  private turns = 0;
  private lastState = "";
  /** The host-offline notice for this stretch was already handed to ama. */
  private offlineTold = false;

  constructor(
    readonly id: string,
    private readonly runnerId: string,
    private readonly key: string,
    private readonly request: SubagentRunRequest,
    private readonly deps: RunnerDeps,
  ) {}

  async send(text: string): Promise<void> {
    this.round += 1;
    const body = `${text}\n\n${resultInstruction(
      this.deps.coordinatorNodeId,
      resultKeyFor(this.key, this.round),
    )}`;
    const answer = await this.deps.control("send", {
      to: this.id,
      body,
      key: `task:${this.key}:send:${this.round}`.slice(0, 128),
    });
    if (answer.kind !== "ok") throw new Error(refusalText(answer));
  }

  async stop(): Promise<void> {
    // Only the turn stops; the node stays where a person can see it.
    await this.deps.control("interrupt", { to: this.id });
  }

  async wait(): Promise<Awaited<ReturnType<RunnerHandle["wait"]>>> {
    const signal = this.request.signal;
    let unreachable = 0;
    try {
      for (;;) {
        if (signal.aborted) {
          await this.stop().catch(() => undefined);
          return this.finish("aborted", "The task was stopped.", true);
        }
        const answer = await this.deps.control(
          "wait",
          {
            task: this.key,
            node: this.id,
            ...(this.since === "" ? {} : { since: this.since }),
            timeout: String(WAIT_TIMEOUT_SECONDS),
          },
          WAIT_BUDGET_MS,
        );
        if (answer.kind === "unreachable") {
          unreachable += 1;
          if (unreachable >= MAX_UNREACHABLE) {
            return this.finish("failed", answer.error, true);
          }
          await sleep(this.deps.retryMs ?? RETRY_MS, signal);
          continue;
        }
        unreachable = 0;
        if (answer.kind === "refused") {
          return this.finish("failed", refusalText(answer), true);
        }
        const body = answer.body.result as WaitAnswer | undefined;
        if (body === undefined || typeof body.status !== "string") {
          return this.finish("failed", "wait answered no status", true);
        }
        this.since = body.since;
        this.report(body);
        if (body.status !== "hostOffline") this.offlineTold = false;
        switch (body.status) {
          case "hostOffline": {
            const offline = body.hostOffline ?? {};
            const where =
              offline.hostId === undefined ? "its host" : offline.hostId;
            if (offline.permanent === true) {
              // The host is not coming back (removed, switched off, refused
              // the link): waiting longer only hides it. Say so and end.
              const cause =
                offline.cause === undefined ? "" : ` (${offline.cause})`;
              return this.finish(
                "failed",
                `The canvas member's host ${where} is offline for good${cause}; the task cannot finish there. Re-dispatch it to another host.`,
                true,
              );
            }
            if (!this.offlineTold) {
              this.offlineTold = true;
              this.notifyOffline(where);
            }
            continue;
          }
          case "done": {
            const text =
              body.result?.text ??
              (await this.deps.context("summary", { node: this.id })) ??
              "";
            return this.finish("completed", text, false);
          }
          case "failed":
            return this.finish(
              "failed",
              `The canvas member did not finish (${body.reason ?? "failed"}).`,
              true,
            );
          default:
            continue;
        }
      }
    } finally {
      this.deps.setStatus(this.statusKey());
    }
  }

  private statusKey(): string {
    return `${STATUS_KEY}:${this.key}`;
  }

  /** A temporary host loss is told once per stretch; the wait goes on. */
  private notifyOffline(where: string): void {
    try {
      this.request.onEvent({
        type: "text",
        delta: `The canvas member's host ${where} is offline for now; the session keeps running there and ama keeps waiting.\n`,
      });
    } catch {
      // A listener's failure is not the task's.
    }
  }

  /** Status line and progress events; `blocked` is shown, never answered. */
  private report(answer: WaitAnswer): void {
    if (answer.status === "blocked") {
      this.deps.setStatus(
        this.statusKey(),
        `${this.request.taskId ?? "task"}: 等人审批 / awaiting approval`,
      );
    } else if (answer.status === "needsInput") {
      this.deps.setStatus(
        this.statusKey(),
        `${this.request.taskId ?? "task"}: 等人回复 / awaiting input`,
      );
    } else if (answer.status === "hostOffline") {
      this.deps.setStatus(
        this.statusKey(),
        `${this.request.taskId ?? "task"}: 主机离线 / host offline`,
      );
    } else {
      this.deps.setStatus(this.statusKey());
    }
    for (const event of answer.events) {
      const mapped = this.eventOf(event);
      if (mapped === undefined) continue;
      try {
        this.request.onEvent(mapped);
      } catch {
        // A listener's failure is not the task's.
      }
    }
  }

  private eventOf(
    event: WaitAnswer["events"][number],
  ): SubagentEvent | undefined {
    if (event.type === "status" && typeof event.state === "string") {
      const previous = this.lastState;
      this.lastState = event.state;
      if (event.state === "working" && previous !== "working") {
        this.turns += 1;
        return { type: "turn", turn: this.turns };
      }
      return undefined;
    }
    if (event.type === "post" && typeof event.body === "string") {
      return { type: "text", delta: `${event.body}\n` };
    }
    return undefined;
  }

  private finish(
    status: "completed" | "failed" | "aborted",
    text: string,
    isError: boolean,
  ): Awaited<ReturnType<RunnerHandle["wait"]>> {
    return {
      text,
      usage: ZERO_USAGE,
      stopReason: status === "completed" ? "end_turn" : status,
      isError,
      status,
      ...(this.request.taskId === undefined
        ? {}
        : { taskId: this.request.taskId }),
      sessionRef: { runner: this.runnerId, sessionId: this.id },
    } as Awaited<ReturnType<RunnerHandle["wait"]>>;
  }
}

function describeRunner(agentId: string): string {
  return agentId.startsWith("custom:")
    ? `Canvas node running the custom agent ${agentId.slice(7)}; the user sees and can steer it on the board.`
    : `Canvas node running ${agentId} (its own login, model and permissions); the user sees and can steer it on the board.`;
}

/** Why an optional `open-agent` argument was left out, for ama's log. */
const FALLBACK_NOTES: Record<string, string> = {
  "permission-mode": "no such permission mode; using its default",
  cwd: "the directory is not usable on the board; starting in the workspace root",
  resume: "this CLI cannot resume that session; starting fresh",
};

/**
 * The argument a refusal is about, when leaving it out is safe: a CLI without
 * that mode falls back to its default, which is never wider than full-auto or
 * auto-edit — `plan` is the one mode whose fallback would be wider, so it is
 * not retried; a directory outside the workspace (or a remote one) starts in
 * the workspace root; a session the CLI cannot resume starts fresh.
 */
function droppable(
  code: string,
  mode: string,
  present: Record<string, JsonValue>,
  remote = false,
): string | undefined {
  // On another machine the session file is not there (§152.2): the refusal is
  // ama's to see, not something to start fresh over.
  if (remote && code === "resume_unsupported") return undefined;
  const name =
    code === "permission_mode_unsupported" && mode !== "plan"
      ? "permission-mode"
      : code === "cwd_outside_workspace" || code === "cwd_unsupported"
        ? "cwd"
        : code === "resume_unsupported"
          ? "resume"
          : undefined;
  return name !== undefined && name in present ? name : undefined;
}

/** `{ "item-title": … }` from the first line of a prompt, or nothing. */
function itemTitle(prompt: string): Record<string, JsonValue> {
  const line = prompt
    .split("\n")
    .map((part) => part.trim())
    .find((part) => part !== "");
  return line === undefined
    ? {}
    : { "item-title": [...line].slice(0, 80).join("") };
}

/** The runner for one agent id. */
export function canvasRunner(agentId: string, deps: RunnerDeps): HostRunner {
  return {
    id: agentId,
    description: describeRunner(agentId),
    async start(request: SubagentRunRequest): Promise<RunnerHandle> {
      const key = taskKey(deps.sessionId(), request.taskId);
      const prompt = `${request.prompt}\n\n${resultInstruction(
        deps.coordinatorNodeId,
        resultKeyFor(key, 1),
      )}`;
      const shortId = request.taskId ?? key.slice(-8);
      const args: Record<string, JsonValue> = {
        agent: agentId,
        task: prompt,
        "task-id": key,
        // The ledger's one-line title: the first line of the dispatch text.
        ...itemTitle(request.prompt),
        name: `${agentId.replace(/^custom:/, "")} · ${shortId}`.slice(0, 80),
        ...(request.model === undefined ? {} : { model: request.model }),
        ...tierArg(request),
        ...deliveryArgs(request),
        ...hostArgs(request),
      };
      // A directory of the dispatcher's machine means nothing on another one:
      // the target machine's worker picks the root (§152.2).
      const remote = args.host !== undefined && args.host !== "local";
      const mode = canvasMode(request.mode);
      // What the core may turn down, each with its own code; dropping one is
      // never wider than keeping it (§5.3).
      const optional: Record<string, JsonValue> = {
        ...(mode === "default" ? {} : { "permission-mode": mode }),
        // 要自己的 worktree 时不传目录：成员的终端开在检出里（`--cwd` 与
        // `--worktree` 互斥）。
        ...(request.cwd === undefined ||
        request.cwd === "" ||
        remote ||
        args.worktree === "auto"
          ? {}
          : { cwd: request.cwd }),
        ...(request.resume === undefined || request.resume === ""
          ? {}
          : { resume: request.resume }),
      };
      let answer = await deps.control("open-agent", { ...args, ...optional });
      for (;;) {
        if (answer.kind !== "refused") break;
        const dropped = droppable(answer.code, mode, optional, remote);
        if (dropped === undefined) break;
        deps.log("info", `${agentId}: ${FALLBACK_NOTES[dropped]}`);
        delete optional[dropped];
        answer = await deps.control("open-agent", { ...args, ...optional });
      }
      if (answer.kind !== "ok") throw new Error(refusalText(answer));
      const result = answer.body.result as { id?: unknown } | undefined;
      if (typeof result?.id !== "string") {
        throw new Error("open-agent answered no node id");
      }
      deps.track?.(result.id, key);
      return new CanvasTask(result.id, agentId, key, request, deps);
    },
  };
}

/** One finished round as the `/hook/ama` payload; no result text. */
export function runnerDonePayload(
  event: RunnerDoneEvent,
  key: string,
  sessionId: string,
): Record<string, JsonValue> {
  return {
    hookEventName: RUNNER_DONE_EVENT,
    provider: "ama",
    sessionId,
    taskId: key,
    round: event.round,
    status: event.status,
    isError: event.isError,
    endedAt: event.endedAt,
  };
}

/**
 * The agent ids the core lists in `canvas help`: the built-ins and the
 * `custom:*` entries, **minus the ones the user switched off in the settings**
 * (contract §97). `undefined` = the core did not answer a list (unreachable,
 * an older core): the caller then falls back to the built-ins.
 */
export async function listedAgentIds(
  control: typeof callControl = callControl,
): Promise<string[] | undefined> {
  const answer = await control("help", {});
  if (answer.kind !== "ok") return undefined;
  const agents = (answer.body.result as { agents?: unknown } | undefined)
    ?.agents;
  if (!Array.isArray(agents)) return undefined;
  const builtin = new Set<string>(BUILTIN_RUNNER_IDS);
  return agents.filter(
    (id): id is string =>
      typeof id === "string" &&
      (builtin.has(id) || /^custom:[A-Za-z0-9._-]{1,64}$/.test(id)),
  );
}

/**
 * Registers a runner for every agent the core lists (`canvas help`) — an agent
 * the user switched off is not listed, so ama never sees it as a `task` target.
 * The built-ins stand in when the core gives no list. Answers the unregister
 * function; a runtime without `HostApi.runners` (older ama) gets nothing and
 * keeps its own `task`.
 *
 * The list is read when ama starts. Switching an agent off later does not
 * unregister a runner already provided; the core refuses the dispatch
 * (`AGENT_DISABLED`) and the next ama session no longer sees it.
 */
export function provideRunners(
  api: Pick<HostApi, "env" | "runners" | "session" | "ui" | "log">,
  overrides: Partial<RunnerDeps> = {},
): () => void {
  const runners = api.runners;
  const nodeId = api.env.ARMADRA_NODE_ID?.trim();
  if (runners === undefined || nodeId === undefined || nodeId === "") {
    return () => {};
  }
  const deps: RunnerDeps = {
    coordinatorNodeId: nodeId,
    sessionId: () => api.session.id(),
    control: callControl,
    context: callContext,
    setStatus: (key, text) => api.ui.setStatus(key, text),
    log: api.log,
    ...overrides,
  };
  const releases: (() => void)[] = [];
  let disposed = false;
  const provided = new Set<string>();
  const keys = new Map<string, string>();
  const runnerDeps: RunnerDeps = {
    ...deps,
    track: (handleId, key) => {
      keys.delete(handleId);
      keys.set(handleId, key);
      if (keys.size > MAX_TRACKED) {
        const oldest = keys.keys().next().value;
        if (oldest !== undefined) keys.delete(oldest);
      }
    },
  };
  const provide = (id: string): void => {
    if (disposed) return;
    try {
      releases.push(runners.provide(canvasRunner(id, runnerDeps)));
      provided.add(id);
    } catch (error) {
      api.log("warn", `could not provide the ${id} runner`, error);
    }
  };
  // host-api 1.1: a round's end as an event. Feature-detected, so an older ama
  // (local or on a remote host) subscribes nothing and behaves as before.
  if (typeof runners.onDone === "function") {
    try {
      releases.push(
        runners.onDone((event) => {
          if (disposed || !provided.has(event.runner)) return;
          // The handle id is the member's node, recorded at `start`; the
          // session may have moved on since, so it is only the fallback.
          const sessionId = deps.sessionId();
          const key =
            keys.get(event.sessionId) ??
            (event.taskId === undefined
              ? undefined
              : taskKey(sessionId, event.taskId));
          if (key === undefined) return;
          const send = deps.report ?? report;
          void send(runnerDonePayload(event, key, sessionId)).catch(
            () => undefined,
          );
        }),
      );
    } catch (error) {
      api.log("warn", "could not subscribe to runner completions", error);
    }
  }
  void listedAgentIds(deps.control)
    .catch(() => undefined)
    .then((ids) => {
      for (const id of ids ?? BUILTIN_RUNNER_IDS) provide(id);
    });
  return () => {
    disposed = true;
    for (const release of releases.splice(0)) {
      try {
        release();
      } catch {
        // Already gone.
      }
    }
  };
}
