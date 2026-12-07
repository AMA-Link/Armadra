import { readFileSync } from "node:fs";
import { homedir, platform } from "node:os";
import { join } from "node:path";
import { fileURLToPath, URL } from "node:url";
import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

/**
 * Runtime 数据目录，与 apps/runtime/src/paths.rs 的 `data_dir` 一致。
 */
function runtimeDataDir(): string {
  const override = process.env.ARMADRA_DATA_DIR;
  if (override) return override;
  if (platform() === "darwin")
    return join(homedir(), "Library/Application Support/Armadra");
  if (platform() === "win32")
    return join(process.env.LOCALAPPDATA ?? homedir(), "Armadra");
  return join(
    process.env.XDG_DATA_HOME ?? join(homedir(), ".local/share"),
    "armadra",
  );
}

/**
 * 开发服务器把 Runtime 请求转发到它这次实际监听的地址（roadmap §4.4）：
 * 端口默认由内核分配，只有 `<数据目录>/endpoints.json` 知道是哪个。
 *
 * 显式 `VITE_RUNTIME_URL` 优先——那时前端直连，不需要代理。文件缺失或损坏也
 * 不装代理：前端退回它自己的默认地址，行为和以前一样。
 */
function runtimeProxyTarget(): string | null {
  if (process.env.VITE_RUNTIME_URL !== undefined) return null;
  try {
    const document: unknown = JSON.parse(
      readFileSync(join(runtimeDataDir(), "endpoints.json"), "utf8"),
    );
    const http = (document as { runtime?: { http?: unknown } })?.runtime?.http;
    if (typeof http !== "string") return null;
    const url = new URL(http);
    // 只接受回环 HTTP：这里装的是本机开发代理，不是通用反向代理。
    if (
      url.protocol !== "http:" ||
      (url.hostname !== "127.0.0.1" && url.hostname !== "localhost")
    ) {
      return null;
    }
    return url.origin;
  } catch {
    return null;
  }
}

const runtimeTarget = runtimeProxyTarget();

/**
 * 手工分组（§17「代码分割」）。Vite 8 用 rolldown，Rollup 的
 * `output.manualChunks` 已经弃用，等价物是
 * `build.rolldownOptions.output.codeSplitting.groups`。
 *
 * 目标只有一个：让入口 chunk 里只剩应用自己的主链路代码，几个大依赖各自成块，
 * 浏览器可以并行取、缓存也不会因为改一行业务代码就全失效。
 * 顺序即优先级（`priority` 越大越先匹配），路径匹配的是 pnpm 的实际磁盘路径。
 */
/** CodeMirror 内核（不含语言包与其语法包）。 */
function isCodeMirrorCore(id: string): boolean {
  const marker = id.lastIndexOf("node_modules");
  if (marker < 0) return false;
  const rest = id.slice(marker + "node_modules".length + 1).replace(/\\/g, "/");
  if (rest.startsWith("@codemirror/"))
    return (
      !rest.startsWith("@codemirror/lang-") &&
      !rest.startsWith("@codemirror/lsp-client")
    );
  if (rest.startsWith("@lezer/")) {
    const name = rest.split("/")[1];
    return name === "common" || name === "highlight" || name === "lr";
  }
  return (
    rest.startsWith("codemirror/") ||
    rest.startsWith("style-mod/") ||
    rest.startsWith("w3c-keyname/") ||
    rest.startsWith("crelt/")
  );
}

