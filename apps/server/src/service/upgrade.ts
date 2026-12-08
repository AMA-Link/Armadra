import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  type Stats,
  chmodSync,
  closeSync,
  copyFileSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";

/**
 * 就地升级：先把候选查个遍，再旁写改名替换，失败就放回去。
 *
 * 顺序是这条命令的全部内容，所以写在这里：
 *
 *   1. **查文件本身**（还没有执行它）：绝对路径、真的普通文件（不是符号链接
 *      ——链接的目标可以在检查与拷贝之间被换掉）、非空、Unix 上原生可执行文件
 *      有执行位（`.js`/`.cjs`/`.mjs` 脚本由当前 Node 运行，不要求）、
 *      group/other 没有写位（否则别的账号能在检查之后改它）。
 *   2. **查哈希**（给了 `--checksum-file` 就必须对上）。
 *   3. **查它自报的身份**：在一个有超时、无 stdin、输出有上限的子进程里跑
 *      `version --output json`，组件名必须是自己，`--expect-version` 给了就必须
 *      逐字相等。这一步会执行候选，所以它排在第 1、2 步之后。
 *   4. **没有 `--confirm` 到此为止**，只打印计划。磁盘上一个字节都没动。
 *   5. **替换**：拷到目标旁边、fsync、改名把现役那个挪成 `<目标>.previous`、
 *      再把新的改名成目标。Windows 不允许覆盖正在执行的镜像但允许改名，这也是
 *      `.previous` 存在的原因——它就是回滚要回到的那一份。
 *
 * `main.js` 不是孤零零一个文件：Sentry、邮件与 ACME 被拆成它旁边 `chunks/` 里的
 * 懒加载分块，所以替换与回滚把 `main.js` 和 `chunks/` 当成一个单元：
 *
 *   * 候选旁边有 `chunks/` 就整个拷过去；候选旁边没有（单文件的老构建，所有依赖
 *     都内联在 `main.js` 里）就让目标也没有——旧版本的分块与新 `main.js` 不是同
 *     一次构建的产物，留着只会误导。换下来的 `chunks/` 同样改名成
 *     `chunks.previous`，回滚时一并放回。
 *   * 目标原本没有 `chunks/`（老安装）：不存在 `chunks.previous`，回滚就是把新
 *     的 `chunks/` 改名成 `chunks.failed` 并让它不存在，回到升级前的布局。
 *   * 候选的 `main.js` 引用了 `./chunks/*.cjs` 却没有 `chunks/` 同级目录（只拷了
 *     一个文件）：在动磁盘之前拒绝，否则升级后 Sentry、邮件、ACME 续期会
 *     module-not-found。
 *   * 任何一步失败，两样东西都按逆序放回。
 */

export const COMPONENT_NAME = "armadra-server";
export const PREVIOUS_SUFFIX = ".previous";
export const FAILED_SUFFIX = ".failed";
export const CHUNKS_DIR = "chunks";

const PROBE_TIMEOUT_MS = 10_000;
const MAX_PROBE_OUTPUT = 64 << 10;

export class UpgradeRefused extends Error {
  readonly name = "UpgradeRefused";
  constructor(message: string) {
    super(`升级被拒绝：${message}`);
  }
}

export interface CandidateReport {
  readonly component: string;
  readonly version: string;
  readonly node?: string;
}

export function verifyCandidate(path: string): Stats {
  if (!isAbsolute(path)) throw new UpgradeRefused("--binary 必须是绝对路径");
  let info: Stats;
  try {
    info = lstatSync(path);
  } catch {
    throw new UpgradeRefused(`候选不存在：${path}`);
  }
  if (info.isSymbolicLink()) throw new UpgradeRefused("候选是一个符号链接");
  if (!info.isFile()) throw new UpgradeRefused("候选不是一个普通文件");
  if (info.size === 0) throw new UpgradeRefused("候选是空文件");
  if (process.platform !== "win32") {
    const mode = info.mode & 0o777;
    // 脚本候选由当前 Node 解释执行（见 `probe`），构建产物本来就是 0644；
    // 只有原生可执行文件才要求执行位。
    if (!isScript(path) && (mode & 0o111) === 0) {
      throw new UpgradeRefused("候选没有执行位");
    }
    if ((mode & 0o022) !== 0) {
      throw new UpgradeRefused("候选对别的账号可写");
    }
  }
  return info;
}

