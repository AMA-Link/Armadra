import { createHash } from "node:crypto";
import { posix, win32 } from "node:path";
import {
  windowsLaunchConfig,
  windowsLauncher,
} from "../../../cli/armadra-hook/launcher";
import { posixQuote } from "../../terminal/shell";
import { render as renderEndpoint } from "../endpoint";
import { CLIENT_NAME } from "./events";
import {
  INJECTED_AGENTS,
  artifactFiles,
  artifactLayout,
  injectionFromLayout,
} from "./inject";
import { launcherFiles } from "./launcher";
import { skillContent } from "./skills";

/**
 * 画布注入的远端那一份：SSH 终端里起的 CLI 读到的插件、扩展、技能、说明与
 * Hook 客户端（docs/design/remote-canvas-injection.md）。
 *
 * 本机那份在 `<数据目录>/integration/<cli>/`（`inject.ts`），路径是控制端这台
 * 机器的；SSH 终端里的 CLI 跑在执行主机上，那些路径在那边不存在。这里按同一套
 * `artifactFiles` 生成同样的产物，只是根换成执行主机上 Worker 答的目录
 * （`<Worker 状态目录>/integration/<版本>/`），路径一律 POSIX，Hook 客户端换成
 * 同步过去的 `armadra-hook.js` 与一个用远端 node 跑它的启动器。
 *
 * 启动行不带任何注入的词：远端每个 CLI 有一个启动器（`run/<cli>`）与一个同名的
 * 垫片（`shims/<cli>`），与本机同一个生成器（`launcher.ts`，
 * docs/design/canvas-launcher.md §6.2）。画布终端的 `PATH` 把垫片目录放在最
 * 前面，垫片从 `PATH` 里去掉自己再委托给启动器；启动器看到 `ARMADRA_NODE_ID`
 * 才在参数后面接上注入的 argv、给 CLI 设注入的变量。于是页面、依赖编排、节能唤醒
 * 拼的都是一行 `claude …`，与远端家目录在哪、同步有没有成功都无关——同步失败时
 * 没有垫片，CLI 照常不带注入启动。Codex 的 Hook 信任靠启动器在同一层 `-c` 里带的
 * 信任记录（`hooks.state`，键按 POSIX 的会话层路径），执行主机上也不写
 * `~/.codex/config.toml`。
 *
 * **win32 执行主机**（`site.platform === "win32"`，docs/armadra/drafts/cross-machine-agents.md
 * §3.3）：路径按 `path.win32` 拼；Hook 客户端的启动器是 `armadra-hook.cmd`，
 * 主机上有 `armadra-hook.exe` 时再加 `.exe` 与 `.launch`；每个 CLI 的 `run\\<cli>.exe`、
 * `shims\\<cli>.exe` 是那台主机自带 `armadra-launch.exe` 的**副本**，二进制不从控制
 * 端同步，由 Worker 的 `integration.materialize` 在本机复制并生成 `.launch`
 * （{@link remoteMaterialization}）；端点文件由 Worker 在开中继管道时自己写——里面
 * 的令牌是每条链路随机的 `relayKey`，控制端永远不生成、不知道它。
 *
 * 纯函数：只根据 Worker 答的位置与控制端这份 Hook 客户端生成文件，不碰磁盘。
 */

/** Worker 为画布注入答的位置（`integration.locate`）。 */
export interface RemoteIntegrationSite {
  /** 注入产物的根目录，绝对路径（POSIX 或 win32，看 {@link platform}）。 */
  readonly root: string;
  /** Worker 自己跑在的那个 node：远端一定有它。 */
  readonly node: string;
  /** POSIX：Worker 为这个控制端开的 Hook 中继 socket。 */
  readonly socket?: string;
  /** win32：Hook 中继的命名管道。 */
  readonly pipe?: string;
  /** 这个控制端的端点文件。 */
  readonly endpointFile: string;
  /** 节点令牌目录。 */
  readonly tokenDir: string;
  /** 主机的平台；缺省（旧 Worker 不答）按 POSIX。 */
  readonly platform?: string;
  /** win32：主机上自带的 `armadra-launch.exe`。 */
  readonly launchExe?: string;
  /** win32：主机上自带的 `armadra-hook.exe`；没有就用 `.cmd`。 */
  readonly hookExe?: string;
  /** `node` 是 Electron 的二进制：启动器要设 `ELECTRON_RUN_AS_NODE`。 */
  readonly electron?: boolean;
}

/** 注入产物路径的规则：由主机平台决定，不由控制端决定。 */
export interface RemoteTarget {
  readonly platform?: string | undefined;
  /** win32：主机上有 `armadra-hook.exe`，Hook 客户端的命令是它。 */
  readonly hookExe?: boolean | undefined;
}

export function targetOf(site: RemoteIntegrationSite): RemoteTarget {
  return { platform: site.platform, hookExe: site.hookExe !== undefined };
}

