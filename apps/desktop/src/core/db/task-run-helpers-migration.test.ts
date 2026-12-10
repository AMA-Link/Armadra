import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { loadMigrations } from "./migrations";

/** 迁移 0080（#1124）：帮手的五列，旧行是缺省值。 */

const directory = join(dirname(fileURLToPath(import.meta.url)), "migrations");
const migrations = loadMigrations(directory);

let database: DatabaseSync;

beforeEach(() => {
  database = new DatabaseSync(":memory:");
});

afterEach(() => database.close());

describe("0080 task run helpers", () => {
  it("adds the helper columns and leaves existing rows at their defaults", () => {
    for (const migration of migrations) {
      if (migration.version === 80) break;
      database.exec(migration.sql);
    }
    database.exec("PRAGMA foreign_keys = OFF");
    database
      .prepare(
        "INSERT INTO workflow_task_runs(task_id, coordinator_node_id, runner_id, node_id, status, started_at) " +
          "VALUES('t', 'c', 'claude', 'n', 'running', 1)",
      )
      .run();
    database.exec(migrations.find((m) => m.version === 80)?.sql ?? "");
    const row = database
      .prepare(
        "SELECT helpers, helper_role, parent_task_id, root_node_id, depth FROM workflow_task_runs WHERE task_id = 't'",
      )
      .get() as Record<string, unknown>;
    expect(row).toEqual({
      helpers: null,
      helper_role: null,
      parent_task_id: null,
      root_node_id: null,
      depth: 1,
    });
  });
});
