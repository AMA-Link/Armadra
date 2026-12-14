// Agent 协作端到端探针：真 Claude Code、真 Codex CLI、真 core、真页面。
//
// 为什么页面必须挂着：CLI 起来时向终端发一串查询（光标位置、设备属性、键盘协
// 议、前景 / 背景色），xterm 的应答经页面的输入通道写回 PTY。2026-09-25 那次
// 「Codex 首条任务永远投不出去」（状态文档 §31.7）就是这些应答被当成了半截输
// 入——只有页面真的挂着这些终端节点时才会出现。所以这里每个 Agent 节点都由页
// 面挂载、由页面敲启动行，与用户点出来的节点走同一条路。
//
// 场景（每个都截图、收集控制台错误）：
//   1. Codex 首投：普通终端节点当发送方，`canvas send` 投给两个新建的 Codex，
//      再用 `open-agent --task` 建第三个；断言 delivered + observed-quiet，且
//      Codex 真的开始了一轮（hook 报了 working / idle）。
//   2. Claude 投递：hook 状态通道那条路，外加半截输入门（打半行不回车 →
//      TARGET_INPUT_PENDING 排队，回车之后投出去）。
//   3. 依赖编排与组队：`open-agent --after … --after-turn next`、
//      `team --member … --chain`；关掉页面再触发一次。
//   4. 节能休眠：秒级阈值（`ARMADRA_TEST_ECO_IDLE_SECONDS`，见
//      `core/terminal/hibernate.ts::ecoTestOverride`），进程确实退出，聚焦节点唤
//      醒后 resume 同一个会话、还记得之前说过的话。Claude 与 Codex 各一遍。
//   5. 画布内注入：同样的环境，只差启动行上的注入参数——画布外启动的 Codex /
//      Claude 看不到画布说明与我们的技能、Hook 不打到 core；带上注入参数后都生效。
//   6. 组队带 worktree：`team --member "…|worktree=名字"` 建出检出与绑定的
//      Frame，成员的终端起在检出里。用假 CLI、自己一套 core，`--only 6` 单跑
//      时不需要真 CLI 的登录。
//   11. 协调者 ama（设计 coordinator-agent §8 第 1–4 步）：本地脚本化模型服务驱动
//      随包的 ama，`canvas_team` 起两个成员、收件箱唤醒、`inbox → ack → sticky`
//      写汇总。和场景 9 一样自己起一套 core，不要真模型、不要真密钥。
//   12. 六家 ACP（设计 acp-session-view §11）：六家各起一个 ACP 驱动的节点，各两轮
//      「回复 OK」，Claude 的审批经页面拒绝、切到终端视图再切回、OpenCode 休眠
//      再唤醒、沿环 send 与下游读上游。每家的 ACP 入口经一个隔离包装脚本起（临
//      时 HOME / 配置目录、只复制凭据），没装的记 skipped。`--self-test` 把六家
//      换成假 ACP Agent 与假 TUI，证明探针本身。
//   13. 时间线一致性（设计 acp-progressive-view B10）：同一条会话时间线，ACP 与终端
//      两种驱动轮流写，两台设备同时看（一台中途掉线重连），core 重启后比对条目、
//      `rev` 与 head_seq 一致、帧首尾相接。真跑家族取 claude、codex；`--self-test`
//      用假 ACP Agent 与假 TUI。
//   14. 分派基准（#704）：协调者（真模型）带两个脚本化成员，固定事件流（做好了、受阻
//      带问题、人的追问、交回），`default` 与 `coordinator` 两种预设各 N 次，记完成
//      时间与 token，断言不自己执行、对人说话只走 `notify` 且内容对。只在
//      `--only 14` 时跑；缺 `ARMADRA_E2E_REAL=1` 或模型就记 skipped 并写原因。
//      `--self-test` 用脚本化模型走一遍探针本身。
//   15. 协调者主动接单（契约 §104，#830）：本地假 Gitea 出一个 issue → 协调者卡片有
//      `intake` 行 → 脚本化模型 `canvas_intake` 读详情并判定 accept → observe 下不派
//      发 → 人经 HTTP 切 auto 并确认规则 → `canvas_open_agent {candidate}`，工作项
//      `mandate.basis = rule`、issue 线程已绑 → 假 forge 加评论 → 成员收到原文、协
//      调者只多一行 `external`。自己起 core，不要登录与真模型；等 60 / 120 秒定时器，
//      约 4–6 分钟，只在 `--only 15` 时跑。
//   16. 对话交接 v2（#872）：见 agent-e2e/scenario-16-handoff.mjs；`--only 16` 单跑，假 ACP Agent
//      与夹具转录，不要登录与真模型。
//   17. 终端 OpenCode 的画布审批（#857）：见 agent-e2e/scenario-17-opencode-approval.mjs；
//      `--only 17` 单跑，要 ARMADRA_E2E_REAL=1，真 OpenCode、免费模型。
//   18. 工作流 v2（#996）：见 agent-e2e/scenario-18-workflow-v2.mjs；`--only 18` 单跑，假 CLI
//      两角色 + 带 verify 的 collect（退回再通过、maxRetries 0 升级成关卡）与 .ama/workflows 往返。
//   19. 终端 grok 审批卡的画布答复（#1027）：见 agent-e2e/scenario-19-grok-card-answer.mjs；
//      `--only 19` 单跑，真 grok 1.0.92 + 脚本化模型（不要账号），允许 / 拒绝各 20 轮与负例。
//   20. worker 前缀与 ask / reply（#1091）：见 agent-e2e/scenario-20-ask.mjs；`--only 20` 单跑，
//      假 CLI 两角色（上级派活并回答、worker 提问），不要登录与真模型。
//   21. 投递后的提交确认（#1093）：见 agent-e2e/scenario-21-submit-confirm.mjs；`--only 21`
//      单跑，假 CLI 一个吞掉回车、一个正常回显，不要登录与真模型。
//      另有 grok 一格（#1057，agent-e2e/scenario-21-grok-ack.mjs）：真 grok + 脚本化模型
//      + 隔离的 `GROK_HOME`，投递按回合对账；没装 grok 就只记一条说明。
//   22. 额度 / 限流的原因识别与全员空等（#1123）：见 agent-e2e/scenario-22-limit-reason.mjs；
//      `--only 22` 单跑，假 CLI 一个报限流、两个报就绪，不要登录与真模型。
//   23. 交付校验与未报告（#1120）：见 agent-e2e/scenario-23-delivery-checks.mjs；`--only 23`
//      单跑，假 CLI 三个成员（未提交就报 ready、只结束不报告、没声明要求），不要登录与真模型。
//   24. 按编号引用（#1125）：见 agent-e2e/scenario-24-refs.mjs；`--only 24` 单跑，三个假 CLI
//      节点：post 得到 #m<序号>、send 只写编号、收件方只见指针行并用 inbox --id 读原文，
//      无许可与再转交被拒，不要登录与真模型。
//   25. 汇合（#1122）：见 agent-e2e/scenario-25-integrate.mjs；`--only 25` 单跑，假 CLI 协调者派四个
//      成员（各自 worktree），汇合、冲突交回、成员解决后续上，不要登录与真模型。
//   28. 按驱动判能力（#1010、#1016）：见 agent-e2e/scenario-28-driver-capability.mjs；`--only 28` 单跑，假 ACP Agent。
//   29. 用户自定义 ACP Agent（契约 §145.7）：见 agent-e2e/scenario-29-custom-acp-agent.mjs；
//       `--only 29` 单跑，目录批的假 ACP 代理作自定义命令：对话、审批、派活与报告、关 mcp 时派活被拒。
//   30. 跨机器回环验收（契约 §144–§155）：见 agent-e2e/scenario-30-cross-machine.mjs；`--only 30` 单跑，
//      两个真 core（控制端与执行主机，回环配对）、假 CLI 与假 ACP 代理，不要登录与真模型。
//   26. 成员加帮手（#1124）：见 agent-e2e/scenario-26-helpers.mjs；`--only 26` 单跑，假 CLI：
//      协调者派成员并调低帮手档，成员加验证者成功、加写者与再加帮手被拒，帮手的报告归成员，
//      有帮手在跑时 ready 被拒，off 档成员自己开节点被拒，不要登录与真模型。
//   27. 工作流里的交付与汇合（#1120、#1122）：见 agent-e2e/scenario-27-workflow-integrate.mjs；
//      `--only 27` 单跑，两个 `auto` 角色并行、`collect` 带 `integrate`，三遍：正常汇合、冲突后
//      自动恢复、未报告被升级，假 CLI，不要登录与真模型。
//   10. 六家互读（设计 cli-collaboration §8）：六种 CLI 各起一个交互式 TUI 节点
//      连成环，下游 `context summary / transcript` 读上游、沿环 send、拒收一条
//      排队看回执、交接 prepare → accept、会话索引与成本每家都有。没装或认证
//      不上的那家记 skipped。
//
// 认证与隔离：
//   * Codex 用临时 CODEX_HOME，只**复制** ~/.codex/auth.json 进去。token 超过 7
//     天没刷新就不跑——在临时目录里刷新会轮换 refresh token，真实那份随之失效。
//   * Claude 的登录在钥匙串里，临时 CLAUDE_CONFIG_DIR 认证不上，所以 Claude 进程
//     用真实的配置目录。前提是 Armadra 对 Claude 走启动时注入（`--settings` 指
//     向数据目录里的文件，`core/hook/install/claude.ts`），不写 ~/.claude/
//     settings.json。core 自己的 CLAUDE_CONFIG_DIR 仍指向临时目录：安装时的技能
//     文件与「清理旧条目」只落在临时目录里。终端子进程的环境是按白名单建的，
//     CODEX_HOME 带不进去，于是 SHELL 换成一个临时包装脚本：导出临时
//     CODEX_HOME、去掉 CLAUDE_CONFIG_DIR，再 `exec zsh -f`（不读用户的 rc）。
//   * 跑前跑后比对 ~/.claude/settings.json、~/.codex 的 config.toml / hooks.json /
//     auth.json 的字节，有变化就判失败。
//   * 端口随机，数据目录、工作空间、浏览器 profile 全部 mktemp，结束时删掉并停掉
//     自己起的 tmux 服务器。
//
// C 档开关：起真 CLI、花真额度的场景（1–8、10、11 的 `--real-model`、12）只在
// `ARMADRA_E2E_REAL=1` 时跑，否则在起任何进程之前退出；9、11（脚本化模型）与
// `--self-test` 不要它。运行手册（要装什么、登录什么、花多少）见
// tools/probes/README.md「C 档运行手册」。
//
// 用法（仓库根目录）：
//   pnpm libs:build && pnpm --filter @armadra/desktop build
//   node tools/probes/agent-e2e.mjs [输出目录] [--only 1,2,…,13] [--backend direct]
//        [--self-test] [--real-model] [--record-compat]
//
// 产物：<输出目录>/result.json、每个场景的截图、core.log。
import {
  fingerprint,
  scenario,
  finalize,
  only,
  preflight,
  setupOnly,
  REAL_FLAG,
  realAllowed,
  realModel,
  report,
  selfTest,
  setup,
  state,
} from "./agent-e2e/lib.mjs";
import scenario1 from "./agent-e2e/scenario-1-codex-first-delivery.mjs";
import scenario2 from "./agent-e2e/scenario-2-claude-delivery.mjs";
import scenario3 from "./agent-e2e/scenario-3-dependencies-team.mjs";
import scenario4 from "./agent-e2e/scenario-4-eco-hibernate.mjs";
import scenario5 from "./agent-e2e/scenario-5-canvas-only.mjs";
import scenario6 from "./agent-e2e/scenario-6-other-clis.mjs";
import scenario7 from "./agent-e2e/scenario-7-claude-approval.mjs";
import scenario8 from "./agent-e2e/scenario-8-send-wakes.mjs";
import scenario9 from "./agent-e2e/scenario-9-team-worktree.mjs";
import scenario10 from "./agent-e2e/scenario-10-six-way-context.mjs";
import scenario11 from "./agent-e2e/scenario-11-coordinator.mjs";
import scenario12 from "./agent-e2e/scenario-12-acp.mjs";
import scenario13 from "./agent-e2e/scenario-13-timeline.mjs";
import scenario14 from "./agent-e2e/scenario-14-dispatch-bench.mjs";
import scenario15 from "./agent-e2e/scenario-15-intake.mjs";
import scenario16 from "./agent-e2e/scenario-16-handoff.mjs";
import scenario17 from "./agent-e2e/scenario-17-opencode-approval.mjs";
import scenario18 from "./agent-e2e/scenario-18-workflow-v2.mjs";
import scenario19 from "./agent-e2e/scenario-19-grok-card-answer.mjs";
import scenario20 from "./agent-e2e/scenario-20-ask.mjs";
import scenario21 from "./agent-e2e/scenario-21-submit-confirm.mjs";
import scenario22 from "./agent-e2e/scenario-22-limit-reason.mjs";
import scenario23 from "./agent-e2e/scenario-23-delivery-checks.mjs";
import scenario24 from "./agent-e2e/scenario-24-refs.mjs";
import scenario25 from "./agent-e2e/scenario-25-integrate.mjs";
import scenario26 from "./agent-e2e/scenario-26-helpers.mjs";
import scenario28 from "./agent-e2e/scenario-28-driver-capability.mjs";
import scenario29 from "./agent-e2e/scenario-29-custom-acp-agent.mjs";
import scenario30 from "./agent-e2e/scenario-30-cross-machine.mjs";
import scenario27 from "./agent-e2e/scenario-27-workflow-integrate.mjs";
import { cliPrerequisites, planScenarios } from "./agent-e2e/preflight.mjs";
import {
  SESSION_MODE_OFF_REASON,
  sessionModeEnabled,
} from "./session-mode.mjs";
import { homedir } from "node:os";

