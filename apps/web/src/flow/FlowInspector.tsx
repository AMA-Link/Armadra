import * as React from "react";
import { Copy, X } from "lucide-react";

import { usePreferencesStore, useT } from "@/app/preferences-store";
import { cn } from "@/lib/cn";
import { formatDuration } from "@/lib/format";
import { AgentAvatar } from "@/ui/agent-avatar";
import { Badge } from "@/ui/badge";
import { Button } from "@/ui/button";
import { StatusPill } from "@/ui/status-pill";
import { User } from "lucide-react";
import { nodeTitle } from "./FlowNodeCard";
import type { FlowNode } from "./model";

function Section({
  title,
  children,
}: {
  title: string;
  children: React.ReactNode;
}) {
  return (
    <section data-slot="flow-inspector-section" className="min-w-0 space-y-1">
      <h3 className="text-caption font-medium text-muted-foreground">
        {title}
      </h3>
      <div className="min-w-0 space-y-1 text-meta">{children}</div>
    </section>
  );
}

function Row({ name, children }: { name: string; children: React.ReactNode }) {
  return (
    <div className="flex min-w-0 items-baseline gap-2">
      <span className="w-14 shrink-0 text-muted-foreground">{name}</span>
      <span className="min-w-0 flex-1 break-words">{children}</span>
    </div>
  );
}

/**
 * 检视面板（设计稿 §4.6）：选中节点后的详情。内容全部来自 `node.detail`，
 * 空字段整段不出现，没有占位文字。操作由使用方传处理函数，没传就不出现。
 */
