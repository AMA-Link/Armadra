# M0 执行器探针

这些入口只核验底层可行性，不启动应用服务，不构成完整浏览器或 Windows 持久终端实现。全部命令从仓库根目录运行；无需修改根 manifest。

## 本机 controller 客户端

```sh
pnpm libs:build
pnpm --filter @armadra/desktop build
pnpm plugin:build
pnpm controller:probe
```

`controller-smoke.mjs` 真起临时 core，从不同工作目录执行纯 Node 客户端，验证
doctor、显式 workspace/profile/board、批量图校验、同键重放与撤销。它强制
`ARMADRA_NO_GLOBAL_WRITES=1`，所有凭据和数据库在临时目录，并核对真实 Codex
配置摘要前后不变。输出含 CLI 调用与输入输出字节计量；该探针不运行 Agent，
不代表宿主插件安装或真实 Codex→Claude 验收。完整证据见
[本地 CLI 插件进度](../../docs/status/local-cli-plugin.md)。

`controller-run.mjs` 支持默认依赖闭环、`--cancel`（另一个运行必须存活）、
`--large-output`（2 MiB 原始日志保持有限查询输出）、`--crash` 和
`--fault=launch.before|launch.after|delivery.before|delivery.after`。精确故障先运行
`node tools/probes/build-controller-fault.mjs`；CLI 不提供故障注入入口。
`--client=ABSOLUTE_INSTALLED_SCRIPT` 可选择安装缓存客户端。Linux/macOS CI 会执行
这些探针；需区分工作流已配置和 runner 已通过。

`node tools/probes/controller-canvas.mjs` 使用已有 Chrome（CHROME_PATH 可选）打开真实
应用页面，验证创建不启动、后台启动只附着、关页运行继续、重挂载不重复。页面的
编辑租约先被正确拒绝，再由隔离页面离开自己的 presence 后建图。`controller-host.mjs
ABSOLUTE_PLUGIN_DIRECTORY` 则启动已登录的真实 Codex 新会话，调用已安装 Skill/client；
内层仍是假 Agents。只放行临时目录和指定 Unix socket，不修改全局权限、凭据或
Hook 配置。两者证据在 target/local-cli-evidence，均不代表真实双 Agent 通过。

