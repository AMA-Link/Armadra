import { DatabaseSync } from "node:sqlite";

import { describe, expect, it } from "vitest";

import {
  hostKindOf,
  isPairedHostId,
  nodeHostOf,
  nodeHostOfNode,
  remoteHostOfNode,
} from "./node-host";

const PAIRED = `p-${"a".repeat(32)}`;

describe("nodeHostOf", () => {
  it("没有任何归属就是本机", () => {
    expect(nodeHostOf({})).toEqual({ kind: "local", hostId: "" });
    expect(nodeHostOf(undefined)).toEqual({ kind: "local", hostId: "" });
  });

  it("ssh.hostId 是 SSH 主机，host.hostId 是配对主机", () => {
    expect(nodeHostOf({ ssh: { hostId: "box" } })).toEqual({
      kind: "ssh",
      hostId: "box",
    });
    expect(nodeHostOf({ host: { hostId: PAIRED } })).toEqual({
      kind: "paired",
      hostId: PAIRED,
    });
  });

  it("空串与错形状当没写", () => {
    expect(nodeHostOf({ ssh: { hostId: "" }, host: null }).kind).toBe("local");
    expect(nodeHostOf({ host: { hostId: 3 } }).kind).toBe("local");
  });

  it("节点数据优先于工作空间；只有给了工作空间才继承它的主机", () => {
    expect(nodeHostOf({}, { executionHostId: "box" })).toEqual({
      kind: "ssh",
      hostId: "box",
    });
    expect(nodeHostOf({}, { executionHostId: PAIRED }).kind).toBe("paired");
    expect(nodeHostOf({}, { executionHostId: "" }).kind).toBe("local");
    expect(
      nodeHostOf({ ssh: { hostId: "other" } }, { executionHostId: PAIRED }),
    ).toEqual({ kind: "ssh", hostId: "other" });
  });

  it("配对主机 id 按 p- 加 32 位十六进制认", () => {
    expect(isPairedHostId(PAIRED)).toBe(true);
    expect(isPairedHostId("p-box")).toBe(false);
    expect(hostKindOf("box")).toBe("ssh");
    expect(hostKindOf(PAIRED)).toBe("paired");
  });
});

describe("nodeHostOfNode", () => {
  function database(): DatabaseSync {
    const db = new DatabaseSync(":memory:");
    db.exec("CREATE TABLE nodes (id TEXT PRIMARY KEY, data_json TEXT)");
    const insert = db.prepare("INSERT INTO nodes VALUES (?, ?)");
    insert.run("local", "{}");
    insert.run("ssh", JSON.stringify({ ssh: { hostId: "box" } }));
    insert.run("paired", JSON.stringify({ host: { hostId: PAIRED } }));
    return db;
  }

  it("按节点 id 读两种写法，其余答本机", () => {
    const db = database();
    expect(nodeHostOfNode(db, "ssh")).toEqual({ kind: "ssh", hostId: "box" });
    expect(nodeHostOfNode(db, "paired")).toEqual({
      kind: "paired",
      hostId: PAIRED,
    });
    expect(nodeHostOfNode(db, "local").kind).toBe("local");
    expect(nodeHostOfNode(db, "missing").kind).toBe("local");
    expect(nodeHostOfNode(db, null).kind).toBe("local");
    expect(remoteHostOfNode(db, "paired")).toBe(PAIRED);
    expect(remoteHostOfNode(db, "local")).toBeUndefined();
  });

  it("库读不了答本机，不抛", () => {
    const db = new DatabaseSync(":memory:");
    expect(nodeHostOfNode(db, "x").kind).toBe("local");
  });
});
