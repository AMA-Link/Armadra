import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";

import { agentActor, humanActor, type Lease } from "../drive/lease";
import {
  TERMINAL_AGENT_IDLE_SECONDS,
  TERMINAL_HUMAN_IDLE_SECONDS,
  TerminalDriveBook,
} from "./drive";

function openDriveDb(): DatabaseSync {
  const database = new DatabaseSync(":memory:");
  database.exec(
    "CREATE TABLE terminal_sessions (id TEXT PRIMARY KEY, drive_generation INTEGER NOT NULL DEFAULT 0)",
  );
  return database;
}

afterEach(() => {
  vi.useRealTimers();
});

describe("TerminalDriveBook：按需武装过期扫描定时器", () => {
  it("零租约或仅空闲会话时完全静默，人/Agent 软租约武装并在自动过期后停表", () => {
    vi.useFakeTimers();
    const database = openDriveDb();
    database
      .prepare(
        "INSERT INTO terminal_sessions (id, drive_generation) VALUES (?, 0)",
      )
      .run("s1");

    let clock = Date.parse("2026-10-01T00:00:00Z");
    const changes: Lease[] = [];
    const book = new TerminalDriveBook({
      database,
      now: () => new Date(clock),
      onChange: (_session, lease) => changes.push(lease),
    });

    book.start(1_000);
    expect(vi.getTimerCount()).toBe(0);

    // 仅登记会话但没人驱动：仍不挂定时器。
    book.remember("s1", { workspaceId: "ws", nodeId: "n1" });
    expect(vi.getTimerCount()).toBe(0);

    // 人抢占获得软租约：武装 1 个定时器。
    const human = humanActor("dev-1", "MacBook");
    expect(book.request("s1", human)).toEqual({ kind: "granted" });
    expect(vi.getTimerCount()).toBe(1);
    expect(changes.at(-1)?.state).toBe("human");

    // 停手未满空闲窗口：仍持有租约，定时器继续运行。
    clock += (TERMINAL_HUMAN_IDLE_SECONDS - 1) * 1_000;
    vi.advanceTimersByTime(1_000);
    expect(book.lease("s1").state).toBe("human");
    expect(vi.getTimerCount()).toBe(1);

    // 超过空闲窗口后扫一遍自动释放，广播变更并停表（0 个定时器）。
    clock += 2_000;
    vi.advanceTimersByTime(1_000);
    expect(book.lease("s1").state).toBe("free");
    expect(changes.at(-1)?.state).toBe("free");
    expect(vi.getTimerCount()).toBe(0);

    // Agent 软租约同样武装并在到期后停表。
    const agent = agentActor("n1", "s1", "Claude");
    expect(book.request("s1", agent)).toEqual({ kind: "granted" });
    expect(vi.getTimerCount()).toBe(1);
    clock += (TERMINAL_AGENT_IDLE_SECONDS + 1) * 1_000;
    vi.advanceTimersByTime(1_000);
    expect(book.lease("s1").state).toBe("free");
    expect(vi.getTimerCount()).toBe(0);

    book.stop();
    database.close();
  });

  it("显式接管（不会自然过期）、交还、releaseAgent 与 forget 均会及时停表", () => {
    vi.useFakeTimers();
    const database = openDriveDb();
    const clock = Date.parse("2026-10-01T00:00:00Z");
    const book = new TerminalDriveBook({
      database,
      now: () => new Date(clock),
    });
    book.start(1_000);
    book.remember("s1", { workspaceId: "ws", nodeId: "n1" });
    book.remember("s2", { workspaceId: "ws", nodeId: "n2" });

    const human = humanActor("dev-1", "MacBook");
    const agent = agentActor("n2", "s2", "Codex");

    // 软租约武装 → 显式接管取代软租约后，不需要过期扫描，立刻停表。
    book.request("s1", human);
    expect(vi.getTimerCount()).toBe(1);
    book.takeover("s1", human);
    expect(book.lease("s1").state).toBe("humanTakeover");
    expect(vi.getTimerCount()).toBe(0);
    book.release("s1", human);
    expect(vi.getTimerCount()).toBe(0);

    // releaseAgent 清掉最后一个 Agent 租约后停表。
    book.request("s2", agent);
    expect(vi.getTimerCount()).toBe(1);
    expect(book.releaseAgent("s2")).toBe(true);
    expect(vi.getTimerCount()).toBe(0);

    // forget 忘掉唯一持有软租约的会话后停表。
    book.request("s1", human);
    expect(vi.getTimerCount()).toBe(1);
    book.forget("s1");
    expect(vi.getTimerCount()).toBe(0);

    book.stop();
    database.close();
  });
});
