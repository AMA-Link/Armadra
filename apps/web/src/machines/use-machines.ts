import * as React from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";

import { localRuntimeApi } from "@/api/client";
import { onWorkspaceEvent } from "@/api/events";
import { LOCAL_SOURCE_ID, currentSource, localSource } from "@/api/source";
import { lk } from "@/panels/settings/local-key";
import { type Machine, machinesOf } from "./machines";

const EMPTY: readonly Machine[] = [];

/**
 * 画布上能选的机器。读的是本机 core 的执行主机表，所以只在工作空间属于本机时
 * 才有；连接起落（`host.status`）时重读，节点头与菜单随之变。`enabled` 为假时
 * 不发请求（没有远端节点的画布不必问）。
 */
export function useMachines(enabled = true): readonly Machine[] {
  const client = useQueryClient();
  const local = currentSource().sourceId === LOCAL_SOURCE_ID;
  const hosts = useQuery({
    queryKey: lk("execution-hosts"),
    queryFn: () => localRuntimeApi.executionHosts(),
    retry: false,
    staleTime: 30_000,
    enabled: enabled && local,
  });
  React.useEffect(() => {
    if (!enabled || !local) return undefined;
    return onWorkspaceEvent(
      "host.status",
      (_event, sourceId) => {
        if (sourceId === localSource.sourceId)
          void client.invalidateQueries({ queryKey: lk("execution-hosts") });
      },
      { allSources: true },
    );
  }, [client, enabled, local]);
  const data = hosts.data;
  return React.useMemo(
    () => (data === undefined ? EMPTY : machinesOf(data)),
    [data],
  );
}
