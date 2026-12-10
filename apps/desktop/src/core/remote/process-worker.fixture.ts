/**
 * 把 Worker 的 `proc.*` 与控制端的 {@link RemoteProcesses} 接成一个回路（只给测试
 * 用）：请求直接调 Worker 操作表，Worker 推的帧原样交给控制端的监听——帧格式与
 * 序号都是真的，只是不经 stdio。
 */

import type { RemoteListener } from "./execute";
import { OPERATIONS } from "./operations";
import {
  type ProcCall,
  type RemoteProcesses,
  RemoteProcesses as Processes,
} from "./process-worker-client";
import { type RemotePush, WorkerSession } from "./session";

export interface ProcLoopback {
  readonly hostId: string;
  readonly client: RemoteProcesses;
  readonly session: WorkerSession;
  readonly calls: { operation: string; root: string }[];
  /** 帧在送给控制端之前先过这里；答 `false` 就丢掉（模拟丢帧）。 */
  filter: (event: RemotePush) => boolean;
  /** 控制连接断开：控制端收到 `disconnected`，Worker 会话收尾。 */
  drop(): Promise<void>;
}

export function procLoopback(
  hostId = "p-test",
  mode: "ssh" | "paired" = "ssh",
): ProcLoopback {
  const listeners = new Set<RemoteListener>();
  const loop: ProcLoopback = {
    hostId,
    calls: [],
    filter: () => true,
    session: new WorkerSession((event) => {
      if (!loop.filter(event)) return;
      for (const listener of [...listeners]) {
        listener.event?.(hostId, "control", event);
      }
    }),
    client: undefined as never,
    drop: async () => {
      await loop.session.dispose();
      for (const listener of [...listeners]) {
        listener.disconnected?.(hostId, "control");
      }
    },
  };
  const call: ProcCall = async (target, operation, root, args) => {
    if (target !== hostId) throw new Error(`unknown host ${target}`);
    loop.calls.push({ operation, root });
    const entry = OPERATIONS[operation];
    if (entry === undefined) throw new Error(`unknown operation ${operation}`);
    return await entry.run(
      {
        service: {} as never,
        freshDiscovery: false,
        session: loop.session,
        workerMode: mode,
      },
      root,
      args,
    );
  };
  (loop as { client: RemoteProcesses }).client = new Processes({
    call,
    listen: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  });
  return loop;
}
