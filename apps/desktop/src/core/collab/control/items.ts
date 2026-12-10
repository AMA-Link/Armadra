import type { DatabaseSync } from "node:sqlite";
import {
  attentionRank,
  type WorkItemDelivery,
  WORK_ITEM_REPORT_STATES,
  WORK_ITEM_STAGES,
  type WorkItemReportState,
  type WorkItemStage,
} from "@armadra/shared";
import {
  type TaskRun,
  publishTask,
  runningHelpersOf,
  taskRun,
} from "../../workflow/task-runs";
import { WORKFLOW_RUNNER } from "../../workflow/step-ids";
import { bindThread, threadKey } from "../../workflow/threads";
import { type Triage, triageOf } from "../../workflow/triage";
import {
  itemsOfNode,
  recordHandback,
  recordReport,
  stageOf,
  stageRank,
} from "../../workflow/work-items";
import {
  accepted,
  checkDelivery,
  declaresDelivery,
  recordDelivery,
  rejected,
  rejection,
} from "../delivery/checks";
import { type Caller, loadNode } from "../nodes";
import { integrationOfItem } from "../delivery/integration-store";
import { readItemRef, recordNumberedReport } from "../refs";
import {
  nodeName,
  oneLine,
  recordRouterEvent,
  versionOf,
} from "../router-events";
import { Args, Refused, stripControl } from "../refusals";
import { type CollabContext, nowDate, nowSeconds } from "../service";
import { type Outcome, result } from "./outcome";
import type { ResolvedPull } from "./pr-bind";

/**
 * 工作项账本的三个动词（契约 §90.3）：`report`、`handback`、`items`。
 *
 * 账本就是 `workflow_task_runs`：协调者分派出去的每件事一行。成员用 `report`
 * 写结构化的报告，用 `handback` 把一条跟进交回协调者；协调者用 `items` 读
 * 账本，而不是翻聊天历史。**阶段不是任何人写的**，由 `work-items.ts::itemStage`
 * 从事实推出。
 */

export const MAX_SUMMARY_CHARS = 300;
export const MAX_ACTION_CHARS = 300;
export const MAX_REASON_CHARS = 100;
/** `items` 一页缺省与最多多少行。 */
export const DEFAULT_ITEMS = 20;
export const MAX_ITEMS = 50;
/** 单项详情里来源原文一段多少字节（沿用 #674 的 `--offset` 续读约定）。 */
export const ORIGIN_SEGMENT_BYTES = 2048;

/**
 * 这几种报告值得协调者醒一次（#682 定稿）：做完待验收、卡住、没做成。带了待决
 * 问题的报告与交回同样要。`progress` / `waiting` 只记账，协调者不必为每一步进度
 * 醒一次。
 */
const LOUD_STATES: ReadonlySet<WorkItemReportState> = new Set([
  "ready",
  "blocked",
  "failed",
]);
/** 事件那一行里摘要最多这么多字。 */
const NOTICE_CHARS = 120;

function clip(text: string, max: number): string {
  const chars = [...text];
  return chars.length > max ? `${chars.slice(0, max).join("")}…` : text;
}

/**
 * 告诉协调者：往它的事件队列写一行（契约 §93），由 core 在它空闲时合并成卡片
 * 投递。事件 id 确定，重试不会多一行。协调者节点不在就不写：报告已经记进账本，
 * 协调者下次 `items` 照样看得到。答有没有写（或早已写过）。
 */
function tellCoordinator(
  context: CollabContext,
  run: TaskRun,
  kind: "report" | "attention" | "handback",
  version: string,
  summary: string,
): boolean {
  if (loadNode(context.database, run.coordinatorNodeId) === undefined) {
    return false;
  }
  // 工作流步骤的工作项：协调者是起点便签，没有人读它的事件队列。
  if (run.runnerId === WORKFLOW_RUNNER) return false;
  recordRouterEvent(context, {
    id: `${kind}:${run.taskId}:${version}`,
    coordinatorNodeId: run.coordinatorNodeId,
    kind,
    itemId: run.taskId,
    sourceNodeId: run.nodeId,
    summary: `${nodeName(context.database, run.nodeId)} ${summary}`,
  });
  return true;
}

