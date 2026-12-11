import type { DatabaseSync } from "node:sqlite";

import { gitService } from "../../git/index";
import { invalidate } from "../../git/discovery";
import {
  BASELINE_REF_PREFIX,
  validBaselineSlug,
} from "../../git/repository/baseline";
import { startOperation } from "../../git/repository/queue";
import type {
  DropBaselineOutcome,
  ReclaimOutcome,
} from "../../git/repository/reclaim";
import { RepositoryService } from "../../git/repository/service";
import { isTerminal, type RepositoryAction } from "../../git/repository/types";
import { parseWorktrees } from "../../git/repository/parse";
import {
  type TaskRun,
  setTaskTerminalListener,
  setWorkItemsOrphanedListener,
  taskRun,
} from "../../workflow/task-runs";
import { canonicalize } from "../../workspaces/roots";
import { getWorkspace } from "../../workspaces/table";
import { loadSession } from "../nodes";
import {
  AUTO_BRANCH_PREFIX,
  WORKTREE_DIR,
  itemSlug,
} from "../control/worktree";
import { INTEGRATE_DIR, integrateRunning } from "./integrate";
import { integrationRun } from "./integration-store";

/**
 * 交付产物的回收（Armadra#1141，设计稿 R6，契约 §133 / §138 / §140）。
 *
 * 派发会留下三样东西：`refs/armadra/baseline/<工作项>`、成员的缺省 worktree
 * `.worktrees/<工作项>`（分支 `armadra/<工作项>`，验证者帮手的一次性快照也是这个
 * 形状），以及汇合用的 `.worktrees/_integrate-<运行>`。这里只回收 Armadra 自己记过
 * 账的、且已经用完的：
 *
 *   * 工作项（或帮手）已终态并超过保留期（验证者帮手只等终端放手）；
 *   * 检出干净、没有合并 / 变基进行中、没上锁、HEAD 没变；
 *   * 顶端的提交在别处还有一份（别的分支、远端或主检出的 HEAD），或就是派发时的
 *     快照；
 *   * 成员的终端已经不在跑。
 *
 * 任何一条不成立就什么都不删，只把原因记下来（{@link CleanupReport.kept}），下
 * 一次清扫再看。工作项仍有任一行在跑、所在运行的汇合还没合完时，基线 ref 也留着。
 * 用户自己建的 worktree（含显式 `--worktree <名字>` 的检出）、分支与 ref 不在账上，
 * 从不碰。账上已没有可见工作项的基线 ref（协调者节点或整板被删）随删除即时回收，
 * 清扫再兜底：连续两次看到、相隔 1 小时才删。判断在 Git 队列的仓库锁里
 * 再核一遍（`git/repository/reclaim.ts`），所以重复调用、与成员同时动手都不会误删。
 *
 * 时机：任务行结束时（{@link DeliveryCleaner.reclaimTask}），以及启动后与之后的
 * 定时清扫（{@link DeliveryCleaner.sweep}）。
 */

/** 工作项与汇合记录结束多久之后才回收它们的检出与基线：14 天。 */
export const DELIVERY_RETENTION_MS = 14 * 24 * 3_600_000;
/** 验证者帮手结束后，它的终端还开着时等多久再回收一次性快照：1 小时。 */
const VERIFIER_GRACE_MS = 3_600_000;
/**
 * 基线 ref 的工作项在账上找不到（协调者节点被删、整板被删）、又没有走「删除即清理」
 * 的通知时，清扫要连续两次看到它、且相隔不短于这么久才删：派发先拍快照后落账，
 * 中间那一小段不能当孤儿。
 */
const ORPHAN_GRACE_MS = 3_600_000;
/** 定时清扫的间隔。 */
const CLEANUP_INTERVAL_MS = 30 * 60_000;
/** 启动之后第一次清扫的延迟，让装配先走完。 */
const CLEANUP_START_DELAY_MS = 60_000;
/** 一次清扫最多处理多少个检出 / 汇合记录，余下的留给下一次。 */
const MAX_PER_SWEEP = 100;

export interface CleanupKept {
  readonly kind: "worktree" | "branch" | "baseline" | "integration";
  /** 工作项 id 或汇合运行 id。 */
  readonly id: string;
  readonly reason: string;
}

