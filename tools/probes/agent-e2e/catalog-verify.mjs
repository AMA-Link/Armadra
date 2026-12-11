// 目录 Agent 的逐位核实（设计 `agent-catalog-acp.md` §2.3、§11.1 E1）。
//
//   node tools/probes/agent-e2e/catalog-verify.mjs <acp:名> [选项]
//
//   --program <路径>      用这个程序而不是在 PATH 上找（装在隔离前缀里时用）
//   --env NAME=VALUE      给子进程加环境变量（可重复；隔离模式下是占位值）
//   --home-file 相对路径=内容   在临时 HOME 里写一个文件（可重复；占位配置用）
//   --authenticate <方法id>  先对这个方法调一次 `authenticate`（可重复）。默认一个
//                         都不调：有的方法会拉起浏览器等人；不会替人点登录。
//   --prompt              允许发一轮真实提示（核 `session/load` 回放、MCP 工具可见）。
//                         隔离模式没有模型就不要加；`--real-home` 下会花一点额度。
//   --mock-openai         起一个只听回环的假模型（OpenAI 兼容），把 OPENAI_BASE_URL 指向它
//                         并给占位 OPENAI_API_KEY，顺带记下模型请求里有没有桩的工具。
//                         只对读这两个变量的 CLI 有用，仍需 --prompt 才会发提示。
//   --real-home           用真实 HOME 与真实登录。只有维护者在自己的机器上才跑，
//                         CI 与自动化代理不使用；本脚本从不读凭据文件。
//   --out <文件>          把 JSON 同时写到文件
//
// 默认在一个新建的临时 HOME 里跑，子进程环境只放行 PATH 等白名单变量。输出一份
// JSON：每一位（load / mcp / modes / models / login / limits）给 `true`（实测成立）
// 或 `false`（没有测到或不成立），旁边的 `detail` 写原因。`false` 不等于坏了，
// 多半是这一位在当前登录状态下没法测。
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { startMockOpenai } from "./catalog-mock-openai.mjs";
import {
  AcpClient,
  CLIENT_INITIALIZE,
  findProgram,
  initializeShape,
  loadEntry,
  prepareHome,
  scrub,
} from "./catalog-acp.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const STUB = join(HERE, "catalog-mcp-stub.mjs");
const UNKNOWN_SESSION = "00000000-0000-4000-8000-000000000000";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 桩服务器日志里 `initialize` / `tools/list` 到没到。 */
export function stubArrivals(logText) {
  const methods = new Set();
  for (const line of String(logText).split("\n")) {
    if (line.trim() === "") continue;
    try {
      methods.add(JSON.parse(line).method);
    } catch {
      // 半行
    }
  }
  return {
    initialize: methods.has("initialize"),
    toolsList: methods.has("tools/list"),
  };
}

function readLog(path) {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
}

/** 回放对比：活的那一轮与 `session/load` 回放里，用户文本、助手文本是否一致。 */
export function compareReplay(live, replay) {
  const text = (notes, kind) =>
    notes
      .filter((note) => note.update?.sessionUpdate === kind)
      .map((note) => note.update?.content?.text ?? "")
      .join("")
      .trim();
  const count = (notes, kind) =>
    notes.filter((note) => note.update?.sessionUpdate === kind).length;
  const kinds = ["user_message_chunk", "agent_message_chunk", "tool_call"];
  const liveCounts = Object.fromEntries(kinds.map((k) => [k, count(live, k)]));
  const replayCounts = Object.fromEntries(
    kinds.map((k) => [k, count(replay, k)]),
  );
  const sameUser =
    text(live, "user_message_chunk") === text(replay, "user_message_chunk");
  const liveAgent = text(live, "agent_message_chunk");
  const sameAgent =
    liveAgent !== "" && liveAgent === text(replay, "agent_message_chunk");
  return {
    live: liveCounts,
    replay: replayCounts,
    userTextEqual: sameUser,
    agentTextEqual: sameAgent,
    // 活的一轮里没有用户块（提示是客户端发的，不回显）：回放里必须有。
    complete: sameAgent && replayCounts.user_message_chunk >= 1,
  };
}

const errorOf = (reply, home) =>
  reply.error
    ? { code: reply.error.code, message: scrub(reply.error.message, home) }
    : reply.timeout
      ? { timeout: true }
      : reply.closed
        ? { closed: true }
        : null;

