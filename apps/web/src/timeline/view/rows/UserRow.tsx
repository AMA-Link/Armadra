import { FileText, Pencil } from "lucide-react";
import type { TimelineUserItem } from "@armadra/shared";

import { Action, ActionBar, CopyAction } from "@/acp/MessageActions";
import { agentLabel, agentTextColorVar } from "@/agent/launch";
import { useT } from "@/app/preferences-store";
import { cn } from "@/lib/cn";
import { AgentAvatar } from "@/ui/agent-avatar";
import { Badge } from "@/ui/badge";
import { ImagePart } from "../parts/ImagePart";
import { memoRow } from "../row-memo";

export interface UserRowProps {
  item: TimelineUserItem;
  /** 编辑后重发：把这句填回输入框；不给就没有这个动作。须是稳定引用。 */
  onEdit?: ((text: string) => void) | undefined;
}

/**
 * 别的 Agent 送来的消息（`author`）：左对齐的气泡，上方一行头像与名称；没有编辑后重发。
 *
 * 回合的开头：右对齐的气泡（`--hover` 着色，不加阴影），文字随档 13 / 19 或 14 / 22，
 * 附件在文字上方；编辑、复制在气泡下方右对齐，悬停或聚焦时显现。
 */
function UserRowImpl({ item, onEdit }: UserRowProps) {
  const t = useT();
  const attachments = item.attachments ?? [];
  const author = item.author;
  const foreign = author !== undefined && author !== "";
  return (
    <div
      data-slot="timeline-user"
      data-author={foreign ? author : undefined}
      className={cn(
        "group/act flex min-w-0 flex-col gap-1",
        foreign ? "items-start" : "items-end",
      )}
    >
      {foreign && (
        <span
          data-slot="timeline-author"
          className="flex min-w-0 items-center gap-1.5 text-caption"
          style={{ color: agentTextColorVar(author) }}
        >
          <AgentAvatar agentId={author} size={20} />
          <span className="min-w-0 truncate">{agentLabel(author)}</span>
        </span>
      )}
      <div
        data-role="user"
        className="flex max-w-[88%] min-w-0 flex-col gap-1.5 rounded-card bg-hover px-3.5 py-2 text-body whitespace-pre-wrap text-strong [overflow-wrap:anywhere] @min-[640px]/timeline:max-w-[80%] @min-[640px]/timeline:text-prose"
      >
        {attachments.length > 0 && (
          <div className="flex flex-wrap gap-1">
            {attachments.map((attachment, index) =>
              attachment.kind === "image" ? (
                <ImagePart
                  key={index}
                  compact
                  blobId={attachment.blobId}
                  mimeType={attachment.mimeType ?? "image/*"}
                  name={attachment.name}
                />
              ) : (
                <Badge
                  key={index}
                  variant="outline"
                  size="sm"
                  title={attachment.uri}
                >
                  <FileText />
                  {attachment.name ?? attachment.uri}
                </Badge>
              ),
            )}
          </div>
        )}
        {item.text !== "" && <span>{item.text}</span>}
      </div>
      {item.text !== "" && (
        <ActionBar>
          {!foreign && onEdit !== undefined && (
            <Action
              label={t("acp.message.editResend")}
              onClick={() => onEdit(item.text)}
            >
              <Pencil />
            </Action>
          )}
          <CopyAction text={item.text} />
        </ActionBar>
      )}
    </div>
  );
}

export const UserRow = memoRow(UserRowImpl);
