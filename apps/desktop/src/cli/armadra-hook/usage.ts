/**
 * The command-surface constants.
 *
 * The browser part of `USAGE` and `BROWSER_VERBS` come from the runtime's verb
 * list (`core/browser/verb-spec.ts`, which imports nothing, so the hook stays
 * a small program); the rest is written out here.
 */

import { VERB_NAMES, browserUsage } from "../../core/browser/verb-spec.js";

/** Protocol version carried in every hook body. */
export const HOOK_PROTOCOL_VERSION = 1;

/** Value of the `X-Armadra-Hook-Client` header; owned by the shared client. */
export { HOOK_CLIENT_REVISION } from "../../hook-client/session.js";

/** Upper bound on the hook payload we are willing to buffer, in bytes. */
export const MAX_PAYLOAD_BYTES = 1024 * 1024;

/** Reported by `--version`; the Rust client reports its crate version. */
export const CLIENT_VERSION = "0.28.0";

/** The context-link verbs the runtime exposes. */
export const CONTEXT_VERBS = [
  "list",
  "summary",
  "transcript",
  "terminal",
] as const;

/**
 * The controlled-browser verbs the runtime exposes (B01).
 *
 * The list is checked here as well as in the runtime so a typo costs a local
 * error line instead of a round trip and a refusal in the model's context.
 * It is the runtime's own list (`core/browser/verb-spec.ts`), not a copy.
 */
export const BROWSER_VERBS: readonly string[] = VERB_NAMES;

/**
 * The canvas verb table: printed by `canvas --help` on its own and embedded in
 * {@link USAGE}. The runtime still owns the verbs (`canvas help` is served from
 * its registry); this is the local, offline summary of the same list.
 */
