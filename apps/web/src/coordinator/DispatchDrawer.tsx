import { activeSourceId, unscoped } from "@/sources/scope";
import * as React from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ChevronRight,
  GitBranch,
  GitMerge,
  List,
  Replace,
  RotateCw,
  Workflow,
  X,
} from "lucide-react";

import { onWorkspaceConnection } from "@/api/events";
import { useT } from "@/app/preferences-store";
import { useAccess } from "@/app/use-access";
import { agentColorVar } from "@/agent/launch";
import type { AgentTree as AgentTreeModel } from "@/agent/agent-tree-model";
import { useDependencyStore } from "@/agent/dependency-store";
import { useAgentStatusStore } from "@/agent/status-store";
import { useAgentTree } from "@/agent/use-agent-tree";
import { requestCenterOnNode } from "@/canvas/flow/flow-context";
import type { FlowNode } from "@/flow/model";
import { cn } from "@/lib/cn";
import { formatDuration, formatRelativeTime } from "@/lib/format";
import { terminalHandle } from "@/nodes/terminal-registry";
import { useCompactLayout } from "@/platform/layout";
import { WorkPanelSheet } from "@/panels/WorkPanelSheet";
import { useCanvasStore } from "@/store/canvas-store";
import { AgentAvatar } from "@/ui/agent-avatar";
import { AgentTree } from "@/ui/agent-tree";
import { Alert, AlertAction, AlertTitle } from "@/ui/alert";
import { Badge } from "@/ui/badge";
import { Button } from "@/ui/button";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/ui/collapsible";
import { Empty, EmptyContent, EmptyHeader, EmptyTitle } from "@/ui/empty";
import { IconButton } from "@/ui/icon-button";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemGroup,
  ItemMedia,
  ItemTitle,
} from "@/ui/item";
import { Popover, PopoverContent, PopoverTrigger } from "@/ui/popover";
import { ScrollArea } from "@/ui/scroll-area";
import { SheetTitle } from "@/ui/sheet";
import { SkeletonList } from "@/ui/skeletons";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/ui/tabs";
import { ToggleGroup, ToggleGroupItem } from "@/ui/toggle-group";
import { StatusLine } from "@/ui/status-pill";
import { toast } from "@/ui/toast";
import { errorCode } from "@/api/client";
import {
  type NumberedReport,
  REPORTS_PAGE_SIZE,
  coordinatorApi,
  coordinatorKeys,
} from "./api";
import {
  type DispatchMember,
  type DispatchModel,
  type DeliveryState,
  type DispatchIntegration,
  type MemberDelivery,
  type MemberModelChange,
  buildDispatch,
  coordinatorsOf,
  nodeOfItem,
} from "./model";
import { DispatchFlow } from "./DispatchFlow";
import { type DispatchDependency, dispatchGraph, hasFlow } from "./flow";
import { IntakeTab } from "./IntakeTab";
import { SourcesTab } from "./SourcesTab";
import {
  type DispatchViewMode,
  closeDispatchDrawer,
  useDispatchTarget,
  useDispatchViewMode,
} from "./store";

/**
 * 协调者（ama）的分派抽屉（设计系统 §5.4）：右侧 `--drawer-w`，顶部缩略 Agent 树
 * （根 = ama）、ama 一行、成员一行一个（左侧 2px Agent 色、`StatusLine`：状态 ·
 * 耗时）、汇总便签「打开」、失败行「重试」（契约 §15.7：把任务提示词从 ama 再投一次）。
 *
 * 五态（§5.16）：空 → 一句 + 聚焦 ama；加载 → Skeleton；错误 → 行内
 * `Alert destructive` + 重试；权限 → 不能起 Agent 的人看到「只读」而不是
 * 「重试」；离线 → 顶部 `Alert`，整棵树置灰、按钮禁用。
 */

export interface DispatchViewProps {
  readonly model: DispatchModel;
  /** 成员之间的依赖（`agents.dependencies`）；流程图画成 `after` 边。 */
  readonly dependencies?: readonly DispatchDependency[];
  /** 顶部的缩略 Agent 树（`useAgentTree(ama)`）；没有下级时不传。 */
  readonly tree?: AgentTreeModel | null;
  readonly loading?: boolean;
  readonly error?: boolean;
  readonly offline?: boolean;
  /** 能不能重试（`agent:launch`）。 */
  readonly canRetry?: boolean;
  /** 正在重试的任务。 */
  readonly retrying?: string | null;
  /** 打开抽屉时还没读的回复所在的任务：这些行高亮（契约 §101）。 */
  readonly fresh?: ReadonlySet<string>;
  readonly onReload?: () => void;
  readonly onRetry?: (taskId: string) => void;
  readonly onOpen?: (nodeId: string) => void;
  readonly onFocusLead?: () => void;
}

const NO_TASKS: ReadonlySet<string> = new Set();
const NO_DEPENDENCIES: readonly DispatchDependency[] = [];

