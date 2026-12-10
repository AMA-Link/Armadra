import { useMutation, useQueryClient } from "@tanstack/react-query";
import { toast } from "@/ui/toast";
import {
  ChevronRight,
  GitCompareArrows,
  List,
  ListChecks,
  Square,
  Workflow,
} from "lucide-react";
import type {
  WorkflowRunJson,
  WorkflowRunStepJson,
  WorkflowTemplateJson,
} from "@armadra/shared";

import { usePreferencesStore, useT } from "@/app/preferences-store";
import { useAgentStatusStore } from "@/agent/status-store";
import { gotoNode } from "@/sidebar/goto-node";
import { scoped } from "@/sources/scope";
import { FlowView } from "@/flow/FlowView";
import { workflowGraph } from "@/flow/from-workflow";
import type { FlowNode } from "@/flow/model";
import { ToggleGroup, ToggleGroupItem } from "@/ui/toggle-group";
import { cn } from "@/lib/cn";
import { Badge } from "@/ui/badge";
import { Button } from "@/ui/button";
import { Checkbox } from "@/ui/checkbox";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/ui/collapsible";
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle } from "@/ui/empty";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemGroup,
  ItemTitle,
} from "@/ui/item";
import { StatusPill } from "@/ui/status-pill";
import { workflowErrorKey, workflowsApi } from "./api";
import {
  finished,
  outputCount,
  paramSummary,
  runTone,
  stepTone,
  waitingGates,
} from "./model";
import { useWorkflowView, workflowKeys } from "./store";
import * as React from "react";

