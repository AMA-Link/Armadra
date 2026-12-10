import type { WorkItemExpect } from "@armadra/shared";

import { type Args, Refusal } from "../refusals";

import type { ParsedExpect } from "./expect";
import { overlapping } from "./owns";

/**
 * 派发时的判定（设计稿 §3.1）：成员缺省在不在自己的 worktree 里、交付要求最终
 * 是什么、归属有没有撞。只有纯函数，没有 IO，`open-agent` 与 `team` 共用。
 */

/** `--worktree` / `worktree=` 的三种写法。 */
export type WorktreeDeclaration =
  | { readonly kind: "spec"; readonly spec: string }
  | { readonly kind: "auto" }
  | { readonly kind: "none" };

export type WorktreeDecision = WorktreeDeclaration;

/** 缺省 worktree 的名字保留字：`auto` 强制建、`none` 同目录。 */
export const WORKTREE_AUTO = "auto";
export const WORKTREE_NONE = "none";

/**
 * 读 `--worktree`（`auto` / `none` / 名字或路径）与 `--no-worktree`。两个互相
 * 矛盾当场拒绝；都没写返回 `undefined`，交给缺省规则。
 */
export function readWorktreeDeclaration(
  args: Args,
  check: (raw: string, flag: string) => string,
): WorktreeDeclaration | undefined {
  const raw = args.text("worktree");
  const off = args.flag("no-worktree");
  if (raw === undefined) return off ? { kind: "none" } : undefined;
  const value = check(raw, "--worktree");
  if (value === WORKTREE_NONE) return { kind: "none" };
  if (off) {
    throw Refusal.badRequest("--worktree 与 --no-worktree 只能给一个。");
  }
  return declarationOf(value);
}

/** `team` 成员段里 `worktree=` 的值（已校验过形状）。 */
export function declarationOf(value: string): WorktreeDeclaration {
  if (value === WORKTREE_AUTO) return { kind: "auto" };
  if (value === WORKTREE_NONE) return { kind: "none" };
  return { kind: "spec", spec: value };
}

/**
 * 缺省规则，自上而下取第一条：显式名字 / 路径 → 它；显式 `none` → 同目录；显式
 * `auto` → 建；与派发者不同的 `--cwd` 或 `--resume` → 同目录；只读 → 同目录；
 * 其余看 `implicitAuto`（`team` 非流水线且写者不少于两个、`open-agent` 带
 * `--run`）。
 */
export function decideWorktree(input: {
  readonly declared: WorktreeDeclaration | undefined;
  readonly differentCwd: boolean;
  readonly resume: boolean;
  readonly access: "write" | "read";
  readonly implicitAuto: boolean;
}): WorktreeDecision {
  const { declared } = input;
  if (declared !== undefined) return declared;
  if (input.differentCwd || input.resume) return { kind: "none" };
  if (input.access === "read") return { kind: "none" };
  return input.implicitAuto ? { kind: "auto" } : { kind: "none" };
}

/** 权限模式 → 读写：`plan` 是只读，其余写。 */
export function accessFromMode(mode: string | undefined): "write" | "read" {
  return mode === "plan" ? "read" : "write";
}

/**
 * 交付要求最终是什么：走缺省 worktree 的成员，没写任何 `--expect` 时缺省带
 * `commit`（改动留在没人会看的检出里却不提交，等于没交付）；`--expect none` 关掉。
 */
export function effectiveExpect(
  parsed: ParsedExpect,
  auto: boolean,
): { commit: boolean; files: string[]; note: boolean } {
  if (parsed.none) return { commit: false, files: [], note: false };
  return {
    commit: parsed.commit || (auto && !parsed.given),
    files: [...parsed.files],
    note: parsed.note,
  };
}

export function hasExpectation(expect: {
  readonly commit: boolean;
  readonly files: readonly string[];
  readonly note: boolean;
}): boolean {
  return expect.commit || expect.files.length > 0 || expect.note;
}

/** 写进工作项的 `expect_json`。 */
export function buildExpect(input: {
  readonly expect: { commit: boolean; files: string[]; note: boolean };
  readonly owns: readonly string[];
  readonly access: "write" | "read";
  readonly cwd: string | null;
  readonly baseline: string | null;
  readonly branch: string | null;
  readonly worktree: {
    readonly relative: string;
    readonly own: boolean;
    readonly carried: boolean;
    readonly carryReason?: string | undefined;
  } | null;
}): WorkItemExpect {
  return {
    commit: input.expect.commit,
    files: input.expect.files,
    note: input.expect.note,
    owns: [...input.owns],
    access: input.access,
    cwd: input.cwd,
    baseline: input.baseline,
    branch: input.branch,
    worktree:
      input.worktree === null
        ? null
        : {
            relative: input.worktree.relative,
            own: input.worktree.own,
            carried: input.worktree.carried,
            ...(input.worktree.carryReason === undefined
              ? {}
              : { carryReason: input.worktree.carryReason }),
          },
  };
}

/** 派发答复里的一条警告。 */
export interface DispatchWarning {
  readonly code: string;
  readonly [key: string]: unknown;
}

/** 这一个成员的归属与同一运行里别的成员撞没撞：每个重叠的成员一条警告。 */
export function ownsOverlapWarnings(
  mine: readonly string[],
  others: readonly {
    readonly item: string;
    readonly owns: readonly string[];
  }[],
): DispatchWarning[] {
  if (mine.length === 0) return [];
  const out: DispatchWarning[] = [];
  for (const other of others) {
    const hit = overlapping(mine, other.owns);
    if (hit.mine.length === 0) continue;
    out.push({
      code: "OWNS_OVERLAP",
      with: other.item,
      mine: hit.mine,
      theirs: hit.theirs,
    });
  }
  return out;
}
