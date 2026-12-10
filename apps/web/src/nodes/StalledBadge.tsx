import { scoped } from "../sources/scope";

import { useAgentStatusStore } from "@/agent/status-store";
import { useT } from "@/app/preferences-store";
import { Badge } from "@/ui/badge";

/**
 * 进展看门狗在这个节点上的标记（契约 §91）：停滞 / 空等 / 久未处理。
 *
 * 标记随 `agent.status` 帧来，节点有了新的上报就随下一帧消失；没有标记不画
 * 任何东西。只提示：这里没有按钮，处置（重试、追问、上报）是协调者和人的事。
 *
 * 另有一枚原因徽标（契约 §133）：额度用尽 / 被限流 / 未登录；没核实的特征只显示
 * 「疑似」，不代表节点的状态变了。
 */
export function StalledBadge({ nodeId }: { nodeId: string }) {
  const t = useT();
  const stalled = useAgentStatusStore(
    (state) => state.statuses[scoped(nodeId)]?.stalled,
  );
  const blockReason = useAgentStatusStore(
    (state) => state.statuses[scoped(nodeId)]?.blockReason,
  );
  const suspect = useAgentStatusStore(
    (state) => state.statuses[scoped(nodeId)]?.suspect,
  );
  const limit = blockReason ?? suspect;
  return (
    <>
      {limit === undefined ? null : (
        <Badge
          variant="outline"
          size="sm"
          data-slot="limit-badge"
          data-reason={limit}
          data-suspect={blockReason === undefined ? "true" : undefined}
        >
          <span className="truncate">
            {t(
              blockReason === undefined
                ? `agent.limit.suspect.${limit}`
                : `agent.limit.${limit}`,
            )}
          </span>
        </Badge>
      )}
      {stalled === undefined ? null : (
        <Badge
          variant="outline"
          size="sm"
          data-slot="stalled-badge"
          data-stalled={stalled}
        >
          <span className="truncate">{t(`agent.stall.${stalled}`)}</span>
        </Badge>
      )}
    </>
  );
}
