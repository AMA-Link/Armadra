import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { supervises, supervisorChain } from "./supervision";

function open(): DatabaseSync {
  const database = new DatabaseSync(":memory:");
  database.exec(
    "CREATE TABLE nodes (id TEXT PRIMARY KEY, board_id TEXT);" +
      "CREATE TABLE edges (id TEXT PRIMARY KEY, source_node_id TEXT, target_node_id TEXT, role TEXT, created_at INTEGER DEFAULT 0);",
  );
  for (const id of ["a", "b", "c", "d", "e", "x"]) {
    database.prepare("INSERT INTO nodes VALUES (?, 'board')").run(id);
  }
  return database;
}

function link(
  database: DatabaseSync,
  id: string,
  source: string,
  target: string,
  role = "supervises",
): void {
  database
    .prepare(
      "INSERT INTO edges (id, source_node_id, target_node_id, role) VALUES (?,?,?,?)",
    )
    .run(id, source, target, role);
}

describe("supervision", () => {
  it("walks up the supervises edges and stops after three levels", () => {
    const database = open();
    link(database, "1", "a", "b");
    link(database, "2", "b", "c");
    link(database, "3", "c", "d");
    link(database, "4", "d", "e");
    link(database, "5", "x", "e", "context");
    expect(supervisorChain(database, "e")).toEqual(["d", "c", "b"]);
    expect(supervises(database, "b", "e")).toBe(true);
    expect(supervises(database, "a", "e")).toBe(false);
    expect(supervises(database, "x", "e")).toBe(false);
  });

  it("counts a cycle once", () => {
    const database = open();
    link(database, "1", "a", "b");
    link(database, "2", "b", "a");
    expect(supervisorChain(database, "b")).toEqual(["a"]);
  });
});
