import { getContextLinks } from "../canvas/context-links";
import type { HelperMode } from "@armadra/shared";
import { type HelperRole, runItems, taskRun } from "../workflow/task-runs";
import { deliveryBriefLines } from "./delivery/brief";
import { type NodeRef } from "./nodes";
import { withPointers } from "./refs";
import type { QueueItem } from "./send-queue";
import { type CollabContext, nowSeconds } from "./service";

/**
 * 被派出的 worker 的标准前缀（Armadra#1091）。
 *
 * 一个终端 Agent 用 `open-agent` / `team` / `--after` / 交接给另一个 Agent 派活时，那条
 * 第一任务（`origin: "first-task"`）到达目标之前，在正文前面补一段固定英文：你是被派出的
 * worker、上级只看得到你的回报、亲自做完不再派人、不清楚时用 `canvas ask`、怎么回报与
 * 结尾的 `STATUS:` 行。
 *
 * 插在**投递时**（`send.ts` 组装信封前）而不是入队时，所以：
 *   - 前缀不占 `--task` 的 2000 字上限；
 *   - 重试存的是原始任务，不会重复加；
 *   - 工作流便签的投递（来源不是终端 Agent）与没有主从连线的投递不加；
 *   - 正文里已经写了 `task:<id>:result`（协调者的 runner 追加的回报行）时不再重复说一遍
 *     「怎么回报」，只补结尾标记。
 *
 * 文字全部固定英文、字节稳定，只含上级的名字与节点 id、任务 id。
 */

/** 前缀与原始任务之间的分隔行。 */
export const WORKER_BRIEF_SEPARATOR = "---";

/** 正文里已经带了结果键。 */
const RESULT_KEY_RE = /task:[A-Za-z0-9._:-]+:result/;

export interface WorkerBriefInput {
  readonly supervisorName: string;
  readonly supervisorId: string;
  readonly taskId?: string | undefined;
  readonly task: string;
  /** 归属、worktree 与交付要求的几行（`delivery/brief.ts`）；没有就空。 */
  readonly delivery?: readonly string[] | undefined;
  /** 这次任务允许目标加的帮手上限（契约 §140）；缺省 `off`，前缀一字不改。 */
  readonly helpers?: HelperMode | undefined;
  /** 目标自己是帮手时的角色。 */
  readonly helperRole?: HelperRole | undefined;
}

/** 前缀正文（不含分隔行与任务）。 */
export function workerBriefHead(input: WorkerBriefInput): string {
  const task = input.taskId === undefined ? "" : `, task ${input.taskId}`;
  const helperLines: string[] =
    input.helperRole === undefined
      ? []
      : [
          `You are a helper of ${input.supervisorName}; report to it, not to anyone else.`,
          ...(input.helperRole === "verifier"
            ? ["Report findings only; do not fix."]
            : []),
        ];
  const second =
    input.helperRole !== undefined ||
    input.helpers === undefined ||
    input.helpers === "off"
      ? "Do this task yourself; do not dispatch further agents."
      : input.helpers === "verifier"
        ? "Do this task yourself. You may add up to 3 read-only helpers to verify or investigate: `armadra-hook canvas open-agent --agent <cli> --helper verifier --task '<task>'`. Helpers report to you; you fix and you integrate their results before you report."
        : "Do this task yourself. You may add up to 3 helpers (`--helper verifier` reads only, `--helper writer` works in its own worktree): `armadra-hook canvas open-agent --agent <cli> --helper verifier --task '<task>'`. Helpers report to you; you fix and you integrate their results before you report.";
  const lines = [
    `You are a worker dispatched by ${input.supervisorName} (node ${input.supervisorId}${task}). It cannot see your terminal, only what you report back.`,
    ...helperLines,
    second,
    "If the task is unclear and you cannot proceed, ask with `armadra-hook canvas ask --question '<one question>'` and wait for the answer.",
    ...(input.delivery ?? []),
  ];
  const tail =
    "End the report with a last line `STATUS: succeeded`, `STATUS: failed` or `STATUS: blocked`.";
  if (RESULT_KEY_RE.test(input.task)) {
    lines.push(`Report the way the task says. ${tail}`);
  } else if (input.taskId !== undefined) {
    lines.push(
      `Report with \`armadra-hook canvas post --to ${input.supervisorId} --key task:${input.taskId}:result --body '<result>'\`, or \`canvas report\` if you have a work item. ${tail}`,
    );
  } else {
    lines.push(
      `Report the way the task says, or with \`canvas report\` if you have a work item. ${tail}`,
    );
  }
  return lines.join("\n");
}

