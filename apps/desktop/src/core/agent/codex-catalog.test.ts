import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  type CatalogEntry,
  FAILED_TTL_MS,
  INFO_TTL_MS,
  buildEntry,
  catalogFile,
  configuredModels,
  fetchModelFacts,
  parseModelFacts,
  pickTemplate,
  prepareCodexCatalog,
  settleCodexCatalog,
} from "./codex-catalog";

const ASTRA_FACTS = {
  id: "gpt-6.3-astra",
  object: "model",
  owned_by: "openai",
  limits: { context: 1050000, input: 922000, output: 128000 },
  modalities: { input: ["text", "image", "audio"], output: ["text"] },
  reasoning: {
    supported: true,
    efforts: ["low", "medium", "high", "xhigh", "max"],
  },
};

function entry(
  slug: string,
  extra: Record<string, unknown> = {},
): CatalogEntry {
  return {
    slug,
    display_name: slug,
    visibility: "list",
    default_reasoning_level: "low",
    supported_reasoning_levels: [
      { effort: "low", description: "Fast" },
      { effort: "medium", description: "Balanced" },
      { effort: "high", description: "Deep" },
    ],
    context_window: 272000,
    max_context_window: 872000,
    auto_compact_token_limit: 200000,
    input_modalities: ["text"],
    base_instructions: "keep me",
    ...extra,
  };
}

const BASE = [
  entry("gpt-6.2-sol"),
  entry("gpt-6.2-astra"),
  entry("gpt-6-astra"),
  entry("gpt-5.5"),
];

function response(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status });
}

describe("parseModelFacts", () => {
  it("takes the input window, the efforts and the modalities", () => {
    expect(parseModelFacts(ASTRA_FACTS, "gpt-6.3-astra")).toEqual({
      id: "gpt-6.3-astra",
      window: 922000,
      output: 128000,
      inputModalities: ["text", "image", "audio"],
      reasoning: true,
      efforts: ["low", "medium", "high", "xhigh", "max"],
    });
  });

  it("falls back to the context window and refuses a different id", () => {
    const body = { ...ASTRA_FACTS, limits: { context: 400000 } };
    expect(parseModelFacts(body, "gpt-6.3-astra")?.window).toBe(400000);
    expect(parseModelFacts(ASTRA_FACTS, "other")).toBeUndefined();
    expect(parseModelFacts({ id: "x", limits: {} }, "x")).toBeUndefined();
  });
});

describe("fetchModelFacts", () => {
  it("asks modelinfo.dev for exactly one model, without following redirects", async () => {
    const fetcher = vi.fn(async () => response(200, ASTRA_FACTS));
    const result = await fetchModelFacts("gpt-6.3-astra", fetcher);
    expect(result.kind).toBe("found");
    const [url, init] = fetcher.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(url).toBe("https://modelinfo.dev/v1/models/gpt-6.3-astra");
    expect(init.redirect).toBe("error");
  });

  it("answers missing for 404 and failed for the rest, never throwing", async () => {
    expect(
      (await fetchModelFacts("a-b", async () => response(404, {}))).kind,
    ).toBe("missing");
    expect(
      (await fetchModelFacts("a-b", async () => response(503, {}))).kind,
    ).toBe("failed");
    expect(
      (
        await fetchModelFacts("a-b", async () => {
          throw new Error("offline");
        })
      ).kind,
    ).toBe("failed");
    expect((await fetchModelFacts("../etc", vi.fn())).kind).toBe("missing");
  });
});

describe("pickTemplate", () => {
  it("takes the nearest earlier version of the same series", () => {
    expect(pickTemplate(BASE, "gpt-6.3-astra")?.slug).toBe("gpt-6.2-astra");
    expect(pickTemplate(BASE, "gpt-6.2-astra")?.slug).toBe("gpt-6.2-astra");
  });

  it("takes the closest version when every one of the series is newer", () => {
    expect(pickTemplate(BASE, "gpt-5-astra")?.slug).toBe("gpt-6-astra");
  });

  it("falls back to the first listed entry when no series matches", () => {
    expect(pickTemplate(BASE, "mystery")?.slug).toBe("gpt-6.2-sol");
    expect(pickTemplate([], "gpt-6.3-astra")).toBeUndefined();
  });
});

