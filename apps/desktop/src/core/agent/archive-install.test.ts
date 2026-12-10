import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { ArchiveAsset } from "@armadra/shared";

import { tempDir } from "../testing/temp-dir";
import {
  type Downloader,
  ArchiveInstallError,
  archiveHostsOf,
  assertDownloadUrl,
  httpDownloader,
  installArchive,
  installedArchiveBin,
  readCurrent,
  rollbackArchive,
} from "./archive-install";
import { sha256, tarGz, zip } from "./archive-test-kit";
import { spawnRunner, type InstallRunner } from "./adapter-install";

const onUnix = process.platform !== "win32";

const okRunner: InstallRunner = () => ({
  done: Promise.resolve({ exitCode: 0 }),
  kill: () => undefined,
});
const badRunner: InstallRunner = () => ({
  done: Promise.resolve({ exitCode: 1 }),
  kill: () => undefined,
});

function memory(data: Buffer): Downloader {
  return async (request) => {
    writeFileSync(request.dest, data);
    request.onProgress(data.length, data.length);
  };
}

function bundle(version: string, extra = "") {
  const data = tarGz([
    { name: "cli", kind: "dir" },
    {
      name: "cli/tool",
      content: `#!/bin/sh\necho ${version}${extra}\n`,
      mode: 0o755,
    },
  ]);
  const asset: ArchiveAsset = {
    url: "https://downloads.invalid/tool.tar.gz",
    sha256: sha256(data),
    format: "tar.gz",
    bin: "cli/tool",
  };
  return { data, asset };
}

function setup() {
  const dataDir = tempDir("armadra-archive-");
  return { dataDir, dir: join(dataDir, "agents", "demo") };
}

const base = (dataDir: string, version: string, asset: ArchiveAsset) => ({
  agentId: "acp:demo",
  version,
  asset,
  dataDir,
  env: {},
});

