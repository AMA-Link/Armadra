import { agentLabel } from "@/agent/launch";
import { useT } from "@/app/preferences-store";
import { AgentAvatar } from "@/ui/agent-avatar";
import { Empty, EmptyHeader, EmptyTitle } from "@/ui/empty";

/**
 * 会话还没有任何回合（设计 §2.14）：头像与 Agent 显示名居中，之下没有说明文字；
 * 下一步由输入框的占位「给 {agent} 发消息」指出。只读（终端驱动的会话内容）没有输入框，
 * 才补一句「暂无会话内容」。
 */
export function SessionEmpty({
  agentId,
  readOnly = false,
}: {
  agentId: string;
  readOnly?: boolean;
}) {
  const t = useT();
  return (
    <Empty className="h-full border-0 p-4" data-slot="acp-empty">
      <EmptyHeader className="items-center gap-2">
        <AgentAvatar agentId={agentId} size={32} />
        <EmptyTitle className="text-section font-medium text-strong">
          {agentLabel(agentId)}
        </EmptyTitle>
        {readOnly && (
          <span className="text-caption text-muted-foreground">
            {t("acp.empty.readOnly")}
          </span>
        )}
      </EmptyHeader>
    </Empty>
  );
}
