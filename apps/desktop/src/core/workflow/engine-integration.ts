import type { DatabaseSync } from "node:sqlite";
import { integrateRun } from "../collab/delivery/integrate";
import type { CollabContext } from "../collab/service";
import { Refused } from "../collab/refusals";
import {
  integrationItems,
  integrationRun,
} from "../collab/delivery/integration-store";
import { getWorkspace } from "../workspaces/table";
import { DomainError, uuidV7 } from "../workspaces/support";
import { type IntegrationLine, integrationMessage } from "./contract";
import { effectiveExpect, integratedSteps } from "./step-spec";
import {
  type IntegrateDecision,
  integrateDecision,
  taskIdsFit,
} from "./step-delivery";
import { deliveryRunId, stepOfTask, stepTaskId } from "./step-ids";
import {
  type RunRow,
  type StepRow,
  type TemplateRow,
  heldCollects,
  holdCollect,
  reholdCollect,
  resumeCollect,
  stepOfRun,
} from "./store";
import { taskRun } from "./task-runs";
import type {
  CollectStep,
  GateStep,
  StepIntegration,
  StepStatus,
} from "./types";

/**
 * 引擎里汇合相关的读库与判定（契约 §142）：不碰引擎的状态，只读库、拼消息、做前置检查。
 * 从 `engine.ts` 拆出来，免得它超过单文件行数上限。
 */

/** 这个 `collect` 汇合的工作项 id（有生效 `commit` 的来源步骤）。 */
export function integratedIds(run: RunRow, definition: CollectStep): string[] {
  return integratedSteps(run.template, definition).map((step) =>
    stepTaskId(run.id, step.id),
  );
}

/** 汇合结果消息：从账本现读现拼，所以重放得到同一份。 */
export function integrationBody(
  database: DatabaseSync,
  run: RunRow,
  definition: CollectStep,
): string | undefined {
  const runId = deliveryRunId(run.id);
  const record = integrationRun(database, runId);
  if (record === undefined) return undefined;
  const rows = new Map(
    integrationItems(database, runId).map((row) => [row.unitId, row]),
  );
  const ids = integratedIds(run, definition);
  const lines: IntegrationLine[] = ids.map((taskId) => {
    const row = rows.get(taskId);
    return {
      step: stepOfTask(run.id, taskId) ?? taskId,
      state: row?.state ?? "pending",
      reason: row?.reason ?? undefined,
      files: row?.conflict?.files,
    };
  });
  const waived =
    stepOfRun(database, run.id, definition.id)?.reason === "integrateWaived";
  const requested = definition.integrate?.check === true;
  return integrationMessage({
    branch: record.branch,
    head: record.headOid,
    worktree: record.worktreePath,
    lines,
    check: !requested
      ? null
      : record.check === null
        ? "unconfigured"
        : {
            exitCode: record.check.exitCode,
            timedOut: record.check.timedOut,
          },
    checkFailed: requested && integrationCheckFailed(database, run),
    carried: ids.some(
      (taskId) => taskRun(database, taskId)?.expect?.worktree?.carried === true,
    ),
    ...(waived
      ? {
          missing: lines
            .filter((line) => line.state !== "merged")
            .map((line) => line.step),
        }
      : {}),
  });
}

/** 步骤完成时 `outcome.integration`：从账本现读现填。 */
export function integrationOutcome(
  database: DatabaseSync,
  run: RunRow,
  step: StepRow,
): { integration?: StepIntegration } {
  const definition = run.template.steps.find(
    (entry) => entry.id === step.stepId,
  );
  if (definition?.kind !== "collect" || definition.integrate == null) {
    return {};
  }
  const runId = deliveryRunId(run.id);
  const record = integrationRun(database, runId);
  if (record === undefined) return {};
  const ids = new Set(integratedIds(run, definition));
  const merged = integrationItems(database, runId).filter(
    (row) => ids.has(row.unitId) && row.state === "merged",
  ).length;
  return {
    integration: {
      run: runId,
      branch: record.branch,
      head: record.headOid,
      status: record.status === "idle" ? "partial" : record.status,
      merged,
      total: ids.size,
      check:
        record.check === null
          ? null
          : {
              exitCode: record.check.exitCode,
              timedOut: record.check.timedOut,
            },
      waived: step.reason === "integrateWaived",
    },
  };
}

/**
 * 交付与汇合的前置检查（契约 §142）：每步的工作项 id 放得下；模板里有 `integrate`
 * 而工作区在远端执行主机上、没有写入与执行权限，当场拒绝（`integrate_unsupported`，
 * 与动词同码）。根目录是不是 Git 仓库要异步判，在 `startRun` 里。
 */
export function precheckDelivery(
  database: DatabaseSync,
  template: TemplateRow["template"],
  workspaceId: string,
  runId: string | undefined,
): void {
  const withItems = template.steps.filter(
    (step) =>
      step.kind === "prompt" && effectiveExpect(template, step) !== undefined,
  );
  if (!taskIdsFit(runId ?? uuidV7(), withItems)) {
    throw new DomainError(
      400,
      "bad_request",
      "运行 id 太长，步骤的工作项 id 放不下。",
    );
  }
  if (!hasIntegrate(template)) return;
  const workspace = getWorkspace(database, workspaceId);
  if (workspace.executionHostId !== undefined) {
    throw new DomainError(
      400,
      "integrate_unsupported",
      "这个工作区在远端执行主机上，汇合目前只支持本机工作区。",
    );
  }
  if (!workspace.permissions.write || !workspace.permissions.execute) {
    throw new DomainError(
      400,
      "integrate_unsupported",
      "这个工作区没有写入与执行权限，不能汇合。",
    );
  }
}