export interface CleanupReport {
  readonly worktrees: number;
  readonly branches: number;
  readonly baselines: number;
  readonly integrations: number;
  /** 本次留着没动的，带原因；只记录，不算错。 */
  readonly kept: readonly CleanupKept[];
}

export interface CleanerOptions {
  readonly database: () => DatabaseSync | undefined;
  readonly retentionMs?: number | undefined;
  readonly verifierGraceMs?: number | undefined;
  readonly orphanGraceMs?: number | undefined;
  readonly now?: (() => number) | undefined;
  readonly log?:
    ((message: string, detail: Record<string, unknown>) => void) | undefined;
}

let fallback: RepositoryService | undefined;

function service(): RepositoryService {
  return (gitService() ?? (fallback ??= new RepositoryService())).withExecution(
    true,
  );
}

/** 一个检出是不是 Armadra 的缺省 worktree：`.worktrees/<名>` 且分支是 `armadra/<名>`。 */
export function autoWorktreeOf(
  run: TaskRun,
): { relative: string; branch: string } | undefined {
  const tree = run.expect?.worktree;
  const branch = run.expect?.branch;
  if (tree == null || branch == null) return undefined;
  const relative = tree.relative.replace(/\\/g, "/").replace(/\/+$/, "");
  if (!relative.startsWith(`${WORKTREE_DIR}/`)) return undefined;
  const name = relative.slice(WORKTREE_DIR.length + 1);
  if (name === "" || name.includes("/") || name.startsWith("_")) {
    return undefined;
  }
  if (branch !== `${AUTO_BRANCH_PREFIX}${name}`) return undefined;
  return { relative, branch };
}

interface Candidate {
  readonly run: TaskRun;
  readonly workspaceId: string;
}

interface Place {
  readonly workspaceId: string;
  readonly root: string;
  readonly git: RepositoryService;
  readonly repository: string;
}

export class DeliveryCleaner {
  private timer: NodeJS.Timeout | undefined;
  private first: NodeJS.Timeout | undefined;
  private chain: Promise<unknown> = Promise.resolve();
  private stopped = false;
  /** 孤儿基线 ref 第一次被看到的时间，键是「仓库 + 名字」。 */
  private readonly orphanSeen = new Map<string, number>();

  constructor(private readonly options: CleanerOptions) {}

  private get retention(): number {
    return this.options.retentionMs ?? DELIVERY_RETENTION_MS;
  }

  private get grace(): number {
    return this.options.verifierGraceMs ?? VERIFIER_GRACE_MS;
  }

  private get orphanGrace(): number {
    return this.options.orphanGraceMs ?? ORPHAN_GRACE_MS;
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  /** 串行：清扫与任务结束触发的回收不同时动同一个仓库。 */
  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const next = this.chain.then(work, work);
    this.chain = next.catch(() => undefined);
    return next;
  }

  start(): void {
    setTaskTerminalListener((taskId) => {
      if (!this.stopped) void this.reclaimTask(taskId).catch(() => undefined);
    });
    setWorkItemsOrphanedListener((workspaceId, taskIds) => {
      if (!this.stopped) {
        void this.reclaimOrphaned(workspaceId, taskIds).catch(() => undefined);
      }
    });
    if (this.timer !== undefined) return;
    this.first = setTimeout(() => {
      void this.sweep().catch(() => undefined);
    }, CLEANUP_START_DELAY_MS);
    this.first.unref?.();
    this.timer = setInterval(() => {
      void this.sweep().catch(() => undefined);
    }, CLEANUP_INTERVAL_MS);
    this.timer.unref?.();
  }

  stop(): void {
    this.stopped = true;
    setTaskTerminalListener(undefined);
    setWorkItemsOrphanedListener(undefined);
    if (this.first !== undefined) clearTimeout(this.first);
    if (this.timer !== undefined) clearInterval(this.timer);
    this.first = undefined;
    this.timer = undefined;
  }

  /** 排着的回收都做完（关停与测试收尾用）。 */
  async idle(): Promise<void> {
    await this.chain;
  }

