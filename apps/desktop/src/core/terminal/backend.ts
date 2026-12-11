/**
 * The backend contract of contract §15.4, in TypeScript.
 *
 * Everything above this interface — the REST handlers, the socket, the
 * database rows, the reaper — is written once against every backend. Three
 * implement it today: `TmuxBackend`, `DirectBackend` and
 * `SessionHostBackend`; `ssh` (R2b) is the fourth and reuses the same shape.
 *
 * ## The twelve, and where each came from
 *
 * The design (`docs/design/typescript-core.md` §7, R2) names twelve:
 * `create`, `list`, `attach`, `detach`, `input`, `paste`, `resize`,
 * `capture`, `signal`, `terminate`, `getForeground`, `getCapabilities`. The
 * Rust trait (the pre-merge implementation) spells some of them
 * differently and splits two of them, so the correspondence is written down
 * here rather than left to be rediscovered:
 *
 * | this interface     | Rust `TerminalBackend`                        |
 * | ------------------ | --------------------------------------------- |
 * | `create`           | `create`                                      |
 * | `list`             | `list_alive`                                  |
 * | `attach`           | `attach`                                      |
 * | `detach`           | the `DetachGuard` an `attach` returns, plus `detach_all` |
 * | `input`            | `write`                                       |
 * | `paste`            | `paste`                                       |
 * | `resize`           | `resize`                                      |
 * | `capture`          | `capture`                                     |
 * | `signal`           | `interrupt` (one named signal, not a number)  |
 * | `terminate`        | `terminate_process` + `destroy`, by mode      |
 * | `getForeground`    | `foreground`                                  |
 * | `getCapabilities`  | `kind` + `BackendKind::persistent`            |
 *
 * `detach` is a method here rather than a guard because TypeScript has no
 * `Drop`: the socket handler owns the lifetime and says when it is over.
 *
 * Three more arrived with the rest of R2, and they map one to one as well:
 *
 * | this interface       | Rust `TerminalBackend`  | who calls it            |
 * | -------------------- | ----------------------- | ----------------------- |
 * | `scroll`             | `scroll`                | the wheel bridge (§18.5)|
 * | `destroyByReference` | `destroy_by_reference`  | the orphan sweep (§15.6)|
 * | `setDormant`         | `set_dormant`           | the dormancy budget     |
 * | `notices`            | the `BackendNotice` mpsc| the manager's exit loop |
 *
 * `adopt` is deliberately **not** on this interface — only a backend whose
 * sessions outlive the core has anything to adopt, and a default here would
 * invite `DirectBackend` to pretend it does. It lives on
 * {@link AdoptableBackend} instead, exactly as the Rust `Adoptable` trait does.
 *
 * Nothing in here touches the database or the event bus. A backend knows
 * about processes and bytes; the manager knows about rows.
 */

import { CoreFailure } from "../http/errors";

/* --------------------------------- identity ------------------------------- */

/**
 * The stable logical identity of a terminal, independent of whichever process
 * is behind it right now: the owning node id, or the session id for a
 * node-less terminal.
 */
export type SessionKey = string & { readonly __sessionKey?: unique symbol };

export function sessionKey(value: string): SessionKey {
  return value as SessionKey;
}

/**
 * `terminal_sessions.backend_kind`. The strings are contractual.
 *
 * `acp` is not a terminal: it is the same node driven over the Agent Client
 * Protocol (`core/acp/bridge.ts`, ACP 设计 §4.1). It is a backend all the same
 * so that the row, the generation, the drive lease, the exit notice and Eco
 * hibernation are the manager's one implementation rather than a second one.
 * It is never the effective kind: only a request that names it gets it.
 */
export type BackendKind = "direct" | "tmux" | "sessionHost" | "acp" | "worker";

/**
 * Parsing an unknown value as `direct` would claim a session this build cannot
 * reach is reachable, so unknown rows stay unknown.
 */
export function parseBackendKind(value: string): BackendKind | undefined {
  return value === "direct" ||
    value === "tmux" ||
    value === "sessionHost" ||
    value === "acp" ||
    value === "worker"
    ? value
    : undefined;
}

