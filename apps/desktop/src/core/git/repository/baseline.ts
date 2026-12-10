import { copyFileSync, existsSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";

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
 * `captureBaseline`：派发时把派发者检出里未提交的改动拍成一个快照提交（设计稿
 * §3.3），新 worktree 从它起，成员在自己的检出里就能看到那些改动。
 *
 * 快照是一棵「HEAD 加上工作区里的一切」的树：在索引的副本上 `add -A`、
 * `write-tree`、`commit-tree -p HEAD`。派发者的索引、工作区与分支一个字节都不
 * 动；`add`、`write-tree`、`commit-tree`、`update-ref` 都不触发仓库的 hook。
 * 快照对象用 `refs/armadra/baseline/<名字>` 保住，免得被回收。
 *
 * 做不成快照的情形都退回 HEAD 并写明原因，不当作失败：派发不该因为快照而拒绝。
 * 结果放在 `operation.outcome`，调用方读 {@link BaselineOutcome}。
 */

export interface BaselineOutcome {
  /** 新 worktree 的起点；没有提交的仓库是 null。 */
  readonly oid: string | null;
  readonly head: string | null;
  readonly carried: boolean;
  /** 没带上改动的原因（`carried` 为假时）。 */
  readonly reason?:
    "UNBORN" | "IN_PROGRESS" | "CLEAN" | "UNTRACKED_TOO_LARGE" | "NO_CARRY";
}

/** 未跟踪文件合计上限。 */
export const MAX_UNTRACKED_BYTES = 64 * 1024 * 1024;
export const MAX_UNTRACKED_FILES = 5_000;

export const BASELINE_REF_PREFIX = "refs/armadra/baseline/";

const SLUG = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export function validBaselineSlug(value: unknown): value is string {
  return typeof value === "string" && SLUG.test(value) && !value.endsWith(".");
}

type CaptureAction = Extract<RepositoryAction, { kind: "captureBaseline" }>;

const IDENTITY = {
  GIT_AUTHOR_NAME: "Armadra",
  GIT_AUTHOR_EMAIL: "armadra@localhost",
  GIT_COMMITTER_NAME: "Armadra",
  GIT_COMMITTER_EMAIL: "armadra@localhost",
};

export async function captureBaseline(
  service: RepositoryService,
  context: RepositoryContext,
  action: CaptureAction,
  operation: Operation,
): Promise<void> {
  const signal = operation.controller.signal;
  const directory = context.repository;
  const run = async (
    args: readonly string[],
    environment?: Readonly<Record<string, string>>,
    mutating = false,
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
  const optional = async (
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
  const pin = async (oid: string): Promise<void> => {
    for (const slug of action.slugs) {
      await run(
        ["update-ref", `${BASELINE_REF_PREFIX}${slug}`, oid],
        undefined,
        true,
      );
    }
  };
  const finish = (outcome: BaselineOutcome): void => {
    operation.outcome = outcome;
  };

  const head = await optional([
    "rev-parse",
    "--verify",
    "--quiet",
    "HEAD^{commit}",
  ]);
  if (head === undefined || !validOid(head)) {
    finish({ oid: null, head: null, carried: false, reason: "UNBORN" });
    return;
  }
  if (!action.carry) {
    await pin(head);
    finish({ oid: head, head, carried: false, reason: "NO_CARRY" });
    return;
  }

  // 合并、变基、拣选进行中或有未合并路径：树不是人想要的那一份，不拍。
  const gitDir = await optional([
    "rev-parse",
    "--path-format=absolute",
    "--git-dir",
  ]);
  const inProgress =
    gitDir !== undefined &&
    [
      "MERGE_HEAD",
      "CHERRY_PICK_HEAD",
      "REVERT_HEAD",
      "rebase-merge",
      "rebase-apply",
    ].some((name) => existsSync(join(gitDir, name)));
  const unmerged = (await run(["ls-files", "-u", "-z"])).length > 0;
  if (inProgress || unmerged) {
    await pin(head);
    finish({ oid: head, head, carried: false, reason: "IN_PROGRESS" });
    return;
  }

  const status = await service.output(
    directory,
    ["status", "--porcelain=v1", "-z", "--untracked-files=all"],
    Math.min(service.commandTimeoutMs, 60_000),
    signal,
    { stdoutLimit: 4 * 1024 * 1024, truncateStdout: true },
  );
  if (status.truncated !== true && status.status !== 0) {
    throw commandError(status);
  }
  const entries = splitNul(status.stdout).map((entry) =>
    entry.toString("utf8"),
  );
  if (entries.length === 0 && status.truncated !== true) {
    await pin(head);
    finish({ oid: head, head, carried: false, reason: "CLEAN" });
    return;
  }
  // 未跟踪文件合计：个数与字节数都有上限，超了就不带（避免把构建产物拍进去）。
  let untrackedFiles = 0;
  let untrackedBytes = 0;
  for (const entry of entries) {
    if (!entry.startsWith("?? ")) continue;
    untrackedFiles += 1;
    try {
      untrackedBytes += statSync(join(directory, entry.slice(3))).size;
    } catch {
      // 读不到的当 0
    }
  }
  if (
    status.truncated === true ||
    untrackedFiles > MAX_UNTRACKED_FILES ||
    untrackedBytes > MAX_UNTRACKED_BYTES
  ) {
    await pin(head);
    finish({
      oid: head,
      head,
      carried: false,
      reason: "UNTRACKED_TOO_LARGE",
    });
    return;
  }

  const indexPath = await optional([
    "rev-parse",
    "--path-format=absolute",
    "--git-path",
    "index",
  ]);
  if (indexPath === undefined) throw new Error("no index path");
  const copy = join(dirname(indexPath), `armadra-carry-${randomUUID()}.index`);
  try {
    if (existsSync(indexPath)) copyFileSync(indexPath, copy);
    const indexEnv = { GIT_INDEX_FILE: copy };
    await run(["add", "-A", "--", "."], indexEnv, true);
    const tree = oneLine(await run(["write-tree"], indexEnv, true));
    if (!validOid(tree)) throw new Error("write-tree answered no tree");

    const headTree = await optional(["rev-parse", "--verify", "HEAD^{tree}"]);
    if (tree === headTree) {
      await pin(head);
      finish({ oid: head, head, carried: false, reason: "CLEAN" });
      return;
    }
    // 同一棵树、同一个父提交的快照已经有了（同一次运行里的另一个成员）：复用。
    let oid: string | undefined;
    for (const candidate of action.reuse) {
      if (!validOid(candidate)) continue;
      const candidateTree = await optional([
        "rev-parse",
        "--verify",
        "--quiet",
        `${candidate}^{tree}`,
      ]);
      const candidateParent = await optional([
        "rev-parse",
        "--verify",
        "--quiet",
        `${candidate}^`,
      ]);
      if (candidateTree === tree && candidateParent === head) {
        oid = candidate;
        break;
      }
    }
    oid ??= oneLine(
      await run(
        ["commit-tree", tree, "-p", head, "-m", "armadra: dispatch snapshot"],
        IDENTITY,
        true,
      ),
    );
    if (!validOid(oid)) throw new Error("commit-tree answered no commit");
    await pin(oid);
    finish({ oid, head, carried: true });
  } finally {
    rmSync(copy, { force: true });
  }
}
