/**
 * The canvas, context and browser verbs as a tool table: tool name, one-line
 * description, JSON Schema for the arguments, and the route the call goes to.
 *
 * Two programs read it and neither may keep a copy: `armadra-hook mcp`
 * (`tools/list`) and the `ama` adapter's tool registry. The core's ACP
 * permission handler reads it too (`core/acp/own-tools.ts`, contract §98);
 * the page only needs the names, which `@armadra/shared`'s
 * `ARMADRA_MCP_TOOLS` lists in the same order (`own-tools.test.ts`
 * compares). A `tools/call` is one `POST <path>` with the body
 * `armadra-hook canvas|context|browser` would have sent — `{nodeId, args}`
 * where `args` is {@link toWireArgs} of the input — so the runtime cannot tell
 * the three callers apart.
 *
 * Where each part comes from:
 *
 *   * **Browser** verbs are generated from `core/browser/verb-spec.ts`, the
 *     runtime's own list, which imports nothing.
 *   * **Canvas** and **context** verbs are written out below, keyed by the
 *     runtime's verb types (`collab/control/index.ts::VERBS`,
 *     `collab/context-link.ts::VERBS`). The keys are checked by the compiler —
 *     a verb added to either list without a row here does not build — and the
 *     enum values and the route set by `verbs.test.ts`. Those modules are only
 *     imported as *types*: the hook client is a small bundle and must not drag
 *     the core's database and agent registry in with it.
 *
 * Argument names are the wire's flag names (`permission-mode`, `dry-run`),
 * not camelCase: they are what the runtime reads out of `args`, and the CLI
 * sends exactly these.
 */

import type { VERBS as CONTEXT_VERB_LIST } from "../core/collab/context-link.js";
import type { ControlVerb } from "../core/collab/control/index.js";
import {
  BROWSER_VERB_SPECS,
  flagsOf,
  type BrowserFlagSpec,
} from "../core/browser/verb-spec.js";
import {
  BOARD_KIND_ENV,
  SESSION_BOARD_HIDDEN_VERBS,
  hiddenOnSessionBoard,
} from "../core/collab/control/session-board-verbs.js";
import type { JsonValue } from "./json.js";

export { BOARD_KIND_ENV, SESSION_BOARD_HIDDEN_VERBS };

export type ContextVerb = (typeof CONTEXT_VERB_LIST)[number];

/** The subset of JSON Schema the table uses. */
export interface JsonSchema {
  type?: "object" | "string" | "integer" | "boolean" | "array";
  description?: string;
  enum?: readonly string[];
  items?: JsonSchema;
  properties?: Record<string, JsonSchema>;
  required?: readonly string[];
  additionalProperties?: boolean;
  minimum?: number;
  minItems?: number;
}

export type VerbGroup = "canvas" | "context" | "browser";

export interface VerbTool {
  /** `canvas_open_agent`: `[A-Za-z0-9_]`, unique across the table. */
  readonly name: string;
  readonly group: VerbGroup;
  /** The verb as the runtime spells it (`open-agent`). */
  readonly verb: string;
  /** The hook-endpoint route: `/control/<verb>`, `/context-link/<verb>`, `/browser/<verb>`. */
  readonly path: string;
  readonly description: string;
  /** Always `{type: "object", properties, additionalProperties: false}`. */
  readonly inputSchema: JsonSchema;
  /**
   * `"session"`: the caller adds `sessionId` and `generation` from
   * `ARMADRA_SESSION_ID` / `ARMADRA_SESSION_GENERATION`, the way
   * `armadra-hook canvas` does, and never takes them from the model.
   */
  readonly binding?: "session";
  /** Browser verbs: run under the long budget (`BROWSER_TIMEOUT_MS`). */
  readonly long?: boolean;
}

// ---------------------------------------------------------------------------
// Schema helpers

const str = (description: string): JsonSchema => ({
  type: "string",
  description,
});
const int = (description: string, minimum?: number): JsonSchema => ({
  type: "integer",
  description,
  ...(minimum === undefined ? {} : { minimum }),
});
const bool = (description: string): JsonSchema => ({
  type: "boolean",
  description,
});
const oneOf = (values: readonly string[], description: string): JsonSchema => ({
  type: "string",
  enum: values,
  description,
});
const strings = (description: string, minItems?: number): JsonSchema => ({
  type: "array",
  items: { type: "string" },
  description,
  ...(minItems === undefined ? {} : { minItems }),
});

