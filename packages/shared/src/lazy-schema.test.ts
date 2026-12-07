import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { LAZY_UNMATERIALIZED, lazySchema } from "./lazy-schema.js";

describe("lazySchema", () => {
  it("defers factory evaluation until first property access and caches the instance", () => {
    const factory = vi.fn(() =>
      z.object({
        id: z.string().min(1),
        count: z.number().int().default(0),
      }),
    );

    const schema = lazySchema(factory);
    expect(LAZY_UNMATERIALIZED in schema).toBe(true);
    expect(factory).not.toHaveBeenCalled();

    expect(schema.parse({ id: "abc" })).toEqual({ id: "abc", count: 0 });
    expect(LAZY_UNMATERIALIZED in schema).toBe(false);
    expect(factory).toHaveBeenCalledTimes(1);

    expect(schema.safeParse({ id: "" }).success).toBe(false);
    expect(Object.keys(schema.shape)).toEqual(["id", "count"]);
    expect(schema instanceof z.ZodType).toBe(true);
    expect(schema instanceof z.ZodObject).toBe(true);
    expect(factory).toHaveBeenCalledTimes(1);
  });

  it("supports Standard Schema (~standard), composition, discriminatedUnion, recursion, and toJSONSchema", () => {
    const inner = lazySchema(() =>
      z.object({
        tag: z.string(),
      }),
    );
    const extended = lazySchema(() =>
      inner.extend({
        extra: z.boolean().optional(),
      }),
    );
    const union = lazySchema(() =>
      z.discriminatedUnion("type", [
        z.object({ type: z.literal("a"), item: inner }),
        z.object({ type: z.literal("b"), item: extended }),
      ]),
    );

    const standard = union["~standard"];
    expect(standard.vendor).toBe("zod");
    expect(
      standard.validate({ type: "b", item: { tag: "x", extra: true } }),
    ).toEqual({
      value: { type: "b", item: { tag: "x", extra: true } },
    });

    const lazyJson = z.toJSONSchema(union);
    const eagerInner = z.object({ tag: z.string() });
    const eagerUnion = z.discriminatedUnion("type", [
      z.object({ type: z.literal("a"), item: eagerInner }),
      z.object({
        type: z.literal("b"),
        item: eagerInner.extend({ extra: z.boolean().optional() }),
      }),
    ]);
    expect(lazyJson).toEqual(z.toJSONSchema(eagerUnion));
  });

  it("supports recursive schemas via z.lazy without eager materialization", () => {
    type Tree = { name: string; children?: Tree[] };
    const factory = vi.fn((): z.ZodType<Tree> =>
      z.lazy(() =>
        z.object({
          name: z.string(),
          children: z.array(treeSchema).optional(),
        }),
      ),
    );
    const treeSchema: z.ZodType<Tree> = lazySchema(factory);
    expect(factory).not.toHaveBeenCalled();
    expect(
      treeSchema.parse({ name: "root", children: [{ name: "leaf" }] }),
    ).toEqual({ name: "root", children: [{ name: "leaf" }] });
    expect(factory).toHaveBeenCalledTimes(1);
  });

  it("keeps @armadra/shared schemas unmaterialized on module import", async () => {
    const shared = await import("./index.js");
    const seen = new Set<unknown>();
    let lazyProxies = 0;
    let eagerZod = 0;

    const walk = (value: unknown): void => {
      if (
        value === null ||
        value === undefined ||
        (typeof value !== "object" && typeof value !== "function")
      ) {
        return;
      }
      if (seen.has(value)) return;
      seen.add(value);
      if (LAZY_UNMATERIALIZED in value) {
        lazyProxies += 1;
        return;
      }
      if ("_zod" in value) {
        eagerZod += 1;
        return;
      }
      if ("~orpc" in value) {
        walk((value as { "~orpc": unknown })["~orpc"]);
        return;
      }
      if (Array.isArray(value)) {
        for (const item of value) walk(item);
        return;
      }
      for (const key of Object.keys(value)) {
        walk((value as Record<string, unknown>)[key]);
      }
    };

    walk(shared);
    expect(lazyProxies).toBeGreaterThan(1000);
    // Only direct passthrough schemas from `@armadra/platform-protocol` (~20) may be eager.
    expect(eagerZod).toBeLessThanOrEqual(25);
  });
});
