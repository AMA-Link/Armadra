import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import * as encoding from "lib0/encoding";
import * as syncProtocol from "y-protocols/sync";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as Y from "yjs";

import { createBoard } from "../canvas/boards";
import { loadBoard, saveBoard } from "../canvas/documents";
import { stickyNode } from "../canvas/nodes.fixture";
import { BOARD_FORMAT, BOARD_FORMAT_KEY } from "@armadra/shared";

import {
  EMPTY_PROJECTION,
  applyDelta,
  createBoardDoc,
  metaOf,
  nodesOf,
  projectDoc,
} from "./doc";
import { markRealtime, readUpdatesAfter, realtimeRow } from "./store";
import {
  CLOSE_BAD_FRAME,
  CLOSE_FORBIDDEN,
  CLOSE_GOING_AWAY,
  CLOSE_TOO_LARGE,
  MAX_FRAME_BYTES,
  MESSAGE_AWARENESS,
  MESSAGE_QUERY_AWARENESS,
  MESSAGE_SYNC,
} from "./sync";
import { REALTIME_CAPABILITY } from "./index";
import {
  type BoardFixture,
  MemoryClient,
  boardFixture,
  pumpAll,
} from "./realtime.fixture";

/**
 * core 不依赖 `@armadra/shared`，常量各写一份；这里按源码逐条对，改一边忘了
 * 另一边会在这里红。
 */
describe("与共享层的契约常量一致（契约 §16.1）", () => {
  it("消息类型、关闭码、帧上限、能力名", () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const shared = readFileSync(
      resolve(here, "../../../../../packages/shared/src/api/realtime.ts"),
      "utf8",
    );
    const expected = [
      `REALTIME_CAPABILITY = "${REALTIME_CAPABILITY}"`,
      `sync: ${MESSAGE_SYNC},`,
      `awareness: ${MESSAGE_AWARENESS},`,
      `queryAwareness: ${MESSAGE_QUERY_AWARENESS},`,
      `goingAway: ${CLOSE_GOING_AWAY},`,
      `tooLarge: ${CLOSE_TOO_LARGE},`,
      `badFrame: ${CLOSE_BAD_FRAME},`,
      `forbidden: ${CLOSE_FORBIDDEN},`,
      `REALTIME_MAX_FRAME_BYTES = ${MAX_FRAME_BYTES / (1024 * 1024)} * 1024 * 1024`,
      'active: "realtime_active"',
      'disabled: "realtime_disabled"',
    ];
    for (const line of expected) expect(shared).toContain(line);
  });
});

