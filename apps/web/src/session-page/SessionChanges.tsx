import * as React from "react";
import { FileDiff } from "lucide-react";

import { useSessionFeed } from "@/acp/use-session-feed";
import { DiffCounts } from "@/acp/DiffBlock";
import { useT } from "@/app/preferences-store";
import {
  ResponsiveDialog,
  ResponsiveDialogContent,
  ResponsiveDialogHeader,
  ResponsiveDialogTitle,
  ResponsiveDialogTrigger,
} from "@/panels/ResponsiveDialog";
import { ChangedFileList } from "@/timeline/view/ChangesSummary";
import { turnChanges, type TurnChanges } from "@/timeline/view/changes";
import { groupTurns } from "@/timeline/view/turns";
import { Button } from "@/ui/button";

interface TurnEntry {
  readonly turn: number;
  readonly prompt: string;
  readonly changes: TurnChanges;
}

/** 会话里已加载的回合的改动：按回合倒序，没有改动的回合不列。 */
export function sessionChanges(items: Parameters<typeof groupTurns>[0]): {
  turns: TurnEntry[];
  additions: number;
  deletions: number;
} {
  const turns: TurnEntry[] = [];
  let additions = 0;
  let deletions = 0;
  for (const block of groupTurns(items)) {
    const changes = turnChanges(block.items);
    if (changes === null) continue;
    additions += changes.additions;
    deletions += changes.deletions;
    const user = block.items.find((item) => item.kind === "user");
    const prompt =
      user?.kind === "user" ? (user.text.split("\n")[0] ?? "") : "";
    turns.push({ turn: block.turn, prompt, changes });
  }
  turns.reverse();
  return { turns, additions, deletions };
}

/**
 * 会话页头部的累计改动按钮（设计 §2.9）：`+N −M`，没有改动时不出现；点开列出已加载
 * 回合的改动，还有更早的回合没加载时末尾是「加载更早」，不把部分数据说成全部。
 * 订阅与会话视图同一份时间线（共享控制器），所以不多一次请求。
 */
export function SessionChangesButton({
  sessionId,
}: {
  sessionId: string | null;
}) {
  const t = useT();
  const feed = useSessionFeed({ sessionId });
  const [open, setOpen] = React.useState(false);
  const summary = React.useMemo(() => sessionChanges(feed.items), [feed.items]);
  if (summary.turns.length === 0) return null;
  return (
    <ResponsiveDialog open={open} onOpenChange={setOpen}>
      <ResponsiveDialogTrigger asChild>
        <Button
          variant="ghost"
          size="sm"
          data-slot="session-changes"
          aria-label={t("sessionPage.changes")}
          className="shrink-0 gap-1.5 px-2 font-normal"
        >
          <FileDiff aria-hidden className="size-3.5" />
          <DiffCounts
            additions={summary.additions}
            deletions={summary.deletions}
          />
        </Button>
      </ResponsiveDialogTrigger>
      <ResponsiveDialogContent
        data-slot="session-changes-dialog"
        className="z-[var(--z-dialog)] sm:max-w-2xl"
      >
        <ResponsiveDialogHeader>
          <ResponsiveDialogTitle>
            {t("sessionPage.changes")}
          </ResponsiveDialogTitle>
        </ResponsiveDialogHeader>
        <div className="flex max-h-[60vh] min-w-0 flex-col gap-4 overflow-y-auto">
          {summary.turns.map((entry) => (
            <section
              key={entry.turn}
              data-slot="session-changes-turn"
              className="flex min-w-0 flex-col gap-1"
            >
              <div className="flex items-center gap-2 px-1.5 text-caption text-faint">
                <span className="min-w-0 truncate" title={entry.prompt}>
                  {entry.prompt || `#${entry.turn}`}
                </span>
                <span className="ml-auto shrink-0">
                  <DiffCounts
                    additions={entry.changes.additions}
                    deletions={entry.changes.deletions}
                  />
                </span>
              </div>
              <ChangedFileList files={entry.changes.files} />
            </section>
          ))}
          {feed.hasMore && (
            <Button
              variant="ghost"
              size="sm"
              data-slot="session-changes-more"
              loading={feed.loadingMore}
              className="self-start"
              onClick={feed.loadMore}
            >
              {t("sessionPage.changesMore")}
            </Button>
          )}
        </div>
      </ResponsiveDialogContent>
    </ResponsiveDialog>
  );
}