const vendorGroups = [
  {
    // zod 与 `src/lib/zod-config.ts` 同一块：块一求值就先关掉 `new Function`（jitless），之后任何
    // 模块构建 schema 时都已生效——zod 在构建 schema 时就读这个开关、试探 eval，放在入口里会晚于
    // 入口的依赖（Trusted Types，设计 saas-host-open §5.4）。优先级最高，免得被别的组吸走。
    name: "zod",
    priority: 50,
    test: /([\\/]node_modules[\\/]zod[\\/]|[\\/]src[\\/]lib[\\/]zod-config\.ts$)/,
  },
  {
    name: "react-vendor",
    priority: 40,
    test: /[\\/]node_modules[\\/](react|react-dom|scheduler)[\\/]/,
  },
  {
    name: "codemirror",
    priority: 30,
    // 只收编辑器内核：`@codemirror/lang-*` 与对应的 `@lezer` 语法包是
    // EditorNode 按扩展名动态 `import()` 的，划进组里就等于又变回静态加载了。
    test: isCodeMirrorCore,
  },
  {
    name: "language",
    // 排在 `codemirror` 之后：`isCodeMirrorCore` 已经把 lsp-client 排除掉，
    // 这一组只收 `@codemirror/lsp-client`。不把 `marked` 放进这一组：Mermaid 也依赖
    // `marked`，合进同一块会导致 `import("mermaid")` 顺带预取整个 `language` +
    // `codemirror`（~489 kB）；让 `marked` 留在独立小块即可解耦两者。
    // 语言服务设计 §2.4 的体积门槛量的就是这个 chunk。
    priority: 25,
    test: /[\\/]node_modules[\\/]@codemirror[\\/]lsp-client[\\/]/,
  },
  {
    name: "xterm",
    priority: 30,
    // 只收内核与两个必须在 `open` 之前就位的插件。webgl / search / clipboard /
    // web-links 是 TerminalSurface（terminal-compat 归属）动态 `import()` 的，
    // 划进组里就等于把它们又静态化了——实测差 152.8 kB。
    test: /[\\/]node_modules[\\/]@xterm[\\/](xterm|addon-fit|addon-unicode11)[\\/]/,
  },
  {
    name: "freehand",
    priority: 30,
    // 白板墨迹的笔画外轮廓；只有自研画板引擎的墨迹渲染用它。
    test: /[\\/]node_modules[\\/]perfect-freehand[\\/]/,
  },
  {
    name: "radix",
    priority: 20,
    test: /[\\/]node_modules[\\/](radix-ui|@radix-ui|@floating-ui|aria-hidden|react-remove-scroll|react-remove-scroll-bar|use-callback-ref|use-sidecar|get-nonce)[\\/]/,
  },
  {
    name: "markdown",
    priority: 20,
    test: /[\\/]node_modules[\\/](react-markdown|remark-.*|rehype-.*|micromark.*|mdast-.*|hast-.*|unified|unist-.*|vfile.*|bail|trough|devlop|decode-named-character-reference|character-entities.*|property-information|space-separated-tokens|comma-separated-tokens|html-url-attributes|estree-util-is-identifier-name|ccount|markdown-table|longest-streak|zwitch|escape-string-regexp)[\\/]/,
  },
  {
    name: "icons",
    priority: 20,
    includeDependenciesRecursively: false,
    test: /[\\/]node_modules[\\/]lucide-react[\\/]/,
  },
  {
    name: "tanstack-query",
    priority: 20,
    includeDependenciesRecursively: false,
    test: /[\\/]node_modules[\\/]@tanstack[\\/](react-query|query-core)[\\/]/,
  },
  {
    name: "motion",
    priority: 20,
    includeDependenciesRecursively: false,
    test: /[\\/]node_modules[\\/](motion|motion-dom|motion-utils|framer-motion)[\\/]/,
  },
  {
    name: "shared-vendor",
    priority: 15,
    tags: ["$initial" as const],
    includeDependenciesRecursively: false,
    // 入口静态可达（`$initial`）的其余第三方库与 workspace 共享包（不依赖 apps/web/src），
    // 避免零散依赖落回入口 chunk 与 `app-core` 形成循环依赖。
    test: /([\\/]node_modules[\\/]|[\\/]packages[\\/](shared|board)[\\/])/,
  },
  {
    name: "app-core",
    priority: 10,
    tags: ["$initial" as const],
    includeDependenciesRecursively: false,
    // 仅收拢入口静态可达（`$initial`）的业务模块为单一块（保留 `main.tsx` 在入口 chunk）：
    // 1. 消除入口与懒加载面板共享小模块带来的几十个 0.1–3 kB modulepreload；
    // 2. 懒加载面板/弹窗/重依赖不会被误吸入首屏；
    // 3. 不再把相互引用的 `ui`/`store`/`canvas` 拆成多块，彻底杜绝跨块循环依赖导致模块求值期未初始化。
    test: (id: string) => {
      const norm = id.replace(/\\/g, "/");
      return (
        norm.includes("/apps/web/src/") &&
        !norm.endsWith("/apps/web/src/main.tsx")
      );
    },
  },
];

