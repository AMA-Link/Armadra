import type { BackendKind } from "./backend";
import type { EnvPairs } from "./environment";

/**
 * 管理器两个起会话入口的请求形状（`TerminalManager.spawn` / `revive`），单独
 * 一个文件只为让 `manager.ts` 不超过仓库的单文件上限；`manager.ts` 原样再导出。
 */

export interface SpawnRequest {
  readonly workspaceId: string;
  readonly cwd: string;
  readonly shell?: string | undefined;
  readonly command?: string | undefined;
  readonly args?: readonly string[];
  readonly kind?: string;
  readonly ownerNodeId?: string | undefined;
  readonly agentId?: string | undefined;
  readonly env?: EnvPairs;
  /**
   * `ssh: { hostId }` — this session runs `ssh …` instead of a shell.
   *
   * It travels as an extra field on the spec rather than as a decision here:
   * the manager does not know what an SSH host is, and the backend decorator
   * that does (`ssh/backend.ts`) rewrites the command from the *stored* host.
   * A spec without it passes through every backend untouched, which is what
   * lets one decorated backend serve every terminal.
   */
  readonly sshHostId?: string | undefined;
  /**
   * 会话开在这台配对主机上（`p-<sourceId>`，契约 §152）：用 `worker` 后端，
   * PTY 在目标机上。给了它就不能再给 `sshHostId`。
   */
  readonly workerHostId?: string | undefined;
  /**
   * The backend to create this session with; the effective one when absent.
   * Only `acp` is ever named (`core/acp`): a node driven over ACP is the same
   * row in the same table, created by a different backend.
   */
  readonly backend?: BackendKind | undefined;
}

/** {@link TerminalManager.revive} 的选项。 */
export interface ReviveOptions {
  /** 不止休眠的行：任何已经结束的行都可以在原地起下一代。 */
  readonly ended?: boolean;
  /** 下一代用哪个后端；缺省是这一行原来的（ACP 仍是 ACP）。 */
  readonly backend?: BackendKind;
  /** 下一代跑的程序；`null` = 只起 shell。缺省沿用行上的。 */
  readonly command?: string | null;
  /**
   * 下一代经 `ssh` 起在这台执行主机上（SSH 节点从 ACP 切回终端）。行上不存
   * 主机，所以由调用方按节点数据点名；缺席就是本机。
   */
  readonly sshHostId?: string | undefined;
  /** 下一代开在这台配对主机上（`worker` 后端）；缺席就不是配对节点。 */
  readonly workerHostId?: string | undefined;
  /** 这一代的起点目录；缺省沿用行上的（行上的不改）。 */
  readonly cwd?: string | undefined;
}
