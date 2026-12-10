import type { DatabaseSync } from "node:sqlite";
import { supportedPermissionModes } from "../agent/launch";
import { baseAgent, validAgentId } from "../agent/registry";
import { getAgentStatus } from "../agent/status";
import type { EventBus, WorkspaceEvent } from "../bus";
import { RECEIPT_KEY_PREFIX, TTL_SECONDS } from "../collab/mailbox";
import { worktreeUnavailable } from "../collab/control/worktree";
import { integrateRun } from "../collab/delivery/integrate";
import {
  integrationItems,
  integrationRun,
} from "../collab/delivery/integration-store";
import { loadNode } from "../collab/nodes";
import { Refused } from "../collab/refusals";
import { cancelOwn } from "../collab/send-queue";
import type { CollabContext } from "../collab/service";
import { evaluate } from "../dependencies/evaluate";
import { getWorkspace } from "../workspaces/table";
import { DomainError, uuidV7 } from "../workspaces/support";
import {
  type IntegrationLine,
  contractMessages,
  deliveryMessage,
  feedbackBody,
  integrationMessage,
  stepSuffix,
  verifyMessage,
} from "./contract";
import { checkRendered, renderPrompt, resolveParams } from "./draft";
import { effectiveExpect, integratedSteps } from "./step-spec";
import {
  DeliveryRefused,
  type LayoutRole,
  type RunLayout,
  deliverPrompt,
  launchRoleNode,
  layoutRun,
  pseudoCaller,
  queueItem,
} from "./dispatch";
import {
  type IntegrateDecision,
  integrateDecision,
  startStepItem,
  stepDeliveryState,
  taskIdsFit,
} from "./step-delivery";
import { deliveryRunId, stepOfTask, stepTaskId } from "./step-ids";
import { finishTask, publishTask, reopenRound, taskRun } from "./task-runs";
import { roleLaunch } from "./tier";
import { type VerifyStepView, verifyDecision } from "./verify";
import {
  type RunRow,
  type StepRow,
  type TemplateRow,
  activeRuns,
  escalateCollect,
  heldCollects,
  holdCollect,
  insertRun,
  noteBusy,
  noteDelivered,
  noteDispatched,
  reholdCollect,
  reopenStep,
  requeueCollect,
  resumeCollect,
  runById,
  runsTouchingNode,
  setRunStatus,
  stepOfRun,
  stepsOf,
  transitionStep,
  waiveIntegrate,
} from "./store";
import {
  type CollectStep,
  type GateDecision,
  type GateStep,
  type PromptStep,
  RUN_FINAL,
  type RunStatus,
  STEP_FINAL,
  type StepDelivery,
  type StepIntegration,
  type StepOutput,
  type StepStatus,
  type WorkflowStep,
} from "./types";

/**
 * 工作流运行引擎（补全架构 §5.4、协调 Agent §5）。
 *
 * 一次运行 = 画布上一个 Frame（`dispatch.ts::layoutRun`）+ 每一步一行
 * `workflow_run_steps`。引擎做的只有一件事：**把一次运行往前推**——
 *
 *   * `after` 全部 `done` 的步骤开始：`prompt` 把代入参数的提示词投给角色节点；
 *     `collect` 先把来源步骤的产出（`post` 正文）放进目标节点的收件箱，再投
 *     提示词；`gate` 停下等 `POST …/gates/{stepId}`。
 *   * `prompt` / `collect` 什么时候算完：投递落地之后，角色节点的下一轮干净
 *     结束——判定就是依赖编排那一份（`dependencies/evaluate.ts`）：只认基准之后
 *     的结束、失败与中断不放行、未知不放行、节点被删不是成功。
 *   * 一步失败，等它的步骤记 `skipped`；全部步骤都结束了，运行按「是否全部
 *     `done`」落 `succeeded` / `failed`。
 *
 * 推动它的是 core 自己的事件（`agent.status`、`agent.delivery`、`terminal.exit`）
 * 加一个周期扫描，**页面开不开都一样**。扫描用的判定与事件相同，所以重启之后
 * 第一遍扫描就是续跑：状态全在库里，进程里只有「同一次运行不并发推两遍」的锁。
 */

/** 扫描间隔：漏掉的事件最多晚这么久被补上。 */
export const WORKFLOW_SWEEP_MS = 30_000;
/** 一条提示词最多投几次（排队项过期或被门链退回时重投）。 */
export const MAX_DELIVERY_ATTEMPTS = 3;
/** 一步最多记几条产出、每条最多多长。 */
const MAX_OUTPUTS = 8;

const BUSY_STATES: readonly string[] = ["working", "waiting", "blocked"];

export interface WorkflowEngineOptions {
  readonly database: DatabaseSync;
  /** 协作上下文，每次现取：终端桥在装配的后半段才交回来，之后还会换。 */
  readonly collab: () => CollabContext | undefined;
  readonly bus?: EventBus | undefined;
  /** 毫秒。 */
  readonly clock?: () => number;
  /** 为 `false` 时不武装周期扫描（用例手动调 {@link WorkflowEngine.sweep}）。 */
  readonly sweepEveryMs?: number | false;
  /** 起角色节点；缺省交给依赖编排（`dispatch.ts::launchRoleNode`）。 */
  readonly launch?: (node: {
    readonly nodeId: string;
    readonly workspaceId: string;
    readonly boardId: string;
  }) => void;
  /** 建 Frame 与角色节点；缺省 `dispatch.ts::layoutRun`。 */
  readonly layout?: typeof layoutRun;
  /** 汇合；缺省 `collab/delivery/integrate.ts::integrateRun`（用例换成假的）。 */
  readonly integrate?: typeof integrateRun;
  readonly log?: (message: string, fields?: Record<string, unknown>) => void;
  /** 这台机器上的 ama 认不认 `--tier`（探测到的版本）；缺省不认，档位只记提示。 */
  readonly amaSupportsTier?: () => boolean;
}

export interface StartRunRequest {
  readonly template: TemplateRow;
  readonly params?: unknown;
  readonly boardId?: string | undefined;
  /**
   * 运行 id；缺省新铸一个。定时起跑（`schedule/workflow-target.ts`）从投递的
   * 操作标识推出它，重试与复核据此认出「这次已经起过了」。
   */
  readonly runId?: string | undefined;
  /** 托管运行：发起它的节点（`workflow-run` 的调用方）。 */
  readonly startedByNodeId?: string | undefined;
}

/** 每个节点留多少条提示词、拿提示词的开头多少字去认，以及认不出时放弃的时限。 */
const PROMPT_HISTORY = 30;
const PROMPT_FRAGMENT = 40;
const OWN_PROMPT_GRACE_MS = 120_000;

