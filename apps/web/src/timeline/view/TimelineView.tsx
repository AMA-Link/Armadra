import * as React from "react";
import { ListChecks } from "lucide-react";
import {
  activityGroups,
  isReadOnlyActivity,
  type SessionActivity,
  type TimelineApprovalItem,
  type TimelineElicitationItem,
  type TimelineItem,
  type TimelinePlanItem,
  type TimelineToolItem,
  type TimelineTurnItem,
} from "@armadra/shared";

import { useT } from "@/app/preferences-store";
import { cn } from "@/lib/cn";
import { Skeleton } from "@/ui/skeleton";
import { DeferredSkeleton } from "@/loading/DeferredSkeleton";
import { SkeletonTurns } from "@/ui/skeletons";
import { ActivityGroup } from "./ActivityGroup";
import { ActivityLine } from "./ActivityLine";
import { ChangesSummary } from "./ChangesSummary";
import { turnChanges } from "./changes";
import { ENTRY_ROW, TIMELINE_COLUMN } from "./entry";
import { planProgress } from "./PlanBar";
import { AssistantRow } from "./rows/AssistantRow";
import { NoticeRow } from "./rows/NoticeRow";
import { ThoughtRow } from "./rows/ThoughtRow";
import { ToolRow } from "./rows/ToolRow";
import { TurnFooter } from "./rows/TurnFooter";
import { UserRow } from "./rows/UserRow";
import {
  TimelineServicesProvider,
  type TimelineViewServices,
} from "./services";
import { groupTurns, type TurnBlock } from "./turns";
import { VirtualTurnList } from "./VirtualTurnList";

export interface TurnActions {
  renderApproval?:
    ((approval: TimelineApprovalItem) => React.ReactNode) | undefined;
  renderElicitation?:
    ((elicitation: TimelineElicitationItem) => React.ReactNode) | undefined;
  onRetry?: (() => void) | undefined;
  onContinue?: (() => void) | undefined;
  /** 用户行「编辑后重发」：把这句填回输入框。 */
  onEdit?: ((text: string) => void) | undefined;
  /** 最后一回合助手行「重新生成」：重发这一回合的提问。 */
  onRegenerate?: ((text: string) => void) | undefined;
}

/** 回合内第一次出现计划时插的一行（输入框上方的计划条显示的是最新的一份）。 */
function PlanLine({ plan }: { plan: TimelinePlanItem }) {
  const { done, total, current } = planProgress(plan.entries);
  return (
    <div
      data-slot="timeline-plan-line"
      className={cn(
        ENTRY_ROW,
        "flex h-(--row-h) items-center gap-2 px-1.5 text-meta text-muted-foreground @min-[640px]/timeline:text-body",
      )}
    >
      <ListChecks aria-hidden className="size-3.5 shrink-0" />
      <span className="min-w-0 truncate">{current?.content}</span>
      <span className="shrink-0 tabular-nums">
        {done} / {total}
      </span>
    </div>
  );
}

/** 条目的间距类别：过程行（紧挨）、正文、其余块（卡片、气泡、提示）。 */
type Tone = "process" | "prose" | "block";

/**
 * 回合之内：连续的过程行之间 0（行自带 28 高）；其余条目之间 8px；正文与紧随的过程行
 * 之间窄档 8px、宽档 12px。回合之间的 24px 在回合自己的 `pb-6` 上（虚拟列表按回合量高）。
 */
function gapBefore(prev: Tone | undefined, tone: Tone): string | undefined {
  if (prev === undefined) return undefined;
  if (prev === "process" && tone === "process") return undefined;
  if (prev === "prose" && tone === "process")
    return "mt-2 @min-[640px]/timeline:mt-3";
  return "mt-2";
}

