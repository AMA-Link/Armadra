import { spawn, spawnSync } from "node:child_process";

import type { IntegrationCheck } from "./integration-store";

/**
 * 汇合后的检查命令（设计稿 §4.6，契约 §138.7）：命令只取人写在设置里的值，在集成
 * 检出里经登录 shell 跑，超时 10 分钟，环境里没有任何节点令牌与密钥。只记退出码、
 * 耗时与当时的提交，不存也不返回输出；失败不回滚。
 */

export const CHECK_TIMEOUT_MS = 10 * 60_000;

/** 带令牌、密钥味道的环境变量一律不传给检查命令。 */
export function checkEnvironment(
  source: NodeJS.ProcessEnv,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue;
    if (key.startsWith("ARMADRA_")) continue;
    if (/TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|CREDENTIAL/i.test(key)) continue;
    env[key] = value;
  }
  return env;
}

export function runIntegrationCheck(input: {
  readonly command: string;
  readonly cwd: string;
  readonly headOid: string;
  readonly now: () => Date;
  readonly timeoutMs?: number;
}): Promise<IntegrationCheck> {
  const started = Date.now();
  const windows = process.platform === "win32";
  const shell = windows
    ? (process.env.ComSpec ?? "cmd.exe")
    : (process.env.SHELL ?? "/bin/sh");
  const args = windows
    ? ["/d", "/s", "/c", input.command]
    : ["-lc", input.command];
  return new Promise((resolve) => {
    let timedOut = false;
    let settled = false;
    const done = (exitCode: number | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        exitCode,
        durationMs: Date.now() - started,
        timedOut,
        headOid: input.headOid,
        at: input.now().toISOString(),
      });
    };
    const child = spawn(shell, args, {
      cwd: input.cwd,
      env: checkEnvironment(process.env),
      stdio: "ignore",
      detached: !windows,
    });
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        if (windows && child.pid !== undefined)
          spawnSync("taskkill", ["/pid", String(child.pid), "/t", "/f"], {
            stdio: "ignore",
            windowsHide: true,
          });
        else if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch {
        // 已经退出了
      }
    }, input.timeoutMs ?? CHECK_TIMEOUT_MS);
    child.once("error", () => done(null));
    child.once("close", (code) => done(timedOut ? null : code));
  });
}
