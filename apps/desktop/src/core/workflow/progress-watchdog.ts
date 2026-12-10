import type { DatabaseSync } from "node:sqlite";

import type { AgentBlockReason } from "@armadra/shared";
import type { WorkspaceEvent } from "../bus";
import { getAgentStatus } from "../agent/status";
import { waitedOn } from "../collab/control/wait";
import { countFresh } from "../collab/router-events";
import type { AllWaitingEvent, LimitEvent } from "../collab/router-sources";
import {
  type StallKind,
  type StallSource,
  type StallSubject,
  stallBasis,
  withStalled,
} from "../agent/stalled";
import { runningTaskRuns, type TaskRun } from "./task-runs";
import { stageOf } from "./work-items";

/**
 * 进展看门狗（契约 §91，规则版，只提示不处置）。
 *
 * 协调者分派出去的成员卡住、空转、停在提示符上时没有任何东西能察觉：现有的
 * 看门狗只看中继进程活没活着。这里补上 Agent 层「进程还活着，但已经很久没有
 * 实质进展」的三种判定，数据全来自已有的表与内存里的观察，不开新的采集通道：
 *
 *   * `stalled`（停滞）：`agent_status.state` 是 `working`，最后一次 hook 上报与
 *     终端 / 会话最近一次输出都已超过 N 分钟（`watchdog.stalledMinutes`）；
 *   * `idleWaiting`（空等）：节点不在忙，它还有一个没结束的分派任务，投递已经
 *     完成，成员也没有 `post` 过这个任务的结论，且这样已超过 N 分钟；工作项
 *     已经在 `person/*`（等人验收、回答、处理）的不算空等；
 *   * `needsHuman`（等人太久）：`blocked` / `waiting` 超过 M 分钟
 *     （`watchdog.needsHumanMinutes`）。审批推送本来就有，这里只提醒还没处理的。
 *
 * 判定出来之后做三件事，**都不动节点本身**：
 *   1. 标记挂上 `agent.status` 帧（`stalled` 字段，分派抽屉与节点头读它）；
 *   2. 帧经推送规则变成一条 `stalled` 通知（只发给有 `canvas:read` 的人，
 *      正文不带终端原文，`push/triggers.ts`）；
 *   3. 节点是某个运行中任务的成员时，给协调者写一条 `stalled` 事件（统一事件
 *      队列，契约 §93，`collab/router-sources.ts::recordStalled`），由 core 在
 *      协调者空闲时合并进卡片；协调者决定重试、追问还是上报给人。
 * 不打断、不重启、不替人回答任何东西。
 *
 * 另有两件事（契约 §133）：
 *   * 成员的状态行第一次带上 `block_reason`（额度、限流、未登录）时给协调者写一条
 *     `limited` 事件，既由 `agent.status` 帧即时触发（{@link noteStatus}），也由
 *     兜底扫描补上；同一次进入只写一次；
 *   * 全员空等（{@link reviewRuns}）：协调者名下每个进行中的成员都不在动、没有未投的
 *     队列项、协调者自己也没在动，且持续满 `watchdog.stalledMinutes`，就写一条
 *     `stalled` 事件（id 取成员阶段与报告时刻的指纹）并给协调者节点挂 `allWaiting`
 *     标记。它是运行级判定，与成员级的 `idleWaiting` 并存。
 *
 * 去重：同一个节点处在同一个判定（种类 + 状态指纹）时只提示一次；状态指纹是
 * 「状态 + 最后一次上报的时刻」，节点有了新上报，旧判定作废，之后再满足条件重新
 * 计时、重新提示。标记与「已提示」只在内存里：重启后最多对仍然卡着的节点再提示
 * 一次。
 *
 * 扫描由 `task-watch.ts` 的 60 秒兜底扫描带着跑（`TaskWatchOptions.onTick`），
 * 不另开定时器。
 */

/** 默认阈值（分钟）；设置 `watchdog.*` 可调，`0` 关闭对应判定。 */
export const DEFAULT_STALLED_MINUTES = 10;
export const DEFAULT_NEEDS_HUMAN_MINUTES = 15;

