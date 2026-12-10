-- 工作项的交付要求、归属与所属运行（Armadra#1121，设计稿 §1.1）。
--   run_id        同一次并行派发的成员共用的运行 id；单成员任务为空
--   expect_json   派发时一次写入、之后不改：交付要求、归属、读写、基线、worktree
--   delivery_json 交付校验的结果（后续批次写）；重试时清空
ALTER TABLE workflow_task_runs ADD COLUMN run_id TEXT;
ALTER TABLE workflow_task_runs ADD COLUMN expect_json TEXT;
ALTER TABLE workflow_task_runs ADD COLUMN delivery_json TEXT;

CREATE INDEX workflow_task_runs_run ON workflow_task_runs(run_id)
  WHERE run_id IS NOT NULL;