/**
 * 生产构建按语言分块（`zh-CN` / `en` 各一个纯数据动态 chunk）：
 * 启动只拉当前生效语言，不把未激活语言打进首屏 `preferences-store`。
 * 开发态与 Vitest 不启用此插件，保持全部语言同步可用。
 */
function splitI18nLocales(): Plugin {
  const entry = fileURLToPath(new URL("./src/i18n/index.ts", import.meta.url));
  const normEntry = entry.replace(/\\/g, "/");
  const VIRTUAL_ZH = "virtual:armadra-i18n/zh-CN";
  const VIRTUAL_EN = "virtual:armadra-i18n/en";
  let catalogsPromise: Promise<
    Record<"zh-CN" | "en", Record<string, string>>
  > | null = null;

  const loadCatalogs = (): Promise<
    Record<"zh-CN" | "en", Record<string, string>>
  > => {
    catalogsPromise ??= (async () => {
      const { build } = await import("vite");
      const result = await build({
        configFile: false,
        logLevel: "silent",
        define: {
          "import.meta.env.DEV": "false",
          "import.meta.env.PROD": "true",
        },
        build: {
          write: false,
          minify: false,
          emptyOutDir: false,
          lib: {
            entry,
            formats: ["cjs"],
            fileName: () => "i18n-catalog.cjs",
          },
        },
      });
      const outputs = Array.isArray(result) ? result : [result];
      let code = "";
      for (const output of outputs) {
        if (!("output" in output)) continue;
        const chunk = output.output.find((item) => item.type === "chunk");
        if (chunk && chunk.type === "chunk") {
          code = chunk.code;
          break;
        }
      }
      if (!code) throw new Error("i18n catalog build produced no chunk");
      const mod: { exports: Record<string, unknown> } = { exports: {} };
      const runner = new Function("exports", "module", code);
      runner(mod.exports, mod);
      return mod.exports.messages as Record<
        "zh-CN" | "en",
        Record<string, string>
      >;
    })();
    return catalogsPromise;
  };

  return {
    name: "armadra-split-i18n-locales",
    apply: "build",
    buildStart() {
      catalogsPromise = null;
    },
    resolveId(id) {
      if (id === VIRTUAL_ZH) return `\0${VIRTUAL_ZH}`;
      if (id === VIRTUAL_EN) return `\0${VIRTUAL_EN}`;
      return null;
    },
    async load(id) {
      if (id === `\0${VIRTUAL_ZH}`) {
        const catalogs = await loadCatalogs();
        return `export default ${JSON.stringify(catalogs["zh-CN"])};`;
      }
      if (id === `\0${VIRTUAL_EN}`) {
        const catalogs = await loadCatalogs();
        return `export default ${JSON.stringify(catalogs.en)};`;
      }
      if (id.split("?")[0]?.replace(/\\/g, "/") === normEntry) {
        return `
export const LOCALES = ["zh-CN", "en"];
export const DEFAULT_LOCALE = "zh-CN";
export const MESSAGE_MODULES = {};
export const messages = { "zh-CN": {}, en: {} };
const loaded = new Set();
const inflight = new Map();
const listeners = new Set();
let version = 0;
export function getLocaleVersion() { return version; }
export function subscribeLocaleLoaded(listener) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
export function ensureLocale(locale) {
  if (loaded.has(locale)) return Promise.resolve();
  const pending = inflight.get(locale);
  if (pending) return pending;
  const load = (locale === "en"
    ? import("${VIRTUAL_EN}")
    : import("${VIRTUAL_ZH}")
  ).then((mod) => {
    messages[locale] = mod.default;
    loaded.add(locale);
    inflight.delete(locale);
    version += 1;
    for (const listener of [...listeners]) listener();
  }, (err) => {
    inflight.delete(locale);
    throw err;
  });
  inflight.set(locale, load);
  return load;
}
export function translate(locale, key, values = {}) {
  // 目标语言包还在路上（或加载失败）时退到任何已加载的语言，不把键名露给用户。
  const template =
    messages[locale][key] ?? messages["zh-CN"][key] ?? messages.en[key] ?? key;
  return template.replace(/\\{(\\w+)\\}/g, (whole, name) =>
    Object.prototype.hasOwnProperty.call(values, name) ? String(values[name]) : whole
  );
}
`;
      }
      return null;
    },
  };
}

