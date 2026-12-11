// 目录 Agent 核实与漂移探针共用的小库：隔离的环境、一个只依赖 Node 的 ACP 客户端、
// 条目读取。不读任何凭据文件；隔离模式下子进程只拿到白名单环境变量与一个临时 HOME。
import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = join(HERE, "..", "..", "..");
export const SURFACE_DIR = HERE;

/** 隔离模式下从真实环境里放行的变量：只有找程序与终端行为需要的那几个。 */
const ENV_ALLOW = [
  "PATH",
  "LANG",
  "LC_ALL",
  "TERM",
  "TMPDIR",
  "SystemRoot",
  "COMSPEC",
  "PATHEXT",
];

/** 一个临时 HOME 与子进程环境；`realHome` 时才沿用真实环境。 */
export function prepareHome({
  realHome = false,
  env = {},
  homeFiles = {},
} = {}) {
  if (realHome) {
    return {
      home: homedir(),
      env: { ...process.env, ...env },
      cleanup: () => {},
    };
  }
  const home = mkdtempSync(join(tmpdir(), "armadra-catalog-home-"));
  const base = {};
  for (const name of ENV_ALLOW) {
    if (process.env[name] !== undefined) base[name] = process.env[name];
  }
  for (const [relative, content] of Object.entries(homeFiles)) {
    const target = join(home, relative);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
  }
  return {
    home,
    env: {
      ...base,
      HOME: home,
      USERPROFILE: home,
      XDG_CONFIG_HOME: join(home, ".config"),
      XDG_DATA_HOME: join(home, ".local", "share"),
      XDG_CACHE_HOME: join(home, ".cache"),
      XDG_STATE_HOME: join(home, ".local", "state"),
      ...env,
    },
    cleanup: () => rmSync(home, { recursive: true, force: true }),
  };
}

/** 把错误文本里的主目录路径抹掉，输出里不留账号与路径信息。 */
export function scrub(text, home) {
  let out = String(text ?? "");
  for (const root of new Set([home, homedir()])) {
    if (root && root.length > 1) out = out.split(root).join("~");
  }
  return out;
}

/**
 * 最小 ACP 客户端（换行分隔的 JSON-RPC）。客户端侧请求：权限一律取消，其余答
 * 「方法不存在」。`notes` 收集全部通知，`stderr` 留尾部供排错。
 */
export class AcpClient {
  constructor(program, args, { env, cwd }) {
    this.nextId = 0;
    this.pending = new Map();
    this.notes = [];
    this.stderr = "";
    this.closed = false;
    this.child = spawn(program, args, {
      env,
      cwd,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.exited = new Promise((resolve) => {
      this.child.on("close", (code) => {
        this.closed = true;
        for (const done of this.pending.values()) done({ closed: true });
        this.pending.clear();
        resolve(code);
      });
      this.child.on("error", (error) => {
        this.spawnError = error;
        this.closed = true;
        for (const done of this.pending.values()) done({ closed: true });
        this.pending.clear();
        resolve(null);
      });
    });
    this.child.stdin.on("error", () => {});
    this.child.stderr.on("data", (chunk) => {
      this.stderr = `${this.stderr}${chunk}`.slice(-4000);
    });
    let buffer = "";
    this.child.stdout.on("data", (chunk) => {
      buffer += chunk;
      let at;
      while ((at = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, at);
        buffer = buffer.slice(at + 1);
        this.#onLine(line);
      }
    });
  }

  #onLine(line) {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (message.method !== undefined && message.id !== undefined) {
      const reply =
        message.method === "session/request_permission"
          ? { result: { outcome: { outcome: "cancelled" } } }
          : { error: { code: -32601, message: message.method } };
      this.#write({ id: message.id, ...reply });
    } else if (message.method !== undefined) {
      this.notes.push({ method: message.method, params: message.params });
    } else if (message.id !== undefined) {
      this.pending.get(message.id)?.(message);
      this.pending.delete(message.id);
    }
  }

  #write(message) {
    if (!this.closed) {
      this.child.stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`,
      );
    }
  }

  /** 发请求；答复整条返回（`result` 或 `error`），超时 / 进程退出各有标记。 */
  request(method, params, timeoutMs = 30_000) {
    return new Promise((resolve) => {
      const id = ++this.nextId;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        resolve({ timeout: true });
      }, timeoutMs);
      this.pending.set(id, (message) => {
        clearTimeout(timer);
        resolve(message);
      });
      this.#write({ id, method, params });
    });
  }

  async close() {
    if (!this.closed) {
      this.child.stdin.end();
      const timer = setTimeout(() => this.child.kill("SIGTERM"), 1500);
      await this.exited;
      clearTimeout(timer);
    }
    await this.exited;
  }
}

/** `initialize` 答复里 Armadra 读的形状，两个探针共用。 */
export function initializeShape(result) {
  const caps = result?.agentCapabilities ?? {};
  return {
    protocolVersion: result?.protocolVersion ?? null,
    agentName: result?.agentInfo?.name ?? null,
    agentVersion: result?.agentInfo?.version ?? null,
    loadSession: caps.loadSession === true,
    sessionCapabilities: Object.keys(caps.sessionCapabilities ?? {}).sort(),
    promptCapabilities: Object.keys(caps.promptCapabilities ?? {}).sort(),
    mcpCapabilities: Object.keys(caps.mcpCapabilities ?? {}).sort(),
    authMethods: (result?.authMethods ?? [])
      .map((method) => ({
        id: method.id,
        type: method._meta?.type ?? "agent",
        ...(Array.isArray(method._meta?.args)
          ? { args: method._meta.args }
          : {}),
      }))
      .sort((a, b) => a.id.localeCompare(b.id)),
  };
}

export const CLIENT_INITIALIZE = {
  protocolVersion: 1,
  clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
};

/** PATH 上或条目的 `locate` 位置找程序；找不到答 `undefined`。 */
export function findProgram(entry, env = process.env) {
  const { program, locate = [] } = entry.launch;
  for (const dir of (env.PATH ?? "").split(":")) {
    if (dir && existsSync(join(dir, program))) return join(dir, program);
  }
  for (const relative of locate) {
    const candidate = join(homedir(), relative);
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

/** 从已构建的共享包读目录条目（`pnpm libs:build` 之后）。 */
export async function loadCatalog() {
  const dist = join(REPO_ROOT, "packages", "shared", "dist", "index.js");
  if (!existsSync(dist)) {
    throw new Error("packages/shared/dist 不存在，先跑 pnpm libs:build");
  }
  const shared = await import(pathToFileURL(dist).href);
  return shared.AGENT_CATALOG;
}

export async function loadEntry(id) {
  const entry = (await loadCatalog()).find((item) => item.id === id);
  if (!entry) throw new Error(`目录里没有 ${id}`);
  return entry;
}