/** Whether sessions of this backend survive the core process. */
export function persistent(kind: BackendKind): boolean {
  // `worker`：会话是否活过链路由目标机后端决定，对账靠 `term.list`。
  return kind === "tmux" || kind === "sessionHost" || kind === "worker";
}

/* ----------------------------------- types -------------------------------- */

export interface TerminalSize {
  readonly cols: number;
  readonly rows: number;
}

/**
 * Everything a backend needs to start a session. `generation` is chosen by the
 * manager (create = 1, recycle = previous + 1) and becomes part of the tmux
 * session name, so a recycled session can never collide with its predecessor.
 */
export interface TerminalSpec {
  readonly sessionKey: SessionKey;
  readonly workspaceId: string;
  readonly generation: number;
  readonly cwd: string;
  readonly shell: string;
  readonly command?: string | undefined;
  readonly args: readonly string[];
  /**
   * `ARMADRA_*` hook variables and anything else the caller injects. Addresses
   * only — never credentials; any process of the same user can read them.
   */
  readonly env: readonly (readonly [string, string])[];
  readonly size: TerminalSize;
  /**
   * `settings.ssh.hosts[].id`, when this session is to run `ssh …` rather than
   * a local shell.
   *
   * Declared here, and optional, so that one spec type travels through every
   * backend: only the decorator in `ssh/backend.ts` reads it, and the other
   * three pass it through without knowing what it means. Declaring it only on
   * `SshTerminalSpec` would make the manager — which has no business knowing
   * what an SSH host is — need two spec types and a branch to choose between
   * them.
   */
  readonly sshHostId?: string | undefined;
  /**
   * 配对主机的执行主机 id（`p-<sourceId>`）：会话的 PTY 在那台机器上，由它的
   * Worker 持有（契约 §148、§152）。与 `sshHostId` 同一个套路：只有 `worker`
   * 后端读它，其余后端原样放过。
   */
  readonly workerHostId?: string | undefined;
}

/** The program the session runs: an explicit command, else the shell. */
export function executable(spec: TerminalSpec): string {
  return spec.command ?? spec.shell;
}

export interface TerminalHandle {
  readonly sessionKey: SessionKey;
  readonly generation: number;
  /** tmux session name; `undefined` for a backend with no external handle. */
  readonly backendRef?: string | undefined;
  readonly pid?: number | undefined;
}

/**
 * One socket's view of a session. Several may exist at once for the same key,
 * which is why the id is handed back: `detach` takes it.
 */
export interface Attachment {
  readonly attachmentId: number;
  readonly generation: number;
  /**
   * Raw PTY bytes. Never decoded here — see `Utf8Decoder` at the socket.
   * `replay` marks the session's past being redrawn on attach (session host):
   * the screen takes it, but the program is not asking anything of it now.
   */
  onData(listener: (chunk: Buffer, replay?: boolean) => void): void;
  /** The session ended by itself. Not called for a detach. */
  onExit(listener: (exitCode: number | undefined) => void): void;
  /**
   * Stop reading output for this attachment until {@link resume}: the socket
   * behind it is not keeping up (platform spec, core packages §3). The bytes
   * stay where they are — in the PTY, the tmux client or the session host —
   * and the program writing them blocks the way it would on a slow terminal.
   * Idempotent; a detach releases it.
   */
  pause?(): void;
  resume?(): void;
}

/** One live backend session as the backend itself sees it. */
export interface BackendRef {
  /** tmux session name, or the session key for a backend with no server. */
  readonly name: string;
  readonly attached: boolean;
}

export interface ForegroundInfo {
  readonly pid?: number | undefined;
  readonly command?: string | undefined;
  /** argv of the processes below the shell, innermost last. */
  readonly children: readonly string[];
}

/**
 * Three levels, the same three the `terminate` frame carries (contract §15.5):
 * interrupt the foreground process, end the session's process tree, or destroy
 * the persistent session behind the key.
 */
export type TerminateMode = "interrupt" | "process" | "session";