/**
 * 推送的 service worker（契约 §19，`src/mobile/sw.ts`）。
 *
 * worker 必须挂在站点根 `/sw.js`（作用域才覆盖整个页面），而且要能在不支持
 * 模块 worker 的浏览器里跑，所以单独打成一个自包含的 IIFE，不进应用的分块
 * 图。构建时作为一个资源写进产物；开发服务器上按请求现打一份。
 */
function serviceWorker(): Plugin {
  const entry = fileURLToPath(new URL("./src/mobile/sw.ts", import.meta.url));
  const bundle = async (): Promise<string> => {
    const { build } = await import("vite");
    const result = await build({
      configFile: false,
      logLevel: "silent",
      define: { "process.env.NODE_ENV": JSON.stringify("production") },
      build: {
        write: false,
        minify: true,
        emptyOutDir: false,
        lib: {
          entry,
          formats: ["iife"],
          name: "armadraServiceWorker",
          fileName: () => "sw.js",
        },
      },
    });
    const outputs = Array.isArray(result) ? result : [result];
    for (const output of outputs) {
      if (!("output" in output)) continue;
      const chunk = output.output.find((item) => item.type === "chunk");
      if (chunk && chunk.type === "chunk") return chunk.code;
    }
    throw new Error("service worker bundle produced no chunk");
  };
  return {
    name: "armadra-service-worker",
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        if (request.url?.split("?")[0] !== "/sw.js") return next();
        bundle().then(
          (code) => {
            response.setHeader("content-type", "text/javascript");
            response.setHeader("cache-control", "no-store");
            response.end(code);
          },
          (error: unknown) => next(error),
        );
      });
    },
    async generateBundle() {
      this.emitFile({
        type: "asset",
        fileName: "sw.js",
        source: await bundle(),
      });
    },
  };
}

/**
 * 生产构建裁剪 Mermaid 未使用的重型依赖与冷门图种（Tier 1）：
 *
 * - 1a. 去掉 `elk` 布局加载器（~1.50 MB raw）：请求 `layout: elk` 的图通过
 *   Mermaid 内置 `getRegisteredLayoutAlgorithm()` 自动回退到 `dagre`。
 * - 1b. 关闭 `await import("katex")`（~259 kB raw）：走 Mermaid 内置回退分支。
 * - 1c. 去掉 `cose-bilkent` 布局与 `architecture` 图种（~665 kB raw，含
 *   `cytoscape`）：保留 `mindmap` 注册，自动回退到 `dagre`。
 * - 1d. 裁剪 `detect.ts` 未登记的冷门图种与 `swimlane` 布局（~570 kB raw），
 *   保留全部 19 个已登记图种关键字（含 `flowchart-elk` 回退）。
 *
 * 全程按稳定符号与内容模式匹配（不硬编码 esbuild chunk hash），并在
 * `buildEnd` 断言每一项改写都真实命中，避免未来升级 Mermaid 时静默回胀。
 */
const DROPPED_MERMAID_DIAGRAMS: ReadonlySet<string> = new Set([
  "architecture",
  "agentflow",
  "kanban",
  "info",
  "swimlane",
  "packet",
  "eventmodeling",
  "treeView",
  "radar",
  "ishikawa",
  "treemap",
  "railroad",
  "railroadEbnf",
  "railroadAbnf",
  "railroadPeg",
  "venn",
  "wardley",
  "cynefin",
  "usecase",
]);