function bad(message: string): Refused {
  return new Refused(400, "bad_request", message);
}

/** 必填的一行文字：去控制字符、折叠换行，限长（超长拒绝，不静默截断）。 */
function limited(
  args: Args,
  name: string,
  max: number,
  required: boolean,
): string | undefined {
  const raw = args.text(name);
  if (raw === undefined) {
    if (required) throw bad(`--${name} 不能缺。`);
    return undefined;
  }
  const text = stripControl(raw).replace(/\s+/g, " ").trim();
  if (text === "") {
    if (required) throw bad(`--${name} 不能缺。`);
    return undefined;
  }
  if ([...text].length > max) {
    throw bad(`--${name} 不超过 ${max} 个字符。`);
  }
  return text;
}

function ownItem(database: DatabaseSync, caller: Caller, id: string): TaskRun {
  const run = taskRun(database, id);
  // 别人的工作项与不存在的同答：不泄露它在不在。
  if (run === undefined || run.nodeId !== caller.node.id) {
    throw new Refused(404, "item_not_found", `你名下没有工作项 \`${id}\`。`);
  }
  return run;
}

/** `report` 缺省的工作项：本节点名下唯一一个进行中的。 */
function defaultItem(database: DatabaseSync, caller: Caller): TaskRun {
  const all = itemsOfNode(database, caller.node.id);
  if (all.length === 0) {
    throw new Refused(
      404,
      "no_work_item",
      "这个节点名下没有工作项，没人认领的报告不收；工作项由协调者派发时建立。",
    );
  }
  const running = all.filter((item) => item.status === "running");
  if (running.length === 1) return running[0] as TaskRun;
  throw new Refused(
    409,
    running.length === 0 ? "no_running_item" : "ambiguous_item",
    running.length === 0
      ? `没有进行中的工作项，用 --item 指明：${all.map((item) => item.taskId).join(" / ")}。`
      : `有 ${running.length} 个进行中的工作项，用 --item 指明：${running.map((item) => item.taskId).join(" / ")}。`,
  );
}

/** 该项在汇合里正停在冲突上、成员重新报 ready：提示协调者可以续（契约 §138.4）。 */
function conflictHint(
  database: DatabaseSync,
  taskId: string,
  state: string,
): string {
  if (state !== "ready") return "";
  const found = integrationOfItem(database, taskId);
  return found?.item.state === "conflicted"
    ? `（可继续 canvas integrate --run ${found.run.runId}）`
    : "";
}

