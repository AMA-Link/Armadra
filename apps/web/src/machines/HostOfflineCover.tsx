import { useT } from "@/app/preferences-store";

/**
 * 节点体上的「主机离线」。半透明盖在上面，下面的内容原样留着（不清屏），
 * 只拦住输入：那台机器回不来时敲的键哪里也到不了。
 */
export function HostOfflineCover({ name }: { name: string }) {
  const t = useT();
  return (
    <div
      role="status"
      data-slot="host-offline"
      title={name}
      className="absolute inset-0 z-10 flex items-center justify-center bg-background/70 text-meta text-muted-foreground backdrop-blur-[1px]"
    >
      {t("machines.hostOffline")}
    </div>
  );
}
