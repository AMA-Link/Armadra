import type { HostCheckout } from "@/api/settings";
import type { CheckoutApi } from "@/machines/CheckoutDialog";
import { type Machine, machinesOf } from "@/machines/machines";
import type { ExecutionHost } from "@armadra/shared";
import type { PairedMachine } from "@/panels/settings/pages/execution-hosts/paired";

/** 「机器」分区的假数据：三台配对电脑各一种状态，外加一台没开的。 */
export const PAIRED_FLEET: PairedMachine[] = [
  {
    sourceId: "a1",
    hostId: "p-a1",
    name: "Studio PC",
    enabled: true,
    platform: "win32",
    architecture: "x64",
    version: "0.27.0",
    status: "online",
    health: [
      {
        at: "2026-12-11T09:12:03.000Z",
        event: "handshake",
        ok: true,
        version: "0.27.0",
      },
      { at: "2026-12-11T09:48:41.000Z", event: "disconnected", ok: false },
      {
        at: "2026-12-11T09:49:12.000Z",
        event: "failed",
        ok: false,
        code: "unreachable",
      },
      {
        at: "2026-12-11T09:51:30.000Z",
        event: "handshake",
        ok: true,
        version: "0.27.0",
      },
    ],
  },
  {
    sourceId: "a2",
    hostId: "p-a2",
    name: "Office Mac",
    enabled: true,
    platform: "darwin",
    architecture: "arm64",
    version: "0.26.1",
    status: "outdated",
    health: [],
  },
  {
    sourceId: "a3",
    hostId: "p-a3",
    name: "Lab Linux",
    enabled: true,
    platform: "linux",
    architecture: "x64",
    version: "0.27.0",
    status: "offline",
    health: [],
  },
  {
    sourceId: "a4",
    hostId: "p-a4",
    name: "Spare PC",
    enabled: false,
    platform: "win32",
    status: null,
    health: [],
  },
];

/** 画布上选机器与机器标识的假数据（W7b）：执行主机表里的三台配对电脑，名字与上面一致。 */
export const CANVAS_HOSTS: ExecutionHost[] = [
  {
    executionHostId: "p-a1",
    name: "Studio PC",
    kind: "paired",
    enabled: true,
    platform: "win32",
    online: true,
    workerConfigured: true,
    workspaceCount: 0,
  },
  {
    executionHostId: "p-a2",
    name: "Office Mac",
    kind: "paired",
    enabled: true,
    platform: "darwin",
    online: true,
    workerConfigured: true,
    workspaceCount: 0,
    worker: {
      version: "0.26.1",
      capabilities: [],
      outdated: true,
      connected: true,
      checkedAt: "2026-12-11T09:00:00.000Z",
    },
  },
  {
    executionHostId: "p-a3",
    name: "Lab Linux",
    kind: "paired",
    enabled: true,
    platform: "linux",
    online: false,
    workerConfigured: true,
    workspaceCount: 0,
  },
];

export const CANVAS_MACHINES: Machine[] = machinesOf(CANVAS_HOSTS);

const CHECKOUT: HostCheckout = {
  workspaceId: "showcase",
  hostId: "p-a1",
  rootPath: "C:\\src\\armadra",
  repoKey: "github.com/ama-link/armadra",
  updatedAtMs: 1_765_000_000_000,
};

/** 检出对话框的假接口：已登记、就绪。 */
export const FAKE_CHECKOUT_API: CheckoutApi = {
  hostCheckout: async () => CHECKOUT,
  registerHostCheckout: async () => CHECKOUT,
  removeHostCheckout: async () => true,
  hostReadiness: async () => ({
    ok: true,
    ref: { branch: "main", commit: "c1d2e3f", pushed: true },
    fetchNeeded: false,
  }),
};
