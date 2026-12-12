import { useWorkspacesQuery } from "@/app/workspaces-query";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/ui/select";

/**
 * 工作空间（项目）选择：本源已知的工作空间。当前这一个即使查询还没回来也在
 * 选项里，免得选择框先空一下。
 */
export function WorkspaceSelect({
  value,
  onValueChange,
  label,
  size,
  contentClassName,
  className,
}: {
  value: string;
  onValueChange: (workspaceId: string) => void;
  label: string;
  size?: "sm" | "default";
  contentClassName?: string;
  className?: string;
}) {
  const { data } = useWorkspacesQuery();
  const options = data ?? [];
  return (
    <Select value={value} onValueChange={onValueChange}>
      <SelectTrigger
        size={size}
        aria-label={label}
        className={className ?? "w-full min-w-0"}
      >
        <SelectValue />
      </SelectTrigger>
      <SelectContent className={contentClassName}>
        {options.map((workspace) => (
          <SelectItem
            key={workspace.id}
            value={workspace.id}
            title={workspace.rootPath}
          >
            {workspace.name}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
