import { useQuery } from "@tanstack/react-query";

import { runtimeApi } from "../../../api/client";
import { RealtimeSetting } from "../../../realtime/RealtimeSetting";
import { sk } from "../../../sources/scope";
import { useSubpage } from "../subpage";
import { SwitchExecutionHost } from "./execution-hosts/SwitchExecutionHost";
import { executionHostLabel } from "./MachinesPage";
import { WorkspaceExecution } from "./WorkspaceExecution";
import { IntegrateCheck } from "./IntegrateCheck";
import { LanguageServicePanel } from "./LanguageServicePanel";
import { useAgentsQuery } from "../../../app/use-agents";
import {
  agentChoices,
  usePreferencesStore,
  useT,
} from "../../../app/preferences-store";
import { useCanvasStore } from "../../../store/canvas-store";
import { SettingsGroup } from "../SettingsGroup";
import { SettingsPageHeader } from "../SettingsPageHeader";
import { SettingsLoadable } from "../SettingsLoadable";
import { SettingsRow } from "../SettingsRow";
import { useRuntimeSettings } from "../use-runtime-settings";
import { CONTROL_WIDTH } from "./GeneralPage";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/ui/select";
import { Button } from "@/ui/button";

/** 「跟随全局」在 Select 里需要一个值——空串会被 Radix 当成未选中。 */
const INHERIT = "__inherit__";

/**
 * 设置 → 工作空间（§2.1）：**当前**这块工作空间的开关。
 *
 * 允许执行命令、运行在哪台机器上（有 SSH 主机时才出现，切换推入子页）、默认 Agent 覆盖（存在
 * Runtime 的 `workspaces.<id>` 段里）、语言服务；最后是全局的实时协同。
 */
export function WorkspacePage() {
  const t = useT();
  const agents = useAgentsQuery();
  const { settings, save } = useRuntimeSettings({ scope: "current" });

  const subpage = useSubpage();
  const workspace = useCanvasStore((state) => state.workspace);
  const workspaceId = workspace?.id ?? null;
  const hosts = useQuery({
    queryKey: sk("execution-hosts"),
    queryFn: runtimeApi.executionHosts,
    retry: false,
    enabled: workspaceId !== null,
  });

  const section = workspaceId
    ? settings.data?.workspaces?.[workspaceId]
    : undefined;
  const defaultAgent = section?.defaultAgent ?? INHERIT;
  const modes = usePreferencesStore((state) => state.agentModes);
  const choices = agentChoices(agents.data ?? [], modes, section?.defaultAgent);

  if (!workspace || !workspaceId) {
    return (
      <>
        <SettingsPageHeader />
        <SettingsGroup>
          <SettingsRow label={t("settings.noWorkspace")} />
        </SettingsGroup>
        <RealtimeSetting />
      </>
    );
  }

  if (subpage.current === "executionHosts:switch") {
    return (
      <>
        <SettingsPageHeader />
        <SwitchExecutionHost
          workspace={workspace}
          hosts={hosts.data ?? []}
          onDone={subpage.close}
        />
      </>
    );
  }

  const current = (hosts.data ?? []).find(
    (host) => host.executionHostId === (workspace.executionHostId ?? ""),
  );
  // 只有本机时没有可切换的地方：有 SSH 主机，或这块已经跑在远端时才给这一行。
  const remote =
    (workspace.executionHostId ?? "") !== "" ||
    (hosts.data ?? []).some((host) => host.kind !== "local");

  return (
    <>
      <SettingsPageHeader
        title={workspace.name}
        actions={
          remote ? (
            <Button
              size="sm"
              variant="outline"
              onClick={() => subpage.open("executionHosts", "switch")}
            >
              {t("executionHosts.switch")}
            </Button>
          ) : undefined
        }
      />
      <WorkspaceExecution />
      <SettingsGroup>
        <SettingsLoadable
          loading={settings.isLoading || hosts.isLoading || agents.isLoading}
          control="select"
        >
          {remote && (
            <SettingsRow label={t("executionHosts.runsOn")}>
              <span className="max-w-[240px] truncate text-body text-muted-foreground">
                {executionHostLabel(
                  current,
                  workspace.executionHostId ?? "",
                  t,
                )}
              </span>
            </SettingsRow>
          )}
          <SettingsRow label={t("settings.workspaceDefaultAgent")}>
            <Select
              value={defaultAgent}
              disabled={!settings.data || !agents.data}
              onValueChange={(value) =>
                save.mutate({
                  workspaces: {
                    // `null` 让 Runtime 的 merge 删掉这个键，回到全局默认。
                    [workspaceId]: {
                      defaultAgent: value === INHERIT ? null : value,
                    },
                  },
                })
              }
            >
              <SelectTrigger
                aria-label={t("settings.workspaceDefaultAgent")}
                size="sm"
                className={CONTROL_WIDTH}
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent className="z-[var(--z-dialog)]">
                <SelectItem value={INHERIT}>
                  {t("settings.defaultAgent.inherit")}
                </SelectItem>
                {choices.map((agent) => (
                  <SelectItem key={agent.id} value={agent.id}>
                    {agent.off
                      ? t("settings.defaultAgent.off", { name: agent.label })
                      : agent.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </SettingsRow>
        </SettingsLoadable>
      </SettingsGroup>
      {/* 汇合不支持远端工作区（契约 §142.3）。 */}
      {(workspace.executionHostId ?? "") === "" && (
        <IntegrateCheck workspaceId={workspaceId} />
      )}
      {/* 每种语言一行：有什么、缺什么、能不能启动（语言服务设计 §4.2）。 */}
      <LanguageServicePanel workspaceId={workspaceId} />
      <RealtimeSetting />
    </>
  );
}
