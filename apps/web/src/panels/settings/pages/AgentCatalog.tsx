import * as React from "react";
import { useQueryClient } from "@tanstack/react-query";
import { ExternalLink } from "lucide-react";
import {
  CATALOG_VERIFIED_BITS,
  catalogAgent,
  effectiveVerified,
  type AgentInfo,
  type CatalogVerifiedBit,
} from "@armadra/shared";

import {
  InstallButton,
  InstallFailure,
  useInstallJob,
} from "@/acp/adapter-install";
import { SignInMethods } from "@/acp/SignInMethods";
import {
  agentIsEnabled,
  usePreferencesStore,
  useT,
} from "@/app/preferences-store";
import { openExternal } from "@/platform";
import { useCanvasStore } from "@/store/canvas-store";
import { Badge } from "@/ui/badge";
import { Button } from "@/ui/button";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/ui/collapsible";
import { IconButton } from "@/ui/icon-button";
import { Progress } from "@/ui/progress";
import { Switch } from "@/ui/switch";
import { SettingsGroup } from "../SettingsGroup";
import { SettingsPageHeader } from "../SettingsPageHeader";
import { SettingsRow } from "../SettingsRow";
import { useRuntimeSettings } from "../use-runtime-settings";
import { RowValue } from "./integration/parts";
import type { AgentState } from "./agent-state";

/**
 * 目录 Agent（契约 §145）在设置里的几块：启用开关、行尾动作与详情页。
 *
 * 目录家只说 ACP，没有 Hook 注入、零注入启动与凭据，所以详情页只有安装、登录、
 * 能力三节。
 */

/**
 * 目录行的启用开关。`preview` 档默认关：打开写 `settings.agents.catalog.enabled`
 * （core 据此才把它列进新建菜单与 `canvas agents`）；`verified` 档与内置一样是本设备
 * 的 `agentModes`。
 */
export function CatalogEnabledSwitch({
  agent,
  enabledIds,
}: {
  agent: Pick<
    AgentInfo,
    "id" | "label" | "installed" | "stage" | "catalogEnabled"
  >;
  /** 此刻已打开的 `preview` 条目（整组替换要带上别家的）。 */
  enabledIds: readonly string[];
}) {
  const t = useT();
  const mode = usePreferencesStore((state) => state.agentModes[agent.id]);
  const setAgentEnabled = usePreferencesStore((state) => state.setAgentEnabled);
  const { save } = useRuntimeSettings({ scope: "local", enabled: false });
  const preview = agent.stage === "preview";
  const checked =
    (!preview || agent.catalogEnabled === true) &&
    agentIsEnabled(mode, agent.installed);
  return (
    <Switch
      size="sm"
      checked={checked}
      disabled={save.isPending}
      aria-label={`${agent.label} ${t("agents.row.mode")}`}
      onCheckedChange={(next) => {
        if (preview) {
          const rest = enabledIds.filter((id) => id !== agent.id);
          save.mutate({
            agents: { catalog: { enabled: next ? [...rest, agent.id] : rest } },
          });
        }
        if (next || !preview) setAgentEnabled(agent.id, next, agent.installed);
      }}
    />
  );
}

/** 行尾动作：有代装来源 → 安装 / 更新；没有 → 指向官方安装页的外链按钮。 */
export function CatalogActionCell({
  agent,
  state,
}: {
  agent: AgentInfo;
  state: AgentState;
}) {
  const t = useT();
  const cli = useInstallJob(agent, "cli");
  const docs = catalogAgent(agent.id)?.docs.install;
  if (state !== "installNeeded" && state !== "updateNeeded") return null;
  if (cli.available) {
    return state === "updateNeeded" ? (
      <Button
        variant="secondary"
        size="xs"
        disabled={cli.running}
        loading={cli.running}
        onClick={() => cli.install(true)}
      >
        {t("agents.action.update")}
      </Button>
    ) : (
      <InstallButton install={cli} installed={false} />
    );
  }
  if (!docs) return null;
  return (
    <IconButton
      variant="ghost"
      label={t("agents.action.docs")}
      onClick={() => void openExternal(docs)}
    >
      <ExternalLink />
    </IconButton>
  );
}

/** 生效的能力位：画布工具、续接、选模型看行里收窄过的 `capabilities`，其余看条目与版本区间。 */
export function catalogBits(agent: AgentInfo): CatalogVerifiedBit[] {
  const on = new Set<CatalogVerifiedBit>();
  if (agent.capabilities.includes("contextLink")) on.add("mcp");
  if (agent.capabilities.includes("resume")) on.add("load");
  if (agent.capabilities.includes("supportsModelSelection")) on.add("models");
  const entry = catalogAgent(agent.id);
  if (entry !== undefined) {
    const effective = effectiveVerified(entry, {
      version: agent.probe?.version ?? null,
      ...(agent.probe?.status === undefined
        ? {}
        : { status: agent.probe.status }),
    });
    for (const bit of ["modes", "login", "limits"] as const)
      if (effective[bit]) on.add(bit);
  }
  return CATALOG_VERIFIED_BITS.filter((bit) => on.has(bit));
}

