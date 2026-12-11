import { baseAgent, hasSubmitSignal } from "../agent/registry";
import type { NodeRef } from "./nodes";
import type { QueueItem } from "./send-queue";
import type { CollabContext } from "./service";

/**
 * 投递后的提交确认（契约 §131）。
 *
 * `send` 把正文与回车写进终端就结算为 `DELIVERED`，之后没人核对 CLI 是不是真的
 * 开了一轮。有提交信号的 CLI（注册表 `submitSignal`）在写入之后登记一条待确认，
 * 目标上报新一轮（hook 的 `newTurn`、状态进入 `working`）就清掉；期限内没来，
 * 由出队泵给发送方写一条 `SUBMIT_UNCONFIRMED` 回执。
 *
 * 状态只在进程内：不加迁移，core 重启后表是空的，不会为重启前的投递补发回执。
 * 永远不重发——正文可能已经被执行，重发会执行两次。
 */

export const SUBMIT_UNCONFIRMED = "SUBMIT_UNCONFIRMED";

/** 默认等多久（毫秒）。`ARMADRA_SUBMIT_CONFIRM_MS` 可以改，给 e2e 用。 */
export const SUBMIT_CONFIRM_MS = 20_000;

export function submitConfirmWindowMs(): number {
  const raw = Number(process.env.ARMADRA_SUBMIT_CONFIRM_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : SUBMIT_CONFIRM_MS;
}

interface Pending {
  readonly item: QueueItem;
  readonly deadlineMs: number;
  /**
   * 有按回合对账的登记（grok，契约 §123 的补充）：`live` 时节点级的「新一轮」信号
   * 不清它，等对账告诉是哪一条；`lapsed`（对账窗口过了没配上）退回今天的行为。
   */
  ack?: "live" | "lapsed";
  /** 对账窗口里节点报过 `working`：窗口过了没配上，按今天的信号算确认。 */
  sawWorking?: boolean;
}

/**
 * 目标节点的读取槽登记「这条投递写进去了」：返回 `true` 表示它会按回合对账，这条
 * 登记在对账期内不被节点级信号清掉。键是目标节点 id。
 */
export type DeliveryWatcher = (
  itemId: string,
  envelope: string,
  nowMs: number,
) => boolean;

const watchers = new Map<string, DeliveryWatcher>();

export function registerDeliveryWatcher(
  nodeId: string,
  watcher: DeliveryWatcher,
): () => void {
  watchers.set(nodeId, watcher);
  return () => {
    if (watchers.get(nodeId) === watcher) watchers.delete(nodeId);
  };
}

export class SubmitConfirms {
  private readonly pending = new Map<string, Pending>();
  private timer: NodeJS.Timeout | undefined;
  private onDue: (() => void) | undefined;

  /** 出队泵挂上它的检查函数；定时器到点时调它。 */
  bind(onDue: (() => void) | undefined): void {
    this.onDue = onDue;
  }

  register(item: QueueItem, nowMs: number, windowMs = submitConfirmWindowMs()) {
    this.pending.set(item.id, { item, deadlineMs: nowMs + windowMs });
    this.arm(nowMs);
  }

  /** 对账登记：这一条在对账期内只由对账（或到期后的节点信号）确认。 */
  markAcked(id: string): void {
    const entry = this.pending.get(id);
    if (entry !== undefined) entry.ack = "live";
  }

  /** 对账配上了：确认这一条（只这一条）。返回它是否还在表里。 */
  confirmItem(id: string): boolean {
    return this.pending.delete(id);
  }

  /** 对账窗口过了没配上：退回今天的信号；窗口里节点报过 `working` 的就算确认。 */
  ackLapsed(id: string): void {
    const entry = this.pending.get(id);
    if (entry === undefined || entry.ack !== "live") return;
    entry.ack = "lapsed";
    if (entry.sawWorking === true) this.pending.delete(id);
  }

  /** 写入失败：撤掉这一条的登记。 */
  forget(id: string): void {
    this.pending.delete(id);
  }

  /** 目标上报了新一轮：它名下所有待确认都算确认了。返回清掉几条。 */
  confirm(targetNodeId: string): number {
    let cleared = 0;
    for (const [id, entry] of this.pending) {
      if (entry.item.targetNodeId !== targetNodeId) continue;
      if (entry.ack === "live") {
        entry.sawWorking = true;
        continue;
      }
      this.pending.delete(id);
      cleared += 1;
    }
    return cleared;
  }

  /** 取走所有到期的。取走即不再回来（回执只写一次）。 */
  takeDue(nowMs: number): QueueItem[] {
    const due: QueueItem[] = [];
    for (const [id, entry] of this.pending) {
      if (entry.deadlineMs > nowMs) continue;
      this.pending.delete(id);
      due.push(entry.item);
    }
    return due;
  }

  size(): number {
    return this.pending.size;
  }

  clear(): void {
    this.pending.clear();
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
  }

  private arm(nowMs: number): void {
    if (this.timer !== undefined || this.onDue === undefined) return;
    let next = Infinity;
    for (const entry of this.pending.values()) {
      next = Math.min(next, entry.deadlineMs);
    }
    if (next === Infinity) return;
    this.timer = setTimeout(
      () => {
        this.timer = undefined;
        this.onDue?.();
        // 还有没到期的就接着等。
        if (this.pending.size > 0) this.arm(Date.now());
      },
      Math.max(0, next - nowMs) + 50,
    );
    this.timer.unref?.();
  }
}

let shared = new SubmitConfirms();

export function submitConfirms(): SubmitConfirms {
  return shared;
}

/** 用例：换一张空表。 */
export function resetSubmitConfirms(): SubmitConfirms {
  shared.clear();
  shared = new SubmitConfirms();
  return shared;
}

/**
 * `send.ts` 在 `DELIVERED` 之后调的一处：目标的 CLI 有提交信号、且这次不是
 * `--unverified`，才登记待确认。
 */
// 在写终端之前调用：hook 的 newTurn 可能在 `await submit` 返回前就到了。
export function watchSubmit(
  context: CollabContext,
  item: QueueItem,
  target: NodeRef,
  options: { readonly unverified?: boolean },
  nowMs: number,
  envelope?: string,
): void {
  if (options.unverified === true || target.agentId === null) return;
  if (!hasSubmitSignal(baseAgent(context.settings, target.agentId))) return;
  shared.register(item, nowMs);
  if (envelope === undefined) return;
  if (watchers.get(target.id)?.(item.id, envelope, nowMs) === true) {
    shared.markAcked(item.id);
  }
}

/** 写入失败时撤销 {@link watchSubmit} 的登记。 */
export function unwatchSubmit(item: QueueItem): void {
  shared.forget(item.id);
}
