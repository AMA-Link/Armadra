import type { DatabaseSync } from "node:sqlite";
import { type TaskRun, taskRun } from "../workflow/task-runs";
import { Refused } from "./refusals";

/**
 * 按编号引用（契约 §137，#1125）。
 *
 * 转交别人的结论时写它的**编号**，不复述、不粘贴：
 *
 *   * `#<工作项 id>`            工作项（现有 `workflow_task_runs.task_id`）
 *   * `#<工作项 id>:r<n>`       报告（`work_item_reports`，每项自增）
 *   * `#<工作项 id>:h`          交回（每项一次）
 *   * `#m<序号>`                信箱消息（`agent_mailbox.sequence`）
 *
 * 入队时校验调用者**看得到**，并给接收方写一条 7 天的读取许可；投递时在正文末尾
 * 附一行读取指针（不展开任何正文）。许可只由「看得到的人」创建、不可再转。
 */

/** 回执与提问不是可引用的消息（与 `mailbox.ts::NOT_RECEIPT` 同一条）。 */
const NOT_RECEIPT =
  "message_key NOT LIKE 'receipt:%' AND message_key NOT LIKE 'ask:%'";

/** 一条正文（含 `--ref`）里最多这么多个引用。 */
export const MAX_REFS = 8;
/** 许可有效期（秒）：7 天。 */
export const GRANT_TTL_SECONDS = 7 * 86_400;
/** 每个工作项最多留这么多条编号报告，旧的先删。 */
export const MAX_NUMBERED_REPORTS = 200;

/** 与点名转发同一个词法：`#` 前不能是字母数字，末尾句读之后逐个剥。 */
const REFERENCE = /(?<![A-Za-z0-9])#([A-Za-z0-9][A-Za-z0-9._:-]{0,99})/g;
const REPORT_SHAPE = /^(.+):r(\d+)$/;
const HANDBACK_SHAPE = /^(.+):h$/;
const MESSAGE_SHAPE = /^m(\d+)$/;

export type RefKind = "item" | "report" | "handback" | "message";

export interface ParsedRef {
  readonly kind: RefKind;
  /** 规范写法，不带 `#`：`t7f3`、`t7f3:r2`、`t7f3:h`、`m412`。 */
  readonly ref: string;
  /** 带类型后缀（`:r<n>`、`:h`、`m<n>`）的写法。 */
  readonly typed: boolean;
  readonly taskId?: string;
  readonly n?: number;
  readonly sequence?: number;
}

interface MessageRow {
  readonly sequence: number;
  readonly id: string;
  readonly source_node_id: string;
  readonly target_node_id: string;
  readonly message_key: string;
  readonly body: string;
  readonly created_at: number;
}

/* --------------------------------- 词法 ---------------------------------- */

/** 正文里的 `#<词>`，按出现顺序、去重。 */
export function tokensIn(text: string): string[] {
  const seen = new Set<string>();
  for (const match of text.matchAll(REFERENCE)) {
    if (match[1] !== undefined) seen.add(match[1]);
  }
  return [...seen];
}

/** 词末常跟着句读：从长到短逐个试。 */
function candidatesOf(token: string): string[] {
  const out: string[] = [];
  let candidate = token;
  while (candidate !== "") {
    out.push(candidate);
    if (!/[._:-]$/.test(candidate)) break;
    candidate = candidate.slice(0, -1);
  }
  return out;
}

function looksTyped(candidate: string): boolean {
  return (
    REPORT_SHAPE.test(candidate) ||
    HANDBACK_SHAPE.test(candidate) ||
    MESSAGE_SHAPE.test(candidate)
  );
}

/* --------------------------------- 存在性 --------------------------------- */

function messageBySequence(
  database: DatabaseSync,
  sequence: number,
  now: number,
): MessageRow | undefined {
  return database
    .prepare(
      "SELECT sequence, id, source_node_id, target_node_id, message_key, body, created_at " +
        `FROM agent_mailbox WHERE sequence = ? AND expires_at > ? AND ${NOT_RECEIPT}`,
    )
    .get(sequence, now) as MessageRow | undefined;
}