const DRY_RUN = bool("validate only; the board is not changed");

/**
 * Enum values the runtime owns. Copied rather than imported for the reason in
 * the header; `verbs.test.ts` compares each with its source.
 */
export const ENUMS = {
  /** `canvas/validation.ts::EDGE_ROLES` */
  edgeRoles: ["peer", "supervises"],
  /** `dependencies/store.ts::DEPENDENCY_CONDITIONS` */
  afterTurn: ["current", "next"],
  /** `@armadra/shared` `WORK_ITEM_REPORT_STATES` */
  reportStates: ["progress", "waiting", "ready", "blocked", "failed"],
  /** `@armadra/shared` `WORK_ITEM_STAGES` */
  itemStages: [
    "person/delivery",
    "person/answer",
    "person/review",
    "person/blocked",
    "person/failed",
    "working/queued",
    "idle",
    "working",
  ],
  /** `collab/router-replies.ts::REPLY_PURPOSES` */
  notifyPurposes: ["answer", "result", "attention"],
  /** `collab/skill.ts::SKILL_TOPICS` */
  helpTopics: ["coordinator", "worker", "browser", "naming", "agents"],
  /** `collab/wake.ts::INBOX_WAKE_MODES` */
  inboxWake: ["off", "notify", "deliver"],
  /** `collab/control/board.ts::NODE_PALETTE` */
  palette: [
    "#0a84ff",
    "#32d74b",
    "#ffd60a",
    "#ff453a",
    "#bf5af2",
    "#6ac4dc",
    "#ff9f0a",
  ],
} as const;

interface Row {
  readonly description: string;
  readonly properties?: Record<string, JsonSchema>;
  readonly required?: readonly string[];
  readonly binding?: "session";
}

/** The agent-launch options `open-agent` and `team` share. */
const LAUNCH_OPTIONS: Record<string, JsonSchema> = {
  origin: str(
    "the person's original request, verbatim; recorded as the work item's origin (defaults to the task)",
  ),
  "permission-mode": str(
    "permission mode for the new CLI; only modes that CLI supports are accepted",
  ),
  after: strings(
    "node ids to wait for before the task is sent; a comma-separated string also works",
  ),
  "after-turn": oneOf(
    ENUMS.afterTurn,
    "wait for the upstream's current turn (default) or its next successful one",
  ),
  ttl: int("minutes to wait for the dependencies; default one day", 1),
  "inbox-wake": oneOf(
    ENUMS.inboxWake,
    "what an idle node does with unread canvas mail",
  ),
  host: str(
    "dispatch to another machine: its name or id from the machines the person set up, or local; the project must already have a registered checkout there (canvas_host_checkout). Refused with a stable code when the machine is unknown, off, offline, outdated or the repository is not ready: stop and ask the person, never push or clone yourself",
  ),
  at: str(
    "with host: the starting point on that machine, a branch or a commit that is already pushed (default: your current branch and HEAD)",
  ),
  run: str(
    "run id shared by members dispatched together (1–100 characters, as --task-id); open-agent members with a run that edit files get their own worktree by default; team mints one when omitted",
  ),
  expect: strings(
    "delivery requirement, repeatable: commit (worktree clean, new commits since dispatch), files=<path,…> (these files exist), note (the report must explain), none (drop the default). Recorded now; checked when the member reports",
  ),
  owns: strings(
    "paths or globs this member owns, up to 16; overlap with another member of the run is warned about at dispatch, not refused",
  ),
  access: oneOf(
    ["write", "read"],
    "write (default; read when the permission mode is plan) or read; only members that write get a worktree by default",
  ),
  helpers: oneOf(
    ["off", "verifier", "any"],
    "coordinator only: the helpers each member may add (default: this node's setting, which only a person changes); can only lower it, a higher value is refused (helpers_exceeds_setting)",
  ),
  "no-worktree": bool(
    "stay in the dispatcher's directory even where an own worktree would be the default",
  ),
  "no-carry": bool(
    "a new worktree starts from HEAD instead of carrying the dispatcher's uncommitted changes",
  ),
  "ignore-limit": bool(
    "dispatch even though that CLI has a member stopped on a quota or login limit; only for when you know the limit has lifted. Every other preflight refusal stays",
  ),
};

