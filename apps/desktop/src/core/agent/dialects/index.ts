import { AGY_DIALECT } from "./agy";
import { AMA_DIALECT } from "./ama";
import { CLAUDE_DIALECT } from "./claude";
import { catalogDialectFor } from "./catalog";
import { CODEX_DIALECT } from "./codex";
import { COPILOT_DIALECT } from "./copilot";
import { GROK_DIALECT } from "./grok";
import { OMP_DIALECT } from "./omp";
import { OPENCODE_DIALECT } from "./opencode";
import { PI_DIALECT } from "./pi";
import type { AgentDialect } from "./types";

export type {
  AgentDialect,
  DialogSignature,
  GatePolicy,
  LimitSignature,
  PromptSignature,
  ScreenSignatures,
  SignatureOrigin,
} from "./types";

/**
 * 方言注册表。顺序即各派生表（ACP 适配器、hook 能力列表）的顺序；新增一家 Agent
 * 在这里加一行、在 `agent/dialects/` 加一个文件。
 */
export const DIALECTS: readonly AgentDialect[] = [
  CLAUDE_DIALECT,
  CODEX_DIALECT,
  OPENCODE_DIALECT,
  PI_DIALECT,
  OMP_DIALECT,
  COPILOT_DIALECT,
  AMA_DIALECT,
  AGY_DIALECT,
  GROK_DIALECT,
];

const BY_ID: ReadonlyMap<string, AgentDialect> = new Map(
  DIALECTS.map((dialect) => [dialect.id, dialect]),
);

/**
 * 内置 Agent 的方言，其次是目录家（`acp:*`，由条目派生，不进 `DIALECTS`——那张表的
 * 顺序被派生表与用例引用）；未知 id（含 `custom:*` 本身）答 `undefined`。
 */
export function dialectFor(baseAgentId: string): AgentDialect | undefined {
  return BY_ID.get(baseAgentId) ?? catalogDialectFor(baseAgentId);
}

/**
 * 任意 Agent id 的方言：`custom:*` 先经 `baseOf` 解到它借用的内置 CLI（与各处
 * `baseAgent(settings, id)` 同一条规则），再查表。
 */
export function dialectOf(
  agentId: string,
  baseOf: (agentId: string) => string = (id) => id,
): AgentDialect | undefined {
  return dialectFor(baseOf(agentId));
}