function clock(iso: string, locale: string): string {
  return new Intl.DateTimeFormat(locale, {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(iso));
}

/**
 * 运行记录（设计系统 §5.5）：时间 · 模板 · 参数摘要 · 状态 · 产出 · 对比。
 * 工作面板只有一栏宽，所以按手机的形态用 Item 列表；点一行展开看每一步的
 * 节点、产出（`post` 正文）与关卡答复。
 */
const STEP_REASONS: ReadonlySet<string> = new Set([
  "deliveryUnreported",
  "deliveryDeclined",
  "deliveryFailed",
  "integrateFailed",
  "anchorMissing",
]);

export function RunPanel({
  runs,
  templates = [],
  canAct = true,
}: {
  runs: readonly WorkflowRunJson[];
  /** 关卡的说明从模板里取（运行行上只有步骤 id）。 */
  templates?: readonly WorkflowTemplateJson[];
  canAct?: boolean;
}) {
  const t = useT();
  const compare = useWorkflowView((state) => state.compare);
  const toggleCompare = useWorkflowView((state) => state.toggleCompare);
  const setComparing = useWorkflowView((state) => state.setComparing);

  if (runs.length === 0) {
    return (
      <Empty data-slot="workflow-runs-empty">
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <ListChecks />
          </EmptyMedia>
          <EmptyTitle className="text-body font-normal text-muted-foreground">
            {t("workflow.runs.empty")}
          </EmptyTitle>
        </EmptyHeader>
      </Empty>
    );
  }

  return (
    <div className="min-w-0 space-y-2">
      <div className="flex min-w-0 items-center justify-end">
        <Button
          size="sm"
          variant="outline"
          data-slot="workflow-compare"
          disabled={compare.length !== 2}
          onClick={() => setComparing(true)}
        >
          <GitCompareArrows />
          {t("workflow.runs.compareSelected")}
        </Button>
      </div>
      <ItemGroup className="gap-1.5" data-slot="workflow-runs">
        {runs.map((run) => (
          <RunRow
            key={run.id}
            run={run}
            selected={compare.includes(run.id)}
            onToggleCompare={() => toggleCompare(run.id)}
            canAct={canAct}
            templates={templates}
          />
        ))}
      </ItemGroup>
    </div>
  );
}

function RunRow({
  run,
  selected,
  onToggleCompare,
  canAct,
  templates,
}: {
  run: WorkflowRunJson;
  selected: boolean;
  onToggleCompare: () => void;
  canAct: boolean;
  templates: readonly WorkflowTemplateJson[];
}) {
  const t = useT();
  const locale = usePreferencesStore((state) => state.locale);
  const expanded = useWorkflowView((state) => state.expanded === run.id);
  const expand = useWorkflowView((state) => state.expand);
  const openGate = useWorkflowView((state) => state.openGate);
  const client = useQueryClient();
  const stop = useMutation({
    mutationFn: () => workflowsApi.cancelRun(run.id),
    onSuccess: () => client.invalidateQueries({ queryKey: workflowKeys.all }),
    onError: (error) => toast.error(t(workflowErrorKey(error))),
  });
  const gate = waitingGates(run)[0];
  const mode = useWorkflowView((state) => state.runViews[run.id] ?? "list");
  const setRunView = useWorkflowView((state) => state.setRunView);
  const statuses = useAgentStatusStore((state) => state.statuses);
  const template = templates.find(
    (item) =>
      item.id === run.templateId && item.version === run.templateVersion,
  );
  const graph = React.useMemo(
    () =>
      template
        ? workflowGraph(template.template, run, {
            working: (nodeId) => statuses[scoped(nodeId)]?.state === "working",
          })
        : null,
    [template, run, statuses],
  );
  const openGateFor = (node: FlowNode) => {
    const step = run.steps.find((item) => item.stepId === node.id);
    if (!step) return;
    openGate({
      runId: run.id,
      stepId: step.stepId,
      label: gateLabel(run, step.stepId, templates),
      reason: step.kind === "collect" ? step.reason : null,
      issues: step.verdict?.issues ?? [],
    });
  };
  const params = paramSummary(run.params);
  const outputs = outputCount(run);

  return (
    <Collapsible
      open={expanded}
      onOpenChange={(open) => expand(open ? run.id : null)}
    >
      <Item
        variant="outline"
        size="xs"
        data-slot="workflow-run-row"
        data-run-id={run.id}
        data-status={run.status}
        className="min-w-0 flex-nowrap"
      >
        <Checkbox
          checked={selected}
          aria-label={t("workflow.runs.compare")}
          onCheckedChange={onToggleCompare}
        />
        <CollapsibleTrigger asChild>
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label={t("workflow.runs.details")}
            className="shrink-0"
          >
            <ChevronRight
              className={cn("transition-transform", expanded && "rotate-90")}
            />
          </Button>
        </CollapsibleTrigger>
        <ItemContent className="min-w-0 gap-0.5">
          <ItemTitle className="w-full min-w-0 text-meta">
            <span className="shrink-0 tabular-nums text-muted-foreground">
              {clock(run.startedAt, locale)}
            </span>
            <span className="min-w-0 truncate">{run.title}</span>
          </ItemTitle>
          {params || outputs > 0 ? (
            <p className="truncate text-caption text-muted-foreground">
              {[
                params,
                outputs > 0
                  ? t("workflow.runs.outputs", { count: outputs })
                  : "",
              ]
                .filter(Boolean)
                .join(" · ")}
            </p>
          ) : null}
        </ItemContent>
        <ItemActions className="shrink-0 gap-1">
          {gate && canAct ? (
            <Button
              size="xs"
              data-slot="workflow-gate-open"
              onClick={() =>
                openGate({
                  runId: run.id,
                  stepId: gate.stepId,
                  label: gateLabel(run, gate.stepId, templates),
                  reason: gate.kind === "collect" ? gate.reason : null,
                  issues: gate.verdict?.issues ?? [],
                })
              }
            >
              {t("workflow.runs.answer")}
            </Button>
          ) : null}
          <StatusPill
            tone={runTone(run.status)}
            label={t(`workflow.status.${run.status}`)}
          />
        </ItemActions>
      </Item>
      <CollapsibleContent>
        <div className="ml-6 min-w-0 space-y-1.5 border-l border-border py-2 pl-3">
          {run.reason ? (
            <p className="text-caption text-muted-foreground">
              {t("workflow.runs.reason", { reason: run.reason })}
            </p>
          ) : null}
          {graph ? (
            <ToggleGroup
              type="single"
              variant="outline"
              size="sm"
              value={mode}
              aria-label={t("flow.view")}
              onValueChange={(value) => {
                if (value === "list" || value === "graph") {
                  setRunView(run.id, value);
                }
              }}
            >
              <ToggleGroupItem value="list" aria-label={t("flow.view.list")}>
                <List />
              </ToggleGroupItem>
              <ToggleGroupItem value="graph" aria-label={t("flow.view.graph")}>
                <Workflow />
              </ToggleGroupItem>
            </ToggleGroup>
          ) : null}
          {graph && mode === "graph" ? (
            <FlowView
              graph={graph}
              label={t("flow.chart")}
              maxHeight={420}
              onOpenSession={(node) => {
                if (node.nodeId) gotoNode(run.boardId, node.nodeId);
              }}
              onGate={canAct ? openGateFor : undefined}
            />
          ) : (
            run.steps.map((step) => <StepLine key={step.stepId} step={step} />)
          )}
          {!finished(run) && canAct ? (
            <Button
              size="xs"
              variant="outline"
              disabled={stop.isPending}
              onClick={() => stop.mutate()}
            >
              <Square />
              {t("workflow.runs.stop")}
            </Button>
          ) : null}
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}

/**
 * 关卡的说明：模板还是起跑时那一版就从模板里取，改过了退回步骤 id（运行
 * 行不带模板快照）。
 */
export function gateLabel(
  run: WorkflowRunJson,
  stepId: string,
  templates: readonly WorkflowTemplateJson[],
): string {
  const template = templates.find(
    (item) =>
      item.id === run.templateId && item.version === run.templateVersion,
  );
  const step = template?.template.steps.find((item) => item.id === stepId);
  return step?.kind === "gate" ? step.label : stepId;
}

function StepLine({ step }: { step: WorkflowRunStepJson }) {
  const t = useT();
  return (
    <div
      data-slot="workflow-step"
      data-step-id={step.stepId}
      className="min-w-0 space-y-1"
    >
      <div className="flex min-w-0 items-center gap-1.5 text-meta">
        <Badge variant="outline" size="sm">
          {t(`workflow.kind.${step.kind}`)}
        </Badge>
        <span className="min-w-0 truncate font-medium">{step.stepId}</span>
        {step.role ? (
          <span className="min-w-0 truncate text-muted-foreground">
            {step.role}
          </span>
        ) : null}
        {step.round ? (
          <Badge variant="secondary" size="sm">
            {t("workflow.step.round", { round: step.round + 1 })}
          </Badge>
        ) : null}
        <span className="flex-1" />
        <StatusPill
          tone={stepTone(step.status)}
          label={t(`workflow.step.${step.status}`)}
        />
      </div>
      {step.decision ? (
        <p className="text-caption text-muted-foreground">
          {t(`workflow.decision.${step.decision}`)}
          {step.note ? ` · ${step.note}` : ""}
        </p>
      ) : null}
      {step.verdict ? (
        <div
          data-slot="workflow-step-verdict"
          className="space-y-0.5 text-caption text-muted-foreground"
        >
          <p>
            {t(
              step.verdict.pass
                ? "workflow.verdict.pass"
                : "workflow.verdict.fail",
            )}
          </p>
          {step.verdict.issues.map((issue, index) => (
            <p key={index}>
              {issue.role ? `${issue.role} · ` : ""}
              {issue.text}
            </p>
          ))}
        </div>
      ) : null}
      {step.reason && step.status !== "done" ? (
        <p className="text-caption text-muted-foreground">
          {STEP_REASONS.has(step.reason)
            ? t(`workflow.step.reason.${step.reason}`)
            : step.reason}
        </p>
      ) : null}
      {step.outputs.map((output) => (
        <pre
          key={`${output.key}-${output.at}`}
          className="max-h-32 min-w-0 overflow-auto rounded-control bg-sunken px-2 py-1 font-sans text-caption whitespace-pre-wrap select-text"
        >
          {output.body}
        </pre>
      ))}
    </div>
  );
}
