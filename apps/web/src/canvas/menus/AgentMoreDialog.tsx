import { Bot } from "lucide-react";

import { useT } from "@/app/preferences-store";
import {
  CommandDialog,
  CommandEmpty,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/ui/command";
import { createAgentNode } from "./add-menu";
import { useAgentMoreStore } from "./agent-more";

/**
 * 「更多」面板：新建菜单放不下的 Agent，按名字搜索，选中即建（与菜单项同一条
 * `createAgentNode`）。
 */
export function AgentMoreDialog() {
  const t = useT();
  const { open, context, agents, close } = useAgentMoreStore();
  return (
    <CommandDialog
      open={open}
      onOpenChange={(next) => {
        if (!next) close();
      }}
      title={t("add.more")}
      description={t("add.moreDescription")}
    >
      <CommandInput placeholder={t("palette.placeholder")} />
      <CommandList>
        <CommandEmpty>{t("palette.empty")}</CommandEmpty>
        {agents.map((agent) => (
          <CommandItem
            key={agent.id}
            value={agent.label}
            disabled={!agent.resolvedPath}
            onSelect={() => {
              if (context) createAgentNode(context, agent, t);
              close();
            }}
          >
            <Bot />
            <span className="min-w-0 flex-1 truncate">{agent.label}</span>
          </CommandItem>
        ))}
      </CommandList>
    </CommandDialog>
  );
}

export default AgentMoreDialog;