export class WorkflowEngine {
  private readonly database: DatabaseSync;
  private readonly clock: () => number;
  private readonly log: (
    message: string,
    fields?: Record<string, unknown>,
  ) => void;
  /** 每次运行一条推进链：同一次运行不会被两条路径同时推。 */
  private readonly chains = new Map<string, Promise<void>>();
  private readonly again = new Set<string>();
  private timer: NodeJS.Timeout | undefined;
  private unsubscribe: (() => void) | undefined;
  private started = false;
  private stopped = false;
  /**
   * 每个节点最近的几次 hook 上报的提示词（`working` 事件带的 `lastMessage`）。
   * 终端里先后进来的几段（上一轮的反馈、收件箱唤醒、这一步的提示词）各自一轮、
   * 各自结束一次；引擎只认「忙过之后的第一次结束」，不分是哪一轮的，前面那轮
   * 的结束迟到就会被当成这一步的（#1034）。所以一步的结束要等到它自己的提示词
   * 出现过：这一步开始之后见过别的提示词、却没见过自己的，那次结束不算。没有
   * 提示词的 CLI 认不出来，照旧；超过 {@link OWN_PROMPT_GRACE_MS} 也照旧。
   */
  private readonly prompts = new Map<
    string,
    { readonly text: string; readonly at: number }[]
  >();

  constructor(private readonly options: WorkflowEngineOptions) {
    this.database = options.database;
    this.clock = options.clock ?? (() => Date.now());
    this.log = options.log ?? (() => {});
  }

  /** 订阅事件并立刻扫一遍（重启续跑）；仅在存在活动工作流运行时按需武装周期扫描。 */
  start(): void {
    this.started = true;
    const bus = this.options.bus;
    if (bus !== undefined) {
      this.unsubscribe = bus.on("workspace.event", ({ event }) => {
        this.handleEvent(event);
      });
    }
    void this.sweep().catch((error: unknown) => {
      this.log("工作流续跑失败", { error: describe(error) });
    });
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
    this.unsubscribe?.();
    await Promise.allSettled([...this.chains.values()]);
  }

