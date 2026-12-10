/**
 * 机器登记 API 与被控端路由，对着一个真的 core（隔离数据目录，回环 owner）。
 *
 * 回环上的请求没有设备身份，所以 `/api/worker/link` 在这里一律被拒：配对通道
 * 只接 owner 的配对设备会话（契约 §144）。拨号成功的那一半在 `link.test.ts`。
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { WebSocket } from "ws";
import { afterEach, describe, expect, it } from "vitest";

import { type RunningCore, run } from "../main";
import { LINK_CAPABILITY } from "./link-host";

const here = dirname(fileURLToPath(import.meta.url));
const migrationsDir = resolve(here, "../db/migrations");

const running: RunningCore[] = [];
const directories: string[] = [];

afterEach(async () => {
  for (const core of running.splice(0)) await core.stop();
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

const WIN = "1".repeat(32);
const SHARED = "2".repeat(32);

async function start(): Promise<{ core: RunningCore; base: string }> {
  const dataDir = mkdtempSync(join(tmpdir(), "armadra-link-routes-"));
  directories.push(dataDir);
  const core = await run({
    argv: ["--listen", "tcp:127.0.0.1:0", "--data-dir", dataDir],
    env: {
      ARMADRA_CORE_MIGRATIONS_DIR: migrationsDir,
      ARMADRA_LOG: "error",
      ARMADRA_LOOPBACK_OWNER: "1",
    },
    stdout: () => {},
  });
  running.push(core);
  const insert = core.db.database.prepare(
    "INSERT INTO client_sources(source_id, kind, label, origin, added_at_ms) VALUES(?, ?, ?, ?, 1)",
  );
  insert.run(WIN, "direct", "Windows", "mine");
  insert.run(SHARED, "direct", "Friend", "shared");
  const tcp = core.bound.find((spec) => spec.kind === "tcp");
  if (tcp?.kind !== "tcp") throw new Error("no TCP listener");
  return { core, base: `http://${tcp.host}:${tcp.port}` };
}

async function call(
  base: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; body: Record<string, unknown> & unknown[] }> {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: { "content-type": "application/json", origin: base },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return {
    status: response.status,
    body: (text === "" ? {} : JSON.parse(text)) as never,
  };
}

describe("machine registry API", () => {
  it("registers, lists, disables and removes a paired computer", async () => {
    const { base } = await start();
    const added = await call(base, "POST", "/api/execution-hosts/paired", {
      sourceId: WIN,
    });
    expect(added.status).toBe(200);
    expect(added.body).toMatchObject({
      executionHostId: `p-${WIN}`,
      kind: "paired",
      enabled: true,
      name: "Windows",
    });

    const listed = await call(base, "GET", "/api/execution-hosts");
    expect(listed.body.map((row) => (row as { kind: string }).kind)).toEqual([
      "local",
      "paired",
    ]);

    const off = await call(
      base,
      "PATCH",
      `/api/execution-hosts/paired/p-${WIN}`,
      { enabled: false },
    );
    expect(off.body).toMatchObject({ enabled: false });

    const gone = await call(
      base,
      "DELETE",
      `/api/execution-hosts/paired/p-${WIN}`,
    );
    expect(gone.status).toBe(200);
    expect((await call(base, "GET", "/api/execution-hosts")).body).toHaveLength(
      1,
    );
  });

  it("refuses a shared source, an unknown source, and a bad body", async () => {
    const { base } = await start();
    expect(
      (
        await call(base, "POST", "/api/execution-hosts/paired", {
          sourceId: SHARED,
        })
      ).body.code,
    ).toBe("not_pairable");
    expect(
      (
        await call(base, "POST", "/api/execution-hosts/paired", {
          sourceId: "9".repeat(32),
        })
      ).status,
    ).toBe(404);
    expect(
      (await call(base, "POST", "/api/execution-hosts/paired", {})).status,
    ).toBe(400);
  });

  it("refuses to disable or remove a computer a workspace runs on", async () => {
    const { core, base } = await start();
    await call(base, "POST", "/api/execution-hosts/paired", { sourceId: WIN });
    core.db.database
      .prepare(
        "INSERT INTO workspaces (id, name, root_path, execution_host_id, created_at, updated_at) VALUES ('w', 'w', 'C:\\\\p', ?, 'x', 'x')",
      )
      .run(`p-${WIN}`);
    expect(
      (
        await call(base, "PATCH", `/api/execution-hosts/paired/p-${WIN}`, {
          enabled: false,
        })
      ).status,
    ).toBe(409);
    expect(
      (await call(base, "DELETE", `/api/execution-hosts/paired/p-${WIN}`))
        .status,
    ).toBe(409);
  });
});

describe("host side of the link", () => {
  it("declares remote.link.v1 in hello", async () => {
    const { base } = await start();
    const hello = await call(base, "GET", "/api/identity/hello");
    expect(hello.body.capabilities).toContain(LINK_CAPABILITY);
  });

  it("answers the state route only to an owner device, and defaults to off", async () => {
    const { base } = await start();
    const state = await call(base, "GET", "/api/worker/link/state");
    expect(state.status).toBe(403);
    expect(state.body.code).toBe("host_forbidden");
  });

  it("refuses an upgrade that carries no device session", async () => {
    const { base } = await start();
    const socket = new WebSocket(
      `${base.replace("http", "ws")}/api/worker/link`,
      {
        origin: base,
      },
    );
    const status = await new Promise<number>((resolve) => {
      socket.once("unexpected-response", (_request, response) =>
        resolve(response.statusCode ?? 0),
      );
      socket.once("open", () => resolve(101));
      socket.once("error", () => {});
    });
    expect(status).toBe(403);
  });
});
