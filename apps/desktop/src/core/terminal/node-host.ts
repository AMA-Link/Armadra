import type { DatabaseSync } from "node:sqlite";

import { sshHostOfData } from "./ssh-host";

/**
 * 一个节点分派在哪台机器上（跨机器 Agent 设计 §3.4，契约 §152）。
 *
 * 数据里有两种写法，全 core 只在这里读：
 *   * `ssh.hostId`：SSH 主机（老写法，不改名）；
 *   * `host.hostId`：配对电脑（`p-<sourceId>`），再加起派时核对过的 `host.ref`。
 * 都没有就是本机。节点起过之后它的主机不能改：要换机器走跨主机交接（§21.1）。
 *
 * `workspace` 只在「缺省取工作空间的执行主机」时给：节点数据里没写、工作空间
 * 自己在某台主机上，答那台。读已经存在的节点（接回会话、中继核对）不传它——
 * 那些路径从来只认节点数据，工作空间远端而节点是本机终端的情形不能被改判。
 */
export type NodeHost =
  | { readonly kind: "local"; readonly hostId: "" }
  | { readonly kind: "ssh" | "paired"; readonly hostId: string };

export const LOCAL_HOST: NodeHost = { kind: "local", hostId: "" };

/** 配对电脑的执行主机 id 形状：`p-` 加 32 位十六进制的源 id。 */
export function isPairedHostId(hostId: string): boolean {
  return /^p-[0-9a-f]{32}$/u.test(hostId);
}

/** 节点数据里的 `host.hostId`；不是配对节点答 `undefined`。 */
export function pairedHostOfData(
  data: Record<string, unknown> | undefined,
): string | undefined {
  const host = data?.host;
  if (host === null || typeof host !== "object") return undefined;
  const hostId = (host as { hostId?: unknown }).hostId;
  return typeof hostId === "string" && hostId !== "" ? hostId : undefined;
}

/** 这个 id 对应哪一类机器：配对电脑按形状认，其余是 SSH 主机。 */
export function hostKindOf(hostId: string): "ssh" | "paired" {
  return isPairedHostId(hostId) ? "paired" : "ssh";
}

export function nodeHostOf(
  data: Record<string, unknown> | undefined,
  workspace?: { readonly executionHostId?: string | undefined },
): NodeHost {
  const paired = pairedHostOfData(data);
  if (paired !== undefined) return { kind: "paired", hostId: paired };
  const ssh = sshHostOfData(data);
  if (ssh !== undefined) return { kind: "ssh", hostId: ssh };
  const inherited = workspace?.executionHostId;
  if (inherited !== undefined && inherited !== "") {
    return { kind: hostKindOf(inherited), hostId: inherited };
  }
  return LOCAL_HOST;
}

/** 同上，按节点 id 查库；节点不存在、库读不了都答本机。 */
export function nodeHostOfNode(
  database: DatabaseSync,
  nodeId: string | null,
): NodeHost {
  if (nodeId === null) return LOCAL_HOST;
  try {
    const row = database
      .prepare(
        "SELECT json_extract(data_json, '$.host.hostId') AS paired, " +
          "json_extract(data_json, '$.ssh.hostId') AS ssh FROM nodes WHERE id = ?",
      )
      .get(nodeId) as { paired?: unknown; ssh?: unknown } | undefined;
    if (typeof row?.paired === "string" && row.paired !== "") {
      return { kind: "paired", hostId: row.paired };
    }
    if (typeof row?.ssh === "string" && row.ssh !== "") {
      return { kind: "ssh", hostId: row.ssh };
    }
  } catch {
    // 读不了：当本机。
  }
  return LOCAL_HOST;
}

/** 节点跑在非本机的哪台主机上（SSH 或配对）；本机答 `undefined`。 */
export function remoteHostOfNode(
  database: DatabaseSync,
  nodeId: string | null,
): string | undefined {
  const host = nodeHostOfNode(database, nodeId);
  return host.kind === "local" ? undefined : host.hostId;
}
