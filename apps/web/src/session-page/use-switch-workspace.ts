import * as React from "react";

import { useOpenWorkspace } from "@/app/workspace-actions";
import { useWorkspacesQuery } from "@/app/workspaces-query";
import { useSessionPage, type StartingSession } from "./store";

/**
 * 在会话页里换到另一个工作空间：页面保持打开（`afterSwitch`），可选地带上刚在
 * 那里起的会话，换完之后选中它。目标就是当前工作空间时什么都不换。
 */
export function useSwitchSessionWorkspace() {
  const { data } = useWorkspacesQuery();
  const openWorkspace = useOpenWorkspace();
  return React.useCallback(
    (workspaceId: string, starting?: StartingSession): boolean => {
      const target = data?.find((workspace) => workspace.id === workspaceId);
      if (target === undefined) return false;
      useSessionPage.getState().setAfterSwitch({ workspaceId, starting });
      openWorkspace(target);
      return true;
    },
    [data, openWorkspace],
  );
}
