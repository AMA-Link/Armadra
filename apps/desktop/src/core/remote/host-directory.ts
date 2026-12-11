/**
 * 机器目录：跨机派活要问的两件事——这台机器叫什么、现在能不能派活（契约 §152）。
 *
 * 机器是 SSH 主机（`settings.ssh.hosts[]`）加已开为执行主机的配对电脑（迁移 0082）。
 * 「能不能派活」是握手事实：连得上、版本与能力够。目录是一个可替换的接缝：装配好的
 * core 用远端域与设置域答，用例换成替身，不起任何进程。
 */

import { VERSION } from "../instance";
import { parseHosts } from "../settings/ssh-hosts";
import { settingsDomain } from "../settings/index";
import { hostKindOf } from "../terminal/node-host";
import { HandshakeRefused } from "./handshake";
import { workerFleet } from "./fleet";
import { pairedMachines } from "./machines";
import { remoteDomain } from "./index";
import { RemoteError } from "./worker";

export interface Machine {
  /** 执行主机 id：SSH 主机的 id，或 `p-<sourceId>`。 */
  readonly hostId: string;
  readonly name: string;
  readonly kind: "ssh" | "paired";
  /** 配对电脑的「用作执行主机」开关；SSH 主机恒为真。 */
  readonly enabled: boolean;
  /** SSH 主机没配 Worker：只能开终端，派不了活。 */
  readonly workerConfigured: boolean;
}

/** 握手事实。 */
export interface HostFacts {
  readonly platform?: string | undefined;
  readonly version: string;
  readonly capabilities: readonly string[];
  /** 版本或能力过旧（舰队的判定）。 */
  readonly outdated: boolean;
}

export interface HostDirectory {
  list(): readonly Machine[];
  /** 连上这台机器并答握手事实；连不上抛 {@link RemoteError}（`host_*` 码）。 */
  facts(hostId: string): Promise<HostFacts>;
}

/** 连接失败 → 跨机派活的拒绝码。 */
export function hostFailure(failure: unknown): RemoteError {
  if (failure instanceof RemoteError) {
    if (failure.code === "host_disabled") return failure;
    if (failure.code === "host_outdated" || failure.code === "unsupported") {
      return new RemoteError(409, "host_outdated", failure.message);
    }
    if (failure.code === "host_forbidden") {
      return new RemoteError(403, "host_forbidden", failure.message);
    }
    return new RemoteError(503, "host_offline", failure.message);
  }
  if (failure instanceof HandshakeRefused) {
    return new RemoteError(409, "host_outdated", failure.message);
  }
  return new RemoteError(
    503,
    "host_offline",
    failure instanceof Error ? failure.message : String(failure),
  );
}

const live: HostDirectory = {
  list() {
    const settings = settingsDomain()?.settings.snapshot();
    const ssh: Machine[] =
      settings === undefined
        ? []
        : parseHosts(settings).map((host) => ({
            hostId: host.id,
            name: host.name,
            kind: "ssh",
            enabled: true,
            workerConfigured: host.worker !== undefined,
          }));
    const paired: Machine[] = (pairedMachines()?.list() ?? []).map((entry) => ({
      hostId: entry.hostId,
      name: entry.name,
      kind: "paired",
      enabled: entry.enabled,
      workerConfigured: true,
    }));
    return [...ssh, ...paired];
  },
  async facts(hostId) {
    const domain = remoteDomain();
    if (domain === undefined) {
      throw new RemoteError(503, "host_offline", "这个 core 没有装配远端执行");
    }
    try {
      const worker = domain.workers.get(
        hostKindOf(hostId) === "ssh" ? domain.host(hostId) : undefined,
        hostId,
      );
      if (!worker.live) await worker.probe();
    } catch (failure) {
      throw hostFailure(failure);
    }
    const status = workerFleet().status(hostId);
    if (status === undefined || !status.connected) {
      throw new RemoteError(503, "host_offline", "没有握手成功的连接");
    }
    return {
      platform: status.platform,
      version: status.version,
      capabilities: status.capabilities,
      outdated: status.outdated,
    };
  },
};

let current: HostDirectory = live;

export function hostDirectory(): HostDirectory {
  return current;
}

/** 用例换目录；返回之前那个。 */
export function setHostDirectory(
  next: HostDirectory | undefined,
): HostDirectory {
  const previous = current;
  current = next ?? live;
  return previous;
}

/** 两个版本号的 X.Y 是否相同（跨机派活的版本门，设计 §4.4）。 */
export function sameMinor(a: string, b: string = VERSION): boolean {
  const take = (version: string): string =>
    version.split(".").slice(0, 2).join(".");
  return take(a) !== "" && take(a) === take(b);
}
