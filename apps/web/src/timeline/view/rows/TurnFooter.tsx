import { Gauge, RotateCcw } from "lucide-react";
import type { TimelineTurnItem } from "@armadra/shared";

import { Action, ActionBar, CopyAction } from "@/acp/MessageActions";
import { useT } from "@/app/preferences-store";
import { formatTokens } from "@/lib/cost";
import { Alert, AlertAction, AlertTitle } from "@/ui/alert";
import { Button } from "@/ui/button";
import { IconButton } from "@/ui/icon-button";
import { Popover, PopoverContent, PopoverTrigger } from "@/ui/popover";
import { formatDuration } from "../format";
import { memoRow } from "../row-memo";

export interface TurnFooterProps {
  item: TimelineTurnItem;
  /** 出错后重试；不给就没有按钮。 */
  onRetry?: (() => void) | undefined;
  /** 触顶（max_*）后「继续」。 */
  onContinue?: (() => void) | undefined;
  /** 本回合全部助手文字；空就没有「复制」。 */
  copyText?: string | undefined;
  /** 重新生成：只在最后一个回合给；须是稳定引用。 */
  onRegenerate?: (() => void) | undefined;
}

/** 用时 = 结束 − 开始 − 等审批的时间；没有结束时刻的历史回合没有用时。 */
export function turnElapsedMs(item: TimelineTurnItem): number | null {
  if (item.endedAt === undefined) return null;
  return Math.max(0, item.endedAt - item.startedAt - item.permissionWaitMs);
}

const ROW =
  "group/turn flex min-w-0 items-center gap-2 py-1 text-caption text-faint";

/** 悬停、聚焦本行时显现；触屏常显（`ActionBar` 自带）。 */
const REVEAL =
  "ms-auto group-hover/turn:opacity-100 group-focus-within/turn:opacity-100";

/**
 * 回合尾（一行，24 高）：正常结束写用时，悬停或聚焦时右侧出复制、重新生成、用量；
 * 取消与触顶换成「已停止」「已达上限」（触顶带「继续」）；出错与拒绝是 Alert。
 */
function TurnFooterImpl({
  item,
  onRetry,
  onContinue,
  copyText,
  onRegenerate,
}: TurnFooterProps) {
  const t = useT();
  if (item.error !== undefined) {
    return (
      <Alert variant="destructive" data-slot="timeline-turn" data-stop="error">
        <AlertTitle className="break-words">
          {item.error.message || t("timeline.turn.failed")}
        </AlertTitle>
        {onRetry !== undefined && (
          <AlertAction>
            <Button size="xs" variant="outline" onClick={onRetry}>
              {t("timeline.turn.retry")}
            </Button>
          </AlertAction>
        )}
      </Alert>
    );
  }
  const reason = item.stopReason;
  if (reason === "refusal") {
    return (
      <Alert data-slot="timeline-turn" data-stop="refusal">
        <AlertTitle>{t("timeline.turn.refused")}</AlertTitle>
      </Alert>
    );
  }
  if (
    reason === "cancelled" ||
    (reason !== undefined && reason !== "end_turn")
  ) {
    const cancelled = reason === "cancelled";
    return (
      <div data-slot="timeline-turn" data-stop={reason} className={ROW}>
        <span>
          {t(cancelled ? "timeline.turn.cancelled" : "timeline.turn.limit")}
        </span>
        {!cancelled && onContinue !== undefined && (
          <Button size="xs" variant="outline" onClick={onContinue}>
            {t("timeline.turn.continue")}
          </Button>
        )}
      </div>
    );
  }
  const elapsed = turnElapsedMs(item);
  if (elapsed === null) return null;
  const usage = item.usage;
  return (
    <div data-slot="timeline-turn" data-stop="end_turn" className={ROW}>
      <span data-numeric data-slot="timeline-turn-elapsed">
        {t("timeline.turn.elapsed", { duration: formatDuration(elapsed) })}
      </span>
      <ActionBar className={REVEAL}>
        {copyText !== undefined && copyText.trim() !== "" && (
          <CopyAction text={copyText} />
        )}
        {onRegenerate !== undefined && (
          <Action label={t("acp.message.regenerate")} onClick={onRegenerate}>
            <RotateCcw />
          </Action>
        )}
        {usage !== undefined && (
          <Popover>
            <PopoverTrigger asChild>
              <IconButton label={t("timeline.turn.usage")} size="inline">
                <Gauge />
              </IconButton>
            </PopoverTrigger>
            <PopoverContent
              align="end"
              side="top"
              className="w-auto px-3 py-2 text-meta"
            >
              <span data-numeric className="font-mono">
                {t("acp.usage", {
                  used: formatTokens(usage.used),
                  size: formatTokens(usage.size),
                })}
              </span>
            </PopoverContent>
          </Popover>
        )}
      </ActionBar>
    </div>
  );
}

export const TurnFooter = memoRow(TurnFooterImpl);
