/**
 * 起会话前核对 CLI 本体的版本（AMA-Link/Armadra#710）。
 *
 * 适配器跑的是 PATH 上的那个 CLI；CLI 低于适配器要的版本时，适配器往往不报错，
 * 而是等一个旧 CLI 永远不会答的命令，会话挂到 `session/new` 的截止才报超时，页面
 * 只看到「启动超时」。哪家要多新由 `@armadra/shared` 的 `ACP_CLI_FLOOR` 登记，
 * 这里只负责问版本与比较：
 *
 *   * 没登记的家不核对；
 *   * 问不出版本（程序没跑起来、输出读不懂）不拦——问不出来不等于过旧；
 *   * 只在版本确实低于下限时答 `acp_cli_outdated`，`details` 带已装版本、最低版本
 *     与应装的包。
 *
 * 版本按「程序路径 + 文件修改时间 + 大小」记在内存里，升级（文件换了）立刻重问，
 * 不靠一天一次的探测缓存。只记「够新」的结论：过旧的不记，每次都重问——版本管理器
 * 的 shim 升级后路径、时间、大小都不变，记着「过旧」会一直拦到重启 core。
 *
 * 预发布（`x.y.z-beta.n`）排在同号正式版之前：恰好是下限的预发布也算过旧。
 */

import { statSync } from "node:fs";

import {
  type AcpCliFloor,
  acpCliFloor,
  catalogAgent,
  floorHint,
  compareVersions,
  parseCliVersion,
  versionInRange,
} from "@armadra/shared";

import { runVersion } from "../agent/probe";
import {
  AGENT_REGISTRY,
  resolveCatalogProgram,
  resolveCommand,
} from "../agent/registry";
import { agentPath } from "../terminal/environment";
import { AcpError } from "./client";

export type CliVersionRunner = (
  program: string,
  env: NodeJS.ProcessEnv,
) => Promise<string | undefined>;

const known = new Map<string, string>();

/** 测试用：忘掉记着的版本。 */
export function forgetCliVersions(): void {
  known.clear();
}

function stamp(program: string): string {
  try {
    const stat = statSync(program);
    return `${program}:${stat.mtimeMs}:${stat.size}`;
  } catch {
    return program;
  }
}

/** `--version` 输出里的版本；带预发布后缀的连后缀一起留（`0.81.0-beta.2`）。 */
function versionOf(output: string): string | undefined {
  const base = parseCliVersion(output);
  if (base === null) return undefined;
  const pre = /\d+\.\d+\.\d+-([0-9A-Za-z][0-9A-Za-z.-]*)/.exec(output);
  return pre !== null && pre[0].startsWith(base) ? pre[0] : base;
}

/** 这家的版本下限：内置查共享登记，目录家取条目的 `cli.floor`（设计 §2.3）。 */
function floorOf(agentId: string): AcpCliFloor | undefined {
  const entry = catalogAgent(agentId);
  if (entry === undefined) return acpCliFloor(agentId);
  return entry.cli.floor === undefined
    ? undefined
    : {
        minVersion: entry.cli.floor,
        ...(entry.cli.updateCommand === undefined
          ? {}
          : { updateCommand: entry.cli.updateCommand }),
      };
}

/** 低于下限的详情；预发布按低于同号正式版算。 */
function outdatedOf(agentId: string, version: string | undefined) {
  const floor = floorOf(agentId);
  if (floor === undefined || version === undefined) return undefined;
  if (!/^\d+\.\d+/.test(version)) return undefined;
  if (compareVersions(version, floor.minVersion) < 0) {
    return {
      agentId,
      installed: version,
      minimum: floor.minVersion,
      ...floorHint(floor),
    };
  }
  const dash = version.indexOf("-");
  if (dash < 0) return undefined;
  if (compareVersions(version.slice(0, dash), floor.minVersion) !== 0) {
    return undefined;
  }
  return {
    agentId,
    installed: version,
    minimum: floor.minVersion,
    ...floorHint(floor),
  };
}

