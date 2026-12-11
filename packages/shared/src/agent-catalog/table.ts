import { CLINE_AGENT } from "./cline.js";
import { CURSOR_AGENT } from "./cursor.js";
import { DROID_AGENT } from "./droid.js";
import { GEMINI_AGENT } from "./gemini.js";
import { GOOSE_AGENT } from "./goose.js";
import { KILO_AGENT } from "./kilo.js";
import { KIMI_AGENT } from "./kimi.js";
import { QWEN_AGENT } from "./qwen.js";
import {
  CATALOG_AGENT_ID_PATTERN,
  type CatalogAgent,
  type CatalogAgentId,
} from "./types.js";

/**
 * 目录里的 Agent，一家一个文件，在这里登记（设计 §11.1）。
 */
export const AGENT_CATALOG: readonly CatalogAgent[] = [
  GEMINI_AGENT,
  QWEN_AGENT,
  CURSOR_AGENT,
  KIMI_AGENT,
  KILO_AGENT,
  CLINE_AGENT,
  DROID_AGENT,
  GOOSE_AGENT,
];

/** 写法对不对（`acp:` 加小写字母、数字、连字符）；不查表里有没有这一家。 */
export function isCatalogAgentId(value: unknown): value is CatalogAgentId {
  return typeof value === "string" && CATALOG_AGENT_ID_PATTERN.test(value);
}

/** 目录里这一家的条目；写法不对或表里没有答 `undefined`。 */
export function catalogAgent(id: string): CatalogAgent | undefined {
  return isCatalogAgentId(id)
    ? AGENT_CATALOG.find((entry) => entry.id === id)
    : undefined;
}
