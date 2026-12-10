// 分叉漂移探针（契约 §141，设计稿 §3.6）：不登录、不发模型请求、不写用户目录。
//
// `open-agent --fork` 的原生分叉只登记 `--help` 核实过的写法：
//   * claude / grok：`--resume <id> --fork-session`
//   * codex：`codex fork <id>`
//   * pi / ama：`--fork <id>`
// 没登记的家（opencode 的 `--fork` 只在非交互的 `run` 里；omp / copilot / agy 没有）自动走
// 「冷启动 + 读取指针」。CLI 升级后跑它看哪一处变了：登记的写法缺了以 1 退出；没登记的
// 家的帮助里出现了 fork 相关字样，列为「候选」（人核实后再登记）。所有探测跑在临时 HOME 里。
//
// 用法：node tools/probes/agent-e2e/fork-drift.mjs
// 没装的 CLI 记 skipped；只检查 `--help`，不核实分叉后的会话行为（那要真实账号）。
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** 登记了分叉的家：帮助命令与必须出现的片段。 */
export const REGISTERED = {
  claude: { help: ["--help"], expect: ["--fork-session", "--resume"] },
  grok: { help: ["--help"], expect: ["--fork-session", "--resume"] },
  codex: { help: ["fork", "--help"], expect: ["SESSION_ID", "Fork"] },
  pi: { help: ["--help"], expect: ["--fork"] },
  ama: { help: ["--help"], expect: ["--fork"] },
};

/** 没登记的家：帮助里出现 fork 字样就是候选。 */
export const UNREGISTERED = {
  opencode: { help: ["--help"] },
  omp: { help: ["--help"] },
  copilot: { help: ["--help"] },
  agy: { help: ["--help"] },
};

/** 帮助文本里缺了哪些必须出现的片段。 */
export function missing(help, expect) {
  return expect.filter((word) => !String(help).includes(word));
}

/** 帮助文本里有没有分叉字样（`--fork` / `fork` 子命令）。 */
export function mentionsFork(help) {
  return /(^|\s)--fork\b|\bfork\b/i.test(String(help));
}

function helpOf(program, args, home) {
  const result = spawnSync(program, args, {
    env: { ...process.env, HOME: home, XDG_CONFIG_HOME: join(home, "xdg") },
    encoding: "utf8",
    timeout: 30_000,
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (result.error) return null;
  return `${result.stdout ?? ""}${result.stderr ?? ""}`;
}

export function runProbe() {
  const home = mkdtempSync(join(tmpdir(), "armadra-fork-drift-"));
  const lines = [];
  let failed = false;
  try {
    for (const [program, { help, expect }] of Object.entries(REGISTERED)) {
      const text = helpOf(program, help, home);
      if (text === null) {
        lines.push(`skipped  ${program}（没装）`);
        continue;
      }
      const lost = missing(text, expect);
      if (lost.length > 0) {
        failed = true;
        lines.push(`DRIFT    ${program}：帮助里没有 ${lost.join(", ")}`);
      } else {
        lines.push(`ok       ${program}`);
      }
    }
    for (const [program, { help }] of Object.entries(UNREGISTERED)) {
      const text = helpOf(program, help, home);
      if (text === null) {
        lines.push(`skipped  ${program}（没装）`);
      } else if (mentionsFork(text)) {
        lines.push(`candidate ${program}：帮助里出现了 fork，核实后再登记`);
      } else {
        lines.push(`ok       ${program}（没有分叉，走读取指针）`);
      }
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
  return { failed, lines };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { failed, lines } = runProbe();
  for (const line of lines) console.log(line);
  process.exit(failed ? 1 : 0);
}