/** 一个回合：用户提问、活动组、助手消息、回合尾。 */
export const TurnSection = React.memo(function TurnSection({
  block,
  renderApproval,
  renderElicitation,
  onRetry,
  onContinue,
  onEdit,
  onRegenerate,
  last,
}: { block: TurnBlock; last?: boolean } & TurnActions) {
  const view = React.useMemo(() => {
    const toolIds = new Set<string>();
    for (const item of block.items) {
      if (item.kind === "tool") toolIds.add(item.toolCallId);
    }
    const approvals = new Map<string, TimelineApprovalItem>();
    let footer: TimelineTurnItem | undefined;
    let planSeen = false;
    const flow: TimelineItem[] = [];
    for (const item of block.items) {
      if (item.kind === "turn") {
        footer = item;
      } else if (
        item.kind === "approval" &&
        item.toolCallId !== undefined &&
        toolIds.has(item.toolCallId)
      ) {
        approvals.set(item.toolCallId, item);
      } else if (item.kind === "plan") {
        if (!planSeen) flow.push(item);
        planSeen = true;
      } else {
        flow.push(item);
      }
    }
    // 只有只读类（读、搜、取网页、思考）折成组；命令与编辑各占一行，带着输出与审批。
    const entries = activityGroups(flow, { groupable: isReadOnlyActivity });
    let prompt: string | undefined;
    for (const item of block.items) {
      if (item.kind === "user") {
        prompt = item.text;
        break;
      }
    }
    // 复制：本回合全部助手文字。
    const copyText = flow
      .flatMap((item) =>
        item.kind === "assistant"
          ? item.parts.map((part) => (part.type === "text" ? part.text : ""))
          : [],
      )
      .filter((text) => text.trim() !== "")
      .join("\n\n");
    // 回合改动卡：回合结束后才算、才出（进行中不统计，流式时不反复重排）。
    const ended =
      last !== true ||
      (footer !== undefined &&
        (footer.endedAt !== undefined || footer.stopReason !== undefined));
    const changes = ended ? turnChanges(flow) : null;
    return { entries, approvals, footer, prompt, copyText, changes };
  }, [block, last]);
  // 重新生成只在最后一回合的回合尾上。
  const regenerate = React.useMemo(
    () =>
      last === true &&
      onRegenerate !== undefined &&
      view.prompt !== undefined &&
      view.prompt !== ""
        ? () => onRegenerate(view.prompt as string)
        : undefined,
    [last, onRegenerate, view.prompt],
  );

  const toolRow = (
    item: TimelineToolItem,
    nested?: readonly TimelineToolItem[],
  ) => (
    <ToolRow
      key={item.id}
      item={item}
      nested={nested}
      approvals={nested === undefined ? undefined : view.approvals}
      approval={view.approvals.get(item.toolCallId)}
      renderApproval={renderApproval}
    />
  );

  const rendered: Array<{ node: React.ReactNode; tone: Tone }> = [];
  for (const entry of view.entries) {
    if (entry.type === "group") {
      rendered.push({
        tone: "process",
        node: (
          <ActivityGroup
            key={entry.id}
            entry={entry}
            approvals={view.approvals}
            renderApproval={renderApproval}
          />
        ),
      });
      continue;
    }
    const item = entry.item;
    switch (item.kind) {
      case "user":
        rendered.push({
          tone: "block",
          node: <UserRow key={item.id} item={item} onEdit={onEdit} />,
        });
        break;
      case "assistant":
        rendered.push({
          tone: "prose",
          node: <AssistantRow key={item.id} item={item} />,
        });
        break;
      case "thought":
        rendered.push({
          tone: "process",
          node: <ThoughtRow key={item.id} item={item} />,
        });
        break;
      case "tool":
        rendered.push({
          tone: item.toolKind === "subagent" ? "block" : "process",
          node: toolRow(item, entry.children),
        });
        break;
      case "plan":
        rendered.push({
          tone: "process",
          node: <PlanLine key={item.id} plan={item} />,
        });
        break;
      case "notice":
        rendered.push({
          tone: "block",
          node: <NoticeRow key={item.id} item={item} />,
        });
        break;
      case "approval":
        if (renderApproval !== undefined) {
          rendered.push({
            // 已决议的折成一行，等答复的才是卡片。
            tone: item.state === "pending" ? "block" : "process",
            node: (
              <React.Fragment key={item.id}>
                {renderApproval(item)}
              </React.Fragment>
            ),
          });
        }
        break;
      case "elicitation":
        if (renderElicitation !== undefined) {
          rendered.push({
            tone: item.state === "pending" ? "block" : "process",
            node: (
              <React.Fragment key={item.id}>
                {renderElicitation(item)}
              </React.Fragment>
            ),
          });
        }
        break;
      case "turn":
        break;
    }
  }

  return (
    <section
      data-slot="timeline-turn-section"
      data-turn={block.turn}
      className={cn(TIMELINE_COLUMN, "flex flex-col pb-6")}
    >
      {rendered.map(({ node, tone }, index) => (
        <div
          key={(node as React.ReactElement).key}
          className={cn(
            "empty:hidden",
            gapBefore(rendered[index - 1]?.tone, tone),
          )}
        >
          {node}
        </div>
      ))}
      {view.changes !== null && (
        <div className="mt-2">
          <ChangesSummary changes={view.changes} defaultOpen={last === true} />
        </div>
      )}
      {view.footer !== undefined && (
        <div className="mt-2 empty:hidden">
          <TurnFooter
            item={view.footer}
            onRetry={onRetry}
            onContinue={onContinue}
            copyText={view.copyText}
            onRegenerate={regenerate}
          />
        </div>
      )}
    </section>
  );
});

