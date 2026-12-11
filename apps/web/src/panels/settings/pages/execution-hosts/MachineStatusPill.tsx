import { useT } from "@/app/preferences-store";
import { StatusPill } from "@/ui/status-pill";
import { type MachineStatus, STATUS_TONE } from "./paired";

/** 机器的状态点：在线、离线、待升级。 */
export function MachineStatusPill({ status }: { status: MachineStatus }) {
  const t = useT();
  return (
    <StatusPill
      size="sm"
      tone={STATUS_TONE[status]}
      label={t(`machines.status.${status}`)}
    />
  );
}