/** 列表 / 流程图：桌面记住上一次的选择，手机每次从列表开始（设计稿 §9 Q7）。 */
function useViewMode(): [DispatchViewMode, (mode: DispatchViewMode) => void] {
  const phone = useCompactLayout();
  const stored = useDispatchViewMode((state) => state.mode);
  const setStored = useDispatchViewMode((state) => state.setMode);
  const [local, setLocal] = React.useState<DispatchViewMode>("list");
  return phone ? [local, setLocal] : [stored, setStored];
}

/** 纯展示：真抽屉与展示页共用。 */
export function DispatchView({
  model,
  dependencies = NO_DEPENDENCIES,
  tree = null,
  loading = false,
  error = false,
  offline = false,
  canRetry = true,
  retrying = null,
  fresh = NO_TASKS,
  onReload,
  onRetry,
  onOpen,
  onFocusLead,
}: DispatchViewProps) {
  const t = useT();
  const empty =
    !loading && model.members.length === 0 && model.summaries.length === 0;
  const [mode, setMode] = useViewMode();
  const flowOn = hasFlow(model, dependencies);
  const graphOn = flowOn && mode === "graph";
  const graph = React.useMemo(
    () => (graphOn ? dispatchGraph(model, dependencies) : null),
    [graphOn, model, dependencies],
  );
  const expanded = React.useMemo(
    () =>
      graphOn
        ? dispatchGraph(model, dependencies, { expandHelpers: true })
        : null,
    [graphOn, model, dependencies],
  );
  const [selected, setSelected] = React.useState<string | null>(null);
  const retryNode = React.useCallback(
    (node: FlowNode) => {
      const member = model.members.find((item) => item.nodeId === node.id);
      if (member?.taskId) onRetry?.(member.taskId);
    },
    [model.members, onRetry],
  );

  return (
    <div
      data-slot="dispatch-view"
      className="flex min-w-0 flex-col gap-(--space-block) p-(--space-page)"
    >
      {offline ? (
        <Alert data-slot="dispatch-offline">
          <AlertTitle className="text-meta">
            {t("coordinator.offline")}
          </AlertTitle>
        </Alert>
      ) : null}
      {error ? (
        <Alert variant="destructive" data-slot="dispatch-error">
          <AlertTitle className="text-meta">
            {t("coordinator.error")}
          </AlertTitle>
          {onReload ? (
            <AlertAction>
              <Button size="xs" variant="outline" onClick={onReload}>
                {t("coordinator.reload")}
              </Button>
            </AlertAction>
          ) : null}
        </Alert>
      ) : null}

      {tree ? (
        <div
          data-slot="dispatch-agent-tree"
          className={cn(offline && "opacity-50")}
        >
          <AgentTree tree={tree} size="md" />
        </div>
      ) : null}

      <div
        data-slot="dispatch-tree"
        data-offline={offline ? "true" : undefined}
        aria-disabled={offline || undefined}
        className={cn("flex min-w-0 flex-col gap-1", offline && "opacity-50")}
      >
        {model.lead ? (
          <Item size="xs" className="px-2" data-slot="dispatch-lead">
            <ItemMedia>
              <AgentAvatar agentId={model.lead.agentId || "ama"} size={20} />
            </ItemMedia>
            <ItemContent className="min-w-0">
              <ItemTitle className="w-full min-w-0">
                <span className="truncate">{model.lead.title}</span>
              </ItemTitle>
              {model.lead.status ? (
                <StatusLine
                  tone={model.lead.status.tone}
                  label={t(model.lead.status.label)}
                  spinning={model.lead.status.tone === "working"}
                />
              ) : null}
            </ItemContent>
          </Item>
        ) : null}

        {loading ? (
          <div className="pl-3" data-slot="dispatch-loading">
            <SkeletonList rows={3} size="tall" label={t("state.loading")} />
          </div>
        ) : empty && !error ? (
          <Empty className="border-0 p-6" data-slot="dispatch-empty">
            <EmptyHeader>
              <EmptyTitle className="text-body font-normal text-muted-foreground">
                {t("coordinator.empty")}
              </EmptyTitle>
            </EmptyHeader>
            {onFocusLead ? (
              <EmptyContent>
                <Button size="sm" disabled={offline} onClick={onFocusLead}>
                  {t("coordinator.empty.focus")}
                </Button>
              </EmptyContent>
            ) : null}
          </Empty>
        ) : (
          <>
            {flowOn ? (
              <div
                className="flex min-w-0 flex-col gap-1 pl-3"
                data-slot="dispatch-view-switch"
              >
                <ToggleGroup
                  type="single"
                  variant="outline"
                  size="sm"
                  value={mode}
                  aria-label={t("flow.view")}
                  className="self-start"
                  onValueChange={(value) => {
                    if (value === "list" || value === "graph") setMode(value);
                  }}
                >
                  <ToggleGroupItem
                    value="list"
                    aria-label={t("flow.view.list")}
                  >
                    <List />
                  </ToggleGroupItem>
                  <ToggleGroupItem
                    value="graph"
                    aria-label={t("flow.view.graph")}
                  >
                    <Workflow />
                  </ToggleGroupItem>
                </ToggleGroup>
                {graph && expanded ? (
                  <DispatchFlow
                    graph={graph}
                    expanded={expanded}
                    selectedId={selected}
                    onSelect={setSelected}
                    {...(onOpen ? { onOpen } : {})}
                    {...(canRetry && onRetry ? { onRetry: retryNode } : {})}
                  />
                ) : null}
              </div>
            ) : null}
            <ItemGroup className="gap-1 pl-3" data-slot="dispatch-members">
              {model.integrations.map((integration) => (
                <IntegrationRow key={integration.runId} run={integration} />
              ))}
              {model.members.map((member) => (
                <MemberRow
                  key={member.nodeId}
                  member={member}
                  offline={offline}
                  canRetry={canRetry}
                  retrying={retrying === member.taskId}
                  fresh={member.taskId !== null && fresh.has(member.taskId)}
                  selected={selected === member.nodeId}
                  onSelect={setSelected}
                  {...(onRetry ? { onRetry } : {})}
                  {...(onOpen ? { onOpen } : {})}
                />
              ))}
              {model.summaries.map((summary) => (
                <Item
                  key={summary.nodeId}
                  size="xs"
                  variant="muted"
                  className="px-2"
                  data-slot="dispatch-summary"
                >
                  <ItemContent className="min-w-0">
                    <ItemTitle className="w-full min-w-0 font-normal">
                      <span className="truncate">
                        {t("coordinator.summary", {
                          title: summary.title || t("coordinator.untitled"),
                        })}
                      </span>
                    </ItemTitle>
                  </ItemContent>
                  <ItemActions>
                    <Button
                      size="xs"
                      variant="ghost"
                      disabled={offline}
                      onClick={() => onOpen?.(summary.nodeId)}
                    >
                      {t("coordinator.open")}
                    </Button>
                  </ItemActions>
                </Item>
              ))}
            </ItemGroup>
          </>
        )}
      </div>
    </div>
  );
}

