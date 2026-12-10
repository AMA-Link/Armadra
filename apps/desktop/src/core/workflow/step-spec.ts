import type { PromptStep, StepExpect, WorkflowDraft } from "./types";

/**
 * 步骤交付要求的判定（契约 §142）：模板校验、引擎与提示词文本共用，只依赖类型。
 */

/**
 * 这一步的生效交付要求（契约 §142）。写了 `expect` 就是它（`null` 是没有）；没写
 * 时，在某个带 `integrate` 的 `collect.from` 里、角色有自己的 worktree 且不是只读
 * 的，缺省 `{ commit: true }`。
 */
export function effectiveExpect(
  draft: WorkflowDraft,
  step: PromptStep,
): StepExpect | undefined {
  if (step.expect === null) return undefined;
  if (step.expect !== undefined) return step.expect;
  const role = draft.roles.find((entry) => entry.id === step.role);
  if (
    role === undefined ||
    role.worktree == null ||
    role.permissionMode === "plan"
  ) {
    return undefined;
  }
  const sourced = draft.steps.some(
    (entry) =>
      entry.kind === "collect" &&
      entry.integrate != null &&
      entry.from.includes(step.id),
  );
  return sourced ? { commit: true } : undefined;
}

/** 被某个带 `integrate` 的 `collect` 汇合的步骤：生效要求里有 `commit`。 */
export function integratedSteps(
  draft: WorkflowDraft,
  collect: { readonly from: readonly string[] },
): PromptStep[] {
  const out: PromptStep[] = [];
  for (const id of collect.from) {
    const step = draft.steps.find((entry) => entry.id === id);
    if (step?.kind === "prompt" && effectiveExpect(draft, step)?.commit) {
      out.push(step);
    }
  }
  return out;
}
