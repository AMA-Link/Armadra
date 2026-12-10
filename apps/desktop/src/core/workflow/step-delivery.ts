import type { IntegrateAnswer } from "../collab/delivery/integrate";
import { accessFromMode, buildExpect } from "../collab/delivery/plan";
import { sameDirectoryBaseline } from "../collab/control/worktree";
import { TASK_ID_PATTERN } from "../collab/control/wait";
import { loadNode } from "../collab/nodes";
import type { CollabContext } from "../collab/service";
import { canonicalize } from "../workspaces/roots";
import { getWorkspace } from "../workspaces/table";
import { pseudoCaller } from "./dispatch";
import { WORKFLOW_RUNNER, deliveryRunId, stepTaskId } from "./step-ids";
import { type TaskRun, recordTaskStart, taskRun } from "./task-runs";
import type { RunRow } from "./store";
import type {
  CollectStep,
  PromptStep,
  StepDelivery,
  StepExpect,
} from "./types";

/**
 * 工作流步骤的交付（契约 §142，设计稿 §5.1.3、§5.1.5）。
 *
 * 声明了交付要求的 `prompt` 步骤在开始时建一个工作项（`workflow_task_runs` 一行，
 * 协调者是运行的起点便签，`runner_id = "workflow"`）：角色用 `canvas report
 * --state ready` 交付，校验、提醒一次、再停转失败全部走协调者路径上已有的那一套。
 * 汇合（`integrateRun`）也只读这些行。这里放纯判定与建行，引擎的推进在 `engine.ts`。
 */

/** 起跑前能当场拒绝的：任何一步的工作项 id 超长（定时起跑推出的运行 id 过长）。 */
export function taskIdsFit(
  runId: string,
  steps: readonly { readonly id: string }[],
): boolean {
  return steps.every((step) =>
    TASK_ID_PATTERN.test(stepTaskId(runId, step.id)),
  );
}

/* --------------------------------- 开始 ----------------------------------- */

/**
 * 步骤开始时建它的工作项：基线与分支取角色检出此刻的 HEAD（角色的第一步就是快照
 * 提交，同一角色后面的步骤是上一步交付后的 HEAD）。同一个 `taskId` 再调是
 * `INSERT OR IGNORE`，重启后重放无害。远端与非 Git 工作区基线是 `null`，
 * `commit` / `files` 在校验时记「未核对」。
 */
export async function startStepItem(
  collab: CollabContext,
  run: RunRow,
  step: PromptStep,
  expect: StepExpect,
  nowMs: number,
): Promise<TaskRun | undefined> {
  const nodeId = run.roles[step.role];
  if (nodeId === undefined || run.anchorNodeId === null) return undefined;
  const node = loadNode(collab.database, nodeId);
  if (node === undefined) return undefined;
  const workspace = getWorkspace(collab.database, run.workspaceId);
  const remote = workspace.executionHostId !== undefined;
  const fromData = node.data.cwd;
  const base =
    typeof fromData === "string" && fromData !== ""
      ? fromData
      : workspace.rootPath;
  let cwd: string | null = null;
  if (!remote) {
    try {
      cwd = canonicalize(base);
    } catch {
      cwd = base;
    }
  }
  const { baseline, branch } =
    cwd === null
      ? { baseline: null, branch: null }
      : await sameDirectoryBaseline(
          collab,
          pseudoCaller(run.workspaceId, run.boardId),
          cwd,
        );
  const checkout = run.delivery?.roles[step.role];
  const role = run.template.roles.find((entry) => entry.id === step.role);
  const carried =
    checkout !== undefined &&
    checkout.created &&
    run.delivery?.snapshot?.carried === true;
  const started = recordTaskStart(collab.database, {
    taskId: stepTaskId(run.id, step.id),
    coordinatorNodeId: run.anchorNodeId,
    runnerId: WORKFLOW_RUNNER,
    nodeId,
    now: nowMs,
    title: `${run.template.title} / ${step.id}`,
    runId: deliveryRunId(run.id),
    expect: buildExpect({
      expect: {
        commit: expect.commit === true,
        files: [...(expect.files ?? [])],
        note: expect.note === true,
      },
      owns: run.template.contract?.owns?.[step.role] ?? [],
      access: accessFromMode(role?.permissionMode ?? undefined),
      cwd,
      baseline,
      branch: checkout?.branch ?? branch,
      worktree:
        checkout === undefined
          ? null
          : {
              relative: checkout.relative,
              own: checkout.own,
              carried,
            },
    }),
  });
  return started.run;
}

