import { realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { WorkItemDelivery } from "@armadra/shared";
import { runGit } from "../../git/command";
import { LEGACY_PREFIX } from "../../git/command";
import { type GitFileStatus, parsePorcelainZ } from "../../git/status";
import { type TaskRun, runItems, taskRun } from "../../workflow/task-runs";
import { Refused } from "../refusals";
import { type CollabContext, nowDate } from "../service";
import { hasWildcard, matchesGlob } from "./glob";
import { hasExpectation } from "./plan";

/**
 * 交付校验（设计稿 §2.2、§2.3）：成员报「做完了」之前，core 去核对它声明过的
 * 交付要求——提交了没有、文件在不在、有没有写说明。只读 git 与文件系统，不写库；
 * 写库的是 {@link recordDelivery}。
 *
 * 校验只发生在两个入口：`report --state ready` 与键为 `task:<id>:result[:n]` 的
 * `post`。不过就拒收（409 `delivery_rejected`），报告与收件箱里什么也不留，所以
 * 「库里有回报」就等于「校验过了」。
 */

/** 单条 git 命令的上限。 */
export const CHECK_TIMEOUT_MS = 15_000;
/** `paths` 里最多列几个文件。 */
const MAX_LISTED = 10;
/** 说明至少多少个字符才算写了。 */
export const MIN_NOTE_CHARS = 10;
/** 拒收答复的详情里要不要列到 `diff` 的上限。 */
const MAX_DIFF_PATHS = 2000;

export type DeliveryVia = "report" | "post";
type Check = WorkItemDelivery["checks"][number];
type Warning = WorkItemDelivery["warnings"][number];

/** 这一行是不是声明了要核对的交付要求。 */
export function declaresDelivery(run: TaskRun): boolean {
  return run.expect !== null && hasExpectation(run.expect);
}

/** 结果 `post` 的键：`task:<id>:result` 或 `task:<id>:result:<n>`。 */
export function resultKeyTask(key: string): string | undefined {
  const match = /^task:(.+):result(?::\d+)?$/.exec(key);
  return match?.[1];
}

/** 正文末行是 `STATUS: failed` / `STATUS: blocked`：成员自己报了没做成（D4）。 */
export function declaredStatus(text: string): "failed" | "blocked" | undefined {
  const lines = text.trimEnd().split(/\r?\n/);
  const last = lines[lines.length - 1]?.trim() ?? "";
  const match = /^STATUS:\s*(failed|blocked)\b/i.exec(last);
  return match === null
    ? undefined
    : (match[1]!.toLowerCase() as "failed" | "blocked");
}

/** 说明正文：去掉末尾的 `STATUS:` 行与空白。 */
function noteBody(text: string): string {
  return text
    .trimEnd()
    .replace(/\n?[^\S\n]*STATUS:[^\n]*$/i, "")
    .trim();
}

interface GitAnswer {
  readonly ok: boolean;
  readonly timedOut: boolean;
  readonly stdout: string;
}

async function git(cwd: string, args: readonly string[]): Promise<GitAnswer> {
  try {
    const output = await runGit({
      cwd,
      prefix: LEGACY_PREFIX,
      args,
      timeoutMs: CHECK_TIMEOUT_MS,
      environment: { restrict: false },
    });
    return {
      ok: output.status === 0,
      timedOut: false,
      stdout: output.stdout.toString("utf8"),
    };
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error);
    return { ok: false, timedOut: /timed out/i.test(text), stdout: "" };
  }
}

function pathspecOf(glob: string): string {
  return hasWildcard(glob) ? `:(glob)${glob}` : glob;
}

function limited(paths: readonly string[]): string[] {
  return paths.slice(0, MAX_LISTED);
}

function passed(name: Check["name"]): Check {
  return { name, status: "passed" };
}

function skipped(name: Check["name"], code: string): Check {
  return { name, status: "skipped", code };
}

function failed(
  name: Check["name"],
  code: string,
  detail: string,
  paths?: readonly string[],
): Check {
  return {
    name,
    status: "failed",
    code,
    detail,
    ...(paths === undefined || paths.length === 0
      ? {}
      : { paths: limited(paths) }),
  };
}

/** 同目录写者：同一运行里还有别人在写，别人的脏文件会连累这一个。 */
function sharedDirectory(database: DatabaseSync, run: TaskRun): boolean {
  if (run.runId === null) return false;
  return runItems(database, run.runId, true).some(
    (other) =>
      other.taskId !== run.taskId &&
      other.expect !== null &&
      other.expect.access === "write" &&
      other.expect.cwd === run.expect?.cwd,
  );
}