/** `canvas report` */
export async function report(
  context: CollabContext,
  caller: Caller,
  args: Args,
  pull?: ResolvedPull,
): Promise<Outcome> {
  const state = args.text("state");
  if (
    state === undefined ||
    !(WORK_ITEM_REPORT_STATES as readonly string[]).includes(state)
  ) {
    throw bad(`--state 是 ${WORK_ITEM_REPORT_STATES.join(" / ")} 之一。`);
  }
  const summary = limited(args, "summary", MAX_SUMMARY_CHARS, true) as string;
  if (args.value("human-action") === true) {
    throw bad("--human-action 要带一个具体的问题。");
  }
  const action = limited(args, "human-action", MAX_ACTION_CHARS, false);
  const clear = args.flag("clear-action");
  if (action !== undefined && clear) {
    throw bad("--human-action 与 --clear-action 只能给一个。");
  }
  const wanted = args.text("item");
  const item =
    wanted === undefined
      ? defaultItem(context.database, caller)
      : ownItem(context.database, caller, wanted);
  // 还有在跑的帮手不能报 ready（契约 §140）：先等或停掉；blocked / failed 不拦。
  if (state === "ready") {
    const running = runningHelpersOf(context.database, caller.node.id);
    if (running.length > 0) {
      throw new Refused(
        409,
        "helpers_running",
        `你还有 ${running.length} 个帮手在跑（${running.map((helper) => helper.taskId).join(" / ")}）；等它们报告、或用 canvas interrupt 停掉，整合好结果再报 ready。`,
        { helpers: running.map((helper) => helper.taskId) },
      );
    }
  }
  // 交付校验（契约 §136）：只有声明了要求的工作项报 `ready` 时才核对；不过就拒收，
  // 报告与绑定都不写，只把这次的结果记进 `delivery_json`。
  let delivery: WorkItemDelivery | undefined;
  if (state === "ready" && declaresDelivery(item)) {
    const checked = await checkDelivery(context, item, {
      via: "report",
      text: summary,
    });
    if (!checked.accepted) {
      const refused = rejected(item, checked);
      recordDelivery(context.database, item.taskId, refused);
      publishTask(context.database, context.publish, item.taskId);
      throw rejection(item, refused);
    }
    delivery = accepted(item, checked);
  }
  // `--pr`：这个工作项自己开的 PR，绑上之后 core 去读它的评审、评论、CI 与合并
  // （契约 §103）。先绑后记：绑不上（线程满了）整条报告拒绝，不留下半件事。
  let bound = false;
  if (pull !== undefined) {
    const binding = bindThread(
      context.database,
      item.taskId,
      { kind: "pull", ...pull, own: true },
      nowDate(context).getTime(),
    );
    if (binding.kind === "full") {
      throw new Refused(
        409,
        "threads_full",
        `工作项 ${item.taskId} 绑定的 PR 已经够多了。`,
      );
    }
    bound = binding.kind === "bound";
  }
  // 单槽：给出就替换，省略就保持，`--clear-action` 清除。
  const attention = clear ? null : action;
  const before = stageOf(context.database, item, nowSeconds(context));
  const updated = recordReport(context.database, item.taskId, {
    state: state as WorkItemReportState,
    summary,
    attention,
    nowMs: nowDate(context).getTime(),
  });
  if (delivery !== undefined) {
    recordDelivery(context.database, item.taskId, delivery);
  }
  // 落库的这一条才有编号 `r<n>`（契约 §137.1）；被交付校验拒收的上面已经抛了。
  const number = recordNumberedReport(context.database, item.taskId, {
    state,
    summary,
    at:
      updated.report?.at ?? new Date(nowDate(context).getTime()).toISOString(),
  });
  const ref = `${item.taskId}:r${number}`;
  const stage = stageOf(context.database, updated, nowSeconds(context));
  const loud =
    LOUD_STATES.has(state as WorkItemReportState) || action !== undefined;
  // 页面靠 `workflow.task` 帧重读整块画板的任务行：阶段没变的进度报告不推，
  // 否则成员每报一步，每块画板都要重读一次。
  if (loud || clear || bound || stage !== before) {
    publishTask(context.database, context.publish, item.taskId);
  }
  const notified = loud
    ? tellCoordinator(
        context,
        updated,
        action === undefined ? "report" : "attention",
        versionOf(Date.parse(updated.report?.at ?? "") || 0),
        `${state}：${clip(oneLine(summary), NOTICE_CHARS)}` +
          (action === undefined ? "" : ` ? ${oneLine(action)}`) +
          ` #${ref}` +
          conflictHint(context.database, item.taskId, state),
      )
    : false;
  return result(
    `已记下工作项 ${item.taskId} 的报告（${state}），编号 #${ref}，阶段 ${stage}。` +
      (pull === undefined
        ? ""
        : `已绑定 PR ${threadKey(pull)}，core 会把它的评审、评论、CI 与合并情况转给你。`) +
      (loud
        ? notified
          ? "已记进协调者的事件队列。"
          : "协调者节点不在或没连着，只记进了账本。"
        : ""),
    {
      item: item.taskId,
      ref,
      state,
      stage,
      attention: updated.attention,
      notified,
      ...(delivery === undefined
        ? {}
        : {
            delivery: {
              accepted: true,
              checks: delivery.checks,
              warnings: delivery.warnings,
            },
          }),
      ...(pull === undefined
        ? {}
        : { pull: { repo: pull.repo, number: pull.number, bound } }),
    },
  );
}