/**
 * 校验文件里那一行 `<十六进制>  <文件名>`（`sha256sum` 的格式）。文件名那一栏
 * 只做提示，真正比的是内容的摘要。
 */
export function verifyChecksum(path: string, checksumFile: string): string {
  const raw = readFileSync(checksumFile, "utf8").trim();
  const match = /^([0-9a-fA-F]{64})\s+\*?(\S.*)$/.exec(
    raw.split("\n")[0] ?? "",
  );
  if (match === null) {
    throw new UpgradeRefused("校验文件不是 `<sha256>  <文件名>` 的形状");
  }
  const expected = (match[1] as string).toLowerCase();
  const digest = createHash("sha256").update(readFileSync(path)).digest("hex");
  if (digest !== expected) {
    throw new UpgradeRefused(
      `候选的 sha256 是 ${digest}，校验文件说的是 ${expected}`,
    );
  }
  return digest;
}

/** `out/main.js` 这类脚本没有 shebang，只能交给 Node 解释，不能直接执行。 */
export function isScript(path: string): boolean {
  return /\.(c|m)?js$/i.test(path);
}

/** 在一个有边界的子进程里问候选「你是谁」。 */
export function probe(path: string): Promise<CandidateReport> {
  const args = ["version", "--output", "json"];
  const [file, argv] = isScript(path)
    ? [process.execPath, [path, ...args]]
    : [path, args];
  return new Promise((done, failed) => {
    execFile(
      file,
      argv,
      {
        timeout: PROBE_TIMEOUT_MS,
        maxBuffer: MAX_PROBE_OUTPUT,
        // 候选此刻仍是一个未经验证的可执行文件：不给数据目录，不给网络参数，
        // 环境只留下一个跑得起来的最小集合。
        env: {
          PATH: process.env.PATH ?? "",
          ...(process.env.SYSTEMROOT === undefined
            ? {}
            : { SYSTEMROOT: process.env.SYSTEMROOT }),
        },
      },
      (error, stdout) => {
        if (error !== null) {
          failed(
            new UpgradeRefused(`候选没有报出自己的版本：${error.message}`),
          );
          return;
        }
        let parsed: CandidateReport;
        try {
          parsed = JSON.parse(stdout.trim()) as CandidateReport;
        } catch {
          failed(new UpgradeRefused("候选的版本报告不是预期的文档"));
          return;
        }
        if (parsed.component !== COMPONENT_NAME) {
          failed(new UpgradeRefused(`候选自称是 ${String(parsed.component)}`));
          return;
        }
        done(parsed);
      },
    );
  });
}

export function checkVersion(
  report: CandidateReport,
  expected: string | undefined,
): void {
  if (expected !== undefined && report.version !== expected) {
    throw new UpgradeRefused(
      `候选报的是 ${report.version}，--expect-version 要的是 ${expected}`,
    );
  }
}

const CHUNK_REFERENCE = /\bchunks\/[\w.-]+\.cjs/;

/**
 * 候选旁边的 `chunks/`。没有答 `undefined`；是符号链接或里面有链接、特殊文件
 * 就拒绝；候选正文引用了分块而它不在就拒绝。
 */
export function candidateChunks(candidate: string): string | undefined {
  const directory = join(dirname(candidate), CHUNKS_DIR);
  let info: Stats | undefined;
  try {
    info = lstatSync(directory);
  } catch {
    info = undefined;
  }
  if (info === undefined) {
    if (CHUNK_REFERENCE.test(readFileSync(candidate, "latin1"))) {
      throw new UpgradeRefused(
        `候选引用了 ${CHUNKS_DIR}/ 里的分块，但 ${directory} 不存在；把整个 out 目录一起放过去`,
      );
    }
    return undefined;
  }
  if (!info.isDirectory()) {
    throw new UpgradeRefused(`${directory} 不是目录`);
  }
  assertPlainTree(directory);
  return directory;
}

function assertPlainTree(directory: string): void {
  for (const name of readdirSync(directory)) {
    const full = join(directory, name);
    const info = lstatSync(full);
    if (info.isDirectory()) assertPlainTree(full);
    else if (!info.isFile()) {
      throw new UpgradeRefused(`${full} 不是普通文件或目录`);
    }
  }
}

function fsyncPath(path: string): void {
  const handle = openSync(path, "r+");
  try {
    fsyncSync(handle);
  } finally {
    closeSync(handle);
  }
}

