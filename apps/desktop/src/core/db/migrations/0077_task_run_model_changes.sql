-- 工作项上的就地换模型记录（Refs #1123，契约 §135）。
--
-- model_changes_json 是 JSON 数组，元素 { by, from, to, reason, at }：by 是换模型的
-- 节点 id 或 'person'，最多留 10 条（新的在后）。旧行都是 NULL。
ALTER TABLE workflow_task_runs ADD COLUMN model_changes_json TEXT;