真实模型入口为 `controller-real.mjs`，依赖已运行的临时 core、明确 workspace/board、
独立登录且预先信任项目与 Hook 的隔离 Codex home，以及真实 Claude。先运行
`pnpm controller:real:test` 和 `pnpm controller:real:preflight`；完整命令、路径约束、
checkpoint 和质量门见[真实双 Agent 入口](../../docs/guides/local-cli-plugin.md#真实双-agent-验收入口)。
单测通过或前置不足时输出 blocked 均不代表真实 A16 通过。

## 分档

按[补全架构](../../docs/design/completion-architecture.md) §12 分三档。A 档由 `tools/ci/e2e.mjs --tier a` 按 `tools/ci/e2e.d/` 的清单跑（一条一个文件 `<id>.json`，新增探针就新增一个文件）（[执行计划](../../docs/design/completion-plan.md) G0-4 建）；外部服务的替身来自 `tools/dev-stack/`，没有 Docker 时相关条目记 `skipped`。

| 档  | 本目录的探针（计划中新增的见架构 §12）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | 何时跑                              | 失败时       |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------- | ------------ |
| A   | `server-e2e`、`ui-features-e2e`、`core-terminal-smoke`、`core-terminal-lifecycle`、`core-terminal-program-status`、`remote-e2e`、`gateway-e2e`、`design-showcase`、`overlay-safe-area`、`realtime-e2e`、`join-no-refresh`、`ws-mux-e2e`、`acp-e2e`、`push-e2e`、`workflow-e2e`、`agent-e2e-self-test`（场景 11 / 12 的 `--self-test`）、`link-e2e`（场景 30，跨机器回环验收：两个真 core 在 127.0.0.1 上配对，控制端在执行主机上派活、断线重连、跨机审批与 ACP；假 CLI 与假 ACP 代理，约 1 分钟，要 tmux 与 git，不要登录与真模型）、`agent-refs-e2e`（场景 24，按编号引用；假 CLI，不要登录与真模型）、`agent-handoff-e2e`（场景 16，对话交接 v2；假 ACP Agent 与夹具转录，不要登录与真模型）、`dispatch-view-e2e`（协调者派发的节点跟随会话 / 终端偏好；会话体由 core 起进程；假 ACP Agent 与假启动程序）、`claude-mod-launch`（要 Claude Code ≥ 2.1.293，没有时记 skipped）、`claude-mod-acp`（要自带 Claude Code ≥ 2.1.293 的 `claude-agent-acp`，没有时记 skipped） | 每次 push（`ci.yml` 的 `e2e` 作业） | 阻断合并     |
| B   | `packaged-smoke`、`deb-install`、`core-terminal-packaged`、`server-perf`、`terminal-memory`、`update-e2e`、`server-e2e --container`、`server-e2e --proxy=caddy`、`crash-report-e2e`、`mobile-shell-e2e`、`windows-acceptance`（windows runner 作业）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | `nightly.yml`                       | 开 issue     |
| C   | `agent-e2e`（真 CLI 与额度，`ARMADRA_E2E_REAL=1`，见「C 档运行手册」）、`canvas-stress`（真实会话）、`windows-acceptance`（Windows 真机）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | 手动；清单在执行计划 §5             | 记进状态文档 |

其余脚本（`browser-cdp`、`git-tool-window`、`forge-panel`、`connection-drag`、`canvas-tidy`、`browser-agent-e2e`、`timezone-picker`、`language-load`、`launch-concurrency`）是单项核验，本地按需手动跑；`relay-web-e2e` 要 armadra-cloud 的检出，也是本地手动跑（见「中继托管页面端到端」）；`saas-host-e2e` 要一个已经在跑的 SaaS 部署，本地手动跑（见「控制台 `/h/` 端到端」）；`mermaid-trusted-types` 本地手动跑（见「Mermaid 在强制 Trusted Types 下渲染」）。平台探针 `personal-roundtrip`、`multi-source`、`link-join`（A 档）与 `nat-core-offline`、`webkit-roundtrip`（B 档）同样要 armadra-cloud 的检出（CI 上记 skipped）；后两者与 `multi-source` 的中继在容器里（要 Docker），`pnpm platform:e2e` 一次跑完，共用件在 `platform-lib.mjs`；经中继的客户端（端到端通道，复用 `@armadra/shared/e2e`，要先 `pnpm libs:build`）在 `e2e-client.mjs`，`language-load --relay`、`personal-roundtrip --issuer` 与上面几条探针都用它。

探针起的 core、服务器壳、桌面壳一律用临时 HOME（`probe-home.mjs`：HOME、XDG、各 CLI 配置目录与 git 全局配置都指进 mktemp 目录，并去掉指向真实账号的凭据变量），不读写操作员自己的 HOME。新写的探针也照此办；Vite / pnpm 这类工具链进程不在此列。macOS 上 `isolatedEnv` 同时设 `ARMADRA_SECRET_BACKEND=file`（不用它的探针在起 core 的环境里自己写上）：钥匙串整个账户只有一份，临时 HOME 下也没有默认钥匙串。core 自己对非默认数据目录也不碰钥匙串、没有默认钥匙串时不弹窗（契约 §102.1）。

## 并发启动多个 Codex

`launch-concurrency.mjs`（契约 §52）：起临时 core，三个终端各跑一个假 `codex`（同一份状态目录同时只容得下两个在自举，慢启动 2.5 s）。不过闸门同时敲时恰好一个启动失败，`launch-result` 判它 `failed`；先 `launch-slot` 再敲时闸门间隔 ≥ 500 ms 逐个放行，三个都 `started`。不用真 CLI、不碰账号与钥匙串（`ARMADRA_SECRET_BACKEND=file`），`ARMADRA_NO_GLOBAL_WRITES=1`，约 80 s。

```sh
pnpm libs:build && pnpm --filter @armadra/desktop build
node tools/probes/launch-concurrency.mjs
```

## Windows 真机验收

`windows-acceptance.mjs`（补全计划 G3-2）：在 Windows 上一键装 NSIS 包、起应用、验会话宿主与命名管道、三种 shell 里的 `armadra-launch.exe`（参数、注入、凭据兑换）、DPAPI 凭据状态、回环 Gateway、文件监听、保活、杀主进程后接回、ConPTY 关闭、静默卸载与用户配置快照，写 `result.json`。只要 Node 22；纯函数一半在 `windows-acceptance-lib.mjs`（会话宿主代答段在 `windows-acceptance-replies.mjs`，干跑自检在 `windows-acceptance-selftest.mjs`，本机探测在 `windows-acceptance-machine.mjs`，lib 与主文件重新导出，导入方不用改），临时 HOME 用同目录的 `probe-home.mjs`，拷到别的机器上要把这些文件一起带上。

```powershell
node tools/probes/windows-acceptance.mjs --installer .\Armadra-Setup-0.1.0-x64.exe [--soak-minutes 30] [--with-codex] [--require-signed]
node tools/probes/windows-acceptance.mjs --app <Armadra.exe>
node tools/probes/windows-acceptance.mjs --dry-run
```

检查项、结果文件的形状与回传方式见[开发指南](../../docs/guides/development.md)「Windows 真机验收」。干跑在三个平台的 `pnpm release:test` 里（`windows-acceptance.test.mjs`）；`nightly.yml` 的 `windows-acceptance` 作业在 windows runner 上打包并完整跑一遍（保活两分钟）。

## 受控 Chromium

需要 Node.js 22+（内置 WebSocket/fetch）和已安装的 Chrome/Chromium；脚本不下载浏览器。默认探测系统常见安装路径，也可显式选择可执行文件：

```sh
node tools/probes/browser-cdp.mjs
CHROME_PATH='/path/to/chrome' node tools/probes/browser-cdp.mjs /path/to/output-directory
```

Windows PowerShell：

```powershell
$env:CHROME_PATH = 'C:\Program Files\Google\Chrome\Application\chrome.exe'
node tools/probes/browser-cdp.mjs
```

每次创建独立输出子目录，默认位于已忽略的 `target/m0-probes/`。产物包括 `result.json`、`browser.png`（截图步骤通过后）和 `chrome-stderr.log`。结果包含实际浏览器版本、系统和能力；失败返回非零退出码。

浏览器 profile 在系统临时目录中新建，正常结束或已捕获的失败均执行退出和 profile 清理；不使用已有 profile。测试 HTTP 服务和 CDP 仅绑定本机随机端口。脚本只向自身生成的表单页面注入固定测试代码，不接入真实账号。进程被强制杀死、系统崩溃等无法执行 finally 的情况需手动清理残留临时 profile。

探测导航、表单输入和点击、英文/中文/emoji 文本插入、Canvas/表单 PNG、滚动和 screencast ACK。中文文本插入不等于操作系统 IME composition 验证；没有验证画布节点裁剪/缩放、移动端、完整 Browser Worker 或性能预算。跨平台分支需在各自平台运行后才算验证。

## Git 工具窗口截图

真机渲染 [Git 工具窗口](../../docs/design/git-tool-window.md) §2 的两个页签：临时数据目录里的 core（`apps/desktop/out/core/main.js`）、含三个检出的临时工作空间（根仓库有已暂存 / 未暂存 / 未跟踪的改动与一条 stash，嵌套仓库停在一次 merge 冲突上，另有一个链接 worktree）、Vite 开发服务器，以及新 profile 的无头 Chrome。

```sh
pnpm --filter @armadra/desktop build
node tools/probes/git-tool-window.mjs [输出目录]
```

产物默认在 `target/git-tool-window/`：桌面 1440×900 的 `log-desktop.png`（三栏）、`log-maximized.png`、`commit-desktop.png`、`commit-maximized.png`，手机 390×844 的 `mobile-commits.png` / `mobile-branches.png` / `mobile-details.png` / `mobile-diff.png`（日志页的四级导航）与 `mobile-commit.png`，加一份 `result.json`。手机那几张按应用自己的行为开成最大化（`shell/MobileBottomNav.tsx`），桌面停在底部。端口随机（不用 1420 / 1421 / 43120 / 43121），数据目录与浏览器 profile 都是 `mktemp` 出来的，跑完删除；不读写操作员自己的数据目录、凭据或任何远端。页面入口（`apps/web/git-window-probe.html` 与 `src/git-window-probe.tsx`）由脚本临时写入、结束时删除——应用首页要先选工作空间，而这次要看的是窗口本身。

## Git 托管面板截图

真机渲染 Git 托管面板与「Git 托管」设置页（契约 §29，G5-15）：临时数据目录里的 core、回放 `apps/desktop/src/core/forge/fixtures/gitlab/` 的本机假 GitLab、Vite 开发服务器与无头 Chrome；`ARMADRA_DEV_STACK=1` 时再对 dev-stack 的真 Gitea 现建令牌与私有仓库（跑完删掉）。页面里的 GitHub 会话直接置成可用，会话握手不在这里验。

```sh
pnpm --filter @armadra/desktop build
[ARMADRA_DEV_STACK=1] node tools/probes/forge-panel.mjs [输出目录]
```

产物默认在 `target/forge-panel/`：`settings.png`、`gitlab-list.png`、`gitlab-detail.png`、`gitlab-issues.png`、`unknown.png`，有 Gitea 时加 `gitea-list.png`、`gitea-detail.png`，以及 `result.json`。页面入口（`apps/web/forge-panel-probe.html` 与 `src/forge-panel-probe.tsx`）由脚本临时写入、结束时删除。

## 设计展示页截图

[设计展示页](../../docs/design/design-showcase.md) §3 的探针：只起一个随机端口的 Vite 开发服务器与新 profile 的无头 Chrome，不起 core 与 tmux，`ARMADRA_DATA_DIR` 指到空的临时目录，跑完删除。

```sh
pnpm libs:build
node tools/probes/design-showcase.mjs [输出目录] [--only=tokens,acp] [--theme=dark] [--width=390] [--diff=<上一次的输出目录>]
```

矩阵：`ShowcaseApp.tsx` 登记的 17 个分区 × 深浅两套主题 × 1440×900 / 1024×768 / 390×844 三种视口，每张是 `showcase.html?theme=…&only=1#<分区>` 的整页截图，文件名 `<分区>-<主题>-<宽>.png`。另做六项核验：深浅主题各执行一次 `window.__showcaseContrast()`，按浏览器算出的颜色核算设计系统 §2.1–§2.5 的每一对（文字 4.5、图形 3），低于阈值即失败；`components` 分区按 Tab 走一遍，每个可聚焦元素都要命中 `:focus-visible` 且看得见焦点环（Radix 漫游焦点组的根按一个落点算）；`prefers-reduced-motion: reduce` 下 `canvas` 分区没有在跑的动画、隔 700ms 的两张图逐字节相同（额外存 `canvas-<主题>-1440-reduced-motion.png`）；同一模拟下 `status`、`coordinator`、`motion` 三个分区没有位移 / 缩放 / 无限循环的动画（转圈除外，额外存 `<分区>-<主题>-1440-reduced-motion.png`），`motion` 分区另跑十种配方的基线对照（证明检测不是空跑）与指示器 / 数字当拍落位；设置弹窗宽 = 视口 −48（上限 1600）、左导航 = `clamp(200px, 18%, 256px)`；`forced-colors: active` 下焦点仍有轮廓（额外存 `components-<主题>-1440-forced-colors.png`）；控制台 error 与未捕获异常算失败。每个「视口 × 主题」一轮换一个新页面（同一渲染进程连续导航几十次后会内存涨满、canvas 分区卡死不就绪）。`apps/web/dist/` 存在时（CI 先构建）顺带确认产物里没有展示页的文件与代码。

产物默认在 `target/design-showcase/`：全部 PNG 与 `result.json`（分区、主题、视口、每张耗时、对比度表、Tab 结果、减少动效与强制颜色两项媒体模拟、控制台）。`--diff` 逐像素比较同名 PNG，差异超过 0.5% 的列进 `changed`，给改样式前后对照用。画布分区的节点体是静态内容（真终端要连 core）。没有验证：真实触屏、系统高对比主题本身（只模拟了 `forced-colors`）、Windows 与 Linux 上的字体渲染差异（CI 只在 Linux 跑）。

## 浮层安全区

设计系统 §3.1 的浮层部分：Popover / DropdownMenu / Select / Tooltip 的 `collisionPadding`（`apps/web/src/ui/safe-area.ts`）与 Dialog / Sheet 的让位。只起随机端口的 Vite 与新 profile 的无头 Chrome，`ARMADRA_DATA_DIR` 指到空临时目录，不起 core。

```sh
pnpm libs:build
node tools/probes/overlay-safe-area.mjs [输出目录]
```

桌面 Chromium 的 `env(safe-area-inset-*)` 恒为 0，探针在根元素上写模拟的 `--safe-*` 与 `--window-controls-top`（iPad 窗口化 1180×820、手机横屏 844×390 两组），经 `src/showcase/overlay-probe.tsx` 把触发器钉在可用区域的四个角，量浮层外框是否整个落在安全区内；Select 有安全区时改用 popper；高 2000px 的对话框被限在安全区内；组件分区的右侧抽屉内边距等于安全区、关闭钮让开。另挂一遍 `collisionPadding={0}` 的对照，必须量出越界。产物 `target/overlay-safe-area/`：`result.json` 与对话框、抽屉截图。没有验证：真机上 `env()` 的取值与窗口控件的实际大小（由手机壳原生层给）。

## 连线拖拽成功率

复现并守住[用户实测反馈](../../docs/status/platform-implementation-status.md) F6「Agent 圆点之间拖拽有时拉不出箭头」。用 CDP 的真实鼠标事件从一个终端节点的右把手拖到另一个节点身上，重复 N 次（默认 20），每次成功后点 Dock 的「撤销」把边收回来再拖下一次。

```sh
pnpm --filter @armadra/desktop build
node tools/probes/connection-drag.mjs [输出目录] [次数]
```

跑的是应用自己的首页（`?workspace=…&board=…` 深链，见 `apps/web/src/app/use-board-sync.ts`），底下是临时数据目录里的 core、临时工作空间与新 profile 的无头 Chrome；端口随机（不用 1420 / 1421 / 43120 / 43121），跑完全部删除，不读写操作员自己的数据目录或凭据。

产物默认在 `target/connection-drag/`：`result.json` 记成功次数、把手实测尺寸与每次失败时指针底下的元素，第一次失败时另存一张 `failure.png`。把手量到小于 12px 直接失败——那说明 React Flow 自己的样式表又盖过了 `apps/web/src/styles/nodes.css`，圆点和它的 34px 命中区会一起被推到节点外面，正是 F6 的根因。

两个节点在种子里就带着名字（`data.handle`）：两端缺名字时，连线一建立就会弹起名对话框（[Agent 投递](../../docs/design/agent-delivery.md) §2.2 的 `requestNodeNames`），它的遮罩会吃掉紧接着的「撤销」点击。点撤销前若看到对话框遮罩，脚本直接报「连线后弹出了对话框」，不会把它误记成撤销失败。起名对话框本身不在这里验证。

只覆盖鼠标：触屏的 pointer 事件、缩放后的坐标换算与多显示器缩放都没有验证。

## 画布压力（30 个终端 + 真实会话）

既有基线（[React Flow 画布](../../docs/history/canvas-react-flow.md) §6.5）的 30 个终端节点**没有会话**，量不到用户报的卡顿。这个脚本把那一列补上：每个终端节点都真的连着一个 core 的 PTY。

```sh
pnpm libs:build
pnpm --filter @armadra/desktop build
node tools/probes/canvas-stress.mjs [输出目录] [终端数]
```

`pnpm libs:build` 不能省：Vite 从 `packages/shared/dist` 解析 `@armadra/shared`，没构建过的工作区只会得到一块 Vite 错误遮罩，而画布一个节点都不挂——脚本会在「挂载情况」那一步报 0 个 RF 节点。

量七段：空闲 3 s / 手形平移 900 步 / 拖一个节点 540 步 / ctrl+滚轮缩放（放大再缩小 48 步）/ 框选（拖一个盖住全部节点的框 240 步）/ 便签连续输入 100 字符 / 另一张板（300 条 × 40 点 v2 墨迹，白板字节数一并记）上手形平移 900 步。每段记平均 fps、p50、p95、最慢一帧、超过 33.4 ms 的帧数、长任务数（>50 ms）、主线程脚本+布局+样式耗时与任务总耗时（CDP `Performance.getMetrics` 差值，与刷新率无关）、JS 堆与 DOM 节点数；另外单独量一次「销毁一个会话」引发多少个组件重渲。重渲计数注入 React DevTools 的 hook 垫片（React 只在 hook 先于它就位时才给 fiber 打开 ProfileMode），判据抄 DevTools 自己的 `didFiberRender`，并且只走这次 commit 真正碰过的子树——React 在高层 bail out 时不克隆子节点，不设这道门会把没渲染的子树全部数进来。

视口写死在 `zoom 0.35`，30 个终端全部在视口里、画布不裁剪，与既有基线同一个最坏情况。产物默认在 `target/canvas-stress/`：`result.json` 与 `canvas.png` / `mounted.png`。

便签那一段点的是便签正文，找 textarea 也限在 `[data-slot="sticky-node"]` 里：每个终端的 xterm 都挂着一个隐藏的 helper textarea，排在便签前面。2026-09-26 之前的脚本用的是不限范围的 `querySelector("textarea")`，字符其实打进了第一个终端的 PTY——那之前记下的「输入 100 字符」各项数字量的都不是便签。

**默认不封顶**：Chrome 带 `--disable-gpu-vsync --disable-frame-rate-limit`，有画面变化时 rAF 不再卡在 60 Hz（`CANVAS_BENCH_CAPPED=1` 退回封顶）。画面完全不变（空闲）或被固定打字间隔限住（输入）的段，帧指标反映的是 Chrome 无损伤时的 60 Hz 心跳而不是引擎，所以这两段只比 CPU、长任务、堆与 DOM 节点；p50 / p95 帧时不封顶后是双峰的（p95 压在 17.7 ms 上），写进 result.json 但不进比较。每段的输入是固定步数，两个引擎吃到同一串输入。撤销栈深度放在最后数——数法是一直点到按钮灰掉，那会真的把改动撤回去。

### 基准对比

```sh
# 跑 7 次（输出目录每次用新的，聚合只收这一轮的 result.json）
node tools/probes/canvas-stress.mjs <输出目录>
# 多次运行取逐项中位数，写成聚合文件（记机器、内存、Chrome、提交号与每项 [最小, 最大]）
node tools/probes/canvas-bench-aggregate.mjs <候选.json> <result.json …>
# 对入库基准逐项比较；任一指标不过退出码 1
node tools/probes/canvas-bench-compare.mjs tools/probes/canvas-bench-next.json <候选.json>
```

每项指标的方向（越大越好 / 越小越好）定义在 `canvas-bench-lib.mjs` 的 `SEGMENT_METRICS` 与 `GLOBAL_METRICS`，表里逐行打印。默认严格更优才过，例外：

- `floor`：计数类指标（超 33.4 ms 帧数、长任务数）基线已是 0 时无法更优，候选也是 0 算过；
- `tie`：已在下限或两边存同一份内容的指标（打字 commit 数、白板字节数），持平算过；
- `noise`：最慢一帧、超 33.4 ms 帧数、长任务数、JS 堆、输入到出帧延迟与整个空闲段，受 GC、帧心跳量化左右，候选中位数不超过基线 7 次里最差的一次（聚合文件的 `bounds`）算过；
- `record`：平均 fps 只记录。不封顶后它数的是每个输入出了几帧，判别改用输入到出帧延迟。

主线程耗时、任务总耗时、DOM 节点数与重渲计数始终严格更优才过。`tools/probes/canvas-bench-next.json` 是自研画板引擎的基准，`canvas-bench-baseline.json` 是删掉旧引擎（`@xyflow/react`，Armadra#952）前在同一个提交上交替运行的对照，只留作记录。两份都只能与同一台机器、同一版 Chrome 的结果比较。便签与输入选择器在 `canvas-bench-lib.mjs` 的 `SELECTORS`，`canvas-bench.test.mjs` 会读 `StickyNode.tsx` 断言这些 `data-slot` 仍在（#956）。

## 画布整理（导入不被打散、主从成簇）

复现「导入项目后点整理，导入的东西被打散成一长排、Agent 簇散落」（UI 设计 2026-10-07 §6）。画布里放 1 个主 Agent + 3 个子 Agent（主从边）、一个连着子 Agent 的浏览器、一张走新入口导入的 Mermaid 图（自带组）、一张修复前那样散在顶层的 Mermaid 图与几笔手画框线，点 Dock 上的「整理」。

```sh
pnpm libs:build
pnpm --filter @armadra/desktop build
node tools/probes/canvas-tidy.mjs [输出目录]
```

断言：主从边条数不变；顶层对象两两不重叠；导入组、散落的旧导入、手画框线各自内部相对位置不变；子 Agent 保持原阅读顺序、在主右侧同一列、顶对齐且等距，浏览器挂在所连子 Agent 正下方；顶层节点在 8px 网格上；包围盒宽高比 < 6（不是一长排）；再整理一次位移为 0；撤销一次整块回到整理前。产物默认在 `target/canvas-tidy/`：`result.json`、`before.png`、`after.png`。

主从角色在页面里用 `setEdgeRole` 设（等实时协同首次同步、画布可写之后），因为文档 REST 保存不收边的 `role`。断言读的是页面 store（模块从 Vite 的 `/src/...` 取，与应用同一份实例）；整理过渡在 `prefers-reduced-motion` 下跳过，所以截图不用等动画。core、HOME、数据目录与浏览器 profile 全是临时的，跑完删除。

## core 的终端域

三个脚本，三个不同的问题。结果与结论记在 [TypeScript Core 进度](../../docs/status/typescript-core-status.md)。

```sh
pnpm --filter @armadra/desktop build                      # 产出 out/core/main.js

node tools/probes/core-terminal-smoke.mjs                 # 建 / 附 / 打字 / 断 / 重附 / 销毁
node tools/probes/core-terminal-lifecycle.mjs             # 会话的生命周期：退出、回收、重启后的对账
node tools/probes/core-terminal-program-status.mjs        # 程序自报的状态：OSC 7501 / 9;4 → terminal.program
node tools/probes/core-terminal-packaged.mjs              # 打包版，从页面开一个终端
```

- **smoke**：起一个 core，开终端，打字看回显，关掉 WS 再开一次确认看得见刚才那屏（`sawEarlierOutput`），最后销毁会话；顺带验证不存在的会话在升级前就被 404 拒掉。
- **packaged**：需要先 `pnpm --filter @armadra/desktop dist`（本机没有 `CSC_LINK` 时 `dist.mjs` 自动跳过签名与公证）。按访达的方式启动：`PATH` 只给 launchd 那条（`/usr/bin:/bin:/usr/sbin:/sbin`），数据目录用 `ARMADRA_DATA_DIR`、Chromium profile 用 `--user-data-dir`、`HOME` 都指到临时目录（HOME 也得临时：打包版的 core 启动时会迁走各 CLI 旧的全局安装、清掉上一版写进 `~/.codex/config.toml` 的会话级信任记录；画布内的 Codex 的信任记录在启动器的 `-c` 层里，不写进 `config.toml`），不碰操作员的 `~/Library/Application Support/Armadra`。本机装了 tmux（Homebrew 等常见位置）时，会话必须是 `tmux` 后端，资源采样（`GET …/resources`）也必须给出这个会话的 pid——两处各自找 tmux，都得用补过的 PATH。调试端口是运行时选的空闲端口，不是固定值：机器上另一个 Electron 占着固定端口时，探针会连上别人的渲染进程，失败起来和打包出错一模一样。

- **program-status**：tmux 与 direct 各一遍。终端里 `printf` OSC 7501 与 OSC 9;4，断言工作空间事件流上的 `terminal.program`；程序发 `OSC 7501 ; ?` 时读回 core 写进它输入的回应；tmux 那遍关掉终端的 socket 再用 tmux 的 `send-keys` 打字，证明没人看着时状态照样更新（契约 §53）。

这些脚本都用 `mktemp` 的数据目录与各自私有的 tmux socket，跑完 `kill-server` 并删掉目录；不碰操作者自己的数据目录或 tmux server。

core 被 SIGTERM 时按设计留着 tmux 会话（重启后接回），所以探针删掉临时数据目录之前必须自己停 tmux server，否则 server 与它的 shell 会一直跑下去（曾经留下约 250 个）：用 `probe-home.mjs` 的 `killTmuxServer(dataDir)`。会重启 core、验证会话存活的探针不能用 `ARMADRA_REAP_ON_STOP=1`（它让 SIGTERM 也结束会话）。

## 节点凭据端到端

```sh
pnpm --filter @armadra/desktop build
node tools/probes/credentials-e2e.mjs [输出目录]   # 默认 target/probes/credentials-e2e-<时间>/
```

不用真实账号（契约 §20）：一个基础 CLI 为 Claude 的自定义 Agent 指向 `fixtures/env-echo.mjs`（只打印变量长度），凭据值是一串假令牌。断言 CLI 进程看到的长度正确、节点 shell 的 `env` 里没有这个变量、值不在画面 / 日志 / 答复里、基础 CLI 不匹配时起终端被拒、条目删掉后同一 shell 重跑启动器拒绝起 CLI。临时数据目录与 HOME，密钥后端 `file-encrypted`，`ARMADRA_NO_GLOBAL_WRITES=1`；Windows 上跳过。产物 `result.json`。

## 会话模式总开关

`SESSION_MODE_ENABLED`（`packages/shared/src/feature-flags.ts`，Armadra#1208）关着时会话页与 ACP 会话视图不可达。探针经 `tools/probes/session-mode.mjs` 读同一个常量：`acp-e2e`、`agent-attachments-e2e`、`agent-handoff-e2e`、`claude-mod-acp`、`personal-roundtrip` 在清单里写 `requires: ["session-mode"]`，整条记 skipped 并写原因；场景 12、13、28、29 由 `agent-e2e.mjs` 记 skipped（场景 16 只有 ACP，`agent-handoff-e2e` 整条由清单跳过；探针一个场景都没通过算失败，所以全部跳过的清单项要写 `requires`）；`link-e2e`（场景 30）跳过 ACP 两步，`remote-e2e` 跳过 `08b-remote-acp`，`ui-features-e2e` 跳过手机焦点页会话视图一步与「会话页选择工作空间」场景；`dispatch-view-e2e` 改验会话偏好被忽略、节点仍是终端体。打开开关后全部自动恢复。

## ACP 会话端到端

```sh
pnpm --filter @armadra/desktop build
node tools/probes/acp-e2e.mjs [输出目录]   # 默认 target/acp-e2e/
```

真 core、真 Vite 页面、新 profile 的无头 Chrome（契约 §14.2–§14.4）。ACP Agent 是 `@armadra/agent/acp` 的假 Agent，注册成基础 CLI 为 OpenCode 的 `custom:` 条目，不用真实账号、不起真 CLI。两个以 ACP 驱动的节点 A → B：页面挂载即起会话（`terminal_sessions` 的 `acp` 行）→ 会话视图里发一句、回复流进来、状态来源 `acp` → 审批卡在页面上点「拒绝」（审批行 `deny`、审计 `route = acp`）→ `armadra-hook canvas send` 从 A 投给 B（`delivered`，B 的会话视图里看得到）→ 经节点菜单切到终端视图再切回（同一行、代次 +2、CLI 会话接回、之前的对话还在）→ 打开 Eco（`ARMADRA_TEST_ECO_IDLE_SECONDS=3`）让 A 休眠、再在页面上发一句唤醒（同一行、适配器 pid 换了、CLI 会话 id 没变）→ 全程没有控制台错误。临时数据目录与 HOME，`ARMADRA_NO_GLOBAL_WRITES=1`。产物 `result.json` 与 `01-sessions-open.png` … `09-woken.png`。

## 本轮界面功能的端到端验证

真 core（`apps/desktop/out/core/main.js`）、真 Vite 页面、新 profile 的无头 Chrome，经浏览器级 CDP 连接驱动；多设备场景用两个独立的 browser context 当两台设备。场景拆在 `ui-features/` 里，共用一套临时环境（`harness.mjs`），媒体夹具与截图像素统计在 `fixtures.mjs`。

## 实时协同端到端

[补全架构](../../docs/design/completion-architecture.md) §6.4 的页面侧：真 core、真 Vite 页面、新 profile 的无头 Chrome，两个独立 browser context 同开一块板（复用 `ui-features/harness.mjs`）。

```sh
pnpm libs:build
pnpm --filter @armadra/desktop build
node tools/probes/realtime-e2e.mjs [输出目录]
```

验证：第一台打开即切到实时（`GET …/realtime`）、两边在线条列出对方；两边同时各拖一个节点，两边与 core 物化的表一致；成员光标与选区外框；同一张便签一个在开头、一个在结尾同时输入，提交后收敛且两个人的字都在；断网（探针注入的 WebSocket 包装切断 `…/sync` 并拒绝重连）时顶部「离线编辑」、在线条置灰，期间的拖动对方看不到，恢复后自动重连补齐。最后一台开评论模式在便签上放钉并发送，另一台经 `board.comment` 看到评论钉（契约 §16.3）。产物默认在 `target/realtime-e2e/`。租约模式的多设备场景（`ui-features` 的 presence、`server-e2e`）开头先把 `collab.realtime` 关掉。

## 多端加入不刷新

终端多端尺寸与身份通知分级（completion-progress 的「多端加入不刷新」一节）的页面侧回归。真 core、真 Vite 页面、新 profile 的无头 Chrome（复用 `ui-features/harness.mjs`）。

```sh
pnpm libs:build
pnpm --filter @armadra/desktop build
node tools/probes/join-no-refresh.mjs [输出目录]
```

A（1440×900）打开一块有两个终端的板，手机端（390×844）、第二台桌面（1280×800）先后加入，再从手机端开一条终端连接发 `resize 40x12`。每一步之后断言 A：没有整页重载、节点与 xterm 没有重挂载、终端 WS 没有断开、3 秒内终端 output 帧为 0、tmux 里 A 的客户端与窗口尺寸不变、终端画面逐行相同、除周期性请求与在线心跳外没有重取、视口不变；手机那一端自己的客户端是 40×12。产物默认在 `target/join-no-refresh/`。

## 中继托管页面端到端

客户端包 §5（A3-4）：真个人中转（Go 中继的 `personal serve`，自签 TLS，`/app/` 托管本仓库的 `apps/web/dist`）、真 core（file 后端的 SecretStore，登记到中继、隧道连上、中继账号绑定为主人）、新 profile 的无头 Chrome（复用 `ui-features/harness.mjs`）。

```sh
pnpm libs:build && pnpm --filter @armadra/desktop build && pnpm --filter @armadra/web build
ARMADRA_PERSONAL_RELAY_HOME=<armadra-cloud 检出> node tools/probes/relay-web-e2e.mjs [输出目录]
```

中继是 armadra-cloud 的 Go 二进制（`armadra-relay`），各探针经 `cloud-source.mjs` 按优先级找：`ARMADRA_RELAY_BIN` → 检出里的 `go/bin/armadra-relay`（每次增量 `go build`，找不到 go 时沿用已有的并警告）→ 镜像（`ARMADRA_PROBE_RELAY_IMAGE`，或从检出的 `go/Dockerfile` 构建，`docker run` 同一条命令行；macOS 等非 Linux 平台上不支持 `--tls plain`）。要 `docker pause` 的探针（`multi-source`、`link-join`、`nat-core-offline`）始终用镜像。

验证：打开中继的 `/app/` 是中继登录页，中继账号口令登录后只有一台在线主机就直接进画布，请求都同源（`/v1`、`/s/<源>`）；经中继终端收发、实时板与本机页面双向同步；主机停掉隧道时通知条「等待上线」、再开由 `me.stream` 叫醒；杀掉中继再起，页面不刷新自己恢复。截 390 / 1440 宽、明暗两主题。产物默认在 `target/relay-web-e2e/`。

## 控制台 `/h/` 端到端（SaaS 部署）

设计 saas-host-open §8.1（第一版，E2–E6）：连一个已经在跑的 Armadra 云部署，起一台临时数据目录的服务器壳当 host1（设备码登录 owner、登记到团队即映射主人，跑完撤销这台），无头 Chrome 两个 browser context（owner、member）走 `/h/`：待确认放行、刷新与复制标签页、主机停起与中继节点重建、授予收窄去抖重登、撤销与控制台登出。控制台页面的 CSP 缺省换成云端要上的那一份（armadra-cloud#153：现有的逐条改写，`img-src` / `media-src` 加 `blob:`（`frame-src` 照原样、不放行 `blob:`）、`require-trusted-types-for 'script'`、`trusted-types armadra armadra-sanitize default dompurify`；`ARMADRA_SAAS_CSP=current` 不换），全程监听 `securitypolicyviolation`，要求违规为零。

```sh
pnpm libs:build && pnpm --filter @armadra/web build && pnpm --filter @armadra/server build
# 控制台页面：部署挂上这份 apps/web/dist，或给 ARMADRA_SAAS_WEB_ROOT=apps/web/dist 由探针答（不改部署）
NODE_EXTRA_CA_CERTS=<ca.crt> ARMADRA_SAAS_ISSUER=https://app.<域> ARMADRA_SAAS_SPKI=<叶证书 SPKI> \
  ARMADRA_SAAS_ACCOUNTS=<{ owner, member } 的邮箱与口令> [ARMADRA_SAAS_TEAM=test-team] \
  [ARMADRA_SAAS_COMPOSE=<compose 包装脚本>] [ARMADRA_SAAS_ONLY=E2,E6] [ARMADRA_SAAS_CSP=current] \
  node tools/probes/saas-host-e2e.mjs [输出目录]
```

E8（访客经分享链接落 `/h/`、刷新两次续上、撤销后「访问已被收回」）在 `saas-host-e2e-guest.mjs`，由主脚本调；`ARMADRA_SAAS_ONLY=E8` 只跑它（不让 owner 先进 `/h/`）。

产物默认在 `target/saas-host-e2e/`：`result.json`（含 `violations`）与截图。

## Mermaid 在强制 Trusted Types 下渲染

设计 saas-host-open §5.4 Q13：把 `fixtures/mermaid-trusted-types/` 的页面（应用里同一份 `lib/trusted-types.ts` 与 `renderMermaidSvg`）用 Vite 打包，回环静态服务的响应头带云端 `ConsoleCSP` 要的指令（`require-trusted-types-for 'script'`、`trusted-types armadra armadra-sanitize default dompurify`、`img-src 'self' blob: data:` 等，与 armadra-cloud#153 一致；`frame-src` 不放行 `blob:`），无头 Chrome 渲染 flowchart / sequence / class / state：与不强制 Trusted Types 的对照同宽、标签齐全、按 `blob:` 图片能显示，`securitypolicyviolation` 为零。名单里少了 `dompurify`（Mermaid 带的 DOMPurify 要建这个策略）时 flowchart 渲染不出来，探针会失败。

```sh
node tools/probes/mermaid-trusted-types.mjs [输出目录]
```

产物默认在 `target/mermaid-trusted-types/result.json`。

## 个人中转全流程（V1 / M1）

平台计划 V1：真个人中转（Go 中继的 `personal init` + `personal serve`，托管 `apps/web/dist`）、真 core、真 Electron、无头 Chrome，没有模拟的服务端。要 armadra-cloud 的本地检出（`ARMADRA_DEV_STACK_CLOUD_SRC`，或仓库旁的 `../armadra-cloud`；私有仓，CI 拉不到），或 `ARMADRA_RELAY_BIN`。清单 `tools/ci/e2e.d/personal-roundtrip.json` 依赖 `cloud`：没有检出时 e2e 运行器记 `skipped` 并写明原因，不算失败。

```sh
pnpm libs:build && pnpm --filter @armadra/desktop build && pnpm --filter @armadra/web build
node tools/ci/e2e.mjs --tier a --only personal-roundtrip
```

验证：中继 init（CA 指纹、口令不进输出、已初始化再 init 被拒）；core 登记、隧道 ready、绑定主人；`/app/` 账号口令登录、终端收发、实时板双向同步；分享链接 `/j/` 落地（片段被抹掉）、访客加入、开终端；桌面 Electron 粘贴链接并核对指纹、开终端；手机 390 宽模拟（来源 `https://localhost`、扫码结果注入）扫码挂载、开终端；撤销链接（accept 与落地页报错、已加入的访客被断开）、撤销登记（隧道停、中继答 `source_offline`、主人页面收到下线通知、中继侧撤销后不再签断言）；中继、core、Electron 与探针输出里没有口令、令牌与链接秘密。中继边缘对每个 IP 每分钟只放 200 次，所有客户端都来自回环，手机一步之前先等一个窗口。产物默认在 `target/personal-roundtrip/`（经运行器时在 `target/e2e/a/personal-roundtrip/`）。

指向已经在跑的中继（例如托管的 `relay.armadra.com`，Go 个人中转）：`personal-roundtrip.mjs --issuer <地址>`（账号与口令取环境变量 `ARMADRA_PROBE_RELAY_ACCOUNT` / `ARMADRA_PROBE_RELAY_PASSWORD`）。这个模式没有 init/serve、自签 CA、Electron 与手机，地址是 `http:` 时 core 以 `ARMADRA_RELAY_ALLOW_INSECURE=1` 放行明文 `ws://`；多出「只读分享」（只读工作空间链接与会话链接，访客会话是 viewer：看得到、建终端 403）与「媒体字节 Range」（经端到端通道按 core 的媒体票取，206、Content-Range、不认识的票 404）。访客的邀请令牌既是通道握手的 proof 也随 `cloud/login` 带上。跑之前记下账号上已有的源、设备与未撤销的链接，经中继起好终端后核对节点数据里写回了 `sessionId`、与 core 的会话行一致（实时板放行写入前的系统写回，#868）。跑完（不论成败）只撤本次新增的（`roundtrip-issuer.mjs`），结果写进 `result.json` 的 `issuerCleanup`；中途失败也不会留下离线源让下一轮停在「选择主机」。没有清单条目，切换或部署后手动跑。原 `--workerd`（本地 workerd 上的 Workers 中继）随 armadra-cloud#214 删除。

人机验证（契约 §62.2）：`relay-challenge-desktop.mjs` 起两台本地 Go 中继（回环明文 `--tls plain`；一台不配 Turnstile、一台配 Cloudflare 官方测试站点密钥）与隔离的开发构建 Electron，在设置 → 远程访问里真实添加中转账号：不声明挑战的中继不弹验证面板；声明了的，挑战页在桌面窗口（`http://127.0.0.1:<端口>`）里载入并报 `ready`、iframe 只挂一次、令牌从中继来源交回后面板关掉（测试密钥的答案没有 `action`，中继判 `challenge_invalid`，页面提示一次）。清单 `relay-challenge-desktop`（B 档，依赖 `cloud`）。

线上只读探针 `relay-live-readonly.mjs`：部署后对 `https://relay.armadra.com` 只发 GET `/health` 与 `/.well-known/*`（平台信息、公钥集无私钥分量、不种 Cookie），不登录、不登记；默认不在 CI 跑，没有清单条目：`node tools/probes/relay-live-readonly.mjs [--issuer 地址] [--json]`。

## 多源并存与 WebKit 跑法（经中继的数据流）

`multi-source`（A 档，要 Docker 与 armadra-cloud 检出）：两台 core（NAT 后的宿主 core 与第二台不带壳的 core）都登记到容器里的个人中转，桌面 Electron 经中继挂载两台（`relayed`，新设备由探针替两台 core 的主人核对校验码放行，契约 §77）。除侧栏分组、三个源各开终端、NAT 源下线灰显与恢复之外，补经中继的三条数据流：编辑器 `<video src>` 是页面经通道取回的 `blob:`（经中转的源不换媒体票，契约 §37.4），探针自己经端到端通道按 core 的媒体票与 `file-download` 取 `Range: bytes=0-1023` 都回 206，带中继令牌的明文请求答 404（契约 §78）；语言会话经中继 `initialize` + `didOpen` 后 mock 语言服务器的诊断回来，流断开后新开一条会话照样往返；浏览器节点的画面流经中继到达，点一下页面、重画后的新帧再回来。中继镜像可用 `ARMADRA_PROBE_RELAY_IMAGE` 指定（并行的工作树各用自己的标签，免得互相覆盖 `armadra-probe-relay:local`）。

`webkit-roundtrip`（B 档）：personal-roundtrip 里页面那几步换成 Playwright 的 WebKit（Safari / iPad 的引擎）：中继托管的 `/app/` 登录进画布、终端收发、空闲 6 秒后再 POST（中继与经中继的源各三轮，都要拿到 HTTP 答复）、空闲后终端再收发、编辑器视频按 Range 取到元数据。要根 devDependency `playwright-core` 与它的 WebKit：

```sh
pnpm exec playwright-core install webkit     # Linux 加 --with-deps
node tools/ci/e2e.mjs --tier b --only webkit-roundtrip
```

没装 WebKit 时运行器记 `skipped` 并写明安装命令；没有 armadra-cloud 检出时同样 `skipped`，所以 CI 上它目前总是 skipped（ubuntu 的 WebKit 依赖也重，放 B 档）。ACP 的 mock 发 prompt 不在里面：personal-roundtrip 本来没有那一步。

## 控制面端到端

契约 §35 的页面侧：两个 browser context 同开一块板，工作空间事件流经 `/api/ws` 订阅（复用 `ui-features/harness.mjs`，它的 `killCore` / `startCore` 在同一端口与数据目录上重启 core）。

```sh
pnpm libs:build
pnpm --filter @armadra/desktop build
node tools/probes/ws-mux-e2e.mjs [输出目录]
```

验证：两台都订上后另一块板的保存两边都收到；杀 core（SIGKILL）3 秒再同端口重启、重启前后都有事件，两边重连续订后一帧不少一帧不重；第二台断网 30 秒（CDP `Network.emulateNetworkConditions`，`WS_MUX_OFFLINE_MS` 可调），期间的事件恢复后补齐；第一台切到后台、core 停 8 秒再起，回到前台 3 秒内收齐。页面收到什么看 CDP 的 WebSocket 帧，真相是只读打开的 outbox。产物默认在 `target/ws-mux-e2e/`。

## 工作流端到端

```sh
pnpm --filter @armadra/desktop build
node tools/probes/workflow-e2e.mjs [输出目录]
```

不开页面、不用真账号：临时 HOME 里起 core，注册一个假 CLI 的自定义 Agent，经 `/api/workflows/*` 建两步模板（prompt → collect）并起跑，断言运行 `succeeded`、产出与收件箱；再经控制 socket 配对出本机主人，在 `/api/automations/*` 定义一个「运行工作流」的一次性计划（契约 §15.6）并激活，等调度到点起跑，断言多出一次带计划参数的成功运行、自动化运行落 `SUCCEEDED` 且只起了一次。产物默认在 `target/workflow-e2e/`。

## 崩溃上报对 GlitchTip（dev-stack）

```sh
pnpm dev-stack up glitchtip
pnpm libs:build
node tools/probes/crash-report-e2e.mjs [输出目录]   # 默认 target/crash-report-e2e/
```

[外部服务](../../docs/design/external-services.md) §11.2：真 `@sentry/node`，经 core 的请求错误路径（500 → `platform.reportError` → `apps/server/src/diagnostics.ts`）发到 dev-stack 的 GlitchTip，再用它的 API 取回事件，断言里面没有环境变量的值与名字、家目录、路径里的用户名、令牌、ANSI / 终端输出、用户与 extra，面包屑没有 data；没配 DSN 时同一路径不发。组织、项目与只读令牌由容器里的 `manage.py shell` 现建。用例本体是 `apps/server/src/diagnostics.devstack.test.ts`（平时 skipped），e2e 清单里是 B 档的 dev-stack 条目。

## Agent 协作端到端（真 Claude Code + 真 Codex CLI）

用真 CLI 把投递、依赖编排、组队与节能休眠走一遍。页面必须真的挂着这些终端节点：CLI 起来时的终端查询由 xterm 经页面写回 PTY，[状态文档](../../docs/status/typescript-core-status.md) §31.7 那个「Codex 首条任务投不出去」只在页面挂着时出现。每个 Agent 节点都由页面挂载、由页面敲启动行。

## 服务器壳端到端（账号、共享与 headless 浏览器）

真进程走一遍多人使用服务器壳的主线（[TypeScript Core 进度](../../docs/status/typescript-core-status.md) §42、§39，结果记在 §50）。

```sh
pnpm libs:build
pnpm --filter @armadra/desktop build
node tools/probes/ui-features-e2e.mjs [输出目录] [--only=presence,editor,fileTree,search,keybindings,integration,resources,layout,sessionWorkspace]
```

产物默认在 `target/ui-features-e2e/`：`result.json`（每个场景的检查项、实测数字、截图路径与控制台错误）与截图；窄屏 390×844 的截图以 `mobile-` 开头，场景失败时每个截过图的页面补一张 `failure-<场景>-N.png`。每个场景都收集 `Runtime.consoleAPICalled` 的 error 与 `Runtime.exceptionThrown`，有未预期的就算失败。

验证什么：

- **presence**（多设备画布）：单页面不出设备条且自动拿租约；第二台只读、显示「X 正在编辑」、拖不动；第一台一笔保存被 CDP 拦下的改动在第二台二次确认接管后被丢掉并按远端重载；关掉持有者页面后租约释放。
- **editor**：PNG（透明、棋盘格像素统计、滚轮缩放）、PDF（截图里查看器区域不是空白）、MP4 / MP3（原生控件、元数据）；草稿刷新后恢复；草稿期间磁盘改同一文件出现三方合并；Git 行边的修改标记；快速打开的最近文件与 `文件:行:列`。MP4 由同一个 Chrome 的 MediaRecorder 录 canvas 得到，MP3 是合法的静音帧，PDF 手写对象表，都不依赖外部工具。
- **fileTree**：右键「复制路径 / 复制相对路径」写进剪贴板的内容（授予 context 剪贴板权限后读回），浏览器里没有「在访达中显示」。
- **search**：先直接问 core 量一次整轮扫描（约 3.6 万个文件），再在页面上中途换关键词、点「停止」；core 的 debug 日志「文件搜索随连接断开中止」带着 `visited`，断言它明显小于整轮文件数。
- **keybindings**：设为无、追加第二组键、`when` 的语法错与未知键提示且不能保存；回到画布用真实键盘事件确认改动生效，最后全部重置。
- **integration**：临时 HOME 的 `.claude/settings.json` 里 11 条相同的本产品旧版 Hook，外加用户自己的和别的工具的各一条；分组与行布局、「清理旧版 11」的清单弹层在设置对话框之上、同一命令合并为 ×11、别的工具的命令不列；清单底下的「清理」只清我们的旧条目、保留用户与别的工具的命令并留备份。
- **layout**（§58）：顶部提示条（临时 HOME 里有旧版接入残留，所以总有一条）坐在 44px 标题带里、不压侧栏开关 / 工具簇 / 设备条，多设备时退到设备条下面；它原来位置上的节点标题栏按得到、拖得动；外框里本体之外的点不命中。1440 宽开资源管理器时 Dock 整个在抽屉左边、缩放百分比按得到，开 460px 的自动化抽屉时提示条也让开。390 宽开「文件」与「自动化」时抽屉铺满宽度、底边停在底部导航上沿，导航五个去处都按得到，工具簇没被推出屏幕，点「画布」收起。
- **sessionWorkspace**（#1198）：两个工作空间（项目目录各一个）。在 alpha 的会话页新建会话，对话框里有工作空间选择，选 beta 创建后页面切到 beta、会话页保持打开并选中新会话，详情头部写着所属工作空间名，beta 的列表里就是这一条；用列表顶部的选择器回到 alpha，页面保持打开、alpha 里没有这条会话。
- **resources**：`ARMADRA_REMOTE_WORKER_LAUNCHER` 指向探针写的替身 ssh，远端命令是本仓库的 `main.js worker --stdio`，所以「构建机」的总览是 Worker 真读出来的；主机筛选（全部 / 本机 / 构建机）；休眠会话在节点与面板上的显示；`ARMADRA_STATUS_PAGE_BASE` 指向本机 fixture 时用量卡的状态徽标。

没验证什么：休眠的**判据与接回**（休眠状态是经 API 结束会话后在数据库里把结束原因置成 `hibernate`，与 `Manager.hibernate` 写的同形；真正走到休眠要一个空闲 5 分钟以上的 Agent CLI）；真实 SSH 与另一台机器；打包应用里的 PDF 查看器与视频解码（这里是无头 Chrome）；触屏手势（窄屏只按视口宽度截图）。

一切都是临时的、回环的：随机端口（不用 1420 / 1421 / 43120-43125）、`mktemp` 的数据目录、HOME、`CLAUDE_CONFIG_DIR` / `CODEX_HOME`、替身脚本与浏览器 profile，结束时全部删除并停掉自己起的 tmux 服务器；不读写操作员自己的数据目录与 CLI 配置，不联网。

node tools/probes/agent-e2e.mjs [输出目录] [--only 1,2,3,4,5,6]

ARMADRA_E2E_REAL=1 node tools/probes/agent-e2e.mjs [输出目录] [--only 1,2,…,12] [--backend direct] [--real-model] [--record-compat]
node tools/probes/agent-e2e.mjs [输出目录] --only 11,12 --self-test # 不起真 CLI，只证明探针本身
node tools/probes/agent-e2e.mjs [输出目录] --only 16 # 对话交接 v2，不要登录与真模型

````

入口只装配与收尾；各场景在 `agent-e2e/scenario-*.mjs`，共用的临时环境、core / Vite / Chrome 装配与断言工具在 `agent-e2e/lib.mjs`。

场景：

十个场景（缺省全跑；`--backend direct` 先把 `terminal.backend` 设成 direct、重起一次 core 再跑，macOS 缺省是 tmux）：

1. **Codex 首投**：普通终端节点当发送方（探针以它的节点身份跑 `armadra-hook canvas`，令牌经 `POST /api/terminals/{id}/node-token/refresh` 签发），`send` 投给两个互相连线的 Codex，再 `open-agent --task` 建第三个；断言投递 `delivered` + `targetState = observed-quiet`，且 hook 随后报了一轮。
2. **Claude 投递**：`claude-a` 用「自动编辑」起（`--permission-mode acceptEdits`，场景 2、4、8 共用这个节点；理由同场景 10：缺省权限模式是 bypass 时新版 Claude 先弹「把 auto 设成缺省？」，投进去的回车会替人答掉它），断言进程 argv 带着它；hook 状态通道那条路（`targetState = idle`）；半截输入门——经页面在 Claude 输入框里打半行不回车，等人的租约过期后 `send` 排队 `TARGET_INPUT_PENDING`，回车后投出去。
3. **依赖编排与组队**：`open-agent --after <上游> --after-turn next`、`team --member … --chain`；再关掉页面触发一次，断言由 core 自己起进程并投出任务。
4. **节能休眠**：`ARMADRA_TEST_ECO_IDLE_SECONDS=20`（`core/terminal/hibernate.ts::ecoTestOverride`，只有启动 core 的进程能给，设置的 5 分钟下限不变），关掉页面让 Claude 与 Codex 都睡着、确认 CLI 进程退出；重开页面点节点唤醒，断言同一会话 id 起下一代、恢复行带同一个 provider 会话 id、接回的 Claude 仍带 `--permission-mode acceptEdits`、还记得之前让它记的数。

5. **画布内注入（Claude / Codex）**：经 `GET /api/agents` 的 `launcher`（数据目录里的 `run/<cli>`，[画布启动器](../../docs/design/canvas-launcher.md) §13.3）起 `<launcher> <程序> … "<prompt>"`，每家三遍：画布内（带 `ARMADRA_NODE_ID`）会话里有带修订标记的画布规则与技能、Codex 不打旗标或共享后台服务器的警告、Hook 打到 core——注入的旗标落在位置参数 prompt 之后也照样生效；画布外重跑同一行（只去掉 `ARMADRA_NODE_ID`）与行上没有启动器的裸程序都什么也不加载、Hook 不打到 core。Codex 用一个只放了 `auth.json` 的新 CODEX_HOME，三遍跑完里面没有 `config.toml`；另核 `/api/agents/{id}/integration` 的 `launchArgs`（Codex 的八个 `-c hooks.*` 与信任记录，没有 `--dangerously-` 旗标）、`globalWrites` 为空、迁移记录 `version: 2` 且 `sessionTrust.removed` 为空。另有沙箱一轮（契约 §107）：临时项目的 `.claude/settings.local.json` 打开 Claude 沙箱，对照断言 shell 里的 `armadra-hook` 读不到画布，再断言注入的 `armadra` MCP 工具读到画布且 `permission_denials` 为空；跑完删掉这份设置。
6. **画布内注入（OpenCode / Pi / OMP / Copilot）**：每个 CLI 一个临时 HOME，非交互跑一轮（提示词一行）。画布外直接起，环境里带着节点身份但没有注入；画布内由 core 在这个节点的终端里起（`POST /api/terminals` 带 nodeId 与 agent，环境是 core 给的那份），经 `GET /api/agents` 的 `launcher` 起；节点终端的环境里有 `ARMADRA_SHIMS`、没有 `OPENCODE_CONFIG_*` / `COPILOT_CUSTOM_INSTRUCTIONS_DIRS`（这些由启动器只给 CLI 进程）。断言模型答得出技能名与 `armadra-hook canvas`、扩展或 Hook 的事件回到 core 写出这个节点的状态行；画布外都没有。OpenCode 与 Copilot 另跑一轮只许调注入的 `armadra` MCP 服务器的 `canvas_list`（契约 §106），断言读到画布、不等审批；Copilot 这一轮不给 shell 放行，读到只能经 MCP 与启动器的 `--allow-tool armadra`。OpenCode 另用 `debug skill` / `debug config` 不经模型核对。跑之前先构建桌面产物（探针起的是 `apps/desktop/out/core/main.js`），旧产物测的是旧注入。凭据只复制：Pi 复制 `auth.json` 里 API key 形式的那一条；OMP 用同一把 key 经环境变量交给临时 `models.yml`；OpenCode 用包里的原生二进制（npm 包装脚本没跑 postinstall 起不来）和它自带的免费模型；Copilot 的登录在钥匙串里，`gh auth token` 取出的令牌经 `COPILOT_GITHUB_TOKEN` 交给这一个进程。认不上的 CLI 记「未能认证」并跳过，不回退到真实目录。
7. **Claude 的权限请求在画布里答复**：节点用「自动编辑」（`--permission-mode acceptEdits`，盖过操作员设置里的 bypass），经页面让 Claude 跑一条 `node -e` 写文件；断言节点状态 blocked 带 pendingId、请求文件在 `pending/`、节点头的「允许 / 拒绝」可点且没被遮住；允许后文件写出来，拒绝后文件不存在，终端里不残留 Claude 自己的权限对话框。
8. **休眠后经 `send` 唤醒**：关页面让 Claude 睡着，`canvas send` 当场答排队（`TARGET_STARTING`），同一会话 id 起下一代、进程带 `--resume <同一个 id>` 且仍带 `--permission-mode acceptEdits`，投递 `delivered` 并跑完一轮；重开页面问一句，确认接回的是原来那段对话。
9. **组队带 worktree**（§59）：不用真 CLI，自己另起一套 core（临时 git 仓库当工作区，假 CLI 是一段记下自己工作目录再停在 shell 里的 sh），`--only 9` 单跑时不检查 CLI 登录、不起 Vite 与 Chrome。`team --member "…|worktree=名字"` 与按路径的成员各建出一条检出与绑定的 Frame、同名的两个成员共用一个 Frame、成员终端从节点 `cwd` 起在检出里；`open-agent --worktree` 按分支名进同一个 Frame；`--dry-run` 不建，Git 拒绝时画布不多一个节点。 缺省 worktree（§133）：两个写者不写 `worktree=` 也各自落在 `armadra/<工作项>`，派发前主检出里已暂存、未暂存、未跟踪的改动在两个检出里都看得到、主检出的 `git status` 与索引前后一致，只读成员不进 Frame，同一运行里归属重叠的答复带警告，`open-agent` 带 `--run` 才建检出，缺省的 `--dry-run` 不拍快照。
10. **六家互读**（设计 cli-collaboration §8）：claude、codex、opencode、pi、omp、copilot 各起一个**交互式 TUI** 节点，按这个顺序以 `peer` 连成环。每个节点经页面敲一句跑完一轮；环上每个下游以自己的节点身份（`canvasAs` / `contextAs`，换的只是 `ARMADRA_NODE_ID`）`context summary` 与 `context transcript` 读上游，断言非空且「来源」落在那一家的根下（OpenCode 是 `opencode:<id>`）；沿环 `send` 一轮，每条都 `delivered` 且目标真的跑了一轮；半截输入门造一条排队，`DELETE /api/workspaces/{id}/deliveries/{queueId}` 拒收，发送方收件箱（`inboxOf`）出现 `receipt:<queueId>`、投递记录有 `cancelled`；Pi → 下游走一次交接 prepare → accept（材料里有转录摘录、目标收件箱多一条）；会话索引（`conversationsRows`，只取这次的工作目录）每家都有、同一个文件不被两家各认一次，`GET /api/usage/cost` 每家 `source` 不是 none 且 24 小时里记到了用量。`result.json` 的 `sixWay` 记每家每步的通过 / 失败 / 跳过矩阵、每个节点的 `agent_status.transcript_path` 与分段耗时。另外四家的临时 HOME 与凭据和场景 6 是同一个函数（`prepareCliHomes`），但 Pi / OMP 的 agent 目录、`COPILOT_HOME` 与 OpenCode 的 `XDG_DATA_HOME` 指到 core 自己的根（core 才认得出这些会话；Pi 与 OMP 因此共用一个目录）；它们的启动行经页面的「自定义启动命令」（localStorage `armadra.launchOverrides`）换成临时包装脚本，注入参数照常由页面拼上。Claude 用「自动编辑」起：操作员缺省是 bypass 时新版 Claude 先弹「把 auto 设成缺省？」，缺省选项是「是」，一条投递的回车就会改掉 `~/.claude/settings.json`（首跑踩中，已改回；收尾因此单独比对 `permissions.defaultMode`）。Claude 的转录在真实目录，探针把**这一次**的那个文件硬链接进 core 的临时 `CLAUDE_CONFIG_DIR`，索引与成本才扫得到。没装或认证不上的那家整家记 skipped 并写原因，环只连能跑的几家；没跑完首轮的节点不往里投。`--only 10` 单跑约 1.5 分钟（2026-10-02 实测三家：84 秒），花费是每家三轮左右「回复 OK」（首轮、环上一轮、交接目标收到通知后多一轮）。
起真 CLI 或真模型的场景（1–8、10、11 的 `--real-model`、12）没设 `ARMADRA_E2E_REAL=1` 时在起任何进程之前就报错退出。共用装配不再要求 Claude 与 Codex 都在：开跑前查两家的前提（`agent-e2e/preflight.mjs`：`--version`、`~/.codex/auth.json` 存在且 7 天内刷新过），缺哪家只把依赖它的场景记 `skipped` 并写原因（1 要 Codex，2 / 7 / 8 要 Claude，3 / 4 / 5 两家都要），不建那家的节点、不预热；`--preflight` 只打印这份计划，`--setup-only` 走完装配就收尾（用假 CLI 证明缺哪家都不崩）。9、11（脚本化模型）与 `--self-test` 不要它。各场景自己起的 core 用 `tools/probes/probe-home.mjs` 的临时 HOME；真 CLI 场景是唯一的例外（Claude 的登录在钥匙串里，只认真实配置目录），下面逐家写明。

11. **协调者 ama**（设计 coordinator-agent §8 第 1–4 步）：不用真模型、不用真密钥，和场景 9 一样自己另起一套 core，`--only 11` 单跑。本地起一个 OpenAI 兼容的脚本化模型服务（`agent-e2e/mock-model.mjs::mockModelServer`），临时 HOME 下 ama 的 `config.json` 把内置 `deepseek` 的 `baseUrl` 指到它；假 key 经 `PUT /api/agents/ama/credentials/deepseek` 存进 core（文件密钥后端），由 `run/ama` 凭节点 token 兑换、只设给 ama 进程（`AMA_API_KEY_DEEPSEEK`）。协调者节点的启动行按 `GET /api/agents` 的 `launcher` 与 `resolvedPath`（`<数据目录>/bin/ama`）拼，交给 `sh -c` 跑。断言：注入只有 `--profile`、没有 key 文件；key 到了模型服务（请求头 `Bearer`），却不在节点 shell 的环境、数据目录里除密钥后端外的任何文件与 core 日志里；`agent_status` 有 ama 行且来源 `extension`；`canvas_team` 建出两个成员与两条边；成员 `canvas post` 后收件箱唤醒，协调者 `canvas_inbox → canvas_ack → canvas_sticky` 写出汇总便签、两条结论都确认；画布外同一 profile 的 `ama -p` 工具表里没有画布工具。约 15 秒。这套 core 的 PATH 最前面是真 CLI 的替身（`isolated.mjs::blockRealClis`），收尾断言除开场探 `--version` 外没有任何调用。`--real-model`（C 档）换成真模型，见「C 档运行手册」；`--real-model --self-test` 用脚本化模型冒充真供应商走同一条路径。第 5 步（ama → ama）两种模式都跑：真模型时第二个 ama 用同一个供应商，只断言回报非空、便签写出。
14. **分派基准**（#704 R3，C 档，不进 CI）：`--only 14` 单跑。协调者 ama（真模型）带两个由探针扮演的成员，固定事件流：一次做好了、一次带问题的受阻、一次人的追问、一次交回；`default` 与 `coordinator`（`--tools-preset coordinator`）两种预设各跑 `ARMADRA_E2E_BENCH_RUNS` 次（缺省 3），记完成时间与协调者的 token。`coordinator` 预设断言：会话里没有 bash / edit / write、`notify result` / `attention`（原样带问题）/ `answer` 各一次且指向对的项、没有 progress 或被闸门拒过的 `notify`、事件都已确认。前提不满足整场景记 `skipped` 并写原因：没有 `ARMADRA_E2E_REAL=1`，或既没有 `ARMADRA_E2E_AMA_KEY` 也没有 `--ama-config`。`--ama-config` 让 ama 直接用本机已配好的 `~/.config/ama/config.json`（只经 `XDG_CONFIG_HOME` 指给 ama，探针不读、不复制其中的 key，只比对该文件的哈希）。`--self-test` 用脚本化的「理想协调者」走一遍探针本身（约 2 分钟）。结果写进 `result.json` 的 `dispatchBench`，报告放工作区仓库 `docs/armadra/reports/`。
15. **协调者主动接单**（契约 §104，#830）：`--only 15` 单跑，不进缺省场景与 CI。自己起一套 core 与脚本化模型服务驱动随包的 ama，forge 是探针里的本地假 Gitea（配成 `127.0.0.1` 的平台；不用单测夹具，它的时间戳早于来源的游标）。流程：人写 `.armadra/router/rules.md`、经 `POST /api/workflows/sources` 配 observe 来源 → 假 forge 出一个 issue → 协调者卡片有 `intake` 行 → 模型 `canvas_intake` 读详情并判定 accept → observe 下没有新节点与工作项 → 人切 auto 并确认规则 → 模型 `canvas_open_agent {candidate}` → 工作项 `mandate.basis = rule`、`origin.kind = external`、issue 线程已绑 → 假 forge 加评论 → 成员收到原文，协调者只多一行 `external` 概要、模型请求里没有评论原文。来源每 120 秒、线程每 60 秒才轮询，间隔没有测试开关，探针只能等，全程约 4–6 分钟。
17. **终端 OpenCode 的画布审批**（契约 §109，#857）：`--only 17` 单跑，要 `ARMADRA_E2E_REAL=1`。自己起一套 core，隔离 HOME 里把 OpenCode 的 `bash` 设成 `ask`，免费模型，不开页面（终端经 `POST /api/terminals` 起，提示词用 paste 接口敲）。模型一调 bash，断言出现未答复的审批、`pending/<id>.json` 在、TUI 停在 Permission required；经 `POST /api/approvals/<id>/answer` 答允许 / 拒绝，断言 route 与审计都是 `file`、允许时命令真的跑了、拒绝时没跑、TUI 里没有残留的权限提示。`ARMADRA_E2E_OC_ROUTE=keys` 关掉画布答复（`hooks.replyApprovals=false`），断言按键兜底（Enter / Escape）的 route 是 `keys`。约 2 分钟，花免费模型的额度。
12. **六家 ACP**（设计 acp-session-view §11）：六家各一个以 ACP 驱动的节点，`peer` 连成环。预检每家的 ACP 入口与凭据（装不上的整家 skipped）；`POST /api/acp/sessions` 带「Reply with just OK.」起会话，断言 `state_source = acp`、回合 `done`、镜像有 assistant 记录；Claude 切 `default` 模式后经页面输入框发一条写文件的 prompt，审批卡上经页面点「拒绝」，断言 `answer = deny`、`request_json.options` 形状、审计 `route = acp`、文件没写；倒着沿环 `canvas send` 一轮（每家第二轮，倒着发是为了不撞三跳上限），每条 `delivered`，下游 `context summary` 读得到上游；经页面节点菜单把 Claude 切到终端视图再切回（两次 `resumed: true`、会话 id 不变、终端进程带 `--resume <id> --permission-mode acceptEdits`），Copilot 切换答 `resumed: false` 且事件流有那条 `acp.driver`；OpenCode 休眠后 `/wake`，pid 换了、会话 id 没变；有 `usage_update` 的家上下文用量 < 5 万；页面没有控制台错误；没有任何未经隔离包装的真 CLI 被调用。每家的 ACP 入口经 core PATH 最前面的隔离包装脚本起（`scenario-12-acp.mjs::realPlan`），其余真 CLI 名字是替身。`--self-test` 把六家换成 `exec -a <程序名>` 起的假 ACP Agent，终端视图里是假 TUI（信任对话框先画问句、一秒后才画选项，缺省项是「No, exit」，回车即退出、选项出来前按键也退出——证明探针等到编号再按编号答）。信任对话框只答认得出的两种（`agent-e2e/trust-dialog.mjs`，场景 1–10 的 `waitAgentUp` 共用）：编号菜单按编号；Claude Code 2.1.287 的箭头菜单要两个选项与「Enter to confirm」都在，下移一次、核对 ❯ 在「Yes, I trust this folder」上才回车；认不出就一直等到超时、不答，失败时把最后 40 行画面（去控制序列、遮长串）写进错误与 `result.json` 的 `acp.claudeTerminalScreen`。`ARMADRA_E2E_ACP_ONLY=claude,pi` 只跑其中几家。自检约 3 分钟。 **Antigravity（agy）是第七家**（`agy acp`）：没有画布注入，所以不准备注入产物（集成状态答 `mode: none`，契约 §120）；它的登录态在 `~/.gemini`，探针不读、不复制任何凭据，真跑时用真实 HOME（与 Claude 同理），收尾对 `~/.gemini` 里的用户配置（`settings.json`、`antigravity-cli/settings.json`、`config/` 下的 MCP 与 hook 清单、插件目录列表）与任何名字里带 `armadra` 的条目拍前后指纹（`agent-e2e/agy-fingerprint.mjs`），必须相同——对话库与日志是 agy 自己写的，不看。场景 5 另断言 agy 的行没有启动器、数据目录里没有它的启动器、垫片与产物目录。**漂移探针** `node tools/probes/agent-e2e/agy-drift.mjs`：不登录、不发模型请求、跑在临时 HOME 里，量 `--help` 与 `agy acp` 的旗标集、`agy plugin validate` 认的六个原生 hook 事件、ACP `initialize` 的答复形状，与 `agent-e2e/agy-surface.json` 比；用到的旗标缺了或表面变了以 1 退出，没有 agy 记 skipped；CLI 升级后先跑它，确认过再 `--update`。

隔离：数据目录、工作空间、浏览器 profile 与 CODEX_HOME 全部 `mktemp`，结束删除并停掉自己的 tmux 服务器。Codex 用临时 CODEX_HOME（只复制 `~/.codex/auth.json`，关掉启动时的升级检查，预先信任工作目录；token 超过 7 天没刷新就拒跑）。Claude 的登录在钥匙串里，临时 `CLAUDE_CONFIG_DIR` 认证不上，所以 Claude 进程用真实配置目录——前提是 Armadra 对 Claude 只经数据目录里的启动器注入（`--settings` 指向数据目录里的文件），探针启动前就检查这一点；core 自己的 `CLAUDE_CONFIG_DIR` 指向临时目录，技能文件只写在那里。终端子进程的环境按白名单建，于是 `SHELL` 换成一个临时包装脚本（导出临时 CODEX_HOME、去掉 CLAUDE_CONFIG_DIR、`exec zsh -f`）。跑前跑后比对 `~/.claude/settings.json`、`~/.codex` 的 `config.toml` / `hooks.json` / `auth.json`、另外四个 CLI 的配置与凭据文件，以及两个 CLI 的版本；Claude 仍会像平常一样在 `~/.claude.json` 与 `~/.claude/projects/` 里记下这个临时目录的会话。

16. **对话交接 v2**（Issue #872，设计 handoff-v2）：不用真 CLI 登录、不用真模型，自己另起一套 core（临时数据目录与 HOME、文件密钥后端、PATH 最前面是真 CLI 的替身），`--only 16` 单跑，进 A 档（`tools/ci/e2e.d/agent-handoff-e2e.json`）。节点是真终端会话（tmux 后端）与真节点令牌，目标侧一律经真 `armadra-hook` 客户端（CLI 与 `armadra-hook mcp`）。来源五个：Claude、Codex、Pi 的夹具转录文件与 OpenCode 的临时库（`agent-e2e/handoff-fixtures.mjs`）经 `/hook/<agent>` 以节点令牌上报，所以 `agent_status` 是 verified、绑着会话代次；ACP 来源是假 ACP Agent 起的真会话，转录是会话时间线。目标两个：Codex（终端里跑名为 `codex.cjs` 的假 TUI，前台进程门认得它）与非 Codex。断言：prepare 不进收件箱、accept 后 `handoff:<id>` 出现、空闲的 Codex 目标终端里收到唤醒行；简报含完成标准与按通道写的 post / ack 命令（Codex 用 `canvas_*` 工具名）；`--format json` 是 version 2 且带 `sourceCursor`；五种来源 `--part transcript` 条目形状一致、页头写来源；冻结后来源追加的读不到、改写前缀退回摘录并标 `transcriptChanged`；分页游标连续无重复无遗漏（默认页与 `--limit 7`）、`--raw` 给原行；读不等于确认、目标 `ack` 后 `acknowledged`；来源自己读被拒；撤回后读被拒；目标 `post handoff:<id>:result`，来源 `ack` 它而交接状态不变；MCP `canvas_handoff_read` 与 CLI 逐字节一致。H3 之后另有三组：新开终端目标（`codex` 换成会答 `--version`、起假 TUI 的替身，TUI 画 `›` 提示符过画面门；无页面的 core 里探针替页面起新节点的会话）——预览不建节点、规格被换 409、accept 建节点并与来源连线、首任务进终端、重复 accept 不建第二个、新节点自己的令牌读简报与转录并 ack、来源与旁人读被拒；ACP 节点作为目标，以及新开 `surface: "acp"` 的目标——经 `armadra-hook mcp` 以该 ACP 会话的环境读简报（写 `canvas_*` 工具名）、读转录、`canvas_ack`。约 16 秒。

22. **额度 / 限流的原因识别与全员空等**（Issue #1123，契约 §134）：不用真 CLI、不用真模型，自己另起一套 core（临时数据目录与 HOME，`watchdog.stalledMinutes` 缩到 1），`--only 22` 单跑（要先 `pnpm --filter @armadra/desktop build`）。四个自定义 Agent 借 Claude 的 hook 适配：协调者用 `canvas open-agent --task-id --task` 派三个成员；一个收到任务后报带 `error: rate_limit` 的 `StopFailure`，两个报 `Stop` 再 `canvas report --state ready`。断言：被限流的成员 `agent_status` 是 `blocked`、`block_reason = rate_limited`、`block_source = hook`、没有 `pending_id`；任务行仍是 `running`，阶段 `person/blocked`、带 `blockReason`；协调者事件表里恰好一条 `limited:<任务>:rate_limited:…`；三个成员都停在等人的阶段，一分钟后看门狗写出恰好一条 `all-waiting:` 的 `stalled` 事件，再等一轮扫描不重复。续（契约 §151）：第四个成员收到任务后报 `error: billing_error`（`quota`，state 档）；协调者 `canvas agents --agent` 看到这家带 `limit`，再向同一家 `open-agent` 被拒（`agent_unavailable` / `limited`，带 `alternatives`、画布上没有多出节点），`--ignore-limit --dry-run` 只跳过这一条、演练通过。约 3 分钟。

23. **交付校验与未报告**（Issue #1120，契约 §136）：不用真 CLI、不用真模型，自己另起一套 core（临时数据目录与 HOME），工作区是真 git 仓库，`--only 23` 单跑（要先 `pnpm --filter @armadra/desktop build`）。协调者用 `canvas open-agent --expect …` 派三个成员：`dirty`（`--expect commit`）写文件不提交就 `report --state ready` 被拒、提交后再报通过（断言 `delivery_json.accepted`、被拒 1 次、`headOid`）；`quiet`（`--expect note`）每轮只结束不报告，断言 core 恰好投一条 `delivery-nudge`、再结束后任务行 `failed`、报告 `blocked`、`unreported.escalatedAt` 有值、阶段 `person/blocked`；`plain` 没声明要求，走老路径落 `done`，没有提醒。约 3 分钟。

24. **按编号引用**（Issue #1125，契约 §137）：不用真 CLI、不用真模型，自己另起一套 core（临时数据目录与 HOME），`--only 24` 单跑（要先 `pnpm --filter @armadra/desktop build`）。三个自定义 Agent 节点借 Claude 的 hook 适配（协调者、作者、读者，协调者与另两个各一条连线）：作者 `canvas post` 一条带标记的结论，答复里有 `#m<序号>`；协调者 `canvas send` 给读者，正文只写编号（加一个裸 `#123`）。断言：读者终端收到的信封里有 `Refs (read on demand` 指针行与 `canvas inbox --id m<序号>`，没有作者的原文；读者 `inbox --id` 读到原文且原消息仍未确认；作者引用读者与协调者之间的消息被拒（`ref_not_found`）；读者把持有许可的编号再转交被拒。约 2 分钟。
25. **汇合**（Issue #1122，契约 §138）：不用真 CLI、不用真模型，自己另起一套 core（临时数据目录与 HOME），工作区是真 git 仓库，`--only 25` 单跑（要先 `pnpm --filter @armadra/desktop build`）。协调者用 `canvas open-agent --run R1 --worktree auto` 派四个成员（各自一条 worktree 与分支）：`a` 改自己的文件，`b`、`c` 先后改同一个 `shared.txt`，`d` 只结束不交付。三个交付通过后协调者 `canvas integrate --run R1`：`a`、`b` 合入、`c` 冲突、`d` 跳过 `not_accepted`，集成分支沿第一父提交是两个 merge commit，主检出的 HEAD、分支与 `git status` 前后不变，`c` 被交回并恰好收到一条 `integrate-conflict`；`c` 在自己的检出里合入集成分支、解决、重新交付后再汇合，`c` 合入、集成分支三个 merge commit、`shared.txt` 是解决后的那一份、状态 `partial`（`d` 仍跳过）。约 4 分钟。

26. **成员加帮手**（Issue #1124，契约 §140）：不用真 CLI、不用真模型，自己另起一套 core，`--only 26` 单跑（要先 `pnpm --filter @armadra/desktop build`）。协调者节点设置 `helpers: any`，派一个成员并 `--helpers verifier`。断言：成员加验证者成功（工作区不是 git 仓库，退到计划权限模式并带 `worktree_skipped`）；要写者被拒（`helper_kind_refused`）；成员不带 `--helper` 被拒；帮手再加帮手被拒（`helpers_off`）；账本里帮手行以成员为协调者并记根与层级 2，协调者的 `items` 看得到它；成员还有帮手在跑时 `report --state ready` 被拒（`helpers_running`）；帮手 `report` 后 `router_events` 里事件在成员名下、协调者名下没有；`--helpers off` 派出的成员自己 `open-agent --helper` 被拒。约 1 分钟。 同一场景最后加两段分叉（契约 §141）：lead 的假 CLI 报过会话 id，`open-agent --fork self` 后新节点数据里有 `agent.fork`；`--fork` 与 `--resume` 同给被拒。**分叉漂移探针** `node tools/probes/agent-e2e/fork-drift.mjs`：不登录、跑在临时 HOME 里，读各家 `--help`（Codex 读 `codex fork --help`），登记了分叉的五家（Claude、Grok、Codex、Pi、ama）缺了写法以 1 退出，没登记的家帮助里出现 fork 字样列为候选，没装记 skipped；只核对旗标存在，不核实分叉后的会话行为（那要真实账号）。
27. **工作流里的交付与汇合**（Issue #1120、#1122，契约 §142）：不用真 CLI、不用真模型，自己另起一套 core，`--only 27` 单跑（要先 `pnpm --filter @armadra/desktop build`）。同一个模板跑三遍：两个 `worktree: "auto"` 角色并行、一个带 `integrate` 的 `collect`。第一遍两个角色改不同文件、提交、`report ready` → collect 开始，集成分支沿第一父提交是两个 merge commit，汇总角色收到「汇合结果」；第二遍两个角色改同一个 `shared.txt` → 步骤原因 `integrateConflict`，后交付的角色收到 `integrate-conflict`、在自己的检出里合入集成分支、解决、再报 ready → 不经任何人操作 collect 转 running 并走完；第三遍一个角色不提交就结束两次 → 步骤 `deliveryUnreported`、collect 没有开始。全程主检出的 HEAD、分支与 `git status` 不变。约 5 分钟。
28. **按驱动判能力**（Issue #1010、#1016，契约 §147）：不用真 CLI、不用真模型，自己另起一套 core（要先 `pnpm --filter @armadra/desktop build`），`--only 28` 单跑，约 1 分钟。PATH 最前面放一个 `agy` 的替身，起的是 `@armadra/agent` 自带的假 ACP Agent；core 带 `ARMADRA_SCHEDULE_LOOP=1`。lead（假 CLI）与一个 `agent.driver = acp` 的 agy 节点连线。ACP 驱动下断言：会话后端是 `acp`、回合 `done`；lead 的 `canvas send` 过了连线能力门（`delivered` 或 `queued`）；`GET /api/automations/target-channels` 答 `acp`；给它建一个一次性计划（冻结的 `agentLaunch.driver` 是 `acp`）、激活，到点投递一次（运行 `DELIVERED`）。切到终端驱动（`POST /api/acp/nodes/{id}/driver`）后断言：同一条 `canvas send` 答 `DRIVE_DENIED`、`reason=no_injection`；`target-channels` 答 `null`；再建的计划激活被拒（目标不受支持）。自动化面的调用带 `Origin` 并先经控制 socket 签票配对。

产物默认在 `target/agent-e2e/`：`result.json`（逐条断言、时间线、投递记录、控制台错误、配置比对）、每个场景的截图与 `core.log`。一次全量约 4–5 分钟（实测 245 秒），花费是十几轮「回复 OK」量级的 token。

技能可调用（#403）：场景 5（Claude / Codex，终端）、场景 6（OpenCode / Pi / OMP / Copilot，终端）与场景 12 的 `canvasTool`（ACP）各让模型真去跑一次 `armadra-hook canvas list`（ACP 下 Claude / OpenCode 走 MCP 工具、其余走 shell；Claude / Copilot 的审批卡弹出后由探针经 API 答「允许」）。Codex 在默认沙箱里 shell 连不上 hook 端点（EPERM，#407），所以场景 5 / 12 点名 `armadra` MCP 服务器的 `canvas_list`（启动行上的 `mcp_servers.armadra`，Codex 在沙箱外起它），不放开沙箱；`ARMADRA_E2E_5_ONLY=codex` 让场景 5 只跑 Codex 这一半。场景 10 的 OMP 用临时 `config.yml` 关掉 18.x 的首启向导；Copilot 与 OpenCode 的会话在第一条输入时才建，开场没有上报，探针认输入框画面而不是等上报。

没验证的：会话宿主后端（Windows）；OpenCode / OMP / Copilot 的交互式 TUI（场景 10 写了它们的路径，但 2026-10-02 这台机器上三家都没装、记 skipped；Pi 的 TUI 真跑过）——场景 10 把每家 TUI 起来时（或起不来时）的画面存进 `<输出目录>/screens/<id>-tui-*.txt`，拿它核对 `agent/screen-gate.ts` 里 `verified: false` 的特征；场景 11 的真模型版与场景 12 的真跑还没有做过（只有 `--self-test`）；打包版见「打包版冒烟」一节。

### C 档运行手册（场景 10、11 `--real-model`、12）

这些命令会用操作员自己的账号与额度。先跑一次自检确认探针本身没坏，再跑真的。

**0. 构建与自检**（不要账号、不联网，约 4 分钟）：

```sh
pnpm install --frozen-lockfile && pnpm libs:build && pnpm --filter @armadra/desktop build
node tools/probes/agent-e2e.mjs target/agent-e2e-self --only 11,12 --self-test
````

**1. 备份**（探针只比对、不替你还原）：

```sh
mkdir -m 700 -p ~/armadra-e2e-backup && cd ~ && tar czf ~/armadra-e2e-backup/before.tgz \
  $(ls -d .claude/settings.json .claude/settings.local.json .claude.json .codex/config.toml .codex/hooks.json .codex/auth.json \
        .config/opencode .pi/agent .omp/agent .copilot/config.json 2>/dev/null)
```

`result.json` 的 `safety.blamed` 非空、或 `safety.claudeState.blamed` 非空、或 `status` 不是 `ok` 且列出了配置文件时：停下，用 `tar xzf ~/armadra-e2e-backup/before.tgz -C ~` 还原，把 `result.json` 的 `safety` 一段贴回来。

**2. 要装、要登录的**（缺哪家那家记 skipped，不影响其余）：

| 家        | 装                                                         | 登录 / 凭据（探针只复制，不写回）                                                                                                   | 场景 12 用的模型                                         |
| --------- | ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| Claude    | `claude`；`npm i -g @agentclientprotocol/claude-agent-acp` | 在自己终端里 `claude` 登录过（钥匙串）。用真实配置目录：跑前跑后比指纹与 `permissions.defaultMode`                                  | `ARMADRA_E2E_CLAUDE_MODEL`，缺省 `haiku`                 |
| Codex     | `codex`；`npm i -g @agentclientprotocol/codex-acp`         | `~/.codex/auth.json`，**7 天内**在自己终端里跑过一次 codex（否则拒跑：临时目录里刷新会轮换真实那份）                                | 缺省模型，`model_reasoning_effort = "low"`               |
| OpenCode  | `npm i -g opencode-ai`（要包里的原生二进制）               | 无（用自带的免费模型）                                                                                                              | `ARMADRA_E2E_OPENCODE_MODEL`，缺省 `opencode/big-pickle` |
| Pi        | `pi`；`npm i -g @armadra/agent`（`ama --bridge pi`）       | `~/.pi/agent/auth.json` 里有 API key 形式的 `moonshotai-cn`                                                                         | `moonshotai-cn/kimi-k2.6`，thinking off                  |
| OMP       | `omp`                                                      | 同 Pi 的那把 key（经临时 `models.yml`）                                                                                             | `moonshot-cn/kimi-k2.6`                                  |
| Copilot   | `copilot`                                                  | `gh auth login`（`gh auth token` 取得到令牌；只经 `COPILOT_GITHUB_TOKEN` 给这一个进程）                                             | `gpt-5-mini`                                             |
| ama（11） | 随包                                                       | `ARMADRA_E2E_AMA_KEY`（只进临时文件密钥后端）；`ARMADRA_E2E_AMA_PROVIDER` 缺省 deepseek，`ARMADRA_E2E_AMA_MODEL` 缺省 deepseek-chat | 同左                                                     |

**3. 命令**：

```sh
# 场景 12：六家 ACP（可用 ARMADRA_E2E_ACP_ONLY=claude,codex,pi 只跑装了的几家）；
# 全部通过的那几家用 --record-compat 把版本写进 tools/release/compatibility.json
ARMADRA_E2E_REAL=1 node tools/probes/agent-e2e.mjs target/agent-e2e-acp --only 12 --record-compat
# 场景 11：真模型驱动协调者（成员与派任务都是假 CLI）
ARMADRA_E2E_REAL=1 ARMADRA_E2E_AMA_KEY=<key> node tools/probes/agent-e2e.mjs target/agent-e2e-coord --only 11 --real-model
# 开跑前看计划：各家前提（Claude / Codex 的 --version、auth.json 刷新时间）与哪些场景会跳过；不起 core
ARMADRA_E2E_REAL=1 node tools/probes/agent-e2e.mjs target/agent-e2e-plan --only 1,2,3,4,5,7,8,10 --preflight
# 场景 10：六家交互式 TUI（OpenCode / OMP / Copilot 的画面存进 screens/）；ARMADRA_E2E_TUI_ONLY=claude,pi 只跑这几家（少于三家时沿环 send 记 skipped）
ARMADRA_E2E_REAL=1 node tools/probes/agent-e2e.mjs target/agent-e2e-tui --only 10
```

**4. 花费与时长**（估计）：场景 12 每家两轮「Reply with just OK.」，Claude 多一轮审批（被拒，不执行），约 5–10 分钟；Claude（haiku）与 Codex（low）各是订阅里几轮的量，Pi / OMP 是 Moonshot 几千 token（几分钱人民币），OpenCode 免费模型，Copilot 的 `gpt-5-mini` 不计高级请求。场景 11 约 10–15 次模型请求、输入十万 token 量级（工具表大），DeepSeek 价位约 0.5–1 元人民币，约 1–2 分钟。场景 10 每家约三轮，约 2 分钟。

**5. 每一步断言什么**：见上面场景 10、11、12 的条目；逐条结果在 `result.json` 的 `scenarios`，场景 12 另有 `acp.families`（每家每步 passed / failed / skipped 与原因）、`acp.versions`（`initialize` 报的版本）、`acp.usage`（上下文用量）、`acp.recorded`（写进兼容表的区间）。

```

pnpm --filter @armadra/server build
pnpm --filter @armadra/web build
node tools/probes/server-e2e.mjs [输出目录]

```

`apps/server/out/main.js serve` 用临时数据目录启动并托管 `apps/web/dist`（自签名 HTTPS，Chrome 带 `--ignore-certificate-errors`）。无头 Chrome 开两个互不共享 Cookie 的浏览器上下文：管理员打开启动日志里的配对链接完成配对，在「账号与共享」生成只读邀请；成员在另一个上下文打开 `#invite=` 链接注册。成员兑换前页面在途的 `session/csrf` 被按住、注册的答复一到就放行（每次都撞上「换票落地把刚答出来的 CSRF 令牌作废」这一刻，AMA-Link/Armadra#355），兑换后第一批请求不得吃 403。之后依次验证：成员打开共享画布与逐页打开设置都没有任何 403（逐条记在 `memberForbidden`、`memberSettings`），设置导航里没有本机管理的那几页（`memberSettingsNav`），界面没有报错横幅与控制台错误；只读时右上角写「只读」、便签拖不动、不发被拒的保存，直接写接口是 403；管理员改成「编辑」后下一拍心跳解除只读、拖动落盘；撤销共享后成员的事件流以 4403 关闭、下一个请求 403、页面离开那块工作空间，他手里的写租约当场释放（管理员打开画布时没有「正在编辑」）；同一浏览器上下文再开一个管理员窗口，它写「本机另一个窗口正在编辑」，点「接管」不弹确认、一次拿到租约，先开的窗口转只读，审计里有一条 `canvas.lease.takeover`（`takeoverAudit`）；最后管理员在服务器壳上新建浏览器节点，起始页是探针自己的回环页面，取画面流上的像素确认第一帧到了。

`--proxy=caddy`：服务器壳只听回环，对外来源是 `https://localhost:<端口>`，前面放一个 Caddy 容器（`tools/dev-stack/caddy/Caddyfile`，上游 CA 取自 `/ca.crt`），以上全部经代理走；macOS 经 `host.docker.internal` 回宿主回环，Linux 用 `--network host`。`--container=<镜像>` 遇到带 Chromium 的镜像（构建参数 `WITH_CHROMIUM=1`，`--build --with-chromium` 让探针自己构建）时浏览器节点一步照走，探针页在容器自己的回环上。

产物默认在 `target/server-e2e/`：`result.json` 与 `01-admin-paired.png` … `13-second-window-took-over.png`。端口随机，数据目录、项目目录与浏览器 profile 都是 `mktemp`，服务器壳先 SIGTERM（让它收掉自己起的 headless Chromium）再删目录、停 tmux。没有验证：`--public-origin` 与真证书、passkey / OAuth、多于一个成员、手机布局。

## 服务器壳性能基线

`server-perf.mjs` 起一个临时数据目录、临时 HOME 的服务器壳（或 `--attach <配对链接>` 接一个已经在跑的），依次加 30 个终端会话、6 个事件流订阅、一块 2000 个对象的实时板，量建会话延迟、`board.changed` 扇出延迟、终端吞吐、实时板批量 / 冷同步 / 物化 / 单字段更新、同时关掉全部终端时其余请求被堵多久，以及服务器壳进程与 tmux 服务器的 RSS / CPU。

```sh
pnpm libs:build && pnpm --filter @armadra/desktop build && pnpm --filter @armadra/server build
node tools/probes/server-perf.mjs [输出目录] [--cpu-prof 目录] [--no-baseline | --write-baseline] [--confirm]
```

产物 `result.json` 与 `table.md`。与 `server-perf-baseline.json` 里这台平台的基线比，差 20% 以上且超过该项绝对容差即失败；没有这台平台的基线时只报告。`--confirm`（B 档带着）在越线时停掉这一轮的服务器壳，在 `<输出目录>/confirm` 再完整跑一轮，每项取两次较优值再判（托管运行器单次读数会漂，#485）；`--attach` 时不复测。`--cpu-prof` 让服务器壳退出时写 `.cpuprofile`，找热点用。数字与解读见 [服务端性能基线](../../docs/status/server-performance-baseline.md)。

## 终端内存基线

`terminal-memory.mjs`（终端性能的回归探针）：桌面壳里 N 个持续输出的终端节点（每个一个 `perl` 发射器，缺省 100 行 / 秒），按「活跃 → 平移离屏 1 分钟 → 长时间离屏（缺省 3 分钟）→ 回到视口 → 反复切换 ×10 / ×20 → 强制 GC」量各进程的物理占用（macOS `top` 的 phys_footprint，Linux `smaps_rollup` 的 Pss 与 VmRSS）、Renderer 的 DOM 计数 / JS 堆 / `data-render` 与 `data-lifecycle` 直方图（CDP）、tmux 进程树的 RSS 与进程数，以及 Runtime 的事件循环延迟与采样轮次（`GET /api/diagnostics/runtime`，契约 §54；core 还没有这个接口时记 null）。长离屏段里量 65 s 内的采样轮次（全部离屏时的节奏）。

```sh
pnpm libs:build && pnpm --filter @armadra/desktop dist          # 缺省起打包产物
node tools/probes/terminal-memory.mjs [输出目录] [--terminals 5|10|20] [--rate 100] [--renderer dom|webgl] \
     [--backend tmux|direct] [--off1 60] [--off2 180] [--cycles 10] [--cadence-check] [--pressure] \
     [--restore-check [--restore-wait 60] [--release-after 5m]] [--app 产物 | --unpacked [--eld-preload]] [--vmmap]
node tools/probes/terminal-memory.mjs --merge r1/result.json r2/result.json r3/result.json --machine "说明"
```

- 起法：缺省是 `dist` 的产物（macOS `apps/desktop/release/mac*/Armadra.app`，Linux `linux-unpacked` 或 AppImage，DISPLAY 由调用方给），`--remote-debugging-port` 接 CDP；`--unpacked` 用 `apps/desktop/out`（先 `pnpm --filter @armadra/desktop build`），只有它能加 `--eld-preload`——经 `NODE_OPTIONS` 注入 `terminal-memory-eld.cjs`，记同步子进程每秒阻塞多少毫秒，做诊断接口之外的对照。
- `--cadence-check`：新建节点与重载后各离屏 60 s，比采样轮次。`--pressure`：长离屏后经 `window.__armadraMemoryPressure.emit("warning")` 注入假压力，断言 `data-render` 不变、记下 `data-lifecycle`。`--restore-check`（DOM 渲染器）：停掉发射器、每个窗格打一行自己的名字，离屏 `--restore-wait` 秒后回到视口，断言页面行数与 tmux 窗格一致、画面文字等于 `capture-pane`、光标位置一致；`--release-after` 写页面的 `armadra.terminal.releaseAfter`。
- 隔离：临时 HOME、`ARMADRA_DATA_DIR`、`--user-data-dir`、`ARMADRA_NO_GLOBAL_WRITES=1`、文件密钥后端与 mock 钥匙串；只按 PID 结束自己起的进程，tmux 只对自己数据目录里的 socket 发 `kill-server`。
- 产物 `result.json`、`table.md`、`app.log`（`--eld-preload` 时还有 `eld.jsonl`）。与 `terminal-memory-baseline.json` 里这台平台、同一场景（终端数、速率、渲染器、后端、时长）的那份比：差超过相对阈值**且**超过该项绝对容差才算退化，各项规则在 `terminal-memory-lib.mjs` 的 `METRICS`；GPU 列、Renderer 活跃读数与强制 GC 差值在 Linux 只记录（软件渲染，噪声比容差大）；`--restore-check` 的两项是功能断言。没有对应基线时只报告。纯函数在 `terminal-memory-lib.mjs`，测试 `terminal-memory.test.mjs` 在 `pnpm release:test` 里。
- B 档：`tools/ci/e2e.d/terminal-memory.json`，darwin 与 linux，10 个终端、`--off2 180 --cycles 10`，30 分钟。基线怎么录、三次的原始数见 [终端内存基线](../../docs/status/terminal-memory-baseline.md)。

## 语言会话负载基线

`language-load.mjs`（工程规范化 E3-9，契约 §35.6）：临时数据目录与临时 HOME 的裸 core，语言服务器是 `mock-lsp.mjs` 按 TypeScript 服务器体积塑形（补全 1200 项、成员补全 80 项、悬停 2 KiB、每次诊断 25 条），装了 clangd 时再跑一遍真服务器。客户端按页面 CodeMirror 语言客户端的节奏打字：`editor` 档 1 个编辑器 8 字 / 秒、词首与 `.` 后请求补全；`stress` 档 3 个编辑器各 15 字 / 秒、每个字符都发 `didChange` 与补全。

```sh
pnpm libs:build && pnpm --filter @armadra/desktop build
node tools/probes/language-load.mjs [--seconds=15] [--phases=ABCD] [--no-clangd] [--relay] [--check] [--link-kib=1024] [--link-delay=20] [输出目录]
```

四段：A 语言流本身（每秒帧数、单帧 p50 / p95 / max、100 ms 与 1 s 突发峰值、补全往返）；B 回环上与控制面事件流混跑；C 本机塑形代理模拟共享瓶颈（缺省 1 MiB/s、单程 20 ms），`fair` 是独立连接、`fifo` 是并进一条连接，比 `board.changed` 的延迟；D（`--relay`，要 armadra-cloud 的检出）经真个人中转，再加一段中继 + 瓶颈。`--check` 把 mock 档的下行单帧体积与 `language-load-baseline.json` 比，偏离 20% 以上失败；延迟随机器变，只记在基线的 `reference` 里。纯函数在 `language-load-lib.mjs`，测试 `language-load.test.mjs` 在 `pnpm release:test` 里。产物默认在 `target/language-load/result.json`。

## 远端执行主机端到端（假 ssh）

在界面上把远端工作空间用一遍（§34、§44，结果记在 §50），不需要 sshd，也不改任何 SSH 或系统配置。

```sh
pnpm libs:build
pnpm --filter @armadra/desktop build
node tools/probes/remote-e2e.mjs [输出目录]
```

「远端」就是这台机器：core 本来就读 `ARMADRA_REMOTE_WORKER_LAUNCHER` 替换每条 `ssh` 启动行的 argv[0]（`core/remote/index.ts`），探针把它指到临时目录里的一个假 ssh——按 `ssh(1)` 的规则吃掉选项与目的主机，把剩下的远端命令交给本机 `/bin/sh -c`；Worker 就是 `apps/desktop/out/core/main.js worker --stdio`。执行主机登记与 mock-lsp 的语言服务器设置走接口，其余全在界面上：设置 → SSH 打开远程项目；资源管理器打开文件、编辑、⌘S 落盘；Git 窗口的状态、勾选暂存、提交；日志页右键「获取远端更新」看进行中的提示与百分比，再对一次 upload-pack 睡 30 秒的 fetch 点「取消」；打开 `notes.md` 看 mock-lsp 的诊断（并按进程树确认它跑在 `worker --stdio --language-link` 下面）；在远端磁盘上改开着的文件看编辑器跟上（登记答 `mode: events`）；资源面板按主机筛选；设置 → 执行主机把一个本机工作空间切到假远端再切回来。最后一步走接口：画布上建一个连到假远端的 SSH Agent 节点、开它的终端（与页面同一个请求），敲页面为 SSH 节点敲的那一行 `claude --model probe`；执行主机上的 `claude` 是一个假 CLI，报告它经垫片收到的注入 argv、远端 shell 里的节点身份与端点文件、读到的说明与技能，并照 settings.json 的 Hook 命令报一次 SessionStart，探针在库里看到它经 Worker 中继到达。画布 SSH 终端的 `ssh` 是同一个假 ssh（放在 core 的 `PATH` 最前面），它和真 ssh 一样不带本机的 `ARMADRA_*` 过去；core 带着 `ARMADRA_NO_GLOBAL_WRITES=1`，不碰操作员的 CLI 配置。

产物默认在 `target/remote-e2e/`：`result.json` 与每一步的截图（`01-remote-workspace.png` … `08-remote-injection.png`）。上游是临时目录里的裸仓库，`remote.origin.uploadpack` 指向一个先睡几秒的包装，本机传输才看得到进行中与取消。没有验证：真实的 ssh 传输、主机密钥与 askpass、跨机器的路径与平台差异、真 sshd 对远端命令的处理。

## 浏览器节点的 Agent 工具（armadra-hook browser）

```sh
pnpm libs:build
pnpm --filter @armadra/desktop build
node tools/probes/browser-agent-e2e.mjs              # 真 core 的 headless 后端
node tools/probes/browser-agent-e2e.mjs --electron   # 再跑一遍桌面壳的 <webview>
```

真链路：`apps/desktop/out/cli/armadra-hook.js browser <动词>` → 真 core（没有桌面壳时用自己起的 headless Chromium，与服务器壳同一个后端）→ 节点令牌、连线、同工作空间三条授权 → 控制租约 → 动词 → CDP 白名单 → 页面。画布由接口建：一个终端节点连到一个浏览器节点，另有一个没连线的浏览器节点；终端节点起一个 `/bin/sh` 会话换来 core 签发的节点令牌。fixture 是本机随机端口上的一页表单，含同源 iframe 与 `localhost` 那个端口上的跨源 iframe（真 OOPIF）、原生与自绘下拉、HTML5 拖放、悬停菜单、confirm、文件输入、下载、延时文字、一个 200 与一个 404 的 fetch。每个动词都跑（fixture 还有开放与闭合的 shadow root、`<select multiple>`、页底一整块红色的跨源 iframe）：`select` 多选与非 multiple 被拒、`--selector 宿主 >>> 里面` 与闭合 shadow root 的拒绝、整页截图逐屏拼接后页底 iframe 确实是红的；快照（缺省、`--interactive`、`--max-bytes`）、按引用 / 角色名称 / 选择器点击（含两种 iframe 里的元素）、`--snapshot` 差异、`type` / `fill` / `select`、组合键与被拒的按键、`hover` / `drag`、`wait --text / --text-gone / --idle` 与一次 3 秒的超时、控制台与请求元数据（核对 token、Cookie 不出现）、左右滚与滚到元素、视口 / 整页 / 元素截图、PDF、`resize`、上传与下载、对话框阻塞与处理、`--action stop`、导航后旧引用重找、没发过的引用被拒、`back` / `forward`、`tabs --new` 与 `--tab` 读后台标签、`close`、租约查看与交还，外加 `--help` 的浏览器段。`--electron` 起开发构建的 Electron（临时数据目录与 profile，`ARMADRA_DESKTOP_OWNS_RUNTIME=1`、随机 `ARMADRA_RUNTIME_PORT`），在它的渲染页里调接口并打开画布，让浏览器节点挂成真的 `<webview>`，再跑同一批动词；另查第一次驱动之前页面打出的控制台已经读得到（节点一连线就被动旁听）、上传后画布上的选择框提示消失、渲染页没有意料之外的 error。整批动词结束时租约仍是「Agent 正在操作」，即 Agent 自己的 CDP 输入没有被当成人在操作。

真链路：`apps/desktop/out/cli/armadra-hook.js browser <动词>` → 真 core（没有桌面壳时用自己起的 headless Chromium，与服务器壳同一个后端）→ 节点令牌、连线、同工作空间三条授权 → 控制租约 → 动词 → CDP 白名单 → 页面。画布由接口建：一个终端节点连到一个浏览器节点，另有一个没连线的浏览器节点；终端节点起一个 `/bin/sh` 会话换来 core 签发的节点令牌。fixture 是本机随机端口上的一页表单，含同源 iframe 与 `localhost` 那个端口上的跨源 iframe（真 OOPIF）、原生与自绘下拉、HTML5 拖放、悬停菜单、confirm、文件输入、下载、延时文字、一个 200 与一个 404 的 fetch。每个动词都跑：快照（缺省、`--interactive`、`--max-bytes`）、按引用 / 角色名称 / 选择器点击（含两种 iframe 里的元素）、`--snapshot` 差异、`type` / `fill` / `select`、组合键与被拒的按键、`hover` / `drag`、`wait --text / --text-gone / --idle` 与一次 3 秒的超时、控制台与请求元数据（核对 token、Cookie 不出现）、左右滚与滚到元素、视口 / 整页 / 元素截图、PDF、`resize`、上传与下载、对话框阻塞与处理、`--action stop`、导航后旧引用重找、没发过的引用被拒、`back` / `forward`、`tabs --new` 与 `--tab` 读后台标签、`close`、租约查看与交还，外加 `--help` 的浏览器段。`--electron` 起开发构建的 Electron（临时数据目录与 profile，`ARMADRA_DESKTOP_OWNS_RUNTIME=1`、随机 `ARMADRA_RUNTIME_PORT`），在它的渲染页里调接口并打开画布，让浏览器节点挂成真的 `<webview>`，再跑同一批动词；另查上传后画布上的选择框提示消失、渲染页没有任何 error（关标签页时 Electron 自己那句 `Invalid guestInstanceId` 由页面在卸载那一刻拦下，§58）。整批动词结束时租约仍是「Agent 正在操作」，即 Agent 自己的 CDP 输入没有被当成人在操作。

产物默认在 `target/browser-agent-e2e/`：`result.json`（每个场景与每次 hook 调用的耗时）、两个后端各自的快照文本、请求与控制台输出、视口 / 整页 / 元素截图、PDF，以及 Electron 画布前后两张截图。没有验证：Windows 与 Linux（原生下拉在那两处走同一条输入路径，但没跑过）、真实站点（登录、反自动化脚本）、非 macOS 上 Electron 的打印、人与 Agent 同时抢一个页面的交互（租约本身由单测覆盖）。

## 自动化表单的时区选择（服务器壳）

```sh
pnpm libs:build
pnpm --filter @armadra/desktop build
pnpm --filter @armadra/server build
pnpm --filter @armadra/web build
node tools/probes/timezone-picker.mjs [输出目录]
```

自动化抽屉要一个已配对的会话（裸浏览器连桌面 core 只显示「连不上 Host」），所以用服务器壳：打开启动日志里的配对链接，建一个工作空间，自动化 →「新建计划」→ 计划类型选 Cron，在 1440×900 与 390×844 下各看一次时区（§58）：关着时页面上没有任何 `role=option`；打开后最多 60 行、当前值在第一行；输入 `new_y` / `shang` 筛出目标并选中，按钮回写、弹层收起；渲染页没有 error。产物默认在 `target/timezone-picker/`：`result.json` 与 `timezone-closed` / `timezone-open` / `timezone-chosen` / `mobile-timezone-*.png`。端口随机，数据目录、项目目录与浏览器 profile 都是 `mktemp`，结束删除并停 tmux。没有验证：保存计划之后编辑表单里带回的时区（单测覆盖）、键盘上下选择。

## 打包版冒烟

只有打包版才验得出的四件事，结果记在 [TypeScript Core 进度](../../docs/status/typescript-core-status.md) §60。

```sh
pnpm --filter @armadra/desktop dist        # 没有 CSC_LINK 时自动跳过签名与公证
node tools/probes/packaged-smoke.mjs [输出目录] [--app <Armadra.app | *.AppImage | linux-unpacked>] [--no-real-cli]
xvfb-run -a node tools/probes/packaged-smoke.mjs --no-real-cli   # Linux，没有桌面时
```

B 档（`nightly.yml` 的 `linux` 与 `macos` 作业）带 `--no-real-cli`：不要真 Codex 与它的登录，第 3 步换成一个普通终端节点——打包版按桌面会话的 PATH 起来后找得到 tmux、起得来 shell、页面敲的 `echo` 有回显（`packaged-shell.png`）。第 1、2、4 步照旧。Linux 上不给 `--app` 时取 `apps/desktop/release/` 里的 AppImage（没有就取 `linux-unpacked/`）；AppImage 用 `APPIMAGE_EXTRACT_AND_RUN=1` 起，不要 FUSE；环境是桌面会话的 PATH（`/usr/local/sbin:…:/bin`）、`SHELL=/bin/bash`，透传 `DISPLAY` / `XAUTHORITY` / `WAYLAND_DISPLAY` / `XDG_RUNTIME_DIR` / `DBUS_SESSION_BUS_ADDRESS`，Chromium 用 `--password-store=basic`；以 root 运行（容器里调试）时加 `--no-sandbox`。

直接执行 `apps/desktop/release/mac-arm64/Armadra.app` 里的二进制，按访达的方式给环境（launchd 的 PATH、`SHELL=/bin/zsh`），`HOME`、`ARMADRA_DATA_DIR`、`--user-data-dir` 都在 `mktemp` 的目录里，Chromium 用 `--use-mock-keychain`、core 用 `ARMADRA_SECRET_BACKEND=file`（临时 HOME 下没有登录钥匙串）。不安装、不替换 `/Applications/Armadra.app`，也不碰正在运行的那个 Armadra（单实例锁按 `--user-data-dir` 算）。

1. **升级后自动迁移全局安装**：临时 HOME 里预先造出旧版装进各 CLI 全局目录的东西（Claude `settings.json` 的 Hook、Codex `hooks.json`、Copilot `hooks/armadra.json`、OpenCode / Pi / OMP 的状态模块、`skills/armadra`）和用户自己的条目。断言我们的都清掉、清之前有备份（用户也编辑的文件备份在旁边，只有我们写的备份进数据目录）、用户的 Hook / 设置 / 技能原样留着；临时 HOME 的 `~/.codex/config.toml` 预置一条上一版的会话级信任记录和用户自己的行，起打包版后我们的记录被清掉、用户的行留着，画布里起过 Codex（启动器方案，零写入，信任记录在 `-c` 层）之后也没有写回。
2. **编辑器的 PDF 与视频**：视频夹具由打包版自己的 MediaRecorder 录出来；截图里 PDF 区域不是空白，`<video>` 读得出 320×240、没有解码错误，播一下之后画面不是一块纯色。
3. **节能休眠与唤醒**：真 Codex（临时 HOME 里的 `~/.codex`，只复制 `auth.json`；mise 的 Node 目录用一个符号链接给过去）。`ARMADRA_TEST_ECO_IDLE_SECONDS=20`，页面离开画布后 Codex 进程退出、会话记成休眠；回到画布节点显示「休眠中」，点节点后同一会话 id 起下一代、进程带同一个 provider 会话 id，问「之前让你记的数加一」答 418。
4. **控制台**：渲染进程没有 error 级别的输出与未捕获异常。

另有一步 Gateway：在回环档开 Gateway，只信 `GET /ca.crt` 发的本地 CA 经它取首页，要 200 且是 `apps/web` 的产物（打包版里产物在 asar 中），取完关掉。

产物默认在 `target/packaged-smoke/`：`result.json`、`app.log`、`packaged-media.png`、`packaged-before-hibernate.png`、`packaged-hibernated.png`、`packaged-resumed.png`。没验证：Claude（登录在钥匙串里，临时 HOME 认证不上）、签名与公证后的包、自动更新。

## deb 安装验证

Linux 上 `dist` 出的 `.deb` 在干净的 `ubuntu:22.04` 容器里装一次（B 档，`nightly.yml` 的 `linux` 作业）。要 Docker；架构跟着 Docker 主机（x64 runner 验 amd64 包，Apple 芯片上验 arm64 包）。

```sh
pnpm --filter @armadra/desktop dist
node tools/probes/deb-install.mjs [输出目录] [--deb <Armadra_x.y.z_arch.deb>] [--appimage <x.AppImage>] [--image ubuntu:22.04]
```

断言：`apt-get install` 从官方源把依赖都解出来；`/usr/bin/armadra` 指向 `/opt/Armadra/armadra`；`ldd` 没有 `not found`；`armadra --version` 答出 `apps/desktop/package.json` 的版本（`main/version-flag.ts`：在任何窗口、数据目录与 core 之前答完退出，不要显示器）；同目录有同架构的 AppImage（或 `--appimage` 指定）时，在同一个容器里用 `APPIMAGE_EXTRACT_AND_RUN=1` 起它也要答出版本——Electron 要的库已由 deb 拉齐，能缺的只剩 AppImage 运行时自己的依赖（arm64 旧运行时的 `libz.so`）。夜间 `linux` 作业验 amd64，`linux-arm64` 作业验 arm64。容器 `--rm`、只读挂载 release 目录，不碰本机的 apt 与 `/opt`。产物默认在 `target/deb-install/`：`result.json`、`container.log`。没验证：桌面环境里从应用菜单启动、rpm 包。

## 自动更新端到端

签名、公证与自动更新（G3-3）的整条更新路径，在真打包版上走，结果记在 [补全进度](../../docs/status/completion-progress.md) 的 G3-3 节。

```sh
ARMADRA_DIST_RELEASE=1 pnpm --filter @armadra/desktop dist   # 发布包：不带本地构建的停更标记
pnpm dev-stack up release
node tools/probes/update-e2e.mjs [输出目录] [--app <Armadra.app>] [--release-dir <dist 输出>] \
  [--build] [--require-dev-stack] [--install --next <更高版本的 dist 输出>]
```

两段，各记进 `<输出目录>/result.json`（默认 `target/update-e2e/`）：

1. **dev-stack**：对 `127.0.0.1:8090` 的 `release` 服务做「检查（带 ETag 再查得 304）→ 取 `latest.json`、`SHA256SUMS`、本目标的清单与包 → 用服务的 minisign 公钥（`tools/dev-stack/.data/release/minisign.pub`）验每个签名与摘要」。服务发的是占位包，这一段止于「验过」。没起服务时记 `skipped`（`--require-dev-stack` 时记失败）。
2. **package**：打包版在临时 HOME / 数据目录 / Chromium profile 下起，带 `ARMADRA_UPDATES_DEV=1`，发布源指向一个本机 `mock-release-server`（与 dev-stack 服务同一份代码），它把**这个包自己的字节**按更高版本号发布、用一次性 minisign 密钥签名。经页面自己的桥（`window.armadra.updates`）走「检查 → 有更新 → 下载（electron-updater 的 sha512，再核 Host 的 sha256）→ 暂存」，并断言临时 HOME 里暂存的文件就是发布的字节。然后：
   - **未签名的包**（`signatureState` 为 unsigned / unknown）：「重启安装」必须答 `notSigned`，不停后台、不写待重启记录、应用照常在跑；
   - **签过名的包**（或 Linux，没有代码签名可言）：只有给了 `--install --next <dir>`（第二次 `dist`，带 `ARMADRA_DIST_VERSION=<更高版本>`）才走「安装 → 重启 → 版本号变」，被更新的是沙盒里的一份副本，判据是重启后 `restartReport()` 报 `completed` 与新版本号。

本地演练签名：macOS `ARMADRA_MAC_ADHOC_SIGN=1`（ad-hoc 身份 `-`，`codesign --verify --deep --strict` 能过，`node apps/desktop/scripts/signing-electron.mjs verify-mac`）；Windows `New-SelfSignedCertificate -Type CodeSigningCert` 导出的 `.pfx` 走 `CSC_LINK` 路径，`Get-AuthenticodeSignature` 得 `UnknownError`（`signatureState` 报 `unknown`）；Linux `node tools/release/sign-gpg.mjs keygen --out <dir>` 出一天期的演练密钥。ad-hoc 与自签证书都过不了 Squirrel.Mac / Windows 对更新包签名者的校验，所以安装那一段只有真证书（[CI 与发布](../../docs/guides/ci-release.md) §3）才能走通。

不碰已安装的 Armadra、用户的 HOME 与钥匙串，也不连任何真实发布地址：全部是回环。

## 手机壳冒烟（Capacitor，B 档）

`mobile-shell-e2e.mjs` 在模拟器里走原生 App 的「连接 → 配对 → 画布」：起临时 core、在回环上开 Gateway（本地 CA），把配对深链 `armadra://pair?…` 交给 UI 用例——iOS 是 `AppUITests`（XCUITest，用例用到时才经 `TEST_RUNNER_ARMADRA_PAIR_LINK_SOURCE` 这个回环地址向探针现铸，票只有两分钟），Android 是 `ConnectFlowTest`（插桩，`adb reverse` 接回环，链接经插桩参数 `armadraPairLink`）。App 先取 `/ca.crt` 按指纹钉住信任锚、再配对，页面进画布（底部导航出现）。要模拟器，所以不进 `tools/ci/e2e.d/` 的清单，由 `nightly.yml` 的 `mobile-ios` / `mobile-android` 作业直接跑。

```sh
pnpm libs:build && pnpm --filter @armadra/web build && pnpm --filter @armadra/desktop build
pnpm --filter @armadra/mobile sync
node tools/probes/mobile-shell-e2e.mjs --platform ios [--device "iPhone 16"|auto] [输出目录]
node tools/probes/mobile-shell-e2e.mjs --platform android [输出目录]   # 模拟器已起、adb 看得到
```

## Claude Code mod（契约 §57、§59）

`claude-mod-launch.mjs`：起临时 core（临时数据目录、临时 HOME 与 `CLAUDE_CONFIG_DIR`、`ARMADRA_NO_GLOBAL_WRITES=1`），把被测的 Claude Code 放在 core 的 `PATH` 最前面，等 core 自己的版本探测打开门、重新生成启动器，再在画布 Agent 终端里经 `run/claude` 跑 `claude -p`，模型是本机的假 Messages API（假 key，不登录任何账号）。断言 mod 的 hello、`hook` 来源的状态与 core 代分配的 `sourceRevision`；两个环境变量下启动器退回全套设置 hook 且没有 hello；手动起 mod 并关掉非必要网络时事件仍到达；有引擎自带类型时用它类型检查生成的模块；操作员自己的 `~/.claude/settings.json` 前后一致；`claude -p '/armadra-list'` 打印的与同一节点里 `armadra-hook canvas list` 打印的相同，且不问模型。Claude Code 取 `ARMADRA_CLAUDE_BIN`，否则 `PATH` 上的 `claude`，低于门槛时打印原因并以 0 退出。`--record-compat` 把通过的版本并进 `compatibility.json` 的 `claudeMods.verified`。

```sh
pnpm libs:build && pnpm --filter @armadra/desktop build
npm install --prefix /tmp/claude-2.1.293 @anthropic-ai/claude-code@2.1.293   # 不动全局安装
ARMADRA_CLAUDE_BIN=/tmp/claude-2.1.293/node_modules/.bin/claude node tools/probes/claude-mod-launch.mjs
```

`claude-mod-acp.mjs`：同样的临时 core 与假 Messages API，把被测的 `claude-agent-acp` 放在 `PATH` 最前面，经 `POST /api/acp/sessions` 起一个以 ACP 驱动的 Claude 节点。断言适配器起的 CLI 里 mod 发来 `profile: "acp"` 的 hello；会话日志的 `availableCommands` 里有七条 `armadra-*`；`/armadra-list` 这条提示由 mod 答出画布列表、不问模型；节点状态仍是 `acp` 来源；`~/.claude/settings.json` 前后一致。适配器取 `ARMADRA_CLAUDE_ACP_BIN`，否则 `PATH` 上的 `claude-agent-acp`；门看的是它自带 SDK 清单里的 `claudeCodeVersion`，低于门槛时打印原因并以 0 退出。

```sh
npm install --prefix /tmp/claude-agent-acp @agentclientprotocol/claude-agent-acp@0.89.0   # 不动全局安装
ARMADRA_CLAUDE_ACP_BIN=/tmp/claude-agent-acp/node_modules/.bin/claude-agent-acp node tools/probes/claude-mod-acp.mjs
```

core 单测里 `ARMADRA_CLAUDE_PROBE=1`（同样读 `ARMADRA_CLAUDE_BIN`）时额外跑引擎的 `claude plugin validate` 与 `claude plugin test`（`claude-mod/template.test.ts`）。

## 目录 Agent 核实与漂移（agent-e2e）

目录条目（`packages/shared/src/agent-catalog/*`）的 `verified` 六位只写实测成立的。

- `node tools/probes/agent-e2e/catalog-verify.mjs acp:<名> [--program <路径>] [--prompt] [--mock-openai] [--authenticate <方法id>] [--env NAME=VALUE] [--home-file 相对路径=内容]`：默认在新建的临时 HOME 里跑，子进程环境只放行 `PATH` 等白名单变量；输出一份 JSON，`bits` 里每一位是 `true`（实测成立）或 `false`（没核到或不成立），`detail` 写原因。判定：stdio MCP 用 `catalog-mcp-stub.mjs`（只记录 `initialize` / `tools/list` 是否到达），`--mock-openai` 起回环假模型（`catalog-mock-openai.mjs`，OpenAI 与 Gemini 两种形状）再看模型请求里有没有桩的工具；`session/load` 用一轮对话（`--prompt`）后另起进程回放，对比助手文本与用户块，并核未知会话报错；模式逐个 `session/set_mode` 切过去（核完回到起始模式）；模型目录至少两个才核 `session/set_model`；登录方法只列出，`--authenticate` 才逐个调用（不会替人点登录，也不拉浏览器）。`login` 只在 `--real-home` 且各方法都走通时为真，`limits` 本工具不核。
- `--real-home` 用真实 HOME 与真实登录，只由维护者在自己的机器上跑，不进 CI、自动化代理不用；脚本不读任何凭据文件。隔离下需要登录才有的位用占位值（`--env`、`--home-file` 写进临时 HOME）走到 `session/new`，占位值不是账号。
- `node tools/probes/agent-e2e/catalog-drift.mjs [acp:<名> …] [--update]`：只握手（`initialize`），把答复形状与 `agent-e2e/<名>-surface.json` 比；没装的记 skipped，有漂移以 1 退出；CLI 升级后看过差异再 `--update`。
- 用例（`catalog-verify.test.mjs`、`catalog-drift.test.mjs`）用 A2 的 `catalog-agent.fixture.mjs` 与 `catalog-verify-agent.fixture.mjs`，不依赖网络与真实 CLI。
