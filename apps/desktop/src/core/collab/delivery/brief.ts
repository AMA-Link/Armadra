import type { WorkItemExpect } from "@armadra/shared";

/**
 * 简报里关于「你负责什么、不要碰什么、做完是什么样」的固定英文行（设计稿
 * §3.4）。只有有交付要求、归属或自己的 worktree 的成员才有，没有就一行都不加，
 * 老用法的简报字节不变。
 */

export interface DeliveryBriefInput {
  readonly expect: WorkItemExpect;
  /** 同一次运行里别的成员的归属。 */
  readonly othersOwn: readonly string[];
}

function list(values: readonly string[]): string {
  return values.join(", ");
}

export function deliveryBriefLines(input: DeliveryBriefInput): string[] {
  const { expect } = input;
  const lines: string[] = [];
  if (expect.owns.length > 0) lines.push(`You own: ${list(expect.owns)}.`);
  if (input.othersOwn.length > 0) {
    lines.push(`Do not touch: ${list(input.othersOwn)}.`);
  }
  if (expect.worktree?.own === true && expect.branch !== null) {
    lines.push(
      `Work in ${expect.worktree.relative} on branch ${expect.branch}` +
        (expect.worktree.carried
          ? "; it already contains the dispatcher's uncommitted changes."
          : "."),
    );
  }
  const done: string[] = [];
  if (expect.commit) done.push("all changes committed and the worktree clean");
  if (expect.files.length > 0) {
    done.push(`these files exist: ${list(expect.files)}`);
  }
  if (expect.note) done.push("the report explains what you did");
  if (done.length > 0) {
    lines.push(`Done means: ${done.join("; ")}. Commit first, then report.`);
  }
  return lines;
}
