import { useQueryClient } from "@tanstack/react-query";
import { useMemo } from "react";
import type { Workspace } from "@armadra/shared";

import { AddMenuContent } from "@/canvas/menus/AddMenuContent";
import { lk } from "@/panels/settings/local-key";

import { useT } from "@/app/preferences-store";
import { HostOfflineCover } from "@/machines/HostOfflineCover";
import { CheckoutDialog } from "@/machines/CheckoutDialog";
import { MachineChip } from "@/machines/MachineChip";
import { openCheckoutDialog } from "@/machines/checkout-store";
import type { Machine } from "@/machines/machines";
import { Button } from "@/ui/button";
import { Card } from "@/ui/card";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from "@/ui/dropdown-menu";
import {
  CANVAS_HOSTS,
  CANVAS_MACHINES,
  FAKE_CHECKOUT_API,
} from "../fixtures/machines";

const WORKSPACE = {
  id: "showcase",
  name: "armadra",
  rootPath: "/Users/dev/armadra",
  executionHostId: "",
} as unknown as Workspace;
const AGENTS = [
  {
    id: "claude",
    label: "Claude Code",
    kind: "builtin",
    resolvedPath: "/bin/claude",
  },
  { id: "codex", label: "Codex", kind: "builtin", resolvedPath: "/bin/codex" },
] as never;

/** 节点头的样子：Agent 名、机器标识；机器离线时节点体盖「主机离线」。 */
function NodeHead({ machine }: { machine: Machine }) {
  const offline = machine.status === "offline";
  return (
    <Card className="w-72 gap-0 overflow-hidden p-0">
      <div className="flex h-[34px] items-center gap-2 border-b px-3 text-body">
        <span className="min-w-0 flex-1 truncate">Claude Code</span>
        <MachineChip machine={machine} />
      </div>
      <div className="relative h-20 bg-card">
        <div className="p-3 font-mono text-meta text-muted-foreground">
          C:\src\armadra&gt;
        </div>
        {offline ? <HostOfflineCover name={machine.name} /> : null}
      </div>
    </Card>
  );
}

/** W7b：新建菜单选机器、检出目录对话框、节点头的机器标识与离线覆盖。 */
export function MachinesCanvasSamples() {
  const t = useT();
  const machine = CANVAS_MACHINES[0]!;
  // 菜单读的是执行主机表的查询缓存：展示页没有 core，直接把假数据放进去。
  const client = useQueryClient();
  useMemo(() => {
    client.setQueryData(lk("execution-hosts"), CANVAS_HOSTS);
  }, [client]);
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <div className="flex flex-wrap items-start gap-4">
        {CANVAS_MACHINES.map((entry) => (
          <NodeHead key={entry.hostId} machine={entry} />
        ))}
      </div>
      <div className="flex items-start gap-4">
        <div className="h-[600px] w-64">
          <DropdownMenu open modal={false}>
            <DropdownMenuTrigger asChild>
              <Button variant="outline" size="sm">
                {t("dock.add")}
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" side="bottom" className="w-64">
              <AddMenuContent
                kind="dropdown"
                ctx={{
                  addNode: () => "",
                  position: { x: 0, y: 0 },
                  workspace: WORKSPACE,
                  agents: AGENTS,
                }}
              />
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
        <Button
          variant="outline"
          onClick={() =>
            openCheckoutDialog({ machine, workspaceId: "showcase" })
          }
        >
          {t("machines.checkout")}
        </Button>
      </div>
      <CheckoutDialog api={FAKE_CHECKOUT_API} />
    </div>
  );
}