function resolveMermaidDiagramId(code: string, symbol: string): string | null {
  if (!/^[A-Za-z_$][\w$]*$/.test(symbol)) return null;
  const decl = new RegExp(`\\bvar\\s+${symbol}\\s*=\\s*([^;]+);`).exec(code);
  if (!decl?.[1]) return null;
  const rhs = decl[1].trim();
  let objectBody: string | null = null;
  if (rhs.startsWith("{")) {
    objectBody = rhs;
  } else if (/^[A-Za-z_$][\w$]*$/.test(rhs)) {
    const obj = new RegExp(`\\bvar\\s+${rhs}\\s*=\\s*\\{([\\s\\S]*?)\\};`).exec(
      code,
    );
    objectBody = obj?.[1] ?? null;
  }
  if (!objectBody) return null;

  let idExpr: string | null = null;
  const explicitId = /\bid\s*:\s*([^,\n}]+)/.exec(objectBody);
  if (explicitId?.[1]) {
    idExpr = explicitId[1].trim();
  } else if (/\bid\b(?=\s*[,}])/.test(objectBody)) {
    idExpr = "id";
  }
  if (!idExpr) return null;

  const literal = /^["']([^"']+)["']$/.exec(idExpr);
  if (literal?.[1]) return literal[1];
  if (!/^[A-Za-z_$][\w$]*$/.test(idExpr)) return null;

  const idDecl = new RegExp(
    `\\bvar\\s+${idExpr}\\s*=\\s*["']([^"']+)["']`,
  ).exec(code);
  return idDecl?.[1] ?? null;
}

function trimMermaid(): Plugin {
  const matched = {
    elkLayout: false,
    coseBilkentLayout: false,
    swimlaneLayout: false,
    katexGuard: false,
  };
  const droppedDiagrams = new Set<string>();

  return {
    name: "armadra-trim-mermaid",
    apply: "build",
    buildStart() {
      matched.elkLayout = false;
      matched.coseBilkentLayout = false;
      matched.swimlaneLayout = false;
      matched.katexGuard = false;
      droppedDiagrams.clear();
    },
    transform(code, id) {
      const normId = id.split("?")[0]?.replace(/\\/g, "/") ?? "";
      if (!normId.includes("/node_modules/mermaid/dist/")) return null;

      let next = code;
      let changed = false;

      if (
        next.includes("registerDefaultLayoutLoaders") &&
        next.includes("registerLayoutLoaders([")
      ) {
        const fnRe =
          /(var\s+registerDefaultLayoutLoaders\s*=[\s\S]*?registerLayoutLoaders\(\[)([\s\S]*?)(\]\);[\s\S]*?\},\s*"registerDefaultLayoutLoaders"\);)/;
        next = next.replace(
          fnRe,
          (_whole, prefix: string, items: string, suffix: string) => {
            let updated = items;
            updated = updated.replace(
              /\{\s*name:\s*"swimlane",\s*loader:[^}]*\}\s*,?/,
              () => {
                matched.swimlaneLayout = true;
                return "";
              },
            );
            updated = updated.replace(
              /\{\s*name:\s*"cose-bilkent",\s*loader:[^}]*\}\s*,?/,
              () => {
                matched.coseBilkentLayout = true;
                return "";
              },
            );
            updated = updated.replace(
              /,?\s*\.\.\.elkLayoutLoaders\(\)\s*,?/,
              () => {
                matched.elkLayout = true;
                return "";
              },
            );
            if (updated !== items) changed = true;
            return `${prefix}${updated}${suffix}`;
          },
        );
      }

      if (
        next.includes('import("katex")') ||
        next.includes("import('katex')")
      ) {
        const katexRe =
          /if\s*\(\s*true\s*\)\s*(\{\s*const\s+\{\s*default:\s*katex\s*\}\s*=\s*await\s+import\(["']katex["']\))/;
        if (katexRe.test(next)) {
          next = next.replace(katexRe, "if (false) $1");
          matched.katexGuard = true;
          changed = true;
        }
      }

      if (
        next.includes("var addDiagrams =") &&
        next.includes("registerLazyLoadedDiagrams(")
      ) {
        const addDiagramsRe =
          /(var\s+addDiagrams\s*=[\s\S]*?\},\s*"addDiagrams"\);)/;
        next = next.replace(addDiagramsRe, (block) => {
          const rewritten = block.replace(
            /registerLazyLoadedDiagrams\(([\s\S]*?)\);/g,
            (_call, rawArgs: string) => {
              const kept: string[] = [];
              for (const part of rawArgs.split(",")) {
                const sym = part.trim();
                if (!sym) continue;
                const diagramId = resolveMermaidDiagramId(code, sym);
                if (diagramId && DROPPED_MERMAID_DIAGRAMS.has(diagramId)) {
                  droppedDiagrams.add(diagramId);
                  continue;
                }
                kept.push(sym);
              }
              if (kept.length === 0) return "";
              return `registerLazyLoadedDiagrams(${kept.join(", ")});`;
            },
          );
          if (rewritten !== block) changed = true;
          return rewritten;
        });
      }

      return changed ? { code: next, map: null } : null;
    },
    buildEnd(error) {
      if (error) return;
      const missing: string[] = [];
      if (!matched.elkLayout) missing.push("elkLayoutLoaders");
      if (!matched.coseBilkentLayout) missing.push("cose-bilkent layout");
      if (!matched.swimlaneLayout) missing.push("swimlane layout");
      if (!matched.katexGuard) missing.push("katex guard");
      for (const diagramId of DROPPED_MERMAID_DIAGRAMS) {
        if (!droppedDiagrams.has(diagramId)) {
          missing.push(`diagram:${diagramId}`);
        }
      }
      if (missing.length > 0) {
        throw new Error(
          `trimMermaid() rewrite assertions failed (Mermaid dist structure may have changed): ${missing.join(", ")}`,
        );
      }
    },
  };
}

