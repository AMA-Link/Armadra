/**
 * Worker 这一侧的终端：`term.*` 操作族（契约 §148，能力 `remote.terminal.v1`）。
 *
 * 控制端的 `worker` 后端（`terminal/worker-backend.ts`）把每一个 `TerminalBackend`
 * 方法翻成一个 `term.*` 请求发到这里；这里在目标机上调用**它自己的**后端——
 * macOS / Linux 是 tmux，Windows 是会话宿主，都没有时降为 `direct`（`select.ts`
 * 的同一棵选择树）。会话的持久性因此由目标机后端决定：tmux 与会话宿主不随
 * Worker 退出，链路断了 PTY 还在，重连后用 `term.list` 对账、`term.adopt` 接回。
 *
 * ## 线上的东西
 *
 * - 请求：`{ root, args }`。`root` 是 Worker 请求的固定字段（必须是目标机上的
 *   绝对路径）：`term.create` 用会话的 `cwd`，其余操作用 `/`（POSIX 与 Windows
 *   都当绝对路径）。
 * - 推送（`requestId` 为空的帧，只在有 attachment 时推）：
 *   - `term.output { key, attachmentId, seq, data(base64), replay }`；`seq` 从 1
 *     起、按 attachment 递增，控制端据此发现缺帧；
 *   - `term.exit { key, generation, exitCode? }`。
 * - `attachmentId` 由控制端取（跨主机唯一），这样输出帧不可能先于「attach 成功」
 *   的答复到达却没人认得。
 * - 每个按会话寻址的请求都带 `ref` 与 `generation`：Worker 进程每次链路重建都是
 *   新进程，它的后端不认得上一轮的会话；`ref` 让它先 `adopt`，不必由控制端猜
 *   「这个 Worker 是不是新的」。`direct` 的会话随 Worker 一起没了，`adopt` 不了
 *   就答 404 `session_gone`，控制端据此把行结束为 `host_lost`。
 *
 * ## 两道门
 *
 * 每个 `term.*` 在执行前都过 {@link TermAdmission}：
 *
 * 1. `host:execute`：配对通道的 Worker 只有 owner 的 `host:execute` 授权升级
 *    链路时才会起（`link-host.ts` 的准入），并由它显式传 `--mode paired`；
 * 2. `host.allowExecute`：被控端开关，**每次请求现读** `<数据目录>/worker-settings.json`，
 *    所以关了开关之后，链路关闭之前已经在途的请求也不再被执行。
 *
 * 缺一道都是 403（`host_forbidden` / `host_disabled`）。SSH 启动的 Worker
 * （`--mode ssh`）没有这两道门：它的授权就是那把 SSH 凭据本身。模式缺省或认不出
 * 的 Worker 对 `term.*` fail closed。
 */

import { readFileSync } from "node:fs";
import { basename, delimiter, dirname, join } from "node:path";

import { VERSION } from "../instance";
import {
  type Attachment,
  type BackendKind,
  type SessionKey,
  type TerminalBackend,
  type TerminalSpec,
  type TerminateMode,
  TerminalError,
  isAdoptable,
  sessionKey,
} from "../terminal/backend";
import { DirectBackend } from "../terminal/direct";
import { defaultShell } from "../terminal/environment";
import { selectBackend } from "../terminal/select";
import { SessionHostBackend } from "../terminal/session-host/backend";
import { TmuxBackend } from "../terminal/tmux/backend";
import { detect } from "../terminal/tmux/config";
import { badRequest } from "../workspaces/support";
import type { WorkerMode } from "../args";
import type { WorkerSession } from "./session";

/** 一帧 `term.output` 最多带这么多字节（base64 之前），远小于单帧上限。 */
const OUTPUT_SLICE_BYTES = 48 * 1024;

/** 配对通道 Worker 的状态目录所在的那一层名字（`link-host.ts`）。 */
const LINK_STATE_DIRECTORY = "worker-state";

/* ---------------------------------- 准入 ---------------------------------- */

export interface TermAdmission {
  /** 这个 Worker 是 `host:execute` 授权升级出来的吗。 */
  executeGranted(): boolean;
  /** 被控端开关此刻开着吗（每次现读）。 */
  switchOn(): boolean;
}

/** 读 `host.allowExecute`；文件缺失、损坏、没写都按关。 */
export function readAllowExecute(settingsFile: string): boolean {
  try {
    const document = JSON.parse(readFileSync(settingsFile, "utf8")) as {
      host?: { allowExecute?: unknown };
    };
    return document.host?.allowExecute === true;
  } catch {
    return false;
  }
}

