import type {
  TimelineItem,
  TimelineToolContent,
  TimelineToolItem,
} from "@armadra/shared";

import { diffStat } from "@/acp/DiffBlock";

/** 超过这个长度的差异不在渲染时现算行数（大文件整份替换时拖慢列表）。 */
export const STAT_MAX_CHARS = 400_000;

export type DiffPart = Extract<TimelineToolContent, { type: "diff" }>;

export interface DiffStat {
  readonly additions: number;
  readonly deletions: number;
}

const ZERO: DiffStat = { additions: 0, deletions: 0 };

/**
 * 一处差异的 `+N −M`：被截断的差异只带行数，直接用；两侧文字合计超过
 * {@link STAT_MAX_CHARS} 的不现算（记 0）。同一个部件对象只算一次。
 */
const cache = new WeakMap<DiffPart, DiffStat>();
export function diffPartStat(part: DiffPart): DiffStat {
  const hit = cache.get(part);
  if (hit !== undefined) return hit;
  let stat: DiffStat;
  if (part.truncated) {
    stat = {
      additions: part.addedLines ?? 0,
      deletions: part.removedLines ?? 0,
    };
  } else {
    const before = part.oldText ?? "";
    const after = part.newText ?? "";
    stat =
      before.length + after.length > STAT_MAX_CHARS
        ? ZERO
        : diffStat(before, after);
  }
  cache.set(part, stat);
  return stat;
}

/** 一个文件在一个回合（或整个会话）里的全部改动，按先后排。 */
export interface FileChange {
  readonly path: string;
  readonly additions: number;
  readonly deletions: number;
  readonly edits: readonly DiffPart[];
}

export interface TurnChanges {
  readonly files: readonly FileChange[];
  readonly additions: number;
  readonly deletions: number;
}

/**
 * 把一批条目里的 `tool` 条目的 `diff` 部件按路径归并（失败与取消的调用没有改成，
 * 不算）。同一文件多次编辑依次列出，计数累加。没有任何差异时返回 `null`。
 */
export function turnChanges(
  items: readonly TimelineItem[],
): TurnChanges | null {
  const byPath = new Map<string, { edits: DiffPart[]; stat: DiffStat }>();
  for (const item of items) {
    if (item.kind !== "tool") continue;
    const tool: TimelineToolItem = item;
    if (tool.status === "failed" || tool.status === "cancelled") continue;
    for (const part of tool.content) {
      if (part.type !== "diff") continue;
      const stat = diffPartStat(part);
      const entry = byPath.get(part.path);
      if (entry === undefined) {
        byPath.set(part.path, { edits: [part], stat });
      } else {
        entry.edits.push(part);
        entry.stat = {
          additions: entry.stat.additions + stat.additions,
          deletions: entry.stat.deletions + stat.deletions,
        };
      }
    }
  }
  if (byPath.size === 0) return null;
  let additions = 0;
  let deletions = 0;
  const files: FileChange[] = [];
  for (const [path, { edits, stat }] of byPath) {
    additions += stat.additions;
    deletions += stat.deletions;
    files.push({ path, edits, ...stat });
  }
  return { files, additions, deletions };
}

/**
 * 文件行上的名字：`basename`；同名文件补上一级目录（再重名就补到不重名为止，
 * 最多用完整路径）。`title` 另给全路径。
 */
export function fileLabels(paths: readonly string[]): string[] {
  const parts = paths.map((path) =>
    path.replaceAll("\\", "/").split("/").filter(Boolean),
  );
  const depth = paths.map(() => 1);
  const label = (index: number): string =>
    (parts[index] ?? []).slice(-(depth[index] ?? 1)).join("/") ||
    (paths[index] ?? "");
  for (let round = 0; round < 8; round++) {
    const seen = new Map<string, number[]>();
    paths.forEach((_, index) => {
      const key = label(index);
      seen.set(key, [...(seen.get(key) ?? []), index]);
    });
    let changed = false;
    for (const indexes of seen.values()) {
      if (indexes.length < 2) continue;
      for (const index of indexes) {
        if ((depth[index] ?? 1) < (parts[index]?.length ?? 1)) {
          depth[index] = (depth[index] ?? 1) + 1;
          changed = true;
        }
      }
    }
    if (!changed) break;
  }
  return paths.map((_, index) => label(index));
}
