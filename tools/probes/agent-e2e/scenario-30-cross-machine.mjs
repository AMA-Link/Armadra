// 场景 30：跨机器 Agent 的回环验收（契约 §144、§148–§150、§152、§153，总 Issue #1103）。
//
// 同一台电脑起两个真 core：A 是控制端，B 是执行主机，各自 `ARMADRA_DATA_DIR=/tmp/armadra-<标记>-{a,b}-<随机>`（标记缺省 xm，`ARMADRA_XM_TAG` 可改）
// 与独立的临时 HOME，B 的 Gateway 只开在 127.0.0.1（本地 CA、钉扎指纹）。A 用真的配对票
// 把 B 加成「我的电脑」，再开成执行主机。不用真 CLI、不用真模型：目标机上的 Agent 是一个假 CLI
// （借 Claude 的 hook 适配），ACP 一格用目录批的假 ACP 代理。
//
//   1. 配对与开关：B 的「允许我的其他电脑在这里运行」关着时 A 连不上并给出可读原因，打开后连上，
//      机器列表里 B 在线、Worker 能力齐全；
//   2. 跨机派活：A 登记 B 上的检出（同一个本地 bare remote），`open-agent --host B --worktree w1`
//      起假 CLI：它在 B 的 worktree 里、经垫片拿到注入，SessionStart 经中继到达 A，终端后端是 worker；
//   3. 投递与回报：协调者 `send` 给 B 节点 → 假 CLI 收到并 `report ready` → `wait` 答 done，
//      `child-done` 回流一次；
//   4. 断线与重连：杀掉 B 的 core（只杀探针自己记下的 PID）：节点标「主机离线」、`wait` 答
//      `hostOffline`、`send` 入队并说明原因；B 回来（同一端口）后队列出队、PTY 里的假 CLI 还是
//      同一个进程、消息只到一次；
//   5. 就绪核对：未推送的 ref 答 `ref_not_pushed`，remote 不同的检出答 `repo_mismatch`；
//   6. 跨机审批：B 上的节点请求在别处派活，人拒绝答 `host_forbidden`、允许后建出节点；
//   7. ACP：B 上起 ACP 节点（`proc.*` 经配对通道），对话一轮并答一次审批；
//   8. 自定义 ACP 条目（`custom:`，`kind: acp`）在 B 上起会话并完成一轮：条目的 `env` 随 launch
//      到 B（适配器看得到），不出现在 A 的会话答复与 core 日志里（#1188）。
//   9. 预检按目标机判断（契约 §155，#1190）：只装在 B 上的假 Agent 可派活、`canvas agents --host B`
//      答已装而本机答没装；只装在 A 上的假 Agent 被拒为 `not_installed` 且指向 B；B 离线时
//      `canvas agents --host B` 答 `host_offline`（第 4 步的离线窗口里）。A、B 的 PATH 各带一个
//      自己的目录，所以「装在哪台」是真的。
//
// 经假中转（场景 2–3 换成端到端通道）要 armadra-cloud 的中继，这里没有：见 PR 说明与
// docs/guides/cross-machine-acceptance.md。
//
//   node tools/probes/agent-e2e.mjs --only 30
// 前置：`pnpm libs:build`、`pnpm --filter @armadra/desktop build`，装了 tmux 与 git。
import { execFile, execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { isolatedEnv, killTmuxServer, probeHome } from "../probe-home.mjs";
import {
  SESSION_MODE_OFF_REASON,
  sessionModeEnabled,
} from "../session-mode.mjs";
import {
  cleanups,
  freePort,
  note,
  output,
  root,
  scenario,
  sleep,
  waitFor,
  watchWorkspaceEvents,
} from "./lib.mjs";

const CORE = join(root, "apps/desktop/out/core/main.js");
const HOOK = join(root, "apps/desktop/out/cli/armadra-hook.js");
const ACP_FIXTURE = join(
  root,
  "apps/desktop/src/core/acp/catalog-agent.fixture.mjs",
);

/** 目标机上的假 CLI：报状态、记下收到的每条消息，按消息里的记号做事。 */
const AGENT = String.raw`#!/usr/bin/env node
const { spawnSync } = require("node:child_process");
const path = require("node:path");
const fs = require("node:fs");
const readline = require("node:readline");
// 目标机上的 armadra-hook 在垫片目录旁边（注入根下的 bin/）。
const hook = path.join(path.dirname(process.env.ARMADRA_SHIMS), "bin", "armadra-hook");
const trace = __TRACE__;
const session = "xm-" + process.pid;
function report(event, extra) {
  spawnSync(hook, ["claude"], {
    input: JSON.stringify({ hook_event_name: event, session_id: session, cwd: process.cwd(), ...(extra || {}) }),
    stdio: ["pipe", "ignore", "ignore"],
    timeout: 10000,
  });
}
function canvas(args) {
  const out = spawnSync(hook, ["canvas", ...args], { encoding: "utf8", timeout: 130000 });
  fs.appendFileSync(trace, "canvas " + args[0] + " -> " + JSON.stringify(((out.stdout || "") + (out.stderr || "")).slice(0, 500)) + "\n");
  return out;
}
fs.appendFileSync(trace, "start pid=" + process.pid + " cwd=" + process.cwd() + " node=" + process.env.ARMADRA_NODE_ID + "\n");
report("SessionStart");
process.stdout.write("xm ready\n❯ \n");
let paste = null;
readline.createInterface({ input: process.stdin, terminal: false }).on("line", (raw) => {
  let message;
  if (raw.includes("\x1b[200~")) paste = [];
  if (paste !== null) {
    paste.push(raw.replace(/\x1b\[20[01]~/g, ""));
    if (!raw.includes("\x1b[201~")) return;
    message = paste.join(" ⏎ ").trim();
    paste = null;
  } else {
    message = raw.trim();
  }
  if (message === "") return;
  fs.appendFileSync(trace, "got " + JSON.stringify(message.slice(0, 300)) + "\n");
  report("UserPromptSubmit", { prompt: message });
  if (message.includes("DISPATCH-ELSEWHERE")) {
    canvas(["open-agent", "--host", "local", "--agent", "custom:xmagent", "--title", "spawned-on-a", "--task", "hi"]);
  }
  process.stdout.write("echo\n");
  if (message.includes("HOLD")) return;
  setTimeout(() => {
    if (message.includes("REPORT-ME")) canvas(["report", "--state", "ready", "--summary", "xm-done"]);
    report("Stop");
    process.stdout.write("❯ \n");
  }, 500);
});
`;

/** 停掉自己起的进程树里的 tmux server（B 的 Worker 把它放在 worker-state 下）。 */
function killWorkerTmux(dataDir) {
  try {
    const states = join(dataDir, "worker-state");
    if (!existsSync(states)) return;
    for (const device of execFileSync("ls", [states], {
      encoding: "utf8",
    })
      .split("\n")
      .filter(Boolean)) {
      try {
        execFileSync(
          "tmux",
          ["-S", join(states, device, "tmux.sock"), "kill-server"],
          { stdio: "ignore" },
        );
      } catch {
        // 没有 server：不用管
      }
    }
  } catch {
    // 清理尽力而为
  }
}

export default async function run() {
  const s = scenario("30-cross-machine");
  try {
    if (!existsSync(CORE) || !existsSync(HOOK)) {
      s.skip(
        "core 或 armadra-hook 未构建（pnpm --filter @armadra/desktop build）",
      );
      return;
    }
    try {
      execFileSync("tmux", ["-V"], { stdio: "ignore" });
    } catch {
      s.skip("没有 tmux：B 一侧的 Worker 终端后端缺省用它");
      return;
    }

    // ------------------------------ 目录与环境 ------------------------------
    // 数据目录放 /tmp 下、名字短：tmux 套接字路径有长度上限（B 的 Worker 把它放在数据目录里）。
    const stamp = randomUUID().slice(0, 8);
    const tag = process.env.ARMADRA_XM_TAG ?? "xm";
    const dataA = mkdtempSync(`/tmp/armadra-${tag}-a-${stamp}-`);
    const dataB = mkdtempSync(`/tmp/armadra-${tag}-b-${stamp}-`);
    const homeA = probeHome(`armadra-${tag}-ha-`);
    const homeB = probeHome(`armadra-${tag}-hb-`);
    const work = realpathSync(
      mkdtempSync(join(tmpdir(), `armadra-${tag}-work-`)),
    );
    cleanups.push(() => {
      killWorkerTmux(dataB);
      killTmuxServer(dataA);
      for (const path of [dataA, dataB, work]) {
        rmSync(path, { recursive: true, force: true, maxRetries: 20 });
      }
      homeA.remove();
      homeB.remove();
    });
    const web = join(work, "web");
    const bin = join(work, "bin");
    // 只在 A 的 PATH 上 / 只在 B 的 PATH 上的目录：第 9 步的「装在哪台」。
    const binA = join(work, "bin-a");
    const binB = join(work, "bin-b");
    for (const dir of [web, bin, binA, binB]) mkdirSync(dir);
    const pathOf = (extra) => ({
      PATH: `${extra}:${bin}:${process.env.PATH ?? ""}`,
    });
    writeFileSync(join(web, "index.html"), "<!doctype html>");
    const trace = join(work, "trace.log");
    const acpLog = join(work, "acp.log");
    const agent = join(bin, "xmagent");
    writeFileSync(agent, AGENT.replaceAll("__TRACE__", JSON.stringify(trace)));
    chmodSync(agent, 0o755);
    for (const [dir, name] of [
      [binB, "xmonly"],
      [binA, "xmlocal"],
    ]) {
      writeFileSync(
        join(dir, name),
        AGENT.replaceAll("__TRACE__", JSON.stringify(trace)),
      );
      chmodSync(join(dir, name), 0o755);
    }
    // 目标机 PATH 上的 ACP 适配器：内置的 claude 经 `claude-agent-acp` 起，这里换成假代理
    //（自定义 ACP 条目另有一格，见第 8 步）。
    const customLog = join(work, "custom-acp.log");
    const CUSTOM_SECRET = `xm-custom-env-${randomUUID().slice(0, 8)}`;
    const fxacp = join(bin, "claude-agent-acp");
    writeFileSync(
      fxacp,
      `#!/bin/sh\ncase "$1" in --version) echo 9.9.9; exit 0;; esac\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(ACP_FIXTURE)} --log=${JSON.stringify(acpLog)} "$@"\n`,
    );
    chmodSync(fxacp, 0o755);

    // 仓库：一个本地 bare remote，A 与 B 各一个克隆。
    const bare = join(work, "origin.git");
    const other = join(work, "other.git");
    const repoA = join(work, "repo-a");
    const repoB = join(work, "repo-b");
    const repoOther = join(work, "repo-other");
    execFileSync("git", ["init", "--bare", "-b", "main", bare], {
      stdio: "ignore",
    });
    execFileSync("git", ["init", "--bare", "-b", "main", other], {
      stdio: "ignore",
    });
    const gitEnv = { ...process.env, ...homeA.env };
    const gitIn = (cwd, ...args) =>
      execFileSync("git", args, { cwd, env: gitEnv, encoding: "utf8" });
    execFileSync("git", ["clone", bare, repoA], {
      env: gitEnv,
      stdio: "ignore",
    });
    writeFileSync(join(repoA, "README.md"), "cross machine\n");
    gitIn(repoA, "add", ".");
    gitIn(repoA, "commit", "-m", "init");
    gitIn(repoA, "push", "-u", "origin", "HEAD:main");
    execFileSync("git", ["clone", bare, repoB], {
      env: gitEnv,
      stdio: "ignore",
    });
    execFileSync("git", ["clone", other, repoOther], {
      env: gitEnv,
      stdio: "ignore",
    });
    writeFileSync(join(repoOther, "README.md"), "someone else\n");
    gitIn(repoOther, "add", ".");
    gitIn(repoOther, "commit", "-m", "other");
    gitIn(repoOther, "push", "-u", "origin", "HEAD:main");

    const environmentOf = (home, data, extra = {}) =>
      isolatedEnv(home, {
        ARMADRA_DATA_DIR: data,
        PATH: `${bin}:${process.env.PATH ?? ""}`,
        SHELL: "/bin/sh",
        ARMADRA_GATEWAY_WEB_ROOT: web,
        ARMADRA_CONNECT_INCLUDE_LOOPBACK: "1",
        // B 的 Worker 子进程用的 core 入口（缺省 process.argv[1]，探针里就是 main.js）。
        ARMADRA_CORE_ENTRY: CORE,
        ...extra,
      });

    /** 起一个 core（只听 127.0.0.1），答 `{ api, origin, pid, stop }`。 */
    const children = new Map();
    async function startCore(name, data, home, extra) {
      const log = createWriteStream(join(output, `core-${name}.log`), {
        flags: "a",
      });
      const child = spawn(
        process.execPath,
        [CORE, "--listen", "tcp:127.0.0.1:0", "--data-dir", data],
        {
          cwd: root,
          stdio: ["ignore", "pipe", "pipe"],
          env: environmentOf(home, data, extra),
        },
      );
      children.set(name, child);
      // 只杀自己起的这个 PID。
      cleanups.push(() => child.kill("SIGKILL"));
      child.stdout.pipe(log);
      child.stderr.pipe(log);
      try {
        rmSync(join(data, "endpoints.json"), { force: true });
      } catch {
        // 第一次起没有旧文件
      }
      const origin = await waitFor(
        `core ${name} 就绪`,
        () => {
          if (child.exitCode !== null) throw new Error(`core ${name} 退出`);
          try {
            return JSON.parse(
              readFileSync(join(data, "endpoints.json"), "utf8"),
            ).runtime.http;
          } catch {
            return undefined;
          }
        },
        { timeout: 40_000, interval: 100 },
      );
      const api = async (path, init = {}) => {
        const answer = await fetch(new URL(path, origin), {
          headers: { "Content-Type": "application/json" },
          ...init,
          ...(init.body === undefined
            ? {}
            : { body: JSON.stringify(init.body) }),
        });
        const text = await answer.text();
        let body;
        try {
          body = text === "" ? null : JSON.parse(text);
        } catch {
          body = text;
        }
        return { status: answer.status, body };
      };
      return { api, origin, child, pid: child.pid };
    }
    const must = (answer, what) => {
      if (answer.status >= 400) {
        throw new Error(
          `${what} → ${answer.status} ${JSON.stringify(answer.body).slice(0, 300)}`,
        );
      }
      return answer.body;
    };

    const gatewayPort = await freePort();
    const B = await startCore("b", dataB, homeB, pathOf(binB));
    const A = await startCore("a", dataA, homeA, pathOf(binA));
    note("两个 core 起来了", { a: A.origin, b: B.origin });

    const query = (data, sql, ...params) => {
      const database = new DatabaseSync(join(data, "canvas.db"), {
        readOnly: true,
      });
      try {
        return database.prepare(sql).all(...params);
      } finally {
        database.close();
      }
    };
    const traceText = () =>
      existsSync(trace) ? readFileSync(trace, "utf8") : "";

    // ------------------------ 工作空间、画布与协调者节点 ------------------------
    must(
      await A.api("/api/settings", {
        method: "PATCH",
        body: {
          terminal: { ecoMode: false },
          agents: {
            custom: [
              {
                id: "custom:xmagent",
                label: "xmagent",
                launchCmd: agent,
                // 前台识别按基础 Agent 的名字认进程：命令行里带一个 claude 记号。
                args: ["claude"],
                baseAgent: "claude",
              },
              // 借 Claude 的适配、启动程序是裸名：装在哪台由各自的 PATH 决定。
              {
                id: "custom:xmonly",
                label: "xmonly",
                launchCmd: "xmonly",
                args: ["claude"],
                baseAgent: "claude",
              },
              {
                id: "custom:xmlocal",
                label: "xmlocal",
                launchCmd: "xmlocal",
                args: ["claude"],
                baseAgent: "claude",
              },
              {
                id: "custom:xmacp",
                label: "xmacp",
                kind: "acp",
                launchCmd: process.execPath,
                args: [
                  ACP_FIXTURE,
                  `--log=${customLog}`,
                  "--env=XM_CUSTOM_ENV",
                ],
                env: { XM_CUSTOM_ENV: CUSTOM_SECRET },
                acp: { mcp: false, load: false },
              },
            ],
          },
        },
      }),
      "A 登记自定义 Agent",
    );
    const workspace = must(
      await A.api("/api/workspaces", {
        method: "POST",
        body: {
          name: "cross-machine",
          rootPath: repoA,
          permissions: { read: true, write: true, execute: true },
        },
      }),
      "A 建工作空间",
    );
    const boards = must(
      await A.api(`/api/workspaces/${workspace.id}/boards`),
      "A 读画布",
    );
    const board = boards[0];
    const documentPath = `/api/workspaces/${workspace.id}/boards/${board.id}/document`;
    const initial = must(await A.api(documentPath), "A 读文档");
    const at = new Date().toISOString();
    const boss = {
      id: randomUUID(),
      boardId: board.id,
      type: "terminal",
      title: "boss",
      color: "#0a84ff",
      position: { x: 0, y: 0 },
      size: { width: 520, height: 330 },
      labels: [],
      note: "",
      data: { kind: "terminal" },
      createdAt: at,
      updatedAt: at,
    };
    // 声明了 Agent 的第二个节点：`canvas agents` 要调用者有画布连线能力（boss 没有声明 Agent）。
    const scout = {
      ...boss,
      id: randomUUID(),
      title: "scout",
      position: { x: 0, y: 400 },
      data: { kind: "terminal", agent: { id: "claude", driver: "terminal" } },
    };
    must(
      await A.api(documentPath, {
        method: "PUT",
        body: {
          expectedUpdatedAt: initial.board.updatedAt,
          nodes: [boss, scout],
          edges: [],
          viewport: { x: 0, y: 0, zoom: 0.5 },
          whiteboard: "",
        },
      }),
      "A 写协调者节点",
    );
    const bossTerminal = must(
      await A.api("/api/terminals", {
        method: "POST",
        body: {
          workspaceId: workspace.id,
          cwd: repoA,
          nodeId: boss.id,
          shell: "/bin/sh",
        },
      }),
      "A 起协调者终端",
    );
    must(
      await A.api(`/api/terminals/${bossTerminal.id}/node-token/refresh`, {
        method: "POST",
      }),
      "A 刷新协调者令牌",
    );
    const scoutTerminal = must(
      await A.api("/api/terminals", {
        method: "POST",
        body: {
          workspaceId: workspace.id,
          cwd: repoA,
          nodeId: scout.id,
          shell: "/bin/sh",
        },
      }),
      "A 起侦察节点终端",
    );
    must(
      await A.api(`/api/terminals/${scoutTerminal.id}/node-token/refresh`, {
        method: "POST",
      }),
      "A 刷新侦察节点令牌",
    );
    const context = { hook: HOOK, data: dataA, home: homeA.path };
    const asNode = (nodeId, ...argv) =>
      new Promise((done) => {
        execFile(
          process.execPath,
          [HOOK, ...argv],
          {
            env: {
              PATH: process.env.PATH,
              HOME: context.home,
              ARMADRA_NODE_ID: nodeId,
              ARMADRA_ENDPOINT_FILE: join(dataA, "hook-endpoint.env"),
              ARMADRA_DATA_DIR: dataA,
            },
            timeout: 150_000,
          },
          (error, stdout, stderr) => {
            const code = error ? (error.code ?? 1) : 0;
            note(`canvas ${argv.slice(1, 3).join(" ")}`, {
              code,
              out: (stdout || stderr).trim().slice(0, 300),
            });
            done({ code, stdout, stderr, text: `${stdout}${stderr}` });
          },
        );
      });
    const asBoss = (...argv) => asNode(boss.id, "canvas", ...argv);
    const asScout = (...argv) => asNode(scout.id, "canvas", ...argv);
    /** `wait` 一次最多 60 秒，成员还在做就再问，直到不再是「还在做」或到点。 */
    const waitSettled = async (args, limitMs = 150_000) => {
      const until = Date.now() + limitMs;
      let answer;
      do {
        answer = await asBoss("wait", ...args, "--timeout", "30");
      } while (/还在做/.test(answer.text) && Date.now() < until);
      return answer;
    };
    /** 投递间隔太密会被限流（RATE_LIMITED），按它说的等一等再来。 */
    const sendPatient = async (...args) => {
      for (let attempt = 0; attempt < 6; attempt += 1) {
        const answer = await asBoss("send", ...args);
        if (!/RATE_LIMITED/.test(answer.text)) return answer;
        await sleep(10_500);
      }
      return await asBoss("send", ...args);
    };

    // ------------------------------ 1. 配对与开关 ------------------------------
    must(
      await B.api("/api/gateway", {
        method: "PUT",
        body: { enabled: true, listen: "loopback", port: gatewayPort },
      }),
      "B 打开 Gateway",
    );
    const offer = must(
      await B.api("/api/rpc/connect/offer", { method: "POST", body: {} }),
      "B 铸配对票",
    );
    const added = must(
      await A.api("/api/rpc/sources/addDirect", {
        method: "POST",
        body: { json: { pairLink: offer.json.direct.webUrl, label: "B" } },
      }),
      "A 配对 B",
    ).json;
    const sourceId = added.sourceId;
    const hostId = `p-${sourceId}`;
    must(
      await A.api("/api/execution-hosts/paired", {
        method: "POST",
        body: { sourceId },
      }),
      "A 把 B 开成执行主机",
    );
    const listed = must(await A.api("/api/execution-hosts"), "机器列表");
    const row = listed.find((entry) => entry.executionHostId === hostId);
    s.check(
      "配对后机器列表里有 B，种类 paired，已启用",
      row?.kind === "paired" && row.enabled === true && row.name === "B",
      row,
    );
    const checkoutPath = `/api/execution-hosts/${hostId}/checkouts/${workspace.id}`;
    const refused = await A.api(checkoutPath, {
      method: "PUT",
      body: { rootPath: repoB },
    });
    s.check(
      "B 的开关关着：A 连不上，答 403 host_disabled 与可读原因",
      refused.status === 403 &&
        refused.body?.code === "host_disabled" &&
        String(refused.body?.message ?? "").includes("允许"),
      refused,
    );
    must(
      await B.api("/api/settings", {
        method: "PATCH",
        body: { host: { allowExecute: true } },
      }),
      "B 打开允许被控",
    );
    const mismatch = await A.api(checkoutPath, {
      method: "PUT",
      body: { rootPath: repoOther },
    });
    const registered = await A.api(checkoutPath, {
      method: "PUT",
      body: { rootPath: repoB },
    });
    s.check(
      "开关打开后登记检出成功（remote 不同的检出另答 repo_mismatch）",
      registered.status === 200 &&
        mismatch.status === 409 &&
        mismatch.body?.code === "repo_mismatch",
      { registered: registered.status, mismatch },
    );
    const online = (await A.api("/api/execution-hosts")).body.find(
      (entry) => entry.executionHostId === hostId,
    );
    s.check(
      "机器列表里 B 在线，Worker 带终端、进程与注入能力",
      online?.online === true &&
        ["remote.terminal.v1", "remote.process.v1", "remote.git.v1"].every(
          (capability) => online.worker?.capabilities?.includes(capability),
        ),
      online?.worker,
    );

    // 就绪核对（只读）：未推送的分支答 ref_not_pushed。
    gitIn(repoA, "checkout", "-q", "-b", "feat/unpushed");
    writeFileSync(join(repoA, "local.txt"), "not pushed\n");
    gitIn(repoA, "add", ".");
    gitIn(repoA, "commit", "-m", "local only");
    gitIn(repoA, "checkout", "-q", "main");
    const notPushed = await asBoss(
      "open-agent",
      "--agent",
      "custom:xmagent",
      "--host",
      "B",
      "--at",
      "feat/unpushed",
      "--worktree",
      "np",
      "--dry-run",
    );
    s.check(
      "未推送的起点：open-agent 答 ref_not_pushed，没建任何东西",
      notPushed.code !== 0 && /ref_not_pushed/.test(notPushed.text),
      notPushed.text.slice(0, 200),
    );

    // ------------------------------ 2. 跨机派活 ------------------------------
    const events = [];
    await watchWorkspaceEvents(A.origin, workspace.id, (event) =>
      events.push(event),
    );
    const opened = await asBoss(
      "open-agent",
      "--agent",
      "custom:xmagent",
      "--title",
      "remote",
      "--host",
      "B",
      "--worktree",
      "w1",
      "--task-id",
      "xm-1",
      "--task",
      "first job REPORT-ME",
    );
    s.check(
      "open-agent --host B --worktree w1 成功，在 B 上建了 worktree",
      opened.code === 0 && opened.text.includes("w1"),
      opened.text.slice(0, 300),
    );
    const remote = await waitFor(
      "B 的节点出现在画布上",
      async () =>
        (await A.api(documentPath)).body.nodes.find(
          (node) => node.title === "remote",
        ),
      { timeout: 30_000, interval: 300 },
    );
    s.check(
      "节点数据记着归属主机与目标机上的 worktree 路径",
      remote.data?.host?.hostId === hostId &&
        String(remote.data?.cwd).endsWith(".worktrees/w1") &&
        existsSync(join(repoB, ".worktrees", "w1", "README.md")),
      remote.data,
    );
    await waitFor("假 CLI 在 B 上起来", () => /start pid=/.test(traceText()), {
      timeout: 60_000,
      interval: 300,
    });
    const started = /start pid=(\d+) cwd=(\S+) node=(\S+)/.exec(traceText());
    s.check(
      "假 CLI 起在 B 的 worktree 里，拿到节点身份与注入（垫片目录在 B 的状态目录下）",
      started !== null &&
        started[2].endsWith(".worktrees/w1") &&
        started[3] === remote.id,
      started?.slice(1),
    );
    const cliPid = Number(started?.[1]);
    const session = await waitFor(
      "终端会话行",
      () =>
        query(
          dataA,
          "SELECT backend_kind, status FROM terminal_sessions WHERE owner_node_id = ? ORDER BY created_at DESC LIMIT 1",
          remote.id,
        )[0],
      { timeout: 30_000, interval: 300 },
    );
    s.check(
      "A 上这个节点的终端用 worker 后端，会话在跑",
      session.backend_kind === "worker" && session.status === "running",
      session,
    );
    const status = await waitFor(
      "SessionStart 经 B 的中继到达 A",
      () =>
        query(
          dataA,
          "SELECT state, state_source FROM agent_status WHERE node_id = ?",
          remote.id,
        )[0],
      { timeout: 60_000, interval: 300 },
    );
    s.check(
      "SessionStart 经中继到达 A：agent_status 有这个节点",
      status !== undefined,
      status,
    );

    // ------------------------------ 3. 投递与回报 ------------------------------
    const first = await waitSettled(["--task", "xm-1", "--node", remote.id]);
    s.check(
      "第一条任务投递到 B、假 CLI report ready，wait 答 done",
      /这一轮结束|\bdone\b/.test(first.text) &&
        /got .*first job/.test(traceText()),
      first.text.slice(0, 300),
    );
    const childDone = () =>
      query(
        dataA,
        "SELECT count(*) AS n, count(DISTINCT message_key) AS keys FROM agent_send_queue WHERE origin = 'child-done' AND target_node_id = ?",
        boss.id,
      )[0] ?? { n: 0, keys: 0 };
    note("child-done", childDone());
    const sent = await sendPatient(
      "--to",
      remote.id,
      "--body",
      "second job REPORT-ME",
      "--task-id",
      "xm-2",
    );
    s.check("send 给 B 节点被接受", sent.code === 0, sent.text.slice(0, 300));
    await waitFor(
      "第二条消息到了 B 上的假 CLI",
      () => /got .*second job/.test(traceText()),
      { timeout: 60_000, interval: 300 },
    );

    // ------------------------------ 4. 断线与重连 ------------------------------
    // 第二个成员停在「在做」里（假 CLI 收到 HOLD 不收尾）：断线时 wait 才有 running 可换成 hostOffline。
    const holdOpen = await asBoss(
      "open-agent",
      "--agent",
      "custom:xmagent",
      "--title",
      "holder",
      "--host",
      "B",
      "--worktree",
      "w2",
      "--task-id",
      "xm-4",
      "--task",
      "HOLD this turn",
    );
    const holder = await waitFor(
      "第二个成员出现并收到 HOLD",
      async () =>
        /got .*HOLD this turn/.test(traceText())
          ? (await A.api(documentPath)).body.nodes.find(
              (node) => node.title === "holder",
            )
          : undefined,
      { timeout: 90_000, interval: 500 },
    );
    s.check(
      "第二个成员起在 B 的 w2 里并停在「在做」",
      holdOpen.code === 0 && holder !== undefined,
      holdOpen.text.slice(0, 200),
    );
    // 先让 B 节点空闲，再杀 B 的 core（只杀自己起的 PID）。tmux 里的假 CLI 不受影响。
    await sleep(2000);
    const beforeOffline = traceText().split("got ").length - 1;
    const bPid = B.pid;
    process.kill(bPid, "SIGKILL");
    await waitFor(
      "A 看到 B 离线",
      async () =>
        (await A.api("/api/execution-hosts")).body.find(
          (entry) => entry.executionHostId === hostId,
        )?.online === false,
      { timeout: 60_000, interval: 500 },
    );
    const offlineWait = await asBoss(
      "wait",
      "--task",
      "xm-4",
      "--node",
      holder.id,
      "--timeout",
      "3",
    );
    const queued = await sendPatient(
      "--to",
      remote.id,
      "--body",
      "queued while offline REPORT-ME",
      "--task-id",
      "xm-3",
    );
    s.check(
      "B 离线：wait 答 hostOffline（不是 failed），send 入队并说明原因",
      /电脑不在线/.test(offlineWait.text) &&
        !/\bfailed\b/.test(offlineWait.text) &&
        /"outcome":"queued"/.test(queued.text) &&
        /"reason":"host_offline"/.test(queued.text),
      { wait: offlineWait.text.slice(0, 300), send: queued.text.slice(0, 300) },
    );
    const offlineQueue = query(
      dataA,
      "SELECT state, last_reason FROM agent_send_queue WHERE target_node_id = ? ORDER BY created_at DESC LIMIT 1",
      remote.id,
    )[0];
    s.check(
      "队列里这条还在等，没有丢",
      offlineQueue !== undefined && offlineQueue.state !== "done",
      offlineQueue,
    );
    // 第 9 步（离线窗口）：目标机连不上是 host_offline，不是「没装」。
    const offlineAgents = await asScout("agents", "--host", "B");
    s.check(
      "B 离线：canvas agents --host B 答 host_offline，不是没装",
      offlineAgents.code !== 0 &&
        /host_offline/.test(offlineAgents.text) &&
        !/not_installed|没装/.test(offlineAgents.text),
      offlineAgents.text.slice(0, 300),
    );
    const stillAlive = (pid) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    s.check(
      "B 的 core 没了，目标机上的假 CLI 还活着（会话不随链路死）",
      stillAlive(cliPid),
      { cliPid },
    );
    const reborn = await startCore("b", dataB, homeB, pathOf(binB));
    note("B 重启", { pid: reborn.pid });
    await waitFor(
      "A 重连上 B",
      async () =>
        (await A.api("/api/execution-hosts")).body.find(
          (entry) => entry.executionHostId === hostId,
        )?.online === true,
      { timeout: 120_000, interval: 1000 },
    );
    await waitFor(
      "离线期间排的那条在重连后出队",
      () => /got .*queued while offline/.test(traceText()),
      { timeout: 120_000, interval: 500 },
    );
    const after = traceText();
    const starts = after.split(`node=${remote.id}`).length - 1;
    s.check(
      "重连后同一个假 CLI（没有重启）收到排队的消息，且只收到一次",
      stillAlive(cliPid) &&
        starts === 1 &&
        after.split("queued while offline").length - 1 === 1 &&
        beforeOffline >= 1,
      { starts, cliPid },
    );
    const done3 = await waitSettled(["--task", "xm-1", "--node", remote.id]);
    s.check(
      "重连后 wait 回到 done",
      /这一轮结束|\bdone\b/.test(done3.text),
      done3.text.slice(0, 200),
    );
    await sleep(3000);
    const childDoneLater = childDone();
    s.check(
      "child-done 每轮只回流一次（没有因重连重复）",
      childDoneLater.n >= 2 && childDoneLater.n === childDoneLater.keys,
      childDoneLater,
    );

    // ------------------------------ 6. 跨机审批 ------------------------------
    // B 上的节点请求在 A 本机派活：人拒绝 → host_forbidden；人允许 → 建出节点。
    const answerNext = (approve) =>
      waitFor(
        "界面收到 control.confirm",
        () => events.find((event) => event?.type === "control.confirm"),
        { timeout: 60_000, interval: 200 },
      ).then(async (event) => {
        events.splice(events.indexOf(event), 1);
        const answered = await A.api(
          `/api/control/confirm/${event.requestId}`,
          {
            method: "POST",
            body: { approve },
          },
        );
        return { event, answered };
      });
    const before = traceText().length;
    const denyFlow = answerNext(false);
    await sendPatient("--to", remote.id, "--body", "DISPATCH-ELSEWHERE one");
    const denied = await denyFlow;
    await waitFor(
      "假 CLI 记下被拒的结果",
      () => /canvas open-agent ->/.test(traceText().slice(before)),
      { timeout: 150_000, interval: 500 },
    );
    const deniedLine =
      traceText()
        .slice(before)
        .split("\n")
        .find((line) => line.startsWith("canvas open-agent")) ?? "";
    s.check(
      "B 上的节点在 A 派活：摘要经界面确认，拒绝后答 host_forbidden，没建节点",
      denied.event.verb === "open-agent" &&
        /host_forbidden/.test(deniedLine) &&
        !(await A.api(documentPath)).body.nodes.some(
          (node) => node.title === "spawned-on-a",
        ),
      { summary: denied.event.summary, deniedLine: deniedLine.slice(0, 200) },
    );
    const mark = traceText().length;
    const allowFlow = answerNext(true);
    await sendPatient("--to", remote.id, "--body", "DISPATCH-ELSEWHERE two");
    await allowFlow;
    await waitFor(
      "假 CLI 记下允许后的结果",
      () => /canvas open-agent ->/.test(traceText().slice(mark)),
      { timeout: 150_000, interval: 500 },
    );
    s.check(
      "人允许后节点建在 A 上",
      (await A.api(documentPath)).body.nodes.some(
        (node) => node.title === "spawned-on-a",
      ),
    );

    // 7、8 依赖 ACP 会话；会话模式总开关关着（Armadra#1208）时跳过这两步，其余照跑。
    if (sessionModeEnabled()) {
      // ------------------------------ 7. ACP ------------------------------
      const acpNode = {
        id: randomUUID(),
        boardId: board.id,
        type: "terminal",
        title: "remote-acp",
        color: "#0a84ff",
        position: { x: 600, y: 0 },
        size: { width: 520, height: 330 },
        labels: [],
        note: "",
        data: {
          kind: "terminal",
          agent: { id: "claude", driver: "acp" },
          cwd: repoB,
          host: { hostId, ref: { branch: "main", commit: "" } },
        },
        createdAt: at,
        updatedAt: at,
      };
      const current = must(await A.api(documentPath), "A 读文档");
      must(
        await A.api(documentPath, {
          method: "PUT",
          body: {
            expectedUpdatedAt: current.board.updatedAt,
            nodes: [...current.nodes, acpNode],
            edges: current.edges,
            viewport: { x: 0, y: 0, zoom: 0.5 },
            whiteboard: "",
          },
        }),
        "A 写 ACP 节点",
      );
      const acp = await A.api("/api/acp/sessions", {
        method: "POST",
        body: {
          workspaceId: workspace.id,
          nodeId: acpNode.id,
          cwd: repoB,
          agentId: "claude",
          prompt: "hello [permission]",
        },
      });
      s.check(
        "配对主机上起 ACP 会话（适配器经 proc.* 在 B 上起）",
        acp.status === 200 && acp.body?.backend === "acp",
        acp,
      );
      const approval = await waitFor(
        "B 上的 ACP 会话发来审批",
        () =>
          query(
            dataA,
            "SELECT id FROM agent_approvals WHERE node_id = ? AND (answer IS NULL OR answer = '') LIMIT 1",
            acpNode.id,
          )[0],
        { timeout: 60_000, interval: 500 },
      );
      must(
        await A.api(`/api/approvals/${approval.id}/answer`, {
          method: "POST",
          body: { decision: "allow" },
        }),
        "答审批",
      );
      const acpDone = await waitSoft(
        () =>
          query(
            dataA,
            "SELECT state FROM agent_status WHERE node_id = ? AND state = 'done'",
            acpNode.id,
          )[0],
        { timeout: 60_000, interval: 500 },
      );
      s.check(
        "审批答允许后 ACP 这一轮结束（适配器在 B 上，状态与审批在 A 上）",
        acpDone !== undefined &&
          existsSync(acpLog) &&
          readFileSync(acpLog, "utf8").includes("session/prompt"),
        { acpDone },
      );

      // ------------------------ 8. 自定义 ACP 条目（#1188） ------------------------
      const customNode = {
        ...acpNode,
        id: randomUUID(),
        title: "remote-custom-acp",
        position: { x: 1200, y: 0 },
        data: {
          ...acpNode.data,
          agent: { id: "custom:xmacp", driver: "acp" },
        },
      };
      const beforeCustom = must(await A.api(documentPath), "A 读文档");
      must(
        await A.api(documentPath, {
          method: "PUT",
          body: {
            expectedUpdatedAt: beforeCustom.board.updatedAt,
            nodes: [...beforeCustom.nodes, customNode],
            edges: beforeCustom.edges,
            viewport: { x: 0, y: 0, zoom: 0.5 },
            whiteboard: "",
          },
        }),
        "A 写自定义 ACP 节点",
      );
      const custom = await A.api("/api/acp/sessions", {
        method: "POST",
        body: {
          workspaceId: workspace.id,
          nodeId: customNode.id,
          cwd: repoB,
          agentId: "custom:xmacp",
          prompt: "hello custom",
        },
      });
      s.check(
        "自定义 ACP 条目在配对主机上起会话（不再答 500）",
        custom.status === 200 && custom.body?.backend === "acp",
        custom,
      );
      const customDone = await waitSoft(
        () =>
          query(
            dataA,
            "SELECT state FROM agent_status WHERE node_id = ? AND state = 'done'",
            customNode.id,
          )[0],
        { timeout: 60_000, interval: 500 },
      );
      const customLines = existsSync(customLog)
        ? readFileSync(customLog, "utf8")
        : "";
      s.check(
        "自定义 ACP 条目完成一轮（适配器在 B 上收到 session/prompt）",
        customDone !== undefined && customLines.includes("session/prompt"),
        { customDone },
      );
      s.check(
        "条目的 env 随 launch 到了 B 上的适配器",
        customLines.includes(CUSTOM_SECRET),
      );
      const coreLogs = ["a", "b"]
        .map((name) => join(output, `core-${name}.log`))
        .filter((path) => existsSync(path))
        .map((path) => readFileSync(path, "utf8"))
        .join("\n");
      s.check(
        "env 的值不出现在 A 的会话答复与两个 core 的日志里",
        !JSON.stringify(custom).includes(CUSTOM_SECRET) &&
          !coreLogs.includes(CUSTOM_SECRET),
      );
    } else {
      console.log(`  skip  [30] 第 7、8 步（ACP）：${SESSION_MODE_OFF_REASON}`);
    }

    // ------------------- 9. 预检按目标机判断（#1190，契约 §155） -------------------
    const lineOf = (text, id) =>
      text.split("\n").find((line) => line.startsWith(`- ${id}`)) ?? "";
    const localOnly = await asScout("agents");
    const targetList = await asScout("agents", "--host", "B");
    s.check(
      "只装在 B 上的 xmonly：本机清单答没装，--host B 的清单答已装",
      /（没装）/.test(lineOf(localOnly.text, "custom:xmonly")) &&
        lineOf(targetList.text, "custom:xmonly") !== "" &&
        !/（没装）/.test(lineOf(targetList.text, "custom:xmonly")),
      {
        local: lineOf(localOnly.text, "custom:xmonly"),
        target: lineOf(targetList.text, "custom:xmonly"),
      },
    );
    s.check(
      "只装在 A 上的 xmlocal：本机清单答已装，--host B 的清单答没装",
      lineOf(localOnly.text, "custom:xmlocal") !== "" &&
        !/（没装）/.test(lineOf(localOnly.text, "custom:xmlocal")) &&
        /（没装）/.test(lineOf(targetList.text, "custom:xmlocal")),
      {
        local: lineOf(localOnly.text, "custom:xmlocal"),
        target: lineOf(targetList.text, "custom:xmlocal"),
      },
    );
    const startsBefore = (traceText().match(/start pid=/g) ?? []).length;
    let dispatched;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      dispatched = await asBoss(
        "open-agent",
        "--agent",
        "custom:xmonly",
        "--title",
        "only-on-b",
        "--host",
        "B",
        "--worktree",
        "w9",
        "--task-id",
        "xm-9",
        "--task",
        "only on b REPORT-ME",
      );
      if (!/刚刚被改动/.test(dispatched.text)) break;
      await sleep(1500);
    }
    await waitSoft(
      () =>
        (traceText().match(/start pid=/g) ?? []).length > startsBefore
          ? true
          : undefined,
      { timeout: 60_000, interval: 300 },
    );
    s.check(
      "xmonly 本机没装、B 上装了：open-agent --host B 放行并在 B 上起了进程",
      dispatched.code === 0 &&
        (traceText().match(/start pid=/g) ?? []).length > startsBefore,
      dispatched.text.slice(0, 300),
    );
    const nodesBefore = (await A.api(documentPath)).body.nodes.length;
    const refusedOnTarget = await asBoss(
      "open-agent",
      "--agent",
      "custom:xmlocal",
      "--title",
      "only-on-a",
      "--host",
      "B",
      "--worktree",
      "w10",
      "--task",
      "never",
    );
    s.check(
      "xmlocal 本机装了、B 上没有：409 not_installed，原因指向 B，没建节点",
      refusedOnTarget.code !== 0 &&
        /not_installed/.test(refusedOnTarget.text) &&
        /agent_unavailable/.test(refusedOnTarget.text) &&
        refusedOnTarget.text.includes("B") &&
        (await A.api(documentPath)).body.nodes.length === nodesBefore,
      refusedOnTarget.text.slice(0, 300),
    );
  } catch (error) {
    s.fail(error);
  } finally {
    s.finish();
  }
}

async function waitSoft(test, options) {
  try {
    return await waitFor("", test, options);
  } catch {
    return undefined;
  }
}
