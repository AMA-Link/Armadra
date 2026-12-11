/**
 * 配对主机上的 ACP（契约 §150；跨机器 Agent 批 W4）。
 *
 * 适配器经目标机 Worker 的 `proc.*` 起在目标机上（`remote/process-worker.ts`），
 * 本机拿到的是一个流句柄（{@link AcpStreamTransport}），ACP 的 stdin / stdout 就是
 * 那条流；`host.ts` 的协商、开会话、接回、模式与模型一行不改。
 *
 *   * 进程只有「程序 + 参数数组 + 环境」，不经 shell（SSH 那条路的 `/bin/sh -c`
 *     拼接与引号限制都没有），所以 Windows 目标机同样可用；程序按目标机的规则
 *     解析（PATH、`.cmd` 包装）；
 *   * 环境只带 `remoteEnv`（节点身份与注入的变量），本机的环境不会过去；值不进
 *     错误消息；
 *   * 准入在目标机：配对模式的 Worker 要 `host:execute` 与 `host.allowExecute`
 *     两道门；被拒时答 `acp_spawn_failed` 并写明哪一道；
 *   * 链路断了，适配器随 Worker 一起没了：`AcpProcess` 的退出不是被要求的，
 *     上层照「驱动意外退出」走已有的复活路径（同一行起下一代并接回会话）。
 */

import {
  type RemoteProcess,
  type RemoteSpawn,
  RemoteProcesses,
} from "../remote/process-worker-client";
import type { AcpAdapter } from "./adapters";
import { AcpError } from "./client";
import {
  type AcpAdapterStart,
  type AcpHostSession,
  type AcpStreamTransport,
  startAdapter,
} from "./host";

type EnvPairs = readonly (readonly [string, string])[];

/** 起远端进程的那一个动作；缺省走装配好的 Worker 连接，测试换成替身。 */
export type PairedSpawn = (
  hostId: string,
  spawn: RemoteSpawn,
) => Promise<RemoteProcess>;

let shared: RemoteProcesses | undefined;

/** 缺省：经 `execute.ts` 的远端调用与连接事件。 */
const defaultSpawn: PairedSpawn = async (hostId, spawn) => {
  shared ??= new RemoteProcesses();
  return await shared.spawn(hostId, spawn);
};

function statusOf(failure: unknown): number | undefined {
  const status = (failure as { status?: unknown } | null)?.status;
  return typeof status === "number" ? status : undefined;
}

function codeOf(failure: unknown): string | undefined {
  const code = (failure as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : undefined;
}

/** Worker 的拒绝换成 ACP 的码（路由原样答出，契约 §14.1）。 */
export function acpErrorOf(failure: unknown, program: string): AcpError {
  if (failure instanceof AcpError) return failure;
  const code = codeOf(failure);
  if (statusOf(failure) === 501) {
    return new AcpError(
      "acp_unsupported",
      "The Worker on this host is too old to run ACP agents",
    );
  }
  if (code === "program_not_found") {
    return new AcpError(
      "acp_not_installed",
      `${program} is not installed on that host`,
    );
  }
  if (code === "cwd_missing") {
    return new AcpError(
      "acp_cwd_missing",
      "working directory does not exist on that host",
    );
  }
  if (code === "host_forbidden" || code === "host_disabled") {
    return new AcpError(
      "acp_spawn_failed",
      code === "host_disabled"
        ? "That host does not allow running agents (host.allowExecute is off)"
        : "This link has no host:execute permission",
      { reason: code },
    );
  }
  const message = failure instanceof Error ? failure.message : String(failure);
  return new AcpError(
    "acp_spawn_failed",
    `Could not start ${program} on that host: ${message}`,
  );
}

/** 经配对主机的 Worker 起进程的 stream 传输。 */
export function pairedTransport(
  hostId: string,
  spawn: PairedSpawn = defaultSpawn,
): AcpStreamTransport {
  return {
    kind: "stream",
    open: async (command) => {
      const env: [string, string][] = [];
      for (const [name, value] of Object.entries(command.env ?? {})) {
        if (typeof value === "string") env.push([name, value]);
      }
      try {
        return await spawn(hostId, {
          program: command.program,
          args: command.args,
          cwd: command.cwd,
          env,
        });
      } catch (failure) {
        throw acpErrorOf(failure, command.program);
      }
    },
  };
}

export interface AcpPairedStart extends Omit<
  AcpAdapterStart,
  "transport" | "env" | "cwd"
> {
  readonly hostId: string;
  /** 目标机上的工作目录。 */
  readonly cwd: string;
  /** 设给适配器的变量（节点身份、注入、自定义条目的 `env`）；只这些会过去。 */
  readonly remoteEnv?: EnvPairs;
  readonly spawn?: PairedSpawn;
}

/** 在配对主机上起适配器并开好会话。失败一律是 {@link AcpError}。 */
export async function startPairedAdapter(
  adapter: AcpAdapter,
  options: AcpPairedStart,
): Promise<AcpHostSession> {
  const { hostId, remoteEnv = [], spawn: given, ...rest } = options;
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of remoteEnv) env[name] = value;
  return await startAdapter(adapter, {
    ...rest,
    env,
    transport: pairedTransport(hostId, given),
  });
}
