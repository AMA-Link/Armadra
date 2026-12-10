import { existsSync } from "node:fs";
import { join } from "node:path";

import { canonicalize, resolveInRoot } from "../../workspaces/roots";
import { oneLine, validOid } from "../support";
import { BASELINE_REF_PREFIX, validBaselineSlug } from "./baseline";
import { splitNul } from "./parse";
import {
  type Operation,
  RepositoryService,
  type RepositoryContext,
  commandError,
} from "./service";
import type { RepositoryAction } from "./types";
import { worktreeRecords } from "./worktrees";

/**
 * 回收（Armadra#1141，设计稿 R6）：Armadra 自己建的检出、分支与派发基线 ref。
 *
 * 两个核心内部动作（不在 HTTP schema 里），都只在**仓库锁里**重新核对再动手，
 * 不信调用方读到的旧状态：
 *
 *   * `reclaimWorktree`：检出登记在册、干净（忽略的文件不算）、没有合并 / 变基
 *     进行中、没上锁、HEAD 仍是调用方看到的那一个、顶端的提交已经在别处（别的
 *     本地分支、远端分支或主检出的 HEAD）或就是起点快照，才 `worktree remove`；
 *     给了分支名时，检出移走后分支同样满足「提交在别处」才删。任何一条不成立就
 *     原样留着，把原因写进结果，不当作失败。
 *   * `dropBaseline`：删 `refs/armadra/baseline/<名字>`，只认合法的名字。
 *
 * 用户自己建的 worktree、分支与 ref 不经过这里：调用方只传 Armadra 记过账的。
 * 结果放在 `operation.outcome`。
 */

type ReclaimKept =
  | "HEAD_CHANGED"
  | "BRANCH_MISMATCH"
  | "DIRTY"
  | "IN_PROGRESS"
  | "LOCKED"
  | "MAIN_CHECKOUT"
  | "UNMERGED"
  | "BRANCH_IN_USE";

export interface ReclaimOutcome {
  /** `absent`：检出本来就不在册（已被人移走），没有可回收的。 */
  readonly worktree: "removed" | "absent" | "kept";
  /** `none`：没要求删分支；`absent`：分支已经没有。 */
  readonly branch: "deleted" | "absent" | "kept" | "none";
  readonly reason?: ReclaimKept;
}

export interface DropBaselineOutcome {
  readonly dropped: number;
}

type ReclaimAction = Extract<RepositoryAction, { kind: "reclaimWorktree" }>;
type DropAction = Extract<RepositoryAction, { kind: "dropBaseline" }>;

const PROGRESS_MARKERS = [
  "MERGE_HEAD",
  "CHERRY_PICK_HEAD",
  "REVERT_HEAD",
  "rebase-merge",
  "rebase-apply",
];

export function validateReclaim(action: ReclaimAction): string | undefined {
  if (action.expectedOid !== null && !validOid(action.expectedOid))
    return "Expected worktree HEAD must be an object ID";
  if (action.anchorOid !== null && !validOid(action.anchorOid))
    return "Anchor must be an object ID";
  return undefined;
}

export function validateDrop(action: DropAction): string | undefined {
  if (action.slugs.length > 64) return "At most 64 baseline names at a time";
  for (const slug of action.slugs) {
    if (!validBaselineSlug(slug)) return "Baseline name is invalid";
  }
  return undefined;
}

