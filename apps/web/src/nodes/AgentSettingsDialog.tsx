/**
 * 终端节点的 Agent 设置（设计 `agent-delivery.md` §10「节点设置」那一行）。
 *
 * 前三件事都是「别人对我这个节点能做什么」：
 *
 *   * **收件箱唤醒**（§5）：空闲时有未读，什么都不做 / 推一行提示 / 直接投进来。
 *     缺省是提示——`post` 今天的失效方式不是提示太吵，是没有人来读。
 *   * **允许从向我投递**（§2.6）：默认关。一条「我监督你」的线不是反向也能
 *     写进来的理由。
 *   * **允许相连 Agent 读取转录**（阶段 C+）：默认开；关掉之后对方只拿得到
 *     一份 ≤2 KB 的摘要。
 *
 * 第四件只给能当协调者的 CLI（今天是 ama，coordinator-agent §4）：**协调者**
 * 只分派、不执行。工具预设在 CLI 启动时定下，所以节点还在跑时开关置灰，改了
 * 要下一次启动才生效。
 *
 * 写入一律走 canvas-store 的 `updateNodeData`：节点数据只有一个写口，改完跟
 * 着画布文档一起保存、一起同步到别的窗口。
 */
import * as React from "react";
import {
  CHILD_DONE_MODES,
  HELPER_MODES,
  INBOX_WAKE_MODES,
  type CanvasNode,
  type ChildDone,
  type HelperMode,
  type InboxWake,
} from "@armadra/shared";

import { agentSupportsCoordinator } from "@/agent/launch";
import { useBareLaunch } from "@/app/use-bare-launch";
import { useAgentStatus } from "@/agent/status-store";
import { useT } from "@/app/preferences-store";
import {
  ResponsiveDialog,
  ResponsiveDialogContent,
  ResponsiveDialogHeader,
  ResponsiveDialogTitle,
} from "@/panels/ResponsiveDialog";
import { Switch } from "@/ui/switch";
import { ToggleGroup, ToggleGroupItem } from "@/ui/toggle-group";
import { useCanvasStore } from "@/store/canvas-store";
import { onAgentSettingsRequest } from "./agent-settings";

/** 与 core 的 `DEFAULT_CHILD_DONE` 同值（`core/collab/child-done.ts`）。 */
const DEFAULT_CHILD_DONE: ChildDone = "notify";

/** 与 core 的 `DEFAULT_INBOX_WAKE` 同值（`core/collab/wake.ts`）。 */
const DEFAULT_INBOX_WAKE: InboxWake = "notify";

