-- 汇合（Armadra#1122，设计稿 §1.2）：一次运行把各成员分支合进一条集成分支。
--   integration_runs   一次运行一行：集成分支、core 自己的检出、当前提交、状态
--   integration_items  每个工作项一行：合并结果、顶端提交、冲突详情
CREATE TABLE integration_runs (
  run_id              TEXT PRIMARY KEY,
  workspace_id        TEXT NOT NULL,
  coordinator_node_id TEXT NOT NULL,
  branch              TEXT NOT NULL,
  worktree_path       TEXT NOT NULL,
  base_oid            TEXT NOT NULL,
  head_oid            TEXT NOT NULL,
  status              TEXT NOT NULL
                      CHECK (status IN ('idle', 'merged', 'partial', 'conflicted')),
  check_json          TEXT,
  created_at          INTEGER NOT NULL,
  updated_at          INTEGER NOT NULL
);

CREATE TABLE integration_items (
  run_id        TEXT NOT NULL REFERENCES integration_runs(run_id) ON DELETE CASCADE,
  unit_id       TEXT NOT NULL,
  position      INTEGER NOT NULL,
  branch        TEXT,
  tip_oid       TEXT,
  state         TEXT NOT NULL
                CHECK (state IN ('pending', 'merged', 'conflicted', 'skipped')),
  reason        TEXT,
  merge_oid     TEXT,
  conflict_json TEXT,
  updated_at    INTEGER NOT NULL,
  PRIMARY KEY (run_id, unit_id)
);

CREATE INDEX integration_runs_workspace ON integration_runs(workspace_id);