async function checkCommit(
  context: CollabContext,
  run: TaskRun,
  warnings: Warning[],
): Promise<{ check: Check; head: string | null; remote: boolean }> {
  const expect = run.expect!;
  const cwd = expect.cwd;
  if (cwd === null) {
    return {
      check: skipped("commit", "remote_host"),
      head: null,
      remote: true,
    };
  }
  const inside = await git(cwd, ["rev-parse", "--is-inside-work-tree"]);
  if (inside.timedOut) {
    return {
      check: failed("commit", "check_timeout", "git 超时。"),
      head: null,
      remote: false,
    };
  }
  if (!inside.ok || inside.stdout.trim() !== "true") {
    return { check: skipped("commit", "not_git"), head: null, remote: false };
  }
  const headAnswer = await git(cwd, ["rev-parse", "HEAD"]);
  const head = headAnswer.ok ? headAnswer.stdout.trim() : null;

  // ① 干净：自己的检出看整个；同目录且声明了归属时只看归属范围。
  const own = expect.worktree?.own === true;
  const scoped = !own && expect.owns.length > 0;
  if (!own && !scoped && sharedDirectory(context.database, run)) {
    warnings.push({
      code: "shared_dir",
      detail: "还有别的写者在同一个目录里，别人的未提交文件会让这一项过不了。",
    });
  }
  const statusArgs = [
    "status",
    "--porcelain=v1",
    "-z",
    "--untracked-files=all",
    ...(scoped ? ["--", ...expect.owns.map(pathspecOf)] : []),
  ];
  const status = await git(cwd, statusArgs);
  if (status.timedOut) {
    return {
      check: failed("commit", "check_timeout", "git status 超时。"),
      head,
      remote: false,
    };
  }
  if (!status.ok) {
    return { check: skipped("commit", "not_git"), head, remote: false };
  }
  const dirty: GitFileStatus[] = parsePorcelainZ(status.stdout);
  if (dirty.length > 0) {
    return {
      check: failed(
        "commit",
        "dirty",
        `还有 ${dirty.length} 处改动没有提交。`,
        dirty.map((entry) => entry.path),
      ),
      head,
      remote: false,
    };
  }

  // ② 比基线多了提交。
  if (expect.baseline === null) {
    return { check: skipped("commit", "no_baseline"), head, remote: false };
  }
  const known = await git(cwd, [
    "cat-file",
    "-e",
    `${expect.baseline}^{commit}`,
  ]);
  if (!known.ok) {
    return {
      check: failed("commit", "baseline_missing", "基线提交已经不在仓库里。"),
      head,
      remote: false,
    };
  }
  const count = await git(cwd, [
    "rev-list",
    "--count",
    `${expect.baseline}..HEAD`,
  ]);
  if (count.timedOut) {
    return {
      check: failed("commit", "check_timeout", "git rev-list 超时。"),
      head,
      remote: false,
    };
  }
  if (!count.ok || Number(count.stdout.trim()) <= 0) {
    return {
      check: failed("commit", "no_new_commit", "相比派发时的基线没有新提交。"),
      head,
      remote: false,
    };
  }
  return { check: passed("commit"), head, remote: false };
}

function checkFiles(run: TaskRun): Check {
  const expect = run.expect!;
  if (expect.cwd === null) return skipped("files", "remote_host");
  let root: string;
  try {
    root = realpathSync(expect.cwd);
  } catch {
    return failed("files", "file_missing", "成员的目录已经不在了。", [
      ...expect.files,
    ]);
  }
  const missing: string[] = [];
  const outside: string[] = [];
  for (const file of expect.files) {
    const target = resolve(root, file);
    let real: string;
    try {
      real = realpathSync(target);
    } catch {
      missing.push(file);
      continue;
    }
    const rel = relative(root, real);
    if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) {
      outside.push(file);
      continue;
    }
    // 防的是 `sep` 之外的奇怪写法：`..` 开头已在上面拦掉。
    if (rel.split(sep).includes("..")) {
      outside.push(file);
      continue;
    }
    try {
      if (!statSync(real).isFile()) missing.push(file);
    } catch {
      missing.push(file);
    }
  }
  if (outside.length > 0) {
    return failed("files", "file_outside", "有文件指到了工作区之外。", outside);
  }
  if (missing.length > 0) {
    return failed(
      "files",
      "file_missing",
      `缺 ${missing.length} 个声明过的文件。`,
      missing,
    );
  }
  return passed("files");
}

function checkNote(text: string): Check {
  return [...noteBody(text)].length >= MIN_NOTE_CHARS
    ? passed("note")
    : failed("note", "note_missing", `说明至少 ${MIN_NOTE_CHARS} 个字符。`);
}