const SCENARIOS = [
  ["1", scenario1],
  ["2", scenario2],
  ["3", scenario3],
  ["4", scenario4],
  ["5", scenario5],
  ["6", scenario6],
  ["7", scenario7],
  ["8", scenario8],
  ["10", scenario10],
];

/** 自己起一套 core 的场景：不走 `setup()`（不要真 CLI 的登录，也不起共用页面）。 */
const STANDALONE = new Set([
  "9",
  "11",
  "12",
  "13",
  "14",
  "15",
  "16",
  "17",
  "18",
  "19",
  "20",
  "21",
  "22",
  "23",
  "24",
  "25",
  "26",
  "27",
  "28",
  "29",
  "30",
]);

/**
 * 依赖 ACP 会话 / 会话页的场景（12 六家 ACP、13 时间线、16 交接、28 按驱动判能力、
 * 29 自定义 ACP）。会话模式总开关关着（Armadra#1208）时一律记 skipped 并写原因，
 * 打开开关后自动恢复。30 是混合场景，自己在 ACP 两步上判。
 */
const SESSION_SCENARIOS = new Set(["12", "13", "16", "28", "29"]);
const sessionMode = sessionModeEnabled();
/** 跑场景 `id`：被会话模式门挡下就记 skipped、返回假。 */
function runnable(id) {
  if (!only.has(id)) return false;
  if (sessionMode || !SESSION_SCENARIOS.has(id)) return true;
  report.safety.before ??= fingerprint();
  scenario(id).skip(SESSION_MODE_OFF_REASON);
  return false;
}