export interface WatchdogThresholds {
  /** 毫秒；`0` = 关。 */
  readonly stalledMs: number;
  readonly needsHumanMs: number;
}

/** 成员级的三种判定；`allWaiting` 是协调者级的，另走 {@link ProgressWatchdog.reviewRuns}。 */
export type MemberStallKind = Exclude<StallKind, "allWaiting">;

export interface WatchdogWake {
  readonly coordinatorNodeId: string;
  readonly memberNodeId: string;
  readonly taskId: string;
  readonly reason: MemberStallKind;
  readonly minutes: number;
  readonly basis: string;
  /** `needsHuman` 的成员停在额度 / 限流 / 未登录上（§133）。 */
  readonly blockReason?: AgentBlockReason | undefined;
}

export interface ProgressWatchdogOptions {
  readonly database: DatabaseSync;
  /** 推帧；协作域还没装好时缺席。 */
  readonly publish: () =>
    ((workspaceId: string, event: WorkspaceEvent) => void) | undefined;
  /** 每次现读：设置改了下一轮扫描就生效。 */
  readonly thresholds: () => WatchdogThresholds;
  /** 节点最近一次输出的时刻（毫秒）：终端的 PTY 输出、ACP 会话的时间线写入。 */
  readonly lastOutputAt: (nodeId: string) => number | undefined;
  /** 这个节点此刻是不是有一个在跑的会话（没有会话的节点不判）。 */
  readonly running: (nodeId: string) => boolean;
  /** 给协调者写一条 `stalled` 事件；事件 id 确定，同一个判定只写一次。 */
  readonly wake: (wake: WatchdogWake) => void;
  /** 成员停在额度 / 限流 / 未登录上：给协调者写一条 `limited` 事件（§133）。 */
  readonly limited?: (limit: LimitEvent) => void;
  /** 全员空等：给协调者写一条 `stalled` 事件（§133）。 */
  readonly allWaiting?: (event: AllWaitingEvent) => void;
  /** 这个任务此刻有没有人在 `wait`；缺省用协作域的登记。 */
  readonly waited?: (taskId: string, nowMs: number) => boolean;
  /** 毫秒。 */
  readonly clock?: () => number;
  readonly log?: (message: string, fields?: Record<string, unknown>) => void;
}

interface Mark {
  readonly kind: StallKind;
  readonly basis: string;
  readonly workspaceId: string;
}

interface Verdict {
  readonly kind: MemberStallKind;
  /** 已经多久（毫秒）。 */
  readonly quietMs: number;
}

interface CandidateRow {
  node_id: string;
}

const BUSY_STATES: ReadonlySet<string> = new Set(["blocked", "waiting"]);

export class ProgressWatchdog implements StallSource {
  private readonly marks = new Map<string, Mark>();
  /** 协调者节点上的 `allWaiting` 标记（运行级，不属于成员级的 {@link marks}）。 */
  private readonly runMarks = new Map<string, Mark>();
  /** 每个协调者上一次写过 `allWaiting` 事件的指纹：成员没变就不再判。 */
  private readonly runSeen = new Map<string, string>();
  /** 每个成员上一次写过 `limited` 事件的状态指纹。 */
  private readonly limitSeen = new Map<string, string>();

  constructor(private readonly options: ProgressWatchdogOptions) {}

  /** 这行状态上有没有标记；指纹对不上（节点有了新上报）就是没有。 */
  stalledOf(subject: StallSubject): StallKind | undefined {
    const mark = this.marks.get(subject.nodeId);
    if (mark !== undefined && mark.basis === stallBasis(subject)) {
      return mark.kind;
    }
    const run = this.runMarks.get(subject.nodeId);
    if (run !== undefined && run.basis === stallBasis(subject)) return run.kind;
    return undefined;
  }

  /** 当前挂着的标记数（用例与日志用）。 */
  size(): number {
    return this.marks.size + this.runMarks.size;
  }

