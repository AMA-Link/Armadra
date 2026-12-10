/**
 * 时间线里的审批与 elicitation 条目 → 现有的 `PermissionCard` / `ElicitationCard`。
 *
 * 条目只带 `pendingId`、选项与关联的 `toolCallId`；卡片的标题、差异预览要的是工具
 * 条目（同一条时间线里按 `tool:<toolCallId>` 取），经 {@link ToolLookupProvider}
 * 给进来。已答复 / 已取消的条目收成一行结局。
 */
import * as React from "react";
import { Check, X } from "lucide-react";
import type {
  AcpElicitationForm,
  AcpPermissionOption,
  AcpToolKind,
  TimelineApprovalItem,
  TimelineElicitationItem,
  TimelineItem,
  TimelineToolItem,
} from "@armadra/shared";
import { acpElicitationFormSchema, acpToolKindSchema } from "@armadra/shared";

import { useT } from "@/app/preferences-store";
import { useAnsweredStore } from "./answered";
import type {
  AcpElicitationView,
  AcpPermissionChange,
  AcpPermissionView,
} from "./approval-views";
import { ElicitationCard } from "./ElicitationCard";
import { isAllowOption, PermissionCard } from "./PermissionCard";

const ToolLookup = React.createContext<Readonly<Record<string, TimelineItem>>>(
  {},
);

export const ToolLookupProvider = ToolLookup.Provider;

function toolOf(
  byId: Readonly<Record<string, TimelineItem>>,
  toolCallId: string | undefined,
): TimelineToolItem | undefined {
  if (toolCallId === undefined) return undefined;
  const item = byId[`tool:${toolCallId}`];
  return item?.kind === "tool" ? item : undefined;
}

/**
 * 审批条目 → 卡片要的视图。标题、差异预览优先读活的工具条目；它不在手边时
 * （还没到、被截断）退到审批条目上存的 `toolCall` 摘要。
 */
export function permissionViewOf(
  approval: TimelineApprovalItem,
  tool: TimelineToolItem | undefined,
): AcpPermissionView {
  return { ...baseViewOf(approval, tool), ...coreCardOf(approval) };
}

/** 审批条目上 core 自己写的卡片字段（计划审批的种类与正文），两个分支都要带上。 */
function coreCardOf(
  approval: TimelineApprovalItem,
): Pick<AcpPermissionView, "card" | "body" | "bodyChars"> {
  return {
    ...(approval.card === undefined ? {} : { card: approval.card }),
    ...(approval.body === undefined ? {} : { body: approval.body }),
    ...(approval.bodyChars === undefined
      ? {}
      : { bodyChars: approval.bodyChars }),
  };
}

function baseViewOf(
  approval: TimelineApprovalItem,
  tool: TimelineToolItem | undefined,
): AcpPermissionView {
  const options = approval.options as readonly AcpPermissionOption[];
  const toolCallId = approval.toolCallId ?? approval.pendingId;
  if (tool === undefined) {
    const summary = approval.toolCall;
    if (summary === undefined) {
      return {
        pendingId: approval.pendingId,
        toolCall: { toolCallId, title: "" },
        options,
      };
    }
    const locations = (summary.locations ?? []).map((location) => ({
      path: location.path,
      ...(location.line == null ? {} : { line: location.line }),
    }));
    const changes: AcpPermissionChange[] = (summary.changes ?? []).map(
      (change) => ({
        path: change.path,
        stat: { additions: change.addedLines, deletions: change.removedLines },
      }),
    );
    for (const location of locations) {
      if (changes.some((change) => change.path === location.path)) continue;
      changes.push(location);
    }
    return {
      pendingId: approval.pendingId,
      toolCall: {
        toolCallId,
        title: summary.title ?? "",
        ...(acpToolKindSchema.safeParse(summary.toolKind).success
          ? { kind: summary.toolKind as AcpToolKind }
          : {}),
        locations,
        ...(summary.input === undefined ? {} : { rawInput: summary.input }),
      },
      options,
      changes,
    };
  }
  return {
    pendingId: approval.pendingId,
    toolCall: {
      toolCallId,
      title: tool.title || approval.toolCall?.title || "",
      ...(acpToolKindSchema.safeParse(tool.toolKind).success
        ? { kind: tool.toolKind as AcpToolKind }
        : {}),
      locations: tool.locations.map((location) => ({
        path: location.path,
        ...(location.line === undefined ? {} : { line: location.line }),
      })),
      content: tool.content.flatMap((content) =>
        content.type === "diff" && content.newText !== undefined
          ? [
              {
                type: "diff" as const,
                path: content.path,
                oldText: content.oldText ?? null,
                newText: content.newText,
              },
            ]
          : [],
      ),
      ...(tool.input === undefined ? {} : { rawInput: tool.input }),
    },
    options,
    ...(tool.mcp === undefined ? {} : { mcp: tool.mcp }),
  };
}

