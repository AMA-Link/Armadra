import type { TimelineItem } from "@armadra/shared";

/** 输入框占位的判定输入（设计 §2.13 的表）。 */
export interface PlaceholderState {
  /** 斜杠命令的参数提示：最优先。 */
  hint?: string | undefined;
  offline: boolean;
  /** `blocked` 且没有审批时提供方拒了这一轮的原因（契约 §134）。 */
  blockReason?: string | undefined;
  awaitingApproval: boolean;
  /** 上一步被你拒绝了。 */
  rejected: boolean;
  streaming: boolean;
  /** 还没有任何回合。 */
  noTurns: boolean;
}

export interface Placeholder {
  /** i18n 键；斜杠命令提示时没有。 */
  readonly key?: string;
  /** 斜杠命令的参数提示原文。 */
  readonly hint?: string;
}

const BLOCK_KEYS: Readonly<Record<string, string>> = {
  quota: "acp.placeholder.quota",
  rate_limited: "acp.placeholder.rate_limited",
  auth: "acp.placeholder.auth",
};

/**
 * 输入框的占位：斜杠命令的参数提示优先，其次自上而下取第一个命中的状态；
 * 都不是就是「回复」。纯函数，七种状态的次序由测试锁住。
 */
export function composerPlaceholder(state: PlaceholderState): Placeholder {
  if (state.hint !== undefined && state.hint !== "") {
    return { hint: state.hint };
  }
  if (state.offline) return { key: "acp.placeholder.offline" };
  const block =
    state.blockReason !== undefined ? BLOCK_KEYS[state.blockReason] : undefined;
  if (block !== undefined) return { key: block };
  if (state.awaitingApproval) return { key: "acp.placeholder.approval" };
  if (state.rejected) return { key: "acp.placeholder.rejected" };
  if (state.streaming) return { key: "acp.placeholder.busy" };
  if (state.noTurns) return { key: "acp.placeholder.first" };
  return { key: "acp.placeholder.reply" };
}

/**
 * 最近一次审批是被你拒绝的，且这之后你还没有再说话：占位提示「说说要怎么改」。
 * 选项的 `kind` 以 `reject` 开头算拒绝（与工具行同一条规则）。
 */
export function lastApprovalRejected(items: readonly TimelineItem[]): boolean {
  for (let index = items.length - 1; index >= 0; index--) {
    const item = items[index] as TimelineItem;
    if (item.kind === "user") return false;
    if (item.kind !== "approval") continue;
    if (item.state !== "answered") return false;
    return (
      item.options
        .find((option) => option.optionId === item.answer?.optionId)
        ?.kind.startsWith("reject") === true
    );
  }
  return false;
}