/** 前缀 + 分隔行 + 原始任务。 */
export function buildWorkerBrief(input: WorkerBriefInput): string {
  return `${workerBriefHead(input)}\n\n${WORKER_BRIEF_SEPARATOR}\n\n${input.task}`;
}

/**
 * 这条队列项该不该带前缀：第一任务、来源是终端 Agent、来源是目标的主（`supervises`
 * 连线从来源指向目标）。
 */
export function briefSupervisor(
  context: CollabContext,
  item: QueueItem,
  source: NodeRef | undefined,
  target: NodeRef,
): NodeRef | undefined {
  if (item.origin !== "first-task" || item.sourceKind === "controller")
    return undefined;
  if (
    source === undefined ||
    source.nodeType !== "terminal" ||
    source.agentId === null
  )
    return undefined;
  const link = getContextLinks(context.database, target.id).links.find(
    (entry) => entry.id === source.id,
  );
  return link?.role === "main" ? source : undefined;
}

/** 协调者给这个节点派的任务 id；没有（不是 runner 派的）就空。 */
export function taskIdFor(
  context: CollabContext,
  workerId: string,
  coordinatorId: string,
): string | undefined {
  const row = context.database
    .prepare(
      "SELECT task_id FROM workflow_task_runs WHERE node_id = ? AND coordinator_node_id = ? " +
        "ORDER BY started_at DESC LIMIT 1",
    )
    .get(workerId, coordinatorId) as { task_id: string } | undefined;
  return row?.task_id;
}

/** 投递时真正写进终端的正文：该带前缀就带，否则原样。 */
export function briefedBody(
  context: CollabContext,
  item: QueueItem,
  source: NodeRef | undefined,
  target: NodeRef,
  nameOf: (node: NodeRef | undefined, fallback: string) => string,
): string {
  const body = briefed(context, item, source, target, nameOf);
  // 引用的读取指针（契约 §137.4）：投递时才加，不占字数上限，重试不重复。
  return withPointers(context.database, target.id, body, nowSeconds(context));
}

function briefed(
  context: CollabContext,
  item: QueueItem,
  source: NodeRef | undefined,
  target: NodeRef,
  nameOf: (node: NodeRef | undefined, fallback: string) => string,
): string {
  const supervisor = briefSupervisor(context, item, source, target);
  if (supervisor === undefined) return item.body;
  const taskId = taskIdFor(context, target.id, supervisor.id);
  const row =
    taskId === undefined ? undefined : taskRun(context.database, taskId);
  return buildWorkerBrief({
    supervisorName: nameOf(supervisor, supervisor.id),
    supervisorId: supervisor.id,
    taskId,
    task: item.body,
    delivery: deliveryLinesFor(context, taskId),
    ...(row === undefined ? {} : { helpers: row.helpers }),
    ...(row?.helperRole == null ? {} : { helperRole: row.helperRole }),
  });
}

/** 这个工作项的归属、worktree 与交付要求行；没有声明就空。 */
function deliveryLinesFor(
  context: CollabContext,
  taskId: string | undefined,
): string[] {
  if (taskId === undefined) return [];
  const run = taskRun(context.database, taskId);
  if (run === undefined || run.expect === null) return [];
  const othersOwn =
    run.runId === null
      ? []
      : runItems(context.database, run.runId, true)
          .filter((other) => other.taskId !== taskId)
          .flatMap((other) => other.expect?.owns ?? []);
  return deliveryBriefLines({ expect: run.expect, othersOwn });
}

/** 提问与回答的来源链为空：信封的 `via:` 写来源的种类，不留空。 */
export function askVia(item: QueueItem): string | undefined {
  return item.origin === "ask" || item.origin === "ask-reply"
    ? item.origin
    : undefined;
}
