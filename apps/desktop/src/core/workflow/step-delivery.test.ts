import { describe, expect, it } from "vitest";
import type { IntegrateAnswer } from "../collab/delivery/integrate";
import {
  checkFailed,
  integrateDecision,
  stepDeliveryState,
  taskIdsFit,
} from "./step-delivery";
import {
  deliveryRunId,
  isWorkflowTask,
  stepOfTask,
  stepTaskId,
} from "./step-ids";
import type { TaskRun } from "./task-runs";

/** 步骤的工作项形状、交付判定与汇合结果判定（契约 §142，设计稿 §5.1.3、§5.1.5）。 */

describe("ids", () => {
  it("shapes the item id and the delivery run id", () => {
    expect(stepTaskId("run1", "build")).toBe("wf-run1-build");
    expect(deliveryRunId("run1")).toBe("wf-run1");
    expect(stepOfTask("run1", "wf-run1-build")).toBe("build");
    expect(stepOfTask("run1", "wf-other-build")).toBeUndefined();
    expect(isWorkflowTask("wf-x")).toBe(true);
    expect(isWorkflowTask("team-x")).toBe(false);
  });

  it("flags item ids that do not fit the task id pattern", () => {
    expect(taskIdsFit("a".repeat(36), [{ id: "x".repeat(32) }])).toBe(true);
    expect(taskIdsFit("a".repeat(70), [{ id: "x".repeat(32) }])).toBe(false);
    expect(taskIdsFit("a b", [{ id: "x" }])).toBe(false);
  });
});

function item(
  partial: Omit<Partial<TaskRun>, "delivery"> & { delivery?: unknown },
): TaskRun {
  return {
    taskId: "wf-r-a",
    coordinatorNodeId: "anchor",
    runnerId: "workflow",
    nodeId: "n",
    status: "running",
    startedAt: 0,
    endedAt: null,
    result: null,
    title: null,
    origin: null,
    mandate: null,
    report: null,
    reports: [],
    attention: null,
    handback: null,
    stage: null,
    threads: [],
    runId: "wf-r",
    expect: null,
    delivery: null,
    modelChanges: [],
    ...partial,
  } as TaskRun;
}

const accepted = {
  accepted: true,
  at: "",
  via: "report",
  headOid: "abc",
  attempts: 0,
  checks: [],
  warnings: [{ code: "shared_dir" }],
};

describe("stepDeliveryState", () => {
  it("no item means nothing to check", () => {
    expect(stepDeliveryState(undefined)).toEqual({ kind: "none" });
  });

  it("accepted and not declared failed: the step is done with the delivery summary", () => {
    expect(stepDeliveryState(item({ delivery: accepted }))).toEqual({
      kind: "accepted",
      delivery: { item: "wf-r-a", headOid: "abc", warnings: 1 },
    });
    // 已经 done 但交付通过的也一样。
    expect(
      stepDeliveryState(item({ status: "done", delivery: accepted })).kind,
    ).toBe("accepted");
  });

  it("a running item that is not accepted yet waits", () => {
    expect(stepDeliveryState(item({})).kind).toBe("wait");
    expect(
      stepDeliveryState(item({ delivery: { ...accepted, accepted: false } }))
        .kind,
    ).toBe("wait");
  });

  it("an escalated unreported item fails the step as deliveryUnreported", () => {
    expect(
      stepDeliveryState(
        item({
          status: "failed",
          delivery: {
            ...accepted,
            accepted: false,
            unreported: { remindedAt: "x", escalatedAt: "y" },
          },
        }),
      ),
    ).toEqual({ kind: "failed", reason: "deliveryUnreported" });
  });

  it("an item that ended without passing is deliveryDeclined", () => {
    expect(stepDeliveryState(item({ status: "done", delivery: null }))).toEqual(
      { kind: "failed", reason: "deliveryDeclined" },
    );
    expect(
      stepDeliveryState(
        item({
          status: "done",
          delivery: { ...accepted, declared: "failed" },
        }),
      ),
    ).toEqual({ kind: "failed", reason: "deliveryDeclined" });
    expect(stepDeliveryState(item({ status: "stopped" })).kind).toBe("failed");
  });
});