/** 模板里有没有带 `integrate` 的 `collect`。 */
export function hasIntegrate(template: TemplateRow["template"]): boolean {
  return template.steps.some(
    (step) => step.kind === "collect" && step.integrate != null,
  );
}

/** 步骤的工作项（`wf-<运行 id>-<步骤 id>`）属于哪次运行；不是引擎的工作项答 `undefined`。 */
export function runOfItem(
  database: DatabaseSync,
  taskId: string,
): string | undefined {
  if (!taskId.startsWith("wf-")) return undefined;
  const row = database
    .prepare("SELECT run_id FROM workflow_task_runs WHERE task_id = ?")
    .get(taskId) as { run_id?: unknown } | undefined;
  const runId = row?.run_id;
  return typeof runId === "string" && runId.startsWith("wf-")
    ? runId.slice(3)
    : undefined;
}

/** 这次运行的检查命令此刻是不是失败：对的是当前集成分支顶端、退出码非 0 或超时。 */
export function integrationCheckFailed(
  database: DatabaseSync,
  run: RunRow,
): boolean {
  const record = integrationRun(database, deliveryRunId(run.id));
  if (record === undefined || record.check === null) return false;
  return (
    record.check.headOid === record.headOid &&
    (record.check.timedOut || record.check.exitCode !== 0)
  );
}

/** 汇合流程要引擎出的几只手：读库、汇合、写日志，以及失败与发布两类动作。 */
export interface IntegrateHooks {
  readonly database: DatabaseSync;
  readonly integrate: typeof integrateRun | undefined;
  readonly log: (message: string, fields?: Record<string, unknown>) => void;
  readonly fail: (
    run: RunRow,
    stepId: string,
    reason: string,
    note?: string,
  ) => void;
  readonly publishStep: (
    run: RunRow,
    stepId: string,
    status: StepStatus,
  ) => void;
  readonly publishGate: (
    run: RunRow,
    stepId: string,
    state: "waiting" | "approved" | "rejected" | "cancelled",
    definition?: GateStep,
    reason?: string,
  ) => void;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * `collect` 开始前先汇合（契约 §142）。答：`proceed`（继续汇总）、`pending`（别的
 * 路径正在汇合，留着下次再来）或这一步的新状态（`waiting` / `failed`）。
 */
export async function integrateFor(
  hooks: IntegrateHooks,
  run: RunRow,
  definition: CollectStep,
  collab: CollabContext,
): Promise<"proceed" | "pending" | StepStatus> {
  if (run.anchorNodeId === null) {
    hooks.fail(run, definition.id, "anchorMissing");
    return "failed";
  }
  let outcome: Parameters<typeof integrateDecision>[0];
  try {
    const answer = await (hooks.integrate ?? integrateRun)(collab, {
      coordinatorNodeId: run.anchorNodeId,
      runId: deliveryRunId(run.id),
      ...(definition.integrate?.into == null
        ? {}
        : { into: definition.integrate.into }),
      items: integratedIds(run, definition),
      check: definition.integrate?.check === true,
    });
    outcome = { answer };
  } catch (error) {
    if (!(error instanceof Refused)) {
      hooks.log("汇合抛错", { runId: run.id, error: describe(error) });
    }
    outcome = {
      refused:
        error instanceof Refused
          ? { status: error.status, code: error.code }
          : { status: 500, code: "integrate_failed" },
    };
  }
  const decision: IntegrateDecision = integrateDecision(outcome, definition);
  switch (decision.kind) {
    case "continue":
      return "proceed";
    case "again":
      return "pending";
    case "fail":
      hooks.fail(run, definition.id, decision.reason, decision.code);
      return "failed";
    case "hold":
      if (holdCollect(hooks.database, run.id, definition.id, decision.reason)) {
        hooks.publishStep(run, definition.id, "waiting");
        hooks.publishGate(
          run,
          definition.id,
          "waiting",
          undefined,
          decision.reason,
        );
      }
      return "waiting";
  }
}

/**
 * 停在 `integrateConflict` 上的 `collect`（设计稿 §5.1.6）：冲突项的角色重新交付
 * 通过了（顶端变了）就放回 `pending`，下一步再汇合；它的工作项失败了，就改成
 * `integrateBlocked` 等人。只读库，重复触发无害。
 */
export function resumeHeld(hooks: IntegrateHooks, run: RunRow): void {
  for (const step of heldCollects(hooks.database, run.id)) {
    if (step.reason !== "integrateConflict") continue;
    const definition = run.template.steps.find(
      (entry) => entry.id === step.stepId,
    );
    if (definition?.kind !== "collect") continue;
    const ids = new Set(integratedIds(run, definition));
    const conflicted = integrationItems(
      hooks.database,
      deliveryRunId(run.id),
    ).filter((row) => ids.has(row.unitId) && row.state === "conflicted");
    let blocked = false;
    let ready = true;
    for (const row of conflicted) {
      const item = taskRun(hooks.database, row.unitId);
      if (item === undefined || item.status === "failed") {
        blocked = true;
      } else if (!(
        item.delivery?.accepted === true &&
        item.delivery.declared === undefined &&
        item.delivery.headOid !== row.tipOid
      )) {
        ready = false;
      }
    }
    if (blocked) {
      if (
        reholdCollect(
          hooks.database,
          run.id,
          step.stepId,
          "integrateConflict",
          "integrateBlocked",
        )
      ) {
        hooks.publishGate(
          run,
          step.stepId,
          "waiting",
          undefined,
          "integrateBlocked",
        );
      }
    } else if (ready && resumeCollect(hooks.database, run.id, step.stepId)) {
      hooks.publishStep(run, step.stepId, "pending");
    }
  }
}
