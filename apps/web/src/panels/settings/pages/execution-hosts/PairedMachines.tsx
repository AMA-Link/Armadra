import { ChevronRight } from "lucide-react";

import { useT } from "@/app/preferences-store";
import { Button } from "@/ui/button";
import { Switch } from "@/ui/switch";
import { SettingsGroup } from "../../SettingsGroup";
import { SettingsRow } from "../../SettingsRow";
import { MachineLabel } from "./MachineLabel";
import { MachineStatusPill } from "./MachineStatusPill";
import type { PairedMachine } from "./paired";

export interface PairedMachinesProps {
  machines: readonly PairedMachine[];
  /** 正在切换开关的那台（hostId）；`null` 是没有。 */
  busy: string | null;
  onToggle: (machine: PairedMachine, enabled: boolean) => void;
  onOpen: (machine: PairedMachine) => void;
}

/** 「用作执行主机」开关，列表行与子页共用。 */
export function UseAsHostSwitch({
  machine,
  busy,
  onToggle,
}: {
  machine: PairedMachine;
  busy: boolean;
  onToggle: (enabled: boolean) => void;
}) {
  const t = useT();
  const label = t("machines.useAsHost");
  return (
    <label className="flex items-center gap-2 text-meta text-muted-foreground">
      {label}
      <Switch
        checked={machine.enabled}
        disabled={busy}
        aria-label={t("machines.useAsHost.named", { name: machine.name })}
        onCheckedChange={onToggle}
      />
    </label>
  );
}

/**
 * 机器列表的「我的其他电脑」：每行名字、平台图标、状态点与「用作执行主机」开关，
 * 点名字进子页。纯展示：数据与动作都由调用方给，展示页用假数据渲染同一个组件。
 */
export function PairedMachines({
  machines,
  busy,
  onToggle,
  onOpen,
}: PairedMachinesProps) {
  const t = useT();
  return (
    <SettingsGroup title={t("machines.group.mine")}>
      {machines.length === 0 && <SettingsRow label={t("machines.empty")} />}
      {machines.map((machine) => (
        <SettingsRow
          key={machine.hostId}
          label={
            <Button
              type="button"
              variant="link"
              data-roving-item
              className="h-auto max-w-64 justify-start p-0 font-normal text-foreground"
              onClick={() => onOpen(machine)}
            >
              <MachineLabel machine={machine} />
            </Button>
          }
        >
          {/* 固定列：没有状态时留空位，开关与箭头各行对齐。 */}
          <span className="flex w-24 justify-end">
            {machine.status && <MachineStatusPill status={machine.status} />}
          </span>
          <UseAsHostSwitch
            machine={machine}
            busy={busy === machine.hostId}
            onToggle={(enabled) => onToggle(machine, enabled)}
          />
          <ChevronRight
            aria-hidden
            className="size-4 shrink-0 text-muted-foreground"
          />
        </SettingsRow>
      ))}
    </SettingsGroup>
  );
}
