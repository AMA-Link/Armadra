/**
 * 把「提供方拒了这一轮」的信号归成 `quota` / `rate_limited` / `auth`（Armadra#1123，
 * 契约 §134）。
 *
 * 九家 CLI 的信号形状各不相同，所以判据只在这一处：各家的归一化模块只把结构化字段
 * 与一行错误文本交进来，这里答「是哪一种」以及「可信到哪一档」。
 *
 *   * **state**：结构化字段（错误类别、HTTP 状态、JSON-RPC 错误码、错误名），或登记过
 *     且 `verified` 的文本特征。可以让节点进 `blocked` 并带原因。
 *   * **display**：只有没核实的文本特征。只在节点头显示「疑似」，不改状态、不进阶段、
 *     不写事件。认错的代价是把一个普通失败说成额度，所以宁可不定状态。
 *
 * 只读一行文本，只返回枚举：提供方的原文不进库、不进事件。
 */

import type { AgentBlockReason } from "@armadra/shared";

import { dialectFor } from "./dialects";
import type { LimitSignature } from "./dialects/types";

export type LimitLevel = "state" | "display";

export interface LimitInput {
  /** 内置 Agent 的 id（决定查哪一张方言表）；自定义条目传它借用的那一家。 */
  readonly agentId?: string | undefined;
  /** 提供方给的错误类别（Claude `StopFailure` 的 `error`、ama 的 `error_kind`）。 */
  readonly kind?: string | undefined;
  /** HTTP 状态（OpenCode 的 `data.statusCode`、ACP 的 `data.status`）。 */
  readonly status?: number | undefined;
  /** JSON-RPC 错误码（ACP）。 */
  readonly rpcCode?: number | undefined;
  /** 错误名（OpenCode 的 `error.name`）。 */
  readonly name?: string | undefined;
  /** 错误文本；只看第一行。 */
  readonly text?: string | undefined;
}

export interface LimitVerdict {
  readonly reason: AgentBlockReason;
  readonly level: LimitLevel;
  /** 命中的特征或字段，进日志与用例，不进库。 */
  readonly evidence: string;
}

/** ACP 规范的「需要认证」错误码（`acp_auth_required` 就是它）。 */
export const ACP_AUTH_REQUIRED_CODE = -32000;

/** 提供方错误类别里认得的值（小写化、`-` 当 `_`）。 */
const KIND_REASONS: Readonly<Record<string, AgentBlockReason>> = {
  quota: "quota",
  billing_error: "quota",
  insufficient_quota: "quota",
  usage_limit: "quota",
  rate_limit: "rate_limited",
  rate_limited: "rate_limited",
  rate_limit_error: "rate_limited",
  auth: "auth",
  authentication_failed: "auth",
  authentication_error: "auth",
  unauthorized: "auth",
};

/**
 * 通用词组（没有登记在某一家方言里的文本）。全部 `verified: false`：它们是从各家
 * 公开文档与常见报错措辞归纳的，没有对过一家的实物，只到展示级。
 */
const GENERIC_SIGNATURES: readonly LimitSignature[] = [
  {
    id: "generic.quota",
    pattern:
      /\b(?:quota|usage limit|credit balance|billing|insufficient (?:funds|credits?))\b/i,
    reason: "quota",
    verified: false,
    source: "通用措辞，未对任何一家的实物",
  },
  {
    id: "generic.rate-limited",
    pattern: /\b(?:rate[- ]?limit(?:ed)?|too many requests|overloaded|429)\b/i,
    reason: "rate_limited",
    verified: false,
    source: "通用措辞，未对任何一家的实物",
  },
  {
    id: "generic.auth",
    pattern:
      /\b(?:not logged in|unauthori[sz]ed|401|invalid api key|please run \/login|authentication (?:failed|required))\b/i,
    reason: "auth",
    verified: false,
    source: "通用措辞，未对任何一家的实物",
  },
];

/** 先限流再额度再认证之外的次序：额度词优先于 429（很多提供方的额度用尽也回 429）。 */
const TEXT_ORDER: readonly AgentBlockReason[] = [
  "quota",
  "auth",
  "rate_limited",
];

function firstLine(text: string | undefined): string {
  if (text === undefined) return "";
  const line = text.trim().split("\n", 1)[0] ?? "";
  return [...line].slice(0, 300).join("");
}

function normalizeKind(kind: string): string {
  return kind
    .trim()
    .toLowerCase()
    .replace(/[-\s]+/g, "_");
}

function textVerdict(
  agentId: string | undefined,
  text: string,
): LimitVerdict | undefined {
  if (text === "") return undefined;
  const own = agentId === undefined ? [] : (dialectFor(agentId)?.limits ?? []);
  const tables = [own, GENERIC_SIGNATURES];
  let display: LimitVerdict | undefined;
  for (const table of tables) {
    for (const reason of TEXT_ORDER) {
      for (const signature of table) {
        if (signature.reason !== reason || !signature.pattern.test(text)) {
          continue;
        }
        if (signature.verified) {
          return { reason, level: "state", evidence: signature.id };
        }
        display ??= { reason, level: "display", evidence: signature.id };
      }
    }
  }
  return display;
}

/**
 * 判一个信号。结构化字段先于文本；没有任何一条命中答 `undefined`（一个普通失败，
 * 不是额度问题）。
 */
export function classifyLimit(input: LimitInput): LimitVerdict | undefined {
  const text = firstLine(input.text);

  if (input.kind !== undefined) {
    const reason = KIND_REASONS[normalizeKind(input.kind)];
    if (reason !== undefined) {
      return {
        reason,
        level: "state",
        evidence: `kind:${normalizeKind(input.kind)}`,
      };
    }
  }
  if (input.rpcCode === ACP_AUTH_REQUIRED_CODE) {
    return { reason: "auth", level: "state", evidence: "rpc:-32000" };
  }
  if (input.status !== undefined) {
    if (input.status === 402) {
      return { reason: "quota", level: "state", evidence: "status:402" };
    }
    if (input.status === 401) {
      return { reason: "auth", level: "state", evidence: "status:401" };
    }
    if (input.status === 429) {
      // 额度用尽也常回 429：文本里有额度词就是额度，否则是限流。
      const reason =
        textVerdict(input.agentId, text)?.reason === "quota"
          ? "quota"
          : "rate_limited";
      return { reason, level: "state", evidence: "status:429" };
    }
  }
  if (
    input.name !== undefined &&
    /AuthError|AuthenticationError|AuthFailed|Unauthorized/i.test(input.name)
  ) {
    return { reason: "auth", level: "state", evidence: `name:${input.name}` };
  }
  return textVerdict(input.agentId, text);
}