export function AgentSettingsDialog() {
  const t = useT();
  const [nodeId, setNodeId] = React.useState<string | null>(null);
  const nodes = useCanvasStore((state) => state.document?.nodes);
  const updateNodeData = useCanvasStore((state) => state.updateNodeData);

  React.useEffect(() => onAgentSettingsRequest((id) => setNodeId(id)), []);

  const node: CanvasNode | undefined = (nodes ?? []).find(
    (entry) => entry.id === nodeId,
  );
  const agent = node?.data.kind === "terminal" ? node.data.agent : undefined;

  const close = (): void => setNodeId(null);

  /** 三项都改同一个 `agent` 对象，所以补丁在一个地方拼。 */
  const patch = (next: Record<string, unknown>): void => {
    if (node === undefined || agent === undefined) return;
    updateNodeData(node.id, { agent: { ...agent, ...next } } as never);
  };

  const wake = agent?.inboxWake ?? DEFAULT_INBOX_WAKE;
  const childDone = agent?.childDone ?? DEFAULT_CHILD_DONE;
  const helpers = agent?.helpers ?? "off";
  const coordinator = agent !== undefined && agentSupportsCoordinator(agent.id);
  // 进程活着就有状态行（`terminal.exit` 时删掉）：这时改角色不会生效。
  const status = useAgentStatus(nodeId ?? "");
  const running = status !== undefined && status.alive !== false;
  // 零注入（契约 §113）：收件箱、投递与转录共享都靠 hook 与画布工具，开关停用。
  const bare = useBareLaunch(agent?.id);

  return (
    <ResponsiveDialog
      open={agent !== undefined}
      onOpenChange={(open) => !open && close()}
    >
      <ResponsiveDialogContent className="z-[var(--z-dialog)]">
        <ResponsiveDialogHeader>
          <ResponsiveDialogTitle>
            {t("agentSettings.title")}
          </ResponsiveDialogTitle>
        </ResponsiveDialogHeader>
        <div className="flex flex-col gap-(--space-block)">
          {bare && (
            <span
              className="text-meta text-muted-foreground"
              data-slot="bare-reason"
            >
              {t("agents.bare.reason")}
            </span>
          )}
          <div className="flex flex-col gap-(--space-group)">
            <span className="text-meta text-muted-foreground">
              {t("agentSettings.inboxWake")}
            </span>
            <ToggleGroup
              type="single"
              variant="outline"
              size="sm"
              value={wake}
              aria-label={t("agentSettings.inboxWake")}
              disabled={bare}
              onValueChange={(next) => {
                if (!(INBOX_WAKE_MODES as readonly string[]).includes(next)) {
                  return;
                }
                patch({ inboxWake: next as InboxWake });
              }}
            >
              {INBOX_WAKE_MODES.map((mode) => (
                <ToggleGroupItem key={mode} value={mode}>
                  {t(`agentSettings.inboxWake.${mode}`)}
                </ToggleGroupItem>
              ))}
            </ToggleGroup>
          </div>

          <div className="flex flex-col gap-(--space-group)">
            <span className="text-meta text-muted-foreground">
              {t("agentSettings.childDone")}
            </span>
            <ToggleGroup
              type="single"
              variant="outline"
              size="sm"
              value={childDone}
              aria-label={t("agentSettings.childDone")}
              disabled={bare}
              onValueChange={(next) => {
                if (!(CHILD_DONE_MODES as readonly string[]).includes(next)) {
                  return;
                }
                patch({ childDone: next as ChildDone });
              }}
            >
              {CHILD_DONE_MODES.map((mode) => (
                <ToggleGroupItem key={mode} value={mode}>
                  {t(`agentSettings.childDone.${mode}`)}
                </ToggleGroupItem>
              ))}
            </ToggleGroup>
          </div>

          <div className="flex flex-col gap-(--space-group)">
            <span className="text-meta text-muted-foreground">
              {t("agentSettings.helpers")}
            </span>
            <ToggleGroup
              type="single"
              variant="outline"
              size="sm"
              value={helpers}
              aria-label={t("agentSettings.helpers")}
              onValueChange={(next) => {
                if (!(HELPER_MODES as readonly string[]).includes(next)) {
                  return;
                }
                patch({ helpers: next as HelperMode });
              }}
            >
              {HELPER_MODES.map((mode) => (
                <ToggleGroupItem key={mode} value={mode}>
                  {t(`agentSettings.helpers.${mode}`)}
                </ToggleGroupItem>
              ))}
            </ToggleGroup>
          </div>

          {coordinator && (
            <label className="flex items-center justify-between gap-3 text-body">
              {t("agentSettings.coordinator")}
              <Switch
                checked={agent?.role === "coordinator"}
                disabled={running}
                aria-label={t("agentSettings.coordinator")}
                onCheckedChange={(next) =>
                  patch({ role: next ? "coordinator" : undefined })
                }
              />
            </label>
          )}

          <label className="flex items-center justify-between gap-3 text-body">
            {t("agentSettings.acceptSubDelivery")}
            <Switch
              checked={agent?.acceptSubDelivery === true}
              disabled={bare}
              aria-label={t("agentSettings.acceptSubDelivery")}
              onCheckedChange={(next) => patch({ acceptSubDelivery: next })}
            />
          </label>

          {/*
            关掉之后对方拿到的是摘要而不是转录，所以「关」不是「读不到」——
            开关的两端都是一句完整的话（`contextShare`: full / summary）。
          */}
          <label className="flex items-center justify-between gap-3 text-body">
            {t("agentSettings.contextShare")}
            <Switch
              checked={(agent?.contextShare ?? "full") === "full"}
              disabled={bare}
              aria-label={t("agentSettings.contextShare")}
              onCheckedChange={(next) =>
                patch({ contextShare: next ? "full" : "summary" })
              }
            />
          </label>
        </div>
      </ResponsiveDialogContent>
    </ResponsiveDialog>
  );
}
