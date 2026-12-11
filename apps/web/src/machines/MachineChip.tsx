import { useT } from "@/app/preferences-store";
import { cn } from "@/lib/cn";
import { Badge } from "@/ui/badge";
import { StatusDot, type StatusTone } from "@/ui/status-pill";
import { STATUS_TONE } from "@/panels/settings/pages/execution-hosts/paired";
import { PlatformIcon } from "@/panels/settings/pages/execution-hosts/PlatformIcon";
import type { Machine } from "./machines";

const TONE: Record<NonNullable<Machine["status"]>, StatusTone> = STATUS_TONE;

/** 机器标识：平台图标、名字、状态点。节点头、会话行共用。 */
export function MachineChip({
  machine,
  className,
}: {
  machine: Machine;
  className?: string;
}) {
  const t = useT();
  return (
    <Badge
      variant="outline"
      size="sm"
      data-slot="machine-chip"
      data-status={machine.status ?? undefined}
      className={cn("min-w-0 max-w-40", className)}
    >
      <PlatformIcon platform={machine.platform} className="size-3 shrink-0" />
      <span className="truncate">{machine.name}</span>
      {machine.status !== null && (
        <StatusDot
          tone={TONE[machine.status]}
          size={6}
          label={t(`machines.status.${machine.status}`)}
        />
      )}
    </Badge>
  );
}
