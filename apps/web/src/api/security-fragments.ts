import type { OAuthResult } from "@armadra/shared";

const RESET_FRAGMENT = /^#reset=([A-Za-z0-9._~-]+)$/;

/** 地址栏里有没有一条待用的重置链接（不取走）。 */
export function hasPasswordResetFragment(): boolean {
  return RESET_FRAGMENT.test(globalThis.location?.hash ?? "");
}

/** 取走地址栏里的重置令牌并把片段抹掉，免得它留在历史与分享出去的链接里。 */
export function takePasswordResetToken(): string {
  const location = globalThis.location;
  const found = RESET_FRAGMENT.exec(location?.hash ?? "");
  if (!found) return "";
  try {
    globalThis.history?.replaceState(
      null,
      "",
      `${location.pathname}${location.search}`,
    );
  } catch {
    /* 抹不掉地址栏不该让重置失败。 */
  }
  return found[1] as string;
}

/** 回调跳回来带的片段（契约 §18.5）。 */
export interface OAuthOutcome {
  readonly result: OAuthResult;
  /** `error` 时的拒绝码。 */
  readonly code: string;
  /** `mfa` 时接 `mfa/verify` 的中间票。 */
  readonly challengeId: string;
}

const OAUTH_RESULT_SET: ReadonlySet<string> = new Set([
  "signedIn",
  "signedUp",
  "bound",
  "mfa",
  "error",
]);

export function parseOAuthFragment(hash: string): OAuthOutcome | null {
  if (!hash.startsWith("#oauth=")) return null;
  const fields = new URLSearchParams(hash.slice(1));
  const result = fields.get("oauth") ?? "";
  if (!OAUTH_RESULT_SET.has(result)) return null;
  return {
    result: result as OAuthResult,
    code: fields.get("code") ?? "",
    challengeId: fields.get("challengeId") ?? "",
  };
}

/** 地址栏里有没有 OAuth 回调的片段（不取走）。 */
export function hasOAuthFragment(): boolean {
  return parseOAuthFragment(globalThis.location?.hash ?? "") !== null;
}

/** 取走片段并从地址栏抹掉：中间票不该留在历史与分享出去的链接里。 */
export function takeOAuthFragment(): OAuthOutcome | null {
  const location = globalThis.location;
  const found = parseOAuthFragment(location?.hash ?? "");
  if (!found) return null;
  try {
    globalThis.history?.replaceState(
      null,
      "",
      `${location.pathname}${location.search}`,
    );
  } catch {
    /* 抹不掉地址栏不该让登录失败。 */
  }
  return found;
}