/** 一个候选词按次序（工作项 → 报告 / 交回 → 信箱消息）认，只问存在，不问权限。 */
function lookup(
  database: DatabaseSync,
  candidate: string,
  now: number,
): ParsedRef | undefined {
  if (taskRun(database, candidate) !== undefined) {
    return { kind: "item", ref: candidate, typed: false, taskId: candidate };
  }
  const report = REPORT_SHAPE.exec(candidate);
  if (report?.[1] !== undefined && report[2] !== undefined) {
    const n = Number(report[2]);
    const row = database
      .prepare("SELECT 1 FROM work_item_reports WHERE task_id = ? AND n = ?")
      .get(report[1], n);
    return row === undefined
      ? undefined
      : {
          kind: "report",
          ref: `${report[1]}:r${n}`,
          typed: true,
          taskId: report[1],
          n,
        };
  }
  const handback = HANDBACK_SHAPE.exec(candidate);
  if (handback?.[1] !== undefined) {
    const run = taskRun(database, handback[1]);
    return run?.handback == null
      ? undefined
      : {
          kind: "handback",
          ref: `${handback[1]}:h`,
          typed: true,
          taskId: handback[1],
        };
  }
  const message = MESSAGE_SHAPE.exec(candidate);
  if (message?.[1] !== undefined) {
    const sequence = Number(message[1]);
    return messageBySequence(database, sequence, now) === undefined
      ? undefined
      : { kind: "message", ref: `m${sequence}`, typed: true, sequence };
  }
  return undefined;
}

/* --------------------------------- 权限 ---------------------------------- */

/** 调用者自己「看得到」：工作项 / 报告 / 交回按任务行归属，信箱消息按来源或收件人。 */
export function canSee(
  database: DatabaseSync,
  nodeId: string,
  parsed: ParsedRef,
  now: number,
): boolean {
  if (parsed.kind === "message") {
    const row = messageBySequence(database, parsed.sequence as number, now);
    return (
      row !== undefined &&
      (row.source_node_id === nodeId || row.target_node_id === nodeId)
    );
  }
  const run = taskRun(database, parsed.taskId as string);
  return (
    run !== undefined &&
    (run.coordinatorNodeId === nodeId || run.nodeId === nodeId)
  );
}

export function hasGrant(
  database: DatabaseSync,
  nodeId: string,
  ref: string,
  now: number,
): boolean {
  return (
    database
      .prepare(
        "SELECT 1 FROM collab_ref_grants WHERE ref = ? AND grantee_node_id = ? AND expires_at > ?",
      )
      .get(ref, nodeId, now) !== undefined
  );
}

/* --------------------------------- 解析 ---------------------------------- */

export interface Resolved {
  readonly refs: ParsedRef[];
  /** 带类型但不存在 / 看不到的词（原样，不带 `#`）。 */
  readonly missing: string[];
}

/**
 * 正文里的引用。`allowed` 说这个引用算不算「可用」：
 *   - 入队校验：调用者自己看得到（不含许可，许可不可再转）；
 *   - 投递：接收方有许可。
 * 带类型的认不出或不可用 → `missing`；裸词认不出就当普通文字（GitHub 的 `#123`）。
 */
export function resolveRefs(
  database: DatabaseSync,
  text: string,
  now: number,
  allowed: (parsed: ParsedRef) => boolean,
): Resolved {
  const refs = new Map<string, ParsedRef>();
  const missing: string[] = [];
  for (const token of tokensIn(text)) {
    const candidates = candidatesOf(token);
    let found: ParsedRef | undefined;
    for (const candidate of candidates) {
      found = lookup(database, candidate, now);
      if (found !== undefined) break;
    }
    if (found === undefined) {
      if (candidates.some(looksTyped)) missing.push(token);
      continue;
    }
    if (allowed(found)) refs.set(found.ref, found);
    else if (found.typed) missing.push(token);
  }
  return { refs: [...refs.values()], missing };
}

