import * as React from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "@/ui/toast";
import { Workflow } from "lucide-react";

import { useT } from "@/app/preferences-store";
import { useAccess } from "@/app/use-access";
import { Badge } from "@/ui/badge";
import { Button } from "@/ui/button";
import {
  Card,
  CardContent,
  CardFooter,
  CardHeader,
  CardTitle,
} from "@/ui/card";
import { Input } from "@/ui/input";
import { FlowChart } from "@/flow/FlowChart";
import { workflowGraph } from "@/flow/from-workflow";
import { useCanvasStore } from "@/store/canvas-store";
import { featureEnabled } from "@/lib/features";
import {
  workflowErrorKey,
  workflowsApi,
  type WorkflowDraftRowWithHints,
} from "./api";
import { useItemStageSync } from "@/coordinator/stage";
import { useWorkflowStepSync } from "./node-steps";
import { openWorkflowPanel, useWorkflowEvents, workflowKeys } from "./store";

/**
 * 草案卡（设计系统 §5.5）：协调者 `workflow_propose` 落库的草案在当前画布上
 * 浮出来，名称可改，「保存为工作流」入模板库，「丢弃」收掉。卡浮在画布上而
 * 不进画布文档：草案是 core 的一行，不是用户画的东西。
 *
 * 这一层常驻（`Overlays` 的事件订阅组）：`workflow.draft` 到达之前就要订阅好。
 */
export function DraftLayer() {
  useWorkflowEvents();
  // 画布节点头部的「第 n 步」读这张表（设计系统 §4）。
  useWorkflowStepSync();
  // 成员节点头部的阶段（契约 §90.4）读另一张表。
  useItemStageSync();
  const boardId = useCanvasStore((state) => state.boardId);
  // 工作流路由对成员一律 403（契约 §15）：成员不取、不显示草案卡。
  const member = useAccess().member;
  // 工作流暂时下线（#295）：草案仍由 core 落库，只是不取、不浮卡片。
  const visible = featureEnabled("workflows");
  const drafts = useQuery({
    queryKey: workflowKeys.drafts(boardId ?? ""),
    queryFn: () =>
      workflowsApi.drafts({ boardId: boardId!, status: "pending" }),
    enabled: visible && Boolean(boardId) && !member,
    retry: false,
  });
  const pending = drafts.data ?? [];
  if (!visible || pending.length === 0) return null;
  return (
    <div
      data-slot="workflow-drafts"
      className="pointer-events-none fixed top-[calc(3.5rem+var(--safe-top))] left-1/2 z-[var(--z-banners)] flex w-[min(440px,calc(100vw-24px))] -translate-x-1/2 flex-col gap-2"
    >
      {pending.slice(0, 3).map((row) => (
        <DraftCard key={row.id} row={row} />
      ))}
    </div>
  );
}

export function DraftCard({ row }: { row: WorkflowDraftRowWithHints }) {
  const t = useT();
  const client = useQueryClient();
  const [name, setName] = React.useState(row.draft.title);
  const refresh = () =>
    client.invalidateQueries({ queryKey: workflowKeys.all });
  const save = useMutation({
    mutationFn: () =>
      workflowsApi.confirmDraft(row.id, {
        ...(name.trim() && name.trim() !== row.draft.title
          ? { name: name.trim() }
          : {}),
      }),
    onSuccess: () => {
      void refresh();
      openWorkflowPanel("templates");
    },
    onError: (error) => toast.error(t(workflowErrorKey(error))),
  });
  const discard = useMutation({
    mutationFn: () => workflowsApi.discardDraft(row.id),
    onSuccess: () => void refresh(),
    onError: (error) => toast.error(t(workflowErrorKey(error))),
  });
  const graph = React.useMemo(() => workflowGraph(row.draft), [row.draft]);
  const busy = save.isPending || discard.isPending;
  return (
    <Card
      size="sm"
      data-slot="workflow-draft"
      data-draft-id={row.id}
      className="pointer-events-auto min-w-0 gap-2 shadow-node"
    >
      <CardHeader className="gap-0.5">
        <p className="flex items-center gap-1 text-caption text-muted-foreground">
          <Workflow className="size-3.5" />
          {t("workflow.draft.label")}
        </p>
        <CardTitle className="truncate text-body">{row.draft.title}</CardTitle>
      </CardHeader>
      <CardContent className="min-w-0 space-y-2">
        <p className="truncate text-meta text-muted-foreground">
          {t("workflow.library.stats", {
            roles: row.draft.roles.length,
            steps: row.draft.steps.length,
          })}
          {" · "}
          {row.draft.roles.map((role) => role.agentId).join(" / ")}
        </p>
        {(row.hints?.tierIgnored.length ?? 0) > 0 ? (
          <Badge variant="outline" data-slot="workflow-draft-tier-ignored">
            {t("workflow.draft.tierIgnored", {
              roles: row.hints!.tierIgnored.join(" / "),
            })}
          </Badge>
        ) : null}
        <FlowChart
          graph={graph}
          label={t("flow.chart")}
          maxHeight={160}
          className="rounded-control bg-sunken"
        />
        <Input
          aria-label={t("workflow.draft.name")}
          value={name}
          maxLength={160}
          onChange={(event) => setName(event.target.value)}
        />
      </CardContent>
      <CardFooter className="justify-end gap-2">
        <Button
          variant="ghost"
          size="sm"
          disabled={busy}
          data-slot="workflow-draft-discard"
          onClick={() => discard.mutate()}
        >
          {t("workflow.draft.discard")}
        </Button>
        <Button
          size="sm"
          disabled={busy}
          data-slot="workflow-draft-save"
          onClick={() => save.mutate()}
        >
          {t("workflow.draft.save")}
        </Button>
      </CardFooter>
    </Card>
  );
}