function isWindows(target: RemoteTarget): boolean {
  return target.platform === "win32";
}

function pathOf(target: RemoteTarget): typeof posix {
  return isWindows(target) ? win32 : posix;
}

/** 一个要落在执行主机上的文件。 */
export interface RemoteFile {
  /** 绝对路径（与主机平台一致），都在 {@link RemoteIntegrationSite.root} 之下。 */
  readonly path: string;
  readonly content: string;
  readonly mode: number;
  readonly sha256: string;
}

/**
 * 端点文件里的令牌。远端不拿控制端 Hook 服务的应用令牌：中继在控制端转发时
 * 换上真的（`remote/integration.ts`），执行主机上只剩这个占位，泄露了也调不动
 * 控制端任何东西——能连上中继 socket 的本来就只有 Worker 所属的那个用户。
 */
export const RELAY_TOKEN = "relay";

/** 垫片所在的目录。 */
export function shimDirectory(root: string, target: RemoteTarget = {}): string {
  return pathOf(target).join(root, "shims");
}

/** 远端 Hook 客户端的启动器路径（win32：`.exe`，主机上没有它就是 `.cmd`）。 */
export function remoteClientBin(
  root: string,
  target: RemoteTarget = {},
): string {
  const name = !isWindows(target)
    ? CLIENT_NAME
    : `${CLIENT_NAME}.${target.hookExe === true ? "exe" : "cmd"}`;
  return pathOf(target).join(root, "bin", name);
}

