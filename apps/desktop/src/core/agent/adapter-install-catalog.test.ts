import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  AGENT_CATALOG,
  type CatalogAgent,
  type InstallSource,
  installSourceFor,
} from "@armadra/shared";

import { CoreFailure } from "../http/errors";
import { resetAuditSink } from "../identity/audit";
import { tempDir } from "../testing/temp-dir";
import {
  AdapterInstaller,
  type InstallCommand,
  type InstallRunner,
  type NpmLocation,
  npmBinPath,
  npmLsVersion,
} from "./adapter-install";
import type { Downloader } from "./archive-install";
import { sha256, tarGz } from "./archive-test-kit";

/**
 * 目录家的安装分派（设计 `agent-catalog-acp.md` §5、§11.1 A4）：npm 与归档两种来源。
 * 不联网：假 runner 代替 npm 与 `--version`，假下载器给本地归档。
 */

const catalog = AGENT_CATALOG as CatalogAgent[];
const added: CatalogAgent[] = [];

function register(install: readonly InstallSource[], node?: string): void {
  const entry: CatalogAgent = {
    id: "acp:demo",
    label: "Demo",
    mark: "Dm",
    color: "#123456",
    stage: "preview",
    launch: { program: "demo-cli", args: ["acp"] },
    protocol: 1,
    cli: {},
    ...(node === undefined ? {} : { node }),
    install,
    docs: { install: "https://example.com/install" },
    modes: { default: {}, "auto-edit": null, "full-auto": null, plan: null },
    verified: {
      load: false,
      mcp: false,
      modes: false,
      models: false,
      login: false,
      limits: false,
      source: "fixture",
    },
  };
  catalog.push(entry);
  added.push(entry);
}

afterEach(() => {
  for (const entry of added.splice(0))
    catalog.splice(catalog.indexOf(entry), 1);
  resetAuditSink();
});

const NPM: NpmLocation = {
  program: "/opt/fake/bin/npm",
  prefix: [],
  directory: "/opt/fake/bin",
  source: "path",
};

interface Fake {
  commands: InstallCommand[];
  runner: InstallRunner;
}

/** 按命令的形状答：`node --version`、`npm ls`、`install`、`rm`、`<bin> --version`。 */
function fake(
  answer: (command: InstallCommand) => {
    code?: number;
    out?: string;
  } = () => ({}),
): Fake {
  const state: Fake = {
    commands: [],
    runner: (command, onOutput) => {
      state.commands.push(command);
      const { code = 0, out = "" } = answer(command);
      queueMicrotask(() => {
        if (out !== "") onOutput(out);
      });
      return {
        done: new Promise((resolve) =>
          queueMicrotask(() =>
            queueMicrotask(() => resolve({ exitCode: code })),
          ),
        ),
        kill: () => undefined,
      };
    },
  };
  return state;
}

const isNode = (c: InstallCommand) =>
  /node(\.exe)?$/.test(c.program) && c.args[0] === "--version";
const isVersion = (c: InstallCommand) =>
  c.program.includes("demo-cli") && c.args[0] === "--version";

function installer(
  runner: InstallRunner,
  dataDir: string,
  extra: Partial<ConstructorParameters<typeof AdapterInstaller>[0]> = {},
): AdapterInstaller {
  let installed = false;
  return new AdapterInstaller({
    runner,
    dataDir,
    locate: () => NPM,
    platform: "linux",
    hostKey: "linux-x64",
    env: () => ({ PATH: "/usr/bin", HOME: "/home/x" }),
    // 第一次探测（装之前）没有，之后有。
    probe: () => {
      const was = installed;
      installed = true;
      return was;
    },
    ...extra,
  });
}

