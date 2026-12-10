// 场景 9：`canvas team` 给成员各自一条 worktree（typescript-core-status §59）。
//
// 不用真 CLI：它有自己的一套 core（临时数据目录、临时 git 仓库当工作区），
// Agent 用一个假 CLI（一段 sh，把自己起在哪个目录写下来再停在 shell 里）。
// 所以 `--only 9` 单跑时不要求 Claude / Codex 的登录，也不起 Vite 与 Chrome；
// 全量跑时它在其余场景之后另起这一套。
//
// 断言：
//   * `team --member "…|worktree=名字"`：检出真的建出来、在同名分支上；两个成员
//     写同一个名字共用一个 Frame，另一个成员写路径得到第二个 Frame；没写的成员
//     不在任何 Frame 里。
//   * 画布上 Frame 的绑定、成员的 parentId 与 `cwd` 都对，终端从节点的 `cwd`
//     起——假 CLI 记下的工作目录就是那条检出。
//   * `open-agent --worktree` 按分支名找到已有的检出，放进同一个 Frame。
//   * `--dry-run` 什么都不建；Git 拒绝（分支已存在）时画布一个节点都不多。
//   * 缺省 worktree（#1121）：`team` 里两个写者不写 `worktree=` 也各自落在
//     `armadra/<工作项>`；派发前在主检出放已暂存、未暂存与未跟踪的改动，两个成员
//     的检出里都看得到，主检出的 `git status` 与索引前后一致；只读成员不在任何
//     Frame 里；同一运行里归属重叠的派发，答复带 `OWNS_OVERLAP` 警告；
//     `--dry-run` 不拍快照。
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
import { LOOPBACK_OWNER_ENV } from "../probe-home.mjs";

import {
  cleanups,
  note,
  output,
  root,
  scenario,
  sleep,
  waitFor,
} from "./lib.mjs";