export const CANVAS_USAGE = `CANVAS:
  help [--topic coordinator|worker|browser|naming]
                            short collaboration guide (no provider configuration needed);
                            --topic prints one reference (same text as the skill's references/)
  post --to NAME --key KEY --body TEXT store a handoff for a linked agent
  inbox --limit 10 --after 0           read your pending messages without acknowledgement
  ack --id ID                         acknowledge one received message
  handoff-read --id ID [--format md|json]
                                      read an approved handoff: the task brief
                                      (md, default) or the frozen bundle (json)
  handoff-read --id ID --part transcript [--cursor N] [--limit N] [--raw]
                                      page the source conversation up to the
                                      frozen boundary (--raw: original lines)
  ack --event EVENT-ID                acknowledge one coordinator event (handled,
                                      not just seen)
  open-agent --agent ID [--task TEXT] [--title T] [--item-title T] [--permission-mode M]
                                      [--model M] [--after ID]
                                      [--after-turn current|next] [--ttl MIN]
                                      [--worktree NAME_OR_PATH] [--cwd DIR]
                                      [--resume SESSION_ID] [--origin TEXT]
                                      [--candidate ID] [--host MACHINE [--at BRANCH|COMMIT]]
                                      open an agent
                                      node, link it, and give it a first task
                                      once it reports idle; --worktree puts it
                                      in that checkout's Frame (created if
                                      missing); --cwd starts it in a directory
                                      inside the workspace; --resume continues
                                      that CLI's own session; --candidate
                                      dispatches an accepted intake candidate
                                      (auto sources only, not with --origin);
                                      --host opens it on another machine from
                                      a pushed starting point (--at), in a
                                      worktree there (--worktree NAME)
  team --member "AGENT[@MODEL]|TITLE|TASK[|worktree=DIR][|cwd=DIR][|resume=ID][|host=M]"...
       [--chain] [--gather "AGENT|TITLE|TASK"] [--after ID] [--cwd DIR] [--candidate ID]
                                      open up to 6 agents at once; --chain
                                      makes each wait for the previous one,
                                      --gather adds one that waits for all;
                                      a member's worktree=NAME uses the
                                      checkout on that branch or creates
                                      .worktrees/NAME (no task: A|T||worktree=N);
                                      --cwd is every member's directory unless
                                      it has its own cwd= or worktree=;
                                      resume=ID continues that CLI's session
  open-browser [--url URL] [--title T] open a browser node linked to this one;
                                      drive it with \`browser <verb>\`
  rename --node ID --handle NAME       set this node's name on the board
  link --from ID --to ID [--role peer|supervises] [--name-from A --name-to B]
                                      link two nodes; supervises means --from
                                      is the main and --to the sub
  send --to ID --body TEXT [--key KEY]  type a message into a linked agent's
                                      terminal and press Enter
  send --to ID --body TEXT --no-queue   refuse instead of queueing when busy
  send --to ID --body TEXT --interrupt  stop the current turn first, then send
  outbox [--to ID] [--limit 20]        your deliveries still waiting to be sent
  cancel --id QUEUED-ID                drop one of them
  report --state progress|waiting|ready|blocked|failed --summary TEXT
         [--human-action QUESTION | --clear-action] [--item ID] [--pr N|URL]
                                      report on your work item (summary <= 300
                                      chars); ready means awaiting review;
                                      --human-action holds the one question a
                                      person must answer (omit keeps it,
                                      --clear-action removes it); --item
                                      defaults to your only item in progress;
                                      --pr binds the pull request you opened
                                      (its reviews, comments and CI come back to
                                      you as external material; merged or
                                      closed ends the item)
  handback --item ID --reason TEXT      hand a follow-up back to the coordinator
                                      (reason <= 100 chars, once per item)
  ask --question TEXT                  worker: ask your supervisor one question when
                                      the task is unclear; the answer comes back as
                                      a message in your terminal (no supervisor:
                                      use report --state waiting --human-action)
  reply --ask ID --body TEXT          supervisor: answer a worker's question once
                                      (answer it yourself if the task settles it,
                                      otherwise relay it to a person verbatim)
  model --to ID --model NAME [--reason TEXT]
                                      supervisor: switch a member you dispatched
                                      to another model in place (session kept;
                                      refused mid-turn, on a person's prompt or
                                      while a person types)
  integrate --run ID [--into BRANCH] [--items A,B] [--resolver ID] [--check] [--dry-run]
                                      coordinator: merge the run's member branches
                                      into armadra/<run> in a checkout of its own
                                      (your checkout is never touched, nothing is
                                      pushed); a conflict goes back to the member,
                                      call again after it reports ready
  host-checkout [--host M [--path DIR | --remove]]
                                      where the project lives on another
                                      machine: list, register (path is the
                                      repository there, same remote as this
                                      workspace) or remove; nothing is cloned
                                      or pushed. open-agent / team --host M
                                      [--at BRANCH|COMMIT] need it; every
                                      refusal says what to ask the person
  agents [--agent ID]                  what each agent you may dispatch can do now:
                                      installed, per-driver availability, login,
                                      limits, models (read-only; look before
                                      open-agent / team, which refuse an agent
                                      that cannot take the task and list
                                      alternatives; --ignore-limit skips only
                                      the quota refusal)
  model --to ID --list                 what it could switch to: other models of
                                      the same CLI, other installed CLIs
  events [--limit N]                   read the coordinator's unacknowledged events
                                      (oldest first, default 20, max 50)
  intake [--limit N]                   coordinator only: undecided candidates from
                                      your sources (oldest first)
  intake --candidate ID [--verdict accept|skip --reason TEXT]
                                      read the rules and the thread, or decide
                                      once (reason <= 100 chars; deciding
                                      acknowledges the event)
  intake --rules                       read the person's intake rules only
  notify --purpose answer|result|attention --item ID --text TEXT
         [--followup EVENT-ID]       coordinator only: tell the person one thing
                                      (text <= 100 chars; result needs the item
                                      in person/review, attention must carry the
                                      open question verbatim, answer needs
                                      --followup; progress is refused; once each)
  items [--stage STAGE] [--item ID] [--limit N] [--offset N]
  items --item ID --bind-pr N|URL     coordinator only: watch a pull request on
                                      that item (the member receives its news;
                                      the item does not end with it)
                                      read the work-item ledger: one line per
                                      item, person/* stages first; --item gives
                                      one item with its history and origin text
                                      (continue with --offset BYTES)
  armadra-hook canvas <verb> [--flag value | --flag=value | --flag]...
  Repeated flags become arrays; a bare flag is \`true\`. \`--dry-run\` is passed
  through to the runtime, which then validates without mutating the board.
`;