describe("installSourceFor", () => {
  it("内置家答 CLI 表里的 npm 包，表外答 null；目录家跳过 detect，按本机资产筛归档", () => {
    expect(installSourceFor("codex")).toMatchObject({
      kind: "npm",
      package: "@openai/codex",
    });
    expect(installSourceFor("custom:x")).toBeNull();
    const asset = {
      url: "https://downloads.invalid/a",
      sha256: "0".repeat(64),
      format: "zip" as const,
      bin: "a",
    };
    register([
      { kind: "detect" },
      { kind: "archive", version: "1.0.0", assets: { "darwin-arm64": asset } },
      { kind: "npm", package: "demo-pkg@1.2.3" },
    ]);
    expect(installSourceFor("acp:demo", "linux-x64")).toMatchObject({
      kind: "npm",
    });
    expect(installSourceFor("acp:demo", "darwin-arm64")).toMatchObject({
      kind: "archive",
    });
    expect(installSourceFor("acp:other")).toBeNull();
  });
});

describe("目录家 npm", () => {
  it("命令固定带 --ignore-scripts，装到数据目录下的隔离前缀，不碰全局", async () => {
    register([{ kind: "npm", package: "demo-pkg@1.2.3" }]);
    const dataDir = tempDir("armadra-cat-");
    const f = fake((c) => (isVersion(c) ? { out: "1.0.0\n" } : {}));
    const i = installer(f.runner, dataDir);
    const job = i.start("acp:demo", { target: "cli" });
    expect(job).toMatchObject({ source: "npm", package: "demo-pkg@1.2.3" });
    const done = await i.settled("acp:demo", "cli");
    expect(done.state).toBe("succeeded");
    const install = f.commands.find((c) => c.args.includes("install"))!;
    expect(install.args).toEqual([
      "install",
      "--global",
      "--ignore-scripts",
      "demo-pkg@1.2.3",
    ]);
    expect(install.env.npm_config_prefix).toBe(
      join(dataDir, "agents", "demo", "npm"),
    );
    expect(install.env.npm_config_ignore_scripts).toBe("true");
    // 装完用隔离前缀里的程序跑 --version。
    const verify = f.commands.find(isVersion)!;
    expect(verify.program).toBe(
      npmBinPath(join(dataDir, "agents", "demo", "npm"), "demo-cli", "linux"),
    );
  });

  it("条目写 ignoreScripts: false 才去掉旗标", async () => {
    register([
      {
        kind: "npm",
        package: "demo-pkg@1.2.3",
        ignoreScripts: false,
        scriptsReason: "下载平台二进制",
      },
    ]);
    const f = fake();
    const i = installer(f.runner, tempDir("armadra-cat-"));
    i.start("acp:demo", { target: "cli" });
    await i.settled("acp:demo", "cli");
    const install = f.commands.find((c) => c.args.includes("install"))!;
    expect(install.args).toEqual(["install", "--global", "demo-pkg@1.2.3"]);
    expect(install.env.npm_config_ignore_scripts).toBeUndefined();
  });

  it("Node 不满足：node_outdated 带 details，不起 npm install", async () => {
    register([{ kind: "npm", package: "demo-pkg@1.2.3" }], ">=20.0.0");
    const f = fake((c) => (isNode(c) ? { out: "v18.19.0\n" } : {}));
    const i = installer(f.runner, tempDir("armadra-cat-"));
    i.start("acp:demo", { target: "cli" });
    const done = await i.settled("acp:demo", "cli");
    expect(done.state).toBe("failed");
    expect(done.failure).toMatchObject({
      code: "node_outdated",
      details: { installed: "18.19.0", required: ">=20.0.0" },
    });
    expect(f.commands.some((c) => c.args.includes("install"))).toBe(false);
  });

  it("Node 满足时照装", async () => {
    register([{ kind: "npm", package: "demo-pkg@1.2.3" }], ">=20.0.0");
    const f = fake((c) => (isNode(c) ? { out: "v22.1.0\n" } : {}));
    const i = installer(f.runner, tempDir("armadra-cat-"));
    i.start("acp:demo", { target: "cli" });
    expect((await i.settled("acp:demo", "cli")).state).toBe("succeeded");
  });

  it("装后验证失败：没有上一版本就卸掉；有上一版本装回去", async () => {
    register([{ kind: "npm", package: "demo-pkg@1.2.3" }]);
    const a = fake((c) => (isVersion(c) ? { code: 1 } : {}));
    const i = installer(a.runner, tempDir("armadra-cat-"));
    i.start("acp:demo", { target: "cli" });
    const done = await i.settled("acp:demo", "cli");
    expect(done.failure?.code).toBe("install_verify_failed");
    expect(a.commands.at(-1)?.args).toEqual(["rm", "--global", "demo-pkg"]);

    const b = fake((c) =>
      isVersion(c)
        ? { code: 1 }
        : c.args[0] === "ls"
          ? {
              out: JSON.stringify({
                dependencies: { "demo-pkg": { version: "0.9.0" } },
              }),
            }
          : {},
    );
    const j = installer(b.runner, tempDir("armadra-cat-"), {
      probe: () => true,
      installedVersion: npmLsVersion(b.runner),
    });
    j.start("acp:demo", { target: "cli", reinstall: true });
    const second = await j.settled("acp:demo", "cli");
    expect(second.failure?.code).toBe("install_verify_failed");
    expect(second.previousVersion).toBe("0.9.0");
    expect(b.commands.at(-1)?.args).toEqual([
      "install",
      "--global",
      "--ignore-scripts",
      "demo-pkg@0.9.0",
    ]);
  });

  it("npm 非零退出 → adapter_install_failed；并发两次只跑一个", async () => {
    register([{ kind: "npm", package: "demo-pkg@1.2.3" }]);
    const f = fake((c) => (c.args.includes("install") ? { code: 3 } : {}));
    const i = installer(f.runner, tempDir("armadra-cat-"));
    const first = i.start("acp:demo", { target: "cli" });
    const second = i.start("acp:demo", { target: "cli" });
    expect(second.state).toBe("running");
    expect(second.startedAt).toBe(first.startedAt);
    const done = await i.settled("acp:demo", "cli");
    expect(done.failure?.code).toBe("adapter_install_failed");
    expect(f.commands.filter((c) => c.args.includes("install"))).toHaveLength(
      1,
    );
  });

  it("没有精确版本或包名不合法一律拒绝并给原因码，不起进程", () => {
    const cases: [string, string][] = [
      ["demo-pkg", "npm_version_missing"],
      ["demo-pkg@latest", "npm_version_not_exact"],
      ["demo-pkg@^1.2.0", "npm_version_not_exact"],
      ["demo-pkg@1.2", "npm_version_not_exact"],
      ["--registry=http://x", "npm_package_invalid"],
      ["https://x/y.tgz", "npm_package_invalid"],
      ["./local", "npm_package_invalid"],
      ["a b", "npm_package_invalid"],
    ];
    for (const [bad, reason] of cases) {
      register([{ kind: "npm", package: bad }]);
      const f = fake();
      const i = installer(f.runner, tempDir("armadra-cat-"));
      let error: unknown;
      try {
        i.start("acp:demo", { target: "cli" });
      } catch (e) {
        error = e;
      }
      expect(error, bad).toBeInstanceOf(CoreFailure);
      expect((error as CoreFailure).details, bad).toEqual({ reason });
      expect(f.commands).toHaveLength(0);
      added.splice(0).forEach((e) => catalog.splice(catalog.indexOf(e), 1));
    }
  });
});

