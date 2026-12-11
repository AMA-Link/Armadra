import { useT } from "@/app/preferences-store";
import { SettingsGroup } from "../../SettingsGroup";
import { SettingsRow } from "../../SettingsRow";
import { MachineStatusPill } from "./MachineStatusPill";
import { PlatformIcon } from "./PlatformIcon";

/** 机器列表的「这台电脑」：一行名字，本机永远在线。 */
export function LocalMachine({ name }: { name: string }) {
  const t = useT();
  return (
    <SettingsGroup title={t("machines.group.local")}>
      <SettingsRow
        label={
          <span className="flex min-w-0 items-center gap-2">
            <PlatformIcon />
            <span className="truncate">
              {name || t("executionHosts.local")}
            </span>
          </span>
        }
      >
        <MachineStatusPill status="online" />
      </SettingsRow>
    </SettingsGroup>
  );
}