/**
 * Text printed by `--help` and by any usage error. The browser section is
 * generated from the verb list, so it cannot describe a flag or a verb the
 * runtime does not have (`verb-spec.test.ts`).
 */
export const USAGE = `armadra-hook — Armadra hook client

USAGE:
  armadra-hook <agentId>                       report a hook event (payload on stdin)
  armadra-hook context <verb> [options]        read a linked node's context
  armadra-hook canvas <verb> [--flag value]    drive the canvas
  armadra-hook browser <verb> [--flag value]   drive a linked browser node
  armadra-hook doctor                          diagnose the local hook endpoint
  armadra-hook mcp                             serve the canvas tools over MCP on stdio (ACP sessions)
  armadra-hook tool <name>                     one canvas tool call: JSON arguments on stdin (omp extension)

CONTEXT VERBS:
  list                      list the nodes linked to this one
  summary                   a <=2 KB digest of a linked node; read this first
  transcript [-n N]         the linked node's transcript, 20 entries by default
  terminal [-n N]           the linked node's terminal screen, 40 lines by default

CONTEXT OPTIONS:
  --node <name|id|title>    which linked node to read (defaults to the only link)
  -n, --lines <N>           entries for transcript (20), lines for terminal (40, max 200)
  --since                   transcript: only what is new since your last read
  --before <POS>            transcript: page back to the entries before POS
  --offset <BYTES>          file node: continue from this byte
  --full --max-kb <N>       lift the 32 KB cap, up to 64 KB
  Every link has a read budget: 64 KB/minute and 1 MB/hour. A read gives what
  still fits; under 2 KB left it is RATE_LIMITED.

${CANVAS_USAGE}
TEXT FROM STDIN OR A FILE (canvas and browser verbs):
  --body -                  read the value from stdin (one flag per call)
  --body-file PATH          read it from a file; --task-file, --member-file,
                            --text-file, --field-file … work the same way
  UTF-8, or UTF-16 with a BOM; CRLF becomes LF; one trailing newline dropped.
  Use these whenever the text has quotes, &, |, %, ^, $ or line breaks —
  above all in Windows PowerShell 5.1, which mangles an embedded ".

${browserUsage()}

ENVIRONMENT:
  ARMADRA_NODE_ID          canvas node id; when unset hook mode is a no-op
  ARMADRA_AGENT_ID         provider id of the CLI running in this terminal
  ARMADRA_NODE_NAME        this node's name on the board; unset when unnamed
  ARMADRA_NODE_ROLE        main (has subs) / sub (has a main); unset among peers
  ARMADRA_SESSION_ID       terminal session binding carried by hook reports
  ARMADRA_SESSION_GENERATION  terminal generation carried by hook reports
  ARMADRA_ENDPOINT_FILE    path to the 0600 endpoint file
  ARMADRA_CANVAS_CONTROL   set to 1 when this node may drive the canvas
  ARMADRA_PERM_WAIT_SECS   >0 enables in-hook permission answering (claude only)

SEND:
  A link on the board is the authorisation: no link, no send — use \`post\`.
  A busy target is queued, not refused; the reply says \`queued\` with its
  position and the message goes in the moment that agent is idle again. A
  target stopped on a permission prompt is never written into under any
  combination of flags. A person typing in that terminal holds the drive lease
  and the reply says LEASE_HELD_BY_HUMAN; after they stop the queue resumes.
  Branch on \`outcome\` (delivered / queued / unknown) and on \`code\`, never on
  the prose. \`unknown\` means the write failed halfway — do not retry it.
  A node that goes idle with unread canvas mail is sent one short notice
  through the same queue, signed \`Armadra 收件箱\`. Reading it is not an ack.
  \`open-agent --task\` is the same road for a node's first job: the node is
  created and linked as your sub, and the task goes in the first time it
  reports idle.
  Direction counts: you may send to and interrupt your subs and your peers,
  never your main — that answers UPWARD_SEND_REFUSED, and \`post\` is the way
  up. A main can open its own node setting to allow it.

Hook mode always exits 0. \`context\`, \`canvas\` and \`doctor\` exit 1 on failure.
`;
