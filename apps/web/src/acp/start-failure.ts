/**
 * 会话起不来时页面说什么（契约 §14.1 的起会话错误码）。
 *
 * 码来自 core 的 `RuntimeRequestError.code`；每个码一句话，认不出的码一律落到
 * 通用的「会话没有启动」。映射只写在这一个函数里，页面与测试都问它。
 */

import {
  acpAuthRequiredDetailsSchema,
  acpCliOutdatedDetailsSchema,
  type AcpAuthMethodInfo,
} from "@armadra/shared";

import { RuntimeRequestError } from "@/api/request";
import type { Translate } from "@/app/preferences-store";

const START_FAILURE_KEYS: Readonly<Record<string, string>> = {
  acp_auth_required: "acp.error.authRequired",
  acp_not_installed: "acp.error.notInstalled",
  acp_mode_unavailable: "acp.error.modeUnavailable",
  acp_mode_unsupported: "acp.error.modeUnavailable",
  acp_protocol_version: "acp.error.protocolVersion",
  // 目录 Agent（契约 §145.6）。
  acp_protocol_unsupported: "acp.error.protocolUnsupported",
  acp_node_outdated: "acp.error.nodeOutdated",
  acp_cli_outdated: "acp.error.cliOutdated",
  acp_cwd_missing: "acp.error.cwdMissing",
  // ama 的 pi 桥在 `session/new` 里答的三种原因。
  pi_outdated: "acp.error.piOutdated",
  pi_missing: "acp.error.piMissing",
  pi_no_model: "acp.error.piNoModel",
  acp_session_timeout: "acp.error.timeout",
};

/** 起会话失败的码 → 界面文案的键；`null`/未知码 = 通用文案。 */
export function startFailureKey(code: string | null | undefined): string {
  if (code === null || code === undefined) return "acp.error.start";
  return START_FAILURE_KEYS[code] ?? "acp.error.start";
}

/**
 * `acp_auth_required` 带出的登录方式（错误体的 `details.authMethods`）。只留 core
 * 跑得了的（`supported` 为真）：旧 core 或旧客户端不给 `supported`，此时没有
 * 可点的方法，页面只说「请先在终端里用该 CLI 登录」。
 */
export function authMethodsOf(error: unknown): AcpAuthMethodInfo[] {
  if (
    !(error instanceof RuntimeRequestError) ||
    error.code !== "acp_auth_required"
  ) {
    return [];
  }
  const details = (error.body as { details?: unknown } | null | undefined)
    ?.details;
  const parsed = acpAuthRequiredDetailsSchema.safeParse(details);
  return parsed.success
    ? parsed.data.authMethods.filter((method) => method.supported === true)
    : [];
}

/** 附在原因下面的原话最多留多少字。 */
const NOTE_CHARS = 300;

/**
 * 标题之外的具体原因（#710）：
 *   * `acp_cli_outdated`：已装版本、最低版本与应装的包；
 *   * 通用文案的那些码（`acp_session_failed` 一类）：core 转述的 Agent 原话，
 *     免得只剩「会话没有启动」。
 *   * `pi_outdated`：同上（桥带的 `details` 与 `acp_cli_outdated` 同形）；
 *   * `pi_missing`：应装的包；
 *   * `acp_cwd_missing`：不存在的那个目录（#984）。
 * 有专门一句的码本身就说清了，不再附；没有可说的答 `null`。
 */
export function startFailureNote(error: unknown, t: Translate): string | null {
  if (!(error instanceof RuntimeRequestError)) return null;
  if (error.code === "acp_cwd_missing") {
    const details = (error.body as { details?: unknown } | null | undefined)
      ?.details;
    const cwd = (details as { cwd?: unknown } | null | undefined)?.cwd;
    return typeof cwd === "string" && cwd !== "" ? cwd : null;
  }
  if (error.code === "acp_node_outdated") {
    const details = (error.body as { details?: unknown } | null | undefined)
      ?.details as { installed?: unknown; required?: unknown } | undefined;
    return typeof details?.installed === "string" &&
      typeof details.required === "string"
      ? t("acp.error.nodeOutdatedNeed", {
          installed: details.installed,
          required: details.required,
        })
      : null;
  }
  if (error.code === "pi_missing") {
    const details = (error.body as { details?: unknown } | null | undefined)
      ?.details;
    const name = (details as { package?: unknown } | null | undefined)?.package;
    return typeof name === "string" && name !== "" ? name : null;
  }
  if (error.code === "acp_cli_outdated" || error.code === "pi_outdated") {
    const details = (error.body as { details?: unknown } | null | undefined)
      ?.details;
    const parsed = acpCliOutdatedDetailsSchema.safeParse(details);
    if (!parsed.success) return null;
    const { installed, minimum } = parsed.data;
    // 有 npm 包的指向包；没有包的 CLI（如 agy）给它自己的升级命令。
    if (parsed.data.package !== undefined) {
      return t("acp.error.cliOutdatedNeed", {
        installed,
        minimum,
        package: parsed.data.package,
      });
    }
    return parsed.data.updateCommand === undefined
      ? null
      : t("acp.error.cliOutdatedUpdate", {
          installed,
          minimum,
          command: parsed.data.updateCommand,
        });
  }
  if (startFailureKey(error.code) !== "acp.error.start") return null;
  const said = error.coreMessage.trim();
  return said === "" ? null : said.slice(0, NOTE_CHARS);
}
