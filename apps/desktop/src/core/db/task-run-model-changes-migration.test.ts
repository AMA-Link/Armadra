import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { loadMigrations } from "./migrations";

/** 迁移 0077（#1123）：`workflow_task_runs.model_changes_json`，可空，旧行为 NULL。 */

const directory = join(dirname(fileURLToPath(import.meta.url)), "migrations");
const migrations = loadMigrations(directory);

let database: DatabaseSync;

beforeEach(() => {
  database = new DatabaseSync(":memory:");
});

afterEach(() => database.close());

describe("0077 task run model changes", () => {
  it("adds one nullable column and keeps existing rows NULL", () => {
    for (const migration of migrations) {
      if (migration.version === 77) break;
      database.exec(migration.sql);
    }
    database.exec("PRAGMA foreign_keys = OFF");
    database
      .prepare(
        "INSERT INTO workflow_task_runs(task_id, coordinator_node_id, runner_id, node_id, status, started_at) " +
          "VALUES('t', 'c', 'claude', 'n', 'running', 1)",
      )
      .run();
    database.exec(migrations.find((m) => m.version === 77)?.sql ?? "");
    const column = database
      .prepare(
        "SELECT \"notnull\" AS required FROM pragma_table_info('workflow_task_runs') WHERE name = 'model_changes_json'",
      )
      .get() as { required: number } | undefined;
    expect(column).toEqual({ required: 0 });
    const row = database
      .prepare(
        "SELECT model_changes_json AS value FROM workflow_task_runs WHERE task_id = 't'",
      )
      .get() as { value: string | null };
    expect(row.value).toBeNull();
  });
});
