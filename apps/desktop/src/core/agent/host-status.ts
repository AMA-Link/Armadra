import type { DatabaseSync } from "node:sqlite";

import { setHostOnline } from "./host-presence";
import { withStalled } from "./stalled";
import { getAgentStatus } from "./status";

/**
 * `host.status` 到了（契约 §153）：给这台配对电脑上的节点标上或摘掉 `hostOffline`，
 * 状态因此变了的节点各推一帧 `agent.status`（页面据此刷新机器标识与离线覆盖）；
 * 回来的那一刻再叫醒它们的出队泵，排着的投递按序补投。
 *
 * 推帧与叫醒都由调用方传进来：这里不认识总线，也不认识泵。返回变了几个节点。
 */
export function applyHostStatus(
  database: DatabaseSync,
  hostId: string,
  online: boolean,
  sinks: {
    readonly emit: (
      workspaceId: string,
      status: Record<string, unknown>,
    ) => void;
    readonly free: (nodeId: string) => void;
  },
): number {
  const changed = setHostOnline(database, hostId, online);
  for (const node of changed) {
    const status = getAgentStatus(database, node.nodeId);
    if (status !== undefined) {
      sinks.emit(
        node.workspaceId,
        withStalled(status) as unknown as Record<string, unknown>,
      );
    }
    if (online) sinks.free(node.nodeId);
  }
  return changed.length;
}
