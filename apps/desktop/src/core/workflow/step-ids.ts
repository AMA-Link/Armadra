/**
 * 工作流步骤的工作项 id 与运行 id 的形状（契约 §142）。叶子模块：动词参数解析与引擎
 * 都要用，不能带出别的依赖。
 */

/** 工作流工作项的运行 id 前缀：保留给引擎，动词里的 `--run` 不收。 */
export const WORKFLOW_RUN_PREFIX = "wf-";
/** 这类工作项的 `runner_id`。 */
export const WORKFLOW_RUNNER = "workflow";

/** 一次工作流运行的交付运行 id（`workflow_task_runs.run_id`、汇合的运行）。 */
export function deliveryRunId(runId: string): string {
  return `${WORKFLOW_RUN_PREFIX}${runId}`;
}

/** 一步的工作项 id。 */
export function stepTaskId(runId: string, stepId: string): string {
  return `${WORKFLOW_RUN_PREFIX}${runId}-${stepId}`;
}

/** 工作项 id 还原出步骤 id；不是这次运行的答 `undefined`。 */
export function stepOfTask(runId: string, taskId: string): string | undefined {
  const prefix = `${WORKFLOW_RUN_PREFIX}${runId}-`;
  return taskId.startsWith(prefix) ? taskId.slice(prefix.length) : undefined;
}

/** 工作项 id 属于引擎（`wf-` 开头）。 */
export function isWorkflowTask(taskId: string): boolean {
  return taskId.startsWith(WORKFLOW_RUN_PREFIX);
}