/** 改动了同一运行里别人归属的文件、或换了分支：只警告，不拒收。 */
async function ownershipWarnings(
  context: CollabContext,
  run: TaskRun,
  warnings: Warning[],
): Promise<void> {
  const expect = run.expect!;
  const cwd = expect.cwd;
  if (cwd === null) return;
  if (expect.branch !== null) {
    const branch = await git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]);
    if (branch.ok && branch.stdout.trim() !== expect.branch) {
      warnings.push({
        code: "branch_changed",
        detail: `当前分支是 ${branch.stdout.trim()}，派发时是 ${expect.branch}。`,
      });
    }
  }
  if (run.runId === null || expect.baseline === null) return;
  const others = runItems(context.database, run.runId).filter(
    (item) =>
      item.taskId !== run.taskId &&
      item.expect !== null &&
      item.expect.owns.length > 0,
  );
  if (others.length === 0) return;
  const diff = await git(cwd, [
    "diff",
    "--name-only",
    "-z",
    `${expect.baseline}..HEAD`,
  ]);
  if (!diff.ok) return;
  const changed = diff.stdout
    .split("\0")
    .filter((path) => path !== "")
    .slice(0, MAX_DIFF_PATHS);
  for (const other of others) {
    const touched = changed.filter((path) =>
      other.expect!.owns.some((glob) => matchesGlob(glob, path)),
    );
    if (touched.length > 0) {
      warnings.push({
        code: "touches_others",
        detail: `改了归 ${other.taskId} 的文件。`,
        paths: limited(touched),
      });
    }
  }
}

/**
 * 核对一次交付。`text` 是 `report` 的 `--summary` 或 `post` 的 `--body`。不写库。
 * 没声明要求的行（不该调到这里）答「通过、没有检查」。
 */
export async function checkDelivery(
  context: CollabContext,
  run: TaskRun,
  input: { via: DeliveryVia; text: string },
): Promise<WorkItemDelivery> {
  const expect = run.expect;
  const now = nowDate(context).toISOString();
  const attempts = run.delivery?.attempts ?? 0;
  const base = { at: now, via: input.via, attempts } as const;
  if (expect === null || !hasExpectation(expect)) {
    return {
      ...base,
      accepted: true,
      headOid: null,
      checks: [],
      warnings: [],
    };
  }
  const checks: Check[] = [];
  const warnings: Warning[] = [];
  let head: string | null = null;
  if (expect.commit) {
    const commit = await checkCommit(context, run, warnings);
    checks.push(commit.check);
    head = commit.head;
  }
  if (expect.files.length > 0) checks.push(checkFiles(run));
  if (expect.note) checks.push(checkNote(input.text));
  if (head === null && expect.cwd !== null) {
    const answer = await git(expect.cwd, ["rev-parse", "HEAD"]);
    if (answer.ok) head = answer.stdout.trim();
  }
  await ownershipWarnings(context, run, warnings);
  const accepted = checks.every((check) => check.status !== "failed");
  return {
    ...base,
    accepted,
    headOid: accepted ? head : null,
    checks,
    warnings,
  };
}

/** 写 `delivery_json`（保留已有的 `unreported` / `declared` 之外的字段由调用方合并）。 */
export function recordDelivery(
  database: DatabaseSync,
  taskId: string,
  delivery: WorkItemDelivery,
): TaskRun {
  database
    .prepare(
      "UPDATE workflow_task_runs SET delivery_json = ? WHERE task_id = ?",
    )
    .run(JSON.stringify(delivery), taskId);
  return taskRun(database, taskId) as TaskRun;
}

/** 被拒的那一次：次数 +1，上一次的 `unreported` 状态原样带着。 */
export function rejected(
  run: TaskRun,
  delivery: WorkItemDelivery,
): WorkItemDelivery {
  return {
    ...delivery,
    accepted: false,
    attempts: (run.delivery?.attempts ?? 0) + 1,
    ...(run.delivery?.unreported === undefined
      ? {}
      : { unreported: run.delivery.unreported }),
  };
}

/** 通过的那一次：保留 `attempts`（被拒过几次）与 `unreported`。 */
export function accepted(
  run: TaskRun,
  delivery: WorkItemDelivery,
): WorkItemDelivery {
  return {
    ...delivery,
    accepted: true,
    attempts: run.delivery?.attempts ?? 0,
    ...(run.delivery?.unreported === undefined
      ? {}
      : { unreported: run.delivery.unreported }),
  };
}

const CHECK_WORDS: Readonly<Record<string, string>> = {
  dirty: "还有改动没提交",
  no_new_commit: "没有新提交",
  baseline_missing: "基线提交不在了",
  check_timeout: "核对超时",
  file_missing: "声明的文件不存在",
  file_outside: "文件在工作区之外",
  note_missing: "没写说明",
};

/** 拒收的错：逐项一行，末尾固定一句「修好后再报一次」。 */
export function rejection(run: TaskRun, delivery: WorkItemDelivery): Refused {
  const lines = delivery.checks.map((check) => {
    if (check.status === "passed") return `${check.name}：通过`;
    if (check.status === "skipped") return `${check.name}：未核对`;
    const word = CHECK_WORDS[check.code ?? ""] ?? check.code ?? "没通过";
    const paths =
      check.paths === undefined ? "" : `（${check.paths.join("、")}）`;
    return `${check.name}：${word}${paths}`;
  });
  return new Refused(
    409,
    "delivery_rejected",
    `交付没有通过，这一次的报告没有记下。\n${lines.join("\n")}\n修好后再报一次。`,
    {
      item: run.taskId,
      accepted: false,
      checks: delivery.checks,
      warnings: delivery.warnings,
    },
  );
}
