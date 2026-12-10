import { type Args, Refusal, Refused, stripControl } from "../refusals";

import { normalizeGlob } from "./glob";

/**
 * `--expect` 与 `--owns` 的解析（设计稿 §2.1、§3.4）。`open-agent` 与 `team` 共
 * 用，都在建任何节点之前拒掉写错的。本批只解析与存储；校验在报告时执行，是后面
 * 的批次。
 */

/** `files=` 与 `owns` 最多几条。 */
export const MAX_EXPECT_FILES = 16;
export const MAX_OWNS = 16;
/** `files=` 每条路径的上限（字）。 */
export const MAX_FILE_CHARS = 300;
/** 每条归属 glob 的上限（字）。 */
export const MAX_OWNS_CHARS = 200;

export interface ParsedExpect {
  readonly commit: boolean;
  readonly files: readonly string[];
  readonly note: boolean;
  /** 写了 `none`：连缺省的 `commit` 也不要。 */
  readonly none: boolean;
  /** 写了任何一项（含 `none`）。 */
  readonly given: boolean;
}

export const NO_EXPECT: ParsedExpect = {
  commit: false,
  files: [],
  note: false,
  none: false,
  given: false,
};

function invalid(code: string, message: string): Refused {
  return new Refused(400, code, message);
}

// eslint-disable-next-line no-control-regex -- 有意匹配控制字符以拒绝它们
const CONTROL = /[\u0000-\u001f\u007f]/;

/** 工作区内的相对路径或 glob：不是绝对路径、不含 `..`、没有控制字符。 */
function cleanPath(
  raw: string,
  limit: number,
  code: string,
  what: string,
): string {
  const value = normalizeGlob(raw);
  if (
    value === "" ||
    [...value].length > limit ||
    CONTROL.test(value) ||
    value.startsWith("/") ||
    /^[A-Za-z]:/.test(value) ||
    value.split("/").includes("..")
  ) {
    throw invalid(
      code,
      `${what} 是工作区内的相对路径（不含 ..，不是绝对路径，最多 ${limit} 字）：${stripControl(raw).slice(0, 80)}`,
    );
  }
  return value;
}

/**
 * 一组 `--expect` 值：`commit`、`note`、`files=<路径,…>`、`none`。可以重复写；
 * 不带 `=` 的值也可以用逗号连起来（`commit,note`）。
 */
export function parseExpectValues(
  values: readonly string[],
  flag = "--expect",
): ParsedExpect {
  let commit = false;
  let note = false;
  let none = false;
  let given = false;
  const files: string[] = [];
  const kinds = "commit / note / files=<路径,…> / none";
  const apply = (token: string): void => {
    const text = token.trim();
    if (text === "") return;
    given = true;
    if (text === "commit") commit = true;
    else if (text === "note") note = true;
    else if (text === "none") none = true;
    else if (text.startsWith("files=")) {
      for (const part of text.slice("files=".length).split(",")) {
        if (part.trim() === "") continue;
        const path = cleanPath(
          part,
          MAX_FILE_CHARS,
          "EXPECT_INVALID",
          `${flag} files=`,
        );
        if (!files.includes(path)) files.push(path);
      }
    } else {
      throw invalid(
        "EXPECT_INVALID",
        `${flag} 只认 ${kinds}，不认 \`${stripControl(text).slice(0, 40)}\`。`,
      );
    }
  };
  for (const value of values) {
    if (value.trim().startsWith("files=")) apply(value);
    else for (const piece of value.split(",")) apply(piece);
  }
  if (files.length > MAX_EXPECT_FILES) {
    throw invalid(
      "EXPECT_INVALID",
      `${flag} files= 最多 ${MAX_EXPECT_FILES} 条。`,
    );
  }
  if (none && (commit || note || files.length > 0)) {
    throw invalid("EXPECT_INVALID", `${flag} none 不能和别的项一起写。`);
  }
  return { commit, files, note, none, given };
}

export function parseExpect(args: Args): ParsedExpect {
  return parseExpectValues(args.all("expect"));
}

/** `--owns` / `owns=`：路径或 glob，逗号分隔，最多 16 条。 */
export function parseOwnsValues(
  values: readonly string[],
  flag = "--owns",
): string[] {
  const out: string[] = [];
  for (const value of values) {
    for (const part of value.split(",")) {
      if (part.trim() === "") continue;
      const glob = cleanPath(part, MAX_OWNS_CHARS, "OWNS_INVALID", flag);
      if (!out.includes(glob)) out.push(glob);
    }
  }
  if (out.length > MAX_OWNS) {
    throw invalid("OWNS_INVALID", `${flag} 最多 ${MAX_OWNS} 条。`);
  }
  return out;
}

export function parseOwns(args: Args): string[] {
  return parseOwnsValues(args.all("owns"));
}

/** `--access` / `access=`：`write` 或 `read`。 */
export function parseAccess(
  raw: string | undefined,
  flag = "--access",
): "write" | "read" | undefined {
  if (raw === undefined) return undefined;
  const value = raw.trim();
  if (value === "write" || value === "read") return value;
  throw Refusal.badRequest(`${flag} 只能是 write 或 read。`);
}