export async function reclaimWorktree(
  service: RepositoryService,
  context: RepositoryContext,
  action: ReclaimAction,
  operation: Operation,
): Promise<void> {
  const signal = operation.controller.signal;
  const optional = async (
    directory: string,
    args: readonly string[],
  ): Promise<string | undefined> => {
    const output = await service.output(
      directory,
      args,
      Math.min(service.commandTimeoutMs, 15_000),
      signal,
    );
    if (output.status !== 0) return undefined;
    const text = oneLine(output.stdout);
    return text === "" ? undefined : text;
  };
  /** 这个提交别处还有没有：别的本地 / 远端分支、主检出的 HEAD，或就是起点快照。 */
  const preserved = async (
    oid: string,
    ownBranch: string | null,
  ): Promise<boolean> => {
    if (action.anchorOid !== null && oid === action.anchorOid) return true;
    const refs = await service.read(
      context.repository,
      [
        "for-each-ref",
        "--contains",
        oid,
        "--format=%(refname)",
        "refs/heads",
        "refs/remotes",
      ],
      signal,
    );
    const own = ownBranch === null ? undefined : `refs/heads/${ownBranch}`;
    const others = oneLineList(refs).filter((name) => name !== own);
    if (others.length > 0) return true;
    const output = await service.output(
      context.repository,
      ["merge-base", "--is-ancestor", oid, "HEAD"],
      Math.min(service.commandTimeoutMs, 15_000),
      signal,
    );
    return output.status === 0;
  };
  const finish = (outcome: ReclaimOutcome): void => {
    operation.outcome = outcome;
  };

  const target = resolveInRoot(context.workspaceRoot, action.path);
  const records = await worktreeRecords(service, context, signal);
  const record = records.find((entry) => {
    try {
      return canonicalize(entry.path) === canonicalize(target);
    } catch {
      return entry.path === target;
    }
  });
  let worktree: ReclaimOutcome["worktree"] = "absent";
  if (record !== undefined && !record.bare) {
    const keep = (reason: ReclaimKept): void =>
      finish({ worktree: "kept", branch: "none", reason });
    if (record.isMain) return keep("MAIN_CHECKOUT");
    if (record.locked) return keep("LOCKED");
    if (record.prunable) {
      // 目录已经没了：只剩登记，清掉登记不丢任何东西。
      await service.mutate(context, ["worktree", "prune"], operation);
      worktree = "absent";
    } else {
      if (
        action.expectedOid !== null &&
        record.headOid !== action.expectedOid
      ) {
        return keep("HEAD_CHANGED");
      }
      if (
        action.expectedBranch !== null &&
        record.branch !== action.expectedBranch
      ) {
        return keep("BRANCH_MISMATCH");
      }
      const gitDir = await optional(target, [
        "rev-parse",
        "--path-format=absolute",
        "--git-dir",
      ]);
      if (
        gitDir !== undefined &&
        PROGRESS_MARKERS.some((name) => existsSync(join(gitDir, name)))
      ) {
        return keep("IN_PROGRESS");
      }
      // 忽略的文件（构建产物、依赖）不算脏：回收的就是它们所在的目录。
      const status = await service.read(
        target,
        ["status", "--porcelain=v1", "-z", "--untracked-files=all"],
        signal,
      );
      if (splitNul(status).length > 0) return keep("DIRTY");
      if (
        record.headOid === null ||
        !(await preserved(record.headOid, record.branch))
      ) {
        return keep("UNMERGED");
      }
      await service.mutate(
        context,
        ["worktree", "remove", "--", target],
        operation,
      );
      worktree = "removed";
    }
  }

  if (action.branch === null) {
    finish({ worktree, branch: "none" });
    return;
  }
  const ref = `refs/heads/${action.branch}`;
  const tip = await optional(context.repository, [
    "rev-parse",
    "--verify",
    "--quiet",
    `${ref}^{commit}`,
  ]);
  if (tip === undefined || !validOid(tip)) {
    finish({ worktree, branch: "absent" });
    return;
  }
  // 还有别的检出签着它（不是刚移走的那一条）：不动。
  const others = (await worktreeRecords(service, context, signal)).some(
    (entry) => !entry.bare && entry.branch === action.branch,
  );
  if (others) {
    finish({ worktree, branch: "kept", reason: "BRANCH_IN_USE" });
    return;
  }
  if (!(await preserved(tip, action.branch))) {
    finish({ worktree, branch: "kept", reason: "UNMERGED" });
    return;
  }
  await service.mutate(
    context,
    ["branch", "--delete", "--force", "--", action.branch],
    operation,
  );
  finish({ worktree, branch: "deleted" });
}

function oneLineList(buffer: Buffer): string[] {
  return buffer
    .toString("utf8")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
}

export async function dropBaseline(
  service: RepositoryService,
  context: RepositoryContext,
  action: DropAction,
  operation: Operation,
): Promise<void> {
  const signal = operation.controller.signal;
  let dropped = 0;
  for (const slug of action.slugs) {
    const ref = `${BASELINE_REF_PREFIX}${slug}`;
    const there = await service.output(
      context.repository,
      ["rev-parse", "--verify", "--quiet", ref],
      Math.min(service.commandTimeoutMs, 15_000),
      signal,
    );
    if (there.status !== 0) continue;
    const output = await service.output(
      context.repository,
      ["update-ref", "-d", ref],
      service.commandTimeoutMs,
      signal,
      {
        onMutationStarted: () => {
          operation.mutationStarted = true;
        },
      },
    );
    if (output.status !== 0) throw commandError(output);
    dropped += 1;
  }
  operation.outcome = { dropped } satisfies DropBaselineOutcome;
}