export function FlowInspector({
  node,
  onClose,
  onOpenSession,
  onGate,
  onRetry,
  className,
  ref,
}: {
  node: FlowNode;
  onClose?: () => void;
  onOpenSession?: (node: FlowNode) => void;
  onGate?: (node: FlowNode) => void;
  onRetry?: (node: FlowNode) => void;
  className?: string;
  ref?: React.Ref<HTMLElement>;
}) {
  const t = useT();
  const locale = usePreferencesStore((state) => state.locale);
  const clock = (ms: number) =>
    new Intl.DateTimeFormat(locale, {
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    }).format(new Date(ms));
  const detail = node.detail ?? {};
  const title = nodeTitle(node, t);
  const human = node.actor !== null && "human" in node.actor;
  const actorLabel =
    node.actor === null
      ? null
      : "human" in node.actor
        ? null
        : node.actor.label;
  const model =
    detail.model?.current ??
    (node.actor && "model" in node.actor ? node.actor.model : undefined);
  const changes = detail.model?.changes ?? [];
  const showTime =
    node.startedAt !== undefined || node.endedAt !== undefined || node.round;
  const delivery = detail.delivery;
  const integration = detail.integration;
  const verdict = detail.verdict;

  return (
    <aside
      ref={ref}
      tabIndex={-1}
      aria-label={t("flow.inspector")}
      data-slot="flow-inspector"
      className={cn(
        "flex min-w-0 flex-col gap-3 rounded-card bg-card p-3 shadow-card outline-none",
        className,
      )}
    >
      <header className="flex min-w-0 items-center gap-2">
        {node.actor && "agentId" in node.actor ? (
          <AgentAvatar agentId={node.actor.agentId} size={20} />
        ) : human ? (
          <User className="size-4 shrink-0 text-muted-foreground" aria-hidden />
        ) : null}
        <h2 className="min-w-0 flex-1 truncate text-body font-medium">
          {title}
        </h2>
        <StatusPill
          tone={node.tone}
          label={t(node.statusKey, node.statusParams)}
        />
        {onClose ? (
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label={t("flow.close")}
            onClick={onClose}
          >
            <X />
          </Button>
        ) : null}
      </header>

      {node.badges.length > 0 ? (
        <div className="flex flex-wrap gap-1">
          {node.badges.map((badge) => (
            <Badge
              key={badge.key}
              variant="outline"
              size="sm"
              title={badge.hint}
            >
              {t(badge.key, { count: badge.count ?? 0 })}
            </Badge>
          ))}
        </div>
      ) : null}

      {actorLabel || human || detail.role || detail.permission ? (
        <Section title={t("flow.section.actor")}>
          {human ? <p>{t("flow.actor.you")}</p> : null}
          {actorLabel ? <p>{actorLabel}</p> : null}
          {detail.role ? (
            <Row name={t("flow.actor.role")}>{detail.role}</Row>
          ) : null}
          {detail.permission ? (
            <Row name={t("flow.actor.permission")}>{detail.permission}</Row>
          ) : null}
        </Section>
      ) : null}

      {model || changes.length > 0 ? (
        <Section title={t("flow.section.model")}>
          {model ? <p className="break-all">{model}</p> : null}
          {changes.map((change, index) => (
            <p key={index} className="break-all text-muted-foreground">
              {t("flow.model.change", { from: change.from, to: change.to })}
              {change.by ? ` · ${change.by}` : ""}
              {change.reason ? ` · ${change.reason}` : ""}
              {change.at !== undefined ? ` · ${clock(change.at)}` : ""}
            </p>
          ))}
        </Section>
      ) : null}

      {showTime ? (
        <Section title={t("flow.section.time")}>
          {node.startedAt !== undefined ? (
            <Row name={t("flow.time.started")}>{clock(node.startedAt)}</Row>
          ) : null}
          {node.endedAt !== undefined ? (
            <Row name={t("flow.time.ended")}>{clock(node.endedAt)}</Row>
          ) : null}
          {node.startedAt !== undefined && node.endedAt !== undefined ? (
            <Row name={t("flow.time.duration")}>
              {formatDuration(node.endedAt - node.startedAt)}
            </Row>
          ) : null}
          {node.round ? (
            <Row name={t("flow.time.round")}>{node.round + 1}</Row>
          ) : null}
        </Section>
      ) : null}

      {detail.prompt ? (
        <Section title={t("flow.section.prompt")}>
          <div className="relative">
            <pre className="max-h-40 min-w-0 overflow-auto rounded-control bg-sunken px-2 py-1 pr-8 font-mono text-caption whitespace-pre-wrap select-text">
              {detail.prompt}
            </pre>
            <Button
              variant="ghost"
              size="icon-xs"
              className="absolute top-1 right-1"
              aria-label={t("flow.action.copy")}
              onClick={() =>
                void navigator.clipboard?.writeText(detail.prompt!)
              }
            >
              <Copy />
            </Button>
          </div>
        </Section>
      ) : null}

      {detail.report ? (
        <Section title={t("flow.section.report")}>
          <p>{detail.report.summary}</p>
          {detail.report.at !== undefined ? (
            <p className="text-muted-foreground">{clock(detail.report.at)}</p>
          ) : null}
        </Section>
      ) : null}

      {delivery ? (
        <Section title={t("flow.section.delivery")}>
          {delivery.branch ? (
            <Row name={t("flow.delivery.branch")}>{delivery.branch}</Row>
          ) : null}
          {delivery.headOid ? (
            <Row name={t("flow.delivery.commit")}>
              <span className="font-mono">{delivery.headOid.slice(0, 7)}</span>
            </Row>
          ) : null}
          {delivery.checks.map((check) => (
            <Row key={check.name} name={t(`flow.check.${check.name}`)}>
              {t(`flow.check.${check.status}`)}
              {(check.detail ?? check.code)
                ? ` · ${check.detail ?? check.code}`
                : ""}
              {check.paths && check.paths.length > 0
                ? ` · ${check.paths.join(", ")}`
                : ""}
            </Row>
          ))}
          {delivery.warnings.map((warning, index) => (
            <p key={index} className="text-muted-foreground">
              {warning.detail ?? warning.code}
            </p>
          ))}
        </Section>
      ) : null}

      {integration ? (
        <Section title={t("flow.section.integration")}>
          <Row name={t("flow.integration.branch")}>
            {integration.branch}
            {integration.head ? ` @ ${integration.head.slice(0, 7)}` : ""}
          </Row>
          {integration.state ? (
            <p>
              {t(`flow.integration.state.${integration.state}`)}
              {integration.reason ? ` · ${integration.reason}` : ""}
            </p>
          ) : null}
          {integration.merged !== undefined &&
          integration.total !== undefined ? (
            <p>
              {t("flow.integration.merged", {
                merged: integration.merged,
                total: integration.total,
              })}
            </p>
          ) : null}
          {integration.check ? (
            <p>{t(`flow.integration.check.${integration.check}`)}</p>
          ) : null}
          {integration.waived ? <p>{t("flow.badge.waived")}</p> : null}
        </Section>
      ) : null}

      {verdict ? (
        <Section title={t("flow.section.verdict")}>
          <p>{t(verdict.pass ? "flow.verdict.pass" : "flow.verdict.fail")}</p>
          {verdict.issues.map((issue, index) => (
            <p key={index} className="text-muted-foreground">
              {issue.role ? `${issue.role} · ` : ""}
              {issue.text}
            </p>
          ))}
        </Section>
      ) : null}

      {detail.decision ? (
        <p className="text-meta text-muted-foreground">
          {t(`flow.decision.${detail.decision}`)}
          {detail.note ? ` · ${detail.note}` : ""}
        </p>
      ) : null}

      {detail.outputs && detail.outputs.length > 0 ? (
        <Section title={t("flow.section.outputs")}>
          {detail.outputs.map((output, index) => (
            <pre
              key={`${output.key}-${index}`}
              className="max-h-32 min-w-0 overflow-auto rounded-control bg-sunken px-2 py-1 font-sans text-caption whitespace-pre-wrap select-text"
            >
              {output.body}
            </pre>
          ))}
        </Section>
      ) : null}

      {(node.nodeId && onOpenSession) ||
      (node.actions?.gate && onGate) ||
      (node.actions?.retry && onRetry) ? (
        <div className="flex flex-wrap justify-end gap-2">
          {node.actions?.retry && onRetry ? (
            <Button size="sm" variant="outline" onClick={() => onRetry(node)}>
              {t("flow.action.retry")}
            </Button>
          ) : null}
          {node.actions?.gate && onGate ? (
            <Button size="sm" onClick={() => onGate(node)}>
              {t("flow.action.gate")}
            </Button>
          ) : null}
          {node.nodeId && onOpenSession ? (
            <Button
              size="sm"
              variant="outline"
              onClick={() => onOpenSession(node)}
            >
              {t("flow.action.openSession")}
            </Button>
          ) : null}
        </div>
      ) : null}
    </aside>
  );
}
