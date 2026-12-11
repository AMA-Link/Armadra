import { Computer, Laptop, Monitor, Server } from "lucide-react";

/** 平台图标：macOS 笔记本、Windows 显示器、Linux 服务器，认不出的用通用的电脑。 */
export function PlatformIcon({
  platform,
  className = "size-4 shrink-0 text-muted-foreground",
}: {
  platform?: string | undefined;
  className?: string;
}) {
  const props = { className, "aria-hidden": true } as const;
  if (platform === "darwin") return <Laptop {...props} />;
  if (platform === "win32") return <Monitor {...props} />;
  if (platform === "linux") return <Server {...props} />;
  return <Computer {...props} />;
}
