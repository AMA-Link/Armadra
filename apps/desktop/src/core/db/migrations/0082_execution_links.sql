-- 跨机器 Agent W1（Armadra#1104，契约 §144）：配对电脑可以开为执行主机。
--   host_id    执行主机 id，'p-' || source_id（满足 ssh-hosts 的 id 规则）
--   source_id  客户端源表里那台配对电脑；源删了，这一行随之删除
--   enabled    用作执行主机的开关；关了不删行（保留登记）
CREATE TABLE execution_links (
  host_id     TEXT PRIMARY KEY CHECK(length(host_id) = 34 AND substr(host_id, 1, 2) = 'p-'),
  source_id   TEXT NOT NULL UNIQUE REFERENCES client_sources(source_id) ON DELETE CASCADE,
  enabled     INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0, 1)),
  added_at_ms INTEGER NOT NULL CHECK(added_at_ms > 0)
) WITHOUT ROWID;