/**
 * 核实一家。`spec`：`{ id, launch: {program, args, env}, modes }`（条目的子集）；
 * `options`：见文件头。返回报告对象，不抛。
 */
export async function verifyAgent(spec, options = {}) {
  const {
    program,
    realHome = false,
    env = {},
    homeFiles = {},
    authenticate = [],
    prompt = false,
    mockOpenai = false,
    timeoutMs = 30_000,
    mcpWaitMs = 15_000,
  } = options;
  const mock = mockOpenai ? await startMockOpenai() : undefined;
  const prepared = prepareHome({
    realHome,
    env: {
      ...(spec.launch.env ?? {}),
      ...(mock
        ? {
            OPENAI_BASE_URL: mock.url,
            OPENAI_API_KEY: "test-placeholder",
            GOOGLE_GEMINI_BASE_URL: mock.url.replace(/\/v1$/, ""),
            GEMINI_API_KEY: "test-placeholder",
          }
        : {}),
      ...env,
    },
    homeFiles,
  });
  const work = mkdtempSync(join(tmpdir(), "armadra-catalog-work-"));
  const log = join(work, "mcp-stub.log");
  const cwd = join(work, "project");
  mkdirSync(cwd);
  const clients = [];
  const report = {
    id: spec.id,
    home: realHome ? "real" : "isolated",
    version: null,
    initialize: null,
    login: { methods: [], authenticated: [], terminalMethodsHaveArgs: null },
    session: { created: false, error: null },
    modes: { reported: [], current: null, checked: [] },
    models: { reported: [], current: null, setModel: null },
    mcp: {
      accepted: null,
      stubInitialize: false,
      stubToolsList: false,
      visibleToModel: null,
      error: null,
    },
    load: { capability: false, unknownSessionRejected: null, replay: null },
    bits: {
      load: false,
      mcp: false,
      modes: false,
      models: false,
      login: false,
      limits: false,
    },
    detail: {},
  };
  const open = async () => {
    const client = new AcpClient(program, spec.launch.args, {
      env: prepared.env,
      cwd,
    });
    clients.push(client);
    const reply = await client.request(
      "initialize",
      CLIENT_INITIALIZE,
      timeoutMs,
    );
    return { client, reply };
  };
  /** 新连接：initialize，再按需 authenticate。 */
  const connect = async () => {
    const { client, reply } = await open();
    if (!reply.result) return { client, reply, authed: false };
    for (const methodId of authenticate) {
      const done = await client.request(
        "authenticate",
        { methodId },
        timeoutMs,
      );
      if (!done.error && !done.timeout && !done.closed) {
        if (!report.login.authenticated.includes(methodId)) {
          report.login.authenticated.push(methodId);
        }
      } else {
        report.detail[`authenticate:${methodId}`] = errorOf(
          done,
          prepared.home,
        );
      }
    }
    return { client, reply, authed: true };
  };

  try {
    const first = await connect();
    if (!first.reply.result) {
      report.detail.initialize =
        errorOf(first.reply, prepared.home) ?? "no result";
      report.detail.stderr = scrub(
        first.client.stderr.slice(-400),
        prepared.home,
      );
      return report;
    }
    const init = first.reply.result;
    report.initialize = initializeShape(init);
    report.version = report.initialize.agentVersion;
    report.login.methods = report.initialize.authMethods;
    report.load.capability = report.initialize.loadSession;
    const terminal = report.initialize.authMethods.filter(
      (m) => m.type === "terminal",
    );
    report.login.terminalMethodsHaveArgs =
      terminal.length === 0
        ? null
        : terminal.every((m) => (m.args ?? []).length > 0);

    // 会话（带桩 MCP 服务器）。
    const stubServer = {
      name: "armadra-probe",
      command: process.execPath,
      args: [STUB, `--log=${log}`],
      env: [],
    };
    const newWith = (client, mcpServers) =>
      client.request("session/new", { cwd, mcpServers }, timeoutMs);
    let session = await newWith(first.client, [stubServer]);
    report.mcp.accepted = !session.error && !session.timeout && !session.closed;
    if (!report.mcp.accepted) {
      report.mcp.error = errorOf(session, prepared.home);
      session = await newWith(first.client, []);
      // 不带 mcpServers 也起不来：是会话本身的问题（多半没登录），不能算 MCP 被拒。
      if (session.error || session.timeout || session.closed) {
        report.mcp.accepted = null;
      }
    }
    if (session.error || session.timeout || session.closed) {
      report.session.error = errorOf(session, prepared.home);
      report.detail.session =
        "session/new 失败（多半是没有登录）：modes / models / mcp / load 无法在当前状态核实";
      report.detail.stderr = scrub(
        first.client.stderr.slice(-400),
        prepared.home,
      );
    } else {
      report.session.created = true;
      const sessionId = session.result.sessionId;
      let liveNotes = [];

      // 模式。
      const modes = session.result.modes;
      report.modes.reported = (modes?.availableModes ?? []).map((m) => m.id);
      report.modes.current = modes?.currentModeId ?? null;
      const wanted = Object.entries(spec.modes ?? {})
        .filter(([, mapping]) => mapping?.modeId !== undefined)
        .map(([permission, mapping]) => [permission, mapping.modeId]);
      for (const [permission, modeId] of wanted) {
        const listed = report.modes.reported.includes(modeId);
        let switched = false;
        let error = null;
        if (listed) {
          const before = first.client.notes.length;
          const reply = await first.client.request(
            "session/set_mode",
            { sessionId, modeId },
            timeoutMs,
          );
          error = errorOf(reply, prepared.home);
          const confirmed = first.client.notes
            .slice(before)
            .some(
              (note) =>
                note.params?.update?.sessionUpdate === "current_mode_update" &&
                note.params.update.currentModeId === modeId,
            );
          switched = !error && (confirmed || reply.result !== undefined);
          report.modes.checked.push({
            permission,
            modeId,
            listed,
            switched,
            confirmed,
            error,
          });
        } else {
          report.modes.checked.push({
            permission,
            modeId,
            listed,
            switched,
            confirmed: false,
            error,
          });
        }
      }
      // 回到起始模式：计划模式会藏起写类与外部工具，后面的 MCP / 对话核实要在常态下做。
      if (wanted.length > 0 && report.modes.current !== null) {
        await first.client.request(
          "session/set_mode",
          { sessionId, modeId: report.modes.current },
          timeoutMs,
        );
      }
      report.bits.modes =
        wanted.length > 0 && report.modes.checked.every((c) => c.switched);
      if (wanted.length === 0) {
        report.detail.modes = "条目里没有 default 以外的模式落点，没有可核的项";
      }

      // 模型目录。
      const models = session.result.models;
      report.models.reported = (models?.availableModels ?? []).map(
        (m) => m.modelId,
      );
      report.models.current = models?.currentModelId ?? null;
      if (report.models.reported.length > 1) {
        const target =
          report.models.reported.find((id) => id !== report.models.current) ??
          report.models.reported[0];
        const reply = await first.client.request(
          "session/set_model",
          { sessionId, modelId: target },
          timeoutMs,
        );
        report.models.setModel = {
          modelId: target,
          error: errorOf(reply, prepared.home),
        };
        report.bits.models = report.models.setModel.error === null;
      } else {
        report.detail.models =
          "会话报的模型少于两个（多半只是配置的回显），切换无从核实";
      }

      // 桩 MCP：到达与否。
      if (report.mcp.accepted) {
        const deadline = Date.now() + mcpWaitMs;
        let arrivals = stubArrivals(readLog(log));
        while (Date.now() < deadline && !arrivals.toolsList) {
          await sleep(250);
          arrivals = stubArrivals(readLog(log));
        }
        if (prompt) {
          const before = first.client.notes.length;
          await first.client.request(
            "session/prompt",
            {
              sessionId,
              prompt: [
                { type: "text", text: "Reply with the single word ok." },
              ],
            },
            timeoutMs * 2,
          );
          liveNotes = first.client.notes
            .slice(before)
            .filter((n) => n.method === "session/update")
            .map((n) => n.params);
        }
        // 先等桩到了再发提示：模型请求才可能带上它的工具。
        report.mcp.stubInitialize = arrivals.initialize;
        report.mcp.stubToolsList = arrivals.toolsList;
        if (mock && mock.requests.length > 0) {
          report.mcp.visibleToModel = mock.requests.some((r) => r.sawProbeTool);
        }
        report.bits.mcp =
          arrivals.initialize &&
          arrivals.toolsList &&
          report.mcp.visibleToModel !== false;
        if (!report.bits.mcp) {
          report.detail.mcp =
            arrivals.initialize && arrivals.toolsList
              ? "桩服务器的 initialize / tools/list 到了，但模型请求里没有出现桩的工具"
              : "代理接受了 mcpServers，但桩服务器没有等到 initialize / tools/list";
        }
      } else {
        report.detail.mcp = "session/new 拒绝了带 mcpServers 的请求";
      }

      // 回放（要一轮真实对话）。
      if (prompt && report.load.capability && liveNotes.length > 0) {
        // 先关第一个进程再在新进程里回放：有会话锁的 CLI 在原进程活着时不让
        // 别的进程加载同一会话；关掉之后锁放开，核对的才是「重开后能不能回放」。
        await first.client.close();
        const second = await connect();
        const before = second.client.notes.length;
        const reply = await second.client.request(
          "session/load",
          { sessionId, cwd, mcpServers: [] },
          timeoutMs,
        );
        const replay = second.client.notes
          .slice(before)
          .filter((n) => n.method === "session/update")
          .map((n) => n.params);
        report.load.replay = reply.error
          ? { error: errorOf(reply, prepared.home) }
          : compareReplay(liveNotes, replay);
      } else {
        report.detail.load =
          "回放对比要一轮真实对话（--prompt 且已登录）；这次没有核";
      }
    }

    // 未知会话：不依赖对话；能起会话的连接才有意义，起不来就跳过。
    if (report.load.capability && report.session.created) {
      const probe = await connect();
      if (probe.reply.result) {
        const reply = await probe.client.request(
          "session/load",
          { sessionId: UNKNOWN_SESSION, cwd, mcpServers: [] },
          timeoutMs,
        );
        report.load.unknownSessionRejected = Boolean(reply.error);
      }
    }
    report.bits.load =
      report.load.capability &&
      report.load.unknownSessionRejected === true &&
      report.load.replay?.complete === true;

    // 登录：只在真实登录状态下才可能为真。
    const agentMethods = report.initialize.authMethods.filter(
      (m) => m.type !== "terminal",
    );
    report.bits.login =
      realHome &&
      report.session.created &&
      agentMethods.every((m) => report.login.authenticated.includes(m.id)) &&
      report.login.terminalMethodsHaveArgs !== false;
    if (!report.bits.login) {
      report.detail.login = realHome
        ? "有方法没有逐一 authenticate 成功"
        : "各登录方法要真实账号才走得通；隔离 HOME 不核";
    }
    report.detail.limits = "额度文本特征要真实耗尽额度才能对过实物；本工具不核";
    return report;
  } finally {
    for (const client of clients) await client.close();
    prepared.cleanup();
    await mock?.close();
    rmSync(work, { recursive: true, force: true });
  }
}

