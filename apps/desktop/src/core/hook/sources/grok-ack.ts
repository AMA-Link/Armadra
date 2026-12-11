import { createHash } from "node:crypto";
import { dirname, join } from "node:path";

import { sanitizePaste } from "../../terminal/backend";
import {
  type UpdatesFileDeps,
  UpdatesReader,
  realUpdatesDeps,
} from "./grok-updates";

/**
 * grok 的提交对账（契约 §123 的补充，#1057）：把「写进终端的那一条」对到「grok 开的
 * 那一个回合」。
 *
 * 用户消息在 `updates.jsonl`（`user_message_chunk`，`_meta.promptIndex = i`），回合开始在
 * `events.jsonl`（`turn_started.turn_number = i`），两个文件各自落盘、先后不定。这里以
 * 回合序号为键攒两样东西，到齐后拿拼接的正文摘要去对未确认的投递登记。纯状态，没有
 * 文件读取、没有定时器：调用方喂事件、问到期。
 *
 *   * 会话以 sessionId 分开（`/new` 等在同一进程里换会话，序号各自从 0 起）；只有调用方
 *     按进程绑定的那些会话会被喂进来，事件正文里的 sessionId 不用。
 *   * 登记 `{ id, digest, baseline, at }`：`baseline` 是登记那一刻每个会话已见过的最大
 *     `turn_number` 加 1（没见过的会话是 0），序号小于它的回合不配（那是更早的消息）。
 *   * 多条相同正文按登记先后配，一个回合只被消费一次。
 *   * 过期不给否定结论：登记丢掉，调用方退回今天的信号。
 *   * 文本只在内存里比摘要，每会话只留最近 {@link KEEP_TURNS} 个回合，单回合上限
 *     {@link TURN_BYTES}，超过就放弃这个回合。
 */

export const KEEP_TURNS = 8;
export const TURN_BYTES = 256 * 1024;
/** 登记多久没配上就丢掉（毫秒）；调用方可以按 §131 的确认窗口缩短。 */
export const ACK_WINDOW_MS = 10_000;

export interface AckConfirmation {
  readonly id: string;
  readonly turn: number;
  readonly sessionId: string;
}

/** 与运行关联的 `promptDigest`（`runs/reports.ts`）同一个算法：去首尾空白的 SHA-256。 */
export function ackDigest(text: string): string {
  return createHash("sha256")
    .update(sanitizePaste(text).replace(/\r\n/g, "\n").trim())
    .digest("hex");
}

interface Turn {
  started: boolean;
  chunks: string[];
  bytes: number;
  oversize: boolean;
}

interface Registration {
  readonly id: string;
  readonly digest: string;
  readonly baseline: ReadonlyMap<string, number>;
  readonly expiresAt: number;
}

export class GrokAck {
  private readonly turns = new Map<string, Map<number, Turn>>();
  /** 每个会话见过的最大 `turn_number`。 */
  private readonly maxTurn = new Map<string, number>();
  private readonly consumed = new Set<string>();
  private registrations: Registration[] = [];
  private onConfirm: ((confirmation: AckConfirmation) => void) | undefined;

  constructor(private readonly windowMs: () => number = () => ACK_WINDOW_MS) {}

  /** 配上时调；一个登记最多一次。 */
  setSink(sink: ((confirmation: AckConfirmation) => void) | undefined): void {
    this.onConfirm = sink;
  }

  pending(): number {
    return this.registrations.length;
  }

  register(id: string, text: string, nowMs: number): void {
    this.registrations.push({
      id,
      digest: ackDigest(text),
      baseline: new Map(
        [...this.maxTurn].map(([session, turn]) => [session, turn + 1]),
      ),
      expiresAt: nowMs + this.windowMs(),
    });
  }

  /** 这个 id 是否还有没配上也没过期的登记。 */
  isLive(id: string): boolean {
    return this.registrations.some((entry) => entry.id === id);
  }

  turnStarted(sessionId: string, turn: number): void {
    if (!Number.isInteger(turn) || turn < 0) return;
    this.maxTurn.set(
      sessionId,
      Math.max(this.maxTurn.get(sessionId) ?? -1, turn),
    );
    this.turnOf(sessionId, turn).started = true;
    this.match(sessionId, turn);
  }

  chunk(sessionId: string, promptIndex: number, text: string): void {
    const turn = this.turnOf(sessionId, promptIndex);
    if (turn.oversize) return;
    turn.bytes += Buffer.byteLength(text);
    if (turn.bytes > TURN_BYTES) {
      turn.oversize = true;
      turn.chunks = [];
      return;
    }
    turn.chunks.push(text);
    this.match(sessionId, promptIndex);
  }

  /**
   * 这个会话见过的最新回合的提示正文（运行关联用来算 `promptHash`）。回合没开始、
   * 还没有 chunk、超限放弃时答 `undefined`。只在内存里取，不进库不进日志。
   */
  latestPrompt(sessionId: string): string | undefined {
    const index = this.maxTurn.get(sessionId);
    if (index === undefined) return undefined;
    const turn = this.turns.get(sessionId)?.get(index);
    if (turn === undefined || !turn.started || turn.oversize) return undefined;
    return turn.chunks.length === 0 ? undefined : turn.chunks.join("");
  }