export interface TimelineViewProps extends TurnActions {
  /** 已按显示顺序（回合、序号）排好的条目；B5 的 store 给出。 */
  items: readonly TimelineItem[];
  activity?: SessionActivity | null | undefined;
  /** 还没有任何内容时显示骨架。 */
  loading?: boolean | undefined;
  /** 滚到顶部附近：取更早的回合。 */
  onLoadOlder?: (() => void) | undefined;
  /** 正在取更早的回合：列表顶部出一条占位。 */
  loadingMore?: boolean | undefined;
  /** 换会话时变，列表回到底部。 */
  resetKey?: string | undefined;
  services?: TimelineViewServices | undefined;
  initialRect?: { width: number; height: number } | undefined;
  className?: string | undefined;
}

/**
 * 会话时间线视图（设计 §3、§7）：按回合虚拟化的列表，底部活动行。计划条不在这里：它坐在
 * 输入框上方，由会话视图用 `latestPlan` 取最新一份、自己摆（`PlanBar`）。
 * 全部数据从 props 进，不碰 store 与网络；回调与 `services` 请保持稳定引用，
 * 行组件才能按 `rev` 跳过重渲染。
 */
export function TimelineView({
  items,
  activity,
  loading,
  onLoadOlder,
  loadingMore = false,
  resetKey,
  services,
  initialRect,
  className,
  renderApproval,
  renderElicitation,
  onRetry,
  onContinue,
  onEdit,
  onRegenerate,
}: TimelineViewProps) {
  const t = useT();
  const blocks = React.useRef<TurnBlock[]>([]);
  const turns = React.useMemo(() => {
    blocks.current = groupTurns(items, blocks.current);
    return blocks.current;
  }, [items]);
  const lastTurn = turns.at(-1)?.turn;
  const renderTurn = React.useCallback(
    (block: TurnBlock) => (
      <TurnSection
        block={block}
        renderApproval={renderApproval}
        renderElicitation={renderElicitation}
        onRetry={onRetry}
        onContinue={onContinue}
        onEdit={onEdit}
        onRegenerate={onRegenerate}
        last={block.turn === lastTurn}
      />
    ),
    [
      renderApproval,
      renderElicitation,
      onRetry,
      onContinue,
      onEdit,
      onRegenerate,
      lastTurn,
    ],
  );
  const empty = turns.length === 0;
  return (
    <TimelineServicesProvider value={services ?? {}}>
      <div
        data-slot="timeline-view"
        className={cn(
          "@container/timeline flex min-h-0 min-w-0 flex-1 flex-col",
          className,
        )}
      >
        {empty && loading ? (
          <div data-slot="timeline-skeleton" className="flex-1">
            <DeferredSkeleton>
              <SkeletonTurns label={t("state.loading")} />
            </DeferredSkeleton>
          </div>
        ) : (
          <>
            {loadingMore && (
              <div
                data-slot="timeline-loading-more"
                role="status"
                aria-busy="true"
                aria-label={t("state.loading")}
                className="px-3 py-2"
              >
                <Skeleton className="h-4 w-1/3" />
              </div>
            )}
            <VirtualTurnList
              turns={turns}
              getKey={getTurnKey}
              renderTurn={renderTurn}
              resetKey={resetKey}
              onNearTop={onLoadOlder}
              initialRect={initialRect}
              aria-label={t("timeline.label")}
            />
          </>
        )}
        <div className={cn(TIMELINE_COLUMN, "pt-2 empty:hidden")}>
          <ActivityLine activity={activity} />
        </div>
      </div>
    </TimelineServicesProvider>
  );
}

const getTurnKey = (block: TurnBlock): number => block.turn;
