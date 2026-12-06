import { MessageSquarePlus } from "lucide-react";

import { useT } from "@/app/preferences-store";
import { useCanvasStore } from "@/store/canvas-store";
import { IconButton } from "@/ui/icon-button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/ui/tooltip";
import { setCommentMode, useCommentsStore } from "./store";

/** Dock 上的「评论」开关：开评论模式与右侧抽屉。没有打开的板时不画。 */
export function CommentModeButton() {
  const t = useT();
  const mode = useCommentsStore((state) => state.mode);
  const hasBoard = useCanvasStore((state) => state.boardId !== null);
  if (!hasBoard) return null;
  return (
    <Tooltip delayDuration={500}>
      <TooltipTrigger asChild>
        <IconButton
          size="dock"
          label={t("comments.mode")}
          active={mode}
          aria-pressed={mode}
          onClick={() => setCommentMode(!mode)}
        >
          <MessageSquarePlus />
        </IconButton>
      </TooltipTrigger>
      <TooltipContent>{t("comments.mode")}</TooltipContent>
    </Tooltip>
  );
}