function git(cwd, ...args) {
  return execFileSync(
    "git",
    ["-c", "user.name=probe", "-c", "user.email=probe@example.test", ...args],
    { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  ).trim();
}

/** 自己的一套 core：假 CLI、临时 git 仓库、一个带节点令牌的调用者终端。 */
async function setupFake() {
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), "armadra-wt-")));
  cleanups.push(() =>
    rmSync(scratch, { recursive: true, force: true, maxRetries: 20 }),
  );
  const project = join(scratch, "project");
  mkdirSync(project);
  writeFileSync(join(project, "README.md"), "# probe\n");
  writeFileSync(join(project, ".gitignore"), ".worktrees/\n");
  git(project, "init", "-q", "-b", "main");
  git(project, "add", "-f", "README.md", ".gitignore");
  git(project, "commit", "-q", "-m", "init");

  // 假 CLI：记下自己起在哪个目录（按节点标题分文件），然后停在一个 shell 里。
  const marks = join(scratch, "marks");
  mkdirSync(marks);
  const fake = join(scratch, "fake-agent");
  writeFileSync(
    fake,
    `#!/bin/sh\npwd -P > '${marks}'/"$(basename "$(pwd -P)")".cwd\nexec /bin/sh\n`,
  );
  chmodSync(fake, 0o755);

  // 目录名短一点：tmux 的套接字路径有长度上限。
  const data = join(scratch, "rt");
  mkdirSync(data);
  const binary = join(root, "apps/desktop/out/core/main.js");
  const hook = join(root, "apps/desktop/out/cli/armadra-hook.js");
  for (const file of [binary, hook])
    if (!existsSync(file)) throw new Error(`未构建：${file}`);
  // 裸 core 显式打开回环匿名按主人（契约 §3.2）：探针不在壳里、拿不到票。
  const environment = {
    ...process.env,
    ARMADRA_DATA_DIR: data,
    ARMADRA_SECRET_BACKEND: "file",
    ...LOOPBACK_OWNER_ENV,
  };
  delete environment.TMUX;
  delete environment.TMUX_PANE;
  const log = createWriteStream(join(output, "core-worktree.log"));
  const core = spawn(
    process.execPath,
    [binary, "--listen", "tcp:127.0.0.1:0", "--data-dir", data],
    { cwd: root, stdio: ["ignore", "pipe", "pipe"], env: environment },
  );
  cleanups.push(() => core.kill("SIGKILL"));
  cleanups.push(() => {
    try {
      execFileSync("tmux", ["-S", join(data, "tmux.sock"), "kill-server"], {
        stdio: "ignore",
      });
    } catch {
      // 清理尽力而为：对象可能已经退出或不在了
    }
  });
  core.stdout.pipe(log);
  core.stderr.pipe(log);
  const origin = await waitFor(
    "worktree 场景的 core 就绪",
    () => {
      try {
        return JSON.parse(readFileSync(join(data, "endpoints.json"), "utf8"))
          .runtime.http;
      } catch {
        return undefined;
      }
    },
    { timeout: 30_000, interval: 100 },
  );
  const api = async (path, init = {}) => {
    const answer = await fetch(new URL(path, origin), {
      headers: { "Content-Type": "application/json" },
      ...init,
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    });
    const text = await answer.text();
    if (!answer.ok)
      throw new Error(
        `${init.method ?? "GET"} ${path} → ${answer.status} ${text}`,
      );
    return text === "" ? null : JSON.parse(text);
  };

  const workspace = await api("/api/workspaces", {
    method: "POST",
    body: {
      name: "agent-e2e-worktree",
      rootPath: project,
      permissions: { read: true, write: true, execute: true },
    },
  });
  const boards = await api(`/api/workspaces/${workspace.id}/boards`);
  const board =
    boards[0] ??
    (await api(`/api/workspaces/${workspace.id}/boards`, {
      method: "POST",
      body: { name: "e2e" },
    }));
  const documentPath = `/api/workspaces/${workspace.id}/boards/${board.id}/document`;
  const initial = await api(documentPath);
  const stamp = new Date().toISOString();
  const caller = {
    id: randomUUID(),
    boardId: board.id,
    type: "terminal",
    title: "lead",
    color: "#0a84ff",
    position: { x: 0, y: 0 },
    size: { width: 520, height: 330 },
    labels: [],
    note: "",
    data: { kind: "terminal" },
    createdAt: stamp,
    updatedAt: stamp,
  };
  await api(documentPath, {
    method: "PUT",
    body: {
      expectedUpdatedAt: initial.board.updatedAt,
      nodes: [caller],
      edges: [],
      viewport: { x: 0, y: 0, zoom: 0.5 },
      whiteboard: "",
    },
  });
  // 节点令牌只签给有会话的终端节点。
  const session = await api("/api/terminals", {
    method: "POST",
    body: {
      workspaceId: workspace.id,
      cwd: project,
      nodeId: caller.id,
      shell: "/bin/sh",
    },
  });
  await api(`/api/terminals/${session.id}/node-token/refresh`, {
    method: "POST",
  });

  const canvas = (verb, ...args) =>
    new Promise((done) => {
      execFile(
        process.execPath,
        [hook, "canvas", verb, ...args],
        {
          env: {
            PATH: process.env.PATH,
            HOME: scratch,
            ARMADRA_NODE_ID: caller.id,
            ARMADRA_ENDPOINT_FILE: join(data, "hook-endpoint.env"),
            ARMADRA_DATA_DIR: data,
          },
          timeout: 90_000,
        },
        (error, stdout, stderr) => {
          let json;
          try {
            json = JSON.parse(stdout);
          } catch {
            // 解析不了就当没有这一条
          }
          const answer = {
            code: error ? (error.code ?? 1) : 0,
            stdout: stdout.trim(),
            stderr: stderr.trim(),
            json,
          };
          note(`canvas ${verb}`, {
            args,
            code: answer.code,
            out: (answer.stdout || answer.stderr).slice(0, 300),
          });
          done(answer);
        },
      );
    });
  const document = () => api(documentPath);
  return { api, canvas, document, project, workspace, fake, marks, caller };
}