function MemberRow({
  member,
  offline,
  canRetry,
  retrying,
  fresh,
  selected,
  onSelect,
  onRetry,
  onOpen,
}: {
  member: DispatchMember;
  /** 流程图里选中了这一行对应的节点：滚到、高亮、展开可展开的部分。 */
  selected: boolean;
  onSelect: (nodeId: string) => void;
  /** 打开抽屉时还没读的回复：这一行高亮，直到抽屉关上。 */
  fresh: boolean;
  offline: boolean;
  canRetry: boolean;
  retrying: boolean;
  onRetry?: (taskId: string) => void;
  onOpen?: (nodeId: string) => void;
}) {
  const t = useT();
  const failed = member.status.tone === "failed";
  const row = React.useRef<HTMLDivElement>(null);
  React.useEffect(() => {
    if (selected) row.current?.scrollIntoView?.({ block: "nearest" });
  }, [selected]);
  const select = () => onSelect(member.nodeId);
  return (
    <Item
      ref={row}
      onClick={select}
      size="xs"
      className={cn(
        "rounded-none border-0 border-l-2 px-2",
        member.helperOf !== undefined && "ml-4",
        (fresh || selected) && "bg-accent",
      )}
      style={{ borderLeftColor: agentColorVar(member.agentId) }}
      data-slot="dispatch-member"
      data-node-id={member.nodeId}
      data-helper-of={member.helperOf}
      data-tone={member.status.tone}
      data-fresh={fresh ? "true" : undefined}
      data-selected={selected ? "true" : undefined}
    >
      <ItemMedia>
        <AgentAvatar agentId={member.agentId || "custom:"} size={20} />
      </ItemMedia>
      <ItemContent className="min-w-0">
        <ItemTitle className="w-full min-w-0">
          <Button
            variant="link"
            className="h-auto min-w-0 justify-start p-0 text-foreground"
            disabled={offline}
            onClick={() => onOpen?.(member.nodeId)}
          >
            <span className="truncate">
              {member.title || t("coordinator.untitled")}
            </span>
          </Button>
          {member.modelChanges.length > 0 ? (
            <ModelChanges changes={member.modelChanges} />
          ) : null}
        </ItemTitle>
        <StatusLine
          tone={member.status.tone}
          label={t(member.status.label)}
          detail={
            member.elapsedMs !== null
              ? formatDuration(member.elapsedMs)
              : undefined
          }
          spinning={member.status.tone === "working"}
        />
        {member.attention !== "other" ? (
          <AttentionLine
            member={member}
            selected={selected}
            onExpand={select}
          />
        ) : null}
        {member.pulls.length > 0 ? (
          <div className="flex flex-wrap gap-x-2" data-slot="dispatch-pulls">
            {member.pulls.map((pull) =>
              /^https?:\/\//i.test(pull.url) ? (
                <Button
                  key={`${pull.repo}#${pull.number}`}
                  asChild
                  variant="link"
                  size="xs"
                  className="h-auto p-0"
                >
                  <a
                    href={pull.url}
                    target="_blank"
                    rel="noreferrer noopener"
                    aria-label={t("coordinator.pull", { number: pull.number })}
                    data-own={pull.own ? "true" : undefined}
                  >
                    #{pull.number}
                  </a>
                </Button>
              ) : (
                <span
                  key={`${pull.repo}#${pull.number}`}
                  className="text-meta text-muted-foreground"
                >
                  #{pull.number}
                </span>
              ),
            )}
          </div>
        ) : null}
        {member.delivery !== null ? (
          <DeliveryLine
            delivery={member.delivery}
            selected={selected}
            onExpand={select}
          />
        ) : null}
        {member.reply !== null ? (
          <ItemDescription
            data-slot="dispatch-reply"
            data-purpose={member.reply.purpose}
          >
            {member.reply.text}
          </ItemDescription>
        ) : null}
      </ItemContent>
      {member.blockReason !== undefined ? (
        <Badge
          variant="outline"
          size="sm"
          data-slot="dispatch-limit"
          data-reason={member.blockReason}
        >
          {t(`agent.limit.${member.blockReason}`)}
        </Badge>
      ) : null}
      {member.stalled !== undefined ? (
        <Badge
          variant="outline"
          size="sm"
          data-slot="dispatch-stalled"
          data-stalled={member.stalled}
        >
          {t(`agent.stall.${member.stalled}`)}
        </Badge>
      ) : null}
      {failed && member.taskId !== null && member.retryable ? (
        <ItemActions>
          {canRetry ? (
            <Button
              size="xs"
              variant="outline"
              disabled={offline}
              loading={retrying}
              data-slot="dispatch-retry"
              onClick={() => onRetry?.(member.taskId as string)}
            >
              {t("coordinator.retry")}
            </Button>
          ) : (
            <Badge variant="outline">{t("coordinator.readOnly")}</Badge>
          )}
        </ItemActions>
      ) : null}
    </Item>
  );
}

