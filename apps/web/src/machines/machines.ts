import type { ExecutionHost, TerminalNodeData } from "@armadra/shared";

import type { MachineStatus } from "@/panels/settings/pages/execution-hosts/paired";

/** 画布上能选的一台机器：开着的配对电脑，或配了 Worker 的 SSH 主机。 */
export interface Machine {
  hostId: string;
  name: string;
  kind: "ssh" | "paired";
  platform?: string | undefined;
  /** 没有连接可言（SSH 主机按需连）时是 `null`。 */
  status: MachineStatus | null;
}

function statusOf(host: ExecutionHost): MachineStatus | null {
  if (host.kind !== "paired") return null;
  if (host.worker?.outdated === true) return "outdated";
  return host.online === true || host.worker?.connected === true
    ? "online"
    : "offline";
}

/** 执行主机表 → 画布能选的机器。本机、没开的配对电脑、没配 Worker 的 SSH 主机都不列。 */
export function machinesOf(hosts: readonly ExecutionHost[]): Machine[] {
  const machines: Machine[] = [];
  for (const host of hosts) {
    if (host.kind === "local") continue;
    if (host.kind === "paired" && host.enabled !== true) continue;
    if (host.kind === "ssh" && !host.workerConfigured) continue;
    machines.push({
      hostId: host.executionHostId,
      name: host.name,
      kind: host.kind,
      platform: host.platform,
      status: statusOf(host),
    });
  }
  return machines;
}

/** 节点分派在哪台机器（契约 §152.1）：`host.hostId` 配对电脑，`ssh.hostId` SSH 主机，都没有是本机。 */
export function nodeHostId(
  data: Pick<TerminalNodeData, "host" | "ssh"> | undefined,
): string | null {
  return data?.host?.hostId ?? data?.ssh?.hostId ?? null;
}

/**
 * 节点所在机器；机器表里没有（被删、关了开关）时退回 id 与未知状态，不假装本机。
 */
export function machineOfNode(
  data: Pick<TerminalNodeData, "host" | "ssh"> | undefined,
  machines: readonly Machine[],
): Machine | null {
  const hostId = nodeHostId(data);
  if (hostId === null) return null;
  return (
    machines.find((machine) => machine.hostId === hostId) ?? {
      hostId,
      name: hostId,
      kind: data?.host !== undefined ? "paired" : "ssh",
      status: null,
    }
  );
}

/**
 * 节点是否该盖上「主机离线」（契约 §153）：优先读节点自己的状态里 core 给的
 * `hostOffline`；状态里没有（core 还没推过这个节点的帧）时回落到机器的连接状态，
 * 只对配对电脑生效。
 */
export function nodeHostOffline(
  machine: Machine | null,
  status?: { readonly hostOffline?: true | undefined } | undefined,
): boolean {
  if (status?.hostOffline === true) return true;
  return machine?.kind === "paired" && machine.status === "offline";
}
