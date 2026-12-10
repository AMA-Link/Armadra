import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { loadMigrations } from "./migrations";

/** 迁移 0076（#1123）：`agent_status.block_reason` / `block_source` / `block_resets_at`，可空，旧行为 NULL。 */

const directory = join(dirname(fileURLToPath(import.meta.url)), "migrations");
const migrations = loadMigrations(directory);

let database: DatabaseSync;

beforeEach(() => {
  database = new DatabaseSync(":memory:");
});

afterEach(() => database.close());

describe("0076 agent status block reason", () => {
  it("adds three nullable columns and keeps existing rows NULL", () => {
    for (const migration of migrations) {
      if (migration.version === 76) break;
      database.exec(migration.sql);
    }
    database.exec("PRAGMA foreign_keys = OFF");
    database
      .prepare(
        "INSERT INTO agent_status(node_id, workspace_id, agent_id, unread, verified, restored, updated_at) " +
          "VALUES('n', 'w', 'claude', 0, 0, 0, 't')",
      )
      .run();
    database.exec(migrations.find((m) => m.version === 76)?.sql ?? "");
    for (const name of ["block_reason", "block_source", "block_resets_at"]) {
      const column = database
        .prepare(
          "SELECT \"notnull\" AS required FROM pragma_table_info('agent_status') WHERE name = ?",
        )
        .get(name) as { required: number } | undefined;
      expect(column?.required).toBe(0);
    }
    const row = database
      .prepare(
        "SELECT block_reason, block_source, block_resets_at FROM agent_status WHERE node_id = 'n'",
      )
      .get() as Record<string, string | null>;
    expect(row).toEqual({
      block_reason: null,
      block_source: null,
      block_resets_at: null,
    });
  });
});