/** 注意事项的类与来源编号；点编号展开那一条报告（交回没有正文，只显示编号）。 */
function AttentionLine({
  member,
  selected,
  onExpand,
}: {
  member: DispatchMember;
  selected: boolean;
  onExpand: () => void;
}) {
  const t = useT();
  const [open, setOpen] = React.useState(false);
  React.useEffect(() => {
    if (selected) setOpen(true);
  }, [selected]);
  const { sourceRef, report, question } = member;
  /** 来源编号指向的最近一条报告的 `n`；更早的报告从它往前数。 */
  const latest = reportNumber(sourceRef);
  const text =
    sourceRef !== null && sourceRef.includes(":r")
      ? [report?.summary, question].filter(Boolean).join(" · ")
      : "";
  return (
    <Collapsible
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) onExpand();
      }}
      data-slot="dispatch-attention"
      data-attention={member.attention}
    >
      <div className="flex flex-wrap items-center gap-1">
        <Badge
          variant="secondary"
          size="sm"
          data-slot="dispatch-attention-class"
        >
          {t(`coordinator.attention.${member.attention}`)}
        </Badge>
        {sourceRef !== null ? (
          text !== "" ? (
            <CollapsibleTrigger asChild>
              <Button
                variant="link"
                size="xs"
                className="h-auto p-0 text-meta"
                aria-label={t("coordinator.attention.source", {
                  ref: `#${sourceRef}`,
                })}
                data-slot="dispatch-attention-ref"
              >
                #{sourceRef}
              </Button>
            </CollapsibleTrigger>
          ) : (
            <span
              className="text-meta text-muted-foreground"
              data-slot="dispatch-attention-ref"
            >
              #{sourceRef}
            </span>
          )
        ) : null}
      </div>
      {text !== "" ? (
        <CollapsibleContent>
          <p
            className="mt-1 min-w-0 break-words text-meta text-muted-foreground"
            data-slot="dispatch-attention-text"
          >
            {text}
          </p>
          {member.taskId !== null && latest !== null && latest > 1 ? (
            <OlderReports taskId={member.taskId} latest={latest} />
          ) : null}
        </CollapsibleContent>
      ) : null}
    </Collapsible>
  );
}

/** `<工作项>:r<n>` → `n`；交回等别的编号为 `null`。 */
function reportNumber(ref: string | null): number | null {
  const found = ref === null ? null : /:r(\d+)$/.exec(ref);
  return found === null ? null : Number(found[1]);
}

