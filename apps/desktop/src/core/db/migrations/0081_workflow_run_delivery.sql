-- 工作流步骤的交付与汇合（Armadra#1120 #1122，设计稿 §5.1.3）：
--   delivery_json  起跑时拍下的快照提交与各角色的独占检出（缺省为空）
ALTER TABLE workflow_runs ADD COLUMN delivery_json TEXT;
