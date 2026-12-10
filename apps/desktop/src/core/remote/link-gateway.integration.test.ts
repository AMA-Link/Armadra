/**
 * 两个真 core、一条真的 Gateway TLS 链路（契约 §144）：B 是被控端（隔离数据目录，
 * Gateway 开在回环，本地 CA），A 一侧是真的 `SourceClient` 配对出来的 owner 设备
 * 会话与真的 `PairedTransport`。走完整条路：配对 → hello 能力 → 状态（开关缺省
 * 关）→ 开关打开 → ws-ticket → `wss` 升级（钉扎 CA）→ B 起真的 Worker 子进程 →
 * 在 B 的磁盘上写文件。再验：撤销设备、关开关都立刻断开。
 *
 * 经中转的那条路要 relay 与 armadra-cloud，不在这里（见 PR 说明）。
 */

import { readFileSync, writeFileSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { type RunningCore, run } from "../main";
import { settingsDomain } from "../settings";
import { temporary } from "../files/workspace.fixture";
import { tempDir } from "../testing/temp-dir";
import {
  loopbackSession,
  type LoopbackSession,
} from "../testing/loopback-session";
import { networkTransport } from "../sources/http-client";
import { SourceClient, type NativeCredentials } from "../sources/source-client";
import { PairedTransport } from "./paired-transport";
import { RemoteError, RemoteWorker } from "./worker";
import { disposeWorkerBundle, workerBundle } from "./worker.fixture";

const here = dirname(fileURLToPath(import.meta.url));
const migrationsDir = resolve(here, "../db/migrations");

let core: RunningCore;
let loopback: string;
let session: LoopbackSession;
let origin = "";
let fingerprint = "";
let credentials: NativeCredentials;
const peer = new SourceClient(networkTransport);

async function local(method: string, path: string, body?: unknown) {
  const response = await fetch(new URL(path, loopback), {
    method,
    headers: { ...session.headers, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, body: await response.text() };
}

beforeAll(async () => {
  const entry = await workerBundle();
  vi.stubEnv("ARMADRA_CORE_ENTRY", entry);
  vi.stubEnv("ARMADRA_CONNECT_INCLUDE_LOOPBACK", "1");
  const webRoot = tempDir("armadra-link-web-");
  writeFileSync(join(webRoot, "index.html"), "<!doctype html>");
  vi.stubEnv("ARMADRA_GATEWAY_WEB_ROOT", webRoot);
  core = await run({
    argv: [
      "--listen",
      "tcp:127.0.0.1:0",
      "--data-dir",
      tempDir("armadra-link-host-"),
    ],
    env: {
      ARMADRA_CORE: "ts",
      ARMADRA_CORE_MIGRATIONS_DIR: migrationsDir,
      ARMADRA_LOG: "error",
    },
    stdout: () => {},
  });
  const tcp = core.bound.find((spec) => spec.kind === "tcp");
  if (tcp?.kind !== "tcp") throw new Error("no TCP listener");
  loopback = `http://${tcp.host}:${tcp.port}`;
  session = await loopbackSession(core, loopback);
  const opened = await local("PUT", "/api/gateway", {
    enabled: true,
    listen: "loopback",
  });
  expect(opened.status, opened.body).toBe(200);
  const status = JSON.parse(opened.body) as {
    origin: string;
    tls: { fingerprint: string };
  };
  origin = status.origin;
  fingerprint = status.tls.fingerprint;
  const offer = await local("POST", "/api/rpc/connect/offer", {});
  const ticket = /#pair=([^&]+)/.exec(
    (JSON.parse(offer.body) as { json: { direct: { webUrl: string } } }).json
      .direct.webUrl,
  )?.[1] as string;
  credentials = await peer.pair({ base: origin, fingerprint }, ticket);
}, 120_000);

afterAll(async () => {
  vi.unstubAllEnvs();
  await core?.stop();
  disposeWorkerBundle();
});

function transport(): PairedTransport {
  return new PairedTransport("a".repeat(32), "Windows", () => ({
    endpoint: async () => ({
      address: { base: origin, fingerprint },
      session: {
        accessToken: credentials.accessToken,
        httpBase: origin,
        wsBase: origin.replace("https:", "wss:"),
        via: "direct",
      },
    }),
    peer,
  }));
}

function remote(): RemoteWorker {
  return new RemoteWorker({
    dataDir: "/nonexistent",
    host: { id: `p-${"a".repeat(32)}`, name: "Windows" },
    version: "0.1.0",
    transport: transport(),
  });
}

describe("Worker over a real Gateway", () => {
  it("is refused while the host toggle is off (the default), with a readable reason", async () => {
    const error = await remote()
      .probe()
      .catch((failure: unknown) => failure);
    expect(error).toBeInstanceOf(RemoteError);
    expect((error as RemoteError).code).toBe("host_disabled");
  });

  it("runs a file operation on the host once the toggle is on", async () => {
    settingsDomain()?.settings.patch({ host: { allowExecute: true } });
    const dir = temporary("armadra-link-root-");
    const worker = remote();
    try {
      await worker.probe();
      await worker.request(
        "files.write",
        {
          root: dir.path,
          args: { path: "from-controller.txt", content: "hi" },
        },
        false,
      );
      expect(readFileSync(join(dir.path, "from-controller.txt"), "utf8")).toBe(
        "hi",
      );
    } finally {
      worker.close();
      dir.remove();
    }
  }, 60_000);

  it("drops the link when the toggle is turned off", async () => {
    settingsDomain()?.settings.patch({ host: { allowExecute: true } });
    const worker = remote();
    await worker.probe();
    expect(worker.live).toBe(true);
    settingsDomain()?.settings.patch({ host: { allowExecute: false } });
    await vi.waitFor(() => expect(worker.live).toBe(false), {
      timeout: 10_000,
    });
    const again = await remote()
      .probe()
      .catch((failure: unknown) => failure);
    expect((again as RemoteError).code).toBe("host_disabled");
  }, 60_000);

  it("drops the link when the device is revoked, and refuses it afterwards", async () => {
    settingsDomain()?.settings.patch({ host: { allowExecute: true } });
    const worker = remote();
    await worker.probe();
    expect(worker.live).toBe(true);
    const listed = JSON.parse(
      (await local("GET", "/api/identity/devices")).body,
    ) as { devices: { deviceId: string; epoch: number }[] };
    const device = listed.devices.find(
      (entry) => entry.deviceId === credentials.deviceId,
    );
    expect(device).toBeDefined();
    const revoked = await local("POST", "/api/identity/devices/revoke", {
      deviceId: credentials.deviceId,
      expectedRevision: device?.epoch,
    });
    expect(revoked.status, revoked.body).toBe(200);
    await vi.waitFor(() => expect(worker.live).toBe(false), {
      timeout: 10_000,
    });
    const again = await remote()
      .probe()
      .catch((failure: unknown) => failure);
    expect(again).toBeInstanceOf(RemoteError);
    expect(["host_forbidden", "unavailable"]).toContain(
      (again as RemoteError).code,
    );
  }, 60_000);
});
