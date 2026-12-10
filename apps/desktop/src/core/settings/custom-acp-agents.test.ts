import { describe, expect, it } from "vitest";

import {
  customAgentToJson,
  parseCustomAgents,
  sanitizeCustomAgent,
} from "./custom-agents";
import { normalize } from "./schema";

/** `kind: "acp"` 的自定义条目（契约 §145.7）：清洗、回写与老条目不受影响。 */

const acp = {
  id: "custom:fx",
  label: "Fixture",
  launchCmd: "/opt/fx/bin/fx",
  args: ["--acp"],
  kind: "acp",
  acp: { mcp: true, load: false },
};

describe("kind: acp entries", () => {
  it("keeps program, args, env and the two declared bits; no base agent", () => {
    const entry = sanitizeCustomAgent({
      ...acp,
      baseAgent: "claude",
      disabledCapabilities: ["resume"],
      promptMode: "argv",
      env: { FX_KEY: "v", ARMADRA_X: "no", lower: "no" },
    } as never);
    expect(entry).toMatchObject({
      id: "custom:fx",
      kind: "acp",
      launchCmd: "/opt/fx/bin/fx",
      args: ["--acp"],
      env: { FX_KEY: "v" },
      acp: { mcp: true, load: false },
      // 不借内置家：内存里的 base 就是 id 自己，没有可继承与可关的能力。
      baseAgent: "custom:fx",
      disabledCapabilities: [],
    });
    expect(entry?.promptMode).toBeUndefined();
  });

  it("defaults both bits to false", () => {
    expect(
      sanitizeCustomAgent({ ...acp, acp: undefined } as never)?.acp,
    ).toEqual({ mcp: false, load: false });
    expect(
      sanitizeCustomAgent({ ...acp, acp: { mcp: "yes", load: 1 } } as never)
        ?.acp,
    ).toEqual({ mcp: false, load: false });
  });

  it.each(["fx; rm -rf /", "fx | tee", "fx && x", "$(fx)", "`fx`", "fx > y"])(
    "drops an entry whose command is a shell line: %s",
    (launchCmd) => {
      expect(
        sanitizeCustomAgent({ ...acp, launchCmd } as never),
      ).toBeUndefined();
    },
  );

  it("writes no baseAgent and round-trips through normalize", () => {
    const entry = sanitizeCustomAgent(acp as never)!;
    const json = customAgentToJson(entry);
    expect(json).toEqual({
      id: "custom:fx",
      label: "Fixture",
      color: "#a78bfa",
      launchCmd: "/opt/fx/bin/fx",
      args: ["--acp"],
      kind: "acp",
      acp: { mcp: true, load: false },
    });
    const document = { agents: { custom: [acp] } };
    const once = normalize(document as never) as typeof document;
    const twice = normalize(structuredClone(once) as never);
    expect(twice).toEqual(once);
    expect(parseCustomAgents(once as never)[0]).toMatchObject({
      kind: "acp",
      acp: { mcp: true, load: false },
    });
  });
});

describe("entries without a kind", () => {
  const old = {
    id: "custom:old",
    label: "Old",
    launchCmd: "claude-wrapper",
    args: ["-x"],
    baseAgent: "codex",
    disabledCapabilities: ["resume"],
    promptMode: "argv",
  };

  it("keep today's shape and serialisation byte for byte", () => {
    const entry = sanitizeCustomAgent(old as never)!;
    expect(entry.kind).toBeUndefined();
    expect(entry.acp).toBeUndefined();
    expect(entry.baseAgent).toBe("codex");
    expect(customAgentToJson(entry)).toEqual({
      id: "custom:old",
      label: "Old",
      color: "#a78bfa",
      launchCmd: "claude-wrapper",
      args: ["-x"],
      baseAgent: "codex",
      disabledCapabilities: ["resume"],
      promptMode: "argv",
    });
  });

  it("still accept a command line with shell characters (the terminal path)", () => {
    expect(
      sanitizeCustomAgent({ ...old, launchCmd: "a;b" } as never),
    ).toBeDefined();
  });

  it("an unknown kind is read as the old shape", () => {
    expect(
      sanitizeCustomAgent({ ...old, kind: "weird" } as never)?.kind,
    ).toBeUndefined();
  });
});
