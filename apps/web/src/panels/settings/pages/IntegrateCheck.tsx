import { useState } from "react";

import { useT } from "@/app/preferences-store";
import { useAccess } from "@/app/use-access";
import { SettingsGroup } from "@/panels/settings/SettingsGroup";
import { SettingsLoadable } from "@/panels/settings/SettingsLoadable";
import { SettingsRow } from "@/panels/settings/SettingsRow";
import { useRuntimeSettings } from "@/panels/settings/use-runtime-settings";
import { Input } from "@/ui/input";

/** 与 core 一致（`core/settings/integrate-checks.ts`）。 */
export const MAX_CHECK_CHARS = 300;

/** 校验失败返回文案键；合格返回 `null`。 */
export function checkError(
  value: string,
): "integrateCheck.tooLong" | "integrateCheck.multiline" | null {
  // eslint-disable-next-line no-control-regex -- 与 core 同口径：控制字符一律算多行
  if (/[\u0000-\u001f\u007f]/.test(value)) return "integrateCheck.multiline";
  if (value.length > MAX_CHECK_CHARS) return "integrateCheck.tooLong";
  return null;
}

/**
 * 设置 → 工作区的「检查命令」（`settings.collab.integrateChecks[工作区 id]`，
 * 契约 §138.7）。汇合合并后跑的检查只取这里的值。只有 owner 能看到与改（成员读不到
 * 设置文档）；远端工作区不支持汇合，由调用方不挂。
 */
export function IntegrateCheck({ workspaceId }: { workspaceId: string }) {
  const member = useAccess().member;
  return member ? null : <IntegrateCheckRow workspaceId={workspaceId} />;
}

function IntegrateCheckRow({ workspaceId }: { workspaceId: string }) {
  const { settings, save } = useRuntimeSettings({ scope: "current" });
  const saved = settings.data?.collab?.integrateChecks?.[workspaceId] ?? "";
  const [draft, setDraft] = useState<string | null>(null);
  const value = draft ?? saved;

  const commit = () => {
    if (draft === null) return;
    const next = draft.trim();
    if (checkError(draft) !== null) return;
    setDraft(null);
    if (next === saved) return;
    save.mutate({
      collab: {
        // `null` 让 core 的 merge 删掉这一条。
        integrateChecks: { [workspaceId]: next === "" ? null : next },
      },
    });
  };

  return (
    <SettingsLoadable grouped loading={settings.isLoading} control="input">
      <SettingsGroup>
        <IntegrateCheckField
          value={value}
          disabled={!settings.data}
          onChange={setDraft}
          onCommit={commit}
        />
      </SettingsGroup>
    </SettingsLoadable>
  );
}

/** 一行：标签 + 单行等宽输入；不合格时标错并在下方给原因（展示页也用它）。 */
export function IntegrateCheckField({
  value,
  disabled,
  onChange,
  onCommit,
}: {
  value: string;
  disabled?: boolean;
  onChange: (value: string) => void;
  onCommit: () => void;
}) {
  const t = useT();
  const errorKey = checkError(value);
  return (
    <SettingsRow
      label={t("integrateCheck.label")}
      footnote={errorKey ? t(errorKey, { max: MAX_CHECK_CHARS }) : undefined}
    >
      <Input
        size="sm"
        value={value}
        disabled={disabled}
        aria-label={t("integrateCheck.label")}
        aria-invalid={errorKey ? true : undefined}
        className="w-[320px] max-w-full font-mono"
        onChange={(event) => onChange(event.target.value)}
        onBlur={onCommit}
        onKeyDown={(event) => {
          if (event.key === "Enter") onCommit();
        }}
      />
    </SettingsRow>
  );
}