export interface BackendCapabilities {
  readonly kind: BackendKind;
  /** Sessions outlive this process. */
  readonly persistent: boolean;
  /** The backend redraws by itself, so no `snapshot` frame is owed. */
  readonly redrawsOnAttach: boolean;
  /** Version banner of whatever is behind it, when there is one. */
  readonly version?: string | undefined;
  /** Why it cannot be used; absent when it can. */
  readonly reason?: string | undefined;
  readonly usable: boolean;
}

/**
 * Sessions end without anybody asking: the shell exits, the user types
 * `exit`, the machine kills the process. Backends report that through
 * {@link TerminalBackend.notices} and the manager turns it into a database
 * row, a `status` frame and a `terminal.exit` workspace event.
 *
 * A notice is not addressed to a socket. A session nobody is watching still
 * has to stop claiming to be running, which is the whole reason this channel
 * exists beside {@link Attachment.onExit}.
 */
export type BackendNotice = {
  readonly type: "exited";
  readonly key: SessionKey;
  readonly generation: number;
  readonly exitCode?: number | undefined;
  /**
   * `host_lost`：目标机上已经没有这个会话（目标机重启、会话被别处结束），
   * 不是它自己退出。只有 `worker` 后端会带（契约 §148）。
   */
  readonly reason?: "host_lost" | undefined;
};

/* --------------------------------- errors --------------------------------- */

/**
 * Backend failures carry the HTTP status the API face owes them (they are
 * {@link CoreFailure}s, so a contract procedure throws them as they are),
 * because the distinction matters: a stale generation is a 409 the client recovers from by
 * reconnecting, and an exited session is a 404, and neither is a 500.
 */
export class TerminalError extends CoreFailure {
  constructor(
    status: number,
    code: string,
    message: string,
    details?: Readonly<Record<string, unknown>>,
  ) {
    super(status, code, message, details);
    this.name = "TerminalError";
  }
}

export const notFound = (message: string): TerminalError =>
  new TerminalError(404, "not_found", message);

export const conflict = (message: string): TerminalError =>
  new TerminalError(409, "conflict", message);

export const internal = (message: string): TerminalError =>
  new TerminalError(500, "internal", message);

/**
 * What a backend method that this build cannot answer throws.
 *
 * It is a 501 with the feature named, the same answer the route table gives
 * for a path nobody has written: the front end already knows how to degrade on
 * that shape, and a backend that silently did nothing would look like a
 * terminal that ignores you. Nothing in the three backends here raises it any
 * more; the remote backend of R2b is the next user.
 */
export class NotImplemented extends TerminalError {
  constructor(what: string, phase = "R2b") {
    super(501, "not_implemented", `${what}（${phase}）`);
    this.name = "NotImplemented";
  }
}

/* -------------------------------- the contract ----------------------------- */

/** What the caller knows about the viewer that is attaching. */
export interface AttachOptions {
  /**
   * The viewer cannot answer the program's queries (§60 read-only attach).
   * A session host that answers console queries itself when no viewer can
   * (#565) needs to know.
   */
  readonly readOnly?: boolean;
}

export interface TerminalBackend {
  readonly kind: BackendKind;

  create(spec: TerminalSpec): Promise<TerminalHandle>;

  list(): Promise<BackendRef[]>;

  /**
   * Output stream plus the right to write. `generation` is the caller's view
   * of the session; attaching with a stale one is a 409, never a silent
   * attach to whatever is there now.
   */
  attach(
    key: SessionKey,
    generation: number,
    size: TerminalSize,
    options?: AttachOptions,
  ): Promise<Attachment>;

  /** Ends one attachment. The session keeps running — this is not a kill. */
  detach(key: SessionKey, attachmentId: number): Promise<void>;

  input(key: SessionKey, bytes: Buffer): Promise<void>;

  /**
   * A backend with a view per viewer (tmux: a client pty each) is asked its
   * own questions by each view, so a view's answer to a query goes back to
   * that view alone (#518), without leaving copy-mode. Absent on a backend
   * with one pty, where the manager keeps one view's answer and drops the rest.
   */
  reply?(key: SessionKey, attachmentId: number, bytes: Buffer): Promise<void>;