/**
 * 由启动模式（`--mode`，`link-host` 与 SSH 启动行显式传入）决定准入：
 *
 * - `paired`：两道门都要过。`host:execute` 由 `link-host` 在升级链路时验过，
 *   启动 `paired` 就是它的凭证；开关每次现读 `<数据目录>/worker-settings.json`，
 *   数据目录由状态目录 `<数据目录>/worker-state/<设备>` 推出，推不出就按关；
 * - `ssh`：没有这两道门，授权就是那把 SSH 凭据；
 * - 缺省或认不出：fail closed，两道门都当作没过。
 */
export function admissionOf(
  mode: WorkerMode | undefined,
  stateDir: string | undefined,
): TermAdmission {
  if (mode === "ssh") {
    return { executeGranted: () => true, switchOn: () => true };
  }
  if (mode !== "paired") {
    return { executeGranted: () => false, switchOn: () => false };
  }
  const parent = stateDir === undefined ? undefined : dirname(stateDir);
  if (parent === undefined || basename(parent) !== LINK_STATE_DIRECTORY) {
    return { executeGranted: () => true, switchOn: () => false };
  }
  const settingsFile = join(dirname(parent), "worker-settings.json");
  return {
    executeGranted: () => true,
    switchOn: () => readAllowExecute(settingsFile),
  };
}

function admit(admission: TermAdmission): void {
  if (!admission.executeGranted()) {
    throw new TerminalError(
      403,
      "host_forbidden",
      "这条链路没有 host:execute 授权，不能在这台电脑上开终端",
    );
  }
  if (!admission.switchOn()) {
    throw new TerminalError(
      403,
      "host_disabled",
      "这台电脑关闭了「允许被控」，不能在上面开终端",
    );
  }
}

/* --------------------------------- 终端主机 -------------------------------- */

/** 测试与装配用：换掉后端或准入。 */
export interface TermHostOptions {
  readonly backend?: () => TerminalBackend;
  readonly admission?: TermAdmission | undefined;
}

interface LiveAttachment {
  readonly attachment: Attachment;
  readonly key: SessionKey;
  seq: number;
}

/** 缺省后端：目标机自己的 `select.ts` 选择。 */
function defaultBackend(stateDir: string | undefined): TerminalBackend {
  const dataDir = stateDir ?? process.cwd();
  const selection = selectBackend({
    configured: "auto",
    detection: detect(),
  });
  if (selection.effective === "tmux") {
    return new TmuxBackend({ dataDir, version: VERSION });
  }
  if (selection.effective === "sessionHost") {
    return new SessionHostBackend({ dataDir, version: VERSION });
  }
  return new DirectBackend();
}

class TermHost {
  private readonly attachments = new Map<string, LiveAttachment>();
  /** 这个 Worker 进程认得的会话（建过的与接回的）。 */
  private readonly known = new Set<string>();

  constructor(
    readonly backend: TerminalBackend,
    private readonly session: WorkerSession,
  ) {
    backend.notices((notice) => {
      this.session.publish({
        type: "term.exit",
        key: notice.key,
        generation: notice.generation,
        ...(notice.exitCode === undefined ? {} : { exitCode: notice.exitCode }),
      });
    });
  }

  private label(key: string, generation: number): string {
    return `${key}#${generation}`;
  }

  remember(key: SessionKey, generation: number): void {
    this.known.add(this.label(key, generation));
  }

  /** 按 `ref` 把没见过的会话接回；接不回就是 404 `session_gone`。 */
  async ensure(
    key: SessionKey,
    generation: number,
    ref: string | undefined,
  ): Promise<void> {
    if (this.known.has(this.label(key, generation))) return;
    if (ref === undefined || !isAdoptable(this.backend)) {
      throw new TerminalError(404, "session_gone", "目标机上已经没有这个会话");
    }
    const alive = (await this.backend.list()).some((one) => one.name === ref);
    if (!alive) {
      throw new TerminalError(404, "session_gone", "目标机上已经没有这个会话");
    }
    await this.backend.adopt(key, ref, generation);
    this.remember(key, generation);
  }

  async adopt(
    key: SessionKey,
    generation: number,
    ref: string,
  ): Promise<number | undefined> {
    if (!isAdoptable(this.backend)) {
      throw new TerminalError(404, "session_gone", "这个后端的会话不能接回");
    }
    const alive = (await this.backend.list()).some((one) => one.name === ref);
    if (!alive) {
      throw new TerminalError(404, "session_gone", "目标机上已经没有这个会话");
    }
    const pid = await this.backend.adopt(key, ref, generation);
    this.remember(key, generation);
    return pid;
  }

