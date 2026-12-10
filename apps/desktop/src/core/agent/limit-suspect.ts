import type { AgentBlockReason } from "@armadra/shared";

/**
 * 「疑似额度 / 限流 / 未登录」（契约 §133）：错误文本命中了一条没核实的特征。
 *
 * 只在内存里，状态行序列化时按节点 id 查（`hook/store.ts`、`agent/status.ts`，与
 * `pending-cards.ts` 的 `cardNotice` 同一个做法），不进数据库、不改状态：节点头显示
 * 一个「疑似」徽标，仅此而已。新一轮、任何 `working` 上报、会话事件、真正定了状态的
 * 原因都会撤掉它。
 */
const suspects = new Map<string, AgentBlockReason>();

export function setLimitSuspect(
  nodeId: string,
  reason: AgentBlockReason,
): void {
  suspects.set(nodeId, reason);
}

export function clearLimitSuspect(nodeId: string): void {
  suspects.delete(nodeId);
}

export function limitSuspectOf(nodeId: string): AgentBlockReason | undefined {
  return suspects.get(nodeId);
}