/** `canvas handback` */
export function handback(
  context: CollabContext,
  caller: Caller,
  args: Args,
): Outcome {
  const id = args.text("item");
  if (id === undefined) throw bad("--item 不能缺。");
  const reason = limited(args, "reason", MAX_REASON_CHARS, true) as string;
  const item = ownItem(context.database, caller, id);
  if (
    !recordHandback(
      context.database,
      item.taskId,
      reason,
      nowDate(context).getTime(),
    )
  ) {
    throw new Refused(
      409,
      "already_handed_back",
      `工作项 ${item.taskId} 已经交回过一次了，每条只能交回一次。`,
    );
  }
  publishTask(context.database, context.publish, item.taskId);
  const notified = tellCoordinator(
    context,
    item,
    "handback",
    "1",
    `交回：${oneLine(reason)}`,
  );
  return result(
    `已把工作项 ${item.taskId} 交回协调者。` +
      (notified ? "" : "协调者节点不在或没连着，只记进了账本。"),
    { item: item.taskId, reason, notified },
  );
}

interface Row {
  readonly run: TaskRun;
  readonly stage: WorkItemStage;
  readonly nodeTitle: string;
  /** 注意事项分类与来源编号（契约 §139）；列表排序用。 */
  readonly triage?: Triage;
}

function firstLine(text: string): string {
  return text.split("\n", 1)[0] ?? "";
}

function listLine(row: Row): string {
  const { run } = row;
  const parts = [
    run.taskId,
    run.title ?? "(无标题)",
    row.nodeTitle,
    row.stage,
    run.report === null
      ? "-"
      : `${run.report.state}: ${firstLine(run.report.summary)}`,
  ];
  if (run.attention !== null) parts.push(`? ${run.attention.question}`);
  if (run.helperRole !== null) {
    parts.push(`帮手 ${run.helperRole} ← ${run.parentTaskId ?? "?"}`);
  }
  return parts.join(" · ");
}

function rowJson(row: Row): Record<string, unknown> {
  const { run } = row;
  return {
    id: run.taskId,
    title: run.title,
    nodeId: run.nodeId,
    nodeTitle: row.nodeTitle,
    stage: row.stage,
    status: run.status,
    ...(run.helperRole === null
      ? {}
      : { helper: { role: run.helperRole, parent: run.parentTaskId } }),
    report: run.report,
    attention: run.attention,
    ...(row.triage === undefined ? {} : { triage: row.triage }),
    pulls: run.threads
      .filter((thread) => thread.kind === "pull")
      .map((thread) => ({
        repo: thread.repo,
        number: thread.number,
        own: thread.own,
        url: thread.url,
      })),
  };
}

/** 调用者看得到的行：它派发的（协调者），与派给它的（成员自己的）。 */
function visible(database: DatabaseSync, caller: Caller): TaskRun[] {
  const rows = database
    .prepare(
      "SELECT task_id FROM workflow_task_runs WHERE coordinator_node_id = ? OR node_id = ? " +
        "OR root_node_id = ? ORDER BY started_at DESC, rowid DESC",
    )
    .all(caller.node.id, caller.node.id, caller.node.id) as {
    task_id: string;
  }[];
  return rows.map((row) => taskRun(database, row.task_id) as TaskRun);
}

function nodeTitleOf(database: DatabaseSync, nodeId: string): string {
  const row = database
    .prepare("SELECT title FROM nodes WHERE id = ?")
    .get(nodeId) as { title?: unknown } | undefined;
  return typeof row?.title === "string" ? row.title : "(已删除的节点)";
}

/**
 * `canvas items --item <id> --bind-pr <PR>`（契约 §103.1）：协调者给自己派发的
 * 工作项绑一个 PR，只看不收尾（`own: false`）。不是它派发的工作项与不存在的同
 * 答 404，不泄露它在不在。
 */