/** `--ref <编号>`（可重复，可带或不带 `#`）：严格，认不出就拒。 */
function strictRefs(
  database: DatabaseSync,
  tokens: readonly string[],
  now: number,
  allowed: (parsed: ParsedRef) => boolean,
): { refs: ParsedRef[]; missing: string[] } {
  const refs: ParsedRef[] = [];
  const missing: string[] = [];
  for (const raw of tokens) {
    const token = raw.replace(/^#/, "");
    const found = lookup(database, token, now);
    if (found === undefined || !allowed(found)) missing.push(raw);
    else refs.push(found);
  }
  return { refs, missing };
}

export function notFound(missing: readonly string[]): Refused {
  return new Refused(
    404,
    "ref_not_found",
    `引用 ${missing.map((token) => `#${token.replace(/^#/, "")}`).join("、")} 不存在，或你看不到。要转交的结论请用它的编号（\`report\` / \`post\` 的答复里有）。`,
    { refs: [...missing] },
  );
}

export interface CheckedRefs {
  /** 去重后的规范写法。 */
  readonly refs: readonly string[];
  /** 严格 `--ref` 里没出现在正文里的，要补进正文才能在投递时生成指针。 */
  readonly extra: readonly string[];
}

/**
 * 入队前校验（契约 §137.2）：正文里的引用与 `--ref`。任何一个带类型的引用认不出
 * 或看不到，整条拒绝（`ref_not_found`），什么都不入队；超过 8 个 `too_many_refs`。
 */
export function checkRefs(
  database: DatabaseSync,
  callerNodeId: string,
  body: string,
  explicit: readonly string[],
  now: number,
): CheckedRefs {
  const visible = (parsed: ParsedRef): boolean =>
    canSee(database, callerNodeId, parsed, now);
  const inBody = resolveRefs(database, body, now, visible);
  const strict = strictRefs(database, explicit, now, visible);
  const missing = [...inBody.missing, ...strict.missing];
  if (missing.length > 0) throw notFound(missing);
  const all = new Map<string, ParsedRef>();
  for (const parsed of [...inBody.refs, ...strict.refs]) {
    all.set(parsed.ref, parsed);
  }
  if (all.size > MAX_REFS) {
    throw new Refused(
      400,
      "too_many_refs",
      `一条正文最多引用 ${MAX_REFS} 个编号，现在有 ${all.size} 个。`,
    );
  }
  const present = new Set(inBody.refs.map((parsed) => parsed.ref));
  return {
    refs: [...all.keys()],
    extra: strict.refs
      .map((parsed) => parsed.ref)
      .filter((ref) => !present.has(ref)),
  };
}

/** 严格 `--ref` 补进正文末尾（只补正文里还没有的），投递时才认得出来。 */
export function withExtraRefs(body: string, extra: readonly string[]): string {
  return extra.length === 0
    ? body
    : `${body}\n${extra.map((ref) => `#${ref}`).join(" ")}`;
}

/* --------------------------------- 许可 ---------------------------------- */

/**
 * 给接收方写读取许可（已存在就延长）。答这一次**新建**的那几条，调用方在整件事
 * 失败时可以撤回，不留下没有投出去的许可。
 */
export function grantRefs(
  database: DatabaseSync,
  refs: readonly string[],
  granteeNodeId: string,
  grantedByNodeId: string,
  now: number,
): string[] {
  const created: string[] = [];
  for (const ref of refs) {
    const existed = database
      .prepare(
        "SELECT 1 FROM collab_ref_grants WHERE ref = ? AND grantee_node_id = ?",
      )
      .get(ref, granteeNodeId);
    database
      .prepare(
        "INSERT INTO collab_ref_grants (ref, grantee_node_id, granted_by_node_id, created_at, expires_at) " +
          "VALUES (?, ?, ?, ?, ?) ON CONFLICT(ref, grantee_node_id) DO UPDATE SET expires_at = excluded.expires_at",
      )
      .run(ref, granteeNodeId, grantedByNodeId, now, now + GRANT_TTL_SECONDS);
    if (existed === undefined) created.push(ref);
  }
  return created;
}

export function revokeRefs(
  database: DatabaseSync,
  refs: readonly string[],
  granteeNodeId: string,
): void {
  for (const ref of refs) {
    database
      .prepare(
        "DELETE FROM collab_ref_grants WHERE ref = ? AND grantee_node_id = ?",
      )
      .run(ref, granteeNodeId);
  }
}

/** 过期许可的清扫（出队泵每 60 秒一次）。 */
export function sweepGrants(database: DatabaseSync, now: number): void {
  database
    .prepare("DELETE FROM collab_ref_grants WHERE expires_at <= ?")
    .run(now);
}

/* --------------------------------- 指针 ---------------------------------- */

/** 读取指针里每种引用对应的动词。 */
function readCommand(ref: string): string {
  return MESSAGE_SHAPE.test(ref)
    ? `armadra-hook canvas inbox --id ${ref}`
    : `armadra-hook canvas items --id ${ref}`;
}

/**
 * 目标节点持有许可的、正文里写到的引用，各一段指针；没有就 `undefined`。
 * 只列指针，不展开任何正文。
 */
export function pointerRefs(
  database: DatabaseSync,
  targetNodeId: string,
  body: string,
  now: number,
): string[] {
  if (!body.includes("#")) return [];
  const resolved = resolveRefs(database, body, now, (parsed) =>
    hasGrant(database, targetNodeId, parsed.ref, now),
  );
  return resolved.refs.map((parsed) => parsed.ref);
}

export function pointerLine(refs: readonly string[]): string {
  return `Refs (read on demand, do not ask the sender to paste): ${refs
    .map((ref) => `#${ref} → ${readCommand(ref)}`)
    .join(" · ")}`;
}

/** 投递时在正文末尾附一行指针（没有可附的引用就原样）。库里存的仍是原文。 */
export function withPointers(
  database: DatabaseSync,
  targetNodeId: string,
  body: string,
  now: number,
): string {
  const refs = pointerRefs(database, targetNodeId, body, now);
  return refs.length === 0 ? body : `${body}\n${pointerLine(refs)}`;
}

/* ------------------------------ 报告的编号 -------------------------------- */

/**
 * 给落库的那条报告编号：每项从 1 自增，同一条 SQL 里取号与插入；每项最多留
 * {@link MAX_NUMBERED_REPORTS} 条。答 `n`。
 */
export function recordNumberedReport(
  database: DatabaseSync,
  taskId: string,
  report: {
    readonly state: string;
    readonly summary: string;
    readonly at: string;
  },
): number {
  database
    .prepare(
      "INSERT INTO work_item_reports (task_id, n, state, summary, at) " +
        "SELECT ?, COALESCE(MAX(n), 0) + 1, ?, ?, ? FROM work_item_reports WHERE task_id = ?",
    )
    .run(taskId, report.state, report.summary, report.at, taskId);
  const top = database
    .prepare("SELECT MAX(n) AS n FROM work_item_reports WHERE task_id = ?")
    .get(taskId) as { n: number };
  database
    .prepare("DELETE FROM work_item_reports WHERE task_id = ? AND n <= ?")
    .run(taskId, Number(top.n) - MAX_NUMBERED_REPORTS);
  return Number(top.n);
}

/* --------------------------------- 读取 ---------------------------------- */

function unreadable(ref: string): Refused {
  return new Refused(
    404,
    "ref_not_found",
    `编号 #${ref} 不存在，或你没有读它的许可。`,
    { refs: [ref] },
  );
}