describe("同步流", () => {
  let fx: BoardFixture;
  beforeEach(() => {
    fx = boardFixture();
  });
  afterEach(() => fx.close());

  function seedOneNote() {
    const note = stickyNode(fx.board.id);
    saveBoard(fx.core.database, fx.workspaceId, fx.board.id, {
      expectedUpdatedAt: fx.board.updatedAt,
      nodes: [note],
      edges: [],
      viewport: { x: 0, y: 0, zoom: 1 },
    });
    return note;
  }

  it("第一个实时客户端打开时把板切到实时，表里的内容种进文档", () => {
    const note = seedOneNote();
    expect(realtimeRow(fx.core.database, fx.board.id)?.realtime).toBe(false);
    const live = fx.hub.open(fx.workspaceId, fx.board.id, true);
    if (live === undefined) throw new Error("not opened");
    expect(realtimeRow(fx.core.database, fx.board.id)?.realtime).toBe(true);
    const client = new MemoryClient();
    client.connect(fx.hub, live);
    pumpAll([client]);
    expect(projectDoc(client.doc, fx.board.id).nodes.map((n) => n.id)).toEqual([
      note.id,
    ]);
  });

  it("0.19 之前切到实时、没有格式号的板，加载时补上当前格式号并落库（#1082）", () => {
    // 老文档：有内容，没有 `meta.boardFormat`。
    const legacy = createBoardDoc();
    applyDelta(
      legacy,
      EMPTY_PROJECTION,
      { nodes: [stickyNode(fx.board.id)], edges: [], whiteboard: "" },
      null,
    );
    expect(metaOf(legacy).has(BOARD_FORMAT_KEY)).toBe(false);
    markRealtime(
      fx.core.database,
      fx.board.id,
      Y.encodeStateAsUpdate(legacy),
      Date.now(),
    );

    const live = fx.hub.open(fx.workspaceId, fx.board.id, false);
    if (live === undefined) throw new Error("not opened");
    expect(metaOf(live.doc).get(BOARD_FORMAT_KEY)).toBe(BOARD_FORMAT);
    expect(readUpdatesAfter(fx.core.database, fx.board.id, 0)).toHaveLength(1);

    const client = new MemoryClient();
    client.connect(fx.hub, live);
    pumpAll([client]);
    expect(metaOf(client.doc).get(BOARD_FORMAT_KEY)).toBe(BOARD_FORMAT);
    expect(projectDoc(client.doc, fx.board.id).nodes).toHaveLength(1);
  });

  it("已有格式号的板再加载不新增更新", () => {
    seedOneNote();
    const first = fx.hub.open(fx.workspaceId, fx.board.id, true);
    if (first === undefined) throw new Error("not opened");
    fx.hub.unload(first);
    const before = readUpdatesAfter(fx.core.database, fx.board.id, 0).length;
    const again = fx.hub.open(fx.workspaceId, fx.board.id, false);
    if (again === undefined) throw new Error("not reopened");
    expect(again).not.toBe(first);
    expect(metaOf(again.doc).get(BOARD_FORMAT_KEY)).toBe(BOARD_FORMAT);
    expect(readUpdatesAfter(fx.core.database, fx.board.id, 0)).toHaveLength(
      before,
    );
  });

  it("设置关着时不切", () => {
    fx.enabled = false;
    expect(
      fx.hub.open(fx.workspaceId, fx.board.id, fx.hub.enabled),
    ).toBeUndefined();
    expect(realtimeRow(fx.core.database, fx.board.id)?.realtime).toBe(false);
  });

  it("两个内存客户端互相看到对方的编辑，更新逐条落库", () => {
    const note = seedOneNote();
    const live = fx.hub.open(fx.workspaceId, fx.board.id, true);
    if (live === undefined) throw new Error("not opened");
    const a = new MemoryClient("a");
    const b = new MemoryClient("b");
    a.connect(fx.hub, live, { principalId: "alice" });
    b.connect(fx.hub, live, { principalId: "bob" });
    pumpAll([a, b]);

    nodesOf(a.doc).get(note.id)?.set("title", "from a");
    (nodesOf(b.doc).get(note.id)?.get("content") as Y.Text).insert(0, ">> ");
    pumpAll([a, b]);

    for (const client of [a, b]) {
      const [node] = projectDoc(client.doc, fx.board.id).nodes;
      expect(node?.title).toBe("from a");
      expect((node?.data as { content: string }).content).toBe(">> hello");
    }
    const authors = readUpdatesAfter(fx.core.database, fx.board.id, 0);
    expect(authors.length).toBeGreaterThanOrEqual(2);
    const principals = fx.core.database
      .prepare(
        "SELECT principal_id FROM board_updates WHERE board_id = ? ORDER BY seq",
      )
      .all(fx.board.id)
      .map((row) => (row as { principal_id: string }).principal_id);
    expect(principals).toEqual(expect.arrayContaining(["alice", "bob"]));
  });

  it("只读者的更新被丢弃并以 4403 关流；它的 step1 照常回答", () => {
    const note = seedOneNote();
    const live = fx.hub.open(fx.workspaceId, fx.board.id, true);
    if (live === undefined) throw new Error("not opened");
    const writer = new MemoryClient("writer");
    const reader = new MemoryClient("reader");
    writer.connect(fx.hub, live);
    reader.connect(fx.hub, live, { canWrite: () => false });
    pumpAll([writer, reader]);
    // 只读者拿到了完整文档（step1 → step2）。
    expect(projectDoc(reader.doc, fx.board.id).nodes).toHaveLength(1);
    expect(reader.closed).toBeUndefined();

    nodesOf(reader.doc).get(note.id)?.set("title", "sneaky");
    pumpAll([writer, reader]);
    expect(reader.closed?.code).toBe(CLOSE_FORBIDDEN);
    expect(projectDoc(live.doc, fx.board.id).nodes[0]?.title).toBe("Sticky");
    expect(projectDoc(writer.doc, fx.board.id).nodes[0]?.title).toBe("Sticky");
    expect(live.connections.size).toBe(1);
  });

  it("awareness 转给每个连接，断开时清掉", () => {
    const live = fx.hub.open(fx.workspaceId, fx.board.id, true);
    if (live === undefined) throw new Error("not opened");
    const a = new MemoryClient("a");
    const b = new MemoryClient("b");
    a.connect(fx.hub, live);
    b.connect(fx.hub, live, { canWrite: () => false, principalId: "p-bob" });
    // 只读者也能发 awareness：让别人看见自己在看。
    b.awareness.setLocalState({
      principalId: "p",
      deviceId: "bob-window",
      name: "Bob",
      color: 2,
      cursor: { x: 1, y: 2 },
    });
    pumpAll([a, b]);
    // 身份按连接改写（契约 §16.4）：客户端自报的 `p` 不算。
    expect(a.awareness.getStates().get(b.doc.clientID)).toEqual({
      principalId: "p-bob",
      deviceId: "bob-window",
      name: "Bob",
      color: 2,
      cursor: { x: 1, y: 2 },
    });
    expect(b.closed).toBeUndefined();

    b.disconnect(fx.hub);
    pumpAll([a]);
    expect(a.awareness.getStates().has(b.doc.clientID)).toBe(false);
  });

  it("形状不对的 awareness 丢掉，连接不断（契约 §16.4）", () => {
    const live = fx.hub.open(fx.workspaceId, fx.board.id, true);
    if (live === undefined) throw new Error("not opened");
    const a = new MemoryClient("a");
    const b = new MemoryClient("b");
    a.connect(fx.hub, live);
    b.connect(fx.hub, live);
    b.awareness.setLocalState({ name: "Bob", cursor: { x: 1, y: 2 } });
    pumpAll([a, b]);
    expect(a.awareness.getStates().has(b.doc.clientID)).toBe(false);
    expect(live.awareness.getStates().has(b.doc.clientID)).toBe(false);
    expect(b.closed).toBeUndefined();
  });

  it("不能改写别的连接登记过的 awareness", () => {
    const live = fx.hub.open(fx.workspaceId, fx.board.id, true);
    if (live === undefined) throw new Error("not opened");
    const a = new MemoryClient("a");
    const b = new MemoryClient("b");
    a.connect(fx.hub, live);
    b.connect(fx.hub, live);
    a.awareness.setLocalState({
      principalId: "",
      deviceId: "alice",
      name: "Alice",
      color: 2,
    });
    pumpAll([a, b]);
    // b 冒充 a 的 clientID、用更大的 clock 发一条。
    const forged = new MemoryClient("forged");
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, MESSAGE_AWARENESS);
    const inner = encoding.createEncoder();
    encoding.writeVarUint(inner, 1);
    encoding.writeVarUint(inner, a.doc.clientID);
    encoding.writeVarUint(inner, 999);
    encoding.writeVarString(
      inner,
      JSON.stringify({
        principalId: "",
        deviceId: "x",
        name: "Mallory",
        color: 3,
      }),
    );
    encoding.writeVarUint8Array(encoder, encoding.toUint8Array(inner));
    b.conn?.receive(encoding.toUint8Array(encoder));
    pumpAll([a, b]);
    expect(live.awareness.getStates().get(a.doc.clientID)).toMatchObject({
      name: "Alice",
    });
    expect(forged.closed).toBeUndefined();
  });

  it("断线期间的本地编辑在重连后经 step1 / step2 补齐", () => {
    const note = seedOneNote();
    const live = fx.hub.open(fx.workspaceId, fx.board.id, true);
    if (live === undefined) throw new Error("not opened");
    const a = new MemoryClient("a");
    const b = new MemoryClient("b");
    a.connect(fx.hub, live);
    b.connect(fx.hub, live);
    pumpAll([a, b]);
    b.disconnect(fx.hub);
    nodesOf(b.doc).get(note.id)?.set("color", "#ff0000");
    nodesOf(a.doc).get(note.id)?.set("title", "online");
    pumpAll([a]);
    b.connect(fx.hub, live);
    pumpAll([a, b]);
    for (const doc of [a.doc, b.doc, live.doc]) {
      const [node] = projectDoc(doc, fx.board.id).nodes;
      expect(node?.color).toBe("#ff0000");
      expect(node?.title).toBe("online");
    }
  });

  it("坏帧与超大帧关流", () => {
    const live = fx.hub.open(fx.workspaceId, fx.board.id, true);
    if (live === undefined) throw new Error("not opened");
    const a = new MemoryClient("a");
    a.connect(fx.hub, live);
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, MESSAGE_SYNC);
    encoding.writeVarUint(encoder, syncProtocol.messageYjsUpdate);
    encoding.writeVarUint8Array(encoder, new Uint8Array([255, 255, 255, 1, 2]));
    a.conn?.receive(encoding.toUint8Array(encoder));
    expect(a.closed?.code).toBe(CLOSE_BAD_FRAME);

    const b = new MemoryClient("b");
    b.connect(fx.hub, live);
    b.conn?.receive(new Uint8Array(MAX_FRAME_BYTES + 1));
    expect(b.closed?.code).toBe(CLOSE_TOO_LARGE);
  });

  it("最后一个客户端离开时物化并广播 board.changed", () => {
    const note = seedOneNote();
    const live = fx.hub.open(fx.workspaceId, fx.board.id, true);
    if (live === undefined) throw new Error("not opened");
    const a = new MemoryClient("a");
    a.connect(fx.hub, live);
    pumpAll([a]);
    nodesOf(a.doc).get(note.id)?.set("title", "bye");
    pumpAll([a]);
    expect(fx.changed).toHaveLength(0);
    a.disconnect(fx.hub);
    expect(fx.changed).toHaveLength(1);
    const reloaded = loadBoard(fx.core.database, fx.workspaceId, fx.board.id);
    expect(reloaded.nodes[0]?.title).toBe("bye");
    expect(realtimeRow(fx.core.database, fx.board.id)?.materializedSeq).toBe(
      live.seq,
    );
  });
});

