-- 按编号引用（Refs #1125，契约 §137）。
--
-- work_item_reports：每个工作项的报告历史，n 每项从 1 自增，编号 `<工作项 id>:r<n>`
-- 稳定不变（任务行里的 reports_json 只留最近 20 条，不能当编号用）。只记落库的报告：
-- 被交付校验拒收的不进这里。每项最多留 200 条，旧的先删。
CREATE TABLE work_item_reports (
  task_id TEXT NOT NULL REFERENCES workflow_task_runs(task_id) ON DELETE CASCADE,
  n INTEGER NOT NULL,
  state TEXT NOT NULL,
  summary TEXT NOT NULL,
  at TEXT NOT NULL,
  PRIMARY KEY (task_id, n)
);

-- collab_ref_grants：转交引用时给接收方的读取许可，7 天过期，不可再转，随接收方节点删除。
CREATE TABLE collab_ref_grants (
  ref TEXT NOT NULL,
  grantee_node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  granted_by_node_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (ref, grantee_node_id)
);
CREATE INDEX idx_collab_ref_grants_expiry ON collab_ref_grants(expires_at);