function answer(partial: Partial<IntegrateAnswer>): IntegrateAnswer {
  return {
    run: "wf-r",
    branch: "armadra/wf-r",
    worktree: ".worktrees/_integrate-wf-r",
    base: "b",
    head: "h1",
    status: "merged",
    items: [],
    check: null,
    warnings: [],
    carried: false,
    dryRun: false,
    ...partial,
  };
}

const failingCheck = (headOid: string, extra = {}) => ({
  exitCode: 1,
  durationMs: 1,
  timedOut: false,
  headOid,
  at: "",
  ...extra,
});

describe("integrateDecision", () => {
  const plain = {};
  const verifying = { verify: { checklist: ["x"] } };

  it("merged with no check, a passing check or no configured command continues", () => {
    expect(integrateDecision({ answer: answer({}) }, plain)).toEqual({
      kind: "continue",
      checkFailed: false,
    });
    expect(
      integrateDecision(
        {
          answer: answer({
            check: failingCheck("h1", { exitCode: 0 }),
          }),
        },
        plain,
      ),
    ).toEqual({ kind: "continue", checkFailed: false });
    expect(
      integrateDecision(
        {
          answer: answer({
            warnings: [{ code: "check_unconfigured" }],
          }),
        },
        plain,
      ).kind,
    ).toBe("continue");
  });

  it("a failed or timed-out check on the current head: verify continues, none holds", () => {
    const failed = answer({ check: failingCheck("h1") });
    expect(integrateDecision({ answer: failed }, verifying)).toEqual({
      kind: "continue",
      checkFailed: true,
    });
    expect(integrateDecision({ answer: failed }, plain)).toEqual({
      kind: "hold",
      reason: "integrateCheckFailed",
    });
    const timedOut = answer({
      check: failingCheck("h1", { exitCode: null, timedOut: true }),
    });
    expect(checkFailed(timedOut)).toBe(true);
    expect(integrateDecision({ answer: timedOut }, plain).kind).toBe("hold");
  });

  it("a check on an older head does not count", () => {
    const stale = answer({ check: failingCheck("h0") });
    expect(checkFailed(stale)).toBe(false);
    expect(integrateDecision({ answer: stale }, plain)).toEqual({
      kind: "continue",
      checkFailed: false,
    });
  });

  it("conflict: queued waits for the role, anything else waits for a person", () => {
    const conflict = (delivered: string) =>
      answer({
        status: "conflicted",
        items: [{ id: "x", state: "conflicted", delivered }],
      });
    expect(integrateDecision({ answer: conflict("queued") }, plain)).toEqual({
      kind: "hold",
      reason: "integrateConflict",
    });
    for (const delivered of ["no-resolver", "queue-full"]) {
      expect(integrateDecision({ answer: conflict(delivered) }, plain)).toEqual(
        {
          kind: "hold",
          reason: "integrateBlocked",
        },
      );
    }
  });

  it("partial holds as integrateSkipped for every skip reason", () => {
    for (const reason of [
      "not_accepted",
      "no_branch",
      "branch_missing",
      "changed_since_accept",
      "git_error",
    ]) {
      expect(
        integrateDecision(
          {
            answer: answer({
              status: "partial",
              items: [{ id: "x", state: "skipped", reason }],
            }),
          },
          plain,
        ),
      ).toEqual({ kind: "hold", reason: "integrateSkipped" });
    }
  });

  it("refusals: busy retries, a missing run is anchorMissing, the rest fail", () => {
    const refused = (code: string) =>
      integrateDecision({ refused: { status: 409, code } }, plain);
    expect(refused("integrate_busy")).toEqual({ kind: "again" });
    expect(refused("run_not_found")).toEqual({
      kind: "fail",
      reason: "anchorMissing",
      code: "run_not_found",
    });
    for (const code of [
      "integrate_unsupported",
      "integrate_no_baseline",
      "integrate_branch_busy",
      "integrate_branch_mismatch",
      "integrate_failed",
      "forbidden",
    ]) {
      expect(refused(code)).toEqual({
        kind: "fail",
        reason: "integrateFailed",
        code,
      });
    }
  });
});
