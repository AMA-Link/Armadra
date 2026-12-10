-- 成员加的帮手（Closes #1124，契约 §140）。
--   helpers        这次任务允许成员加的帮手上限：off / verifier / any；空 = off
--   helper_role    这一行是帮手时：verifier / writer；空 = 不是帮手
--   parent_task_id 帮手行指向加它的成员的那一行
--   root_node_id   这次运行的根协调者节点；成员行为空（取它的协调者），帮手行继承
--   depth          层级：成员 1，帮手 2
ALTER TABLE workflow_task_runs ADD COLUMN helpers TEXT;
ALTER TABLE workflow_task_runs ADD COLUMN helper_role TEXT;
ALTER TABLE workflow_task_runs ADD COLUMN parent_task_id TEXT;
ALTER TABLE workflow_task_runs ADD COLUMN root_node_id TEXT;
ALTER TABLE workflow_task_runs ADD COLUMN depth INTEGER NOT NULL DEFAULT 1;

CREATE INDEX workflow_task_runs_root ON workflow_task_runs(root_node_id, status)
  WHERE root_node_id IS NOT NULL;
CREATE INDEX workflow_task_runs_parent ON workflow_task_runs(parent_task_id)
  WHERE parent_task_id IS NOT NULL;
