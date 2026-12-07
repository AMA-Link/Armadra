import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { copyFileSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { build } from "esbuild";

/**
 * 把服务器壳打成一个 `out/main.js`。
 *
 * 选型是 **esbuild**：core 与桌面壳共用的 electron-vite 底下也是它，同一个
 * bundler 意味着「什么该外部化」这条规则不会在两种壳之间分叉。输出是 CJS，因为
 * 入口用 `require.main === module` 判断自己是不是进程入口，而 core 的桌面产物
 * 也是 CJS。
 *
 * `--external` 的三类：
 *
 *   * **原生模块**（`node-pty`）。它按自己的相对路径找 `build/Release/*.node`，
 *     打进 bundle 之后那些路径就指向 `out/` 了。
 *   * **可选的原生加速**（`bufferutil`、`utf-8-validate`），`ws` 只在装了的时候
 *     才用它们。
 *   * **Electron**。core 一行都不 import 它（`core/no-electron.test.ts` 扫这件
 *     事），列在这里只是为了让误引入在构建期就炸，而不是在运行期。
 */

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..");
const desktop = resolve(root, "../desktop");
const serverRequire = createRequire(join(root, "package.json"));
const desktopRequire = createRequire(join(desktop, "package.json"));

/**
 * 可选重依赖按需拆成独立 CJS chunk（`out/chunks/*.cjs`）：
 *
 *   * `@sentry/node`（~1.7 MiB min）：仅在配置了崩溃上报 DSN 时加载；
 *   * `nodemailer`（~250 KiB min）：仅在发邮件（SMTP 已配置）时加载；
 *   * `acme-client`（含 `axios` / `@peculiar/*` / `asn1js`，~400 KiB min）：
 *     仅在签发 ACME 证书时加载。
 *
 * 主入口继续保持 CJS（`require.main === module` 语义不变、无无类型包警告），
 * 动态 `import(...)` 在 CJS 下编译为延迟 `require("./chunks/<name>.cjs")`，未启用时
 * V8 在启动期完全不读、不解析这些代码。
 */
const LAZY_OPTIONAL_CHUNKS = [
  {
    specifier: "@sentry/node",
    chunk: "./chunks/sentry.cjs",
    entry: serverRequire.resolve("@sentry/node"),
  },
  {
    specifier: "nodemailer",
    chunk: "./chunks/nodemailer.cjs",
    entry: desktopRequire.resolve("nodemailer"),
  },
  {
    specifier: "acme-client",
    chunk: "./chunks/acme-client.cjs",
    entry: desktopRequire.resolve("acme-client"),
  },
];

const lazyOptionalDeps = {
  name: "lazy-optional-deps",
  setup(context) {
    for (const item of LAZY_OPTIONAL_CHUNKS) {
      const escaped = item.specifier.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      context.onResolve({ filter: new RegExp(`^${escaped}$`) }, () => ({
        path: item.chunk,
        external: true,
      }));
    }
  },
};

/**
 * `import text from "./x.txt?raw"`：vite（桌面壳与 vitest）原生支持的写法，这里
 * 对齐成同一个语义——把文件正文当字符串内联。core 用它带上随包的常见口令表
 * （`core/identity/common-passwords.txt`）。
 */
const rawText = {
  name: "raw-text",
  setup(context) {
    context.onResolve({ filter: /\?raw$/ }, (args) => ({
      path: resolve(args.resolveDir, args.path.slice(0, -"?raw".length)),
      namespace: "raw-text",
    }));
    context.onLoad({ filter: /.*/, namespace: "raw-text" }, async (args) => ({
      contents: await readFile(args.path, "utf8"),
      loader: "text",
    }));
  },
};

const chunksOut = resolve(root, "out/chunks");
rmSync(chunksOut, { recursive: true, force: true });
mkdirSync(chunksOut, { recursive: true });

await Promise.all([
  build({
    entryPoints: [resolve(root, "src/main.ts")],
    outfile: resolve(root, "out/main.js"),
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node22",
    minify: true,
    keepNames: true,
    sourcemap: true,
    external: ["node-pty", "bufferutil", "utf-8-validate", "electron"],
    plugins: [rawText, lazyOptionalDeps],
    /**
     * 这个进程的入口是服务器壳，不是 core。
     *
     * core 与壳各有一个 `require.main === module` 的入口判断，而 esbuild 把两
     * 个模块**内联进同一个 CommonJS 文件**：`module` 是同一个对象，于是两个判
     * 断同时成立。core 会去解析壳的命令行，在 `serve` 上失败并
     * `process.exit(1)`，壳一个请求都还没服务过。banner 在 bundle 正文之前执
     * 行，所以 core 的判断读到它时已经写好了。
     */
    banner: { js: 'globalThis.__armadraShellEntry = "server";' },
    logLevel: "info",
  }),
  ...LAZY_OPTIONAL_CHUNKS.map((item) =>
    build({
      entryPoints: [item.entry],
      outfile: resolve(root, "out", item.chunk),
      bundle: true,
      platform: "node",
      format: "cjs",
      target: "node22",
      minify: true,
      keepNames: true,
      external: ["electron"],
      logLevel: "info",
    }),
  ),
]);

/**
 * 随包的 `ama` 与它的宿主适配器（docs/design/coordinator-agent.md §2.5）：与桌面
 * 壳同一份——`@armadra/agent` 的单文件运行时（桌面壳的精确版本 devDependency）
 * 复制到 `out/agent/`，适配器打成 `out/agent-host/ama-armadra.cjs`。core 在
 * `out/main.js` 旁边找它们（`hook/install/shared.ts::agentBundle`），
 * `<数据目录>/bin/ama` 启动器的运行器是本进程的 `node`。
 */
const agentDir = dirname(desktopRequire.resolve("@armadra/agent/bundle"));
const agentOut = resolve(root, "out/agent");
rmSync(agentOut, { recursive: true, force: true });
mkdirSync(agentOut, { recursive: true });
for (const name of ["ama.cjs", "ama-sandbox.cjs"]) {
  const source = join(agentDir, name);
  if (!existsSync(source)) throw new Error(`@armadra/agent has no ${name}`);
  copyFileSync(source, join(agentOut, name));
}

await build({
  entryPoints: [resolve(desktop, "src/agent-host/ama/main.ts")],
  outfile: resolve(root, "out/agent-host/ama-armadra.cjs"),
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node22",
  minify: true,
  keepNames: true,
  external: ["electron"],
  logLevel: "info",
});