// ---------------------------------------------------------------------------
// Canvas verbs (`/control/<verb>`)

const CANVAS: Record<ControlVerb, Row> = {
  help: {
    description:
      "Short collaboration guide and the canvas verbs this runtime answers; with `topic`, the reference text for one role or situation.",
    properties: {
      topic: oneOf(
        ENUMS.helpTopics,
        "reference to read: coordinator (events, end reasons), worker (report, ask, handback), browser, naming (names, text from stdin or a file)",
      ),
    },
  },
  post: {
    description:
      "Store a handoff message for a linked agent; it reads it with `inbox`.",
    properties: {
      to: str("the recipient: a linked node's id, name or title"),
      key: str("idempotency key, so a retry is not a second message"),
      body: str(
        "the message, 1–2000 characters; cite results by number (#m<seq>, #<item>:r<n>) instead of pasting them",
      ),
      ref: strings(
        "strict references to pass on (#<item>, #<item>:r<n>, #<item>:h, #m<seq>); refused unless you can see each one",
      ),
    },
    required: ["to", "key", "body"],
  },
  inbox: {
    description: "Read your pending messages without acknowledging them.",
    properties: {
      limit: int("how many, 1–32 (default 10)", 1),
      after: int("only messages after this sequence number", 0),
      id: str(
        "read one message by number (m<seq>) or id: yours, or one that was passed on to you by reference; does not acknowledge",
      ),
    },
  },
  ack: {
    description:
      "Acknowledge one received message (id), or, as the coordinator, one event from `events` (event): acknowledging means you handled it, not that you saw it.",
    properties: {
      id: str("the message id from `inbox`"),
      event: str("the coordinator event id from `events`; use instead of id"),
    },
    binding: "session",
  },
  "handoff-read": {
    description:
      "Read the handoff a peer approved for this session: a task brief by default, the frozen bundle as JSON with format=json, or the source conversation with part=transcript.",
    properties: {
      id: str("the handoff id"),
      part: oneOf(
        ["brief", "transcript"],
        "brief (default), or transcript: the source conversation from its start up to the frozen boundary, page by page",
      ),
      format: oneOf(
        ["md", "json"],
        "brief only. md (default): the task brief; json: the frozen bundle",
      ),
      cursor: int("transcript: continue from this `nextCursor` (default 0)", 0),
      limit: int("transcript: at most this many entries per page", 1),
      raw: bool("transcript: the original lines of the same range"),
    },
    required: ["id"],
    binding: "session",
  },
  list: {
    description: "List the nodes on this board and how they link to you.",
  },
  "open-terminal": {
    description: "Open a plain terminal node next to this one.",
    properties: { title: str("node title"), "dry-run": DRY_RUN },
  },
  "open-agent": {
    description:
      "Open an agent node, link it as your sub, and give it a first task once it reports idle.",
    properties: {
      agent: str(
        "agent id from the list `canvas_help` answers (custom ones look like custom:<id>); an agent the user switched off is refused",
      ),
      task: str("the first task, sent when the node is idle"),
      ref: strings(
        "strict references to pass on (#<item>, #<item>:r<n>, #<item>:h, #m<seq>); refused unless you can see each one",
      ),
      title: str("node title"),
      "item-title": str(
        "one-line title for the work item, at most 80 characters (default: --title)",
      ),
      model: str("model alias, 1–120 characters"),
      tier: str(
        "light / standard / strong / max; ignored when --model is given or the agent has no mapping",
      ),
      worktree: str(
        "a worktree name or path; the node goes in that checkout's Frame (created if missing, from a snapshot that carries your uncommitted changes). auto: always an own worktree on branch armadra/<item>; none: your directory",
      ),
      cwd: str(
        "a directory inside the workspace to start in, relative to its root or absolute",
      ),
      resume: str(
        "continue that CLI's own session: its session id, or a same-CLI member's node id",
      ),
      fork: str(
        "start from a copy of a session: self, or a linked node whose transcript is shared. Same CLI with native fork support forks the session (answer fork.mode native); otherwise the new node starts cold with a pointer to read the source transcript (fork.mode handoff, with the reason). Not with --resume",
      ),
      candidate: str(
        "coordinator only: dispatch this accepted intake candidate (auto sources only; not with --origin)",
      ),
      helper: oneOf(
        ["verifier", "writer"],
        "member only, when the task head allows helpers: the kind of helper to add (verifier reads a snapshot and only reports; writer has its own worktree); refused with helpers_off otherwise",
      ),
      ...LAUNCH_OPTIONS,
      "dry-run": DRY_RUN,
    },
    required: ["agent"],
  },
  "open-browser": {
    description:
      "Open a browser node linked to this one; drive it with the browser tools.",
    properties: {
      url: str("first address to open"),
      title: str("node title"),
      "dry-run": DRY_RUN,
    },
  },
  sticky: {
    description: "Put a sticky note on the board.",
    properties: {
      title: str("note title"),
      content: str("note text, up to 20000 characters"),
      "dry-run": DRY_RUN,
    },
  },
  link: {
    description:
      "Link two nodes; supervises means `from` is the main and `to` the sub.",
    properties: {
      from: str("source node id or title (default: this node)"),
      to: str("target node id or title"),
      role: oneOf(
        ENUMS.edgeRoles,
        "peer (default for a new link) or supervises",
      ),
      "name-from": str("short name to give the source node"),
      "name-to": str("short name to give the target node"),
      name: str("alias of name-to"),
      "dry-run": DRY_RUN,
    },
    required: ["to"],
  },
  rename: {
    description: "Retitle a node or set its short name on the board.",
    properties: {
      node: str("node id or title (default: this node)"),
      title: str("new title"),
      handle: str("new short name"),
      "no-handle": bool("clear the short name"),
    },
  },
  color: {
    description: "Set a node's colour from the board palette.",
    properties: {
      color: oneOf(ENUMS.palette, "palette colour"),
      node: str("node id or title (default: this node)"),
    },
    required: ["color"],
  },
  interrupt: {
    description: "Stop the current turn of a linked agent below or beside you.",
    properties: {
      to: str("a linked node's id, name or title"),
      "dry-run": DRY_RUN,
    },
    required: ["to"],
  },
  close: {
    description: "Close a node; asks the person first when it has live work.",
    properties: {
      node: str("node id or title"),
      "dry-run": DRY_RUN,
    },
    required: ["node"],
  },
  send: {
    description:
      "Type a message into a linked agent's terminal and press Enter; queued while it is busy. Branch on `outcome` and `code`, never on the prose.",
    properties: {
      to: str("a linked node's id, name or title"),
      body: str(
        "the message; cite another message or report by number (#m<seq>, #<item>:r<n>, #<item>:h) instead of pasting it",
      ),
      ref: strings(
        "strict references to pass on (#<item>, #<item>:r<n>, #<item>:h, #m<seq>); refused unless you can see each one",
      ),
      key: str("idempotency key"),
      "no-queue": bool("refuse instead of queueing when the target is busy"),
      interrupt: bool("stop the target's current turn first"),
      unverified: bool(
        "send to a terminal with no state adapter, on PTY observation alone",
      ),
      "dry-run": DRY_RUN,
    },
    required: ["to", "body"],
  },
  outbox: {
    description: "Your deliveries still waiting to be sent.",
    properties: {
      to: str("only those to this node"),
      limit: int("how many (default 20)", 1),
    },
  },
  cancel: {
    description: "Drop one queued delivery.",
    properties: { id: str("the queued id from `send` or `outbox`") },
    required: ["id"],
  },
  team: {
    description:
      "Open up to 6 agents at once, optionally chained or gathered, each linked as your sub.",
    properties: {
      member: strings(
        'one per agent: "AGENT[@MODEL]|TITLE|TASK[|worktree=DIR|auto|none][|cwd=DIR][|resume=SESSION][|expect=commit|files=A,B|note|none][|owns=GLOB,…][|access=read|write][|helpers=off|verifier|any][|host=MACHINE]"',
        1,
      ),
      cwd: str(
        "default directory inside the workspace for members without their own cwd= or worktree=",
      ),
      chain: bool("each member waits for the previous one"),
      gather: str('"AGENT|TITLE|TASK" for one more that waits for all'),
      candidate: str(
        "coordinator only: dispatch this accepted intake candidate (auto sources only)",
      ),
      ...LAUNCH_OPTIONS,
      "dry-run": DRY_RUN,
    },
    required: ["member"],
  },
  "workflow-propose": {
    description:
      "Propose a reusable workflow draft (roles, links, prompt/collect/gate steps); a person confirms it.",
    properties: {
      draft: {
        type: "object",
        description:
          "the draft JSON: version, title, params, roles, links, steps, source",
        additionalProperties: true,
      },
      "dry-run": DRY_RUN,
    },
    required: ["draft"],
  },
  "workflow-verdict": {
    description:
      "Report the verification result of the workflow collect step you run: pass, or one issue per line as '<roleId>: <problem>' (no role = every source role). Run the checks listed in your inbox first.",
    properties: {
      pass: bool("the checks passed"),
      issue: {
        type: "array",
        items: { type: "string" },
        description:
          "repeatable, at most 16, each at most 500 characters: '<roleId>: <problem>'",
      },
      step: str(
        "the collect step id; only when you verify several steps at once",
      ),
      "dry-run": DRY_RUN,
    },
    required: [],
  },
  "workflow-run": {
    description:
      "Start a project workflow file (.ama/workflows/<file>.md) on this board; the core reads the file itself. Answers {runId, templateId, templateVersion, status, url}. Never answers the run's gates.",
    properties: {
      file: str("the workflow file id: the file name without .md"),
      hash: str(
        "sha256 of the file text you read; a different current hash is refused with workflow_file_changed",
      ),
      params: {
        type: "object",
        description: "workflow parameter values, name to string",
        additionalProperties: true,
      },
      "run-id": str(
        "a stable UUID for this start; a repeat with the same id answers the run already started instead of starting another (safe retry)",
      ),
      "dry-run": DRY_RUN,
    },
    required: ["file"],
  },
  wait: {
    description:
      "Long-poll a task opened with open-agent --task-id: answers {status, since, events}; status is running, done, failed, blocked, needsInput or hostOffline (the member's machine is unreachable: its session keeps running there, queued messages wait for it; hostOffline.permanent says whether to stop waiting and reassign). Once ended it also has endReason: reported, unreported, error, exited, lost, start_failed, stopped or host_lost (error and exited may be retried once; lost must not be retried automatically; host_lost means the machine no longer has the session, dispatch again). A member with declared expect requirements that ends a turn without reporting first answers running + endReason unreported (core nudged it once); a second quiet end answers failed + unreported and the item goes to a person. Never answer the member's approvals for it.",
    properties: {
      task: str("the task id given to open-agent --task-id"),
      node: str("the task's node id (optional check)"),
      since: str("the `since` from the previous answer; omit the first time"),
      timeout: int(`seconds to wait for news, 0–60 (default 30)`, 0),
    },
    required: ["task"],
  },
  report: {
    description:
      "Report on your work item: state progress, waiting, ready (awaiting review), blocked or failed. human-action sets the one question a person must answer (omit to keep it, clear-action to remove it). If the dispatch declared delivery requirements, commit first: ready is checked and refused with delivery_rejected (nothing recorded) until they hold. Not for progress chatter to the coordinator.",
    properties: {
      state: oneOf(ENUMS.reportStates, "where the work stands"),
      summary: str("what happened, at most 300 characters"),
      "human-action": str(
        "one concrete question for a person; replaces the open one",
      ),
      "clear-action": bool("drop the open question"),
      item: str(
        "the work item id (default: the only one in progress under this node)",
      ),
      pr: str(
        "the pull request you opened for this item: its number or web URL; Armadra then reads its reviews, comments and CI and forwards them to you as external material, and ends the item when it is merged or closed",
      ),
    },
    required: ["state", "summary"],
  },
  handback: {
    description:
      "Hand a follow-up on your work item back to the coordinator; once per item.",
    properties: {
      item: str("the work item id"),
      reason: str("why, at most 100 characters"),
    },
    required: ["item", "reason"],
  },
  items: {
    description:
      "Read the work-item ledger: one line per item (id, title, node, stage, last report, open question), person/* stages first. --item gives one item with its report history and the origin text in segments.",
    properties: {
      stage: oneOf(ENUMS.itemStages, "only items in this stage"),
      item: str("one item's detail"),
      id: str(
        "read by reference number: <item>, <item>:r<n> (one report) or <item>:h (a handback); yours, or passed on to you",
      ),
      "bind-pr": str(
        "coordinator only, with item: watch a pull request (number or web URL) on that item; the member gets its reviews, comments and CI, the item does not end with it",
      ),
      limit: int("rows per page, 1–50 (default 20)", 1),
      offset: int(
        "list: rows to skip; with item: byte position to continue the origin text from",
        0,
      ),
    },
  },
  events: {
    description:
      "Read the unacknowledged coordinator events (reports, handbacks, stalls, finished tasks, follow-ups, inbox notes), oldest first. Acknowledge each handled one with ack --event; an unacknowledged event shows up on the next card.",
    properties: { limit: int("how many, 1–50 (default 20)", 1) },
  },
  notify: {
    description:
      "Coordinator only: tell the person one thing about a work item you dispatched. purpose result (the item is awaiting review), attention (text must contain the item's open question verbatim) or answer (needs --followup EVENT-ID of a person's follow-up). Progress is refused; once per target.",
    properties: {
      purpose: oneOf(ENUMS.notifyPurposes, "why you are speaking"),
      item: str("the work item id"),
      text: str(
        "what to tell the person, at most 100 characters (attention: at most 300)",
      ),
      followup: str("answer only: the followup event id you are answering"),
      run: str(
        "result only: append the integration branch of this run (default: your only merged integration)",
      ),
    },
    required: ["purpose", "item", "text"],
  },
  intake: {
    description:
      "Coordinator only: unclaimed issues / pull requests from your sources. No arguments lists undecided candidates; --candidate ID reads the person's rules and the thread (external material); add --verdict accept|skip --reason TEXT to decide once (deciding acknowledges the event); --rules reads the rules only.",
    properties: {
      candidate: str("the candidate id"),
      verdict: oneOf(["accept", "skip"], "your decision, judged by the rules"),
      reason: str("one line, at most 100 characters"),
      rules: bool("read the rules file only"),
      limit: int("how many candidates to list (1–50, default 20)", 1),
    },
  },
  ask: {
    description:
      "Worker: ask the node that dispatched you (your supervisor) one question when the task is unclear and you cannot proceed. Answers [askId]; the reply arrives later as a message in your terminal, so end your turn or work on something else. With no supervisor it fails: use report --state waiting --human-action instead.",
    properties: { question: str("one question, at most 2000 characters") },
    required: ["question"],
  },
  reply: {
    description:
      "Supervisor: answer a worker's question (the ask id is in the message you were given). Answer it yourself when the task or the person's instructions settle it; otherwise relay the question to a person verbatim and reply with their answer. Permission requests and a CLI's own questions go only to a person. Once per question.",
    properties: {
      ask: str("the ask id from the question"),
      body: str("the answer, at most 2000 characters"),
      ref: strings(
        "strict references to pass on (#<item>, #<item>:r<n>, #<item>:h, #m<seq>); refused unless you can see each one",
      ),
    },
    required: ["ask", "body"],
  },
  model: {
    description:
      "Supervisor: switch a member you dispatched (or one of its helpers) to another model in place, e.g. after it hit a quota or rate limit. The session is kept: a terminal member is restarted on the same session and gets a one-line prompt to continue; nothing is re-sent. Refused while the member is mid-turn (interrupt first), waiting on a person's prompt, or a person is typing. With list it only answers the current model, other models of the same CLI and other installed CLIs. Switching to another CLI is not done here: dispatch another member.",
    properties: {
      to: str("the member's id, name or title"),
      model: str("the model name to switch to, at most 120 characters"),
      reason: str("why, at most 100 characters; shown to the person"),
      list: bool("only list what it could switch to"),
      "dry-run": DRY_RUN,
    },
    required: ["to"],
  },
  agents: {
    description:
      "Read-only: the agents you may dispatch and what each can do right now: installed, version, per driver (terminal / acp) whether it is available and whether it can take a dispatched task, login, a quota or rate limit a running member is stopped on, and its models. Look before open-agent or team; a dispatch to an agent that cannot take it is refused with a reason and up to three alternatives, without starting anything.",
    properties: {
      agent: str("only this agent's row (an id from canvas_help's agents)"),
    },
  },
  integrate: {
    description:
      "Coordinator: merge the branches of the members you dispatched in one run into an integration branch (armadra/<run>), in a checkout of its own under .worktrees/_integrate-<run>. Your checkout, branch and working tree are never touched, and nothing is pushed. Members are merged in dependency order; only items whose delivery passed and whose branch has not moved since are merged, the rest are skipped with a reason. On a conflict it stops, hands the conflict back to the member to resolve in its own checkout, and answers status conflicted; call integrate again after the member reports ready. Safe to repeat: merged items are skipped.",
    properties: {
      run: str("the run id (the team's run, or the --run you dispatched with)"),
      into: str(
        "integration branch name; only read the first time, default armadra/<run>",
      ),
      items: str(
        "comma-separated work item ids to merge; default all of the run",
      ),
      resolver: str(
        "on a conflict, hand it to this member instead of the item's own",
      ),
      check: bool(
        "after merging, run the check command the person configured for this workspace; only its exit code is recorded",
      ),
      "dry-run": bool("only judge each item; nothing is merged"),
    },
    required: ["run"],
  },
  "host-checkout": {
    description:
      "Where this project lives on another machine: list the registered checkouts (no options), register one (host + path: an absolute path to the repository there, whose remote must be the same repository as this workspace's), or remove one (host + remove). Nothing is cloned or pushed. A person confirms when you run from a paired machine. Needed before open-agent or team with host.",
    properties: {
      host: str("the machine's name or id"),
      path: str("absolute path of the project's checkout on that machine"),
      remove: bool("remove the registration for host"),
    },
  },
};

