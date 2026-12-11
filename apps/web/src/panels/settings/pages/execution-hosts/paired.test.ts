import { describe, expect, it } from "vitest";
import type { ExecutionHost } from "@armadra/shared";

import type { SourceDescriptor } from "../../../../sources/types";
import { pairedMachines } from "./paired";

const source = (
  sourceId: string,
  label: string,
  extra: Partial<SourceDescriptor> = {},
): SourceDescriptor => ({
  sourceId,
  kind: "direct",
  label,
  baseUrl: "",
  relayOrigin: "",
  cloudIssuer: "",
  fingerprint: "",
  orderIndex: 1,
  ...extra,
});
const host = (sourceId: string, extra: Partial<ExecutionHost> = {}) =>
  ({
    executionHostId: `p-${sourceId}`,
    name: "x",
    kind: "paired",
    sourceId,
    enabled: true,
    workerConfigured: true,
    workspaceCount: 0,
    ...extra,
  }) as ExecutionHost;

describe("pairedMachines", () => {
  const sources = [
    source("local", "This Mac", { kind: "local" }),
    source("aa", "Studio PC", { origin: "mine" }),
    source("bb", "Friend PC", { origin: "shared" }),
    source("cc", "Hosted", { kind: "hosted", origin: "mine" }),
    source("dd", "Office Mac", { kind: "relayed", origin: "mine" }),
  ];

  it("只列我自己的直连或中转电脑，没登记的开关关着、没有状态", () => {
    const rows = pairedMachines(sources, [host("aa", { online: true })]);
    expect(rows.map((row) => [row.name, row.enabled, row.status])).toEqual([
      ["Studio PC", true, "online"],
      ["Office Mac", false, null],
    ]);
    expect(rows[0]!.hostId).toBe("p-aa");
  });

  it("状态：待升级压过在线，离线，关着的没有状态", () => {
    const rows = pairedMachines(
      [
        source("aa", "A", { origin: "mine" }),
        source("bb", "B", { origin: "mine" }),
        source("cc", "C", { origin: "mine" }),
      ],
      [
        host("aa", {
          online: true,
          worker: {
            version: "1",
            capabilities: [],
            outdated: true,
            connected: true,
            checkedAt: "",
          },
        }),
        host("bb"),
        host("cc", { enabled: false, online: true }),
      ],
    );
    expect(rows.map((row) => row.status)).toEqual([
      "outdated",
      "offline",
      null,
    ]);
  });

  it("平台、架构、版本与健康记录带出来", () => {
    const [row] = pairedMachines(
      [source("aa", "A", { origin: "mine" })],
      [
        host("aa", {
          platform: "win32",
          architecture: "x64",
          worker: {
            version: "0.27.0",
            capabilities: [],
            outdated: false,
            connected: true,
            checkedAt: "",
          },
          health: [{ at: "t", event: "handshake", ok: true }],
        }),
      ],
    );
    expect(row).toMatchObject({
      platform: "win32",
      architecture: "x64",
      version: "0.27.0",
    });
    expect(row!.health).toHaveLength(1);
  });
});