// 代理与 `VITE_RUNTIME_URL` 的覆盖只属于开发服务器：生产构建（打包桌面壳）
// 必须让页面在运行时按来源自己解析 Runtime 地址，否则本机碰巧在跑的一个
// 开发 Runtime 会把「空地址」烤进产物，壳里一启动就报错。
export default defineConfig(({ command }) => ({
  plugins: [
    react(),
    tailwindcss(),
    serviceWorker(),
    splitI18nLocales(),
    trimMermaid(),
  ],
  optimizeDeps: {
    // 开发服务器只从应用入口扫描预构建依赖，不把仅用于 dev 的 `showcase.html` 拖进首启扫描。
    entries: ["index.html"],
  },
  resolve: {
    alias: {
      // shadcn CLI 生成的组件用 `@/` 引用彼此，别名必须和
      // tsconfig.app.json 的 paths 保持一致。
      "@": fileURLToPath(new URL("./src", import.meta.url)),
      // 裸 `cn`（shadcn CLI 生成的组件用）也走我们登记过设计系统类名的合并器
      // （`src/lib/cn.ts`）；npm 包的 `cn` 认不出 `text-meta` / `rounded-control`。
      cn: fileURLToPath(new URL("./src/lib/cn.ts", import.meta.url)),
    },
  },
  build: {
    // 显式开启压缩：electron-vite 6 预设把 renderer 的 minify 默认设为 false，
    // 这里显式声明 `true`（Vite 8 走内置 Oxc）确保桌面壳与网页产物一致压缩。
    minify: true,
    rolldownOptions: {
      // 生产入口只有应用本身：`showcase.html`（设计展示页）只给开发服务器用，
      // 显式列出来，以后有人加第二个入口时也不会把展示页带进 dist/
      // （设计展示页 §1 第 2 条；`src/showcase/production.test.ts` 守着）。
      input: fileURLToPath(new URL("./index.html", import.meta.url)),
      output: {
        codeSplitting: {
          groups: vendorGroups,
        },
      },
    },
  },
  // 代理装上时前端用自己的源，请求由 Vite 转给 Runtime；没装就保持原来的默认。
  define:
    command === "serve" && runtimeTarget
      ? { "import.meta.env.VITE_RUNTIME_URL": '""' }
      : undefined,
  server: {
    host: "127.0.0.1",
    port: 1420,
    strictPort: true,
    proxy:
      command === "serve" && runtimeTarget
        ? {
            // `ws` 让终端与工作空间事件流也走同一条路。
            "/api": {
              target: runtimeTarget,
              ws: true,
              changeOrigin: false,
              // 同源 GET 浏览器不带 Origin，而 core 的身份面对没有 Origin 的请求
              // 一律 403（CSRF 防线，不能放松）。开发代理替页面补上它自己的回环
              // 来源——页面本来就在这个来源上，core 看到的与直连时一致（#977）。
              configure: (proxy) => {
                proxy.on("proxyReq", (proxyReq) => {
                  if (proxyReq.getHeader("origin") !== undefined) return;
                  const host = proxyReq.getHeader("host");
                  if (typeof host !== "string") return;
                  if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(host)) return;
                  proxyReq.setHeader("origin", `http://${host}`);
                });
              },
            },
            "/health": { target: runtimeTarget, changeOrigin: false },
          }
        : undefined,
  },
}));
