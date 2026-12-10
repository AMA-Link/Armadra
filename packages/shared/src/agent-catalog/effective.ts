import { compareVersions } from "../agent-capabilities.js";
import {
  CATALOG_VERIFIED_BITS,
  type CatalogAgent,
  type CatalogVerifiedBit,
} from "./types.js";

/**
 * `verified` 位的生效值（设计 §2.3）。纯函数，不读磁盘、不起进程。
 *
 * 1. 版本读不出来（探测失败、没有版本号）：全部为假。
 * 2. 低于 `cli.floor`：全部为假（起会话前本来就已答 `acp_cli_outdated`，这里只是
 *    不让漏过去的调用拿到「已核实」）。
 * 3. 不在 `cli.checked` 区间内（多半是升级到了没核实过的新版）：全部为假，节点
 *    照常能开能对话，只是按最保守的方式跑。
 * 4. 在区间内：取条目的 `verified`，再减去这一版的失败记录。
 */
export type EffectiveVerified = Readonly<Record<CatalogVerifiedBit, boolean>>;

/** 已装版本的事实：来自 `agent/probe.ts` 的缓存。 */
export interface InstalledFacts {
  /** 解析出来的 `major.minor.patch`；读不出来是 `null`。 */
  readonly version: string | null;
  /** 探测的结论；`failed` 与没有版本一样处理。 */
  readonly status?: "ok" | "failed";
}

/**
 * 一版 CLI 上记下的失败（`settings.agents.probes[<id>].degraded`）：只收紧，不
 * 放宽。版本变了记录作废。
 */
export interface CatalogDegraded {
  readonly version: string;
  readonly bits: readonly string[];
}

const NONE: EffectiveVerified = Object.freeze({
  load: false,
  mcp: false,
  modes: false,
  models: false,
  login: false,
  limits: false,
});

export function effectiveVerified(
  entry: CatalogAgent,
  installed: InstalledFacts | undefined,
  failures?: CatalogDegraded,
): EffectiveVerified {
  const version = installed?.version ?? null;
  if (version === null || installed?.status === "failed") return NONE;
  if (
    entry.cli.floor !== undefined &&
    compareVersions(version, entry.cli.floor) < 0
  ) {
    return NONE;
  }
  if (
    entry.cli.checked === undefined ||
    !versionInRange(version, entry.cli.checked)
  ) {
    return NONE;
  }
  const failed =
    failures !== undefined && failures.version === version ? failures.bits : [];
  const result = { ...NONE } as Record<CatalogVerifiedBit, boolean>;
  for (const bit of CATALOG_VERIFIED_BITS) {
    result[bit] = entry.verified[bit] && !failed.includes(bit);
  }
  return result;
}

/* ------------------------------ version range ----------------------------- */

const COMPARATOR = /^(>=|<=|>|<|=)?(\d+(?:\.\d+){0,2})$/;

/**
 * npm 区间写法的一个子集：空白分隔的比较器取交集（`>=0.73.0 <1.0.0`），`||`
 * 取并集；比较器是 `>=` `>` `<=` `<` `=` 或裸版本号。读不懂的写法一律答「不在
 * 区间内」——条目写错只会让这一家回落到最保守，不会放宽。
 */
export function versionInRange(version: string, range: string): boolean {
  const alternatives = range.split("||");
  return alternatives.some((alternative) => {
    const words = alternative.trim().split(/\s+/);
    if (words.length === 1 && words[0] === "") return false;
    return words.every((word) => {
      const match = COMPARATOR.exec(word);
      if (match === null) return false;
      const operator = match[1] ?? "=";
      const order = compareVersions(version, match[2] as string);
      switch (operator) {
        case ">=":
          return order >= 0;
        case ">":
          return order > 0;
        case "<=":
          return order <= 0;
        case "<":
          return order < 0;
        default:
          return order === 0;
      }
    });
  });
}

/** 写法是否合法（目录守卫用例用）：每个比较器都读得懂。 */
export function isVersionRange(range: string): boolean {
  return range.split("||").every((alternative) => {
    const words = alternative.trim().split(/\s+/);
    return words.length > 0 && words.every((w) => COMPARATOR.test(w));
  });
}
