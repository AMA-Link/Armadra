// @vitest-environment node
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

/**
 * 设计展示页只在开发构建里存在（设计展示页 §1 第 1–2 条、§4 第 1 条）。
 *
 * 三道检查：入口第一行是 DEV 守卫；`vite.config.ts` 的生产入口只列
 * `index.html`；真跑一次生产构建，产物里既没有 `showcase.html`，也没有
 * 任何来自 `src/showcase/` 的代码，也没有 `i18n/showcase.ts` 的文案（它在
 * `i18n/index.ts` 里只在 `import.meta.env.DEV` 下挂进来）。
 */

const webRoot = fileURLToPath(new URL("../../", import.meta.url));

/** 只在展示页源码里出现的串：任何一个进了产物，就说明展示页被打包了。 */
const MARKERS = [
  "design showcase is dev-only",
  "__showcaseContrast",
  "__showcaseSections",
  "showcaseReady",
  "data-showcase-section",
  // `i18n/showcase.ts` 的键：主包的消息表里出现任何一个，就说明展示页的文案
  // 跟着生产页面一起发了。
  "showcase.title",
  "showcase.section.tokens",
  // 控制台的内存 mock 同样只在 DEV：它只被 `?mock` 的动态 import 与展示页引用。
  "mockFail",
  "violates the contract",
];

function files(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? files(join(directory, entry.name))
      : [join(directory, entry.name)],
  );
}

function inspectProductionDist(outDir: string) {
  if (!existsSync(outDir)) {
    throw new Error(
      `ARMADRA_WEB_BUILT_DIST directory does not exist: ${outDir}`,
    );
  }
  const output = files(outDir);
  const hasIndex = output.some(
    (file) =>
      relative(outDir, file) === "index.html" ||
      file.endsWith("/index.html") ||
      file.endsWith("\\index.html"),
  );
  const showcaseFiles = output
    .map((file) => relative(outDir, file))
    .filter((file) => /showcase/i.test(file));
  const leaks = output
    .filter((file) => /\.(js|html|css)$/.test(file))
    .flatMap((file) => {
      const text = readFileSync(file, "utf8");
      return MARKERS.filter((marker) => text.includes(marker)).map(
        (marker) => `${relative(outDir, file)}: ${marker}`,
      );
    });
  return { hasIndex, showcaseFiles, leaks };
}

function assertCleanProductionDist(outDir: string) {
  const { hasIndex, showcaseFiles, leaks } = inspectProductionDist(outDir);
  expect(hasIndex).toBe(true);
  expect(showcaseFiles).toEqual([]);
  expect(leaks).toEqual([]);
}

const SW_MAX_BYTES = 4096;
const MAX_MODULE_PRELOADS = 15;
const FORBIDDEN_MERMAID_CHUNK_RE =
  /(elk|cytoscape|katex|usecaseDiagram|architectureDiagram)/i;
const CHUNK_HASH_SUFFIX_RE = /-[A-Za-z0-9_-]{8}\.js$/;
const STATIC_IMPORT_RE =
  /(?<=^|[;}\n])\s*(?:import|export)\s*(?:(?:\*(?:\s*as\s+[\w$]+)?\s*from|(?:[\w$]+(?:\s*,\s*(?:\{[^}]*\}|\*\s*as\s+[\w$]+))?|\{[^}]*\})\s*from)\s*)?["']\.\/([^"']+\.js)["']/g;

/** 使用 Tarjan 强连通分量算法检测 `assets/*.js` 之间的静态 ES import 环。 */
function findStaticImportCycles(assetsDir: string): string[][] {
  if (!existsSync(assetsDir)) return [];
  const jsFiles = readdirSync(assetsDir)
    .filter((name) => name.endsWith(".js"))
    .sort();
  const known = new Set(jsFiles);
  const graph = new Map<string, string[]>();
  for (const file of jsFiles) {
    const code = readFileSync(join(assetsDir, file), "utf8");
    const deps = new Set<string>();
    for (const match of code.matchAll(STATIC_IMPORT_RE)) {
      const target = match[1];
      if (target && known.has(target)) deps.add(target);
    }
    graph.set(file, [...deps]);
  }

  let nextIndex = 0;
  const indices = new Map<string, number>();
  const lowlink = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const cycles: string[][] = [];

  function strongConnect(node: string): void {
    indices.set(node, nextIndex);
    lowlink.set(node, nextIndex);
    nextIndex += 1;
    stack.push(node);
    onStack.add(node);
    const deps = graph.get(node) ?? [];
    for (const dep of deps) {
      if (!indices.has(dep)) {
        strongConnect(dep);
        lowlink.set(node, Math.min(lowlink.get(node)!, lowlink.get(dep)!));
      } else if (onStack.has(dep)) {
        lowlink.set(node, Math.min(lowlink.get(node)!, indices.get(dep)!));
      }
    }
    if (lowlink.get(node) === indices.get(node)) {
      const component: string[] = [];
      for (;;) {
        const member = stack.pop()!;
        onStack.delete(member);
        component.push(member);
        if (member === node) break;
      }
      if (component.length > 1 || deps.includes(node)) {
        cycles.push(component.sort());
      }
    }
  }

  for (const node of jsFiles) {
    if (!indices.has(node)) strongConnect(node);
  }
  return cycles;
}