/** 成员行标题后的「换过模型」：当前模型名，点开逐条看旧 → 新、谁换的、原因、时间。 */
function ModelChanges({ changes }: { changes: readonly MemberModelChange[] }) {
  const t = useT();
  const current = changes.at(-1)?.to ?? "";
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button
          variant="ghost"
          size="xs"
          className="h-auto shrink-0 rounded-pill p-0 hover:bg-transparent"
          aria-label={t("coordinator.model.changed", { model: current })}
          data-slot="dispatch-model-trigger"
        >
          <Badge variant="outline" size="sm" data-slot="dispatch-model">
            <Replace aria-hidden />
            <span className="max-w-32 truncate">{current}</span>
          </Badge>
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" data-slot="dispatch-model-changes">
        <ol className="flex min-w-0 flex-col gap-2">
          {changes.map((change, index) => (
            <li
              key={`${change.at}:${index}`}
              className="flex min-w-0 flex-col gap-0.5 text-meta"
              data-slot="dispatch-model-change"
            >
              <span className="min-w-0 break-words font-mono">
                {change.from ?? t("coordinator.model.default")}
                {" → "}
                <span className="text-foreground">{change.to}</span>
              </span>
              <span className="text-muted-foreground">
                {change.by ?? t("coordinator.model.you")}
                {" · "}
                {formatRelativeTime(change.at)}
              </span>
              {change.reason !== null && change.reason !== "" ? (
                <span className="min-w-0 break-words text-muted-foreground">
                  {change.reason}
                </span>
              ) : null}
            </li>
          ))}
        </ol>
      </PopoverContent>
    </Popover>
  );
}

/**
 * 最近一条报告下方的「更早」：每点一次按编号往前取 10 条（契约 §146）。旧 core
 * 没有这条 procedure（`not_found`）就收起按钮。
 */
function OlderReports({ taskId, latest }: { taskId: string; latest: number }) {
  const t = useT();
  const [items, setItems] = React.useState<readonly NumberedReport[]>([]);
  const [more, setMore] = React.useState(true);
  const [loading, setLoading] = React.useState(false);
  const [failed, setFailed] = React.useState(false);
  const before = items.at(-1)?.n ?? latest;
  const load = React.useCallback(async () => {
    setLoading(true);
    setFailed(false);
    try {
      const page = await coordinatorApi.reports(taskId, {
        before,
        limit: REPORTS_PAGE_SIZE,
      });
      setItems((current) => [...current, ...page.reports]);
      setMore(page.hasMore);
    } catch (error) {
      if (errorCode(error) === "not_found") setMore(false);
      else setFailed(true);
    } finally {
      setLoading(false);
    }
  }, [taskId, before]);
  return (
    <div
      className="mt-1 flex min-w-0 flex-col gap-1"
      data-slot="dispatch-older-reports"
    >
      {items.length > 0 ? (
        <ul className="flex min-w-0 flex-col gap-1">
          {items.map((report) => (
            <OlderReport key={report.n} report={report} />
          ))}
        </ul>
      ) : null}
      {failed ? (
        <span className="text-meta text-destructive" role="status">
          {t("coordinator.reports.failed")}
        </span>
      ) : null}
      {more ? (
        <Button
          variant="link"
          size="xs"
          className="h-auto w-fit p-0 text-meta"
          loading={loading}
          data-slot="dispatch-older-reports-more"
          onClick={() => void load()}
        >
          {t("coordinator.reports.older")}
        </Button>
      ) : null}
    </div>
  );
}

/** 一条旧报告：编号（可选中复制）、状态胶囊、时间；点状态与时间展开摘要。 */
function OlderReport({ report }: { report: NumberedReport }) {
  const t = useT();
  const [open, setOpen] = React.useState(false);
  return (
    <li data-slot="dispatch-older-report" data-n={report.n}>
      <Collapsible open={open} onOpenChange={setOpen}>
        <div className="flex min-w-0 flex-wrap items-center gap-1">
          <span
            className="min-w-0 select-text break-all font-mono text-meta text-muted-foreground"
            data-slot="dispatch-older-report-ref"
          >
            #{report.ref}
          </span>
          <CollapsibleTrigger asChild>
            <Button
              variant="ghost"
              size="xs"
              className="h-auto gap-1 rounded-pill p-0 hover:bg-transparent"
              aria-label={t("coordinator.reports.open", {
                ref: `#${report.ref}`,
              })}
            >
              <Badge variant="secondary" size="sm" data-state={report.state}>
                {t(`coordinator.reports.state.${report.state}`)}
              </Badge>
              <span className="text-meta font-normal text-muted-foreground">
                {formatRelativeTime(report.at)}
              </span>
            </Button>
          </CollapsibleTrigger>
        </div>
        <CollapsibleContent>
          <p
            className="mt-1 min-w-0 break-words text-meta text-muted-foreground"
            data-slot="dispatch-older-report-text"
          >
            {report.summary}
          </p>
        </CollapsibleContent>
      </Collapsible>
    </li>
  );
}

/** 汇合状态 → 徽标变体。 */
const INTEGRATION_VARIANT = {
  pending: "outline",
  merged: "success",
  conflicted: "destructive",
  skipped: "outline",
} as const;