  /** 文件被截断或换了 inode：游标归零，未确认的登记全丢，不确认。 */
  reset(sessionId: string): void {
    this.turns.delete(sessionId);
    this.maxTurn.delete(sessionId);
    for (const key of [...this.consumed]) {
      if (key.startsWith(`${sessionId}\u0000`)) this.consumed.delete(key);
    }
    this.registrations = [];
  }

  /** 会话不再被跟（行消失）：丢它的回合缓存。登记不动，交给过期。 */
  forget(sessionId: string): void {
    this.turns.delete(sessionId);
    this.maxTurn.delete(sessionId);
    for (const key of [...this.consumed]) {
      if (key.startsWith(`${sessionId}\u0000`)) this.consumed.delete(key);
    }
  }

  /** 取走到期的登记 id（调用方据此退回今天的信号）。 */
  expire(nowMs: number): string[] {
    const lapsed = this.registrations.filter(
      (entry) => entry.expiresAt <= nowMs,
    );
    if (lapsed.length === 0) return [];
    this.registrations = this.registrations.filter(
      (entry) => entry.expiresAt > nowMs,
    );
    return lapsed.map((entry) => entry.id);
  }

  clear(): string[] {
    const ids = this.registrations.map((entry) => entry.id);
    this.registrations = [];
    this.turns.clear();
    this.maxTurn.clear();
    this.consumed.clear();
    return ids;
  }

  private turnOf(sessionId: string, index: number): Turn {
    let turns = this.turns.get(sessionId);
    if (turns === undefined) {
      turns = new Map();
      this.turns.set(sessionId, turns);
    }
    let turn = turns.get(index);
    if (turn === undefined) {
      turn = { started: false, chunks: [], bytes: 0, oversize: false };
      turns.set(index, turn);
      // 只留最近 KEEP_TURNS 个序号。
      if (turns.size > KEEP_TURNS) {
        const oldest = Math.min(...turns.keys());
        turns.delete(oldest);
        this.consumed.delete(`${sessionId}\u0000${oldest}`);
      }
    }
    return turn;
  }

  private match(sessionId: string, index: number): void {
    const key = `${sessionId}\u0000${index}`;
    if (this.consumed.has(key)) return;
    const turn = this.turns.get(sessionId)?.get(index);
    if (turn === undefined || !turn.started || turn.oversize) return;
    if (turn.chunks.length === 0) return;
    const digest = ackDigest(turn.chunks.join(""));
    const at = this.registrations.findIndex(
      (entry) =>
        entry.digest === digest &&
        index >= (entry.baseline.get(sessionId) ?? 0),
    );
    if (at < 0) return;
    const [entry] = this.registrations.splice(at, 1);
    this.consumed.add(key);
    this.onConfirm?.({ id: entry!.id, turn: index, sessionId });
  }
}

/* ------------------------------ 读取与喂入 ------------------------------ */

export interface FeedSession {
  readonly sessionId: string;
  /** `events.jsonl` 的路径（读取槽已经定位到的）；还没有答 `undefined`。 */
  readonly eventsPath: string | undefined;
}

/**
 * 读取槽持有的那一份：每个被跟的会话一个 {@link UpdatesReader}（路径取 `events.jsonl`
 * 同目录的 `updates.jsonl`），读到的 chunk 喂给 {@link GrokAck}。`turn_started` 由读取槽在
 * 读 `events.jsonl` 时顺手喂进来（`turnStarted`），这里不另读那个文件。
 */
export class GrokAckFeed {
  readonly ack: GrokAck;
  private readonly readers = new Map<
    string,
    { readonly path: string; readonly reader: UpdatesReader }
  >();

  constructor(
    private readonly deps: UpdatesFileDeps = realUpdatesDeps,
    windowMs?: () => number,
  ) {
    this.ack = new GrokAck(windowMs);
  }

  turnStarted(sessionId: string, turn: number): void {
    this.ack.turnStarted(sessionId, turn);
  }

  /** `events.jsonl` 被截断或换了：这个会话的缓存与登记作废。 */
  eventsReset(sessionId: string): void {
    this.ack.reset(sessionId);
  }

  /**
   * 读一遍每个被跟会话的 `updates.jsonl` 并喂入，再取走到期的登记。`ready`：被跟的会话
   * 非空，且每一个的两个文件都满足前提、读得了。
   */
  poll(
    sessions: readonly FeedSession[],
    nowMs: number,
  ): { readonly ready: boolean; readonly lapsed: string[] } {
    let ready = sessions.length > 0;
    for (const session of sessions) {
      if (session.eventsPath === undefined) {
        ready = false;
        continue;
      }
      const path = join(dirname(session.eventsPath), "updates.jsonl");
      let entry = this.readers.get(session.sessionId);
      if (entry === undefined || entry.path !== path) {
        entry = { path, reader: new UpdatesReader(path, this.deps) };
        this.readers.set(session.sessionId, entry);
      }
      const read = entry.reader.read();
      if (!read.readable) ready = false;
      if (read.reset) this.ack.reset(session.sessionId);
      for (const chunk of read.chunks) {
        this.ack.chunk(session.sessionId, chunk.promptIndex, chunk.text);
      }
    }
    return { ready, lapsed: this.ack.expire(nowMs) };
  }

  /** 所有被跟的行都没了：清空，返回还没配上的登记 id。 */
  clear(): string[] {
    this.readers.clear();
    return this.ack.clear();
  }
}
