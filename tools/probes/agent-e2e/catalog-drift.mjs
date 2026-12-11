// 目录 Agent 的漂移探针：只握手（`initialize`），不登录、不发模型请求、不建会话，
// 跑在一个临时 HOME 里。把握手答复的形状与仓库里存下的 `<名>-surface.json` 对比。
//
//   node tools/probes/agent-e2e/catalog-drift.mjs [<acp:名> …] [--update] [--program <路径>]
//
// 不给 id 就查目录里全部条目。没有装 CLI 的家记 skipped；有漂移列出差异并以 1 退出；
// `--update` 把当前形状写回快照（升级后看过差异再用）。
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  AcpClient,
  CLIENT_INITIALIZE,
  SURFACE_DIR,
  findProgram,
  initializeShape,
  loadCatalog,
  prepareHome,
} from "./catalog-acp.mjs";

export const surfaceFile = (id, dir = SURFACE_DIR) =>
  join(dir, `${id.replace(/^acp:/, "")}-surface.json`);

/** 握手一次，答 `initializeShape`；超时或没有答复答 `null`。 */
export async function measure(entry, program, timeoutMs = 20_000) {
  const prepared = prepareHome({ env: entry.launch.env ?? {} });
  const client = new AcpClient(program, entry.launch.args, {
    env: prepared.env,
    cwd: prepared.home,
  });
  try {
    const reply = await client.request(
      "initialize",
      CLIENT_INITIALIZE,
      timeoutMs,
    );
    return reply.result ? initializeShape(reply.result) : null;
  } finally {
    await client.close();
    prepared.cleanup();
  }
}

/** 两份形状的差异（人读的几行）；相同答空数组。版本号不算漂移，只在表头列出。 */
export function diffSurface(expected, actual) {
  const out = [];
  const set = (label, before, after) => {
    const lost = before.filter((item) => !after.includes(item));
    const gained = after.filter((item) => !before.includes(item));
    if (lost.length) out.push(`${label}：少了 ${lost.join(", ")}`);
    if (gained.length) out.push(`${label}：多了 ${gained.join(", ")}`);
  };
  if (expected.protocolVersion !== actual.protocolVersion) {
    out.push(
      `protocolVersion：${expected.protocolVersion} → ${actual.protocolVersion}`,
    );
  }
  if (expected.loadSession !== actual.loadSession) {
    out.push(`loadSession：${expected.loadSession} → ${actual.loadSession}`);
  }
  set(
    "sessionCapabilities",
    expected.sessionCapabilities,
    actual.sessionCapabilities,
  );
  set(
    "promptCapabilities",
    expected.promptCapabilities,
    actual.promptCapabilities,
  );
  set("mcpCapabilities", expected.mcpCapabilities, actual.mcpCapabilities);
  const describe = (m) =>
    `${m.id}(${m.type}${m.args ? ` ${m.args.join(" ")}` : ""})`;
  set(
    "authMethods",
    expected.authMethods.map(describe),
    actual.authMethods.map(describe),
  );
  return out;
}

export function parseArgs(argv) {
  const out = { ids: [], update: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--update") out.update = true;
    else if (arg === "--program") out.program = argv[++i];
    else if (!arg.startsWith("--")) out.ids.push(arg);
    else throw new Error(`不认识的参数 ${arg}`);
  }
  return out;
}

/** `deps` 给测试注入：目录与快照目录。 */
export async function main(argv = process.argv.slice(2), deps = {}) {
  const options = parseArgs(argv);
  const catalog = deps.catalog ?? (await loadCatalog());
  const dir = deps.dir ?? SURFACE_DIR;
  const entries =
    options.ids.length === 0
      ? catalog
      : options.ids.map((id) => {
          const entry = catalog.find((item) => item.id === id);
          if (!entry) throw new Error(`目录里没有 ${id}`);
          return entry;
        });
  let status = 0;
  for (const entry of entries) {
    const program = options.program ?? findProgram(entry);
    if (!program) {
      console.log(`${entry.id}：没有安装，跳过（skipped）`);
      continue;
    }
    const actual = await measure(entry, program);
    if (actual === null) {
      console.log(`${entry.id}：initialize 没有答复，无法比对`);
      status = 1;
      continue;
    }
    const { agentName, agentVersion, ...shape } = actual;
    const file = surfaceFile(entry.id, dir);
    if (options.update) {
      writeFileSync(
        file,
        `${JSON.stringify({ measuredWith: agentVersion, agentName, ...shape }, null, 2)}\n`,
      );
      console.log(`${entry.id} ${agentVersion}：快照已更新 ${file}`);
      continue;
    }
    const {
      measuredWith,
      agentName: _name,
      ...expected
    } = JSON.parse(readFileSync(file, "utf8"));
    const differences = diffSurface(expected, shape);
    console.log(`${entry.id} ${agentVersion}（快照量自 ${measuredWith}）`);
    for (const line of differences) console.log(`  漂移  ${line}`);
    if (differences.length === 0) console.log("  握手形状与快照一致");
    else status = 1;
  }
  return status;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exit(await main());
}
