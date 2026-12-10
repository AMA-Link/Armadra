import { describe, expect, it } from "vitest";
import { validAgentId } from "../agent/registry";
import {
  checkRendered,
  findCycle,
  parseDraft,
  renderPrompt,
  resolveParams,
} from "./draft";

/**
 * 草案校验（契约 §15.1）。与共享层 `workflowDraftSchema` 是同一套规则，
 * `packages/shared/test/api-workflows.test.ts` 用同样的样本钉住那一边。
 */

const RULES = { validAgentId };

function sample(): Record<string, unknown> {
  return {
    version: 1,
    title: "双人代码审查",
    params: [
      { name: "repo", type: "path" },
      { name: "scopeA", type: "string" },
    ],
    roles: [
      {
        id: "reviewerA",
        agentId: "claude",
        permissionMode: "plan",
        model: null,
        worktree: null,
      },
      { id: "reviewerB", agentId: "custom:reviewer" },
      { id: "lead", agentId: "codex", permissionMode: "default" },
    ],
    links: [{ from: "lead", to: "reviewerA" }],
    steps: [
      {
        id: "s1",
        kind: "prompt",
        role: "reviewerA",
        prompt: "审查 {{scopeA}}",
        after: [],
      },
      { id: "s2", kind: "prompt", role: "reviewerB", prompt: "审查 B" },
      {
        id: "s3",
        kind: "collect",
        role: "lead",
        from: ["s1", "s2"],
        prompt: "汇总",
        after: ["s1", "s2"],
      },
      { id: "s4", kind: "gate", label: "合并前人工确认", after: ["s3"] },
    ],
    source: { boardId: "b", nodeIds: ["n"], proposedBy: "ama", extra: 1 },
    unknown: "dropped",
  };
}

describe("parseDraft", () => {
  it("accepts the design's sample and fills the defaults", () => {
    const draft = parseDraft(sample(), RULES);
    expect(draft.title).toBe("双人代码审查");
    expect(draft.links).toEqual([
      { from: "lead", to: "reviewerA", role: "peer" },
    ]);
    expect(draft.steps[1]).toMatchObject({ after: [] });
    expect(draft).not.toHaveProperty("unknown");
    expect(draft.source).toEqual({
      boardId: "b",
      nodeIds: ["n"],
      proposedBy: "ama",
      sessionId: null,
    });
  });

  it("accepts the same draft as a JSON string", () => {
    expect(parseDraft(JSON.stringify(sample()), RULES).steps).toHaveLength(4);
  });

  it("refuses an agentId that is neither in the registry nor custom:", () => {
    const draft = sample();
    (draft.roles as Record<string, unknown>[])[0]!.agentId = "gpt-cli";
    expect(() => parseDraft(draft, RULES)).toThrow(/gpt-cli/);
    try {
      parseDraft(draft, RULES);
    } catch (error) {
      expect(error).toMatchObject({ status: 400, code: "invalid_draft" });
    }
  });

  it("refuses an after cycle and names it", () => {
    const draft = sample();
    const steps = draft.steps as Record<string, unknown>[];
    steps[0]!.after = ["s4"];
    expect(() => parseDraft(draft, RULES)).toThrow(/成环/);
  });

  it("refuses dangling references", () => {
    const unknownRole = sample();
    (unknownRole.steps as Record<string, unknown>[])[0]!.role = "ghost";
    expect(() => parseDraft(unknownRole, RULES)).toThrow(/ghost/);

    const unknownAfter = sample();
    (unknownAfter.steps as Record<string, unknown>[])[1]!.after = ["s9"];
    expect(() => parseDraft(unknownAfter, RULES)).toThrow(/s9/);

    const collectOutsideAfter = sample();
    (collectOutsideAfter.steps as Record<string, unknown>[])[2]!.after = ["s1"];
    expect(() => parseDraft(collectOutsideAfter, RULES)).toThrow(/after/);

    const selfLink = sample();
    selfLink.links = [{ from: "lead", to: "lead" }];
    expect(() => parseDraft(selfLink, RULES)).toThrow(/同一个角色/);
  });

  it("refuses bad shapes", () => {
    for (const mutate of [
      (draft: Record<string, unknown>) => {
        draft.version = 0;
      },
      (draft: Record<string, unknown>) => {
        draft.roles = [];
      },
      (draft: Record<string, unknown>) => {
        (draft.steps as Record<string, unknown>[])[0]!.kind = "loop";
      },
      (draft: Record<string, unknown>) => {
        (draft.roles as Record<string, unknown>[])[0]!.permissionMode = "yolo";
      },
      (draft: Record<string, unknown>) => {
        (draft.roles as Record<string, unknown>[])[1]!.id = "reviewerA";
      },
      (draft: Record<string, unknown>) => {
        (draft.steps as Record<string, unknown>[])[0]!.prompt = "x".repeat(
          2_001,
        );
      },
    ]) {
      const draft = sample();
      mutate(draft);
      expect(() => parseDraft(draft, RULES)).toThrow();
    }
    expect(() => parseDraft("{", RULES)).toThrow(/JSON/);
    expect(() => parseDraft([], RULES)).toThrow();
  });
});