// ---------------------------------------------------------------------------
// Context verbs (`/context-link/<verb>`)

const NODE = str(
  "which linked node: its id, name or title (defaults to the only link)",
);

const CONTEXT: Record<ContextVerb, Row> = {
  list: { description: "List the nodes linked to this one." },
  summary: {
    description: "A ≤2 KB digest of a linked node; read this first.",
    properties: { node: NODE },
  },
  transcript: {
    description:
      "The linked node's transcript, 20 entries by default, capped at 32 KB.",
    properties: {
      node: NODE,
      n: int("how many entries", 1),
      since: bool("only what is new since your last read"),
      before: int("page back: the entries before this position", 0),
      offset: int("file node: continue from this byte", 0),
      full: bool("lift the 32 KB cap, up to max-kb"),
      "max-kb": int("with full: the cap in KB, at most 64", 1),
    },
  },
  terminal: {
    description:
      "The linked node's terminal screen, 40 lines by default (max 200).",
    properties: { node: NODE, n: int("how many lines", 1) },
  },
};

// ---------------------------------------------------------------------------
// Browser verbs (`/browser/<verb>`), generated

/** Value placeholders in `verb-spec.ts` that stand for a whole number. */
const NUMERIC_VALUES = new Set(["N", "MS", "PX"]);