  private armSweep(): void {
    if (!this.started || this.stopped || this.timer !== undefined) return;
    const every = this.options.sweepEveryMs ?? WORKFLOW_SWEEP_MS;
    if (every === false) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.sweep().catch((error: unknown) => {
        this.log("工作流扫描失败", { error: describe(error) });
      });
    }, every);
    this.timer.unref?.();
  }

  /* --------------------------------- 起跑 --------------------------------- */

  /**
   * 起跑前能当场拒绝的检查（参数、超长、角色 Agent 与权限模式、画布存在）。
   * 起跑与 dry-run 共用；没有任何写入，文件模板要等它通过才落库。
   */
  precheck(request: {
    readonly template: TemplateRow["template"];
    readonly params?: unknown;
    readonly boardId?: string | undefined;
    /** 起跑用的运行 id；缺省按 UUID 的长度估（dry-run）。 */
    readonly runId?: string | undefined;
  }): {
    readonly params: ReturnType<typeof resolveParams>;
    readonly boardId: string;
    readonly workspaceId: string;
  } {
    const collab = this.requireCollab();
    const template = request.template;
    const params = resolveParams(template, request.params);
    checkRendered(template, params);
    for (const role of template.roles) {
      if (!validAgentId(role.agentId)) {
        throw new DomainError(
          400,
          "invalid_draft",
          `角色 \`${role.id}\` 的 Agent \`${role.agentId}\` 在这台机器上不认识。`,
        );
      }
      if (role.permissionMode == null) continue;
      const supported = supportedPermissionModes(
        baseAgent(collab.settings, role.agentId),
      ) as readonly string[];
      if (!supported.includes(role.permissionMode)) {
        throw new DomainError(
          400,
          "permission_mode_unsupported",
          `角色 \`${role.id}\`（${role.agentId}）没有 \`${role.permissionMode}\` 这个权限模式；可用：${supported.join(" / ")}。`,
        );
      }
    }
    const boardId = request.boardId ?? template.source?.boardId ?? undefined;
    if (boardId === undefined || boardId === null || boardId === "") {
      throw new DomainError(400, "bad_request", "起一次运行要给 boardId。");
    }
    const workspaceId = workspaceOfBoard(this.database, boardId);
    if (workspaceId === undefined) {
      throw new DomainError(404, "not_found", "没有这块画布。");
    }
    this.precheckDelivery(template, workspaceId, request.runId);
    return { params, boardId, workspaceId };
  }

  /**
   * 交付与汇合的前置检查（契约 §142）：每步的工作项 id 放得下；模板里有 `integrate`
   * 而工作区在远端执行主机上、没有写入与执行权限，当场拒绝（`integrate_unsupported`，
   * 与动词同码）。根目录是不是 Git 仓库要异步判，在 `startRun` 里。
   */
  private precheckDelivery(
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
    const workspace = getWorkspace(this.database, workspaceId);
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

  /**
   * 起一次运行：先把能当场拒绝的全拒掉（参数、权限模式、超长），再建 Frame
   * 与节点、落库、起节点、推第一步。
   */
  async startRun(request: StartRunRequest): Promise<RunRow> {
    const collab = this.requireCollab();
    const template = request.template.template;
    const runId = request.runId ?? uuidV7();
    const { params, boardId, workspaceId } = this.precheck({
      template,
      params: request.params,
      boardId: request.boardId,
      runId,
    });
    if (hasIntegrate(template)) {
      const root = await worktreeUnavailable(
        collab,
        pseudoCaller(workspaceId, boardId),
      );
      if (root === "NOT_GIT") {
        throw new DomainError(
          400,
          "integrate_unsupported",
          "工作区根目录不是 Git 仓库，没法汇合。",
        );
      }
    }
    const tierOk = this.options.amaSupportsTier?.() ?? false;
    const roles: LayoutRole[] = template.roles.map((role) => {
      const picked = roleLaunch(collab.settings, role, tierOk);
      return {
        id: role.id,
        agentId: role.agentId,
        title: role.title ?? role.id,
        permissionMode: role.permissionMode,
        model: picked.model,
        tier: picked.tier,
        worktree: role.worktree,
      };
    });
    const layout: RunLayout = await (this.options.layout ?? layoutRun)(collab, {
      workspaceId,
      boardId,
      title: template.title,
      runId,
      roles,
      links: template.links,
      contract: template.contract?.text ?? null,
    });
    const run = insertRun(this.database, {
      id: runId,
      templateId: request.template.id,
      templateVersion: request.template.version,
      template,
      workspaceId,
      boardId,
      frameId: layout.frameId,
      anchorNodeId: layout.anchorNodeId,
      params,
      roles: layout.roles,
      startedAt: this.clock(),
      startedByNodeId: request.startedByNodeId ?? null,
      delivery: layout.delivery ?? null,
    });
    const launch =
      this.options.launch ??
      ((node) => launchRoleNode(this.database, node, this.nowSeconds()));
    for (const nodeId of Object.values(layout.roles)) {
      launch({ nodeId, workspaceId, boardId });
    }
    this.publishRun(run, "running");
    this.log("工作流已起跑", { runId, templateId: request.template.id });
    await this.progress(runId);
    const updated = runById(this.database, runId) as RunRow;
    if (!RUN_FINAL.includes(updated.status)) this.armSweep();
    return updated;
  }

  /* --------------------------------- 人 ------------------------------------ */

  /** 取消一次运行：没结束的步骤都记 `cancelled`，还排着的提示词收回来。节点留着。 */
  async cancel(runId: string): Promise<RunRow> {
    const run = this.requireRun(runId);
    if (RUN_FINAL.includes(run.status)) {
      throw new DomainError(409, "run_finished", "这次运行已经结束了。");
    }
    await this.serialize(runId, () => {
      const now = this.clock();
      if (
        !setRunStatus(this.database, runId, "cancelled", "cancelledByUser", now)
      )
        return;
      for (const step of stepsOf(this.database, runId)) {
        if (STEP_FINAL.includes(step.status)) continue;
        if (step.queueId !== null && run.anchorNodeId !== null) {
          cancelOwn(this.database, run.anchorNodeId, step.queueId);
        }
        transitionStep(
          this.database,
          runId,
          step.stepId,
          [step.status],
          "cancelled",
          {
            reason: "cancelledByUser",
            endedAt: now,
          },
        );
        if (step.status === "waiting" && step.kind !== "prompt") {
          this.publishGate(run, step.stepId, "cancelled");
        }
        this.finishItem(run, step.stepId, "stopped", "cancelledByUser");
      }
      this.publishRun(run, "cancelled");
    });
    return this.requireRun(runId);
  }

  /** 答一个关卡。只有正在等人的关卡答得了。 */
  async answerGate(
    runId: string,
    stepId: string,
    decision: GateDecision,
    note?: string,
  ): Promise<RunRow> {
    const run = this.requireRun(runId);
    const step = stepOfRun(this.database, runId, stepId);
    if (
      step === undefined ||
      (step.kind !== "gate" && step.kind !== "collect")
    ) {
      throw new DomainError(404, "not_found", "这次运行里没有这个关卡。");
    }
    if (step.status !== "waiting" || RUN_FINAL.includes(run.status)) {
      throw new DomainError(409, "gate_not_waiting", "这个关卡没有在等人。");
    }
    let answered = false;
    // 开始前被汇合拦住的 `collect`（`started_at` 为空）：批准 = 带着缺口继续汇总，
    // 拒绝 = 失败。验证升级后的 `collect`（`started_at` 有值）照旧：批准 = 完成。
    if (step.kind === "collect" && step.startedAt === null) {
      await this.serialize(runId, () => {
        const now = this.clock();
        if (decision === "approve") {
          answered = waiveIntegrate(this.database, runId, stepId);
          if (answered) {
            this.publishStep(run, stepId, "pending");
            this.publishGate(run, stepId, "approved");
          }
        } else {
          answered = transitionStep(
            this.database,
            runId,
            stepId,
            ["waiting"],
            "failed",
            {
              endedAt: now,
              reason: "rejected",
              outcome: {
                decision,
                ...(note === undefined || note === "" ? {} : { note }),
              },
            },
          );
          if (answered) {
            this.publishStep(run, stepId, "failed");
            this.publishGate(run, stepId, "rejected");
          }
        }
      });
      if (!answered) {
        throw new DomainError(409, "gate_not_waiting", "这个关卡没有在等人。");
      }
      await this.progress(runId);
      return this.requireRun(runId);
    }
    await this.serialize(runId, () => {
      const now = this.clock();
      answered = transitionStep(
        this.database,
        runId,
        stepId,
        ["waiting"],
        decision === "approve" ? "done" : "failed",
        {
          endedAt: now,
          reason: decision === "approve" ? null : "rejected",
          outcome: {
            // 升级的 collect：人明确接受现状，仍带上这一轮的产出与结论。
            ...(step.kind === "collect" && step.nodeId !== null
              ? {
                  outputs: outputsOf(
                    this.database,
                    step.nodeId,
                    step.startedAt ?? 0,
                  ),
                  ...this.integrationOutcome(run, step),
                }
              : {}),
            decision,
            ...(note === undefined || note === "" ? {} : { note }),
            ...(step.kind === "collect" && step.verdict !== null
              ? { verdict: step.verdict }
              : {}),
          },
        },
      );
      if (answered && step.kind === "collect") {
        this.publishStep(
          run,
          stepId,
          decision === "approve" ? "done" : "failed",
        );
      }
      if (answered) {
        this.publishGate(
          run,
          stepId,
          decision === "approve" ? "approved" : "rejected",
        );
      }
    });
    if (!answered) {
      throw new DomainError(409, "gate_not_waiting", "这个关卡没有在等人。");
    }
    await this.progress(runId);
    return this.requireRun(runId);
  }

  /* --------------------------------- 事件 --------------------------------- */

  handleEvent(event: WorkspaceEvent): void {
    if (this.stopped) return;
    let nodeId: string | undefined;
    if (event.type === "agent.status") {
      const id = (event.status as { nodeId?: unknown }).nodeId;
      if (typeof id === "string") nodeId = id;
      if (nodeId !== undefined) this.trackPrompt(nodeId, event.status);
    } else if (event.type === "agent.delivery") {
      nodeId = event.targetNodeId;
    } else if (event.type === "workflow.task") {
      // 步骤的工作项（`wf-<运行 id>-<步骤 id>`）报了告或落了结束：推进它的运行，
      // 不等 30 秒扫描。
      const owner = runOfItem(this.database, event.taskId);
      if (owner !== undefined) void this.progress(owner);
      return;
    } else if (event.type === "terminal.exit") {
      if (typeof event.nodeId === "string") {
        for (const runId of runsTouchingNode(this.database, event.nodeId)) {
          void this.progress(runId, event.nodeId);
        }
      }
      return;
    }
    if (nodeId === undefined) return;
    for (const runId of runsTouchingNode(this.database, nodeId)) {
      void this.progress(runId);
    }
  }

  private trackPrompt(
    nodeId: string,
    status: Readonly<Record<string, unknown>>,
  ): void {
    const message = status.lastMessage;
    if (status.state !== "working" || typeof message !== "string") return;
    const list = this.prompts.get(nodeId) ?? [];
    if (list.at(-1)?.text !== message) {
      list.push({ text: message, at: this.clock() });
      if (list.length > PROMPT_HISTORY) list.shift();
    }
    this.prompts.set(nodeId, list);
  }

  /** 这一次结束该不该算这一步的：见 {@link prompts}。 */
  private endBelongsToStep(step: StepRow, nodeId: string): boolean {
    const startedAt = step.startedAt ?? 0;
    if (this.clock() - startedAt > OWN_PROMPT_GRACE_MS) return true;
    const known = this.prompts.get(nodeId) ?? [];
    // 这个节点从没报过提示词：认不出，照旧。报过的节点，这一步自己的提示词还没
    // 出现之前的结束一律不算（前面几轮的结束迟到，常常就落在这一步刚开始的时候）。
    if (known.length === 0) return true;
    const since = known.filter((entry) => entry.at >= startedAt);
    const item =
      step.queueId === null
        ? undefined
        : queueItem(this.database, step.queueId);
    const own = (item?.body ?? "")
      .split("\n")
      .map((line) => line.trim())
      .find((line) => line !== "");
    if (own === undefined) return true;
    const fragment = own.slice(0, PROMPT_FRAGMENT);
    return since.some((entry) => entry.text.includes(fragment));
  }

  /** 一遍完整的对账：每次没结束的运行推一次。重启之后第一遍就是续跑。 */
  async sweep(): Promise<void> {
    if (this.stopped) return;
    const runs = activeRuns(this.database);
    if (runs.length === 0) return;
    try {
      await Promise.all(runs.map((run) => this.progress(run.id)));
    } finally {
      // 一遍出错也要续上下一拍：失败的原因多半是下一拍会好的那一类。
      this.rearmIfActive();
    }
  }

  private rearmIfActive(): void {
    if (this.stopped) return;
    try {
      if (activeRuns(this.database).length > 0) this.armSweep();
    } catch {
      // 库暂时读不了：保守地继续扫。
      this.armSweep();
    }
  }

  /**
   * 把一次运行往前推。同一次运行串行：正在推的时候又来一次，就在这一遍之后
   * 再推一遍，而不是并发两遍。`exitedNodeId` 是刚退出终端的节点。
   */
  progress(runId: string, exitedNodeId?: string): Promise<void> {
    if (this.chains.has(runId) && exitedNodeId === undefined) {
      this.again.add(runId);
      return this.chains.get(runId) as Promise<void>;
    }
    return this.serialize(runId, () => this.step(runId, exitedNodeId));
  }

  private serialize(
    runId: string,
    work: () => void | Promise<void>,
  ): Promise<void> {
    const previous = this.chains.get(runId) ?? Promise.resolve();
    const next = previous
      .then(async () => {
        await work();
        while (this.again.delete(runId)) await this.step(runId);
      })
      .catch((error: unknown) => {
        this.log("工作流推进失败", { runId, error: describe(error) });
      })
      .finally(() => {
        if (this.chains.get(runId) === next) this.chains.delete(runId);
      });
    this.chains.set(runId, next);
    return next;
  }

  /* --------------------------------- 推进 --------------------------------- */

  private async step(runId: string, exitedNodeId?: string): Promise<void> {
    const run = runById(this.database, runId);
    if (run === undefined || RUN_FINAL.includes(run.status)) return;
    const collab = this.options.collab();
    const definitions = new Map(
      run.template.steps.map((step) => [step.id, step]),
    );

    // 1. 正在跑的那些：投递落地了没有，这一轮结束了没有。
    for (const step of stepsOf(this.database, runId)) {
      if (step.status !== "running") continue;
      if (step.kind === "gate") continue;
      await this.check(run, step, collab, exitedNodeId);
    }

    // 1b. 停在汇合冲突上的 `collect`：冲突的角色重新交付了就放回去再汇合一次。
    this.resumeHeld(run);

    // 2. 能开始的开始，等不到的跳过。开始一步可能让别的步骤立刻能开始（关卡
    //    不会，投递也不会当场结束），所以一遍就够。
    let steps = stepsOf(this.database, runId);
    const statusOf = new Map(steps.map((step) => [step.stepId, step.status]));
    for (const step of steps) {
      if (step.status !== "pending") continue;
      const definition = definitions.get(step.stepId);
      if (definition === undefined) continue;
      const upstream = definition.after.map((id) => statusOf.get(id));
      if (
        upstream.some(
          (status) =>
            status !== undefined &&
            status !== "done" &&
            STEP_FINAL.includes(status),
        )
      ) {
        if (
          transitionStep(
            this.database,
            runId,
            step.stepId,
            ["pending"],
            "skipped",
            {
              reason: "upstreamFailed",
              endedAt: this.clock(),
            },
          )
        ) {
          statusOf.set(step.stepId, "skipped");
          this.publishStep(run, step.stepId, "skipped");
        }
        continue;
      }
      if (!upstream.every((status) => status === "done")) continue;
      if (
        definition.kind === "collect" &&
        definition.integrate != null &&
        step.reason !== "integrateWaived" &&
        collab !== undefined
      ) {
        const next = await this.integrateFor(run, definition, collab);
        if (next !== "proceed") {
          if (next !== "pending") statusOf.set(step.stepId, next);
          continue;
        }
      }
      const started = await this.begin(run, definition, collab);
      if (started !== undefined) statusOf.set(step.stepId, started);
    }

    // 跳过可能级联：跳过的步骤让等它的步骤也该跳过。再走几遍直到不动。
    for (let pass = 0; pass < run.template.steps.length; pass += 1) {
      let moved = false;
      for (const step of stepsOf(this.database, runId)) {
        if (step.status !== "pending") continue;
        const definition = definitions.get(step.stepId);
        if (definition === undefined) continue;
        const blocked = definition.after.some((id) => {
          const status = statusOf.get(id);
          return (
            status !== undefined &&
            status !== "done" &&
            STEP_FINAL.includes(status)
          );
        });
        if (
          blocked &&
          transitionStep(
            this.database,
            runId,
            step.stepId,
            ["pending"],
            "skipped",
            {
              reason: "upstreamFailed",
              endedAt: this.clock(),
            },
          )
        ) {
          statusOf.set(step.stepId, "skipped");
          this.publishStep(run, step.stepId, "skipped");
          moved = true;
        }
      }
      if (!moved) break;
    }

    // 3. 运行本身的状态。
    steps = stepsOf(this.database, runId);
    const fresh = runById(this.database, runId);
    if (fresh === undefined || RUN_FINAL.includes(fresh.status)) return;
    let next: RunStatus;
    let reason: string | null = null;
    if (steps.every((step) => STEP_FINAL.includes(step.status))) {
      const failed = steps.find((step) => step.status !== "done");
      next = failed === undefined ? "succeeded" : "failed";
      reason =
        failed === undefined
          ? null
          : `${failed.stepId}:${failed.reason ?? failed.status}`;
    } else if (steps.some((step) => step.status === "waiting")) {
      next = "waiting";
    } else {
      next = "running";
    }
    if (next === fresh.status) return;
    const final = RUN_FINAL.includes(next);
    if (
      setRunStatus(
        this.database,
        runId,
        next,
        reason,
        final ? this.clock() : null,
      )
    ) {
      this.publishRun(fresh, next);
    }
  }

  /** 开始一步。答它的新状态；开始不了（缺上下文）答 `undefined`。 */
  private async begin(
    run: RunRow,
    definition: WorkflowStep,
    collab: CollabContext | undefined,
  ): Promise<StepStatus | undefined> {
    const now = this.clock();
    if (definition.kind === "gate") {
      if (
        transitionStep(
          this.database,
          run.id,
          definition.id,
          ["pending"],
          "waiting",
          {
            startedAt: now,
          },
        )
      ) {
        this.publishStep(run, definition.id, "waiting");
        this.publishGate(run, definition.id, "waiting", definition);
        return "waiting";
      }
      return undefined;
    }
    if (collab === undefined) return undefined;
    // 声明了交付要求的 `prompt` 步骤：先建工作项（`pending → running` 之前），角色
    // 用 `canvas report` 交付。建不成就让这一步失败，免得悄悄少了校验。
    if (definition.kind === "prompt") {
      const expect = effectiveExpect(run.template, definition);
      if (expect !== undefined) {
        try {
          await startStepItem(collab, run, definition, expect, now);
        } catch (error) {
          this.log("步骤的工作项没有建成", {
            runId: run.id,
            stepId: definition.id,
            error: describe(error),
          });
          this.fail(run, definition.id, "deliveryFailed");
          return undefined;
        }
      }
    }
    if (
      !transitionStep(
        this.database,
        run.id,
        definition.id,
        ["pending"],
        "running",
        {
          startedAt: now,
        },
      )
    ) {
      return undefined;
    }
    this.publishStep(run, definition.id, "running");
    this.inject(run, definition, collab);
    this.dispatch(run, definition, collab);
    return "running";
  }

  /** 投（或重投）这一步的提示词。投不上就让这一步失败。 */
  private dispatch(
    run: RunRow,
    definition: PromptStep | CollectStep,
    collab: CollabContext,
  ): void {
    const nodeId = run.roles[definition.role];
    if (nodeId === undefined || run.anchorNodeId === null) {
      this.fail(run, definition.id, "roleMissing");
      return;
    }
    let body = renderPrompt(definition.prompt, run.params);
    const suffix = stepSuffix(run.template, definition);
    if (suffix !== "") body = `${body}\n${suffix}`;
    try {
      const queueId = deliverPrompt(collab, {
        workspaceId: run.workspaceId,
        sourceNodeId: run.anchorNodeId,
        targetNodeId: nodeId,
        body,
        nowSeconds: this.nowSeconds(),
      });
      noteDispatched(this.database, run.id, definition.id, queueId);
    } catch (error) {
      const code =
        error instanceof DeliveryRefused ? error.code : "deliveryFailed";
      this.fail(run, definition.id, code);
    }
  }

  /** 正在跑的一步：投递、基准、这一轮的结束。 */
  private async check(
    run: RunRow,
    step: StepRow,
    collab: CollabContext | undefined,
    exitedNodeId: string | undefined,
  ): Promise<void> {
    const nodeId = step.nodeId;
    if (nodeId === null) {
      this.fail(run, step.stepId, "roleMissing");
      return;
    }
    const node = loadNode(this.database, nodeId);
    if (node === undefined) {
      this.fail(run, step.stepId, "nodeDeleted");
      return;
    }
    const status = getAgentStatus(this.database, nodeId);
    let current = step;
    if (!current.delivered) {
      const item =
        current.queueId === null
          ? undefined
          : queueItem(this.database, current.queueId);
      if (item === undefined || item.state === "done") {
        // 没有排队项（投过、过了保留期被清掉）按已投读；基准取这一步开始的时刻，
        // 之后节点任何一次干净的结束都算这一轮的。
        const lost = item === undefined;
        noteDelivered(this.database, run.id, step.stepId, {
          state: lost ? null : (status?.state ?? null),
          eventAt: lost
            ? new Date(step.startedAt ?? 0).toISOString()
            : (status?.lastEventAt ?? null),
          busy:
            !lost &&
            status?.state !== undefined &&
            BUSY_STATES.includes(status.state),
        });
        current = stepOfRun(this.database, run.id, step.stepId) as StepRow;
      } else if (item.state === "cancelled" || item.state === "expired") {
        if (current.attempts < MAX_DELIVERY_ATTEMPTS && collab !== undefined) {
          const definition = run.template.steps.find(
            (entry) => entry.id === step.stepId,
          );
          if (definition !== undefined && definition.kind !== "gate") {
            this.dispatch(run, definition, collab);
          }
          return;
        }
        this.fail(
          run,
          step.stepId,
          item.lastReason ?? `delivery${capitalize(item.state)}`,
        );
        return;
      } else {
        return;
      }
    }
    // 前面几轮的结束迟到，不是这一步的（见 `prompts`）。
    if (
      (status?.state === "done" || status?.state === "error") &&
      !this.endBelongsToStep(current, nodeId)
    ) {
      return;
    }
    const verdict = evaluate(
      {
        condition: "current",
        observedBusy: current.observedBusy,
        baselineEventAt: current.baselineEventAt,
      },
      { exists: true, ...(status === undefined ? {} : { status }) },
    );
    switch (verdict.kind) {
      case "busy":
        noteBusy(this.database, run.id, step.stepId);
        return;
      case "satisfied": {
        const now = this.clock();
        let delivery: StepDelivery | undefined;
        if (current.kind === "collect") {
          const definition = run.template.steps.find(
            (entry) => entry.id === step.stepId,
          );
          if (definition?.kind === "collect" && definition.verify != null) {
            this.settleVerify(run, definition, current, nodeId, collab);
            return;
          }
        } else {
          // 声明了交付要求的步骤：角色这一轮干净结束了，还要看它的工作项过没过。
          const definition = run.template.steps.find(
            (entry) => entry.id === step.stepId,
          );
          if (
            definition?.kind === "prompt" &&
            effectiveExpect(run.template, definition) !== undefined
          ) {
            const state = stepDeliveryState(
              taskRun(this.database, stepTaskId(run.id, step.stepId)),
            );
            if (state.kind === "wait") return;
            if (state.kind === "failed") {
              this.fail(run, step.stepId, state.reason);
              return;
            }
            if (state.kind === "accepted") delivery = state.delivery;
          }
        }
        if (
          transitionStep(
            this.database,
            run.id,
            step.stepId,
            ["running"],
            "done",
            {
              endedAt: now,
              outcome: {
                outputs: outputsOf(
                  this.database,
                  nodeId,
                  current.startedAt ?? 0,
                ),
                ...(delivery === undefined ? {} : { delivery }),
                ...this.integrationOutcome(run, current),
              },
            },
          )
        ) {
          this.publishStep(run, step.stepId, "done");
        }
        return;
      }
      case "failed":
        // 依赖编排说的是「上游」；在这里那就是这一步自己的这一轮。
        this.fail(
          run,
          step.stepId,
          verdict.reason === "upstreamInterrupted"
            ? "turnInterrupted"
            : "turnFailed",
        );
        return;
      case "missing":
        this.fail(run, step.stepId, "nodeDeleted");
        return;
      default:
        // 终端退出了而这一轮没有结束：不会再结束了。
        if (exitedNodeId === nodeId) this.fail(run, step.stepId, "nodeExited");
        return;
    }
  }

  /**
   * 开始一步前放进收件箱的东西：角色的共享约定（每个节点只放一次，键相同
   * `DO NOTHING`）、`collect` 来源步骤的产出、有 `verify` 时这一轮的验证说明。
   * 发信人是起点便签；`outputsOf` 排除 `workflow:` 前缀，所以都不算产出。
   */
  private inject(
    run: RunRow,
    definition: PromptStep | CollectStep,
    collab: CollabContext,
  ): void {
    const targetId = run.roles[definition.role];
    if (targetId === undefined || run.anchorNodeId === null) return;
    const insert = (key: string, body: string): void => {
      this.putMessage(run, targetId, collab, key, body);
    };
    contractMessages(run.template, definition.role).forEach((body, index) => {
      insert(`workflow:${run.id}:contract:${index}`, body);
    });
    const round = stepOfRun(this.database, run.id, definition.id)?.round ?? 0;
    if (definition.kind === "prompt") {
      const expect = effectiveExpect(run.template, definition);
      if (expect !== undefined) {
        insert(
          `workflow:${run.id}:delivery:${definition.id}:${round}`,
          deliveryMessage({
            taskId: stepTaskId(run.id, definition.id),
            expect,
            round,
          }),
        );
      }
      return;
    }
    this.gather(run, definition, collab);
    if (definition.integrate != null) {
      const body = this.integrationBody(run, definition);
      if (body !== undefined) {
        insert(`workflow:${run.id}:integrate:${definition.id}:${round}`, body);
      }
    }
    const note = verifyMessage(run.template, definition, round);
    if (note !== undefined) {
      insert(`workflow:${run.id}:verify:${definition.id}:${round}`, note);
    }
  }

  /** 往角色收件箱放一条（发信人是起点便签；键相同 `DO NOTHING`）。 */
  private putMessage(
    run: RunRow,
    targetId: string,
    collab: CollabContext,
    key: string,
    body: string,
  ): void {
    if (run.anchorNodeId === null) return;
    const nowSeconds = this.nowSeconds();
    collab.database
      .prepare(
        "INSERT INTO agent_mailbox (id, workspace_id, source_node_id, target_node_id, message_key, body, created_at, expires_at) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(source_node_id, target_node_id, message_key) DO NOTHING",
      )
      .run(
        uuidV7(),
        run.workspaceId,
        run.anchorNodeId,
        targetId,
        key,
        body,
        nowSeconds,
        nowSeconds + TTL_SECONDS,
      );
  }

  /** 这个 `collect` 汇合的工作项 id（有生效 `commit` 的来源步骤）。 */
  private integratedIds(run: RunRow, definition: CollectStep): string[] {
    return integratedSteps(run.template, definition).map((step) =>
      stepTaskId(run.id, step.id),
    );
  }

  /** 汇合结果消息：从账本现读现拼，所以重放得到同一份。 */
  private integrationBody(
    run: RunRow,
    definition: CollectStep,
  ): string | undefined {
    const runId = deliveryRunId(run.id);
    const record = integrationRun(this.database, runId);
    if (record === undefined) return undefined;
    const rows = new Map(
      integrationItems(this.database, runId).map((row) => [row.unitId, row]),
    );
    const ids = this.integratedIds(run, definition);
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
      stepOfRun(this.database, run.id, definition.id)?.reason ===
      "integrateWaived";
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
      checkFailed: requested && integrationCheckFailed(this.database, run),
      carried: ids.some(
        (taskId) =>
          taskRun(this.database, taskId)?.expect?.worktree?.carried === true,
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
  private integrationOutcome(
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
    const record = integrationRun(this.database, runId);
    if (record === undefined) return {};
    const ids = new Set(this.integratedIds(run, definition));
    const merged = integrationItems(this.database, runId).filter(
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
   * `collect` 开始前先汇合（契约 §142）。答：`proceed`（继续汇总）、`pending`（别的
   * 路径正在汇合，留着下次再来）或这一步的新状态（`waiting` / `failed`）。
   */
  private async integrateFor(
    run: RunRow,
    definition: CollectStep,
    collab: CollabContext,
  ): Promise<"proceed" | "pending" | StepStatus> {
    if (run.anchorNodeId === null) {
      this.fail(run, definition.id, "anchorMissing");
      return "failed";
    }
    let outcome: Parameters<typeof integrateDecision>[0];
    try {
      const answer = await (this.options.integrate ?? integrateRun)(collab, {
        coordinatorNodeId: run.anchorNodeId,
        runId: deliveryRunId(run.id),
        ...(definition.integrate?.into == null
          ? {}
          : { into: definition.integrate.into }),
        items: this.integratedIds(run, definition),
        check: definition.integrate?.check === true,
      });
      outcome = { answer };
    } catch (error) {
      if (!(error instanceof Refused)) {
        this.log("汇合抛错", { runId: run.id, error: describe(error) });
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
        this.fail(run, definition.id, decision.reason, decision.code);
        return "failed";
      case "hold":
        if (
          holdCollect(this.database, run.id, definition.id, decision.reason)
        ) {
          this.publishStep(run, definition.id, "waiting");
          this.publishGate(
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
  private resumeHeld(run: RunRow): void {
    for (const step of heldCollects(this.database, run.id)) {
      if (step.reason !== "integrateConflict") continue;
      const definition = run.template.steps.find(
        (entry) => entry.id === step.stepId,
      );
      if (definition?.kind !== "collect") continue;
      const ids = new Set(this.integratedIds(run, definition));
      const conflicted = integrationItems(
        this.database,
        deliveryRunId(run.id),
      ).filter((row) => ids.has(row.unitId) && row.state === "conflicted");
      let blocked = false;
      let ready = true;
      for (const row of conflicted) {
        const item = taskRun(this.database, row.unitId);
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
            this.database,
            run.id,
            step.stepId,
            "integrateConflict",
            "integrateBlocked",
          )
        ) {
          this.publishGate(
            run,
            step.stepId,
            "waiting",
            undefined,
            "integrateBlocked",
          );
        }
      } else if (ready && resumeCollect(this.database, run.id, step.stepId)) {
        this.publishStep(run, step.stepId, "pending");
      }
    }
  }

  /** 步骤结束时收它的工作项：还在跑的记 `stopped` / `failed`，并推一帧。 */
  private finishItem(
    run: RunRow,
    stepId: string,
    status: "failed" | "stopped",
    reason: string,
  ): void {
    const definition = run.template.steps.find((entry) => entry.id === stepId);
    if (
      definition?.kind !== "prompt" ||
      effectiveExpect(run.template, definition) === undefined
    ) {
      return;
    }
    const taskId = stepTaskId(run.id, stepId);
    if (finishTask(this.database, taskId, status, { reason }, this.clock())) {
      publishTask(this.database, this.options.collab()?.publish, taskId);
    }
  }

  /**
   * 带 `verify` 的 `collect` 这一轮结束了：按汇总角色报的结论判定（`verify.ts`）。
   * 通过照旧完成；没过且能退回就把问题发给相关角色重做、自己回到 `pending`；
   * 其余升级成等人的关卡。
   */
  private settleVerify(
    run: RunRow,
    definition: CollectStep,
    current: StepRow,
    nodeId: string,
    collab: CollabContext | undefined,
  ): void {
    const rows = stepsOf(this.database, run.id);
    const views: VerifyStepView[] = rows.map((row) => {
      const entry = run.template.steps.find((item) => item.id === row.stepId);
      return {
        stepId: row.stepId,
        kind: row.kind,
        status: row.status,
        role: entry === undefined || entry.kind === "gate" ? null : entry.role,
        after: entry?.after ?? [],
      };
    });
    const decision = verifyDecision({
      step: definition,
      round: current.round,
      verdict: current.verdict,
      steps: views,
    });
    const now = this.clock();
    if (
      decision.kind === "done" &&
      definition.integrate?.check === true &&
      integrationCheckFailed(this.database, run)
    ) {
      // 检查没过，汇总角色却报了通过：不让「运行成功」带着一个没人认可的失败检查。
      if (
        escalateCollect(
          this.database,
          run.id,
          current.stepId,
          "integrateCheckFailed",
        )
      ) {
        this.publishStep(run, current.stepId, "waiting");
        this.publishGate(
          run,
          current.stepId,
          "waiting",
          undefined,
          "integrateCheckFailed",
        );
      }
      return;
    }
    if (decision.kind === "done") {
      if (
        transitionStep(
          this.database,
          run.id,
          current.stepId,
          ["running"],
          "done",
          {
            endedAt: now,
            outcome: {
              outputs: outputsOf(this.database, nodeId, current.startedAt ?? 0),
              ...(current.verdict === null ? {} : { verdict: current.verdict }),
              ...this.integrationOutcome(run, current),
            },
          },
        )
      ) {
        this.publishStep(run, current.stepId, "done");
      }
      return;
    }
    if (decision.kind === "retry" && collab !== undefined) {
      const hasContract = (roleId: string): boolean =>
        (run.template.contract?.text ?? "") !== "" ||
        (run.template.contract?.owns?.[roleId]?.length ?? 0) > 0;
      for (const target of decision.reopen) {
        if (!reopenStep(this.database, run.id, target.stepId, now)) continue;
        this.publishStep(run, target.stepId, "running");
        const entry = run.template.steps.find(
          (item) => item.id === target.stepId,
        );
        if (entry === undefined || entry.kind === "gate") continue;
        // 有工作项的来源步骤：新一轮必须重新提交、重新报告。
        const expect =
          entry.kind === "prompt"
            ? effectiveExpect(run.template, entry)
            : undefined;
        const roleNode = run.roles[entry.role];
        if (expect !== undefined && entry.kind === "prompt") {
          const taskId = stepTaskId(run.id, entry.id);
          if (reopenRound(this.database, taskId, now)) {
            publishTask(this.database, collab.publish, taskId);
          }
          if (roleNode !== undefined) {
            const round =
              stepOfRun(this.database, run.id, entry.id)?.round ?? 0;
            this.putMessage(
              run,
              roleNode,
              collab,
              `workflow:${run.id}:delivery:${entry.id}:${round}`,
              deliveryMessage({ taskId, expect, round }),
            );
          }
        }
        this.deliver(
          run,
          target.stepId,
          run.roles[entry.role],
          feedbackBody({
            collectStepId: definition.id,
            round: current.round,
            issues: target.issues,
            hasContract: hasContract(entry.role),
          }),
          collab,
        );
      }
      if (requeueCollect(this.database, run.id, current.stepId)) {
        this.publishStep(run, current.stepId, "pending");
      }
      return;
    }
    const reason =
      decision.kind === "escalate" ? decision.reason : "verifyFailed";
    if (escalateCollect(this.database, run.id, current.stepId, reason)) {
      this.publishStep(run, current.stepId, "waiting");
      this.publishGate(run, current.stepId, "waiting", undefined, reason);
    }
  }

  /** 把一段正文投给角色节点并记下排队项；投不上让那一步失败。 */
  private deliver(
    run: RunRow,
    stepId: string,
    nodeId: string | undefined,
    body: string,
    collab: CollabContext,
  ): void {
    if (nodeId === undefined || run.anchorNodeId === null) {
      this.fail(run, stepId, "roleMissing");
      return;
    }
    try {
      const queueId = deliverPrompt(collab, {
        workspaceId: run.workspaceId,
        sourceNodeId: run.anchorNodeId,
        targetNodeId: nodeId,
        body,
        nowSeconds: this.nowSeconds(),
      });
      noteDispatched(this.database, run.id, stepId, queueId);
    } catch (error) {
      this.fail(
        run,
        stepId,
        error instanceof DeliveryRefused ? error.code : "deliveryFailed",
      );
    }
  }

  /**
   * `collect`：来源步骤的产出放进目标节点的收件箱（发信人是产出它的那个节点）。
   * 已经是发给目标的 `post` 不再放第二份。
   */
  private gather(
    run: RunRow,
    definition: CollectStep,
    collab: CollabContext,
  ): void {
    const targetId = run.roles[definition.role];
    if (targetId === undefined) return;
    const nowSeconds = this.nowSeconds();
    const insert = collab.database.prepare(
      "INSERT INTO agent_mailbox (id, workspace_id, source_node_id, target_node_id, message_key, body, created_at, expires_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(source_node_id, target_node_id, message_key) DO NOTHING",
    );
    for (const sourceStepId of definition.from) {
      const source = stepOfRun(this.database, run.id, sourceStepId);
      if (source?.nodeId == null || source.nodeId === targetId) continue;
      if (loadNode(this.database, source.nodeId) === undefined) continue;
      // 被退回重做过的来源（round > 0）用新键，否则新产出被 DO NOTHING 吞掉。
      const prefix =
        source.round > 0
          ? `workflow:${run.id}:${sourceStepId}:${source.round}`
          : `workflow:${run.id}:${sourceStepId}`;
      (source.outcome?.outputs ?? []).forEach((output, index) => {
        if (output.target === targetId) return;
        insert.run(
          uuidV7(),
          run.workspaceId,
          source.nodeId,
          targetId,
          `${prefix}:${index}`,
          output.body,
          nowSeconds,
          nowSeconds + TTL_SECONDS,
        );
      });
    }
    collab.nudge?.(targetId);
  }

  private fail(
    run: RunRow,
    stepId: string,
    reason: string,
    note?: string,
  ): void {
    if (
      transitionStep(
        this.database,
        run.id,
        stepId,
        ["running", "pending"],
        "failed",
        {
          reason,
          endedAt: this.clock(),
          ...(note === undefined ? {} : { outcome: { note } }),
        },
      )
    ) {
      this.publishStep(run, stepId, "failed");
      this.finishItem(run, stepId, "failed", reason);
    }
  }

  /* --------------------------------- 发布 --------------------------------- */

  private publishRun(run: RunRow, status: RunStatus): void {
    this.options.collab()?.publish(run.workspaceId, {
      type: "workflow.run",
      runId: run.id,
      boardId: run.boardId,
      status,
    });
  }

  private publishStep(
    run: RunRow,
    stepId: string,
    stepStatus: StepStatus,
  ): void {
    const current = runById(this.database, run.id);
    this.options.collab()?.publish(run.workspaceId, {
      type: "workflow.run",
      runId: run.id,
      boardId: run.boardId,
      status: current?.status ?? run.status,
      stepId,
      stepStatus,
      round: stepOfRun(this.database, run.id, stepId)?.round ?? 0,
    });
  }

  private publishGate(
    run: RunRow,
    stepId: string,
    state: "waiting" | "approved" | "rejected" | "cancelled",
    definition?: GateStep,
    reason?: string,
  ): void {
    const gate =
      definition ??
      (run.template.steps.find((step) => step.id === stepId) as
        GateStep | undefined);
    this.options.collab()?.publish(run.workspaceId, {
      type: "workflow.gate",
      runId: run.id,
      boardId: run.boardId,
      stepId,
      label: gate?.label ?? stepId,
      state,
      ...(run.frameId === null ? {} : { nodeId: run.frameId }),
      ...(reason === undefined ? {} : { reason }),
    });
  }

  /* --------------------------------- 杂项 --------------------------------- */

  private nowSeconds(): number {
    return Math.floor(this.clock() / 1000);
  }

  private requireCollab(): CollabContext {
    const collab = this.options.collab();
    if (collab === undefined) {
      throw new DomainError(503, "unavailable", "协作域还没有装配好。");
    }
    return collab;
  }

  private requireRun(runId: string): RunRow {
    const run = runById(this.database, runId);
    if (run === undefined) {
      throw new DomainError(404, "not_found", "没有这次运行。");
    }
    return run;
  }
}

/**
 * 一步的产出：角色节点在这一步开始之后 `post` 出去的正文，最早的在前。回执
 * 与引擎自己放进收件箱的副本不算。
 */
function outputsOf(
  database: DatabaseSync,
  nodeId: string,
  since: number,
): StepOutput[] {
  const rows = database
    .prepare(
      "SELECT target_node_id, message_key, body, created_at FROM agent_mailbox " +
        "WHERE source_node_id = ? AND created_at >= ? AND message_key NOT LIKE ? " +
        "AND message_key NOT LIKE 'workflow:%' ORDER BY sequence LIMIT ?",
    )
    .all(
      nodeId,
      Math.floor(since / 1000),
      `${RECEIPT_KEY_PREFIX}%`,
      MAX_OUTPUTS,
    ) as {
    target_node_id: string;
    message_key: string;
    body: string;
    created_at: number;
  }[];
  return rows.map((row) => ({
    key: row.message_key,
    body: row.body,
    at: new Date(Number(row.created_at) * 1000).toISOString(),
    target: row.target_node_id,
  }));
}

export function workspaceOfBoard(
  database: DatabaseSync,
  boardId: string,
): string | undefined {
  const row = database
    .prepare("SELECT workspace_id FROM boards WHERE id = ?")
    .get(boardId) as { workspace_id?: string } | undefined;
  return row?.workspace_id;
}

function capitalize(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 模板里有没有带 `integrate` 的 `collect`。 */
function hasIntegrate(template: TemplateRow["template"]): boolean {
  return template.steps.some(
    (step) => step.kind === "collect" && step.integrate != null,
  );
}

/** 步骤的工作项（`wf-<运行 id>-<步骤 id>`）属于哪次运行；不是引擎的工作项答 `undefined`。 */
function runOfItem(database: DatabaseSync, taskId: string): string | undefined {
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
function integrationCheckFailed(database: DatabaseSync, run: RunRow): boolean {
  const record = integrationRun(database, deliveryRunId(run.id));
  if (record === undefined || record.check === null) return false;
  return (
    record.check.headOid === record.headOid &&
    (record.check.timedOut || record.check.exitCode !== 0)
  );
}