/** 一次运行的汇合摘要：集成分支 @ 短 oid、已合 n / m、检查结果（契约 §138）。 */
function IntegrationRow({ run }: { run: DispatchIntegration }) {
  const t = useT();
  return (
    <Item
      size="xs"
      variant="muted"
      className="px-2"
      data-slot="dispatch-integration"
      data-status={run.status}
    >
      <ItemMedia>
        <GitMerge aria-hidden className="size-4 text-muted-foreground" />
      </ItemMedia>
      <ItemContent className="min-w-0">
        <ItemTitle className="w-full min-w-0 font-normal">
          <span className="truncate font-mono">
            {run.branch} @ {run.head}
          </span>
        </ItemTitle>
        <div className="flex flex-wrap items-center gap-1">
          <Badge
            variant={run.status === "conflicted" ? "destructive" : "secondary"}
            size="sm"
            data-slot="dispatch-integration-progress"
          >
            {t("coordinator.integration.progress", {
              merged: run.merged,
              total: run.total,
            })}
          </Badge>
          {run.check !== null ? (
            <Badge
              variant={run.check === "passed" ? "success" : "destructive"}
              size="sm"
              data-slot="dispatch-integration-check"
              data-check={run.check}
            >
              {t(`coordinator.integration.check.${run.check}`)}
            </Badge>
          ) : null}
        </div>
      </ItemContent>
    </Item>
  );
}

/** 校验状态 → 徽标变体。 */
const DELIVERY_VARIANT = {
  passed: "success",
  rejected: "destructive",
  declared: "warn",
  unverified: "outline",
  reminded: "warn",
  unreported: "destructive",
} as const satisfies Record<
  DeliveryState,
  "success" | "destructive" | "warn" | "outline"
>;

function integrationReason(t: ReturnType<typeof useT>, code: string): string {
  const key = `coordinator.integration.code.${code}`;
  const text = t(key);
  return text === key ? code : text;
}

/** 没有对应文案的码原样显示。 */
function codeLabel(t: ReturnType<typeof useT>, code: string): string {
  const key = `coordinator.delivery.code.${code}`;
  const text = t(key);
  return text === key ? code : text;
}

/** 成员行下的一排徽标：分支、交付校验、警告数；有逐项结果时可展开。 */
function DeliveryLine({
  delivery,
  selected,
  onExpand,
}: {
  delivery: MemberDelivery;
  selected: boolean;
  onExpand: () => void;
}) {
  const t = useT();
  const [open, setOpen] = React.useState(false);
  React.useEffect(() => {
    if (selected) setOpen(true);
  }, [selected]);
  const { branch, state, checks, warnings } = delivery;
  const expandable = checks.length > 0 || warnings.length > 0;
  const integration = delivery.integration;
  const badges = (
    <>
      {integration !== null && integration.state !== "pending" ? (
        <Badge
          variant={INTEGRATION_VARIANT[integration.state]}
          size="sm"
          data-slot="dispatch-integration-state"
          data-state={integration.state}
        >
          {t(`coordinator.integration.${integration.state}`)}
          {integration.reason !== undefined
            ? ` · ${integrationReason(t, integration.reason)}`
            : ""}
        </Badge>
      ) : null}
      {state !== null ? (
        <Badge
          variant={DELIVERY_VARIANT[state]}
          size="sm"
          data-slot="dispatch-delivery"
          data-state={state}
          title={
            state === "reminded" && delivery.remindedAt !== null
              ? t("coordinator.delivery.remindedAt", {
                  time: formatRelativeTime(delivery.remindedAt),
                })
              : undefined
          }
        >
          {t(`coordinator.delivery.${state}`, {
            count: Math.max(1, delivery.attempts),
          })}
        </Badge>
      ) : null}
      {warnings.length > 0 ? (
        <Badge variant="warn" size="sm" data-slot="dispatch-warnings">
          {t("coordinator.delivery.warnings", { count: warnings.length })}
        </Badge>
      ) : null}
    </>
  );
  return (
    <Collapsible
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) onExpand();
      }}
      data-slot="dispatch-delivery-line"
    >
      <div className="flex flex-wrap items-center gap-1">
        {branch !== null ? (
          <Badge variant="secondary" size="sm" data-slot="dispatch-branch">
            <GitBranch aria-hidden />
            <span className="max-w-40 truncate">{branch}</span>
          </Badge>
        ) : null}
        {expandable ? (
          <CollapsibleTrigger asChild>
            <Button
              variant="ghost"
              size="xs"
              className="h-auto gap-1 rounded-pill p-0 hover:bg-transparent"
              aria-label={t("coordinator.delivery.details")}
              data-slot="dispatch-delivery-toggle"
            >
              {badges}
              <ChevronRight
                aria-hidden
                className={cn(
                  "size-3 text-muted-foreground transition-transform",
                  open && "rotate-90",
                )}
              />
            </Button>
          </CollapsibleTrigger>
        ) : (
          badges
        )}
      </div>
      {expandable ? (
        <CollapsibleContent>
          <ul
            className="mt-1 flex min-w-0 flex-col gap-0.5 text-meta text-muted-foreground"
            data-slot="dispatch-delivery-details"
          >
            {checks.map((check) => (
              <li
                key={check.name}
                className="min-w-0"
                data-slot="dispatch-delivery-check"
                data-status={check.status}
              >
                <span className="text-foreground">
                  {t(`coordinator.delivery.check.${check.name}`)}
                </span>{" "}
                {t(`coordinator.delivery.status.${check.status}`)}
                {check.code !== undefined
                  ? ` · ${codeLabel(t, check.code)}`
                  : ""}
                <PathList paths={check.paths} />
              </li>
            ))}
            {warnings.map((warning, index) => (
              <li
                key={`${warning.code}:${index}`}
                className="min-w-0"
                data-slot="dispatch-delivery-warning"
              >
                <span className="text-warn-text">
                  {codeLabel(t, warning.code)}
                </span>
                <PathList paths={warning.paths} />
              </li>
            ))}
          </ul>
        </CollapsibleContent>
      ) : null}
    </Collapsible>
  );
}