async function main() {
  // C 档门：要起真 CLI / 真模型的，没设开关就在起任何进程之前退出。
  const shared = [...only].filter((id) => !STANDALONE.has(id));
  const real = [
    ...shared,
    ...(only.has("11") && realModel && !selfTest ? ["11 --real-model"] : []),
    ...(only.has("12") && sessionMode && !selfTest ? ["12"] : []),
    ...(only.has("13") && sessionMode && !selfTest ? ["13"] : []),
    ...(only.has("17") && !selfTest ? ["17"] : []),
  ];
  if (selfTest && shared.length > 0)
    throw new Error(
      `--self-test 只覆盖场景 11 / 12 / 13（9 本来就不要真 CLI）；去掉 ${shared.join("、")}`,
    );
  if (real.length > 0 && !realAllowed)
    throw new Error(
      `场景 ${real.join("、")} 会起真 CLI、用真账号与额度：按 tools/probes/README.md「C 档运行手册」准备好后以 ${REAL_FLAG}=1 运行；只验证探针本身用 --only 11,12 --self-test`,
    );
  report.mode = selfTest ? "self-test" : real.length > 0 ? "real" : "mock";

  // 共用装配要的 Claude / Codex 前提：缺哪家只跳过依赖它的场景，不让装配崩掉。
  // `--preflight` 只答这份计划、不起 core（只跑两家的 `--version`、读 auth.json
  // 的刷新时间）。
  const clis = shared.length > 0 ? cliPrerequisites({ home: homedir() }) : {};
  const plan = planScenarios(
    shared.filter((id) => id !== "6" && id !== "10"),
    clis,
  );
  const sharedRun = [
    ...plan.run,
    ...shared.filter((id) => id === "6" || id === "10"),
  ];
  report.preflight = {
    clis: Object.fromEntries(
      Object.entries(clis).map(([id, entry]) => [
        id,
        entry.ok
          ? { ok: true, version: entry.version }
          : { ok: false, reason: entry.reason },
      ]),
    ),
    run: sharedRun,
    skip: plan.skip,
  };
  if (preflight) {
    report.safety.before ??= fingerprint();
    console.log(JSON.stringify(report.preflight, null, 2));
    report.status = "preflight";
    return;
  }

  // 场景 9 用假 CLI、自己起一套 core：单跑它时不要真 CLI 的登录，也不起页面。
  if (only.has("9")) {
    report.safety.before ??= fingerprint();
    await scenario9();
  }
  // 场景 11 同样自己起一套 core、用脚本化模型：不要登录、不起页面。
  if (only.has("11")) {
    report.safety.before ??= fingerprint();
    await scenario11();
  }
  // 场景 12 自己起 core、页面与六家 ACP 入口的隔离包装。
  if (runnable("12")) {
    report.safety.before ??= fingerprint();
    await scenario12();
  }
  // 场景 13：时间线一致性，自己起 core 与两家的隔离包装。
  if (runnable("13")) {
    report.safety.before ??= fingerprint();
    await scenario13();
  }
  // 场景 14：分派基准（#704），真模型；没有前提就记 skipped，不进 CI。
  if (only.has("14")) {
    report.safety.before ??= fingerprint();
    await scenario14();
  }
  // 场景 15：协调者主动接单（#830），脚本化模型 + 本地假 Gitea；要等定时器，不进缺省。
  if (only.has("15")) {
    report.safety.before ??= fingerprint();
    await scenario15();
  }
  // 场景 16：对话交接 v2（#872），假 ACP Agent 与夹具转录，不要登录、不起页面。
  if (runnable("16")) {
    report.safety.before ??= fingerprint();
    await scenario16();
  }
  // 场景 17：终端 OpenCode 的画布审批（#857），真 OpenCode、免费模型；自己起 core。
  if (only.has("17")) {
    report.safety.before ??= fingerprint();
    await scenario17();
  }
  // 场景 18：工作流 v2（#996），假 CLI、自己起 core，不要登录与真模型、不起页面。
  if (only.has("18")) {
    report.safety.before ??= fingerprint();
    await scenario18();
  }
  // 场景 19：终端 grok 审批卡在画布里答复（#1027），真 grok + 脚本化模型，自己起 core。
  if (only.has("19")) {
    report.safety.before ??= fingerprint();
    await scenario19();
  }
  // 场景 20：worker 前缀与 ask / reply 往返（#1091），假 CLI、自己起 core，不要登录与真模型。
  if (only.has("20")) {
    report.safety.before ??= fingerprint();
    await scenario20();
  }
  // 场景 21：投递后的提交确认与 SUBMIT_UNCONFIRMED 回执（#1093），假 CLI、自己起 core。
  if (only.has("21")) {
    report.safety.before ??= fingerprint();
    await scenario21();
  }
  // 场景 22：限流原因识别与全员空等（#1123），假 CLI、自己起 core，约 2 分钟。
  if (only.has("22")) {
    report.safety.before ??= fingerprint();
    await scenario22();
  }
  // 场景 23：交付校验与未报告（#1120），假 CLI、自己起 core，约 3 分钟。
  if (only.has("23")) {
    report.safety.before ??= fingerprint();
    await scenario23();
  }
  // 场景 24：按编号引用（#1125），假 CLI、自己起 core，约 2 分钟。
  if (only.has("24")) {
    report.safety.before ??= fingerprint();
    await scenario24();
  }
  // 场景 25：汇合（#1122），假 CLI、自己起 core，约 4 分钟。
  if (only.has("25")) {
    report.safety.before ??= fingerprint();
    await scenario25();
  }
  // 场景 26：成员加帮手（#1124），假 CLI、自己起 core，约 3 分钟。
  if (only.has("26")) {
    report.safety.before ??= fingerprint();
    await scenario26();
  }
  // 场景 28：按驱动判能力（#1010、#1016），假 ACP Agent、自己起 core，约 2 分钟。
  if (runnable("28")) {
    report.safety.before ??= fingerprint();
    await scenario28();
  }
  // 场景 29：用户自定义 ACP Agent（契约 §145.7），目录批的假 ACP 代理、自己起 core，约 2 分钟。
  if (runnable("29")) {
    report.safety.before ??= fingerprint();
    await scenario29();
  }
  // 场景 30：跨机器 Agent 的回环验收（契约 §144–§153），两个真 core、假 CLI 与假 ACP 代理，约 4 分钟。
  if (only.has("30")) {
    report.safety.before ??= fingerprint();
    await scenario30();
  }
  // 场景 27：工作流里的交付与汇合（#1120、#1122），假 CLI、自己起 core，约 5 分钟。
  if (only.has("27")) {
    report.safety.before ??= fingerprint();
    await scenario27();
  }
  for (const [id, reason] of Object.entries(plan.skip))
    scenario(id).skip(reason);
  if (sharedRun.length === 0 && !setupOnly) return;
  const ctx = await setup(clis);
  if (setupOnly) {
    const s = scenario("setup-only");
    const titles = ctx.seeded.map((node) => node.title);
    s.check("共用装配走完，core 在跑", ctx.runtime.exitCode === null, titles);
    s.check(
      "只给可用的那几家建节点",
      titles.includes("codex-a") === clis.codex.ok &&
        titles.includes("claude-a") === clis.claude.ok,
      { titles, codex: clis.codex.ok, claude: clis.claude.ok },
    );
    s.finish();
    state.currentScenario = "teardown";
    return;
  }
  for (const [id, run] of SCENARIOS) if (sharedRun.includes(id)) await run(ctx);

  state.currentScenario = "teardown";
  const { page, all, board } = ctx;
  if (page !== undefined) await page.shot("final", undefined);
  report.deliveries = all(
    "SELECT target_node_id, outcome, target_state, receipt, created_at FROM agent_deliveries ORDER BY created_at",
  );
  report.nodes = all(
    "SELECT id, title FROM nodes WHERE board_id = ?",
    board.id,
  );
}

// 被中断也要收尾：不收的话 core、tmux 服务器、Vite 与临时目录都留在机器上。
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    report.error = `被 ${signal} 中断`;
    finalize();
  });
}

try {
  await main();
} catch (error) {
  report.error = error instanceof Error ? error.message : String(error);
  console.error(`  FAIL  ${error?.stack ?? error}`);
} finally {
  finalize();
}