  /** 任务行刚结束：只看这一行（验证者帮手在终端放手后立刻回收）。 */
  reclaimTask(taskId: string): Promise<CleanupReport> {
    return this.enqueue(() => this.run([taskId], false));
  }

  /**
   * 工作项随协调者节点或整板被删：账上已经没有它们的可见行，立刻清掉各自的派发基线
   * ref。名字是已知的工作项 id 派生的，不存在「刚派发还没落账」的误判；别处还有可见
   * 行用同一个名字，或所在运行的汇合没合完，就留着。
   */
  reclaimOrphaned(
    workspaceId: string,
    taskIds: readonly string[],
  ): Promise<number> {
    return this.enqueue(async () => {
      const database = this.options.database();
      if (database === undefined) return 0;
      const visible = this.visibleSlugs(database);
      const slugs = new Set<string>();
      for (const taskId of taskIds) {
        const slug = itemSlug(taskId);
        if (visible.has(slug) || !validBaselineSlug(slug)) continue;
        const row = taskRun(database, taskId);
        if (
          row !== undefined &&
          this.baselineInUse(database, row) !== undefined
        )
          continue;
        slugs.add(slug);
      }
      if (slugs.size === 0) return 0;
      const place = await this.place(database, workspaceId);
      if (place === undefined) return 0;
      let dropped = 0;
      try {
        const outcome = await this.act<DropBaselineOutcome>(place, {
          kind: "dropBaseline",
          slugs: [...slugs].slice(0, 64),
        });
        dropped = outcome.dropped;
        if (dropped > 0) {
          this.options.log?.("回收了被删工作项的基线 ref", { dropped });
        }
      } catch (error) {
        this.options.log?.("被删工作项的基线 ref 回收失败，下次清扫再试", {
          workspaceId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      return dropped;
    });
  }

  /** 全库里还有可见行（协调者节点与板都在）的工作项名字。 */
  private visibleSlugs(database: DatabaseSync): Set<string> {
    const rows = database
      .prepare(
        "SELECT r.task_id AS task_id FROM workflow_task_runs r " +
          "JOIN nodes n ON n.id = r.coordinator_node_id JOIN boards b ON b.id = n.board_id",
      )
      .all() as { task_id: string }[];
    return new Set(rows.map((row) => itemSlug(row.task_id)));
  }

  /** 全面清扫：全部终态工作项、汇合记录与基线 ref。 */
  sweep(): Promise<CleanupReport> {
    return this.enqueue(() => this.run(undefined, true));
  }

  private async run(
    only: readonly string[] | undefined,
    everything: boolean,
  ): Promise<CleanupReport> {
    const database = this.options.database();
    const tally = { worktrees: 0, branches: 0, baselines: 0, integrations: 0 };
    const kept: CleanupKept[] = [];
    if (database === undefined) return { ...tally, kept };
    const note = (
      kind: CleanupKept["kind"],
      id: string,
      reason: string,
    ): void => {
      kept.push({ kind, id, reason });
    };

    const byWorkspace = new Map<string, Candidate[]>();
    for (const candidate of this.candidates(database, only)) {
      const list = byWorkspace.get(candidate.workspaceId) ?? [];
      list.push(candidate);
      byWorkspace.set(candidate.workspaceId, list);
    }
    const integrationRuns = everything
      ? this.expiredIntegrations(database)
      : [];
    const workspaces = new Set([
      ...byWorkspace.keys(),
      ...integrationRuns.map((run) => run.workspaceId),
      // 全面清扫还要看没有候选的工作区：它的基线 ref 可能全是孤儿。
      ...(everything ? this.allWorkspaces(database) : []),
    ]);
    let budget = MAX_PER_SWEEP;
    for (const workspaceId of workspaces) {
      const place = await this.place(database, workspaceId);
      if (place === undefined) continue;
      try {
        await this.reclaimWorkspace(
          database,
          place,
          byWorkspace.get(workspaceId) ?? [],
          integrationRuns.filter((run) => run.workspaceId === workspaceId),
          everything,
          () => budget--,
          tally,
          note,
        );
      } catch (error) {
        this.options.log?.("交付产物回收失败，下次清扫再试", {
          workspaceId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    const report: CleanupReport = { ...tally, kept };
    if (
      tally.worktrees + tally.branches + tally.baselines + tally.integrations >
      0
    ) {
      this.options.log?.("回收了交付产物", { ...tally });
    }
    if (kept.length > 0) {
      this.options.log?.("留着没回收的交付产物", {
        kept: kept.slice(0, 20),
        total: kept.length,
      });
    }
    return report;
  }

  /** 终态、有交付记录、本机的任务行。 */
  private candidates(
    database: DatabaseSync,
    only: readonly string[] | undefined,
  ): Candidate[] {
    const rows = database
      .prepare(
        "SELECT r.task_id AS task_id, b.workspace_id AS workspace_id FROM workflow_task_runs r " +
          "JOIN nodes n ON n.id = r.coordinator_node_id JOIN boards b ON b.id = n.board_id " +
          "WHERE r.status != 'running' AND r.expect_json IS NOT NULL",
      )
      .all() as { task_id: string; workspace_id: string }[];
    const out: Candidate[] = [];
    for (const row of rows) {
      if (only !== undefined && !only.includes(row.task_id)) continue;
      const run = taskRun(database, row.task_id);
      if (run?.expect == null) continue;
      out.push({ run, workspaceId: row.workspace_id });
    }
    return out;
  }

  private allWorkspaces(database: DatabaseSync): string[] {
    try {
      return (
        database.prepare("SELECT id FROM workspaces").all() as { id: string }[]
      ).map((row) => row.id);
    } catch {
      return [];
    }
  }

  private expiredIntegrations(database: DatabaseSync) {
    const rows = database
      .prepare(
        "SELECT run_id FROM integration_runs WHERE updated_at <= ? ORDER BY updated_at LIMIT ?",
      )
      .all(this.now() - this.retention, MAX_PER_SWEEP) as {
      run_id: string;
    }[];
    const out = [];
    for (const row of rows) {
      const run = integrationRun(database, row.run_id);
      if (run !== undefined) out.push(run);
    }
    return out;
  }

  private async place(
    database: DatabaseSync,
    workspaceId: string,
  ): Promise<Place | undefined> {
    try {
      const workspace = getWorkspace(database, workspaceId);
      if (workspace.executionHostId !== undefined) return undefined;
      if (!workspace.permissions.write || !workspace.permissions.execute)
        return undefined;
      const root = canonicalize(workspace.rootPath);
      const git = service();
      const context = await git.context(root, ".");
      return { workspaceId, root, git, repository: context.repository };
    } catch {
      return undefined;
    }
  }

  /** 一个任务行能不能回收了：终态、过了保留期（验证者只等终端放手）。 */
  private due(run: TaskRun, database: DatabaseSync): string | undefined {
    if (run.status === "running") return "running";
    const ended = run.endedAt ?? run.startedAt;
    const session = loadSession(database, run.nodeId);
    const live = session?.status === "running";
    if (run.helperRole === "verifier") {
      return live && this.now() - ended < this.grace
        ? "terminal_open"
        : undefined;
    }
    if (this.now() - ended < this.retention) return "retention";
    return live ? "terminal_open" : undefined;
  }

  private async reclaimWorkspace(
    database: DatabaseSync,
    place: Place,
    candidates: readonly Candidate[],
    integrations: readonly ReturnType<typeof integrationRun>[],
    everything: boolean,
    spend: () => number,
    tally: {
      worktrees: number;
      branches: number;
      baselines: number;
      integrations: number;
    },
    note: (kind: CleanupKept["kind"], id: string, reason: string) => void,
  ): Promise<void> {
    const { git, repository } = place;
    const registered = async (): Promise<Set<string>> => {
      const out = parseWorktrees(
        await git.read(repository, ["worktree", "list", "--porcelain", "-z"]),
      );
      const paths = new Set<string>();
      for (const record of out) {
        try {
          paths.add(canonicalize(record.path));
        } catch {
          paths.add(record.path);
        }
      }
      return paths;
    };
    const lines = async (args: string[]): Promise<string[]> =>
      (await git.read(repository, args))
        .toString("utf8")
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line !== "");

    // 1. 缺省 worktree 与它的分支。
    const trees = await registered();
    const branches = new Set(
      (
        await lines([
          "for-each-ref",
          "--format=%(refname)",
          `refs/heads/${AUTO_BRANCH_PREFIX}`,
        ])
      ).map((name) => name.slice("refs/heads/".length)),
    );
    for (const { run } of candidates) {
      const auto = autoWorktreeOf(run);
      if (auto === undefined) continue;
      let absolute: string;
      try {
        absolute = canonicalize(`${place.root}/${auto.relative}`);
      } catch {
        absolute = `${place.root}/${auto.relative}`;
      }
      // 检出与分支都已经没了：没有什么可回收，不花一次 Git 动作。
      if (!trees.has(absolute) && !branches.has(auto.branch)) continue;
      const wait = this.due(run, database);
      if (wait !== undefined) {
        if (wait !== "retention" && wait !== "running")
          note("worktree", run.taskId, wait);
        continue;
      }
      if (spend() <= 0) return;
      const outcome = await this.act<ReclaimOutcome>(place, {
        kind: "reclaimWorktree",
        path: auto.relative,
        expectedOid: null,
        expectedBranch: auto.branch,
        branch: auto.branch,
        anchorOid: run.expect?.baseline ?? null,
      });
      if (outcome.worktree === "removed") tally.worktrees += 1;
      if (outcome.branch === "deleted") tally.branches += 1;
      if (outcome.reason !== undefined) {
        note("worktree", run.taskId, outcome.reason.toLowerCase());
      }
    }

    // 2. 汇合检出：只移检出，分支是人起的名字，留着。
    for (const run of integrations) {
      if (run === undefined || !run.worktreePath.startsWith(INTEGRATE_DIR))
        continue;
      if (integrateRunning(run.runId)) continue;
      if (spend() <= 0) return;
      const absolute = (() => {
        try {
          return canonicalize(`${place.root}/${run.worktreePath}`);
        } catch {
          return `${place.root}/${run.worktreePath}`;
        }
      })();
      if (!trees.has(absolute)) continue;
      const outcome = await this.act<ReclaimOutcome>(place, {
        kind: "reclaimWorktree",
        path: run.worktreePath,
        expectedOid: null,
        expectedBranch: run.branch,
        branch: null,
        anchorOid: null,
      });
      if (outcome.worktree === "removed") tally.integrations += 1;
      if (outcome.reason !== undefined) {
        note("integration", run.runId, outcome.reason.toLowerCase());
      }
    }
    if (tally.worktrees + tally.integrations > 0) invalidate(place.workspaceId);

    // 3. 基线 ref：该工作项的检出与分支都已不在（或不是我们的），且都用完了。
    if (!everything && candidates.length === 0) return;
    const refs = (
      await lines([
        "for-each-ref",
        "--format=%(refname)",
        BASELINE_REF_PREFIX.replace(/\/$/, ""),
      ])
    )
      .map((name) => name.slice(BASELINE_REF_PREFIX.length))
      // 只认合法名字；嵌套名之类不是我们建的，不动。
      .filter((slug) => validBaselineSlug(slug));
    if (everything) {
      // 孤儿：账上（全库）没有可见行。连续两次清扫都看到、相隔够久才删。
      const visible = this.visibleSlugs(database);
      const present = new Set(
        refs.map((slug) => `${place.repository}\0${slug}`),
      );
      for (const key of this.orphanSeen.keys()) {
        if (key.startsWith(`${place.repository}\0`) && !present.has(key))
          this.orphanSeen.delete(key);
      }
      const orphans: string[] = [];
      for (const slug of refs) {
        const key = `${place.repository}\0${slug}`;
        if (visible.has(slug)) {
          this.orphanSeen.delete(key);
          continue;
        }
        const seen = this.orphanSeen.get(key);
        if (seen === undefined) this.orphanSeen.set(key, this.now());
        else if (this.now() - seen >= this.orphanGrace) orphans.push(slug);
        else note("baseline", slug, "orphan_grace");
      }
      for (let at = 0; at < orphans.length; at += 32) {
        const outcome = await this.act<DropBaselineOutcome>(place, {
          kind: "dropBaseline",
          slugs: orphans.slice(at, at + 32),
        });
        tally.baselines += outcome.dropped;
      }
      for (const slug of orphans)
        this.orphanSeen.delete(`${place.repository}\0${slug}`);
    }
    if (refs.length === 0) return;
    const after = await registered();
    const branchesAfter = new Set(
      (
        await lines([
          "for-each-ref",
          "--format=%(refname)",
          `refs/heads/${AUTO_BRANCH_PREFIX}`,
        ])
      ).map((name) => name.slice("refs/heads/".length)),
    );
    const bySlug = new Map<string, TaskRun[]>();
    for (const row of this.rowsOfWorkspace(database, place.workspaceId)) {
      const slug = itemSlug(row.taskId);
      bySlug.set(slug, [...(bySlug.get(slug) ?? []), row]);
    }
    const droppable: string[] = [];
    for (const slug of refs) {
      const rows = bySlug.get(slug);
      // 账上没有可见的工作项：由上面的孤儿判断（带宽限）处理，这里不动。
      if (rows === undefined) continue;
      if (
        !everything &&
        !rows.some((row) => candidates.some((c) => c.run.taskId === row.taskId))
      ) {
        continue;
      }
      let reason: string | undefined;
      for (const row of rows) {
        reason = this.due(row, database) ?? this.baselineInUse(database, row);
        if (reason === undefined) {
          const auto = autoWorktreeOf(row);
          if (auto !== undefined) {
            let absolute: string;
            try {
              absolute = canonicalize(`${place.root}/${auto.relative}`);
            } catch {
              absolute = `${place.root}/${auto.relative}`;
            }
            if (after.has(absolute) || branchesAfter.has(auto.branch)) {
              reason = "worktree_kept";
            }
          }
        }
        if (reason !== undefined) break;
      }
      if (reason === undefined) droppable.push(slug);
      else if (reason !== "retention" && reason !== "running")
        note("baseline", slug, reason);
    }
    for (let at = 0; at < droppable.length; at += 32) {
      const outcome = await this.act<DropBaselineOutcome>(place, {
        kind: "dropBaseline",
        slugs: droppable.slice(at, at + 32),
      });
      tally.baselines += outcome.dropped;
    }
  }

  private rowsOfWorkspace(
    database: DatabaseSync,
    workspaceId: string,
  ): TaskRun[] {
    const rows = database
      .prepare(
        "SELECT r.task_id AS task_id FROM workflow_task_runs r " +
          "JOIN nodes n ON n.id = r.coordinator_node_id JOIN boards b ON b.id = n.board_id " +
          "WHERE b.workspace_id = ?",
      )
      .all(workspaceId) as { task_id: string }[];
    const out: TaskRun[] = [];
    for (const row of rows) {
      const run = taskRun(database, row.task_id);
      if (run !== undefined) out.push(run);
    }
    return out;
  }

  /** 所在运行的汇合还没合完：基线是汇合的起点，先留着。 */
  private baselineInUse(
    database: DatabaseSync,
    run: TaskRun,
  ): string | undefined {
    if (run.runId === null) return undefined;
    const row = database
      .prepare(
        "SELECT status FROM integration_runs WHERE run_id = ? AND status != 'merged' LIMIT 1",
      )
      .get(run.runId);
    return row === undefined ? undefined : "integration_open";
  }

  /** 经 Git 队列跑一个动作，等它结束，返回它的结果；失败就抛。 */
  private async act<T>(place: Place, action: RepositoryAction): Promise<T> {
    const { git, root } = place;
    const head = await git.head(place.repository);
    const snapshot = await startOperation(git, root, ".", action, head);
    const started = Date.now();
    for (;;) {
      const entry = git.entry(snapshot.id);
      const state = entry?.snapshot;
      if (
        entry !== undefined &&
        state !== undefined &&
        isTerminal(state.state)
      ) {
        if (state.state !== "succeeded") {
          throw new Error(state.message ?? state.state);
        }
        return entry.outcome as T;
      }
      if (Date.now() - started > 60_000) throw new Error("timeout");
      await new Promise((done) => setTimeout(done, 25));
    }
  }
}