describe("buildEntry", () => {
  const facts = parseModelFacts(ASTRA_FACTS, "gpt-6.3-astra");

  it("overrides identity, windows, levels and modalities, and keeps the rest", () => {
    const built = buildEntry(entry("gpt-6.2-astra"), facts!, BASE);
    expect(built.slug).toBe("gpt-6.3-astra");
    expect(built.display_name).toBe("GPT-6.3-Astra");
    expect(built.max_context_window).toBe(922000);
    // 272000 / 872000 of 922000, rounded to thousands.
    expect(built.context_window).toBe(288000);
    expect(built.auto_compact_token_limit).toBe(
      Math.round(((200000 / 272000) * 288000) / 1000) * 1000,
    );
    expect(built.supported_reasoning_levels).toEqual([
      { effort: "low", description: "Fast" },
      { effort: "medium", description: "Balanced" },
      { effort: "high", description: "Deep" },
      { effort: "xhigh", description: "Reasoning effort: xhigh" },
      { effort: "max", description: "Reasoning effort: max" },
    ]);
    expect(built.default_reasoning_level).toBe("low");
    expect(built.input_modalities).toEqual(["text", "image", "audio"]);
    expect(built.base_instructions).toBe("keep me");
  });

  it("leaves the template untouched", () => {
    const template = entry("gpt-6.2-astra");
    buildEntry(template, facts!, BASE);
    expect(template.slug).toBe("gpt-6.2-astra");
    expect(template.max_context_window).toBe(872000);
  });

  it("gives a model without reasoning no levels", () => {
    const plain = parseModelFacts(
      { ...ASTRA_FACTS, reasoning: { supported: false, efforts: [] } },
      "gpt-6.3-astra",
    );
    const built = buildEntry(entry("gpt-6.2-astra"), plain!, BASE);
    expect(built.supported_reasoning_levels).toEqual([]);
    expect(built.default_reasoning_level).toBeNull();
  });
});

describe("configuredModels", () => {
  it("reads the top-level model and lets the chosen profile override it", () => {
    expect(
      configuredModels('model = "gpt-6.3-astra"\nmodel_provider = "x"'),
    ).toEqual(["gpt-6.3-astra"]);
    expect(
      configuredModels(
        'model = "a"\nprofile = "fast"\n[profiles.fast]\nmodel = "b"\n[profiles.slow]\nmodel = "c"\n',
      ),
    ).toEqual(["b"]);
    expect(
      configuredModels('[model_providers.custom]\nmodel = "not-this"\n'),
    ).toEqual([]);
    expect(configuredModels("garbage ===")).toEqual([]);
  });
});

