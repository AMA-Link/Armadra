/** 一次 `_meta`：顶层键是各家自己的命名空间。 */
export type AcpSessionMeta = Readonly<Record<string, unknown>>;

/**
 * 把一段系统提示追加文本放进 `_meta.<命名空间>.systemPrompt.append`，
 * 文本为空就什么都不放。agy 用它（`antigravity`）；别的 CLI 用别的键，自己写函数。
 */
export function systemPromptAppendMeta(
  namespace: string,
  text: string | undefined,
): AcpSessionMeta | undefined {
  if (text === undefined || text.trim() === "") return undefined;
  return { [namespace]: { systemPrompt: { append: text } } };
}