export default async function run() {
  const s = scenario("6-team-worktree");
  try {
    const { api, canvas, document, project, workspace, fake, marks } =
      await setupFake();
    note("worktree 场景就位", project);

    // 演练：什么都不建。
    const dry = await canvas(
      "team",
      "--member",
      "codex|dry|x|worktree=dry-run",
      "--dry-run",
    );
    s.check(
      "--dry-run 不建检出、不改画布",
      dry.code === 0 &&
        !existsSync(join(project, ".worktrees", "dry-run")) &&
        (await document()).nodes.length === 1,
      dry.stdout || dry.stderr,
    );

    const team = await canvas(
      "team",
      "--member",
      "codex|前端|改 web/ 的登录页|worktree=feat-login",
      "--member",
      "claude|前端审阅||worktree=feat-login",
      "--member",
      "codex|后端|改 api/ 的登录接口|worktree=services/api-login",
      "--member",
      "claude|旁观|只读|access=read",
    );
    s.check(
      "team 带 worktree 成功",
      team.code === 0,
      team.stdout || team.stderr,
    );

    const login = join(project, ".worktrees", "feat-login");
    const api2 = join(project, "services", "api-login");
    s.check(
      "按名字建出 .worktrees/feat-login，分支同名",
      existsSync(join(login, "README.md")) &&
        git(login, "branch", "--show-current") === "feat-login",
    );
    s.check(
      "按路径建出 services/api-login，分支取目录名",
      existsSync(join(api2, "README.md")) &&
        git(api2, "branch", "--show-current") === "api-login",
    );

    const doc = await document();
    const byTitle = (title) => doc.nodes.find((node) => node.title === title);
    const frames = doc.nodes.filter((node) => node.type === "group");
    const frameOf = (path) =>
      frames.find((node) => node.data?.binding?.worktreePath === path);
    const loginFrame = frameOf(".worktrees/feat-login");
    const apiFrame = frameOf("services/api-login");
    s.check(
      "两条检出各一个绑定的 Frame",
      frames.length === 2 && loginFrame && apiFrame,
      frames.map((node) => node.data?.binding),
    );
    s.check(
      "写同一个名字的两个成员在同一个 Frame 里，cwd 是那条检出",
      byTitle("前端")?.parentId === loginFrame?.id &&
        byTitle("前端审阅")?.parentId === loginFrame?.id &&
        byTitle("前端")?.data?.cwd === login &&
        byTitle("前端审阅")?.data?.cwd === login,
      {
        parent: byTitle("前端")?.parentId,
        cwd: byTitle("前端")?.data?.cwd,
      },
    );
    s.check(
      "按路径的成员在第二个 Frame 里",
      byTitle("后端")?.parentId === apiFrame?.id &&
        byTitle("后端")?.data?.cwd === api2,
    );
    s.check(
      "没写 worktree 的成员不在任何 Frame 里",
      byTitle("旁观") !== undefined && byTitle("旁观").parentId === undefined,
    );

    // 终端从节点的 cwd 起（页面挂载节点时也是这样起）：假 CLI 记下的目录。
    for (const title of ["前端", "后端"]) {
      const node = byTitle(title);
      await api("/api/terminals", {
        method: "POST",
        body: {
          workspaceId: workspace.id,
          cwd: node.data.cwd,
          nodeId: node.id,
          shell: fake,
        },
      });
    }
    const loginMark = join(marks, "feat-login.cwd");
    const apiMark = join(marks, "api-login.cwd");
    await waitFor(
      "假 CLI 起来并记下目录",
      () => existsSync(loginMark) && existsSync(apiMark),
      { timeout: 20_000, interval: 100 },
    ).catch(() => undefined);
    s.check(
      "假 CLI 起在各自的 worktree 里",
      existsSync(loginMark) &&
        readFileSync(loginMark, "utf8").trim() === login &&
        existsSync(apiMark) &&
        readFileSync(apiMark, "utf8").trim() === api2,
      {
        login: existsSync(loginMark) ? readFileSync(loginMark, "utf8") : null,
        api: existsSync(apiMark) ? readFileSync(apiMark, "utf8") : null,
      },
    );

    // open-agent --worktree：按分支名找到已有的检出，进同一个 Frame。
    const again = await canvas(
      "open-agent",
      "--agent",
      "claude",
      "--title",
      "补测试",
      "--worktree",
      "feat-login",
    );
    const after = await document();
    const added = after.nodes.find((node) => node.title === "补测试");
    s.check(
      "open-agent --worktree 用已有的检出、进同一个 Frame",
      again.code === 0 &&
        added?.parentId === loginFrame?.id &&
        after.nodes.filter((node) => node.type === "group").length === 2 &&
        again.stdout.includes("feat-login"),
      again.stdout || again.stderr,
    );

    // Git 拒绝：main 分支已存在，画布一个节点都不多。
    const before = after.nodes.length;
    const refused = await canvas(
      "team",
      "--member",
      "codex|撞名|x|worktree=main",
    );
    await sleep(200);
    s.check(
      "Git 拒绝时整队不建",
      refused.code !== 0 && (await document()).nodes.length === before,
      refused.stderr || refused.stdout,
    );
    s.check(
      "git worktree list 里正好多出这两条",
      git(project, "worktree", "list", "--porcelain")
        .split("\n")
        .filter((line) => line.startsWith("worktree ")).length === 3,
    );

    // ---- 缺省 worktree 与带上未提交的改动（#1121）----
    writeFileSync(join(project, "staged.txt"), "staged\n");
    git(project, "add", "staged.txt");
    writeFileSync(join(project, "README.md"), "# probe edited\n");
    writeFileSync(join(project, "untracked.txt"), "untracked\n");
    const statusBefore = git(
      project,
      "status",
      "--porcelain=v1",
      "--untracked-files=all",
    );
    const indexBefore = readFileSync(join(project, ".git", "index"));
    const refsBefore = git(project, "for-each-ref", "refs/armadra");

    const dryDefault = await canvas(
      "team",
      "--member",
      "codex|甲|x",
      "--member",
      "claude|乙|y",
      "--dry-run",
    );
    s.check(
      "缺省 worktree 的 --dry-run 不拍快照、不建检出",
      dryDefault.code === 0 &&
        git(project, "for-each-ref", "refs/armadra") === refsBefore &&
        git(project, "worktree", "list", "--porcelain")
          .split("\n")
          .filter((line) => line.startsWith("worktree ")).length === 3,
      dryDefault.stdout || dryDefault.stderr,
    );

    const beforeDefault = (await document()).nodes.length;
    const defaults = await canvas(
      "team",
      "--member",
      "codex|写甲|改 a|owns=src/a/**",
      "--member",
      "claude|写乙|改 b|owns=src/a/x.ts",
      "--member",
      "claude|读丙|只读|access=read",
    );
    s.check(
      "team 两个写者不写 worktree= 也成功",
      defaults.code === 0,
      defaults.stdout || defaults.stderr,
    );
    const docAfter = await document();
    const nodeOf = (title) =>
      docAfter.nodes.find((node) => node.title === title);
    const writerA = nodeOf("写甲");
    const writerB = nodeOf("写乙");
    const reader = nodeOf("读丙");
    s.check(
      "三个新节点，写者在各自的 Frame 里，只读成员不在任何 Frame 里",
      docAfter.nodes.length === beforeDefault + 3 + 2 &&
        writerA?.parentId !== undefined &&
        writerB?.parentId !== undefined &&
        writerA.parentId !== writerB.parentId &&
        reader !== undefined &&
        reader.parentId === undefined,
      {
        a: writerA?.parentId,
        b: writerB?.parentId,
        reader: reader?.parentId,
      },
    );
    const checkoutOf = (node) => node?.data?.cwd;
    const branchOf = (node) =>
      git(checkoutOf(node), "branch", "--show-current");
    s.check(
      "写者的分支是 armadra/<工作项>，检出在 .worktrees/ 下",
      [writerA, writerB].every(
        (node) =>
          checkoutOf(node)?.startsWith(join(project, ".worktrees") + "/") &&
          /^armadra\/team-/.test(branchOf(node)),
      ),
      [branchOf(writerA), branchOf(writerB)],
    );
    s.check(
      "已暂存、未暂存与未跟踪的改动在两个成员的检出里都看得到",
      [writerA, writerB].every((node) => {
        const dir = checkoutOf(node);
        return (
          readFileSync(join(dir, "staged.txt"), "utf8") === "staged\n" &&
          readFileSync(join(dir, "README.md"), "utf8") === "# probe edited\n" &&
          readFileSync(join(dir, "untracked.txt"), "utf8") === "untracked\n"
        );
      }),
    );
    s.check(
      "主检出的 git status 与索引前后一致",
      git(project, "status", "--porcelain=v1", "--untracked-files=all") ===
        statusBefore &&
        readFileSync(join(project, ".git", "index")).equals(indexBefore),
    );
    s.check(
      "归属重叠在答复里有警告，不拒绝",
      defaults.stdout.includes("归属与") && defaults.stdout.includes("重叠"),
      defaults.stdout.slice(0, 300),
    );

    // open-agent：带 --run 的写者缺省有自己的检出，不带的同目录。
    const solo = await canvas(
      "open-agent",
      "--agent",
      "claude",
      "--title",
      "独行",
    );
    const inRun = await canvas(
      "open-agent",
      "--agent",
      "claude",
      "--title",
      "同运行",
      "--run",
      "probe-run",
    );
    const finalDoc = await document();
    s.check(
      "open-agent 不带 --run 同目录，带 --run 有自己的检出",
      solo.code === 0 &&
        inRun.code === 0 &&
        finalDoc.nodes.find((node) => node.title === "独行")?.parentId ===
          undefined &&
        finalDoc.nodes.find((node) => node.title === "同运行")?.parentId !==
          undefined,
      inRun.stdout || inRun.stderr,
    );
  } catch (error) {
    s.fail(error);
  }
  s.finish();
}