function browserFlag(flag: BrowserFlagSpec): JsonSchema {
  if (flag.value === undefined) return bool(flag.help);
  const scalar: JsonSchema = NUMERIC_VALUES.has(flag.value)
    ? { type: "integer" }
    : { type: "string" };
  return flag.repeat === true
    ? { type: "array", items: scalar, description: flag.help }
    : { ...scalar, description: flag.help };
}

// ---------------------------------------------------------------------------
// The table

const PATH_PREFIX: Record<VerbGroup, string> = {
  canvas: "/control/",
  context: "/context-link/",
  browser: "/browser/",
};

export function toolName(group: VerbGroup, verb: string): string {
  return `${group}_${verb.replace(/[^A-Za-z0-9]+/g, "_")}`;
}

function object(row: Row): JsonSchema {
  return {
    type: "object",
    properties: row.properties ?? {},
    ...(row.required === undefined || row.required.length === 0
      ? {}
      : { required: row.required }),
    additionalProperties: false,
  };
}

function fromRows(group: VerbGroup, rows: Record<string, Row>): VerbTool[] {
  return Object.entries(rows).map(([verb, row]) => ({
    name: toolName(group, verb),
    group,
    verb,
    path: `${PATH_PREFIX[group]}${encodeURIComponent(verb)}`,
    description: row.description,
    inputSchema: object(row),
    ...(row.binding === undefined ? {} : { binding: row.binding }),
  }));
}

