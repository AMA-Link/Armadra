/**
 * ACP 适配器进程的传输（契约 §26 的 SSH 小节、§150）与起进程的那一步。
 */

import {
  AcpProcess,
  type AcpSpawnOptions,
  type AcpStreamHandle,
} from "./client";

/**
 * 适配器进程实际怎么起（契约 §26 的 SSH 小节、§150）。两种形态：
 *
 * - **argv 改写**（缺省的函数形态）：缺省在本机直接起 `program args`；SSH 节点换成
 *   `ssh … -- 目的主机 <远端命令>`，stdio 照旧是 ACP 的传输。`cwd` 是会话的工作目录
 *   （`session/new` 用它），答复里的 `cwd` 只是本机子进程的起点；
 * - **stream**（{@link AcpStreamTransport}）：进程在别的机器上已经由那边起好
 *   （配对主机经 Worker 的 `proc.*`），本机拿到的是一个流句柄。
 */
export type AcpArgvTransport = (command: {
  readonly program: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv | undefined;
}) => {
  readonly program: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env?: NodeJS.ProcessEnv;
};

/** stream 传输交回的进程：本机只有流，没有进程号可用。 */
export type AcpStreamProcess = AcpStreamHandle;

export interface AcpStreamTransport {
  readonly kind: "stream";
  /**
   * 在别处起进程。`env` 只是要叠在那台机器自己环境上的变量，本机的环境不会过去。
   * 起不来抛 {@link AcpError}。
   */
  open(command: {
    readonly program: string;
    readonly args: readonly string[];
    readonly cwd: string;
    readonly env: NodeJS.ProcessEnv | undefined;
  }): Promise<AcpStreamProcess>;
}

export type AcpTransport = AcpArgvTransport | AcpStreamTransport;

export function isStreamTransport(
  transport: AcpTransport | undefined,
): transport is AcpStreamTransport {
  return typeof transport === "object" && transport?.kind === "stream";
}

/**
 * 起适配器进程：本机（含 argv 改写过的 SSH）同步起；stream 传输先在别处起，再
 * 接成同一个 {@link AcpProcess}。
 */
export async function spawnVia(
  transport: AcpTransport | undefined,
  spawnOptions: AcpSpawnOptions,
): Promise<AcpProcess> {
  if (!isStreamTransport(transport)) return AcpProcess.spawn(spawnOptions);
  const stream = await transport.open({
    program: spawnOptions.program,
    args: spawnOptions.args,
    cwd: spawnOptions.cwd,
    env: spawnOptions.env,
  });
  return AcpProcess.attach(stream, spawnOptions);
}
