-- 跨机器 Agent W5（Armadra#1108，契约 §152）：项目在哪台电脑上的位置。
--   workspace_id  控制端的工作空间；它删了，这一行随之删除
--   host_id       SSH 主机 id，或配对电脑的执行主机 id（`p-<sourceId>`）
--   root_path     目标机上的原生绝对路径（`C:\src\proj` 不转换）
--   repo_key      规范化的仓库标识（去凭据、去 .git、主机名小写），登记时与控制端核对过
CREATE TABLE host_checkouts (
  workspace_id  TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  host_id       TEXT NOT NULL CHECK(host_id <> ''),
  root_path     TEXT NOT NULL CHECK(root_path <> ''),
  repo_key      TEXT NOT NULL,
  updated_at_ms INTEGER NOT NULL CHECK(updated_at_ms > 0),
  PRIMARY KEY (workspace_id, host_id)
) WITHOUT ROWID;
