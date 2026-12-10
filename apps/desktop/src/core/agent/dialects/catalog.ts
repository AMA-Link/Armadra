import { type CatalogAgent, catalogAgent } from "@armadra/shared";
import type { AgentDialect } from "./types";

/**
 * 目录家的方言（设计 §2.2）：由条目派生，没有手写的文件。目录家只说 ACP，所以没有
 * 状态源、没有画面特征、没有 hook 能力，终端里没有可以盲发的答复键；错误文本特征
 * 取条目的（`verified: false` 的只到展示级，与内置同一条规矩）。
 *
 * 适配器行（`acp`）由 `acp/adapters.ts` 在 A2 批按条目与生效的 `verified` 位现造，
 * 不放在方言里——它依赖探测缓存，方言是纯数据。
 */
export function catalogDialect(entry: CatalogAgent): AgentDialect {
  return {
    id: entry.id,
    approvalKeys: { allow: "", deny: "" },
    capabilities: { hooks: false, subagent: false },
    ...(entry.limits === undefined ? {} : { limits: entry.limits }),
  };
}

/** 一个 `acp:` id 的方言；表里没有这一家答 `undefined`。 */
export function catalogDialectFor(agentId: string): AgentDialect | undefined {
  const entry = catalogAgent(agentId);
  return entry === undefined ? undefined : catalogDialect(entry);
}