function inspectBundleHealth(outDir: string) {
  const assetsDir = join(outDir, "assets");
  const swPath = join(outDir, "sw.js");
  const indexPath = join(outDir, "index.html");
  const swBytes = existsSync(swPath) ? statSync(swPath).size : null;
  const html = existsSync(indexPath) ? readFileSync(indexPath, "utf8") : "";
  const preloadCount = [
    ...html.matchAll(/<link\b[^>]*rel=["']modulepreload["'][^>]*>/gi),
  ].length;
  const jsFiles = existsSync(assetsDir)
    ? readdirSync(assetsDir).filter((name) => name.endsWith(".js"))
    : [];
  const forbiddenMermaidChunks = jsFiles
    // 只看分块名，不看末尾的 8 位内容哈希：哈希偶然含 "elk" 之类字样不是禁用分块。
    .filter((name) =>
      FORBIDDEN_MERMAID_CHUNK_RE.test(name.replace(CHUNK_HASH_SUFFIX_RE, "")),
    )
    .sort();
  const staticImportCycles = findStaticImportCycles(assetsDir);
  return {
    swBytes,
    preloadCount,
    forbiddenMermaidChunks,
    staticImportCycles,
  };
}

function assertHealthyProductionBundle(outDir: string) {
  const health = inspectBundleHealth(outDir);
  expect(health.staticImportCycles).toEqual([]);
  expect(health.swBytes).not.toBeNull();
  expect(health.swBytes!).toBeLessThan(SW_MAX_BYTES);
  expect(health.forbiddenMermaidChunks).toEqual([]);
  expect(health.preloadCount).toBeLessThanOrEqual(MAX_MODULE_PRELOADS);
}

const temporary: string[] = [];
afterAll(() => {
  for (const directory of temporary)
    rmSync(directory, { recursive: true, force: true });
});

describe("设计展示页不进生产构建", () => {
  it("展示页的消息模块只在 DEV 下挂进 MESSAGE_MODULES", () => {
    const source = readFileSync(join(webRoot, "src/i18n/index.ts"), "utf8");
    expect(source).toContain("...(import.meta.env.DEV ? { showcase } : {}),");
  });

  it("入口第一行就是 DEV 守卫", () => {
    const source = readFileSync(join(webRoot, "src/showcase/main.tsx"), "utf8");
    expect(source.split("\n")[0]).toBe(
      'if (!import.meta.env.DEV) throw new Error("design showcase is dev-only");',
    );
  });

  it("生产构建的入口只有 index.html", async () => {
    // vite.config.ts 在加载时会去读 Runtime 的 endpoints.json：指到空的临时
    // 目录，不碰操作员自己的数据目录。
    const data = mkdtempSync(join(tmpdir(), "armadra-showcase-config-"));
    temporary.push(data);
    process.env.ARMADRA_DATA_DIR = data;
    const { loadConfigFromFile } = await import("vite");
    const loaded = await loadConfigFromFile(
      { command: "build", mode: "production" },
      join(webRoot, "vite.config.ts"),
      webRoot,
      "silent",
    );
    const input = loaded?.config.build?.rolldownOptions?.input;
    expect(typeof input).toBe("string");
    expect(relative(webRoot, input as string)).toBe("index.html");
  });

  it("静态校验能拦住预构建 dist 里的展示页文件名、标记串与缺失入口", () => {
    const clean = mkdtempSync(join(tmpdir(), "armadra-showcase-clean-"));
    const dirty = mkdtempSync(join(tmpdir(), "armadra-showcase-dirty-"));
    const empty = mkdtempSync(join(tmpdir(), "armadra-showcase-empty-"));
    temporary.push(clean, dirty, empty);

    mkdirSync(join(clean, "assets"), { recursive: true });
    writeFileSync(join(clean, "index.html"), "<!doctype html><html></html>");
    writeFileSync(join(clean, "assets/app.js"), "console.log('production');");
    writeFileSync(join(clean, "assets/app.css"), "body { margin: 0; }");
    assertCleanProductionDist(clean);

    mkdirSync(join(dirty, "assets"), { recursive: true });
    writeFileSync(join(dirty, "index.html"), "<!doctype html><html></html>");
    writeFileSync(join(dirty, "showcase.html"), "<!doctype html>");
    writeFileSync(
      join(dirty, "assets/app.js"),
      `export const x = "${MARKERS[0]}";`,
    );
    const report = inspectProductionDist(dirty);
    expect(report.hasIndex).toBe(true);
    expect(report.showcaseFiles).toEqual(["showcase.html"]);
    expect(report.leaks).toEqual([
      `${join("assets", "app.js")}: ${MARKERS[0]}`,
    ]);

    expect(inspectProductionDist(empty).hasIndex).toBe(false);
  });

  it("产物健康守卫能准确捕获静态导入环、超限 sw.js、禁用 Mermaid 分块与过多 modulepreload", () => {
    const okDir = mkdtempSync(join(tmpdir(), "armadra-bundle-ok-"));
    const badDir = mkdtempSync(join(tmpdir(), "armadra-bundle-bad-"));
    temporary.push(okDir, badDir);

    mkdirSync(join(okDir, "assets"), { recursive: true });
    writeFileSync(
      join(okDir, "index.html"),
      '<link rel="modulepreload" href="/assets/a.js"><link rel="modulepreload" href="/assets/b.js">',
    );
    writeFileSync(join(okDir, "sw.js"), "(()=>{})();");
    // 静态有向无环 + 动态 import 反向引用不算静态环。
    writeFileSync(
      join(okDir, "assets/a.js"),
      'import{x}from"./b.js";export{x};',
    );
    writeFileSync(
      join(okDir, "assets/b.js"),
      'export const x=1;export const lazy=()=>import("./a.js");',
    );
    assertHealthyProductionBundle(okDir);

    mkdirSync(join(badDir, "assets"), { recursive: true });
    writeFileSync(
      join(badDir, "index.html"),
      Array.from(
        { length: MAX_MODULE_PRELOADS + 1 },
        (_, idx) => `<link rel="modulepreload" href="/assets/c${idx}.js">`,
      ).join(""),
    );
    writeFileSync(join(badDir, "sw.js"), "x".repeat(SW_MAX_BYTES));
    writeFileSync(
      join(badDir, "assets/cycle-a.js"),
      'import{b}from"./cycle-b.js";export const a=b;',
    );
    writeFileSync(
      join(badDir, "assets/cycle-b.js"),
      'import{a}from"./cycle-a.js";export const b=a;',
    );
    writeFileSync(join(badDir, "assets/elk-layout-123.js"), "export {};");
    writeFileSync(join(badDir, "assets/cytoscape-123.js"), "export {};");
    writeFileSync(join(badDir, "assets/katex-123.js"), "export {};");
    writeFileSync(join(badDir, "assets/usecaseDiagram-123.js"), "export {};");
    writeFileSync(
      join(badDir, "assets/architectureDiagram-123.js"),
      "export {};",
    );

    const bad = inspectBundleHealth(badDir);
    expect(bad.staticImportCycles).toEqual([["cycle-a.js", "cycle-b.js"]]);
    expect(bad.swBytes).toBe(SW_MAX_BYTES);
    expect(bad.preloadCount).toBe(MAX_MODULE_PRELOADS + 1);
    expect(bad.forbiddenMermaidChunks).toEqual([
      "architectureDiagram-123.js",
      "cytoscape-123.js",
      "elk-layout-123.js",
      "katex-123.js",
      "usecaseDiagram-123.js",
    ]);
    // 内容哈希里偶然出现 "elk"（如 DiKIkELk）不算禁用分块。
    writeFileSync(
      join(badDir, "assets/ResourceDrawer-DiKIkELk.js"),
      "export {};",
    );
    expect(inspectBundleHealth(badDir).forbiddenMermaidChunks).toHaveLength(5);
  });

  it(
    "生产构建的 dist/ 里没有展示页入口，且零静态导入环、sw.js < 4 KB、无禁用 Mermaid 分块、预加载 <= 15",
    { timeout: 300_000 },
    async () => {
      const prebuilt = process.env.ARMADRA_WEB_BUILT_DIST?.trim();
      if (prebuilt) {
        assertCleanProductionDist(resolve(prebuilt));
        assertHealthyProductionBundle(resolve(prebuilt));
        return;
      }

      const data = mkdtempSync(join(tmpdir(), "armadra-showcase-config-"));
      const outDir = mkdtempSync(join(tmpdir(), "armadra-showcase-dist-"));
      temporary.push(data, outDir);
      process.env.ARMADRA_DATA_DIR = data;
      const { build } = await import("vite");
      // Vitest 把 NODE_ENV 设成 `test`，Vite 据此把 `import.meta.env.DEV` 定成
      // true——那样构建出来的不是生产包。真实的 `vite build` 跑在
      // `production` 下，这里照它来，跑完还原。
      const nodeEnv = process.env.NODE_ENV;
      process.env.NODE_ENV = "production";
      try {
        await build({
          root: webRoot,
          configFile: join(webRoot, "vite.config.ts"),
          mode: "production",
          logLevel: "silent",
          build: { outDir, emptyOutDir: true },
        });
      } finally {
        process.env.NODE_ENV = nodeEnv;
      }

      assertCleanProductionDist(outDir);
      assertHealthyProductionBundle(outDir);
    },
  );
});