/** 读取者是否能读：自己看得到，或有未过期的许可。 */
function mayRead(
  database: DatabaseSync,
  nodeId: string,
  parsed: ParsedRef,
  now: number,
): boolean {
  return (
    canSee(database, nodeId, parsed, now) ||
    hasGrant(database, nodeId, parsed.ref, now)
  );
}

export type ReadRef =
  | { readonly kind: "item"; readonly run: TaskRun }
  | {
      readonly kind: "report";
      readonly run: TaskRun;
      readonly n: number;
      readonly state: string;
      readonly summary: string;
      readonly at: string;
    }
  | {
      readonly kind: "handback";
      readonly run: TaskRun;
      readonly reason: string;
      readonly at: string;
    };

/** `canvas items --id <编号>`：工作项 / 报告 / 交回；信箱消息不走这里。 */
export function readItemRef(
  database: DatabaseSync,
  nodeId: string,
  id: string,
  now: number,
): ReadRef {
  const token = id.replace(/^#/, "");
  const parsed = lookup(database, token, now);
  if (parsed === undefined || parsed.kind === "message")
    throw unreadable(token);
  if (!mayRead(database, nodeId, parsed, now)) throw unreadable(token);
  const run = taskRun(database, parsed.taskId as string) as TaskRun;
  if (parsed.kind === "item") return { kind: "item", run };
  if (parsed.kind === "handback") {
    const handback = run.handback as { reason: string; at: string };
    return { kind: "handback", run, reason: handback.reason, at: handback.at };
  }
  const row = database
    .prepare(
      "SELECT n, state, summary, at FROM work_item_reports WHERE task_id = ? AND n = ?",
    )
    .get(run.taskId, parsed.n as number) as {
    n: number;
    state: string;
    summary: string;
    at: string;
  };
  return { kind: "report", run, ...row, n: Number(row.n) };
}

export interface ReadMessage {
  readonly ref: string;
  readonly sequence: number;
  readonly id: string;
  readonly from: string;
  readonly key: string;
  readonly body: string;
  readonly createdAt: number;
}

/**
 * `canvas inbox --id <m序号 | 消息 UUID>`：一条消息，不确认、不受未读过滤。消息
 * 已过期或被清、而读取者持有许可：410 `ref_gone`（请转交者重发原文）。
 */
export function readMessageRef(
  database: DatabaseSync,
  nodeId: string,
  id: string,
  now: number,
): ReadMessage {
  const token = id.replace(/^#/, "");
  const byNumber = MESSAGE_SHAPE.exec(token);
  let sequence: number | undefined =
    byNumber?.[1] === undefined ? undefined : Number(byNumber[1]);
  if (sequence === undefined) {
    const row = database
      .prepare("SELECT sequence FROM agent_mailbox WHERE id = ?")
      .get(token) as { sequence: number } | undefined;
    sequence = row === undefined ? undefined : Number(row.sequence);
  }
  if (sequence === undefined) throw unreadable(token);
  const ref = `m${sequence}`;
  const row = messageBySequence(database, sequence, now);
  if (row === undefined) {
    if (hasGrant(database, nodeId, ref, now)) {
      throw new Refused(
        410,
        "ref_gone",
        `消息 #${ref} 已过期或被清；请转交它的人重发原文。`,
        { refs: [ref] },
      );
    }
    throw unreadable(ref);
  }
  const parsed: ParsedRef = { kind: "message", ref, typed: true, sequence };
  if (!mayRead(database, nodeId, parsed, now)) throw unreadable(ref);
  return {
    ref,
    sequence,
    id: row.id,
    from: row.source_node_id,
    key: row.message_key,
    body: row.body,
    createdAt: Number(row.created_at),
  };
}