export function parseArgs(argv) {
  const out = { id: undefined, env: {}, homeFiles: {}, authenticate: [] };
  const pair = (value) => {
    const at = value.indexOf("=");
    return [value.slice(0, at), value.slice(at + 1)];
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--real-home") out.realHome = true;
    else if (arg === "--prompt") out.prompt = true;
    else if (arg === "--mock-openai") out.mockOpenai = true;
    else if (arg === "--program") out.program = argv[++i];
    else if (arg === "--out") out.out = argv[++i];
    else if (arg === "--authenticate") out.authenticate.push(argv[++i]);
    else if (arg === "--env") {
      const [name, value] = pair(argv[++i]);
      out.env[name] = value;
    } else if (arg === "--home-file") {
      const [name, value] = pair(argv[++i]);
      out.homeFiles[name] = value;
    } else if (!arg.startsWith("--") && out.id === undefined) out.id = arg;
    else throw new Error(`不认识的参数 ${arg}`);
  }
  return out;
}

export async function main(argv = process.argv.slice(2)) {
  const options = parseArgs(argv);
  if (!options.id) {
    console.error(
      "用法：catalog-verify.mjs <acp:名> [--program 路径] [--real-home] …",
    );
    return 2;
  }
  const entry = await loadEntry(options.id);
  const program = options.program ?? findProgram(entry);
  if (!program) {
    console.log(
      JSON.stringify({ id: entry.id, skipped: "程序不在 PATH 上" }, null, 2),
    );
    return 0;
  }
  const report = await verifyAgent(entry, { ...options, program });
  const text = `${JSON.stringify(report, null, 2)}\n`;
  if (options.out) writeFileSync(options.out, text);
  process.stdout.write(text);
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exit(await main());
}