  async attach(
    key: SessionKey,
    generation: number,
    attachmentId: number,
    size: { cols: number; rows: number },
    readOnly: boolean,
  ): Promise<void> {
    const id = `${attachmentId}`;
    // 同一个 attachmentId 再来一次是控制端重连后的续接：先放掉旧的。
    await this.detach(attachmentId);
    const attachment = await this.backend.attach(
      key,
      generation,
      size,
      readOnly ? { readOnly } : undefined,
    );
    const live: LiveAttachment = { attachment, key, seq: 0 };
    this.attachments.set(id, live);
    const emit = (chunk: Buffer, replay: boolean): void => {
      for (let at = 0; at < chunk.byteLength; at += OUTPUT_SLICE_BYTES) {
        live.seq += 1;
        this.session.publish({
          type: "term.output",
          key,
          attachmentId,
          seq: live.seq,
          data: chunk.subarray(at, at + OUTPUT_SLICE_BYTES).toString("base64"),
          replay,
        });
      }
    };
    attachment.onData((chunk, replay) => emit(chunk, replay === true));
    attachment.onExit(() => {
      // 会话自己结束：`term.exit` 由后端的 notice 推，这里只放掉 attachment。
      this.attachments.delete(id);
    });
    // 自己不重画的后端（direct）要补一份回放，否则续接上来的是一块空白。
    if (!this.backend.getCapabilities().redrawsOnAttach) {
      const snapshot = this.backend.snapshot?.(key);
      if (snapshot !== undefined && snapshot !== "") {
        emit(Buffer.from(snapshot, "utf8"), true);
      }
    }
  }

  async detach(attachmentId: number): Promise<void> {
    const id = `${attachmentId}`;
    const live = this.attachments.get(id);
    if (live === undefined) return;
    this.attachments.delete(id);
    await this.backend.detach(live.key, live.attachment.attachmentId);
  }

  async dispose(): Promise<void> {
    for (const [id, live] of [...this.attachments]) {
      this.attachments.delete(id);
      try {
        await this.backend.detach(live.key, live.attachment.attachmentId);
      } catch {
        // 会话已经没了。
      }
    }
    // 持久后端的 detachAll 只放掉进程内的资源，不结束会话；direct 的会话
    // 本来就随这个进程走。
    await this.backend.detachAll();
  }
}

function host(
  context: {
    session?: WorkerSession;
    stateDir?: string | undefined;
    workerMode?: WorkerMode | undefined;
  },
  options: TermHostOptions | undefined,
): TermHost {
  const session = context.session;
  if (session === undefined) {
    throw badRequest("This operation only runs on a remote worker");
  }
  admit(
    options?.admission ?? admissionOf(context.workerMode, context.stateDir),
  );
  return session.slot(
    "term.host",
    () =>
      new TermHost(
        options?.backend?.() ?? defaultBackend(context.stateDir),
        session,
      ),
    (owned) => owned.dispose(),
  );
}

/* ------------------------------ 参数读取 ------------------------------ */

type Args = Record<string, unknown>;

function text(args: Args, name: string): string {
  const value = args[name];
  if (typeof value !== "string" || value === "") {
    throw badRequest(`${name} is required`);
  }
  return value;
}

function integer(args: Args, name: string, fallback?: number): number {
  const value = args[name];
  if (typeof value === "number" && Number.isInteger(value)) return value;
  if (fallback !== undefined) return fallback;
  throw badRequest(`${name} must be an integer`);
}

function size(args: Args): { cols: number; rows: number } {
  const cols = integer(args, "cols");
  const rows = integer(args, "rows");
  if (cols < 1 || cols > 1000 || rows < 1 || rows > 1000) {
    throw badRequest("the terminal size is out of range");
  }
  return { cols, rows };
}

function pairs(args: Args, name: string): [string, string][] {
  const value = args[name];
  if (value === undefined || value === null) return [];
  if (
    !Array.isArray(value) ||
    value.some(
      (pair) =>
        !Array.isArray(pair) ||
        pair.length !== 2 ||
        typeof pair[0] !== "string" ||
        typeof pair[1] !== "string",
    )
  ) {
    throw badRequest(`${name} must be a list of [name, value] pairs`);
  }
  return value as [string, string][];
}

function strings(args: Args, name: string): string[] {
  const value = args[name];
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw badRequest(`${name} must be a list of strings`);
  }
  return value as string[];
}

/**
 * PATH 前插垫片目录由 Worker 侧完成（设计 §3.3.4）：控制端只传
 * `ARMADRA_SHIMS`，不拼 PATH——它不知道目标机的 PATH 与分隔符。已经带了
 * PATH 的就在它前面插；没带就用 Worker 自己的 PATH。
 */
export function withShims(
  env: readonly (readonly [string, string])[],
  ambientPath: string | undefined = process.env.PATH,
  separator: string = delimiter,
): [string, string][] {
  const shims = env.find(([name]) => name === "ARMADRA_SHIMS")?.[1];
  const result = env.map(([name, value]): [string, string] => [name, value]);
  if (shims === undefined || shims === "") return result;
  const at = result.findIndex(([name]) => name === "PATH");
  const current = at >= 0 ? (result[at]?.[1] ?? "") : (ambientPath ?? "");
  const joined = current === "" ? shims : `${shims}${separator}${current}`;
  if (at >= 0) result[at] = ["PATH", joined];
  else result.push(["PATH", joined]);
  return result;
}

