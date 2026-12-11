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
