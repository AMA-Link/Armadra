import * as React from "react";
import { ChevronRight, FileDiff } from "lucide-react";

import { DiffCounts } from "@/acp/DiffBlock";
import { useT } from "@/app/preferences-store";
import { cn } from "@/lib/cn";
import { Button } from "@/ui/button";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/ui/collapsible";
import { fileLabels, type FileChange, type TurnChanges } from "./changes";
import { ENTRY_CARD, ENTRY_TRIGGER } from "./entry";
import { ToolContentView } from "./parts/ToolContentView";

/** 文件行：文件名（`title` 是全路径）、`+N −M`；点开在行下列出这个文件的每一处差异。 */
export function ChangedFileRow({
  file,
  label,
}: {
  file: FileChange;
  label: string;
}) {
  return (
    <Collapsible data-slot="changes-file" className="min-w-0">
      <CollapsibleTrigger asChild>
        <Button
          variant="ghost"
          size="sm"
          className={cn(ENTRY_TRIGGER, "group/file")}
        >
          <span
            title={file.path}
            className="min-w-0 truncate font-mono text-meta"
          >
            {label}
          </span>
          <span className="ml-auto flex shrink-0 items-center gap-1.5 pl-1">
            <DiffCounts additions={file.additions} deletions={file.deletions} />
            <ChevronRight
              aria-hidden
              className="text-faint transition-[rotate] duration-(--dur-fast) group-data-[state=open]/file:rotate-90"
            />
          </span>
        </Button>
      </CollapsibleTrigger>
      <CollapsibleContent className="flex min-w-0 flex-col gap-1.5 px-1.5 pb-1.5">
        {file.edits.map((edit, index) => (
          <ToolContentView key={index} content={edit} running={false} />
        ))}
      </CollapsibleContent>
    </Collapsible>
  );
}

/** 文件行的列表（回合改动卡与会话累计改动共用）。 */
export function ChangedFileList({ files }: { files: readonly FileChange[] }) {
  const labels = React.useMemo(
    () => fileLabels(files.map((file) => file.path)),
    [files],
  );
  return (
    <div className="flex min-w-0 flex-col">
      {files.map((file, index) => (
        <ChangedFileRow
          key={file.path}
          file={file}
          label={labels[index] ?? file.path}
        />
      ))}
    </div>
  );
}

/**
 * 回合改动卡（设计 §2.9）：回合结束后出现在回合尾上方。头部一行：图标、文件数、
 * 合计 `+N −M`、箭头；默认折叠，最后一个回合默认展开。只读，不做撤销。
 */
export function ChangesSummary({
  changes,
  defaultOpen,
}: {
  changes: TurnChanges;
  defaultOpen: boolean;
}) {
  const t = useT();
  return (
    <Collapsible
      data-slot="turn-changes"
      defaultOpen={defaultOpen}
      className={ENTRY_CARD}
    >
      <CollapsibleTrigger asChild>
        <Button
          variant="ghost"
          size="sm"
          className={cn(
            ENTRY_TRIGGER,
            "group/changes h-(--row-h-table) rounded-none px-3",
          )}
        >
          <FileDiff aria-hidden className="size-3.5 shrink-0" />
          <span className="min-w-0 truncate text-meta @min-[640px]/timeline:text-body">
            {t("timeline.changes.files", { count: changes.files.length })}
          </span>
          <span className="ml-auto flex shrink-0 items-center gap-1.5 pl-1">
            <DiffCounts
              additions={changes.additions}
              deletions={changes.deletions}
            />
            <ChevronRight
              aria-hidden
              className="text-faint transition-[rotate] duration-(--dur-fast) group-data-[state=open]/changes:rotate-90"
            />
          </span>
        </Button>
      </CollapsibleTrigger>
      <CollapsibleContent
        data-slot="turn-changes-body"
        className="px-1.5 pb-1.5"
      >
        <ChangedFileList files={changes.files} />
      </CollapsibleContent>
    </Collapsible>
  );
}
