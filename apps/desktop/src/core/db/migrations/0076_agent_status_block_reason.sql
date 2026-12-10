-- 节点因额度、限流或未登录而停下的原因（Refs #1123，契约 §134）。
--
-- 状态记 'blocked'、pending_id 为空；block_reason 是 'quota' / 'rate_limited' / 'auth'，
-- block_source 是 'hook' / 'acp' / 'screen'，block_resets_at 只在来源给出明确时刻时写
-- （RFC 3339）。只存枚举，不存提供方的原文。新一轮、任何 working 上报、会话事件都清掉。
-- 旧行都是 NULL。
ALTER TABLE agent_status ADD COLUMN block_reason TEXT;
ALTER TABLE agent_status ADD COLUMN block_source TEXT;
ALTER TABLE agent_status ADD COLUMN block_resets_at TEXT;