describe("安装", () => {
  it("下载、校验、解包、验证，写 current.json，临时文件清掉", async () => {
    const { dataDir, dir } = setup();
    const { data, asset } = bundle("1.0.0");
    const progress: number[] = [];
    const result = await installArchive({
      ...base(dataDir, "1.0.0", asset),
      runner: okRunner,
      download: memory(data),
      onProgress: (n) => progress.push(n),
    });
    expect(result).toEqual({ version: "1.0.0" });
    expect(progress).toEqual([data.length]);
    expect(await readCurrent(dataDir, "acp:demo")).toEqual({
      version: "1.0.0",
      bin: "cli/tool",
    });
    expect(installedArchiveBin(dataDir, "acp:demo")).toBe(
      join(dir, "1.0.0", "cli", "tool"),
    );
    expect(readdirSync(join(dataDir, "agents", ".tmp"))).toEqual([]);
    expect(readdirSync(dir).sort()).toEqual(["1.0.0", "current.json"]);
  });

  it("sha256 不等：install_checksum_mismatch，不解包，文件删掉", async () => {
    const { dataDir, dir } = setup();
    const { data, asset } = bundle("1.0.0");
    const run = installArchive({
      ...base(dataDir, "1.0.0", { ...asset, sha256: "0".repeat(64) }),
      runner: okRunner,
      download: memory(data),
    });
    await expect(run).rejects.toMatchObject({
      code: "install_checksum_mismatch",
    });
    expect(readdirSync(dir)).toEqual([]);
    expect(readdirSync(join(dataDir, "agents", ".tmp"))).toEqual([]);
  });

  it("http 地址与不合法的 sha256 不下载", async () => {
    const { dataDir } = setup();
    const { asset } = bundle("1.0.0");
    let called = 0;
    const download: Downloader = async () => {
      called += 1;
    };
    await expect(
      installArchive({
        ...base(dataDir, "1.0.0", {
          ...asset,
          url: "http://downloads.invalid/x",
        }),
        runner: okRunner,
        download,
      }),
    ).rejects.toThrow(/https/);
    await expect(
      installArchive({
        ...base(dataDir, "1.0.0", { ...asset, sha256: "ABC" }),
        runner: okRunner,
        download,
      }),
    ).rejects.toMatchObject({ code: "install_checksum_mismatch" });
    expect(called).toBe(0);
  });

  it("路径穿越的归档：校验通过也被拒，保持原状", async () => {
    const { dataDir, dir } = setup();
    const data = tarGz([{ name: "../escape", content: "x" }]);
    await expect(
      installArchive({
        ...base(dataDir, "1.0.0", {
          url: "https://downloads.invalid/a",
          sha256: sha256(data),
          format: "tar.gz",
          bin: "tool",
        }),
        runner: okRunner,
        download: memory(data),
      }),
    ).rejects.toThrow(/解包失败/);
    expect(readdirSync(dir)).toEqual([]);
    expect(existsSync(join(dataDir, "agents", "escape"))).toBe(false);
  });

  it.runIf(onUnix)("符号链接指向目录外的归档被拒", async () => {
    const { dataDir } = setup();
    const data = zip([{ name: "l", kind: "symlink", target: "../../x" }]);
    await expect(
      installArchive({
        ...base(dataDir, "1.0.0", {
          url: "https://downloads.invalid/a",
          sha256: sha256(data),
          format: "zip",
          bin: "l",
        }),
        runner: okRunner,
        download: memory(data),
      }),
    ).rejects.toThrow(/目录外/);
  });

  it("bin 不存在：install_verify_failed，版本目录不留", async () => {
    const { dataDir, dir } = setup();
    const { data, asset } = bundle("1.0.0");
    await expect(
      installArchive({
        ...base(dataDir, "1.0.0", { ...asset, bin: "cli/missing" }),
        runner: okRunner,
        download: memory(data),
      }),
    ).rejects.toMatchObject({ code: "install_verify_failed" });
    expect(readdirSync(dir)).toEqual([]);
  });

  it("bin 是目录不算", async () => {
    const { dataDir } = setup();
    const { data, asset } = bundle("1.0.0");
    await expect(
      installArchive({
        ...base(dataDir, "1.0.0", { ...asset, bin: "cli" }),
        runner: okRunner,
        download: memory(data),
      }),
    ).rejects.toMatchObject({ code: "install_verify_failed" });
  });

  it("装后验证失败：删掉新版本，current.json 仍指旧版本", async () => {
    const { dataDir, dir } = setup();
    const one = bundle("1.0.0");
    await installArchive({
      ...base(dataDir, "1.0.0", one.asset),
      runner: okRunner,
      download: memory(one.data),
    });
    const two = bundle("2.0.0");
    await expect(
      installArchive({
        ...base(dataDir, "2.0.0", two.asset),
        runner: badRunner,
        download: memory(two.data),
      }),
    ).rejects.toMatchObject({ code: "install_verify_failed" });
    expect(readdirSync(dir).sort()).toEqual(["1.0.0", "current.json"]);
    expect((await readCurrent(dataDir, "acp:demo"))?.version).toBe("1.0.0");
  });

  it("同版本重装验证失败：旧目录原样挪回", async () => {
    const { dataDir, dir } = setup();
    const one = bundle("1.0.0");
    await installArchive({
      ...base(dataDir, "1.0.0", one.asset),
      runner: okRunner,
      download: memory(one.data),
    });
    const again = bundle("1.0.0", " changed");
    await expect(
      installArchive({
        ...base(dataDir, "1.0.0", again.asset),
        runner: badRunner,
        download: memory(again.data),
      }),
    ).rejects.toBeInstanceOf(ArchiveInstallError);
    expect(
      readFileSync(join(dir, "1.0.0", "cli", "tool"), "utf8"),
    ).not.toContain("changed");
    expect(readdirSync(dir).sort()).toEqual(["1.0.0", "current.json"]);
  });

  it("升级只留当前与上一版本；回滚把 current.json 指回去，可再换回", async () => {
    const { dataDir, dir } = setup();
    for (const version of ["1.0.0", "2.0.0", "3.0.0"]) {
      const b = bundle(version);
      await installArchive({
        ...base(dataDir, version, b.asset),
        runner: okRunner,
        download: memory(b.data),
      });
    }
    expect(readdirSync(dir).sort()).toEqual(["2.0.0", "3.0.0", "current.json"]);
    const rolled = await rollbackArchive({
      agentId: "acp:demo",
      dataDir,
      runner: okRunner,
      env: {},
    });
    expect(rolled).toEqual({ version: "2.0.0", previousVersion: "3.0.0" });
    expect((await readCurrent(dataDir, "acp:demo"))?.version).toBe("2.0.0");
    await rollbackArchive({
      agentId: "acp:demo",
      dataDir,
      runner: okRunner,
      env: {},
    });
    expect((await readCurrent(dataDir, "acp:demo"))?.version).toBe("3.0.0");
  });

  it("没有上一版本或上一版本起不来：回滚被拒，不改 current.json", async () => {
    const { dataDir } = setup();
    const one = bundle("1.0.0");
    await installArchive({
      ...base(dataDir, "1.0.0", one.asset),
      runner: okRunner,
      download: memory(one.data),
    });
    await expect(
      rollbackArchive({
        agentId: "acp:demo",
        dataDir,
        runner: okRunner,
        env: {},
      }),
    ).rejects.toMatchObject({ code: "install_verify_failed" });
    const two = bundle("2.0.0");
    await installArchive({
      ...base(dataDir, "2.0.0", two.asset),
      runner: okRunner,
      download: memory(two.data),
    });
    await expect(
      rollbackArchive({
        agentId: "acp:demo",
        dataDir,
        runner: badRunner,
        env: {},
      }),
    ).rejects.toMatchObject({ code: "install_verify_failed" });
    expect((await readCurrent(dataDir, "acp:demo"))?.version).toBe("2.0.0");
  });
});