/**
 * 背压（平台规格 core 包 §3.3）：socket 跟不上的连接停收广播，排空后一次补齐。
 * 暂停期间别人的更新不在它的队列里攒，所以内存有界；补齐用整份状态的 step2，
 * 所以一条都不丢。
 */
describe("暂停与恢复", () => {
  let fx: BoardFixture;
  beforeEach(() => {
    fx = boardFixture();
  });
  afterEach(() => fx.close());

  it("暂停时不收别人的更新与 awareness，恢复后补齐并收敛", () => {
    const live = fx.hub.open(fx.workspaceId, fx.board.id, true);
    if (live === undefined) throw new Error("not opened");
    const writer = new MemoryClient("writer");
    const slow = new MemoryClient("slow");
    writer.connect(fx.hub, live);
    slow.connect(fx.hub, live);
    pumpAll([writer, slow]);

    slow.conn?.pause();
    const text = writer.doc.getMap("meta");
    for (let index = 0; index < 50; index += 1) {
      text.set(`k${index}`, `v${index}`);
      writer.awareness.setLocalState({
        principalId: "",
        deviceId: "writer",
        name: "W",
        color: 2,
        cursor: { x: index, y: 0 },
      });
      pumpAll([writer]);
    }
    expect(slow.inbox).toHaveLength(0);
    expect(slow.doc.getMap("meta").has("k0")).toBe(false);

    slow.conn?.resume();
    // step1 + 一份整的 step2 + 当前 awareness：三帧，不是五十条更新。
    expect(slow.inbox).toHaveLength(3);
    pumpAll([writer, slow]);
    expect(slow.doc.getMap("meta").toJSON()).toEqual(text.toJSON());
    expect(
      [...slow.awareness.getStates().values()].some(
        (state) => (state as { cursor?: { x: number } }).cursor?.x === 49,
      ),
    ).toBe(true);
  });

  it("暂停期间自己的请求照常回答", () => {
    const live = fx.hub.open(fx.workspaceId, fx.board.id, true);
    if (live === undefined) throw new Error("not opened");
    const client = new MemoryClient();
    client.connect(fx.hub, live);
    pumpAll([client]);
    client.conn?.pause();
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, MESSAGE_QUERY_AWARENESS);
    client.conn?.receive(encoding.toUint8Array(encoder));
    expect(client.inbox).toHaveLength(1);
  });

  it("活动板超出上限时先按 LRU 卸载空闲板；全有连接时不踢人只记一次告警", () => {
    let clock = 1_000;
    const warnings: Record<string, unknown>[] = [];
    const capped = boardFixture({
      maxLiveBoards: 2,
      now: () => (clock += 10),
      log: {
        warn: (_msg, fields) => {
          warnings.push(fields ?? {});
        },
        error: () => {},
      },
    });
    try {
      const b1 = capped.board.id;
      const b2 = createBoard(capped.core.database, capped.workspaceId, "B2").id;
      const b3 = createBoard(capped.core.database, capped.workspaceId, "B3").id;
      const live1 = capped.hub.open(capped.workspaceId, b1, true)!;
      const live2 = capped.hub.open(capped.workspaceId, b2, true)!;
      // 刷新 b1 的访问时间，让 b2 成为最旧空闲板。
      capped.hub.touch(live1);
      const live3 = capped.hub.open(capped.workspaceId, b3, true)!;
      expect(live2.disposed).toBe(true);
      expect(capped.hub.live(b2)).toBeUndefined();
      expect(capped.hub.live(b1)).toBe(live1);
      expect(capped.hub.live(b3)).toBe(live3);
      expect(warnings).toHaveLength(0);

      // 给 b1 和 b3 接上活跃连接，再开 b2：不踢活跃板，但记一次告警。
      const c1 = new MemoryClient("c1");
      const c3 = new MemoryClient("c3");
      c1.connect(capped.hub, live1);
      c3.connect(capped.hub, live3);
      capped.hub.open(capped.workspaceId, b2, true);
      expect(capped.hub.liveBoards()).toHaveLength(3);
      expect(warnings).toHaveLength(1);
    } finally {
      capped.close();
    }
  });
});