  /** Bracketed paste, so a CLI that understands it treats the text as data. */
  paste(key: SessionKey, text: string, pressEnter: boolean): Promise<void>;

  /**
   * The **window**: the size the program inside the session sees. The manager
   * decides it (`windowSizeOf`) and calls this only when the answer changes,
   * so a viewer joining or leaving never redraws the others.
   */
  resize(key: SessionKey, size: TerminalSize): Promise<void>;

  /**
   * One viewer's own view, for a backend that has one per attachment (tmux:
   * one client per socket). Changes nothing the other viewers or the program
   * see. A backend with a single pty has no such thing and leaves it out: the
   * viewer's size is then only remembered by the manager.
   */
  resizeViewer?(
    key: SessionKey,
    attachmentId: number,
    size: TerminalSize,
  ): Promise<void>;

  /** Plain text for agents to read, escape-carrying text for a snapshot. */
  capture(
    key: SessionKey,
    lines: number,
    withEscapes: boolean,
  ): Promise<string>;

  /** Currently only `interrupt` — Ctrl+C to the foreground process group. */
  signal(key: SessionKey, signal: "interrupt"): Promise<void>;

  terminate(key: SessionKey, mode: TerminateMode): Promise<void>;

  getForeground(key: SessionKey): Promise<ForegroundInfo>;

  getCapabilities(): BackendCapabilities;

  /**
   * The wheel bridge of contract §18.5. Positive `lines` scrolls towards older
   * output. Only tmux has history the browser cannot see; the other backends
   * hand their scrollback to xterm and do nothing here.
   */
  scroll(key: SessionKey, lines: number): Promise<void>;

  /**
   * Destroy a session by the backend's own handle rather than by key — the
   * orphan case, where no database row points at it any more (contract §15.6).
   */
  destroyByReference(reference: string): Promise<void>;

  /**
   * Nothing has been attached to this session for a while, or something just
   * attached again.
   *
   * Dormancy is about **resources, not execution**: the process keeps running,
   * the screen or replay buffer the next attach needs is kept, and waking is
   * never a create. What a backend may release is everything downstream of
   * that — per-frame delivery and the wakeups it costs.
   */
  setDormant(key: SessionKey, dormant: boolean): Promise<void>;

  /** Subscribe to unsolicited session news. Several listeners are allowed. */
  notices(listener: (notice: BackendNotice) => void): void;

  /**
   * The replay this backend keeps, as one string, for a backend that has no
   * screen to redraw. Absent when there is nothing to replay — which is also
   * the honest answer for tmux, whose client repaints the real pane.
   *
   * Optional rather than returning `undefined` everywhere: a backend that owns
   * no buffer should not have to say so in code, and `redrawsOnAttach` already
   * tells the socket layer whether to ask.
   */
  snapshot?(key: SessionKey): string | undefined;

  /** Release process-local resources without ending persistent sessions. */
  detachAll(): Promise<void>;

  /**
   * End everything this backend's host still holds, sessions this process
   * never adopted included: the user quit the app (`quit.ts`). Only a backend
   * whose sessions outlive the core has one; the others end theirs in
   * `detachAll`.
   */
  reapAll?(): Promise<void>;

  /**
   * What the program wrote, whether or not a viewer is attached — the input
   * of the program status channel (contract §53). Absent on a backend that
   * cannot see it.
   */
  readonly programTap?: ProgramTap;
}

/**
 * The program's own output, before any terminal emulator in between ate it.
 *
 * `direct` hands over every pty read. `tmux` swallows unknown OSC strings, so
 * it reads the pane through `pipe-pane -O` into a FIFO in the data directory
 * (`tmux/program-tap.ts`). `sessionHost` sees live output only while one of
 * its attachments is open.
 */
export interface ProgramTap {
  /** Several listeners are allowed. A replay is never delivered here. */
  subscribe(
    listener: (key: SessionKey, generation: number, chunk: Buffer) => void,
  ): void;
  /**
   * Writes a terminal reply (the `OSC 7501 ; ?` answer) to the program. Not
   * a keystroke: it bypasses the drive lease, and a tmux client in between
   * must not get to parse it as keys.
   */
  answer(key: SessionKey, bytes: Buffer): Promise<void>;
}