function digest(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

function file(path: string, content: string, mode = 0o644): RemoteFile {
  return { path, content, mode, sha256: digest(content) };
}

/**
 * 远端的启动器：用 Worker 那个 node 跑同步过去的包。不设
 * `ELECTRON_RUN_AS_NODE`——远端没有 Electron，跑的就是 node。
 */
function launcher(node: string, bundle: string): string {
  return [
    "#!/bin/sh",
    "# Armadra Hook 客户端（执行主机）。由控制端生成，改动会被覆盖。",
    `exec ${posixQuote(node)} ${posixQuote(bundle)} "$@"`,
    "",
  ].join("\n");
}

/** 启动器所在的目录。 */
export function runDirectory(root: string, target: RemoteTarget = {}): string {
  return pathOf(target).join(root, "run");
}

/** 同步到执行主机上的 ama 宿主适配器包（ama 的 profile 里的 `host`）。 */
export function remoteAmaHost(root: string, target: RemoteTarget = {}): string {
  return pathOf(target).join(root, "agent-host", "ama-armadra.cjs");
}

/**
 * win32 主机的启动器：`.cmd` 兜底，永远在；`ELECTRON_RUN_AS_NODE` 照本机的写法
 * 无条件设（普通 node 不认它，无害）。
 */
function windowsClientLauncher(node: string, bundle: string): string {
  return windowsLauncher({ runner: node, bundle });
}

/**
 * 一个 CLI 在执行主机上的产物与注入（G5-06）：`run/<cli>` 启动器接的那份
 * argv / 环境，路径都是那台主机的。ama 的 profile 只在同步了适配器包时写
 * `host`，没有包就不带画布工具起（与本机缺包时一样）。
 */
export function remoteArtifacts(
  root: string,
  agentId: string,
  options: { readonly amaHost?: boolean } & RemoteTarget = {},
): {
  readonly files: Map<string, string>;
  readonly injection: ReturnType<typeof injectionFromLayout>;
} {
  const windows = isWindows(options);
  const join = pathOf(options).join;
  const clientBin = remoteClientBin(root, options);
  const files = artifactFiles(root, agentId, clientBin, {
    join,
    windows,
    amaHost: options.amaHost === true ? remoteAmaHost(root, options) : null,
  });
  const layout = artifactLayout(root, agentId, join);
  const present = (path: string | undefined): path is string =>
    path !== undefined && files.has(path);
  const injection = injectionFromLayout(agentId, layout, clientBin, present, {
    windows,
  });
  return { files, injection };
}

/** `integration.materialize` 的入参（win32 主机上的二进制产物）。 */
export interface RemoteMaterialization {
  /** 要复制成 Hook 客户端 `.exe` 的位置；主机上没有 `armadra-hook.exe` 时没有。 */
  readonly hook?: { readonly path: string };
  readonly launchers: readonly {
    readonly agentId: string;
    readonly runDir: string;
    readonly shimDir: string;
    readonly args: readonly string[];
    readonly env: readonly (readonly [string, string])[];
    readonly placement?: "after" | "before-separator";
  }[];
}

/** 控制端把这份清单也同步成一个文件：它进指纹，入参一变就重做 materialize。 */
const MATERIALIZE_MANIFEST = "launchers.json";

interface Plan {
  readonly files: RemoteFile[];
  readonly materialize?: RemoteMaterialization;
}

function plan(
  site: RemoteIntegrationSite,
  hookBundle: string,
  amaHostBundle?: string,
): Plan {
  const target = targetOf(site);
  const windows = isWindows(target);
  const join = pathOf(target).join;
  const files: RemoteFile[] = [];
  const bundlePath = join(site.root, "cli", `${CLIENT_NAME}.js`);
  const clientBin = remoteClientBin(site.root, target);
  files.push(file(bundlePath, hookBundle));
  if (windows) {
    const cmd = join(site.root, "bin", `${CLIENT_NAME}.cmd`);
    files.push(file(cmd, windowsClientLauncher(site.node, bundlePath), 0o755));
    if (site.hookExe !== undefined) {
      files.push(
        file(
          join(site.root, "bin", `${CLIENT_NAME}.launch`),
          windowsLaunchConfig({ runner: site.node, bundle: bundlePath }),
        ),
      );
    }
    // 端点文件不在这里：Worker 开管道时自己写，令牌是它生成的 relayKey。
  } else {
    files.push(file(clientBin, launcher(site.node, bundlePath), 0o755));
    files.push(
      file(
        site.endpointFile,
        renderEndpoint({
          socket: site.socket as string,
          token: RELAY_TOKEN,
          nodeTokenDir: site.tokenDir,
        }),
        0o600,
      ),
    );
  }
  if (amaHostBundle !== undefined) {
    files.push(file(remoteAmaHost(site.root, target), amaHostBundle));
  }
  const shims = shimDirectory(site.root, target);
  const run = runDirectory(site.root, target);
  const launchers: RemoteMaterialization["launchers"][number][] = [];
  for (const agentId of INJECTED_AGENTS) {
    // ama 也同步（G5-06）：profile、配置、说明与技能，启动器不带密钥兑换——
    // 凭据在执行主机上不兑换（契约 §20），ama 用那台主机上自己的登录。
    const { files: written, injection } = remoteArtifacts(site.root, agentId, {
      amaHost: amaHostBundle !== undefined,
      ...target,
    });
    for (const [path, content] of written) files.push(file(path, content));
    if (injection === undefined) continue;
    if (windows) {
      launchers.push({
        agentId,
        runDir: run,
        shimDir: shims,
        args: injection.args,
        env: injection.env,
        ...(injection.placement === undefined
          ? {}
          : { placement: injection.placement }),
      });
      continue;
    }
    const executables = launcherFiles(
      {
        agentId,
        runDir: run,
        shimDir: shims,
        args: injection.args,
        env: injection.env,
        ...(injection.placement === undefined
          ? {}
          : { placement: injection.placement }),
      },
      posix.join,
    );
    for (const [path, entry] of executables) {
      files.push(file(path, entry.content, entry.mode));
    }
  }
  if (!windows) return { files };
  const materialize: RemoteMaterialization = {
    ...(site.hookExe === undefined ? {} : { hook: { path: clientBin } }),
    launchers,
  };
  files.push(
    file(
      join(site.root, MATERIALIZE_MANIFEST),
      `${JSON.stringify(materialize, null, 2)}\n`,
    ),
  );
  return { files, materialize };
}

/**
 * 执行主机上画布注入的全部文件：每个 CLI 的产物、垫片、Hook 客户端与它的启动器、
 * 这个控制端的端点文件，以及有包时 ama 的宿主适配器。确定性的：同一份输入生成
 * 同样的字节，Worker 按哈希只写变了的。win32 主机上，`.exe` 副本、启动器与垫片
 * 不在这里（见 {@link remoteMaterialization}）。
 */
export function remoteIntegrationFiles(
  site: RemoteIntegrationSite,
  hookBundle: string,
  amaHostBundle?: string,
): RemoteFile[] {
  return plan(site, hookBundle, amaHostBundle).files;
}

/**
 * win32 主机上要 Worker 在本机做的那部分（`integration.materialize` 的入参）；
 * POSIX 主机答 `undefined`。
 */
export function remoteMaterialization(
  site: RemoteIntegrationSite,
  hookBundle: string,
  amaHostBundle?: string,
): RemoteMaterialization | undefined {
  return plan(site, hookBundle, amaHostBundle).materialize;
}

/** 这份注入的指纹：文件列表与每个文件的哈希。控制端据此判断要不要再同步。 */
export function fingerprint(files: readonly RemoteFile[]): string {
  const hash = createHash("sha256");
  for (const entry of [...files].sort((a, b) => a.path.localeCompare(b.path))) {
    hash.update(`${entry.path}\0${entry.mode}\0${entry.sha256}\n`);
  }
  return hash.digest("hex");
}

/** 技能正文还没登记时（协作域没装配）远端也不注入：只有 Hook 没有规则没有意义。 */
export function remoteInjectionReady(): boolean {
  return skillContent() !== undefined;
}
