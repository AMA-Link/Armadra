import { describe, expect, it } from "vitest";
import {
  MAX_CATALOG_ENABLED,
  liveAgentSettings,
  parseCatalogEnabled,
  parseDisabledAgents,
} from "./custom-agents";
import { normalize } from "./schema";

/** `agents.catalog.enabled`（契约 §143.3）：人打开的 `preview` 目录条目。 */

describe("agents.catalog.enabled", () => {
  it("is read live from the document and defaults to nothing enabled", () => {
    let document: Record<string, unknown> = {};
    const live = liveAgentSettings(() => document as never);
    expect(live.catalogEnabled()).toEqual([]);
    document = { agents: { catalog: { enabled: ["acp:cursor"] } } };
    expect(live.catalogEnabled()).toEqual(["acp:cursor"]);
  });

  it("keeps only acp: spellings, once each, and ignores anything else", () => {
    expect(
      parseCatalogEnabled({
        agents: {
          catalog: {
            enabled: [
              "acp:a",
              "acp:a",
              "claude",
              "custom:x",
              3,
              null,
              "acp:B",
              "acp:b-1",
            ],
          },
        },
      } as never),
    ).toEqual(["acp:a", "acp:b-1"]);
    expect(parseCatalogEnabled({ agents: { catalog: "x" } } as never)).toEqual(
      [],
    );
    expect(
      parseCatalogEnabled({
        agents: { catalog: { enabled: "acp:a" } },
      } as never),
    ).toEqual([]);
  });

  it("caps the list", () => {
    const enabled = Array.from(
      { length: MAX_CATALOG_ENABLED + 5 },
      (_, n) => `acp:a${n}`,
    );
    expect(
      parseCatalogEnabled({ agents: { catalog: { enabled } } } as never),
    ).toHaveLength(MAX_CATALOG_ENABLED);
  });

  it("is cleaned on load and the section disappears when nothing survives", () => {
    expect(
      (
        normalize({
          agents: { catalog: { enabled: ["acp:a", "bogus"], junk: 1 } },
        }) as never as {
          agents: { catalog: unknown };
        }
      ).agents.catalog,
    ).toEqual({ enabled: ["acp:a"] });
    const emptied = normalize({
      agents: { catalog: { enabled: ["bogus"] } },
    }) as never as {
      agents: Record<string, unknown>;
    };
    expect("catalog" in emptied.agents).toBe(false);
  });

  it("does not grow a section a settings file never had", () => {
    expect(normalize({}).agents).toBeUndefined();
    expect(normalize({ agents: { custom: [] } }).agents).not.toHaveProperty(
      "catalog",
    );
  });

  it("lets a catalog id sit in agents.disabled", () => {
    expect(
      parseDisabledAgents({
        agents: { disabled: ["acp:cursor", "claude", "gemini"] },
      } as never),
    ).toEqual(["acp:cursor", "claude"]);
  });
});