function addressed(args: Args): {
  key: SessionKey;
  generation: number;
  ref: string | undefined;
} {
  const ref = args.ref;
  return {
    key: sessionKey(text(args, "key")),
    generation: integer(args, "generation", 0),
    ref: typeof ref === "string" && ref !== "" ? ref : undefined,
  };
}

/* --------------------------------- 操作表 --------------------------------- */

export interface TermOperation {
  /** 答复丢失后能否再发一次。 */
  readonly replay: boolean;
  run(
    context: {
      session?: WorkerSession;
      stateDir?: string | undefined;
      workerMode?: WorkerMode | undefined;
    },
    options: TermHostOptions | undefined,
    args: Args,
  ): Promise<unknown>;
}

const op = (
  replay: boolean,
  run: (term: TermHost, args: Args) => Promise<unknown>,
  needsSession = true,
): TermOperation => ({
  replay,
  run: async (context, options, args) => {
    const term = host(context, options);
    if (needsSession) {
      const { key, generation, ref } = addressed(args);
      await term.ensure(key, generation, ref);
    }
    return (await run(term, args)) ?? null;
  },
});

export const TERM_OPERATIONS: Readonly<Record<string, TermOperation>> = {
  "term.create": op(
    false,
    async (term, args) => {
      const key = sessionKey(text(args, "key"));
      const generation = integer(args, "generation");
      const shell =
        typeof args.shell === "string" && args.shell !== ""
          ? args.shell
          : defaultShell();
      const command =
        typeof args.command === "string" && args.command !== ""
          ? args.command
          : undefined;
      const spec: TerminalSpec = {
        sessionKey: key,
        workspaceId: text(args, "workspaceId"),
        generation,
        cwd: text(args, "cwd"),
        shell,
        ...(command === undefined ? {} : { command }),
        args: strings(args, "args"),
        env: withShims(pairs(args, "env")),
        size: size(args),
      };
      const handle = await term.backend.create(spec);
      term.remember(key, generation);
      return {
        kind: term.backend.kind,
        backendRef: handle.backendRef ?? null,
        pid: handle.pid ?? null,
      };
    },
    false,
  ),
  "term.adopt": op(
    false,
    async (term, args) => {
      const { key, generation, ref } = addressed(args);
      if (ref === undefined) throw badRequest("ref is required");
      return { pid: (await term.adopt(key, generation, ref)) ?? null };
    },
    false,
  ),
  "term.attach": op(false, async (term, args) => {
    const { key, generation } = addressed(args);
    await term.attach(
      key,
      generation,
      integer(args, "attachmentId"),
      size(args),
      args.readOnly === true,
    );
    return {};
  }),
  "term.detach": op(
    false,
    async (term, args) => {
      await term.detach(integer(args, "attachmentId"));
    },
    false,
  ),
  "term.input": op(false, async (term, args) => {
    const bytes = Buffer.from(text(args, "data"), "base64");
    await term.backend.input(addressed(args).key, bytes);
  }),
  "term.paste": op(false, async (term, args) => {
    const body = args.text;
    if (typeof body !== "string") throw badRequest("text is required");
    await term.backend.paste(
      addressed(args).key,
      body,
      args.pressEnter === true,
    );
  }),
  "term.resize": op(false, async (term, args) => {
    await term.backend.resize(addressed(args).key, size(args));
  }),
  "term.capture": op(true, async (term, args) => ({
    text: await term.backend.capture(
      addressed(args).key,
      integer(args, "lines", 200),
      args.withEscapes === true,
    ),
  })),
  "term.signal": op(false, async (term, args) => {
    await term.backend.signal(addressed(args).key, "interrupt");
  }),
  "term.terminate": op(false, async (term, args) => {
    const mode = text(args, "mode");
    if (mode !== "interrupt" && mode !== "process" && mode !== "session") {
      throw badRequest("mode must be interrupt, process or session");
    }
    await term.backend.terminate(addressed(args).key, mode as TerminateMode);
  }),
  "term.foreground": op(true, async (term, args) => {
    const info = await term.backend.getForeground(addressed(args).key);
    return {
      pid: info.pid ?? null,
      command: info.command ?? null,
      children: [...info.children],
    };
  }),
  "term.list": op(
    true,
    async (term) => ({
      kind: term.backend.kind satisfies BackendKind,
      persistent: term.backend.getCapabilities().persistent,
      sessions: (await term.backend.list()).map((one) => ({
        name: one.name,
        attached: one.attached,
      })),
    }),
    false,
  ),
  "term.destroy": op(
    false,
    async (term, args) => {
      await term.backend.destroyByReference(text(args, "ref"));
    },
    false,
  ),
};