function PathList({ paths }: { paths: readonly string[] | undefined }) {
  if (paths === undefined || paths.length === 0) return null;
  return (
    <ul className="pl-3">
      {paths.map((path) => (
        <li key={path} className="truncate font-mono">
          {path}
        </li>
      ))}
    </ul>
  );
}

/* ------------------------------- 真抽屉 ------------------------------- */

/**
 * 运行中的行多久重算一次耗时。任务行本身不轮询：`workflow.task` 帧到达时重读
 * （契约 §15.4、§15.7，订阅在 `workflow/store.ts::useWorkflowEvents`）。
 */
const ELAPSED_TICK_MS = 15_000;

/** 有运行中的行时每隔一会儿给一个新的「此刻」，耗时跟着走。 */
function useTick(active: boolean): number {
  const [now, setNow] = React.useState(() => Date.now());
  React.useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), ELAPSED_TICK_MS);
    return () => window.clearInterval(timer);
  }, [active]);
  return now;
}

function useWorkspaceOnline(workspaceId: string | null): boolean {
  const [online, setOnline] = React.useState(true);
  React.useEffect(() => {
    if (!workspaceId) return;
    setOnline(true);
    return onWorkspaceConnection((id, next, from) => {
      if (id === workspaceId && from === activeSourceId()) setOnline(next);
    });
  }, [workspaceId]);
  return online;
}

/** 选中、居中，终端就把键盘焦点交给它。 */
function revealNode(nodeId: string, focusInput = false): void {
  useCanvasStore.getState().selectNodes([nodeId]);
  requestCenterOnNode(nodeId);
  if (focusInput) terminalHandle(nodeId)?.focus();
}

const NO_LAUNCHES: Readonly<Record<string, never>> = {};

type DrawerTab = "members" | "sources" | "intake";

