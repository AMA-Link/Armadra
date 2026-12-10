import { DatabaseSync } from "node:sqlite";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { loadMigrations } from "../db/migrations";
import { listExecutionHosts } from "../settings/execution-hosts";
import { SettingsStore } from "../settings/store";
import { workerFleet } from "./fleet";
import {
  ExecutionLinks,
  pairable,
  pairedHostId,
  setPairedMachines,
  sourceIdOfHost,
} from "./machines";

const migrations = loadMigrations(
  join(dirname(fileURLToPath(import.meta.url)), "../db/migrations"),
);

const WIN = "1".repeat(32);

let database: DatabaseSync;
let links: ExecutionLinks;

function source(sourceId: string) {
  database
    .prepare(
      "INSERT INTO client_sources(source_id, kind, label, added_at_ms) VALUES(?, 'direct', 'Windows', 1)",
    )
    .run(sourceId);
}

beforeEach(() => {
  database = new DatabaseSync(":memory:");
  database.exec("PRAGMA foreign_keys = ON");
  for (const migration of migrations) database.exec(migration.sql);
  links = new ExecutionLinks(database, () => 1000);
  source(WIN);
});
afterEach(() => {
  setPairedMachines(undefined);
  workerFleet().clear();
  database.close();
});

describe("execution_links", () => {
  it("names the host p-<sourceId>, which satisfies the SSH host id rule", () => {
    const machine = links.enable(WIN);
    expect(machine).toEqual({
      hostId: `p-${WIN}`,
      sourceId: WIN,
      enabled: true,
      addedAtMs: 1000,
    });
    expect(machine.hostId).toMatch(/^[A-Za-z0-9_-]+$/u);
    expect(sourceIdOfHost(machine.hostId)).toBe(WIN);
    expect(sourceIdOfHost("p-nope")).toBeUndefined();
    expect(sourceIdOfHost("far")).toBeUndefined();
  });

  it("keeps the registration when switched off, and enabling again is idempotent", () => {
    links.enable(WIN);
    expect(links.setEnabled(pairedHostId(WIN), false)?.enabled).toBe(false);
    expect(links.list()).toHaveLength(1);
    links.enable(WIN);
    links.enable(WIN);
    expect(links.list()).toHaveLength(1);
    expect(links.get(pairedHostId(WIN))?.enabled).toBe(true);
  });

  it("is removed with its source", () => {
    links.enable(WIN);
    database.prepare("DELETE FROM client_sources WHERE source_id = ?").run(WIN);
    expect(links.list()).toEqual([]);
  });

  it("refuses a registration with no such source or a malformed host id", () => {
    expect(() => links.enable("3".repeat(32))).toThrow();
    expect(() =>
      database
        .prepare(
          "INSERT INTO execution_links(host_id, source_id, added_at_ms) VALUES('x', ?, 1)",
        )
        .run(WIN),
    ).toThrow();
  });

  it("only registers my own paired computers", () => {
    const row = (
      origin: "mine" | "shared",
      kind: "direct" | "local" | "hosted",
    ) => ({ origin, kind }) as never;
    expect(pairable(row("mine", "direct"))).toBe(true);
    expect(pairable(row("shared", "direct"))).toBe(false);
    expect(pairable(row("mine", "local"))).toBe(false);
    expect(pairable(row("mine", "hosted"))).toBe(false);
  });
});

describe("the machine list", () => {
  it("appends registered computers after this machine and the SSH hosts", () => {
    links.enable(WIN);
    setPairedMachines({
      list: () => links.list().map((entry) => ({ ...entry, name: "Windows" })),
    });
    const settings = SettingsStore.inMemory({});
    const answer = listExecutionHosts({
      settings,
      workspaceCounts: () => new Map([[pairedHostId(WIN), 2]]),
    });
    const rows = answer.body as Record<string, unknown>[];
    expect(rows.map((row) => row.kind)).toEqual(["local", "paired"]);
    expect(rows[1]).toMatchObject({
      executionHostId: pairedHostId(WIN),
      name: "Windows",
      transport: "paired",
      sourceId: WIN,
      enabled: true,
      online: false,
      workspaceCount: 2,
    });
  });

  it("reports platform and online from the last handshake", () => {
    links.enable(WIN);
    setPairedMachines({
      list: () => links.list().map((entry) => ({ ...entry, name: "Windows" })),
    });
    workerFleet().handshake(pairedHostId(WIN), {
      runtimeVersion: "0.27.0",
      capabilities: [],
      platform: "win32",
      architecture: "x64",
    });
    const rows = listExecutionHosts({
      settings: SettingsStore.inMemory({}),
      workspaceCounts: () => new Map(),
    }).body as Record<string, unknown>[];
    expect(rows[1]).toMatchObject({
      platform: "win32",
      architecture: "x64",
      online: true,
    });
    workerFleet().disconnected(pairedHostId(WIN));
    const after = listExecutionHosts({
      settings: SettingsStore.inMemory({}),
      workspaceCounts: () => new Map(),
    }).body as Record<string, unknown>[];
    expect(after[1]).toMatchObject({ online: false });
  });
});