describe("v2 fields", () => {
  const v2 = (): Record<string, unknown> => {
    const draft = sample();
    (draft.roles as Record<string, unknown>[])[0]!.tier = "strong";
    const collect = (draft.steps as Record<string, unknown>[])[2]!;
    collect.verify = { commands: ["pnpm test"], checklist: ["无遗漏"] };
    collect.maxRetries = 1;
    draft.description = "说明";
    draft.contract = {
      text: "共享约定",
      owns: { reviewerA: ["src/a/"], lead: [] },
    };
    return draft;
  };
  const refuse = (mutate: (draft: Record<string, unknown>) => void): void => {
    const draft = v2();
    mutate(draft);
    expect(() => parseDraft(draft, RULES)).toThrow(
      expect.objectContaining({ code: "invalid_draft" }),
    );
  };
  const collectOf = (draft: Record<string, unknown>): Record<string, unknown> =>
    (draft.steps as Record<string, unknown>[])[2]!;

  it("accepts a v2 draft and writes version 2 back, glob untouched", () => {
    const draft = parseDraft(v2(), RULES);
    expect(draft.version).toBe(2);
    expect(draft.roles[0]).toMatchObject({ tier: "strong" });
    expect(draft.steps[2]).toMatchObject({
      verify: { commands: ["pnpm test"], checklist: ["无遗漏"] },
      maxRetries: 1,
    });
    expect(draft.description).toBe("说明");
    expect(draft.contract).toEqual({
      text: "共享约定",
      owns: { reviewerA: ["src/a/"], lead: [] },
    });
  });

  it("reads any version >= 1 and always writes 2", () => {
    for (const version of [1, 2, 7]) {
      expect(parseDraft({ ...sample(), version }, RULES).version).toBe(2);
    }
  });

  it("does not write absent optional fields or defaults back", () => {
    const draft = parseDraft(sample(), RULES);
    for (const key of ["description", "contract"]) {
      expect(draft).not.toHaveProperty(key);
    }
    expect(draft.roles[0]).not.toHaveProperty("tier");
    expect(draft.steps[2]).not.toHaveProperty("verify");
    expect(draft.steps[2]).not.toHaveProperty("maxRetries");
    expect(draft.params[0]).not.toHaveProperty("default");
  });

  it("checks the tier", () => {
    refuse((draft) => {
      (draft.roles as Record<string, unknown>[])[0]!.tier = "ultra";
    });
    const draft = v2();
    (draft.roles as Record<string, unknown>[])[0]!.tier = null;
    expect(parseDraft(draft, RULES).roles[0]).not.toHaveProperty("tier");
  });

  it("checks verify and maxRetries", () => {
    refuse((draft) => {
      collectOf(draft).verify = {};
    });
    refuse((draft) => {
      collectOf(draft).verify = { commands: [], checklist: [] };
    });
    refuse((draft) => {
      collectOf(draft).verify = { commands: Array(5).fill("x") };
    });
    refuse((draft) => {
      collectOf(draft).verify = { commands: ["x".repeat(301)] };
    });
    refuse((draft) => {
      collectOf(draft).verify = { checklist: Array(17).fill("x") };
    });
    refuse((draft) => {
      collectOf(draft).verify = { checklist: ["x".repeat(301)] };
    });
    refuse((draft) => {
      collectOf(draft).maxRetries = 4;
    });
    refuse((draft) => {
      collectOf(draft).maxRetries = 1.5;
    });
    refuse((draft) => {
      delete collectOf(draft).verify;
    });
    const edge = v2();
    collectOf(edge).maxRetries = 0;
    expect(parseDraft(edge, RULES).steps[2]).toMatchObject({ maxRetries: 0 });
    const full = v2();
    collectOf(full).verify = {
      commands: Array(4).fill("x".repeat(300)),
      checklist: Array(16).fill("x".repeat(300)),
    };
    expect(() => parseDraft(full, RULES)).not.toThrow();
  });

  it("checks contract.text, owns keys and owns sizes", () => {
    refuse((draft) => {
      draft.contract = { text: "x".repeat(6_001) };
    });
    refuse((draft) => {
      draft.contract = { owns: { ghost: ["a"] } };
    });
    refuse((draft) => {
      draft.contract = { owns: { lead: "src/**" } };
    });
    refuse((draft) => {
      draft.contract = { owns: { lead: Array(17).fill("a") } };
    });
    refuse((draft) => {
      draft.contract = { owns: { lead: ["x".repeat(201)] } };
    });
    const draft = v2();
    draft.contract = {
      owns: { reviewerA: ["src/a/**"], reviewerB: ["lib/**/x.ts"] },
    };
    expect(() => parseDraft(draft, RULES)).not.toThrow();
  });

  it("checks owns glob syntax and cross-role overlap with ama's functions", () => {
    const owns = (value: Record<string, string[]>) => {
      const draft = v2();
      draft.contract = { owns: value };
      return () => parseDraft(draft, RULES);
    };
    expect(owns({ reviewerA: ["../outside"] })).toThrow(/不是合法的 glob/);
    expect(owns({ reviewerA: ["/abs"] })).toThrow(/reviewerA/);
    expect(
      owns({ reviewerA: ["src/a/**"], reviewerB: ["src/**/x.ts"] }),
    ).toThrow(
      "contract.owns 里 `reviewerA` 的 `src/a/**` 与 `reviewerB` 的 `src/**/x.ts` 可能指向同一个文件。",
    );
    // 同一角色自己的几条可以相交；不规整、不改写。
    const own = v2();
    own.contract = { owns: { reviewerA: ["src/", "src/**"] } };
    expect(parseDraft(own, RULES).contract?.owns).toEqual({
      reviewerA: ["src/", "src/**"],
    });
  });

  it("checks description length", () => {
    refuse((draft) => {
      draft.description = "x".repeat(4_001);
    });
    const draft = v2();
    draft.description = "x".repeat(4_000);
    expect(() => parseDraft(draft, RULES)).not.toThrow();
  });

  it("counts the 200 reserve only for collect and contracted prompt steps", () => {
    const plain = parseDraft(sample(), RULES);
    const long = { scopeA: "x".repeat(1_900), repo: "." };
    // 无约定的 prompt 步骤满额也行。
    expect(() =>
      checkRendered(plain, { scopeA: "x".repeat(1_990), repo: "." }),
    ).not.toThrow();
    const contracted = parseDraft(
      {
        ...sample(),
        contract: { owns: { reviewerA: ["src/"] } },
      },
      RULES,
    );
    // s1 属于 reviewerA（有 owns）：代入后 1_900 + 7 + 200 > 2000。
    expect(() => checkRendered(contracted, long)).toThrow(
      expect.objectContaining({ code: "prompt_too_long" }),
    );
    expect(() =>
      checkRendered(contracted, { scopeA: "x".repeat(1_790), repo: "." }),
    ).not.toThrow();
    const texted = parseDraft(
      { ...sample(), contract: { text: "约定" } },
      RULES,
    );
    expect(() => checkRendered(texted, long)).toThrow();
    // collect 总是留余量（按码点）。
    const collect = parseDraft(
      {
        ...sample(),
        steps: [
          {
            id: "c",
            kind: "collect",
            role: "lead",
            from: ["p"],
            prompt: "汇".repeat(1_801),
            after: ["p"],
          },
          { id: "p", kind: "prompt", role: "reviewerA", prompt: "x" },
        ],
      },
      RULES,
    );
    expect(() => checkRendered(collect, {})).toThrow();
  });
});