function bindOthersPull(
  context: CollabContext,
  caller: Caller,
  args: Args,
  pull: ResolvedPull,
): Outcome {
  const id = args.text("item");
  if (id === undefined) throw bad("--bind-pr 要同时给 --item。");
  const run = taskRun(context.database, id);
  if (run === undefined || run.coordinatorNodeId !== caller.node.id) {
    throw new Refused(
      404,
      "item_not_found",
      `你派发的工作项里没有 \`${id}\`；--bind-pr 只有派发它的协调者能用（成员用 report --pr）。`,
    );
  }
  const binding = bindThread(
    context.database,
    run.taskId,
    { kind: "pull", ...pull, own: false },
    nowDate(context).getTime(),
  );
  if (binding.kind === "full") {
    throw new Refused(
      409,
      "threads_full",
      `工作项 ${run.taskId} 绑定的 PR 已经够多了。`,
    );
  }
  if (binding.kind === "bound") {
    publishTask(context.database, context.publish, run.taskId);
  }
  return result(
    binding.kind === "bound"
      ? `已把 PR ${threadKey(pull)} 绑定到工作项 ${run.taskId}（只看，不收尾）。`
      : `工作项 ${run.taskId} 早已绑定 PR ${threadKey(pull)}。`,
    {
      item: run.taskId,
      pull: { repo: pull.repo, number: pull.number, url: pull.url },
      bound: binding.kind === "bound",
    },
  );
}

/** `canvas items --id <编号>`（契约 §137.3）：工作项、报告或交回，看得到或有许可。 */
function readById(
  context: CollabContext,
  caller: Caller,
  id: string,
  rows: readonly Row[],
): Outcome {
  const found = readItemRef(
    context.database,
    caller.node.id,
    id,
    nowSeconds(context),
  );
  const run = found.run;
  if (found.kind === "item") {
    const own = rows.find((row) => row.run.taskId === run.taskId);
    return detail(
      own ?? {
        run,
        stage: stageOf(context.database, run, nowSeconds(context)),
        nodeTitle: nodeTitleOf(context.database, run.nodeId),
      },
      new Args({}),
    );
  }
  const base = {
    item: run.taskId,
    title: run.title,
    node: run.nodeId,
    nodeTitle: nodeTitleOf(context.database, run.nodeId),
  };
  if (found.kind === "handback") {
    const ref = `${run.taskId}:h`;
    return result(
      `#${ref} · ${run.title ?? run.taskId} · ${base.nodeTitle} 交回：${found.reason}（${found.at}）`,
      { ref, ...base, reason: found.reason, at: found.at },
    );
  }
  const ref = `${run.taskId}:r${found.n}`;
  return result(
    `#${ref} · ${run.title ?? run.taskId} · ${base.nodeTitle} ${found.state}（${found.at}）：${found.summary}`,
    { ref, ...base, state: found.state, summary: found.summary, at: found.at },
  );
}

/** `canvas items` */
export function items(
  context: CollabContext,
  caller: Caller,
  args: Args,
  bindPr?: ResolvedPull,
): Outcome {
  const database = context.database;
  const now = nowSeconds(context);
  if (bindPr !== undefined)
    return bindOthersPull(context, caller, args, bindPr);
  const rows: Row[] = visible(database, caller).map((run) => ({
    run,
    stage: stageOf(database, run, now),
    nodeTitle: nodeTitleOf(database, run.nodeId),
    triage: triageOf(database, run, stageOf(database, run, now)),
  }));
  const byRef = args.text("id");
  if (byRef !== undefined) return readById(context, caller, byRef, rows);
  const wanted = args.text("item");
  if (wanted !== undefined) {
    const row = rows.find((candidate) => candidate.run.taskId === wanted);
    if (row === undefined) {
      throw new Refused(404, "item_not_found", `没有工作项 \`${wanted}\`。`);
    }
    return detail(row, args);
  }

  const stage = args.text("stage");
  if (
    stage !== undefined &&
    !(WORK_ITEM_STAGES as readonly string[]).includes(stage)
  ) {
    throw bad(`--stage 是 ${WORK_ITEM_STAGES.join(" / ")} 之一。`);
  }
  const filtered = rows
    .filter((row) => stage === undefined || row.stage === stage)
    // 先按注意事项的类（决定 > 失败 > 审阅 > 卡住 > 额度 > 其他，契约 §139），再按
    // 阶段；同一阶段里新的在前（`visible` 已按开始时刻排好，排序稳定）。
    .sort(
      (a, b) =>
        attentionRank(a.triage?.class ?? "other") -
          attentionRank(b.triage?.class ?? "other") ||
        stageRank(a.stage) - stageRank(b.stage),
    );
  const limit = Math.min(
    MAX_ITEMS,
    Math.max(1, args.count(["limit"]) ?? DEFAULT_ITEMS),
  );
  const offset = Math.max(0, args.count(["offset"]) ?? 0);
  const page = filtered.slice(offset, offset + limit);
  const next =
    offset + page.length < filtered.length ? offset + page.length : null;
  const lines = page.map(listLine);
  const message =
    filtered.length === 0
      ? "账本里没有工作项。"
      : `${lines.join("\n")}\n共 ${filtered.length} 项，第 ${offset + 1}–${offset + page.length} 项。` +
        (next === null
          ? ""
          : `接着读：\`canvas items${stage === undefined ? "" : ` --stage ${stage}`} --offset ${next}\`。`) +
        "\n单项详情：`canvas items --item <id>`。";
  return result(message, {
    items: page.map(rowJson),
    total: filtered.length,
    offset,
    next,
  });
}