/**
 * 低于下限的错误：有 npm 包指向包，没有包的 CLI 指向它自己的升级命令。登记里没写
 * 升级命令时兜底成 `<程序> update`，**消息与 `details` 用同一个值**——页面只读
 * `details`，两边不一致它就没有一句可说。
 */
export function outdatedError(
  launchCmd: string,
  outdated: NonNullable<ReturnType<typeof outdatedOf>>,
): AcpError {
  const updateCommand =
    outdated.package === undefined
      ? (outdated.updateCommand ?? `${launchCmd} update`)
      : outdated.updateCommand;
  return new AcpError(
    "acp_cli_outdated",
    `${launchCmd} ${outdated.installed} is older than the ${outdated.minimum} the ACP bridge needs; ${
      outdated.package === undefined
        ? `run ${updateCommand}`
        : `install ${outdated.package}`
    }`,
    {
      agentId: outdated.agentId,
      installed: outdated.installed,
      minimum: outdated.minimum,
      ...(outdated.package === undefined ? {} : { package: outdated.package }),
      ...(updateCommand === undefined ? {} : { updateCommand }),
    },
  );
}

/**
 * 这家的 CLI 够不够新。没登记、没装、问不出版本都答 `undefined`（放行）；
 * 低于下限答 {@link AcpError}。
 */
export async function checkCliFloor(
  agentId: string,
  ambient: NodeJS.ProcessEnv = process.env,
  run: CliVersionRunner = runVersion,
): Promise<AcpError | undefined> {
  if (floorOf(agentId) === undefined) return undefined;
  const entry = catalogAgent(agentId);
  const launchCmd =
    entry?.launch.program ??
    AGENT_REGISTRY.find((definition) => definition.id === agentId)?.launchCmd;
  if (launchCmd === undefined) return undefined;
  const program =
    entry === undefined
      ? resolveCommand(launchCmd, ambient)
      : resolveCatalogProgram(entry, ambient);
  if (program === undefined) return undefined;
  const key = stamp(program);
  let version = known.get(key);
  if (version === undefined) {
    const output = await run(program, {
      ...ambient,
      PATH: agentPath(ambient),
    });
    version = output === undefined ? undefined : versionOf(output);
  }
  const outdated = outdatedOf(agentId, version);
  // 只记够新的：过旧的下一次重问（升级可能就发生在两次之间）。
  if (outdated === undefined && version !== undefined) known.set(key, version);
  if (outdated === undefined) return undefined;
  return outdatedError(launchCmd, outdated);
}

/**
 * 目录家要的 Node 区间（设计 §5.2）：包型 CLI 的 `#!/usr/bin/env node` 解析到的是
 * PATH 上的那个 `node`。不满足答 `acp_node_outdated`（不起进程）；条目没写 `node`、
 * PATH 上没有 `node`、问不出版本都放行——问不出来不等于过旧。
 */
export async function checkCatalogNode(
  agentId: string,
  ambient: NodeJS.ProcessEnv = process.env,
  run: CliVersionRunner = runVersion,
): Promise<AcpError | undefined> {
  const required = catalogAgent(agentId)?.node;
  if (required === undefined) return undefined;
  const env = { ...ambient, PATH: agentPath(ambient) };
  const program = resolveCommand("node", env);
  if (program === undefined) return undefined;
  const key = `node:${stamp(program)}`;
  let version = known.get(key);
  if (version === undefined) {
    const output = await run(program, env);
    version = output === undefined ? undefined : versionOf(output);
  }
  if (
    version === undefined ||
    versionInRange(version.split("-")[0] as string, required)
  ) {
    if (version !== undefined) known.set(key, version);
    return undefined;
  }
  return new AcpError(
    "acp_node_outdated",
    `${agentId} needs Node ${required}, but ${version} is on PATH; install a matching Node`,
    { agentId, installed: version, required },
  );
}
