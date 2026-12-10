import { type JsonObject, type JsonValue, isJsonObject } from "./local";

/**
 * `settings.collab.integrateChecks`（契约 §138.7）：`{ [工作区 id]: 命令 }`。汇合后
 * 的检查命令只取人写在这里的值，Agent 不能让 core 替它执行任意命令。每条命令一行、
 * 不超过 {@link MAX_CHECK_CHARS} 个字符；最多 {@link MAX_CHECK_ENTRIES} 个工作区。
 */
export const MAX_CHECK_CHARS = 300;
export const MAX_CHECK_ENTRIES = 64;

function validCommand(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.trim() !== "" &&
    value.length <= MAX_CHECK_CHARS &&
    // eslint-disable-next-line no-control-regex -- 命令是一行，控制字符一律不收
    !/[\u0000-\u001f\u007f]/.test(value)
  );
}

/** 设置文档里读出的检查命令表；不合格的条目当没写。 */
export function parseIntegrateChecks(
  document: JsonValue,
): Record<string, string> {
  if (!isJsonObject(document)) return {};
  const collab = document.collab;
  if (!isJsonObject(collab)) return {};
  const table = collab.integrateChecks;
  if (!isJsonObject(table)) return {};
  const out: Record<string, string> = {};
  for (const [workspaceId, command] of Object.entries(table)) {
    if (Object.keys(out).length >= MAX_CHECK_ENTRIES) break;
    if (validCommand(command)) out[workspaceId] = command.trim();
  }
  return out;
}

/** 规范化：丢掉不合格的条目；没有这个键的文件不长出它。 */
export function normalizeIntegrateChecks(collab: JsonObject): void {
  if (!("integrateChecks" in collab)) return;
  const kept = parseIntegrateChecks({ collab });
  if (Object.keys(kept).length === 0) delete collab.integrateChecks;
  else collab.integrateChecks = kept;
}
