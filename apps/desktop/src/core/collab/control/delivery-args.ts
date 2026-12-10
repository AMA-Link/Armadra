import type { BaselineSnapshot } from "./worktree";
import { type DispatchWarning } from "../delivery/plan";
import { type Args, Refusal } from "../refusals";
import type { CollabContext } from "../service";
import { runItems } from "../../workflow/task-runs";
import { isWorkflowTask } from "../../workflow/step-ids";
import { validTaskId } from "./wait";

/**
 * `open-agent` 与 `team` 共用的派发小件（设计稿 §3）：运行 id、只拍一次的快照、
 * 同运行里别人的归属与基线、答复里的 `expect` 与警告句。
 */

/** `--run`：同一次并行派发共用的运行 id，形状同 `--task-id`。 */
export function readRunId(args: Args): string | undefined {
  const wanted = args.text("run");
  if (wanted === undefined) return undefined;
  if (!validTaskId(wanted)) {
    throw Refusal.badRequest("--run 是 1–100 个字母、数字或 . _ : - 。");
  }
  // `wf-` 保留给工作流引擎：它按运行 id 汇合，别的 Agent 往里派成员会撞上身份核对。
  if (isWorkflowTask(wanted)) {
    throw Refusal.badRequest("--run 不能以 wf- 开头，这个前缀留给工作流。");
  }
  return wanted;
}

/** 起点快照只拍一次：第一次要时才拍，之后共用同一个结果。 */
export function lazySnapshot(
  take: () => Promise<BaselineSnapshot>,
): () => Promise<BaselineSnapshot> {
  let taken: Promise<BaselineSnapshot> | undefined;
  return () => (taken ??= take());
}

/** 同一运行里还在干活的成员的归属（不含 `self`）。 */
export function otherOwns(
  context: CollabContext,
  run: string,
  self: string | undefined,
): { item: string; owns: readonly string[] }[] {
  return runItems(context.database, run, true)
    .filter(
      (item) =>
        item.taskId !== self &&
        item.expect !== null &&
        item.expect.owns.length > 0,
    )
    .map((item) => ({
      item: item.taskId,
      owns: (item.expect as { owns: string[] }).owns,
    }));
}

/** 同一运行里已有的快照提交（同一棵树时复用，不再拍一个）。 */
export function runBaselines(context: CollabContext, run: string): string[] {
  const out = new Set<string>();
  for (const item of runItems(context.database, run)) {
    if (item.expect?.worktree?.carried === true && item.expect.baseline) {
      out.add(item.expect.baseline);
    }
  }
  return [...out];
}

/** 答复里的 `expect`：只有声明面，不带内部的基线与目录。 */
export function publicExpect(
  effective: { commit: boolean; files: string[]; note: boolean },
  owns: readonly string[],
): Record<string, unknown> {
  return {
    commit: effective.commit,
    files: effective.files,
    note: effective.note,
    owns: [...owns],
  };
}

/** 声明了 `commit` / `files` 却核对不了：远端工作区或不是 git 仓库。 */
export function unverifiableReason(
  effective: { commit: boolean; files: string[] },
  remote: boolean,
  notGit: boolean,
): "REMOTE_HOST" | "NOT_GIT" | undefined {
  if (!effective.commit && effective.files.length === 0) return undefined;
  if (remote) return "REMOTE_HOST";
  return notGit ? "NOT_GIT" : undefined;
}

/** 答复正文里的警告句（给模型读）。 */
export function warningNotes(warnings: readonly DispatchWarning[]): string[] {
  return warnings.map((warning) => {
    switch (warning.code) {
      case "worktree_skipped":
        return `没有建独立 worktree（${String(warning.reason)}），成员在原目录里。`;
      case "owns_overlap":
        return `警告：归属与 ${String(warning.with)} 重叠（${(warning.mine as string[]).join("、")}）。`;
      case "expect_unverifiable":
        return `警告：这里核对不了 commit / files（${String(warning.reason)}）。`;
      default:
        return `警告：${warning.code}。`;
    }
  });
}
