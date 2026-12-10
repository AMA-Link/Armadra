import type { DatabaseSync } from "node:sqlite";

/**
 * 主从链（契约 §135）：从一个节点沿 `supervises` 连线向上走，谁管着它。
 *
 * 「对自己派出的成员」就是主从连线的方向：直接上级与更上层都在链上，别的成员、
 * 同级、下级都不在。`canvas model` 用它判权限；至多走 {@link MAX_SUPERVISION_DEPTH}
 * 层，环与重复的节点只算一次。同一块画板上的连线才算。
 */

export const MAX_SUPERVISION_DEPTH = 3;

/** 目标的上级，由近到远，至多 {@link MAX_SUPERVISION_DEPTH} 个。 */
export function supervisorChain(
  database: DatabaseSync,
  nodeId: string,
): string[] {
  const chain: string[] = [];
  const seen = new Set<string>([nodeId]);
  let frontier = [nodeId];
  for (
    let depth = 0;
    depth < MAX_SUPERVISION_DEPTH && frontier.length > 0;
    depth += 1
  ) {
    const next: string[] = [];
    for (const node of frontier) {
      const rows = database
        .prepare(
          "SELECT e.source_node_id AS id FROM edges e " +
            "JOIN nodes s ON s.id = e.source_node_id JOIN nodes t ON t.id = e.target_node_id " +
            "WHERE e.target_node_id = ? AND e.role = 'supervises' AND s.board_id = t.board_id " +
            "ORDER BY e.created_at, e.id",
        )
        .all(node) as { id: string }[];
      for (const row of rows) {
        if (seen.has(row.id)) continue;
        seen.add(row.id);
        chain.push(row.id);
        next.push(row.id);
      }
    }
    frontier = next;
  }
  return chain;
}

/** `supervisorId` 在 `nodeId` 的主从链上。 */
export function supervises(
  database: DatabaseSync,
  supervisorId: string,
  nodeId: string,
): boolean {
  return supervisorChain(database, nodeId).includes(supervisorId);
}
