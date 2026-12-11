import { describe, expect, it } from "vitest";
import type { ExecutionHost } from "@armadra/shared";

import {
  type Machine,
  machineOfNode,
  machinesOf,
  nodeHostId,
  nodeHostOffline,
} from "./machines";

const PAIRED = `p-${"a".repeat(32)}`;

function host(patch: Partial<ExecutionHost>): ExecutionHost {
  return {
    executionHostId: "local-runtime",
    name: "本机",
    kind: "local",
    workerConfigured: true,
    workspaceCount: 0,
    ...patch,
  } as ExecutionHost;
}

describe("machinesOf", () => {
  const hosts = [
    host({}),
    host({
      executionHostId: PAIRED,
      name: "办公室 PC",
      kind: "paired",
      enabled: true,
      platform: "win32",
      online: true,
    }),
    host({
      executionHostId: `p-${"b".repeat(32)}`,
      name: "没开的",
      kind: "paired",
      enabled: false,
    }),
    host({ executionHostId: "build", name: "构建机", kind: "ssh" }),
    host({
      executionHostId: "bare",
      name: "只有终端",
      kind: "ssh",
      workerConfigured: false,
    }),
  ];

  it("只列开着的配对电脑与配了 Worker 的 SSH 主机", () => {
    expect(machinesOf(hosts).map((machine) => machine.name)).toEqual([
      "办公室 PC",
      "构建机",
    ]);
  });

  it("配对电脑有连接状态，SSH 主机没有", () => {
    const [paired, ssh] = machinesOf(hosts);
    expect(paired?.status).toBe("online");
    expect(ssh?.status).toBeNull();
  });

  it("Worker 过旧是待升级，断开是离线", () => {
    const worker = {
      version: "0.1.0",
      capabilities: [],
      checkedAt: "",
      connected: true,
    };
    expect(
      machinesOf([
        host({
          executionHostId: PAIRED,
          kind: "paired",
          enabled: true,
          worker: { ...worker, outdated: true },
        }),
      ])[0]?.status,
    ).toBe("outdated");
    expect(
      machinesOf([
        host({ executionHostId: PAIRED, kind: "paired", enabled: true }),
      ])[0]?.status,
    ).toBe("offline");
  });
});

describe("nodeHostId / machineOfNode", () => {
  const machines = machinesOf([
    host({
      executionHostId: PAIRED,
      name: "办公室 PC",
      kind: "paired",
      enabled: true,
      online: true,
    }),
  ]);

  it("host 是配对电脑，ssh 是 SSH 主机，都没有是本机", () => {
    expect(nodeHostId({ host: { hostId: PAIRED } })).toBe(PAIRED);
    expect(nodeHostId({ ssh: { hostId: "build" } })).toBe("build");
    expect(nodeHostId({})).toBeNull();
    expect(machineOfNode({}, machines)).toBeNull();
  });

  it("机器表里没有时退回 id，不假装本机", () => {
    expect(
      machineOfNode({ host: { hostId: `p-${"c".repeat(32)}` } }, machines),
    ).toMatchObject({ kind: "paired", status: null });
  });

  it("只有离线的配对电脑盖主机离线", () => {
    expect(nodeHostOffline(null)).toBe(false);
    expect(
      nodeHostOffline(machineOfNode({ host: { hostId: PAIRED } }, machines)),
    ).toBe(false);
    expect(
      nodeHostOffline({
        hostId: PAIRED,
        name: "x",
        kind: "paired",
        status: "offline",
      }),
    ).toBe(true);
    expect(
      nodeHostOffline({
        hostId: "b",
        name: "x",
        kind: "ssh",
        status: "offline",
      }),
    ).toBe(false);
  });

  it("优先读节点状态里的 hostOffline，没有时回落到机器连接状态", () => {
    const online = machineOfNode({ host: { hostId: PAIRED } }, machines);
    expect(nodeHostOffline(online, { hostOffline: true })).toBe(true);
    expect(nodeHostOffline(null, { hostOffline: true })).toBe(true);
    expect(nodeHostOffline(online, {})).toBe(false);
    const down: Machine = {
      hostId: PAIRED,
      name: "x",
      kind: "paired",
      status: "offline",
    };
    expect(nodeHostOffline(down, undefined)).toBe(true);
    expect(nodeHostOffline(down, {})).toBe(true);
  });
});
