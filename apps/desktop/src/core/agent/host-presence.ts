import type { DatabaseSync } from "node:sqlite";

import { isPairedHostId } from "../terminal/node-host";

/**
 * 配对电脑上的节点此刻够不够得着（契约 §153，设计 `cross-machine-agents.md` §3.8）。
 *
 * 链路断开时目标机上的会话照常在跑，控制端没有任何证据说它退出了。所以这里**不**改
 * `agent_status` 的那一行：状态保持最后一次上报的值，另在状态上附 `hostOffline`。附加字段只
 * 活在内存里，状态行序列化时按节点 id 查（`agent/status.ts`、`hook/store.ts`，与
 * `limit-suspect.ts` 同一个做法），不进数据库、不需要迁移。
 *
 * 两个集合：
 *
 *   * `offline`：它们所在的配对主机的控制连接断了（`host.status` 的 `online: false`）。
 *     只由 {@link setHostOnline} 维护，主机回来就整批清掉；
 *   * `lost`：目标机重启或会话在别处被结束，重连对账时 `term.list` 里没有它，终端被确认
 *     丢失（`end_reason = host_lost`）。新一轮的 `working` 上报撤掉它。
 *
 * 只认配对电脑（`p-…`）：SSH 主机的终端是控制端自己的 tmux 窗格，链路断开不影响它们。
 */

const offline = new Set<string>();
const lost = new Set<string>();

/** 这个节点所在的配对主机现在断着。 */
export function hostOfflineOf(nodeId: string): boolean {
  return offline.has(nodeId);
}

/** 这个节点的终端被确认丢在了目标机上。 */
export function hostLostOf(nodeId: string): boolean {
  return lost.has(nodeId);
}

/** 现在断着的节点，清扫时用。 */
export function offlineNodes(): string[] {
  return [...offline];
}

export function markHostLost(nodeId: string): void {
  lost.add(nodeId);
}

export function clearHostLost(nodeId: string): void {
  lost.delete(nodeId);
}

/** 用例之间换一份干净的。 */
export function resetHostPresence(): void {
  offline.clear();
  lost.clear();
}

export interface HostNode {
  readonly nodeId: string;
  readonly workspaceId: string;
}

/** 某台配对主机上的全部节点（`data.host.hostId`，契约 §152.3）。 */
export function nodesOnHost(
  database: DatabaseSync,
  hostId: string,
): HostNode[] {
  const rows = database
    .prepare(
      "SELECT n.id AS id, b.workspace_id AS workspace_id FROM nodes n JOIN boards b ON b.id = n.board_id " +
        "WHERE json_extract(n.data_json, '$.host.hostId') = ?",
    )
    .all(hostId) as { id: string; workspace_id: string }[];
  return rows.map((row) => ({ nodeId: row.id, workspaceId: row.workspace_id }));
}

/**
 * 一台主机的控制连接起落了。返回状态因此变了的节点（离线的整批标上，在线的整批摘掉）；
 * 不是配对主机、或这一步什么都没变时答空。
 */
export function setHostOnline(
  database: DatabaseSync,
  hostId: string,
  online: boolean,
): HostNode[] {
  if (!isPairedHostId(hostId)) return [];
  const changed: HostNode[] = [];
  for (const node of nodesOnHost(database, hostId)) {
    if (online) {
      if (offline.delete(node.nodeId)) changed.push(node);
    } else if (!offline.has(node.nodeId)) {
      offline.add(node.nodeId);
      changed.push(node);
    }
  }
  return changed;
}