/* --------------------------------- 结束 ----------------------------------- */

export type StepDeliveryState =
  | { readonly kind: "none" }
  | { readonly kind: "accepted"; readonly delivery: StepDelivery }
  | { readonly kind: "wait" }
  | {
      readonly kind: "failed";
      readonly reason: "deliveryUnreported" | "deliveryDeclined";
    };

/**
 * 角色这一轮结束了，这一步的工作项说什么（设计稿 §5.1.3）。只读。
 *
 *   * 通过且没有「自己报了没做成」→ 步骤 `done`；
 *   * 还在 `running`（还没报告，或被拒收后要重报，提醒由 `task-watch` 发）→ 等；
 *   * `failed`（`unreported` 升级，已代写 `blocked` 报告）→ `deliveryUnreported`；
 *   * 已经 `done` / `stopped` 却没通过（角色报了 `blocked` / `failed` / `waiting`，
 *     或结果正文末行 `STATUS: failed`）→ `deliveryDeclined`。
 */
export function stepDeliveryState(
  item: TaskRun | undefined,
): StepDeliveryState {
  if (item === undefined) return { kind: "none" };
  const delivery = item.delivery;
  if (delivery?.accepted === true && delivery.declared === undefined) {
    return {
      kind: "accepted",
      delivery: {
        item: item.taskId,
        headOid: delivery.headOid,
        warnings: delivery.warnings.length,
      },
    };
  }
  if (item.status === "running") return { kind: "wait" };
  if (
    item.status === "failed" &&
    delivery?.unreported?.escalatedAt !== undefined
  ) {
    return { kind: "failed", reason: "deliveryUnreported" };
  }
  return { kind: "failed", reason: "deliveryDeclined" };
}

/** 同步读库版：步骤的工作项此刻的状态。 */
export function stepItem(
  database: CollabContext["database"],
  runId: string,
  stepId: string,
): TaskRun | undefined {
  return taskRun(database, stepTaskId(runId, stepId));
}

/* --------------------------------- 汇合 ----------------------------------- */

/** 拒绝（`Refused`）的最小形状：引擎只看状态与码。 */
export interface IntegrateRefusal {
  readonly status: number;
  readonly code: string;
}

export type IntegrateDecision =
  /** 继续汇总；`checkFailed` 时汇合结果里写明检查没过，交给验证回路。 */
  | { readonly kind: "continue"; readonly checkFailed: boolean }
  /** 停在 `waiting`，等角色（`integrateConflict`）或等人。 */
  | {
      readonly kind: "hold";
      readonly reason:
        | "integrateConflict"
        | "integrateBlocked"
        | "integrateSkipped"
        | "integrateCheckFailed";
    }
  /** 别的路径正在汇合：留在 `pending`，下一次推进再来。 */
  | { readonly kind: "again" }
  | {
      readonly kind: "fail";
      readonly reason: "anchorMissing" | "integrateFailed";
      readonly code: string;
    };

/** 检查命令失败：退出码不是 0 或超时，且结果对的是当前的集成分支顶端。 */
export function checkFailed(answer: IntegrateAnswer): boolean {
  const check = answer.check;
  if (check === null || check.headOid !== answer.head) return false;
  return check.timedOut || check.exitCode !== 0;
}

/**
 * 汇合结果（或被拒）→ `collect` 的去向（设计稿 §5.1.5 的表）。纯函数。
 * `hasVerify`：这一步带 `verify`。
 */
export function integrateDecision(
  outcome:
    | { readonly answer: IntegrateAnswer }
    | { readonly refused: IntegrateRefusal },
  definition: Pick<CollectStep, "verify">,
): IntegrateDecision {
  if ("refused" in outcome) {
    const { code } = outcome.refused;
    if (code === "integrate_busy") return { kind: "again" };
    if (code === "run_not_found") {
      return { kind: "fail", reason: "anchorMissing", code };
    }
    return { kind: "fail", reason: "integrateFailed", code };
  }
  const { answer } = outcome;
  if (answer.status === "conflicted") {
    const conflicted = answer.items.find((item) => item.state === "conflicted");
    return {
      kind: "hold",
      reason:
        conflicted?.delivered === "queued"
          ? "integrateConflict"
          : "integrateBlocked",
    };
  }
  if (answer.status === "partial") {
    return { kind: "hold", reason: "integrateSkipped" };
  }
  if (checkFailed(answer)) {
    return definition.verify != null
      ? { kind: "continue", checkFailed: true }
      : { kind: "hold", reason: "integrateCheckFailed" };
  }
  return { kind: "continue", checkFailed: false };
}
