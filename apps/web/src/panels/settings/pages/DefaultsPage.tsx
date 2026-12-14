import * as React from "react";
import {
  AGENT_DRIVERS,
  supportedPermissionModes,
  type AgentDriver,
  type PermissionMode,
} from "@armadra/shared";

import { featureEnabled } from "@/lib/features";
import { driverSettingOf } from "@/acp/driver";
import { useSimpleModeStore } from "@/acp/simple-mode";
import { useAccess } from "../../../app/use-access";
import { useAgentsQuery } from "../../../app/use-agents";
import {
  THEME_PREFERENCES,
  agentChoices,
  usePreferencesStore,
  useT,
  type ThemePreference,
} from "../../../app/preferences-store";
import { BACKDROPS, type Backdrop } from "../../../app/backdrops";
import { LOCALES, type Locale } from "../../../i18n";
import { isMacPlatform } from "../../../keybindings/chords";
import { isDesktop } from "../../../platform";
import { isNativeApp } from "../../../mobile/native-bridge";
import { ConnectionsGroup } from "../../../services/ConnectionsGroup";
import { ScopeBadge } from "../scope-badge";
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
import { Switch } from "@/ui/switch";
import { ToggleGroup, ToggleGroupItem } from "@/ui/toggle-group";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/ui/tooltip";

/**
 * 设置 → 默认（§2.1）：新建节点最常动的几项与主题、语言。
 *
 * 整页写本设备；只有「Agent 默认视图」是主机设置（`agents.defaultDriver`），
 * 行尾一枚作用范围徽标说清楚。成员读不到设置文档，这一行对成员不画。
 */
export function DefaultsPage() {
  const { member } = useAccess();
  return (
    <>
      <SettingsPageHeader />
      {/* 手机与 iPad：设置首页顶部是「连接」。 */}
      {isNativeApp() && <ConnectionsGroup />}
      <SettingsGroup>
        {member || !featureEnabled("sessionMode") ? null : <DefaultDriverRow />}
        <AgentDefaultRows />
      </SettingsGroup>
      <AppearanceGroup />
    </>
  );
}