describe("下载地址与主机名单", () => {
  it("只认 https；回环 http 要显式放行；账号口令拒绝", () => {
    expect(assertDownloadUrl("https://a.invalid/x", false).hostname).toBe(
      "a.invalid",
    );
    expect(() => assertDownloadUrl("http://a.invalid/x", false)).toThrow(
      /https/,
    );
    expect(() => assertDownloadUrl("http://a.invalid/x", true)).toThrow(
      /https/,
    );
    expect(() => assertDownloadUrl("http://127.0.0.1/x", false)).toThrow(
      /https/,
    );
    expect(assertDownloadUrl("http://127.0.0.1:1/x", true).protocol).toBe(
      "http:",
    );
    expect(() => assertDownloadUrl("https://u:p@a.invalid/x", false)).toThrow();
    expect(() => assertDownloadUrl("file:///etc/passwd", true)).toThrow();
  });

  it("archiveHostsOf 从条目的归档地址派生，去重排序", () => {
    const asset = (url: string): ArchiveAsset => ({
      url,
      sha256: "0".repeat(64),
      format: "zip",
      bin: "x",
    });
    expect(
      archiveHostsOf([
        { install: [{ kind: "detect" }, { kind: "npm", package: "p" }] },
        {
          install: [
            {
              kind: "archive",
              version: "1",
              assets: {
                a: asset("https://B.invalid/x"),
                b: asset("https://a.invalid/y"),
              },
            },
          ],
        },
      ]),
    ).toEqual(["a.invalid", "b.invalid"]);
  });
});

/** 探针：回环静态服务给假归档，真下载、真解包、真跑 `--version`。 */
describe("回环服务（探针）", () => {
  const servers: ReturnType<typeof createServer>[] = [];
  afterEach(() => {
    for (const server of servers.splice(0)) server.close();
  });

  async function serve(
    handler: Parameters<typeof createServer>[1],
  ): Promise<string> {
    const server = createServer(handler);
    servers.push(server);
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  it.runIf(onUnix)("装、验证、回滚各一次", async () => {
    const { dataDir } = setup();
    const files = new Map<string, Buffer>();
    const origin = await serve((request, response) => {
      const body = files.get(request.url ?? "");
      if (body === undefined) {
        response.writeHead(404).end();
        return;
      }
      response.writeHead(200, { "content-length": body.length }).end(body);
    });
    const install = async (version: string) => {
      const b = bundle(version);
      files.set(`/${version}.tar.gz`, b.data);
      return installArchive({
        ...base(dataDir, version, {
          ...b.asset,
          url: `${origin}/${version}.tar.gz`,
        }),
        runner: spawnRunner,
        env: process.env,
        allowLoopbackHttp: true,
      });
    };
    await install("1.0.0");
    await install("2.0.0");
    expect((await readCurrent(dataDir, "acp:demo"))?.version).toBe("2.0.0");
    const out = await rollbackArchive({
      agentId: "acp:demo",
      dataDir,
      runner: spawnRunner,
      env: process.env,
    });
    expect(out.version).toBe("1.0.0");
    expect(installedArchiveBin(dataDir, "acp:demo")).toContain(
      join("1.0.0", "cli"),
    );
  });

  it("超大：Content-Length 超限与边下边超限都拒；超时按 adapter_install_timeout", async () => {
    const { dataDir } = setup();
    const origin = await serve((request, response) => {
      if (request.url === "/stream") {
        response.writeHead(200);
        response.write(Buffer.alloc(4096));
        response.write(Buffer.alloc(4096));
        return;
      }
      if (request.url === "/hang") {
        response.writeHead(200);
        response.write("x");
        return;
      }
      response.writeHead(200, { "content-length": 1_000_000 });
      response.end(Buffer.alloc(1_000_000));
    });
    const request = (path: string, extra = {}) => ({
      url: `${origin}${path}`,
      dest: join(dataDir, "dl"),
      maxBytes: 1000,
      timeoutMs: 5000,
      allowLoopbackHttp: true,
      onProgress: () => undefined,
      ...extra,
    });
    await expect(httpDownloader(request("/big"))).rejects.toThrow(/上限/);
    await expect(httpDownloader(request("/stream"))).rejects.toThrow(/上限/);
    await expect(
      httpDownloader(request("/hang", { maxBytes: 1e6, timeoutMs: 200 })),
    ).rejects.toMatchObject({ code: "adapter_install_timeout" });
  });

  it("重定向：到 https 以外的地址被拒；回环内的重定向可跟；404 报错", async () => {
    const { dataDir } = setup();
    const origin = await serve((request, response) => {
      if (request.url === "/to-http") {
        response
          .writeHead(302, { location: "http://downloads.invalid/x" })
          .end();
      } else if (request.url === "/ok-hop") {
        response.writeHead(302, { location: "/final" }).end();
      } else if (request.url === "/final") {
        response.writeHead(200).end("data");
      } else {
        response.writeHead(404).end();
      }
    });
    const request = (path: string) => ({
      url: `${origin}${path}`,
      dest: join(dataDir, "dl"),
      maxBytes: 1000,
      timeoutMs: 5000,
      allowLoopbackHttp: true,
      onProgress: () => undefined,
    });
    await expect(httpDownloader(request("/to-http"))).rejects.toThrow(/https/);
    await httpDownloader(request("/ok-hop"));
    expect(readFileSync(join(dataDir, "dl"), "utf8")).toBe("data");
    await expect(httpDownloader(request("/missing"))).rejects.toThrow(/404/);
  });
});