function copyTree(from: string, to: string): void {
  mkdirSync(to, { recursive: true });
  for (const name of readdirSync(from)) {
    const source = join(from, name);
    const destination = join(to, name);
    if (lstatSync(source).isDirectory()) copyTree(source, destination);
    else {
      copyFileSync(source, destination);
      fsyncPath(destination);
    }
  }
}

function exists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * 旁写、改名、失败回滚：`main.js` 与旁边的 `chunks/` 一个单元。返回换下来的
 * `main.js` 在哪儿（`chunks/` 换下来的在同目录 `chunks.previous`）。
 */
export function replace(candidate: string, target: string): string {
  const info = lstatSync(target);
  if (!info.isFile()) {
    throw new UpgradeRefused("装着的那个不是普通文件");
  }
  const sourceChunks = candidateChunks(candidate);
  const home = dirname(target);
  const staged = join(home, `${basename(target)}.next-${process.pid}`);
  const stagedChunks = join(home, `${CHUNKS_DIR}.next-${process.pid}`);
  const liveChunks = join(home, CHUNKS_DIR);
  const previous = target + PREVIOUS_SUFFIX;
  const previousChunks = liveChunks + PREVIOUS_SUFFIX;
  const cleanStaged = (): void => {
    rmSync(staged, { force: true });
    rmSync(stagedChunks, { recursive: true, force: true });
  };
  cleanStaged();
  try {
    copyFileSync(candidate, staged);
    fsyncPath(staged);
    const mode =
      (info.mode & 0o777) | (process.platform === "win32" ? 0 : 0o100);
    chmodSync(staged, mode);
    if (sourceChunks !== undefined) copyTree(sourceChunks, stagedChunks);
  } catch (error) {
    cleanStaged();
    throw error;
  }
  rmSync(previous, { force: true });
  rmSync(previousChunks, { recursive: true, force: true });
  let movedMain = false;
  let movedChunks = false;
  let placedChunks = false;
  try {
    renameSync(target, previous);
    movedMain = true;
    if (exists(liveChunks)) {
      renameSync(liveChunks, previousChunks);
      movedChunks = true;
    }
    if (sourceChunks !== undefined) {
      renameSync(stagedChunks, liveChunks);
      placedChunks = true;
    }
    renameSync(staged, target);
  } catch (error) {
    // 按逆序把能跑的那一套放回去，再报告失败。
    if (placedChunks) rmSync(liveChunks, { recursive: true, force: true });
    if (movedChunks) renameSync(previousChunks, liveChunks);
    if (movedMain) renameSync(previous, target);
    cleanStaged();
    throw error;
  }
  return previous;
}

/**
 * 回到上一次换下来的那一份（`main.js` 与 `chunks/` 一起）。失败的那一套改名留
 * 下，不删——它是唯一的证据。上一份没有 `chunks/`（老安装）就让 `chunks/` 不
 * 存在。
 */
export function rollback(target: string): string {
  const previous = target + PREVIOUS_SUFFIX;
  let info: Stats;
  try {
    info = lstatSync(previous);
  } catch {
    throw new UpgradeRefused(`${target} 没有可回滚的上一份`);
  }
  if (!info.isFile()) {
    throw new UpgradeRefused(`${previous} 不是普通文件`);
  }
  const home = dirname(target);
  const liveChunks = join(home, CHUNKS_DIR);
  const previousChunks = liveChunks + PREVIOUS_SUFFIX;
  const failedChunks = liveChunks + FAILED_SUFFIX;
  const failed = target + FAILED_SUFFIX;
  rmSync(failed, { force: true });
  rmSync(failedChunks, { recursive: true, force: true });
  let movedMain = false;
  let movedChunks = false;
  let restoredChunks = false;
  try {
    try {
      renameSync(target, failed);
      movedMain = true;
    } catch {
      // 目标已经不在了：直接把上一份放回去。
    }
    if (exists(liveChunks)) {
      renameSync(liveChunks, failedChunks);
      movedChunks = true;
    }
    if (exists(previousChunks)) {
      renameSync(previousChunks, liveChunks);
      restoredChunks = true;
    }
    renameSync(previous, target);
  } catch (error) {
    if (restoredChunks) renameSync(liveChunks, previousChunks);
    if (movedChunks) renameSync(failedChunks, liveChunks);
    if (movedMain) renameSync(failed, target);
    throw error;
  }
  return failed;
}

export function rollbackAvailable(target: string): boolean {
  try {
    return lstatSync(target + PREVIOUS_SUFFIX).isFile();
  } catch {
    return false;
  }
}
