import type { DatabaseSync } from "node:sqlite";

import { nodeHostOfNode } from "../terminal/node-host";
import { workerFleet } from "../remote/fleet";

/**
 * 目标所在的配对电脑为什么够不着，以及它还会不会回来（契约 §153）。
 *
 * `wait` 的 `hostOffline` 答复与排队回执都用它。「永久」是控制端能确定的那几种：
 *
 *   * `removed`：这台电脑已经不在登记表里（解除配对、删除）；
 *   * `disabled`：控制端这边把它的执行主机开关关了；
 *   * `host_disabled` / `host_forbidden`：对端在上一次连接里答的拒绝（被控端关了
 *     「允许我的其他电脑在这里运行」，或撤销了这台设备）。
 *
 * 其余（网络断了、对端休眠或重启）都按「暂时」，协调者自己决定等还是改派。
 */
export interface HostOfflineInfo {
  readonly hostId: string;
  readonly permanent: boolean;
  readonly cause?: "removed" | "disabled" | "host_disabled" | "host_forbidden";
}

export function hostOfflineInfo(
  database: DatabaseSync,
  nodeId: string,
): HostOfflineInfo | undefined {
  const host = nodeHostOfNode(database, nodeId);
  if (host.kind !== "paired") return undefined;
  const hostId = host.hostId;
  let row: { enabled: number } | undefined;
  try {
    row = database
      .prepare("SELECT enabled FROM execution_links WHERE host_id = ?")
      .get(hostId) as { enabled: number } | undefined;
  } catch {
    row = undefined;
  }
  if (row === undefined) return { hostId, permanent: true, cause: "removed" };
  if (row.enabled === 0) return { hostId, permanent: true, cause: "disabled" };
  const last = workerFleet().history(hostId).at(-1);
  if (
    last?.event === "failed" &&
    (last.code === "host_disabled" || last.code === "host_forbidden")
  ) {
    return { hostId, permanent: true, cause: last.code };
  }
  return { hostId, permanent: false };
}