describe("prepareCodexCatalog", () => {
  let root: string;
  let binary: string;
  let env: NodeJS.ProcessEnv;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "armadra-codex-catalog-"));
    binary = join(root, "codex");
    writeFileSync(binary, "#!/bin/sh\n");
    const home = join(root, "codex-home");
    mkdirSync(home);
    writeFileSync(join(home, "config.toml"), 'model = "gpt-6.3-astra"\n');
    env = { CODEX_HOME: home };
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const dataDir = () => join(root, "data");
  const written = () =>
    JSON.parse(readFileSync(catalogFile(dataDir()), "utf8")) as {
      models: CatalogEntry[];
    };

  function options(overrides: Record<string, unknown> = {}) {
    return {
      dataDir: dataDir(),
      enabled: true,
      binary,
      env,
      loadBase: vi.fn(async () => BASE),
      fetcher: vi.fn(async () => response(200, ASTRA_FACTS)),
      onChanged: vi.fn(),
      ...overrides,
    };
  }

  it("fills the missing model in on the first background pass and keeps every other entry", async () => {
    const given = options();
    expect(prepareCodexCatalog(given)).toBe(false);
    await settleCodexCatalog();
    expect(given.onChanged).toHaveBeenCalled();
    const models = written().models;
    expect(models.map((m) => m.slug)).toEqual([
      "gpt-6.2-sol",
      "gpt-6.2-astra",
      "gpt-6-astra",
      "gpt-5.5",
      "gpt-6.3-astra",
    ]);
    // The next launch finds the file straight away, without asking again.
    const again = options();
    expect(prepareCodexCatalog(again)).toBe(true);
    await settleCodexCatalog();
    expect(again.fetcher).not.toHaveBeenCalled();
    expect(again.loadBase).not.toHaveBeenCalled();
  });

  it("does nothing when the catalog already has the model", async () => {
    const given = options({
      loadBase: vi.fn(async () => [...BASE, entry("gpt-6.3-astra")]),
    });
    prepareCodexCatalog(given);
    await settleCodexCatalog();
    expect(given.fetcher).not.toHaveBeenCalled();
    expect(prepareCodexCatalog(options())).toBe(false);
    expect(() => readFileSync(catalogFile(dataDir()))).toThrow();
  });

  it("reads the user's models_cache.json without writing it", async () => {
    const cache = join(env.CODEX_HOME as string, "models_cache.json");
    const text = JSON.stringify({ models: [entry("gpt-6.3-astra")] });
    writeFileSync(cache, text);
    const given = options();
    prepareCodexCatalog(given);
    await settleCodexCatalog();
    expect(given.fetcher).not.toHaveBeenCalled();
    expect(readFileSync(cache, "utf8")).toBe(text);
  });

  it("writes nothing and does not break when the network fails", async () => {
    const given = options({
      fetcher: vi.fn(async () => {
        throw new Error("offline");
      }),
    });
    expect(prepareCodexCatalog(given)).toBe(false);
    await settleCodexCatalog();
    expect(given.onChanged).toHaveBeenCalledTimes(1); // only the base was stored
    expect(() => readFileSync(catalogFile(dataDir()))).toThrow();
    // A failure is remembered for a while, not retried on every launch...
    const soon = options({ now: () => Date.now() + FAILED_TTL_MS / 2 });
    prepareCodexCatalog(soon);
    await settleCodexCatalog();
    expect(soon.fetcher).not.toHaveBeenCalled();
    // ...and tried again afterwards.
    const later = options({ now: () => Date.now() + FAILED_TTL_MS + 1000 });
    prepareCodexCatalog(later);
    await settleCodexCatalog();
    expect(later.fetcher).toHaveBeenCalledTimes(1);
    expect(written().models.some((m) => m.slug === "gpt-6.3-astra")).toBe(true);
  });

  it("asks again once the cached answer is a day old", async () => {
    prepareCodexCatalog(options());
    await settleCodexCatalog();
    const later = options({ now: () => Date.now() + INFO_TTL_MS + 1000 });
    prepareCodexCatalog(later);
    await settleCodexCatalog();
    expect(later.fetcher).toHaveBeenCalledTimes(1);
  });

  it("does not touch the network or the file when the setting is off", async () => {
    prepareCodexCatalog(options());
    await settleCodexCatalog();
    const off = options({ enabled: false });
    expect(prepareCodexCatalog(off)).toBe(false);
    await settleCodexCatalog();
    expect(off.fetcher).not.toHaveBeenCalled();
    expect(() => readFileSync(catalogFile(dataDir()))).toThrow();
  });

  it("does nothing without a codex program to take the bundled catalog from", async () => {
    const given = options({ binary: undefined });
    expect(prepareCodexCatalog(given)).toBe(false);
    await settleCodexCatalog();
    expect(given.loadBase).not.toHaveBeenCalled();
    expect(given.fetcher).not.toHaveBeenCalled();
  });

  it("takes a model named by the launch as well as the one in config.toml", async () => {
    const given = options({ models: ["gpt-6.4-astra"] });
    prepareCodexCatalog(given);
    await settleCodexCatalog();
    const asked = (given.fetcher as ReturnType<typeof vi.fn>).mock.calls.map(
      (call) => String(call[0]),
    );
    expect(asked.sort()).toEqual([
      "https://modelinfo.dev/v1/models/gpt-6.3-astra",
      "https://modelinfo.dev/v1/models/gpt-6.4-astra",
    ]);
  });
});
