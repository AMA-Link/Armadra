import {
  ArrowDown,
  ArrowUp,
  ChevronDown,
  Circle,
  CircleCheck,
  Minus,
} from "lucide-react";
import type {
  TimelineItem,
  TimelinePlanEntry,
  TimelinePlanItem,
} from "@armadra/shared";

import { useT } from "@/app/preferences-store";
import { cn } from "@/lib/cn";
import { Button } from "@/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/ui/popover";
import { Progress } from "@/ui/progress";
import { Spinner } from "@/ui/spinner";
import type { StatusTone } from "@/ui/status-pill";

/** 条目里最新的一份计划（计划整份替换，取最后一条）；没有返回 `null`。 */
export function latestPlan(
  items: readonly TimelineItem[],
): TimelinePlanItem | null {
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i] as TimelineItem;
    if (item.kind === "plan") return item;
  }
  return null;
}

export function planProgress(entries: readonly TimelinePlanEntry[]): {
  done: number;
  total: number;
  current: TimelinePlanEntry | undefined;
} {
  const done = entries.filter((entry) => entry.status === "completed").length;
  const current =
    entries.find((entry) => entry.status === "in_progress") ??
    entries.find((entry) => entry.status !== "completed") ??
    entries[entries.length - 1];
  return { done, total: entries.length, current };
}

/** 步骤状态 → 圆点色调：完成 / 进行中 / 其余排队。 */
export function toneOfEntry(status: string | undefined): StatusTone {
  if (status === "completed") return "done";
  if (status === "in_progress") return "working";
  return "queued";
}

/** 16px 的状态图标：完成是对勾圆、进行中是转圈、未开始是空心圆；形状本身就是第二通道。 */
function EntryIcon({ status }: { status: string | undefined }) {
  const tone = toneOfEntry(status);
  return (
    <span
      aria-hidden
      data-slot="timeline-plan-icon"
      data-tone={tone}
      className="flex size-4 shrink-0 items-center justify-center"
    >
      {tone === "done" ? (
        <CircleCheck className="size-4 text-success-text" />
      ) : tone === "working" ? (
        <Spinner size={12} className="text-muted-foreground" />
      ) : (
        <Circle className="size-4 text-faint" />
      )}
    </span>
  );
}

const PRIORITY_ICONS = {
  high: ArrowUp,
  medium: Minus,
  low: ArrowDown,
} as const;

/** 步骤优先级的小标记；协议之外的取值不画。 */
export function PriorityMark({ priority }: { priority: string | undefined }) {
  const t = useT();
  if (priority !== "high" && priority !== "medium" && priority !== "low") {
    return null;
  }
  const Icon = PRIORITY_ICONS[priority];
  return (
    <Icon
      role="img"
      data-slot="timeline-plan-priority"
      data-priority={priority}
      aria-label={t(`timeline.plan.priority.${priority}`)}
      className={
        priority === "high"
          ? "mt-[3px] size-3 shrink-0 text-warn-text"
          : "mt-[3px] size-3 shrink-0 text-muted-foreground"
      }
    />
  );
}

/**
 * 输入框上方的计划条：折着是一行（当前项、进度刻度、x / n），点开是向上弹出的清单。
 * 坐在输入框上方而不是时间线顶部，长会话里一直看得到当前做到哪。
 */
export function PlanBar({
  plan,
  className,
}: {
  plan: TimelinePlanItem | null | undefined;
  className?: string | undefined;
}) {
  const t = useT();
  if (plan === null || plan === undefined || plan.entries.length === 0)
    return null;
  const { done, total, current } = planProgress(plan.entries);
  return (
    <Popover>
      <div className="mx-auto w-full max-w-(--timeline-measure) px-3 @min-[640px]/timeline:px-6">
        <PopoverTrigger asChild>
          <Button
            variant="ghost"
            size="sm"
            data-slot="timeline-plan-bar"
            aria-label={t("timeline.plan")}
            className={cn(
              "w-full min-w-0 justify-start gap-2 px-1.5 font-normal",
              className,
            )}
          >
            <EntryIcon status={current?.status} />
            <span className="min-w-0 flex-1 truncate text-left text-meta">
              {current?.content}
            </span>
            <Progress
              variant="ticks"
              tone="brand"
              value={(done / total) * 100}
              aria-hidden
              className="w-24 shrink-0"
            />
            <span
              data-numeric
              className="shrink-0 font-mono text-caption text-muted-foreground"
            >
              {done} / {total}
            </span>
            <ChevronDown className="text-muted-foreground" />
          </Button>
        </PopoverTrigger>
      </div>
      <PopoverContent
        side="top"
        align="start"
        className="max-h-64 w-80 gap-1 p-2"
      >
        <ul data-slot="timeline-plan-list" className="flex flex-col gap-1.5">
          {plan.entries.map((entry, index) => (
            <li
              key={index}
              data-status={entry.status}
              className="flex items-start gap-2 text-body"
            >
              <EntryIcon status={entry.status} />
              <span
                className={
                  entry.status === "completed"
                    ? "min-w-0 flex-1 text-muted-foreground"
                    : "min-w-0 flex-1"
                }
              >
                {entry.content}
              </span>
              <PriorityMark priority={entry.priority} />
            </li>
          ))}
        </ul>
      </PopoverContent>
    </Popover>
  );
}