/** UTF-8 的后续字节（10xxxxxx）：一个字符的中间。 */
function isContinuation(byte: number | undefined): boolean {
  return byte !== undefined && (byte & 0xc0) === 0x80;
}

/** 来源原文的一段：起点与终点都对齐到字符边界，按提示接着读拼回原文。 */
export function originSegment(
  text: string,
  offset: number,
): { text: string; from: number; to: number; size: number } {
  const bytes = Buffer.from(text, "utf8");
  let from = Math.min(Math.max(0, offset), bytes.length);
  while (from < bytes.length && isContinuation(bytes[from])) from += 1;
  let to = Math.min(bytes.length, from + ORIGIN_SEGMENT_BYTES);
  if (to < bytes.length) {
    while (to > from && isContinuation(bytes[to])) to -= 1;
  }
  return {
    text: bytes.subarray(from, to).toString("utf8"),
    from,
    to,
    size: bytes.length,
  };
}

function detail(row: Row, args: Args): Outcome {
  const { run } = row;
  const origin = run.origin;
  const offset = args.count(["offset"]) ?? 0;
  const segment =
    origin?.text === undefined ? undefined : originSegment(origin.text, offset);
  const lines = [
    `${run.taskId} · ${run.title ?? "(无标题)"}`,
    `节点：${row.nodeTitle}（${run.nodeId}） · 阶段：${row.stage} · 状态：${run.status}`,
  ];
  if (run.mandate !== null) {
    lines.push(
      `授权：${run.mandate.by} · ${run.mandate.basis} · ${run.mandate.scope} · ${run.mandate.at}`,
    );
  }
  for (const thread of run.threads) {
    lines.push(
      `${thread.kind === "issue" ? "Issue" : "PR"}：${thread.repo}#${thread.number}（${thread.own ? "自己开的" : "只看"}）${thread.url === "" ? "" : ` ${thread.url}`}`,
    );
  }
  if (run.attention !== null) {
    lines.push(
      `待决问题：${run.attention.question}（${run.attention.raisedAt}）`,
    );
  }
  if (run.handback !== null) {
    lines.push(`已交回：${run.handback.reason}（${run.handback.at}）`);
  }
  if (origin !== null) {
    lines.push(`来源：${origin.kind} ${origin.ref}`);
  }
  if (segment !== undefined) {
    const part =
      segment.from > 0 || segment.to < segment.size
        ? `（第 ${segment.from}–${segment.to} 字节，共 ${segment.size} 字节）`
        : "";
    lines.push(`来源原文${part}：`, segment.text);
    if (segment.to < segment.size) {
      lines.push(
        `接着读：\`canvas items --item ${run.taskId} --offset ${segment.to}\`。`,
      );
    }
  }
  if (run.reports.length > 0) {
    lines.push("报告历史：");
    for (const entry of run.reports) {
      lines.push(`- ${entry.at} ${entry.state}: ${entry.summary}`);
    }
  }
  return result(lines.join("\n"), {
    ...rowJson(row),
    mandate: run.mandate,
    handback: run.handback,
    origin:
      origin === null
        ? null
        : {
            kind: origin.kind,
            ref: origin.ref,
            ...(segment === undefined
              ? {}
              : {
                  text: segment.text,
                  from: segment.from,
                  to: segment.to,
                  size: segment.size,
                  next: segment.to < segment.size ? segment.to : null,
                }),
          },
    reports: run.reports,
  });
}