function browserTools(): VerbTool[] {
  return BROWSER_VERB_SPECS.map((spec) => {
    const properties: Record<string, JsonSchema> = {};
    for (const flag of flagsOf(spec)) properties[flag.name] = browserFlag(flag);
    return {
      name: toolName("browser", spec.name),
      group: "browser" as const,
      verb: spec.name,
      path: `${PATH_PREFIX.browser}${encodeURIComponent(spec.name)}`,
      description: spec.help,
      inputSchema: object({ description: spec.help, properties }),
      long: true,
    };
  });
}

/** Every tool, canvas first, then context, then browser. */
export const VERB_TOOLS: readonly VerbTool[] = [
  ...fromRows("canvas", CANVAS),
  ...fromRows("context", CONTEXT),
  ...browserTools(),
];

/** 这块板上该列的工具（`kind` 缺省或不是 `sessions` 就是全部）。 */
export function toolsForBoardKind(
  kind: string | undefined,
  tools: readonly VerbTool[] = VERB_TOOLS,
): readonly VerbTool[] {
  if (kind !== "sessions") return tools;
  return tools.filter(
    (tool) =>
      tool.group !== "browser" &&
      !(tool.group === "canvas" && hiddenOnSessionBoard(tool.verb)),
  );
}

export function toolByName(name: string): VerbTool | undefined {
  return VERB_TOOLS.find((tool) => tool.name === name);
}