describe("findCycle", () => {
  it("returns the loop, or nothing", () => {
    expect(
      findCycle([
        { id: "a", after: ["c"] },
        { id: "b", after: ["a"] },
        { id: "c", after: ["b"] },
      ]),
    ).toEqual(["a", "c", "b", "a"]);
    expect(
      findCycle([
        { id: "a", after: [] },
        { id: "b", after: ["a"] },
      ]),
    ).toBeUndefined();
  });
});

describe("params", () => {
  it("fills defaults, refuses unknown and missing ones, and renders", () => {
    const draft = parseDraft(
      {
        ...sample(),
        params: [
          { name: "scopeA", type: "string" },
          { name: "repo", type: "path", default: "." },
        ],
      },
      RULES,
    );
    expect(resolveParams(draft, { scopeA: "src/x" })).toEqual({
      scopeA: "src/x",
      repo: ".",
    });
    expect(() => resolveParams(draft, {})).toThrow(
      expect.objectContaining({ code: "missing_param" }),
    );
    expect(() => resolveParams(draft, { scopeA: "a", other: "b" })).toThrow(
      /other/,
    );
    expect(renderPrompt("看 {{ scopeA }} 与 {{nope}}", { scopeA: "a" })).toBe(
      "看 a 与 {{nope}}",
    );
    expect(() =>
      checkRendered(draft, { scopeA: "x".repeat(1_999), repo: "." }),
    ).toThrow(expect.objectContaining({ code: "prompt_too_long" }));
  });
});