describe("目录家的其它拒绝", () => {
  it("target 是 adapter、没有可代装来源、没有数据目录：adapter_not_installable", () => {
    register([{ kind: "detect" }]);
    const i = installer(fake().runner, tempDir("armadra-cat-"));
    expect(() => i.start("acp:demo", { target: "cli" })).toThrow(/没有可代装/);
    added.splice(0).forEach((e) => catalog.splice(catalog.indexOf(e), 1));
    register([{ kind: "npm", package: "demo-pkg@1.2.3" }]);
    expect(() => i.start("acp:demo", { target: "adapter" })).toThrow(
      /没有可代装/,
    );
    const noDir = new AdapterInstaller({
      runner: fake().runner,
      locate: () => NPM,
    });
    expect(() => noDir.start("acp:demo", { target: "cli" })).toThrow(
      /数据目录/,
    );
  });

  it("已装好不带 reinstall 被拒", () => {
    register([{ kind: "npm", package: "demo-pkg@1.2.3" }]);
    const i = installer(fake().runner, tempDir("armadra-cat-"), {
      probe: () => true,
    });
    expect(() => i.start("acp:demo", { target: "cli" })).toThrow(/已安装/);
  });
});

describe("目录家归档", () => {
  function archive(version: string) {
    const data = tarGz([
      { name: "tool", content: `#!/bin/sh\necho ${version}\n`, mode: 0o755 },
    ]);
    return {
      data,
      source: {
        kind: "archive" as const,
        version,
        assets: {
          "linux-x64": {
            url: "https://downloads.invalid/tool.tar.gz",
            sha256: sha256(data),
            format: "tar.gz" as const,
            bin: "tool",
          },
        },
      },
    };
  }
  const memory =
    (data: Buffer): Downloader =>
    async (request) => {
      writeFileSync(request.dest, data);
      request.onProgress(data.length, data.length);
    };

  it("装、进度、current.json；再装新版本能回滚；回滚任务带 previousVersion", async () => {
    const dataDir = tempDir("armadra-cat-");
    const one = archive("1.0.0");
    register([one.source]);
    const f = fake();
    const i = installer(f.runner, dataDir, { download: memory(one.data) });
    i.start("acp:demo", { target: "cli" });
    const done = await i.settled("acp:demo", "cli");
    expect(done).toMatchObject({
      state: "succeeded",
      source: "archive",
      package: "acp:demo@1.0.0",
      progress: { downloaded: one.data.length, total: one.data.length },
    });
    expect(
      JSON.parse(
        readFileSync(join(dataDir, "agents", "demo", "current.json"), "utf8"),
      ),
    ).toMatchObject({ version: "1.0.0" });

    // 换成 2.0.0 的条目再装。
    added.splice(0).forEach((e) => catalog.splice(catalog.indexOf(e), 1));
    const two = archive("2.0.0");
    register([two.source]);
    const j = installer(f.runner, dataDir, {
      download: memory(two.data),
      probe: () => false,
    });
    j.start("acp:demo", { target: "cli" });
    const upgraded = await j.settled("acp:demo", "cli");
    expect(upgraded).toMatchObject({
      state: "succeeded",
      previousVersion: "1.0.0",
    });
    expect(readdirSync(join(dataDir, "agents", "demo")).sort()).toEqual([
      "1.0.0",
      "2.0.0",
      "current.json",
    ]);
    j.start("acp:demo", { target: "cli", rollback: true });
    const rolled = await j.settled("acp:demo", "cli");
    expect(rolled).toMatchObject({
      state: "succeeded",
      rollback: true,
      previousVersion: "2.0.0",
    });
    expect(
      JSON.parse(
        readFileSync(join(dataDir, "agents", "demo", "current.json"), "utf8"),
      ).version,
    ).toBe("1.0.0");
  });

  it("没有本机资产：install_unsupported_platform，不下载", async () => {
    const one = archive("1.0.0");
    register([
      {
        ...one.source,
        assets: { "darwin-arm64": one.source.assets["linux-x64"] },
      },
    ]);
    let called = 0;
    const i = installer(fake().runner, tempDir("armadra-cat-"), {
      download: async () => {
        called += 1;
      },
    });
    i.start("acp:demo", { target: "cli" });
    const done = await i.settled("acp:demo", "cli");
    expect(done.failure?.code).toBe("install_unsupported_platform");
    expect(called).toBe(0);
  });

  it("sha256 不等：install_checksum_mismatch；装后验证失败：install_verify_failed", async () => {
    const one = archive("1.0.0");
    register([one.source]);
    const dir = tempDir("armadra-cat-");
    const bad = installer(fake().runner, dir, {
      download: memory(Buffer.from("not the archive")),
    });
    bad.start("acp:demo", { target: "cli" });
    expect((await bad.settled("acp:demo", "cli")).failure?.code).toBe(
      "install_checksum_mismatch",
    );
    const broken = installer(fake(() => ({ code: 1 })).runner, dir, {
      download: memory(one.data),
    });
    broken.start("acp:demo", { target: "cli" });
    const done = await broken.settled("acp:demo", "cli");
    expect(done.failure?.code).toBe("install_verify_failed");
    expect(readdirSync(join(dir, "agents", "demo"))).toEqual([]);
  });
});