/**
 * Turns a tool call's arguments into the `args` object the route takes.
 *
 * The CLI only ever puts strings, booleans and arrays of strings on the wire,
 * and several runtime readers only accept those (`Args.text` ignores a
 * number), so numbers become their decimal text. A key the schema does not
 * declare, or a value of the wrong kind, is refused here rather than sent:
 * the model gets a precise error instead of a verb that silently ignored it.
 * A `false` boolean is dropped — the CLI cannot send one either.
 */
export function toWireArgs(
  tool: VerbTool,
  input: unknown,
): { ok: Record<string, JsonValue> } | { error: string } {
  if (input === undefined || input === null) input = {};
  if (typeof input !== "object" || Array.isArray(input)) {
    return { error: `${tool.name}: arguments must be an object` };
  }
  const properties = tool.inputSchema.properties ?? {};
  const out: Record<string, JsonValue> = {};
  for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
    const schema = properties[key];
    if (schema === undefined) {
      return { error: `${tool.name}: unknown argument \`${key}\`` };
    }
    const converted = convert(schema, value);
    if (converted === undefined) {
      return {
        error: `${tool.name}: \`${key}\` must be ${describeType(schema)}`,
      };
    }
    if (converted === false) continue;
    out[key] = converted;
  }
  for (const key of tool.inputSchema.required ?? []) {
    if (!(key in out)) {
      return { error: `${tool.name}: missing required argument \`${key}\`` };
    }
  }
  return { ok: out };
}