/**
 * A backend that can take a session it finds at start-up back under
 * management, and say what pid is behind it.
 *
 * Separate from {@link TerminalBackend} on purpose: `DirectBackend` has
 * nothing to adopt — its sessions died with whoever wrote the row — and a
 * default implementation would let it claim otherwise.
 */
export interface AdoptableBackend extends TerminalBackend {
  adopt(
    key: SessionKey,
    reference: string,
    generation: number,
  ): Promise<number | undefined>;
}

export function isAdoptable(
  backend: TerminalBackend,
): backend is AdoptableBackend {
  return typeof (backend as AdoptableBackend).adopt === "function";
}

/* ------------------------------- shared helpers ---------------------------- */

/**
 * Bracketed paste wrapper. A CLI with bracketed paste enabled sees the text as
 * one paste event instead of as keystrokes, so a multi-line prompt does not
 * submit itself line by line.
 */
export const PASTE_START = "\u001b[200~";
export const PASTE_END = "\u001b[201~";

/**
 * How many output batches a backend with no real screen keeps for `capture`
 * and for the `snapshot` frame. The same 128 the Rust `REPLAY_CHUNKS` keeps:
 * enough to redraw a full-screen TUI, small enough that thirty idle terminals
 * are not a memory plan.
 */
export const REPLAY_CHUNKS = 128;

/**
 * The delivery cadence of an attached session, and of one nothing is watching.
 *
 * 16 ms is a display frame (contract §18.3, 输出吞吐). Half a second is what a
 * dormant session falls back to: every byte is still kept — the process is
 * running and its screen is what the next attach replays — but nobody is
 * waiting for those bytes at display latency.
 */
export const OUTPUT_FLUSH_INTERVAL_MS = 16;
export const DORMANT_FLUSH_INTERVAL_MS = 500;
export const OUTPUT_FLUSH_BYTES = 64 * 1024;

/**
 * Pasted text must not be able to close the bracket itself or inject its own
 * escape sequences into the CLI's parser.
 */
export function sanitizePaste(text: string): string {
  let output = "";
  for (const character of text) {
    if (character === "\n" || character === "\t" || character === "\r") {
      output += character;
      continue;
    }
    const code = character.codePointAt(0) ?? 0;
    // The Rust side filters `char::is_control`, which is C0 plus C1.
    const control = code < 0x20 || (code >= 0x7f && code <= 0x9f);
    if (!control) output += character;
  }
  return output;
}

/**
 * tmux session name component: `[A-Za-z0-9-]` only (tmux itself rejects `.`
 * and `:`), truncated to `width` characters, never empty.
 */
export function nameComponent(value: string, width: number): string {
  const cleaned = [...value]
    .filter((character) => /[A-Za-z0-9-]/.test(character))
    .slice(0, width)
    .join("");
  return cleaned === "" ? "x".repeat(Math.min(width, 2)) : cleaned;
}

/**
 * Same sanitising, but from the end of the value.
 *
 * The session key is a UUIDv7, whose leading hex digits are a millisecond
 * timestamp: every node created inside the same ~65 second window shares its
 * first eight characters. Taking them from the front would give two terminals
 * of one workspace the same tmux session name, and the second `new-session`
 * would take over the first one's pane. The tail is the random half.
 */
export function tailComponent(value: string, width: number): string {
  const cleaned = [...value].filter((character) =>
    /[A-Za-z0-9-]/.test(character),
  );
  if (cleaned.length === 0) return "x".repeat(Math.min(width, 2));
  return cleaned.slice(Math.max(0, cleaned.length - width)).join("");
}

/** Every session name the core owns starts with this. */
export const SESSION_PREFIX = "armadra-";

/**
 * `armadra-<workspace 8>-<key 8>-<generation>` (contract §15.2). The workspace
 * part is a label; the key part is what has to be unique.
 */