export function DispatchDrawer() {
  const t = useT();
  const mode = useCanvasStore((state) => state.panels.dispatch);
  const boardId = useCanvasStore((state) => state.boardId);
  const workspaceId = useCanvasStore((state) => state.workspace?.id ?? null);
  const document = useCanvasStore((state) => state.document);
  const coordinatorId = useDispatchTarget((state) => state.nodeId);
  const statuses = useAgentStatusStore((state) => state.statuses);
  const tree = useAgentTree(coordinatorId);
  const access = useAccess();
  const online = useWorkspaceOnline(workspaceId);
  const client = useQueryClient();
  const open = mode === "drawer";
  const canEdit = access.can("agent:launch", workspaceId ?? "");
  const [tab, setTab] = React.useState<DrawerTab>("members");

  // 成员之间的依赖：与节点头「等待 X」同一份读数（`agent/dependency-store.ts`）。
  const launches = useDependencyStore((state) =>
    state.workspaceId === workspaceId && state.sourceId === activeSourceId()
      ? state.launches
      : NO_LAUNCHES,
  );
  React.useEffect(() => {
    if (open && workspaceId) {
      void useDependencyStore.getState().refresh(workspaceId);
    }
  }, [open, workspaceId]);
  const dependencies = React.useMemo(
    () => Object.values(launches).flatMap((launch) => launch.dependencies),
    [launches],
  );

  const tasks = useQuery({
    queryKey: coordinatorKeys.tasks(boardId ?? ""),
    queryFn: () => coordinatorApi.tasks(boardId as string),
    enabled: open && Boolean(boardId),
    retry: false,
  });
  const integrations = useQuery({
    queryKey: coordinatorKeys.integrations(boardId ?? ""),
    queryFn: () => coordinatorApi.integrations(boardId as string),
    enabled: open && Boolean(boardId),
    retry: false,
  });

  // 断线期间的帧收不到：重新连上就重读一次。
  const refetch = tasks.refetch;
  const wasOnline = React.useRef(online);
  React.useEffect(() => {
    if (open && online && !wasOnline.current) void refetch();
    wasOnline.current = online;
  }, [open, online, refetch]);

  // 耗时跟着走：运行中的那几行每秒一跳太吵，十几秒一跳就够。
  const running =
    open && (tasks.data ?? []).some((task) => task.status === "running");
  const tick = useTick(running);
  const now = Math.max(tick, tasks.dataUpdatedAt || 0) || Date.now();
  const model = React.useMemo(() => {
    const states: Record<string, (typeof statuses)[string]["state"]> = {};
    const stalled: Record<string, (typeof statuses)[string]["stalled"]> = {};
    const limits: Record<string, (typeof statuses)[string]["blockReason"]> = {};
    // 只取当前源的那些，键还原成节点 id。
    const here = activeSourceId();
    for (const [key, status] of Object.entries(statuses)) {
      const { sourceId, id } = unscoped(key);
      if (sourceId === here) {
        states[id] = status.state;
        stalled[id] = status.stalled;
        limits[id] =
          status.state === "blocked" ? status.blockReason : undefined;
      }
    }
    return buildDispatch({
      coordinatorId,
      nodes: document?.nodes ?? [],
      edges: document?.edges ?? [],
      tasks: tasks.data ?? [],
      integrations: integrations.data ?? [],
      states,
      stalled,
      limits,
      now,
    });
  }, [coordinatorId, document, tasks.data, integrations.data, statuses, now]);

  // 打开抽屉就标已读（契约 §101.2）；这一次打开时还没读的那几行高亮到关上。
  const [fresh, setFresh] = React.useState<ReadonlySet<string>>(new Set());
  const markRead = useMutation({
    mutationFn: (board: string) => coordinatorApi.readReplies(board),
    onSuccess: () =>
      void client.invalidateQueries({
        queryKey: coordinatorKeys.tasks(boardId ?? ""),
      }),
  });
  const markReadNow = markRead.mutate;
  React.useEffect(() => {
    if (!open) {
      setFresh((previous) => (previous.size === 0 ? previous : new Set()));
      return;
    }
    const unread = (tasks.data ?? []).filter(
      (task) =>
        task.coordinatorNodeId === coordinatorId &&
        task.reply !== null &&
        !task.reply.read,
    );
    if (unread.length === 0 || !boardId) return;
    setFresh(
      (previous) => new Set([...previous, ...unread.map((t) => t.taskId)]),
    );
    markReadNow(boardId);
  }, [open, tasks.data, coordinatorId, boardId, markReadNow]);

  const retry = useMutation({
    mutationFn: (taskId: string) => coordinatorApi.retry(taskId),
    onSuccess: () =>
      void client.invalidateQueries({
        queryKey: coordinatorKeys.tasks(boardId ?? ""),
      }),
    onError: () => toast.error(t("coordinator.retryFailed")),
  });

  return (
    <WorkPanelSheet panel="dispatch" open={open} onClose={closeDispatchDrawer}>
      <div className="flex h-(--row-h-table) shrink-0 items-center gap-1 border-b border-border px-3">
        <SheetTitle className="flex-1 truncate text-body font-semibold">
          {t("coordinator.title")}
        </SheetTitle>
        <IconButton
          label={t("coordinator.reload")}
          onClick={() => {
            void tasks.refetch();
            if (boardId) {
              for (const queryKey of [
                coordinatorKeys.sources(boardId),
                coordinatorKeys.intakeAll(boardId),
              ]) {
                void client.invalidateQueries({ queryKey });
              }
            }
          }}
        >
          <RotateCw />
        </IconButton>
        <IconButton
          label={t("coordinator.close")}
          onClick={closeDispatchDrawer}
        >
          <X />
        </IconButton>
      </div>
      <Tabs
        value={tab}
        onValueChange={(next) => setTab(next as DrawerTab)}
        className="min-h-0 flex-1 gap-0"
      >
        <TabsList variant="line" className="mx-3 mt-2 shrink-0">
          <TabsTrigger value="members">
            {t("coordinator.tab.members")}
          </TabsTrigger>
          <TabsTrigger value="sources">
            {t("coordinator.tab.sources")}
          </TabsTrigger>
          <TabsTrigger value="intake">
            {t("coordinator.tab.intake")}
          </TabsTrigger>
        </TabsList>
        <ScrollArea className="min-h-0 flex-1">
          <TabsContent value="members">
            <DispatchView
              model={model}
              dependencies={dependencies}
              tree={tree}
              loading={tasks.isPending && tasks.fetchStatus !== "idle"}
              error={tasks.isError}
              offline={!online}
              canRetry={canEdit}
              retrying={retry.isPending ? (retry.variables ?? null) : null}
              fresh={fresh}
              onReload={() => void tasks.refetch()}
              onRetry={(taskId) => retry.mutate(taskId)}
              onOpen={(nodeId) => revealNode(nodeId)}
              onFocusLead={() => {
                if (coordinatorId) revealNode(coordinatorId, true);
              }}
            />
          </TabsContent>
          <TabsContent value="sources">
            {boardId ? (
              <SourcesTab
                boardId={boardId}
                coordinators={coordinatorsOf(document?.nodes ?? [])}
                defaultCoordinator={coordinatorId}
                offline={!online}
                canEdit={canEdit}
                active={open && tab === "sources"}
              />
            ) : null}
          </TabsContent>
          <TabsContent value="intake">
            {boardId ? (
              <IntakeTab
                boardId={boardId}
                offline={!online}
                canEdit={canEdit}
                active={open && tab === "intake"}
                nodeOf={(itemId) => nodeOfItem(tasks.data ?? [], itemId)}
                onOpenNode={(nodeId) => revealNode(nodeId)}
              />
            ) : null}
          </TabsContent>
        </ScrollArea>
      </Tabs>
    </WorkPanelSheet>
  );
}