  /** 看一遍所有候选节点；答这一遍新挂上的标记数。 */
  scan(): number {
    const now = (this.options.clock ?? Date.now)();
    const limits = this.options.thresholds();
    const tasks = this.membersOfRunningTasks();
    const seen = new Set<string>();
    let raised = 0;
    for (const nodeId of this.candidates(tasks)) {
      seen.add(nodeId);
      try {
        if (this.review(nodeId, now, limits, tasks.get(nodeId) ?? [])) {
          raised += 1;
        }
      } catch (error) {
        this.options.log?.("进展看门狗扫描失败", {
          node: nodeId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    // 不再是候选的节点（恢复成 `done`、会话没了、节点删了）：摘掉标记。
    for (const nodeId of [...this.marks.keys()]) {
      if (!seen.has(nodeId)) this.clear(nodeId);
    }
    try {
      raised += this.reviewRuns(now, limits);
    } catch (error) {
      this.options.log?.("全员空等判定失败", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
    return raised;
  }

  /** 进程里的标记全丢（装配体停下时）。 */
  reset(): void {
    this.marks.clear();
    this.runMarks.clear();
    this.runSeen.clear();
    this.limitSeen.clear();
  }

  /**
   * 节点的状态行换了：带着额度 / 限流 / 未登录原因的，马上给协调者写 `limited` 事件
   * （契约 §133），不等下一次 60 秒扫描。没有原因就忘掉这个节点上次写过的指纹。
   */
  noteStatus(nodeId: string): void {
    const status = getAgentStatus(this.options.database, nodeId);
    if (status === undefined) return;
    this.reviewLimit(status, this.tasksOfNode(nodeId));
  }

  private tasksOfNode(nodeId: string): TaskRun[] {
    return runningTaskRuns(this.options.database).filter(
      (run) => run.nodeId === nodeId,
    );
  }

  private reviewLimit(
    status: NonNullable<ReturnType<typeof getAgentStatus>>,
    tasks: readonly TaskRun[],
  ): void {
    if (status.state !== "blocked" || status.blockReason === undefined) {
      this.limitSeen.delete(status.nodeId);
      return;
    }
    const basis = stallBasis(status);
    if (this.limitSeen.get(status.nodeId) === basis) return;
    this.limitSeen.set(status.nodeId, basis);
    for (const task of tasks) {
      this.options.limited?.({
        coordinatorNodeId: task.coordinatorNodeId,
        memberNodeId: status.nodeId,
        taskId: task.taskId,
        reason: status.blockReason,
        resetsAt: status.blockResetsAt,
        basis,
      });
    }
  }

  /* --------------------------------- 判定 --------------------------------- */

  private review(
    nodeId: string,
    now: number,
    limits: WatchdogThresholds,
    tasks: readonly TaskRun[],
  ): boolean {
    const status = getAgentStatus(this.options.database, nodeId);
    if (status !== undefined) this.reviewLimit(status, tasks);
    const verdict =
      status === undefined || !this.options.running(nodeId)
        ? undefined
        : this.judge(status, now, limits, tasks);
    const previous = this.marks.get(nodeId);
    if (status === undefined || verdict === undefined) {
      if (previous !== undefined) this.clear(nodeId);
      return false;
    }
    const basis = stallBasis(status);
    if (previous?.kind === verdict.kind && previous.basis === basis) {
      return false;
    }
    this.marks.set(nodeId, {
      kind: verdict.kind,
      basis,
      workspaceId: status.workspaceId,
    });
    this.publishStatus(nodeId, status.workspaceId);
    const minutes = Math.floor(verdict.quietMs / 60_000);
    for (const task of tasks) {
      this.options.wake({
        coordinatorNodeId: task.coordinatorNodeId,
        memberNodeId: nodeId,
        taskId: task.taskId,
        reason: verdict.kind,
        minutes,
        basis,
        blockReason:
          verdict.kind === "needsHuman" ? status.blockReason : undefined,
      });
    }
    this.options.log?.("进展看门狗标记了一个节点", {
      node: nodeId,
      kind: verdict.kind,
      minutes,
    });
    return true;
  }

  private judge(
    status: NonNullable<ReturnType<typeof getAgentStatus>>,
    now: number,
    limits: WatchdogThresholds,
    tasks: readonly TaskRun[],
  ): Verdict | undefined {
    // CLI 已经说过自己退出了：不是卡住，是没了（终端退出自有一套收尾）。
    if (status.sessionPhase === "end") return undefined;
    const reported = Date.parse(status.lastEventAt ?? status.updatedAt);
    if (!Number.isFinite(reported)) return undefined;
    const state = status.state;

    if (state === "working") {
      if (limits.stalledMs <= 0) return undefined;
      const output = this.options.lastOutputAt(status.nodeId);
      const quietSince = Math.max(reported, output ?? 0);
      const quietMs = now - quietSince;
      return quietMs >= limits.stalledMs
        ? { kind: "stalled", quietMs }
        : undefined;
    }

    if (state !== undefined && BUSY_STATES.has(state)) {
      if (limits.needsHumanMs <= 0) return undefined;
      const quietMs = now - reported;
      return quietMs >= limits.needsHumanMs
        ? { kind: "needsHuman", quietMs }
        : undefined;
    }

    // 空等：不在忙，却还有一个没结束的任务、投递已经完成、没有结论。
    if (limits.stalledMs <= 0 || tasks.length === 0) return undefined;
    let quietMs = -1;
    for (const task of tasks) {
      if (this.deliveryPending(task) || this.concluded(task, reported)) {
        continue;
      }
      // 工作项已经交到人手里（`person/*`，契约 §90）：在等人，不是空等。
      if (
        stageOf(this.options.database, task, Math.floor(now / 1000)).startsWith(
          "person/",
        )
      ) {
        continue;
      }
      quietMs = Math.max(quietMs, now - Math.max(reported, task.startedAt));
    }
    return quietMs >= limits.stalledMs
      ? { kind: "idleWaiting", quietMs }
      : undefined;
  }

  /** 协调者投给成员的最近一条还没投完：这一轮还没开始，不算空等。 */
  private deliveryPending(task: TaskRun): boolean {
    const row = this.options.database
      .prepare(
        "SELECT state FROM agent_send_queue WHERE source_node_id = ? AND target_node_id = ? " +
          "ORDER BY created_at DESC, rowid DESC LIMIT 1",
      )
      .get(task.coordinatorNodeId, task.nodeId) as
      { state?: string } | undefined;
    return row?.state === "queued" || row?.state === "delivering";
  }

  /** 成员在最近一次上报之后 `post` 过这个任务的东西（结论或进展）。 */
  private concluded(task: TaskRun, sinceMs: number): boolean {
    const prefix = `task:${task.taskId}`;
    const row = this.options.database
      .prepare(
        "SELECT 1 AS found FROM agent_mailbox WHERE source_node_id = ? AND created_at >= ? " +
          "AND (message_key = ? OR substr(message_key, 1, ?) = ?) LIMIT 1",
      )
      .get(
        task.nodeId,
        Math.floor(sinceMs / 1000),
        prefix,
        prefix.length + 1,
        `${prefix}:`,
      );
    return row !== undefined;
  }

  /* ------------------------------ 全员空等 -------------------------------- */

  /**
   * 对每个有进行中任务行的协调者判一次「全员空等」（契约 §133）。六个条件**都**成立
   * 才算：有进行中的行；每一行都不在 `working`（也不在 `working/queued`）；没有未投
   * 的队列项、没有等着依赖启动的成员；协调者自己不在 `working`、也没有 `wait` 挂着；
   * 协调者没有还没进过卡片的事件；以上持续满 `watchdog.stalledMinutes`（`0` 关闭）。
   * 答这一遍新判出的数目。
   */
  private reviewRuns(now: number, limits: WatchdogThresholds): number {
    const byCoordinator = new Map<string, TaskRun[]>();
    for (const run of runningTaskRuns(this.options.database)) {
      const list = byCoordinator.get(run.coordinatorNodeId) ?? [];
      list.push(run);
      byCoordinator.set(run.coordinatorNodeId, list);
    }
    // 不再有进行中行的协调者：摘掉标记与指纹。
    for (const nodeId of [...this.runMarks.keys()]) {
      if (!byCoordinator.has(nodeId)) this.clearRun(nodeId);
    }
    for (const nodeId of [...this.runSeen.keys()]) {
      if (!byCoordinator.has(nodeId)) this.runSeen.delete(nodeId);
    }
    let raised = 0;
    for (const [coordinator, runs] of byCoordinator) {
      try {
        if (this.reviewRun(coordinator, runs, now, limits)) raised += 1;
      } catch (error) {
        this.options.log?.("全员空等扫描失败", {
          node: coordinator,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return raised;
  }

  private reviewRun(
    coordinator: string,
    runs: readonly TaskRun[],
    now: number,
    limits: WatchdogThresholds,
  ): boolean {
    const database = this.options.database;
    const verdict =
      limits.stalledMs <= 0
        ? undefined
        : this.judgeRun(coordinator, runs, now, limits.stalledMs);
    if (verdict === undefined) {
      this.runSeen.delete(coordinator);
      this.clearRun(coordinator);
      return false;
    }
    if (this.runSeen.get(coordinator) === verdict.fingerprint) return false;
    this.runSeen.set(coordinator, verdict.fingerprint);
    const status = getAgentStatus(database, coordinator);
    if (status !== undefined) {
      this.runMarks.set(coordinator, {
        kind: "allWaiting",
        basis: stallBasis(status),
        workspaceId: status.workspaceId,
      });
      this.publishStatus(coordinator, status.workspaceId);
    }
    this.options.allWaiting?.({
      coordinatorNodeId: coordinator,
      fingerprint: verdict.fingerprint,
      total: runs.length,
      counts: verdict.counts,
      recent: verdict.recent,
    });
    this.options.log?.("进展看门狗判出全员空等", {
      node: coordinator,
      members: runs.length,
    });
    return true;
  }

  private judgeRun(
    coordinator: string,
    runs: readonly TaskRun[],
    now: number,
    thresholdMs: number,
  ):
    | {
        readonly fingerprint: string;
        readonly counts: AllWaitingEvent["counts"];
        readonly recent: readonly string[];
      }
    | undefined {
    const database = this.options.database;
    const seconds = Math.floor(now / 1000);
    // 2. 每一行都不在动。
    const stages: { run: TaskRun; stage: string }[] = [];
    for (const run of runs) {
      const stage = stageOf(database, run, seconds);
      if (stage === "working" || stage === "working/queued") return undefined;
      stages.push({ run, stage });
    }
    // 4. 协调者自己不在动，也没有 `wait` 挂着。
    const own = getAgentStatus(database, coordinator);
    if (own?.state === "working") return undefined;
    const waited = this.options.waited ?? waitedOn;
    if (runs.some((run) => waited(run.taskId, now))) return undefined;
    // 5. 卡片马上就到：不再叠一条。
    if (countFresh(database, coordinator) > 0) return undefined;
    // 3. 没有未投的队列项，没有等着依赖启动的成员。
    const nodes = [...new Set([coordinator, ...runs.map((run) => run.nodeId)])];
    const marks = nodes.map(() => "?").join(",");
    const queued = database
      .prepare(
        "SELECT MAX(created_at) AS newest, " +
          "SUM(CASE WHEN state IN ('queued','delivering') THEN 1 ELSE 0 END) AS open " +
          `FROM agent_send_queue WHERE target_node_id IN (${marks}) OR source_node_id = ?`,
      )
      .get(...nodes, coordinator) as {
      newest: number | null;
      open: number | null;
    };
    if (Number(queued.open ?? 0) > 0) return undefined;
    const members = nodes.slice(1);
    if (members.length > 0) {
      const launching = database
        .prepare(
          "SELECT 1 AS one FROM agent_dependency_launches WHERE state = 'waiting' " +
            `AND node_id IN (${members.map(() => "?").join(",")}) LIMIT 1`,
        )
        .get(...members);
      if (launching !== undefined) return undefined;
    }
    // 6. 持续满阈值：起点取成员与协调者最后一次上报、最近一次队列项、最近一次报告
    //    三者里最晚的。
    let since = (queued.newest ?? 0) * 1000;
    for (const node of nodes) {
      const status = getAgentStatus(database, node);
      const reported = Date.parse(
        status?.lastEventAt ?? status?.updatedAt ?? "",
      );
      if (Number.isFinite(reported)) since = Math.max(since, reported);
    }
    for (const { run } of stages) {
      const at = Date.parse(run.report?.at ?? "");
      if (Number.isFinite(at)) since = Math.max(since, at);
      since = Math.max(since, run.startedAt);
    }
    if (now - since < thresholdMs) return undefined;

    const counts = { review: 0, decision: 0, stuck: 0, idle: 0 };
    for (const { stage } of stages) {
      if (stage === "person/review") counts.review += 1;
      else if (stage === "person/answer") counts.decision += 1;
      else if (stage.startsWith("person/")) counts.stuck += 1;
      else counts.idle += 1;
    }
    const fingerprint = stages
      .map(({ run, stage }) => `${run.taskId}|${stage}|${run.report?.at ?? ""}`)
      .sort()
      .join("\n");
    const recent = stages
      .filter(({ run }) => run.report !== null)
      .sort(
        (a, b) =>
          Date.parse(b.run.report?.at ?? "") -
          Date.parse(a.run.report?.at ?? ""),
      )
      .slice(0, 5)
      .map(({ run }) => run.taskId);
    return { fingerprint, counts, recent };
  }

  private clearRun(nodeId: string): void {
    const mark = this.runMarks.get(nodeId);
    if (mark === undefined) return;
    this.runMarks.delete(nodeId);
    this.publishStatus(nodeId, mark.workspaceId);
  }

  /* --------------------------------- 候选 --------------------------------- */

  /** 运行中的任务行按成员节点分组（同一节点可能有多行）。 */
  private membersOfRunningTasks(): Map<string, TaskRun[]> {
    const byNode = new Map<string, TaskRun[]>();
    for (const run of runningTaskRuns(this.options.database)) {
      const list = byNode.get(run.nodeId) ?? [];
      list.push(run);
      byNode.set(run.nodeId, list);
    }
    return byNode;
  }

  private candidates(tasks: ReadonlyMap<string, TaskRun[]>): Set<string> {
    const rows = this.options.database
      .prepare(
        "SELECT a.node_id AS node_id FROM agent_status a " +
          "WHERE a.state IN ('working','waiting','blocked') " +
          // 和 `hook/store.ts` 的清扫同一条理由：状态表不跟着节点删。
          "AND EXISTS (SELECT 1 FROM nodes n WHERE n.id = a.node_id) LIMIT 500",
      )
      .all() as unknown as CandidateRow[];
    const nodes = new Set(rows.map((row) => row.node_id));
    for (const nodeId of tasks.keys()) nodes.add(nodeId);
    return nodes;
  }

  /* --------------------------------- 发帧 --------------------------------- */

  private clear(nodeId: string): void {
    const mark = this.marks.get(nodeId);
    if (mark === undefined) return;
    this.marks.delete(nodeId);
    this.publishStatus(nodeId, mark.workspaceId);
  }

  /** 把节点当前的状态行（带上或不带标记）推一帧；节点没了就不推。 */
  private publishStatus(nodeId: string, workspaceId: string): void {
    const publish = this.options.publish();
    if (publish === undefined) return;
    const status = getAgentStatus(this.options.database, nodeId);
    if (status === undefined) return;
    publish(workspaceId, {
      type: "agent.status",
      status: withStalled(status) as unknown as Record<string, unknown>,
    });
  }
}