/* ------------------------- 步骤交付与汇合（契约 §142） ------------------------- */

function integrating(): Record<string, unknown> {
  return {
    version: 2,
    title: "并行实现",
    roles: [
      { id: "api", agentId: "claude", worktree: "auto" },
      { id: "ui", agentId: "claude", worktree: "auto" },
      { id: "lead", agentId: "claude" },
    ],
    steps: [
      { id: "a", kind: "prompt", role: "api", prompt: "做 API" },
      { id: "u", kind: "prompt", role: "ui", prompt: "做 UI" },
      {
        id: "c",
        kind: "collect",
        role: "lead",
        from: ["a", "u"],
        after: ["a", "u"],
        prompt: "汇总",
        integrate: { check: true },
      },
    ],
  };
}

function withStep(
  patch: (draft: Record<string, unknown>) => void,
): Record<string, unknown> {
  const draft = integrating();
  patch(draft);
  return draft;
}

type Loose = Record<string, unknown> & {
  steps: Record<string, unknown>[];
  roles: Record<string, unknown>[];
};

describe("step expect and collect.integrate", () => {
  it("accepts the integrating sample and defaults commit for sourced steps", async () => {
    const draft = parseDraft(integrating(), RULES);
    expect(draft.steps[2]).toMatchObject({ integrate: { check: true } });
    const { effectiveExpect, integratedSteps } = await import("./step-spec");
    const [a, u] = draft.steps;
    expect(effectiveExpect(draft, a as never)).toEqual({ commit: true });
    expect(effectiveExpect(draft, u as never)).toEqual({ commit: true });
    expect(integratedSteps(draft, draft.steps[2] as never)).toHaveLength(2);
  });

  it("keeps old drafts byte-identical: no expect or integrate written back", () => {
    const draft = parseDraft(sample(), RULES);
    for (const step of draft.steps) {
      expect(step).not.toHaveProperty("expect");
      expect(step).not.toHaveProperty("integrate");
    }
  });

  it("explicit expect null turns the default off", async () => {
    const draft = parseDraft(
      withStep((value) => {
        (value as Loose).steps[1] = {
          id: "u",
          kind: "prompt",
          role: "ui",
          prompt: "做 UI",
          expect: null,
        };
        (value as Loose).steps[2] = {
          ...(value as Loose).steps[2],
          from: ["a"],
          after: ["a", "u"],
        };
      }),
      RULES,
    );
    const { effectiveExpect } = await import("./step-spec");
    expect(draft.steps[1]).toMatchObject({ expect: null });
    expect(effectiveExpect(draft, draft.steps[1] as never)).toBeUndefined();
  });

  it("checks expect shape and limits", () => {
    const bad = (expectValue: unknown, fragment: string) => {
      const draft = integrating() as Loose;
      draft.steps[0] = { ...draft.steps[0], expect: expectValue };
      expect(() => parseDraft(draft, RULES), fragment).toThrow(fragment);
    };
    bad({}, "都是空的");
    bad({ commit: false, files: [], note: false }, "都是空的");
    bad({ commit: "yes" }, "布尔");
    bad({ files: ["/etc/passwd"] }, "相对路径");
    bad({ files: ["../x"] }, "相对路径");
    bad({ files: ["a\u0000b"] }, "相对路径");
    bad({ files: Array.from({ length: 17 }, (_, i) => `f${i}`) }, "最多 16");
    bad({ files: ["x".repeat(301)] }, "相对路径");
    const ok = integrating() as Loose;
    ok.steps[0] = {
      ...ok.steps[0],
      expect: { commit: true, files: ["a.md", "a.md"], note: true },
    };
    expect(parseDraft(ok, RULES).steps[0]).toMatchObject({
      expect: { commit: true, files: ["a.md"], note: true },
    });
  });

  it("checks integrate.into and requires one value per template", () => {
    const into = (value: unknown) => {
      const draft = integrating() as Loose;
      draft.steps[2] = {
        ...draft.steps[2],
        integrate: { into: value },
      };
      return draft;
    };
    for (const name of [
      "has space",
      "a..b",
      "/abs",
      "-dash",
      "a~b",
      "a:b",
      "a?b",
      "a[b",
      "a\\b",
      "x.lock",
      "x".repeat(201),
    ]) {
      expect(() => parseDraft(into(name), RULES), name).toThrow("分支名");
    }
    expect(
      parseDraft(into("armadra/wf-feature"), RULES).steps[2],
    ).toMatchObject({ integrate: { into: "armadra/wf-feature" } });
    const two = into("armadra/one") as Loose;
    two.steps.push({
      id: "c2",
      kind: "collect",
      role: "lead",
      from: ["c"],
      after: ["c"],
      prompt: "再汇总",
      integrate: { into: "armadra/two" },
    });
    expect(() => parseDraft(two, RULES)).toThrow("integrate.into 必须相同");
  });

  it("refuses an integrating collect without a committing source", () => {
    const draft = integrating() as Loose;
    draft.roles = draft.roles.map((role) => ({ ...role, worktree: null }));
    expect(() => parseDraft(draft, RULES)).toThrow("至少要有一个");
  });

  it("P1: names the fix when a merged role has no worktree", () => {
    const draft = integrating() as Loose;
    draft.steps[0] = {
      ...draft.steps[0],
      expect: { commit: true },
    };
    draft.roles[0] = { id: "api", agentId: "claude" };
    expect(() => parseDraft(draft, RULES)).toThrow('"worktree": "auto"');
  });

  it("refuses duplicate roles, shared worktrees and plan roles", () => {
    const dup = integrating() as Loose;
    dup.steps.splice(1, 0, {
      id: "a2",
      kind: "prompt",
      role: "api",
      prompt: "再做",
      after: ["a"],
      expect: { commit: true },
    });
    dup.steps[3] = {
      ...dup.steps[3],
      from: ["a", "a2", "u"],
      after: ["a", "a2", "u"],
    };
    expect(() => parseDraft(dup, RULES)).toThrow("不止一次");

    const shared = integrating() as Loose;
    shared.roles[0] = { id: "api", agentId: "claude", worktree: "w" };
    shared.roles[1] = { id: "ui", agentId: "claude", worktree: "w" };
    expect(() => parseDraft(shared, RULES)).toThrow("独占");

    const plan = integrating() as Loose;
    plan.steps[0] = { ...plan.steps[0], expect: { commit: true } };
    plan.roles[0] = {
      id: "api",
      agentId: "claude",
      worktree: "auto",
      permissionMode: "plan",
    };
    expect(() => parseDraft(plan, RULES)).toThrow("plan");
  });

  it("does not treat a read-only research step as merged", () => {
    const draft = integrating() as Loose;
    draft.roles.push({
      id: "scout",
      agentId: "claude",
      permissionMode: "plan",
    });
    draft.steps.unshift({
      id: "r",
      kind: "prompt",
      role: "scout",
      prompt: "调研",
    });
    draft.steps[3] = {
      ...draft.steps[3],
      from: ["r", "a", "u"],
      after: ["r", "a", "u"],
    };
    expect(parseDraft(draft, RULES).steps[3]).toMatchObject({
      from: ["r", "a", "u"],
    });
  });
});
