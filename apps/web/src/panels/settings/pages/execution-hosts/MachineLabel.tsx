import { PlatformIcon } from "./PlatformIcon";
import type { PairedMachine } from "./paired";

/** 一行的左半：平台图标加名字。 */
export function MachineLabel({
  machine,
}: {
  machine: Pick<PairedMachine, "name" | "platform">;
}) {
  return (
    <span className="flex min-w-0 items-center gap-2">
      <PlatformIcon platform={machine.platform} />
      <span className="truncate">{machine.name}</span>
    </span>
  );
}