export function sessionName(
  workspaceId: string,
  key: SessionKey,
  generation: number,
): string {
  return `${SESSION_PREFIX}${nameComponent(workspaceId, 8)}-${tailComponent(key, 8)}-${generation}`;
}

/** A terminal row is never wider than this; a cursor-forward past it is junk. */
const MAX_CURSOR_FORWARD = 512;

/**
 * Strips ANSI/OSC escape sequences so a captured screen can be handed to an
 * agent as plain text. A forward move or a column jump becomes the spaces it
 * skips. Rows are not reconstructed here — a replay that needs a screen goes
 * through `replay-screen.ts`. A direct port of the Rust state machine, including its
 * treatment of BEL as a terminator and as a character to drop.
 */
export function stripEscapes(text: string): string {
  let output = "";
  // 这一行已经写出的字符数，给跳列（CSI n G）补空格用。按码点数，宽字符
  // 只算一列——这是近似。
  let column = 0;
  const characters = [...text];
  let index = 0;
  while (index < characters.length) {
    const character = characters[index] as string;
    index += 1;
    if (character !== "\u001b") {
      if (character === "\n" || character === "\r") column = 0;
      else if (character !== "\u0007") column += 1;
      if (character !== "\u0007") output += character;
      continue;
    }
    const next = characters[index];
    index += 1;
    if (next === "[") {
      // CSI: parameters then a final byte in @..~.
      let parameters = "";
      let final = "";
      while (index < characters.length) {
        const current = characters[index] as string;
        const code = current.codePointAt(0) ?? 0;
        index += 1;
        if (code >= 0x40 && code <= 0x7e) {
          final = current;
          break;
        }
        parameters += current;
      }
      // 光标右移（CUF）与跳到第 n 列（CHA）：TUI 拿它们代替空格，回放缓冲里
      // 去掉它们就把词粘在一起。右移换成它跨过的空格数；跳列按这一行已经写了
      // 多少补到那一列，往回跳（覆盖写）不补。都封顶，一条荒唐的序列不造出一
      // 大片空白。
      if ((final === "C" || final === "G") && /^\d*$/.test(parameters)) {
        const count = Math.max(parameters === "" ? 1 : Number(parameters), 1);
        const pad =
          final === "C"
            ? count
            : Math.min(count, MAX_CURSOR_FORWARD) - 1 - column;
        if (pad > 0) {
          const spaces = " ".repeat(Math.min(pad, MAX_CURSOR_FORWARD));
          output += spaces;
          column += spaces.length;
        }
      }
      continue;
    }
    if (next === "]" || next === "P" || next === "_" || next === "^") {
      // OSC / DCS / APC / PM: run to BEL or ST.
      while (index < characters.length) {
        const current = characters[index] as string;
        index += 1;
        if (current === "\u0007") break;
        if (current === "\u001b" && characters[index] === "\\") {
          index += 1;
          break;
        }
      }
      continue;
    }
    if (next === "(" || next === ")" || next === "*" || next === "+") {
      index += 1;
    }
  }
  return output;
}

/** Trailing blank lines are the unused rows of the pane, not content. */
export function trimCaptured(text: string): string {
  const lines = text.split("\n");
  while (
    lines.length > 0 &&
    (lines[lines.length - 1] as string).replace(/[\r \t]+$/, "") === ""
  ) {
    lines.pop();
  }
  return lines.join("\n");
}

/** Keeps at most the last `lines` lines; `0` means "everything". */
export function tailLines(text: string, lines: number): string {
  if (lines === 0) return text;
  const collected = text.split("\n");
  return collected.slice(Math.max(0, collected.length - lines)).join("\n");
}

/**
 * Chunk-by-chunk UTF-8 decoding.
 *
 * A PTY read can end in the middle of a multi-byte character, and decoding
 * each chunk on its own would turn that into a permanent replacement
 * character on screen — the Rust `Utf8Decoder` exists for the same reason.
 * `node:string_decoder` implements exactly this, so the class is a named seam
 * rather than a reimplementation.
 */
export { StringDecoder as Utf8Decoder } from "node:string_decoder";
