/**
 * 机器登记：配对电脑可以开为执行主机（契约 §144，迁移 0082 `execution_links`）。
 *
 * 一台「机器」是客户端源表里的一台配对电脑（`client_sources`），再加上「用作
 * 执行主机」这一层登记。执行主机 id 是 `p-<sourceId>`，满足 `ssh-hosts` 的 id
 * 规则（`^[A-Za-z0-9_-]+$`）；同一台电脑换路线（局域网 / 中转）不换 id，因为
 * 源表一行就覆盖多条路线。
 *
 * 登记表存在本机库里，不进 `settings.json`：设置文档跟着账号走，而配对凭据只
 * 属于这台控制端。只有 `origin = 'mine'` 的源能登记；别人分享给我的源、本机行与
 * 云托管的源都不是能起 Worker 的电脑。
 */

import type { DatabaseSync } from "node:sqlite";

import type { SourceRow } from "../sources/store";

export const PAIRED_PREFIX = "p-";

export function pairedHostId(sourceId: string): string {
  return `${PAIRED_PREFIX}${sourceId}`;
}

/** `p-<32 位十六进制>` 的源 id；不是这个形状答 `undefined`。 */
export function sourceIdOfHost(hostId: string): string | undefined {
  return /^p-[0-9a-f]{32}$/u.test(hostId) ? hostId.slice(2) : undefined;
}

export interface PairedMachine {
  readonly hostId: string;
  readonly sourceId: string;
  readonly enabled: boolean;
  readonly addedAtMs: number;
}

interface Row {
  host_id: string;
  source_id: string;
  enabled: number;
  added_at_ms: number;
}

function machine(row: Row): PairedMachine {
  return {
    hostId: row.host_id,
    sourceId: row.source_id,
    enabled: row.enabled === 1,
    addedAtMs: row.added_at_ms,
  };
}

/** 一条源能不能当执行主机：我自己的、配对来的（直连或经中转）电脑。 */
export function pairable(source: SourceRow): boolean {
  return (
    source.origin === "mine" &&
    (source.kind === "direct" || source.kind === "relayed")
  );
}

export class ExecutionLinks {
  constructor(
    private readonly database: DatabaseSync,
    private readonly now: () => number = Date.now,
  ) {}

  list(): PairedMachine[] {
    return (
      this.database
        .prepare("SELECT * FROM execution_links ORDER BY added_at_ms, host_id")
        .all() as unknown as Row[]
    ).map(machine);
  }

  get(hostId: string): PairedMachine | undefined {
    const row = this.database
      .prepare("SELECT * FROM execution_links WHERE host_id = ?")
      .get(hostId) as unknown as Row | undefined;
    return row === undefined ? undefined : machine(row);
  }

  /** 登记并打开；已登记的只把开关打开。 */
  enable(sourceId: string): PairedMachine {
    this.database
      .prepare(
        `INSERT INTO execution_links(host_id, source_id, enabled, added_at_ms)
         VALUES(?, ?, 1, ?)
         ON CONFLICT(host_id) DO UPDATE SET enabled = 1`,
      )
      .run(pairedHostId(sourceId), sourceId, this.now());
    return this.get(pairedHostId(sourceId)) as PairedMachine;
  }

  setEnabled(hostId: string, enabled: boolean): PairedMachine | undefined {
    this.database
      .prepare("UPDATE execution_links SET enabled = ? WHERE host_id = ?")
      .run(enabled ? 1 : 0, hostId);
    return this.get(hostId);
  }

  remove(hostId: string): boolean {
    return (
      this.database
        .prepare("DELETE FROM execution_links WHERE host_id = ?")
        .run(hostId).changes > 0
    );
  }
}

/** 机器列表里一条配对电脑所需的全部：登记行加上源表里的名字。 */
export interface PairedEntry extends PairedMachine {
  readonly name: string;
}

export interface PairedMachines {
  list(): PairedEntry[];
}

let provider: PairedMachines | undefined;

/** 远端域装配时登记；设置域的机器列表经它读，不 import 远端域。 */
export function setPairedMachines(
  next: PairedMachines | undefined,
): PairedMachines | undefined {
  const previous = provider;
  provider = next;
  return previous;
}

export function pairedMachines(): PairedMachines | undefined {
  return provider;
}