/** elicitation 条目 → 卡片要的视图（表单 schema 是 JSON 文本）。 */
export function elicitationViewOf(
  item: TimelineElicitationItem,
): AcpElicitationView {
  let form: AcpElicitationForm | undefined;
  if (item.requestedSchema !== undefined) {
    try {
      const parsed = acpElicitationFormSchema.safeParse(
        JSON.parse(item.requestedSchema),
      );
      if (parsed.success) form = parsed.data;
    } catch {
      form = undefined;
    }
  }
  return {
    pendingId: item.pendingId,
    elicitation: {
      message: item.message,
      mode: item.mode,
      ...(form === undefined ? {} : { requestedSchema: form }),
      ...(item.url === undefined ? {} : { url: item.url }),
    },
  };
}

function OutcomeLine({
  slot,
  label,
  by,
  tone,
}: {
  slot: string;
  label: string;
  by: string | undefined;
  tone?: "allow" | "reject";
}) {
  // 已决议折成一行：图标与文字两个通道（对勾 / 叉），颜色之外不靠色。
  const Icon = tone === "reject" ? X : Check;
  return (
    <div
      data-slot={slot}
      data-tone={
        tone === "allow" ? "done" : tone === "reject" ? "failed" : undefined
      }
      className="flex h-(--row-h) items-center gap-2 px-1.5 text-meta text-muted-foreground @min-[640px]/timeline:text-body"
    >
      <Icon
        aria-hidden
        className={
          tone === "allow"
            ? "text-success-text"
            : tone === "reject"
              ? "text-danger-text"
              : "text-muted-foreground"
        }
      />
      <span>{label}</span>
      {by !== undefined && by !== "" && (
        <span className="truncate text-faint">{by}</span>
      )}
    </div>
  );
}

const OUTCOME_KEYS: Record<AcpPermissionOption["kind"], string> = {
  allow_once: "acp.permission.outcome.allowOnce",
  allow_always: "acp.permission.outcome.allowAlways",
  reject_once: "acp.permission.outcome.reject",
  reject_always: "acp.permission.outcome.rejectAlways",
};

export function ApprovalCard({
  approval,
  canAnswer,
  pinned,
  className,
  onAnswered,
}: {
  approval: TimelineApprovalItem;
  canAnswer: boolean;
  pinned?: boolean;
  className?: string;
  onAnswered?: () => void;
}) {
  const t = useT();
  const byId = React.useContext(ToolLookup);
  const answeredHere = useAnsweredStore((state) =>
    state.ids.has(approval.pendingId),
  );
  if (approval.state === "cancelled") {
    return (
      <OutcomeLine
        slot="timeline-approval-outcome"
        label={t("acp.permission.outcome.cancelled")}
        by={undefined}
      />
    );
  }
  if (approval.state === "answered") {
    const option = approval.options.find(
      (item) => item.optionId === approval.answer?.optionId,
    );
    return (
      <OutcomeLine
        slot="timeline-approval-outcome"
        label={t(
          option === undefined
            ? "acp.permission.outcome.allowOnce"
            : OUTCOME_KEYS[option.kind],
        )}
        by={approval.answeredBy}
        tone={
          option === undefined || isAllowOption(option) ? "allow" : "reject"
        }
      />
    );
  }
  if (answeredHere) return null;
  return (
    <PermissionCard
      permission={permissionViewOf(approval, toolOf(byId, approval.toolCallId))}
      canAnswer={canAnswer}
      {...(pinned === undefined ? {} : { pinned })}
      {...(className === undefined ? {} : { className })}
      {...(onAnswered === undefined ? {} : { onAnswered })}
    />
  );
}

export function ElicitationItemCard({
  item,
  canAnswer,
  className,
  onAnswered,
}: {
  item: TimelineElicitationItem;
  canAnswer: boolean;
  className?: string;
  onAnswered?: () => void;
}) {
  const t = useT();
  const answeredHere = useAnsweredStore((state) =>
    state.ids.has(item.pendingId),
  );
  const view = React.useMemo(() => elicitationViewOf(item), [item]);
  if (item.state !== "pending") {
    const action =
      item.state === "cancelled" ? "cancel" : (item.answer?.action ?? "accept");
    return (
      <OutcomeLine
        slot="timeline-elicitation-outcome"
        label={t(`acp.elicitation.outcome.${action}`)}
        by={item.answeredBy}
        {...(action === "accept" ? { tone: "allow" as const } : {})}
      />
    );
  }
  if (answeredHere) return null;
  return (
    <ElicitationCard
      view={view}
      canAnswer={canAnswer}
      {...(className === undefined ? {} : { className })}
      {...(onAnswered === undefined ? {} : { onAnswered })}
    />
  );
}
