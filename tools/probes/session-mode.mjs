// 会话模式总开关（Armadra#1208）在探针里的读法：与产品同一个常量
// `SESSION_MODE_ENABLED`（packages/shared/src/feature-flags.ts），直接读源码，
// 不依赖是否已 `pnpm libs:build`。关着时依赖会话页或 ACP 视图的场景由探针
// 记 skipped 并写这里的原因；打开开关后它们自动恢复。
import { readFileSync } from "node:fs";

const SOURCE = new URL(
  "../../packages/shared/src/feature-flags.ts",
  import.meta.url,
);

export function sessionModeEnabled() {
  const match = readFileSync(SOURCE, "utf8").match(
    /export const SESSION_MODE_ENABLED\s*(?::\s*boolean)?\s*=\s*(true|false)\b/,
  );
  if (match === null)
    throw new Error(
      "读不出 SESSION_MODE_ENABLED（feature-flags.ts 的写法变了？）",
    );
  return match[1] === "true";
}

export const SESSION_MODE_OFF_REASON =
  "会话模式关着（packages/shared/src/feature-flags.ts 的 SESSION_MODE_ENABLED = false）：会话页与 ACP 会话视图不可达，这条场景依赖它";
