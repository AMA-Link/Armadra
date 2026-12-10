import { existsSync } from "node:fs";
import { join } from "node:path";

import { oneLine, validOid } from "../support";
import {
  type Operation,
  RepositoryService,
  type RepositoryContext,
  commandError,
} from "./service";
import { splitNul } from "./parse";
import type { RepositoryAction } from "./types";

/**
 * `mergeBranch`：汇合时把一个成员分支的顶端合进集成检出（设计稿 §4.3）。
 *
 * 与 `startMerge` 不同，它在**一个动作里做完**：干净就产出带两个父提交的 merge
 * commit；有冲突就收集冲突文件并 `merge --abort`，集成分支回到合并之前。所有权
 * 不记在进程内存里，所以重启之后也不会停在半个合并上。
 *
 * 集成检出只有 core 往里写，所以进入时先自愈：上次进程死在合并中留下 `MERGE_HEAD`
 * 就 abort；工作区不干净就 `reset --hard`、清掉未跟踪文件。
 *
 * 结果放在 `operation.outcome`，调用方读 {@link MergeBranchOutcome}。
 */

export type MergeBranchOutcome =
  | {
      readonly state: "merged";
      /** 新的 merge commit；顶端早已被包含时没有。 */
      readonly mergeOid: string | null;
      readonly contained: boolean;
      readonly headOid: string;
    }
  | {
      readonly state: "conflicted";
      readonly files: readonly string[];
      readonly truncated: boolean;
      readonly headOid: string;
    };

/** 冲突文件最多列这么多。 */
export const MAX_CONFLICT_FILES = 50;

type MergeAction = Extract<RepositoryAction, { kind: "mergeBranch" }>;

const IDENTITY = {
  GIT_AUTHOR_NAME: "Armadra",
  GIT_AUTHOR_EMAIL: "armadra@localhost",
  GIT_COMMITTER_NAME: "Armadra",
  GIT_COMMITTER_EMAIL: "armadra@localhost",
};

export async function mergeBranch(
  service: RepositoryService,
  context: RepositoryContext,
  action: MergeAction,
  operation: Operation,
): Promise<void> {
  const signal = operation.controller.signal;
  const directory = context.repository;
  const run = async (
    args: readonly string[],
    mutating = false,
    environment?: Readonly<Record<string, string>>,
  ): Promise<Buffer> => {
    const output = await service.output(
      directory,
      args,
      service.commandTimeoutMs,
      signal,
      {
        ...(environment === undefined ? {} : { environment }),
        ...(mutating
          ? {
              onMutationStarted: () => {
                operation.mutationStarted = true;
              },
            }
          : {}),
      },
    );
    if (output.status !== 0) throw commandError(output);
    return output.stdout;
  };
  const status = async (
    args: readonly string[],
    mutating = false,
  ): Promise<number | null> => {
    const output = await service.output(
      directory,
      args,
      service.commandTimeoutMs,
      signal,
      mutating
        ? {
            onMutationStarted: () => {
              operation.mutationStarted = true;
            },
          }
        : {},
    );
    return output.status;
  };
  const headOid = async (): Promise<string> => {
    const oid = oneLine(await run(["rev-parse", "--verify", "HEAD^{commit}"]));
    if (!validOid(oid)) throw new Error("HEAD is not a commit");
    return oid;
  };
  const finish = (outcome: MergeBranchOutcome): void => {
    operation.outcome = outcome;
  };

  // 自愈：残留的合并 abort；工作区不干净就整理干净（这条检出里没有人的东西）。
  const gitDir = oneLine(
    await run(["rev-parse", "--path-format=absolute", "--git-dir"]),
  );
  if (existsSync(join(gitDir, "MERGE_HEAD"))) {
    await run(["merge", "--abort"], true);
  }
  const dirty = await run([
    "status",
    "--porcelain=v1",
    "-z",
    "--untracked-files=all",
  ]);
  if (dirty.length > 0) {
    await run(["reset", "--hard", "HEAD"], true);
    await run(["clean", "-fdq"], true);
  }

  const before = await headOid();
  // 顶端早已在集成分支里：什么都不用合。
  if (
    (await status([
      "merge-base",
      "--is-ancestor",
      action.targetOid,
      before,
    ])) === 0
  ) {
    finish({
      state: "merged",
      mergeOid: null,
      contained: true,
      headOid: before,
    });
    return;
  }

  const message = `Merge ${oneLine(Buffer.from(action.branch))}`;
  const merge = await service.output(
    directory,
    [
      "-c",
      "rerere.enabled=false",
      "merge",
      "--no-ff",
      "--no-edit",
      "--no-autostash",
      "--no-overwrite-ignore",
      "-m",
      message,
      "--",
      action.targetOid,
    ],
    service.commandTimeoutMs,
    signal,
    {
      environment: IDENTITY,
      onMutationStarted: () => {
        operation.mutationStarted = true;
      },
    },
  );
  if (merge.status === 0) {
    const mergeOid = await headOid();
    // 两个父提交，第二个就是那个顶端；否则不是我们要的合并。
    const parents = oneLine(
      await run(["rev-list", "--parents", "-n", "1", "HEAD"]),
    )
      .split(" ")
      .slice(1);
    if (parents.length !== 2 || parents[1] !== action.targetOid) {
      throw new Error("Merge did not produce a two-parent commit");
    }
    finish({ state: "merged", mergeOid, contained: false, headOid: mergeOid });
    return;
  }

  // 失败：有未合并路径就是冲突。收集文件、abort、核对回到了合并之前。
  const unmerged = splitNul(
    await run(["diff", "--name-only", "--diff-filter=U", "-z"]),
  )
    .filter((path) => path.length > 0)
    .map((path) => path.toString("utf8"));
  const merging = existsSync(join(gitDir, "MERGE_HEAD"));
  if (merging) await run(["merge", "--abort"], true);
  if (unmerged.length === 0) {
    // 不是冲突（例如 hook 拒绝）：已经收拾回去了，如实报错。
    throw commandError(merge);
  }
  const after = await headOid();
  if (after !== before) {
    throw new Error("Merge abort did not restore the integration branch");
  }
  finish({
    state: "conflicted",
    files: unmerged.slice(0, MAX_CONFLICT_FILES),
    truncated: unmerged.length > MAX_CONFLICT_FILES,
    headOid: after,
  });
}