function DefaultDriverRow() {
  const t = useT();
  const { settings, save } = useRuntimeSettings({ scope: "local" });
  return (
    <SettingsLoadable loading={settings.isLoading} control="select">
      <SettingsRow label={t("acp.settings.defaultDriver")}>
        <ScopeBadge scope="host" />
        <Select
          value={driverSettingOf(settings.data)}
          disabled={!settings.data}
          onValueChange={(value) =>
            save.mutate({ agents: { defaultDriver: value as AgentDriver } })
          }
        >
          <SelectTrigger
            aria-label={t("acp.settings.defaultDriver")}
            size="sm"
            className={CONTROL_WIDTH}
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent className="z-[var(--z-dialog)]">
            {[...AGENT_DRIVERS].reverse().map((driver) => (
              <SelectItem key={driver} value={driver}>
                {t(driver === "acp" ? "acp.view.session" : "acp.view.terminal")}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </SettingsRow>
    </SettingsLoadable>
  );
}

/** 默认 Agent、默认权限模式、简洁模式：都存在本设备的偏好里。 */
function AgentDefaultRows() {
  const t = useT();
  const agents = useAgentsQuery("local");
  const defaultAgentId = usePreferencesStore((state) => state.defaultAgentId);
  const setDefaultAgentId = usePreferencesStore(
    (state) => state.setDefaultAgentId,
  );
  const permissionMode = usePreferencesStore(
    (state) => state.defaultPermissionMode,
  );
  const setPermissionMode = usePreferencesStore(
    (state) => state.setDefaultPermissionMode,
  );
  const simpleMode = useSimpleModeStore((state) => state.simpleMode);
  const setSimpleMode = useSimpleModeStore((state) => state.setSimpleMode);

  // 列表没到（加载中或查询失败）时什么都不判断：自定义 Agent 此时认不出基础
  // Agent，会被当成只支持「默认」，把存着的权限模式冲掉。
  const list = agents.data;
  const modes = usePreferencesStore((state) => state.agentModes);
  const choices = agentChoices(list ?? [], modes, defaultAgentId);
  const selectedAgentId =
    defaultAgentId ?? choices[0]?.id ?? list?.[0]?.id ?? "claude";
  const baseOf = (id: string) =>
    list?.find((agent) => agent.id === id)?.baseAgent ?? id;
  const permissionModes = supportedPermissionModes(baseOf(selectedAgentId));
  const effectivePermission =
    !list || permissionModes.includes(permissionMode)
      ? permissionMode
      : "default";

  // 换了一家不支持当前权限模式的 Agent：落回「默认」，不留一个点不中的值。
  React.useEffect(() => {
    if (effectivePermission !== permissionMode)
      setPermissionMode(effectivePermission);
  }, [effectivePermission, permissionMode, setPermissionMode]);

  return (
    <>
      <SettingsLoadable loading={agents.isLoading} rows={2} control="select">
        <SettingsRow label={t("settings.defaultAgent")}>
          <Select
            value={selectedAgentId}
            disabled={!list}
            onValueChange={(id) => {
              if (
                !supportedPermissionModes(baseOf(id)).includes(permissionMode)
              )
                setPermissionMode("default");
              setDefaultAgentId(id);
            }}
          >
            <SelectTrigger
              aria-label={t("settings.defaultAgent")}
              size="sm"
              className={CONTROL_WIDTH}
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent className="z-[var(--z-dialog)]">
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

        <SettingsRow label={t("settings.defaultPermission")}>
          <Select
            value={effectivePermission}
            disabled={!list}
            onValueChange={(value) =>
              setPermissionMode(value as PermissionMode)
            }
          >
            <SelectTrigger
              aria-label={t("settings.defaultPermission")}
              size="sm"
              className={CONTROL_WIDTH}
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent className="z-[var(--z-dialog)]">
              {permissionModes.map((mode) => (
                <SelectItem key={mode} value={mode}>
                  {t(`permission.${mode}`)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </SettingsRow>
      </SettingsLoadable>

      <SettingsRow label={t("acp.settings.simpleMode")}>
        <Switch
          checked={simpleMode}
          aria-label={t("acp.settings.simpleMode")}
          onCheckedChange={setSimpleMode}
        />
      </SettingsRow>
    </>
  );
}

function AppearanceGroup() {
  const t = useT();
  const theme = usePreferencesStore((state) => state.theme);
  const setTheme = usePreferencesStore((state) => state.setTheme);
  const locale = usePreferencesStore((state) => state.locale);
  const setLocale = usePreferencesStore((state) => state.setLocale);
  const translucentWindow = usePreferencesStore(
    (state) => state.translucentWindow,
  );
  const setTranslucentWindow = usePreferencesStore(
    (state) => state.setTranslucentWindow,
  );
  return (
    <SettingsGroup>
      <SettingsRow label={t("settings.theme")}>
        <Select
          value={theme}
          onValueChange={(value) => setTheme(value as ThemePreference)}
        >
          <SelectTrigger
            aria-label={t("settings.theme")}
            size="sm"
            className={CONTROL_WIDTH}
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent className="z-[var(--z-dialog)]">
            {THEME_PREFERENCES.map((option) => (
              <SelectItem key={option} value={option}>
                {t(`settings.theme.${option}`)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </SettingsRow>

      <SettingsRow label={t("settings.backdrop")}>
        <BackdropPicker />
      </SettingsRow>

      {/* 只有 macOS 桌面壳有 vibrancy 可挂摘；别处这个开关什么都不改 */}
      {isDesktop() && isMacPlatform() ? (
        <SettingsRow label={t("settings.translucentWindow")}>
          <Switch
            checked={translucentWindow}
            aria-label={t("settings.translucentWindow")}
            onCheckedChange={setTranslucentWindow}
          />
        </SettingsRow>
      ) : null}

      <SettingsRow label={t("settings.locale")}>
        <Select
          value={locale}
          onValueChange={(value) => setLocale(value as Locale)}
        >
          <SelectTrigger
            aria-label={t("settings.locale")}
            size="sm"
            className={CONTROL_WIDTH}
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent className="z-[var(--z-dialog)]">
            {LOCALES.map((option) => (
              <SelectItem key={option} value={option}>
                {t(`settings.locale.${option}`)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </SettingsRow>
    </SettingsGroup>
  );
}

/**
 * 窗口背景色板（#474）：一排小窗缩略，格子自己的渐变由 `data-backdrop-swatch`
 * 从 `styles/backdrops.css` 取，跟着当前明暗主题走。
 */
function BackdropPicker() {
  const t = useT();
  const backdrop = usePreferencesStore((state) => state.backdrop);
  const setBackdrop = usePreferencesStore((state) => state.setBackdrop);
  return (
    <ToggleGroup
      type="single"
      value={backdrop}
      onValueChange={(value) => {
        if (value) setBackdrop(value as Backdrop);
      }}
      aria-label={t("settings.backdrop")}
      spacing={1}
    >
      {BACKDROPS.map((option) => (
        <Tooltip key={option}>
          {/* 提示挂在外层 span：TooltipTrigger 会把自己的 data-state 盖到按钮上，吞掉「按下」态 */}
          <TooltipTrigger asChild>
            <span className="inline-flex">
              <ToggleGroupItem
                value={option}
                aria-label={t(`settings.backdrop.${option}`)}
                className="size-8 p-0.5 data-[state=on]:ring-2 data-[state=on]:ring-ring"
              >
                <span
                  data-backdrop-swatch={option}
                  className="backdrop-swatch size-full rounded-control border border-border"
                />
              </ToggleGroupItem>
            </span>
          </TooltipTrigger>
          <TooltipContent>{t(`settings.backdrop.${option}`)}</TooltipContent>
        </Tooltip>
      ))}
    </ToggleGroup>
  );
}
