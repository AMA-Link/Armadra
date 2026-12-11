import type { ExecutionHost, ExecutionHostHealth } from "@armadra/shared";

import { originOf } from "../../../../sources/origin";
import type { SourceDescriptor } from "../../../../sources/types";
import type { StatusTone } from "@/ui/status-pill";

/** 配对电脑的执行主机 id 前缀（契约 §144）：`p-<sourceId>`。 */
export const PAIRED_PREFIX = "p-";

export type MachineStatus = "online" | "offline" | "outdated";

/** 「我的其他电脑」里的一行：源表的一台电脑，加上它的执行主机登记（可能还没有）。 */
export interface PairedMachine {
  sourceId: string;
  hostId: string;
  name: string;
  /** 「用作执行主机」；没登记过就是关。 */
  enabled: boolean;
  platform?: string;
  architecture?: string;
  /** Worker 版本；还没握过手不出现。 */
  version?: string;
  /** 开着时才有状态；关着的机器没有连接可言。 */
  status: MachineStatus | null;
  health: readonly ExecutionHostHealth[];
}

export const STATUS_TONE: Record<MachineStatus, StatusTone> = {
  online: "done",
  offline: "paused",
  outdated: "attention",
};

function statusOf(host: ExecutionHost): MachineStatus | null {
  if (host.enabled !== true) return null;
  if (host.worker?.outdated === true) return "outdated";
  return host.online === true || host.worker?.connected === true
    ? "online"
    : "offline";
}

/**
 * 机器列表的第三组：只列 `origin = mine` 的配对电脑（直连或经中转），本机行与别人
 * 分享的源都不是能起 Worker 的电脑。执行主机表里没有的就是还没登记，开关关着。
 */
export function pairedMachines(
  sources: readonly SourceDescriptor[],
  hosts: readonly ExecutionHost[],
): PairedMachine[] {
  const registered = new Map<string, ExecutionHost>();
  for (const host of hosts) {
    if (host.kind === "paired" && host.sourceId !== undefined)
      registered.set(host.sourceId, host);
  }
  return sources
    .filter(
      (source) =>
        (source.kind === "direct" || source.kind === "relayed") &&
        originOf(source) === "mine",
    )
    .map((source) => {
      const host = registered.get(source.sourceId);
      return {
        sourceId: source.sourceId,
        hostId: `${PAIRED_PREFIX}${source.sourceId}`,
        name: source.label || host?.name || source.sourceId,
        enabled: host?.enabled === true,
        ...(host?.platform === undefined ? {} : { platform: host.platform }),
        ...(host?.architecture === undefined
          ? {}
          : { architecture: host.architecture }),
        ...(host?.worker?.version ? { version: host.worker.version } : {}),
        status: host === undefined ? null : statusOf(host),
        health: host?.health ?? [],
      };
    });
}