/** 这家条目里的安装来源种类，按条目次序去重；没有条目当只探测。 */
function sourceKinds(agent: AgentInfo): readonly string[] {
  const entry = catalogAgent(agent.id);
  const kinds = (entry?.install ?? [{ kind: "detect" as const }]).map(
    (source) => source.kind,
  );
  return [...new Set(kinds)];
}

/** 安装输出的尾部：折叠，打开才看。 */
function InstallOutput({ lines }: { lines: readonly string[] }) {
  const t = useT();
  const [open, setOpen] = React.useState(false);
  return (
    <Collapsible open={open} onOpenChange={setOpen} className="px-4 py-2">
      <CollapsibleTrigger asChild>
        <Button variant="ghost" size="sm" type="button">
          {t("integration.action.output")}
        </Button>
      </CollapsibleTrigger>
      <CollapsibleContent>
        <pre
          className="mt-2 font-mono text-caption break-all whitespace-pre-wrap text-muted-foreground"
          data-slot="acp-install-output"
        >
          {lines.join("\n")}
        </pre>
      </CollapsibleContent>
    </Collapsible>
  );
}

/** 目录家的子页：安装 · 登录 · 能力三节，没有「Hook 与技能」「零注入启动」「凭据」。 */
export function CatalogAgentDetailPage({ agent }: { agent: AgentInfo }) {
  const t = useT();
  const client = useQueryClient();
  const workspace = useCanvasStore((state) => state.workspace);
  const cli = useInstallJob(agent, "cli");
  const docs = catalogAgent(agent.id)?.docs.install;
  const version = agent.probe?.version;
  const job = cli.job;
  const methods = (agent.acp?.capabilities?.authMethods ?? []).filter(
    (method) => method.supported === true,
  );
  const bits = catalogBits(agent);
  const progress = cli.running ? job?.progress : undefined;
  const percent =
    progress?.total !== undefined && progress.total > 0
      ? (progress.downloaded / progress.total) * 100
      : null;
  const cliValue = agent.installed
    ? version
      ? t("integration.state.installedVersion", { version })
      : t("integration.state.installed")
    : t("integration.state.cliMissing");

  return (
    <>
      <SettingsPageHeader />
      <SettingsGroup title={t("agents.group.install")}>
        <SettingsRow label={t("agents.row.source")}>
          {sourceKinds(agent).map((kind) => (
            <Badge key={kind} variant="outline" size="sm">
              {t(`agents.source.${kind}`)}
            </Badge>
          ))}
        </SettingsRow>
        <SettingsRow
          label={t("integration.row.cli")}
          {...(agent.installed && agent.resolvedPath
            ? { footnote: agent.resolvedPath }
            : {})}
        >
          <RowValue>{cliValue}</RowValue>
          {cli.available ? (
            <InstallButton install={cli} installed={agent.installed} />
          ) : docs ? (
            <IconButton
              variant="ghost"
              label={t("agents.action.docs")}
              onClick={() => void openExternal(docs)}
            >
              <ExternalLink />
            </IconButton>
          ) : null}
          {cli.available &&
            !cli.running &&
            job?.state === "succeeded" &&
            job.previousVersion !== undefined && (
              <Button variant="ghost" size="sm" onClick={cli.rollback}>
                {t("integration.action.rollback")}
              </Button>
            )}
        </SettingsRow>
        {progress !== undefined && (
          <div className="px-4 py-3">
            <Progress
              value={percent}
              aria-label={t("integration.action.installing")}
            />
          </div>
        )}
        {job !== undefined && job.output.length > 0 && (
          <InstallOutput lines={job.output} />
        )}
        <InstallFailure agent={agent} jobs={[cli]} />
      </SettingsGroup>

      {methods.length > 0 && workspace !== null && (
        <SettingsGroup title={t("agents.group.login")}>
          <SettingsRow label={t("agents.row.loginMethods")}>
            <SignInMethods
              agentId={agent.id}
              methods={methods}
              onDone={() => {
                void client.invalidateQueries({ queryKey: ["agents"] });
                void client.invalidateQueries({ queryKey: ["settings"] });
              }}
            />
          </SettingsRow>
        </SettingsGroup>
      )}

      {bits.length > 0 && (
        <SettingsGroup title={t("agents.group.capabilities")}>
          <SettingsRow label={null} className="flex-wrap justify-start">
            {bits.map((bit) => (
              <Badge key={bit} variant="secondary" size="md" data-bit={bit}>
                {t(`agents.cap.${bit}`)}
              </Badge>
            ))}
          </SettingsRow>
        </SettingsGroup>
      )}
    </>
  );
}
