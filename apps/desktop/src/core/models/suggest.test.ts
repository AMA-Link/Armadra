import { describe, expect, it } from "vitest";

import { suggestionLine, type ModelSuggestion } from "./suggest";

const base: ModelSuggestion = {
  nodeId: "n1",
  agentId: "claude",
  driver: "terminal",
  current: "opus",
  models: [
    { id: "sonnet", label: "Sonnet", source: "builtin" },
    { id: "haiku", label: "Haiku", source: "builtin" },
  ],
  others: [
    { agent: "codex", label: "Codex", login: "ok", verifiedLogin: true },
    {
      agent: "gemini",
      label: "Gemini",
      login: "unknown",
      verifiedLogin: false,
    },
  ],
};

describe("suggestionLine", () => {
  it("lists models, other CLIs with unverified logins, and the command", () => {
    const line = suggestionLine("Atlas", base);
    expect(line).toContain("「Atlas」可换：sonnet、haiku");
    expect(line).toContain("其他 CLI：codex、gemini（未核实登录）");
    expect(line).toContain("canvas model --to n1 --model <模型>");
  });

  it("is empty when there is nothing to suggest and omits the command without models", () => {
    expect(suggestionLine("A", { ...base, models: [], others: [] })).toBe("");
    const line = suggestionLine("A", { ...base, models: [] });
    expect(line).toContain("其他 CLI");
    expect(line).not.toContain("canvas model");
  });
});