function convert(schema: JsonSchema, value: unknown): JsonValue | undefined {
  switch (schema.type) {
    case "boolean":
      return typeof value === "boolean" ? value : undefined;
    case "integer":
      if (typeof value === "number" && Number.isSafeInteger(value))
        return String(value);
      return typeof value === "string" && /^[+-]?\d+$/.test(value.trim())
        ? value
        : undefined;
    case "string":
      if (typeof value !== "string") return undefined;
      return schema.enum === undefined || schema.enum.includes(value)
        ? value
        : undefined;
    case "array": {
      const items = Array.isArray(value) ? value : [value];
      const out: string[] = [];
      for (const item of items) {
        const converted = convert(schema.items ?? { type: "string" }, item);
        if (typeof converted !== "string") return undefined;
        out.push(converted);
      }
      return out;
    }
    case "object":
      // 一份结构化的文档（`workflow-propose --draft`）原样过去；命令行上来的
      // 是它的 JSON 字符串，动词两种都收。
      if (typeof value === "string") return value;
      return value !== null &&
        typeof value === "object" &&
        !Array.isArray(value)
        ? (value as JsonValue)
        : undefined;
    default:
      return undefined;
  }
}

function describeType(schema: JsonSchema): string {
  if (schema.enum !== undefined) return `one of ${schema.enum.join(", ")}`;
  if (schema.type === "array")
    return `a list of ${describeType(schema.items ?? { type: "string" })}s`;
  return `a ${schema.type ?? "value"}`;
}
