import * as React from "react";
import { Bot, FolderInput, Terminal } from "lucide-react";

import { useT } from "@/app/preferences-store";
import {
  ContextMenuItem,
  ContextMenuPortal,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
} from "@/ui/context-menu";
import {
  DropdownMenuItem,
  DropdownMenuPortal,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
} from "@/ui/dropdown-menu";
import { StatusDot } from "@/ui/status-pill";
import { STATUS_TONE } from "@/panels/settings/pages/execution-hosts/paired";
import { PlatformIcon } from "@/panels/settings/pages/execution-hosts/PlatformIcon";
import {
  createAgentNode,
  createMachineTerminal,
  splitAgentMenu,
  type AddMenuContext,
} from "@/canvas/menus/add-menu";
import { openCheckoutDialog } from "./checkout-store";
import { resolveMachineLaunch } from "./launch";
import type { Machine } from "./machines";

/**
 * 新建菜单里的机器选择：每台机器一个子菜单「在 <机器> 上」，里面是终端与各家
 * Agent，最后一项「目录」打开检出对话框。选中后先确定项目在那台机器上的目录
 * （没登记就弹对话框），再在那里新建。离线的机器不能选。
 */
export function MachineMenu({
  ctx,
  machines,
  kind,
}: {
  ctx: AddMenuContext;
  machines: readonly Machine[];
  kind: "context" | "dropdown";
}) {
  const t = useT();
  const Sub = kind === "context" ? ContextMenuSub : DropdownMenuSub;
  const Trigger =
    kind === "context" ? ContextMenuSubTrigger : DropdownMenuSubTrigger;
  const Content =
    kind === "context" ? ContextMenuSubContent : DropdownMenuSubContent;
  // 子菜单进 Portal：父菜单有滚动裁切与入场动画留下的变换，不进 Portal 会被裁掉。
  const Portal = kind === "context" ? ContextMenuPortal : DropdownMenuPortal;
  const Item = kind === "context" ? ContextMenuItem : DropdownMenuItem;
  const Separator =
    kind === "context" ? ContextMenuSeparator : DropdownMenuSeparator;
  const split = React.useMemo(() => splitAgentMenu(ctx.agents), [ctx.agents]);
  const agents = [...split.builtin, ...split.shown];

  const start = async (
    machine: Machine,
    agent: (typeof agents)[number] | null,
  ) => {
    const launch = await resolveMachineLaunch(ctx.workspace, machine, t);
    if (launch === null) return;
    if (agent === null) createMachineTerminal(ctx, launch);
    else createAgentNode(ctx, agent, t, undefined, launch);
  };

  return (
    <>
      {machines.map((machine) => (
        <Sub key={machine.hostId}>
          <Trigger
            className="min-h-8 gap-2.5 px-2.5 data-disabled:pointer-events-none data-disabled:opacity-50"
            disabled={machine.status === "offline"}
            data-slot="machine-menu"
          >
            <PlatformIcon platform={machine.platform} className="size-4" />
            <span className="min-w-0 flex-1 truncate">
              {t("machines.on", { name: machine.name })}
            </span>
            {machine.status !== null && (
              <StatusDot
                tone={STATUS_TONE[machine.status]}
                size={6}
                label={t(`machines.status.${machine.status}`)}
              />
            )}
          </Trigger>
          <Portal>
            <Content>
              <Item
                className="min-h-8 gap-2.5 px-2.5"
                onSelect={() => void start(machine, null)}
              >
                <Terminal />
                <span className="min-w-0 flex-1 truncate">
                  {t("add.terminal")}
                </span>
              </Item>
              {agents.map((agent) => (
                <Item
                  key={agent.id}
                  className="min-h-8 gap-2.5 px-2.5"
                  onSelect={() => void start(machine, agent)}
                >
                  <Bot />
                  <span className="min-w-0 flex-1 truncate">{agent.label}</span>
                </Item>
              ))}
              <Separator />
              <Item
                className="min-h-8 gap-2.5 px-2.5"
                onSelect={() =>
                  openCheckoutDialog({ machine, workspaceId: ctx.workspace.id })
                }
              >
                <FolderInput />
                <span className="min-w-0 flex-1 truncate">
                  {t("machines.checkout")}
                </span>
              </Item>
            </Content>
          </Portal>
        </Sub>
      ))}
    </>
  );
}
