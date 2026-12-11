import { RefreshCw } from "lucide-react";
import type { ExecutionHostHealth } from "@armadra/shared";

import { useT } from "@/app/preferences-store";
import { formatDate } from "@/lib/format";
import { Button } from "@/ui/button";
import { Spinner } from "@/ui/spinner";
import { StatusDot } from "@/ui/status-pill";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/ui/table";
import { SettingsGroup } from "../../SettingsGroup";
import { SettingsRow } from "../../SettingsRow";
import { SettingsTableCard } from "../../SettingsTableCard";
import { MachineStatusPill } from "./MachineStatusPill";
import { UseAsHostSwitch } from "./PairedMachines";
import { PlatformIcon } from "./PlatformIcon";
import { type PairedMachine } from "./paired";

export interface MachineDetailProps {
  machine: PairedMachine;
  busy: boolean;
  resyncing: boolean;
  onToggle: (enabled: boolean) => void;
  onResync: () => void;
}

const PLATFORM_KEYS = new Set(["darwin", "win32", "linux"]);

/** 平台与架构：`macOS · arm64`；认不出的平台原样显示。 */
function platformText(
  machine: PairedMachine,
  t: (key: string) => string,
): string | null {
  if (machine.platform === undefined) return null;
  const name = PLATFORM_KEYS.has(machine.platform)
    ? t(`machines.platform.${machine.platform}`)
    : machine.platform;
  return machine.architecture ? `${name} · ${machine.architecture}` : name;
}

const CODE_KEYS: Record<string, string> = {
  unreachable: "executionHosts.unreachable",
  noWorkerConfigured: "executionHosts.noWorkerConfigured",
  handshakeRefused: "executionHosts.handshakeRefused",
  host_outdated: "machines.status.outdated",
};

/** 健康记录的结果：成功给版本（没有就「成功」），失败给已知原因的文案，没有原因是「—」。 */
function resultText(
  sample: ExecutionHostHealth,
  t: (key: string) => string,
): string {
  if (sample.ok) return sample.version ?? t("machines.health.ok");
  const key = sample.code === undefined ? undefined : CODE_KEYS[sample.code];
  return key === undefined ? "—" : t(key);
}

/**
 * 一台配对电脑的子页：平台与版本、状态、「用作执行主机」与重新同步，下面是这次运行里
 * 最近的健康记录（握手、断开、失败；新的在上，契约 §21.3）。纯展示。
 */
export function MachineDetail({
  machine,
  busy,
  resyncing,
  onToggle,
  onResync,
}: MachineDetailProps) {
  const t = useT();
  const platform = platformText(machine, t);
  const dash = <span className="text-muted-foreground">—</span>;
  const samples = [...machine.health].reverse();
  return (
    <>
      <SettingsGroup>
        <SettingsRow label={t("machines.detail.platform")}>
          <span className="flex items-center gap-2">
            <PlatformIcon platform={machine.platform} />
            {platform ?? dash}
          </span>
        </SettingsRow>
        <SettingsRow label={t("machines.detail.version")}>
          {machine.version ? (
            <span className="font-mono text-meta">{machine.version}</span>
          ) : (
            dash
          )}
        </SettingsRow>
        <SettingsRow label={t("machines.detail.status")}>
          {machine.status ? (
            <MachineStatusPill status={machine.status} />
          ) : (
            dash
          )}
        </SettingsRow>
        <SettingsRow label={null}>
          <UseAsHostSwitch machine={machine} busy={busy} onToggle={onToggle} />
          {machine.enabled && (
            <Button
              size="sm"
              variant="secondary"
              disabled={resyncing}
              onClick={onResync}
            >
              {resyncing ? <Spinner aria-hidden /> : <RefreshCw />}
              {t("executionHosts.resync")}
            </Button>
          )}
        </SettingsRow>
      </SettingsGroup>

      <SettingsTableCard
        title={t("machines.detail.health")}
        empty={
          samples.length === 0 ? { title: t("machines.health.empty") } : null
        }
      >
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{t("machines.health.at")}</TableHead>
              <TableHead>{t("machines.health.event")}</TableHead>
              <TableHead>{t("machines.health.result")}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {samples.map((sample, index) => (
              <TableRow key={`${sample.at}-${index}`}>
                <TableCell className="text-muted-foreground">
                  {formatDate(sample.at, {
                    dateStyle: "short",
                    timeStyle: "medium",
                  })}
                </TableCell>
                <TableCell>{t(`machines.health.${sample.event}`)}</TableCell>
                <TableCell>
                  <span className="flex items-center gap-2">
                    <StatusDot
                      tone={sample.ok ? "done" : "failed"}
                      size={6}
                      label={t(
                        sample.ok
                          ? "machines.health.ok"
                          : "machines.health.bad",
                      )}
                    />
                    <span className="text-muted-foreground">
                      {resultText(sample, t)}
                    </span>
                  </span>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </SettingsTableCard>
    </>
  );
}
