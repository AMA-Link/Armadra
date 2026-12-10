import {
  CircleAlert,
  CircleX,
  Check,
  GitMerge,
  ListChecks,
  Pause,
  Pencil,
  ShieldCheck,
  User,
} from "lucide-react";

import { useT } from "@/app/preferences-store";
import { cn } from "@/lib/cn";
import { formatDuration } from "@/lib/format";
import { AgentAvatar } from "@/ui/agent-avatar";
import { Badge } from "@/ui/badge";
import { Button } from "@/ui/button";
import { Spinner } from "@/ui/spinner";
import { STATUS_PILL_TEXT } from "@/ui/status-pill";
import type { FlowBadge, FlowMark, FlowNode } from "./model";
import type { Box } from "./layout";

const RING: Partial<Record<FlowNode["tone"], string>> = {
  working: "flow-ring-working",
  attention: "flow-ring-attention",
  failed: "flow-ring-failed",
};

function MarkIcon({ mark }: { mark: FlowMark }) {
  switch (mark) {
    case "spin":
      return <Spinner size={12} />;
    case "alert":
      return <CircleAlert className="size-3 shrink-0" aria-hidden />;
    case "cross":
      return <CircleX className="size-3 shrink-0" aria-hidden />;
    case "check":
      return <Check className="size-3 shrink-0" aria-hidden />;
    case "pause":
      return <Pause className="size-3 shrink-0" aria-hidden />;
    default:
      return null;
  }
}

function Lead({ node }: { node: FlowNode }) {
  const cls = "size-5 shrink-0 p-0.5 text-muted-foreground";
  if (node.kind === "gate") return <User className={cls} aria-hidden />;
  if (node.kind === "collect")
    return <ListChecks className={cls} aria-hidden />;
  if (node.kind === "integration")
    return <GitMerge className={cls} aria-hidden />;
  if (node.kind === "helper") {
    return node.detail?.role === "verifier" ? (
      <ShieldCheck className={cls} aria-hidden />
    ) : (
      <Pencil className={cls} aria-hidden />
    );
  }
  if (node.actor && "agentId" in node.actor) {
    return <AgentAvatar agentId={node.actor.agentId} size={20} />;
  }
  return <User className={cls} aria-hidden />;
}

export function nodeTitle(node: FlowNode, t: ReturnType<typeof useT>): string {
  return node.title || (node.titleKey ? t(node.titleKey) : "");
}

export function FlowNodeCard({
  node,
  box,
  compact,
  selected,
  selectable,
  tabIndex,
  describedBy,
  onSelect,
  onOpen,
  badgeText,
}: {
  node: FlowNode;
  box: Box;
  compact: boolean;
  selected: boolean;
  selectable: boolean;
  tabIndex: 0 | -1;
  describedBy?: string;
  onSelect: () => void;
  onOpen: () => void;
  badgeText: (badge: FlowBadge) => string;
}) {
  const t = useT();
  const title = nodeTitle(node, t);
  const status = t(node.statusKey, node.statusParams);
  const actor =
    node.actor === null
      ? ""
      : "human" in node.actor
        ? t("flow.actor.you")
        : node.actor.label;
  const color =
    node.tone === "queued" || node.tone === "idle"
      ? undefined
      : `var(${STATUS_PILL_TEXT[node.tone]})`;
  const elapsed =
    node.tone === "done" &&
    node.startedAt !== undefined &&
    node.endedAt !== undefined
      ? formatDuration(node.endedAt - node.startedAt)
      : null;
  const shown = compact ? [] : node.badges.slice(0, 2);
  const rest = node.badges.length - shown.length;
  return (
    <Button
      type="button"
      variant="ghost"
      data-slot="flow-node"
      data-flow-node={node.id}
      data-tone={node.tone}
      data-kind={node.kind}
      data-quiet={node.quiet ? "true" : undefined}
      aria-pressed={selectable ? selected : undefined}
      aria-label={[title, actor, status].filter(Boolean).join(", ")}
      aria-describedby={describedBy}
      tabIndex={tabIndex}
      onClick={onSelect}
      onDoubleClick={onOpen}
      style={{ left: box.x, top: box.y, width: box.w, height: box.h }}
      className={cn(
        "absolute h-auto min-w-0 flex-col items-stretch justify-center gap-0.5 rounded-card bg-card text-left font-normal whitespace-normal shadow-card hover:bg-card focus-visible:ring-2 focus-visible:ring-ring",
        compact ? "px-2 py-1" : "px-3 py-2",
        RING[node.tone],
        node.tone === "queued" && "flow-node-queued",
        node.tone === "idle" && "opacity-60",
        selected && "ring-2 ring-ring",
      )}
    >
      <span className="flex min-w-0 items-center gap-1.5">
        <Lead node={node} />
        <span
          className={cn(
            "min-w-0 flex-1 truncate text-body font-medium",
            node.tone === "queued" && "text-muted-foreground",
          )}
        >
          {title}
        </span>
        {compact && node.badges.length > 0 ? (
          <Badge variant="secondary" size="sm">
            {node.badges.length}
          </Badge>
        ) : null}
        {shown.map((badge) => (
          <Badge
            key={badge.key}
            size="sm"
            title={badge.hint}
            variant={
              badge.tone === "warn"
                ? "warn"
                : badge.tone === "danger"
                  ? "destructive"
                  : badge.tone === "success"
                    ? "success"
                    : "outline"
            }
          >
            {badgeText(badge)}
          </Badge>
        ))}
        {rest > 0 && !compact ? (
          <Badge variant="secondary" size="sm">
            {t("flow.badge.more", { count: rest })}
          </Badge>
        ) : null}
      </span>
      <span
        className="flex min-w-0 items-center gap-1 text-caption text-muted-foreground"
        style={color ? { color } : undefined}
      >
        <MarkIcon mark={node.mark} />
        <span className="min-w-0 truncate">{status}</span>
        {elapsed ? (
          <span className="shrink-0 text-muted-foreground tabular-nums">
            · {elapsed}
          </span>
        ) : null}
      </span>
    </Button>
  );
}
