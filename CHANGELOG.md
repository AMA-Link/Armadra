# 更新记录

每个版本一节，按发布倒序。括号里是合入的 PR 编号（github.com/AMA-Link/Armadra，2026-10-11 前为 Owlbay/Armadra，旧编号照常跳转）。兼容范围以 `tools/release/compatibility.json` 为准，发布说明里的 `armadra-compatibility` 围栏由它渲染。桌面、服务器与手机 / 平板 App 共用一条版本线和一个标签 `vX.Y.Z`（规则见 `docs/guides/ci-release.md`「版本规则」）；有手机端改动的版本，在「手机与平板」小节里写，其余写在「桌面 / 服务器」下。2026-10-10 之前手机端曾单独编号（1.0.0、1.1.0），内容并入对应的 0.2.5、0.2.6。

## 0.29.0（2026-12-15）

版本统一：Armadra、armadra-cloud、armadra-agent 同为 0.29.0。随包 `@armadra/agent` 0.29.0（与统一版本对齐，代理本身没有改动）与平台协议包 0.29.0（没有形状变化，云端协议仍是 1.4）；配套镜像 `armadra-cloud` / `armadra-relay` 0.29.0（仓内无改动）。功能版：产品暂时只留终端模式，会话模式（会话页与 ACP 会话视图）隐藏；隐藏而不删除，总开关改回即可恢复。契约新增 §157。

Version aligned with armadra-cloud and armadra-agent (all three ship 0.29.0), with `@armadra/agent` 0.29.0 (aligned with the unified version, no changes in the agent) and platform protocol 0.29.0 (no shape changes, the cloud protocol is still 1.4); matching images `armadra-cloud` / `armadra-relay` 0.29.0 (no changes in that repository). A feature release: the product is terminal-only for now and session mode (the session page and the ACP session view) is hidden — hidden, not deleted, so flipping the master switch restores it. The contract gains §157.

### 桌面 / 服务器

- 只留终端模式，隐藏会话模式（#1209，Closes #1208）：新增总开关 `SESSION_MODE_ENABLED`（`packages/shared/src/feature-flags.ts`），发版缺省关闭。关着时 core 选驱动恒为终端——存下来的 ACP 节点按终端解析（数据不改写），`canvas open-agent` / `team`、派活、工作流与交接新建都不再产生 ACP 节点，只说 ACP 的家建节点答 `400 driver_unsupported`，ACP 会话入口答 `409 driver_unsupported`；页面隐藏会话页入口（侧栏切换、工具簇按钮、命令、节点菜单、手机底部导航）、设置里的「Agent 默认视图」与「Agent → 会话页」以及节点上的会话视图切换。ACP 代码、测试与契约照常编译，开关改回 `true` 即恢复（契约 §157）。依赖会话页与 ACP 视图的 e2e 探针按清单要求 `session-mode` 跳过或改验终端。
  Terminal-only, with session mode hidden (#1209, Closes #1208): a new master switch `SESSION_MODE_ENABLED` (`packages/shared/src/feature-flags.ts`), off in release builds. While it is off, core always picks the terminal driver — stored ACP nodes resolve as terminal (the data is not rewritten), `canvas open-agent` / `team`, dispatch, workflows and handoff no longer create ACP nodes, ACP-only agents answer `400 driver_unsupported` when creating a node, and the ACP session entry points answer `409 driver_unsupported`; the UI hides the session page entries (sidebar switch, toolbar button, command, node menu, mobile bottom navigation), the "Agent default view" and "Agent → Session page" settings, and the per-node session-view switch. ACP code, tests and contracts still compile, and setting the switch back to `true` restores everything (contract §157). E2E probes that depend on the session page or ACP views are skipped through the manifest requirement `session-mode` or check the terminal instead.

### 随包 Agent

- `@armadra/agent` 0.29.0：与统一版本对齐，代理本身没有改动。
  `@armadra/agent` 0.29.0: aligned with the unified version, no changes in the agent.

### 部署说明

- 不需要迁移：核心库仍是 0083；云端协议（1.4）不变；`SKILLS_REVISION` 仍是 41。
  No migration: the core database stays at 0083; the cloud protocol (1.4) is unchanged; `SKILLS_REVISION` stays at 41.
- 配套镜像 `ghcr.io/ama-link/armadra-cloud:0.29.0`、`ghcr.io/ama-link/armadra-relay:0.29.0` 与协议包 0.29.0 同号（cloud 侧没有面向用户的改动；控制台页面取自本版服务器壳镜像）；推送中继镜像 `ghcr.io/ama-link/armadra-push-relay:0.29.0` 与服务器壳镜像同号。发版顺序同 0.28.2：先打 Armadra `v0.29.0` 标签，服务器壳镜像推送完成后再打 armadra-cloud `v0.29.0`。
  Matching images `ghcr.io/ama-link/armadra-cloud:0.29.0` and `ghcr.io/ama-link/armadra-relay:0.29.0` share the number with protocol package 0.29.0 (no user-facing changes on the cloud side; console pages come from this version's server shell image); the push-relay image `ghcr.io/ama-link/armadra-push-relay:0.29.0` shares the number with the server shell image. Release order as in 0.28.2: tag Armadra `v0.29.0` first, then tag armadra-cloud `v0.29.0` once the server shell image has been pushed.

## 0.28.2（2026-12-14）

版本统一：Armadra、armadra-cloud、armadra-agent 同为 0.28.2。随包 `@armadra/agent` 0.28.2（与统一版本对齐，代理本身没有改动）与平台协议包 0.28.2（没有形状变化，云端协议仍是 1.4）；配套镜像 `armadra-cloud` / `armadra-relay` 0.28.2（仓内无改动）。修复版：`open-agent` / 派发建出的 ACP 子节点首条任务能投到了，不再停在 `TARGET_NOT_AT_PROMPT`。契约没有新增节。

Version aligned with armadra-cloud and armadra-agent (all three ship 0.28.2), with `@armadra/agent` 0.28.2 (aligned with the unified version, no changes in the agent) and platform protocol 0.28.2 (no shape changes, the cloud protocol is still 1.4); matching images `armadra-cloud` / `armadra-relay` 0.28.2 (no changes in that repository). A patch release: the first task of an ACP child created by `open-agent` / dispatch is now delivered instead of being stuck at `TARGET_NOT_AT_PROMPT`. No new contract sections.

### 桌面 / 服务器

- ACP 子节点首条任务能投到了（#1206，Closes #1205）：`send` 的画面门对首投要求画面上看得见提示符，而 ACP 会话没有终端画面，所以 ACP 驱动的节点首条任务一直退回 `TARGET_NOT_AT_PROMPT`，`open-agent --task` 建出的 ACP 子节点收不到任务、派发方卡在「等待子任务 0/N」。现在画面门按节点的驱动判断，ACP 驱动直接放行（计划投递早已如此）；终端驱动的行为不变。
  The first task reaches ACP children (#1206, Closes #1205): the `send` screen gate required a visible prompt for a first delivery, but an ACP session has no terminal screen, so the first task to an ACP-driven node was bounced with `TARGET_NOT_AT_PROMPT` forever; ACP children created by `open-agent --task` never got their task and the parent stayed at "waiting for subtasks 0/N". The gate now looks at the node's driver and lets ACP-driven nodes through (scheduled delivery already did); terminal-driven behavior is unchanged.

### 随包 Agent

- `@armadra/agent` 0.28.2：与统一版本对齐，代理本身没有改动。
  `@armadra/agent` 0.28.2: aligned with the unified version, no changes in the agent.

### 部署说明

- 不需要迁移：核心库仍是 0083；云端协议（1.4）不变；`SKILLS_REVISION` 仍是 41。
  No migration: the core database stays at 0083; the cloud protocol (1.4) is unchanged; `SKILLS_REVISION` stays at 41.
- 配套镜像 `ghcr.io/ama-link/armadra-cloud:0.28.2`、`ghcr.io/ama-link/armadra-relay:0.28.2` 与协议包 0.28.2 同号（cloud 侧没有面向用户的改动；控制台页面取自本版服务器壳镜像）；推送中继镜像 `ghcr.io/ama-link/armadra-push-relay:0.28.2` 与服务器壳镜像同号。发版顺序同 0.28.1：先打 Armadra `v0.28.2` 标签，服务器壳镜像推送完成后再打 armadra-cloud `v0.28.2`。
  Matching images `ghcr.io/ama-link/armadra-cloud:0.28.2` and `ghcr.io/ama-link/armadra-relay:0.28.2` share the number with protocol package 0.28.2 (no user-facing changes on the cloud side; console pages come from this version's server shell image); the push-relay image `ghcr.io/ama-link/armadra-push-relay:0.28.2` shares the number with the server shell image. Release order as in 0.28.1: tag Armadra `v0.28.2` first, then tag armadra-cloud `v0.28.2` once the server shell image has been pushed.

## 0.28.1（2026-12-12）

版本统一：Armadra、armadra-cloud、armadra-agent 同为 0.28.1。随包 `@armadra/agent` 0.28.1（与统一版本对齐，代理本身没有改动）与平台协议包 0.28.1（没有形状变化，云端协议仍是 1.4）；配套镜像 `armadra-cloud` / `armadra-relay` 0.28.1（仓内无改动）。修复版：会话页新建会话可选工作空间，列表与详情显示所属工作空间；画布卡片正文与桌面窗口里的文字可以选中、复制；Codex 跑自带目录里没有的模型时，从 modelinfo.dev 补出模型元数据。契约新增 §156。

Version aligned with armadra-cloud and armadra-agent (all three ship 0.28.1), with `@armadra/agent` 0.28.1 (aligned with the unified version, no changes in the agent) and platform protocol 0.28.1 (no shape changes, the cloud protocol is still 1.4); matching images `armadra-cloud` / `armadra-relay` 0.28.1 (no changes in that repository). A patch release: new sessions on the sessions page can pick a workspace, and the list and detail show the owning workspace; text in canvas card bodies and the desktop window can be selected and copied; when Codex runs a model its own catalog lacks, the model metadata is filled in from modelinfo.dev. The contract gains §156.

### 桌面 / 服务器

- 新建会话可选工作空间（#1199，Closes #1198）：会话页「新建会话」对话框增加「工作空间」选择，缺省当前工作空间，选了别的就在那里起会话并切过去，会话页保持打开；会话列表顶部可在工作空间之间切换（只有一个时不显示），详情头部显示所属工作空间，悬停显示根目录。只改网页，core 接口不变。
  New sessions can pick a workspace (#1199, Closes #1198): the new-session dialog on the sessions page gains a Workspace picker defaulting to the current one; picking another starts the session there and switches to it with the sessions page kept open; the top of the session list switches between workspaces (hidden with only one), and the detail header shows the owning workspace with its root path on hover. Web-only; the core API is unchanged.
- 内容可选中复制（#1202，Closes #1200）：画布卡片正文不再整体不可选；有选中文字时 ⌘C / ⌘X 复制文字，不再被画布复制吞掉；画布右键菜单在有选中文字时给「复制文字」；桌面主窗口新增右键菜单（选中文字可复制、全选，输入框可剪切、复制、粘贴、全选）。按钮、菜单项与节点标题仍不可选，在正文里选字不会拖动节点。
  Content can be selected and copied (#1202, Closes #1200): canvas card bodies are no longer unselectable; with text selected, Cmd+C / Cmd+X copy the text instead of being swallowed by canvas copy; the canvas context menu offers "Copy text" when text is selected; the desktop main window gains a context menu (Copy / Select All for selected text, Cut / Copy / Paste / Select All in inputs). Buttons, menu items and node titles stay unselectable, and selecting text in a body does not drag the node.
- 补全 Codex 目录里缺失的模型元数据（#1203，Closes #1201，契约 §156）：Codex 跑自带目录里没有的模型时会告警并退回缺省元数据；启动时 Armadra 发现缺口，就从 modelinfo.dev 取窗口、推理档位与输入模态，以同系列最近条目为模板补一条，连同原目录写成数据目录下的目录文件交给 Codex（终端经 `-c model_catalog_json=…`，ACP 经 `CODEX_CONFIG`，用户已设则不碰）。联网只在后台，缓存 24 小时，失败不阻塞启动；设置 `models.codexMetadata`（缺省开）与用量页开关；出站表登记 `modelinfo`。不写 `~/.codex`、不读凭据。
  Missing model metadata in the Codex catalog (#1203, Closes #1201, contract §156): when Codex runs a model its own catalog lacks, it warns and falls back to default metadata; on launch Armadra now notices the gap, fetches windows, reasoning levels and input modalities from modelinfo.dev, fills in an entry from the nearest same-series template, and hands Codex a catalog file under the data directory with the original entries (terminal via `-c model_catalog_json=…`, ACP via `CODEX_CONFIG` unless the user set one). Network access happens in the background only, is cached for 24 hours, and never blocks a launch; setting `models.codexMetadata` (on by default) with a switch on the usage page; `modelinfo` is registered as outbound. Never writes `~/.codex` and never reads credentials.

### 随包 Agent

- `@armadra/agent` 0.28.1：与统一版本对齐，代理本身没有改动。
  `@armadra/agent` 0.28.1: aligned with the unified version, no changes in the agent.

### 部署说明

- 不需要迁移：核心库仍是 0083；云端协议（1.4）不变；`SKILLS_REVISION` 仍是 41。
  No migration: the core database stays at 0083; the cloud protocol (1.4) is unchanged; `SKILLS_REVISION` stays at 41.
- 配套镜像 `ghcr.io/ama-link/armadra-cloud:0.28.1`、`ghcr.io/ama-link/armadra-relay:0.28.1` 与协议包 0.28.1 同号（cloud 侧没有面向用户的改动；控制台页面取自本版服务器壳镜像）；推送中继镜像 `ghcr.io/ama-link/armadra-push-relay:0.28.1` 与服务器壳镜像同号。发版顺序同 0.28.0：先打 Armadra `v0.28.1` 标签，服务器壳镜像推送完成后再打 armadra-cloud `v0.28.1`。
  Matching images `ghcr.io/ama-link/armadra-cloud:0.28.1` and `ghcr.io/ama-link/armadra-relay:0.28.1` share the number with protocol package 0.28.1 (no user-facing changes on the cloud side; console pages come from this version's server shell image); the push-relay image `ghcr.io/ama-link/armadra-push-relay:0.28.1` shares the number with the server shell image. Release order as in 0.28.0: tag Armadra `v0.28.1` first, then tag armadra-cloud `v0.28.1` once the server shell image has been pushed.

## 0.28.0（2026-12-11）

版本统一：Armadra、armadra-cloud、armadra-agent 同为 0.28.0。随包 `@armadra/agent` 0.28.0（项目级工作流文件认交付字段，`task` 支持 `host` / `at` 跨机派活）与平台协议包 0.28.0（没有形状变化，云端协议仍是 1.4）；配套镜像 `armadra-cloud` / `armadra-relay` 0.28.0（仓内无改动）。本版两条主线：多 Agent 目录（总 Issue #1146）——除内置几家外，按目录接入走 ACP 的 Agent，首批 8 家以预览登记（Gemini CLI、Qwen Code、Cursor、Kimi Code、Kilo、Cline、Droid、Goose），可在设置里安装、登录与开关，也可自定义 ACP Agent，派活前统一预检；跨机器 Agent（总 Issue #1103）——配对的其他电脑可用作执行主机，终端、注入、Hook 中继与 ACP 都经配对通道在目标机上跑，`open-agent` / `team` 用 `--host` / `--at` 派到另一台电脑，离线时排队、重连后补投。核心库迁移到 0083，契约新增 §148–§155。

Version aligned with armadra-cloud and armadra-agent (all three ship 0.28.0), with `@armadra/agent` 0.28.0 (project workflow files accept the delivery fields, `task` takes `host` / `at` for cross-machine dispatch) and platform protocol 0.28.0 (no shape changes, the cloud protocol is still 1.4); matching images `armadra-cloud` / `armadra-relay` 0.28.0 (no changes in that repository). Two headlines: the multi-agent catalog (umbrella issue #1146) — besides the built-in agents, ACP agents join through a catalog, with the first 8 registered as previews (Gemini CLI, Qwen Code, Cursor, Kimi Code, Kilo, Cline, Droid, Goose) that can be installed, signed in and switched on in settings, user-defined ACP agents, and one preflight before dispatch; and cross-machine agents (umbrella issue #1103) — other paired computers can serve as execution hosts, with terminals, injection, the hook relay and ACP all running on the target over the paired channel, `open-agent` / `team` dispatching to another computer with `--host` / `--at`, and work queued while a host is offline and delivered after it reconnects. The core database moves to 0083 and the contract gains §148–§155.

### 桌面 / 服务器

- 目录 Agent 的数据形状与 `acp:` 命名空间（#1153，A1）：共享层的目录条目、`acp:<名>` id、按「已核实或已打开的预览，且已装」给出可用 Agent；`agents.list` 带 `kind` 与目录行。
  Catalog agent data model and the `acp:` namespace (#1153, A1): shared catalog entries, `acp:<name>` ids, and available agents limited to verified or switched-on previews that are installed; `agents.list` carries `kind` and catalog rows.
- 目录 Agent 的 ACP 会话（#1166、#1171，A2）：目录家经 `adapterFor` 走完整的 ACP 节点生命周期，含版本下限、协议不支持、`session/load` 与 MCP 被拒的降级记录与登录记忆。
  ACP sessions for catalog agents (#1166, #1171, A2): catalog agents go through the full ACP node lifecycle via `adapterFor`, including version floors, unsupported-protocol refusal, degraded records when `session/load` or MCP is refused, and remembered sign-in.
- 目录 Agent 安装（#1168，A4）：npm 来源装到数据目录下的隔离前缀并固定 `--ignore-scripts`；归档来源 https 下载、整包校验 sha256 后自行解包（拒绝路径穿越与链接逃逸），只留当前与上一版本，失败回滚。
  Catalog agent installs (#1168, A4): npm sources install into an isolated prefix under the data directory with `--ignore-scripts`; archive sources download over https, verify the whole file's sha256 and extract in-process (path traversal and link escapes refused), keep only the current and previous version, and roll back on failure.
- 用户自定义 ACP Agent（#1173，A3）：设置 › 自定义 Agent 新增「类型」，可直接配置自己说 ACP 的命令、参数与环境变量，不借内置家；能力按声明减去失败记录。
  User-defined ACP agents (#1173, A3): Settings › Custom agents gains a type, so an agent that speaks ACP itself can be configured with command, arguments and environment without borrowing a built-in agent; capabilities are what was declared minus recorded failures.
- 目录首批 8 家（#1176、#1179、#1180，E1–E3）：Gemini CLI、Qwen Code、Cursor、Kimi Code、Kilo、Cline、Droid、Goose，全部为预览，能力位只开在隔离环境与回环假模型下实测成立的部分；附核实与漂移探针。
  The first 8 catalog entries (#1176, #1179, #1180, E1–E3): Gemini CLI, Qwen Code, Cursor, Kimi Code, Kilo, Cline, Droid and Goose, all previews, with capability bits turned on only where proven in an isolated environment against a loopback fake model; verification and drift probes included.
- 目录 Agent 的界面（#1174，U1）：设置 › Agent 列出目录行（版本、需登录、预览、安装 / 更新），详情页含安装、登录、能力三节；新建菜单按内置、目录与自定义分组，超过 8 家收进可搜索的「更多」。
  Catalog agent UI (#1174, U1): Settings › Agents lists catalog rows (version, sign-in needed, preview, install / update) with install, sign-in and capability sections in the detail page; the new menu groups built-in, catalog and custom agents and folds more than 8 into a searchable "More".
- `canvas agents` 与选前预检（#1169，契约 §151）：协调者派活前可查看每家 Agent 的安装、版本、登录、额度与可用形态；`open-agent` / `team` 建任何东西前先预检，不可用时 409 `agent_unavailable` 或 400 `target_surface_unsupported` 并给至多 3 家替代。技能修订号到 39。
  `canvas agents` and preflight (#1169, contract §151): coordinators can see each agent's install, version, sign-in, quota and usable surfaces before dispatching; `open-agent` / `team` preflight before creating anything and answer 409 `agent_unavailable` or 400 `target_surface_unsupported` with up to 3 alternatives. Skills revision 39.
- 预检按目标机判断（#1194，契约 §155）：带 `--host` 派到另一台电脑时，装没装、版本与 ACP 适配器经目标机 Worker 探测（只读的 `proc.probe`），目标机连不上答 503 `host_offline`。
  Preflight checks the target host (#1194, contract §155): when dispatching to another computer with `--host`, install, version and the ACP adapter are probed by the target's Worker (read-only `proc.probe`), and an unreachable host answers 503 `host_offline`.
- grok 提交对账与运行关联（#1177、#1181，G1、G2）：grok 终端节点按回合序号对账投递，`structuredInputAck` 成立时 grok 可参与运行关联。
  grok submit reconciliation and run correlation (#1177, #1181, G1, G2): grok terminal nodes reconcile deliveries by turn number, and grok takes part in run correlation once `structuredInputAck` holds.
- Worker 配对通道与机器登记（#1155，Closes #1104，迁移 0082）：控制端用已有配对凭据在对方 core 上开 Worker 通道；新权限 `host:execute`（仅 owner）与被控端开关 `host.allowExecute`（缺省关）。
  Worker pairing channel and machine registry (#1155, Closes #1104, migration 0082): the controller opens a Worker channel on the peer core with existing pairing credentials; new permission `host:execute` (owner only) and the controlled-side switch `host.allowExecute` (off by default).
- 执行主机上的终端、注入与 ACP（#1164、#1165、#1172，契约 §148–§150）：Worker 新增 `term.*` 与 `proc.*`，控制端新增 `worker` 终端后端与 stream 形态的 ACP 传输；Windows 执行主机支持注入与命名管道 Hook 中继；每个操作都要同时过 `host:execute` 与 `host.allowExecute`。
  Terminals, injection and ACP on execution hosts (#1164, #1165, #1172, contracts §148–§150): the Worker gains `term.*` and `proc.*`, the controller gains a `worker` terminal backend and a stream ACP transport; Windows execution hosts get injection and a named-pipe hook relay; every operation must pass both `host:execute` and `host.allowExecute`.
- 跨机派活（#1178、#1182，契约 §152，迁移 0083）：`open-agent` / `team` 的 `--host` / `--at` 与成员 `host=`，检出目录登记与仓库就绪核对；ama 的 `task(host, at)` 原样转给 core。
  Cross-machine dispatch (#1178, #1182, contract §152, migration 0083): `--host` / `--at` on `open-agent` / `team` and per-member `host=`, with checkout registration and repository readiness checks; ama's `task(host, at)` is forwarded to core as is.
- 主机离线语义（#1183，契约 §153）：配对电脑断线时节点带 `hostOffline`，`send` 照常排队，`wait` 多 `hostOffline` 状态，确认丢失的会话以 `host_lost` 结束，重连后按序补投。
  Host-offline semantics (#1183, contract §153): nodes on a disconnected paired computer carry `hostOffline`, `send` still queues, `wait` gains a `hostOffline` status, confirmed-lost sessions end as `host_lost`, and queued items are delivered in order after reconnect.
- 机器界面（#1175、#1184，W7a、W7b）：设置导航「SSH」改为「机器」，分这台电脑 / SSH 主机 / 我的其他电脑三组，可设「用作执行主机」；画布新建菜单可选「在 <机器> 上」，节点头与会话列表显示机器标识，离线时节点盖「主机离线」。
  Machines UI (#1175, #1184, W7a, W7b): the settings nav entry "SSH" becomes "Machines", grouped as this computer / SSH hosts / my other computers, each usable as an execution host; the canvas new menu offers "On <machine>", node headers and the session list show a machine badge, and offline nodes get a "host offline" cover.
- 配对主机上的自定义 ACP 条目（#1189，契约 §154）：起会话不再答 500 `has no canvas injection`。
  Custom ACP entries on paired hosts (#1189, contract §154): starting a session no longer answers 500 `has no canvas injection`.
- 跨机器验收（#1187）：场景 30 在同一台电脑起两个真 core 跑配对、派活、断线重连、就绪核对、跨机审批与 ACP，接入 CI；补 Windows 用例与真机清单。
  Cross-machine acceptance (#1187): scenario 30 runs two real cores on one computer through pairing, dispatch, disconnect and reconnect, readiness checks, cross-host approval and ACP in CI; Windows cases and a real-device checklist are added.
- 分派抽屉（#1154、#1170）：成员行显示换过的模型、可翻更早的报告、未报告时显示「已提醒」；新增列表 / 流程图切换。
  Dispatch drawer (#1154, #1170): member rows show model changes, earlier reports can be paged in, and an unreported member shows "reminded"; a list / flow-chart switch is added.
- 模板编辑器（#1160）：步骤表单支持交付要求与开始前汇合，上方显示随编辑更新的流程图（工作流功能开关仍关闭）。
  Template editor (#1160): step forms support delivery requirements and integrate-before-start, with a live flow chart above the step list (the workflows feature flag stays off).
- 交付产物回收补齐（#1193，契约 §133.10）：协调者节点或整板删除后立即回收其派发基线 ref，全面清扫兜底；显式 `--worktree` 有意不回收。
  Delivery cleanup completed (#1193, contract §133.10): dispatch baseline refs are reclaimed as soon as their coordinator node or board is deleted, with a full sweep as fallback; explicit `--worktree` directories are intentionally kept.
- 项目级工作流文件可写交付字段（#1196）：随 `@armadra/agent` 0.28.0，`.ama/workflows/*.md` 可写 `expect`、`integrate` 与 `worktree: "auto"`；导出时 `expect: null` / `integrate: null` 原样写回。
  Project workflow files accept delivery fields (#1196): with `@armadra/agent` 0.28.0, `.ama/workflows/*.md` can carry `expect`, `integrate` and `worktree: "auto"`; export keeps `expect: null` / `integrate: null` as written.
- 技能修订号到 41（`SKILLS_REVISION`）：`canvas` 技能随上述命令更新，已装的会话技能在下一次启动时重写。
  Skills revision 41 (`SKILLS_REVISION`): the `canvas` skill is updated with the commands above and installed skills are rewritten on next start.
- 测试与探针稳定性（#1186，Closes #1185；#1192；#1195；#1191）：机器设置页用例等数据到位再断言；场景 25 不再双起成员终端；acp-e2e 工具行展开按 `aria-expanded` 收敛；去掉 ama 事件名的类型转换。
  Test and probe stability (#1186, Closes #1185; #1192; #1195; #1191): the machines settings test waits for its data; scenario 25 no longer starts member terminals twice; the acp-e2e tool row expansion converges on `aria-expanded`; the ama event-name cast is removed.

### 随包 Agent

- `@armadra/agent` 0.28.0（AMA-Link/armadra-agent#352、#354）：`task` 多出 `host` 与 `at`，跨机派活的拒绝码原样交给模型且不重试；工作流文件的 prompt 步骤可写 `expect`、collect 步骤可写 `integrate`、角色可写 `worktree: auto`。宿主 API 版本不变。
  `@armadra/agent` 0.28.0 (AMA-Link/armadra-agent#352, #354): `task` gains `host` and `at`, and cross-machine refusal codes reach the model verbatim without retry; workflow files accept `expect` on prompt steps, `integrate` on collect steps and `worktree: auto` on roles. The host API version is unchanged.

### 部署说明

- 核心库迁移到 0083（新增 0082–0083）；云端协议（1.4）不变，没有新的 cloud 迁移。
  The core database migrates to 0083 (0082–0083 are new); the cloud protocol (1.4) is unchanged and there are no new cloud migrations.
- 配套镜像 `ghcr.io/ama-link/armadra-cloud:0.28.0`、`ghcr.io/ama-link/armadra-relay:0.28.0` 与协议包 0.28.0 同号（仓内无改动；控制台页面取自本版服务器壳镜像）；推送中继镜像 `ghcr.io/ama-link/armadra-push-relay:0.28.0` 与服务器壳镜像同号。发版顺序同 0.27.0：先打 Armadra `v0.28.0` 标签，服务器壳镜像推送完成后再打 armadra-cloud `v0.28.0`。
  Matching images `ghcr.io/ama-link/armadra-cloud:0.28.0` and `ghcr.io/ama-link/armadra-relay:0.28.0` share the number with protocol package 0.28.0 (no changes in that repository; console pages come from this version's server shell image); the push-relay image `ghcr.io/ama-link/armadra-push-relay:0.28.0` shares the number with the server shell image. Release order as in 0.27.0: tag Armadra `v0.28.0` first, then tag armadra-cloud `v0.28.0` once the server shell image has been pushed.
- 跨机器执行缺省关闭：被控端要在「远程访问 › 这台电脑」打开 `host.allowExecute`，控制端要在「机器」里把对方设为执行主机；目录 Agent 均为预览，要在设置里逐家打开。
  Cross-machine execution is off by default: the controlled computer must turn on `host.allowExecute` under Remote access › This computer and the controller must mark it as an execution host under Machines; catalog agents are previews and must be switched on one by one in settings.

## 0.27.0（2026-12-10）

版本统一：Armadra、armadra-cloud、armadra-agent 同为 0.27.0。随包 `@armadra/agent` 0.27.0（`task` 透传交付、帮手与分叉字段，宿主事件带 `error_kind`）与平台协议包 0.27.0（没有形状变化，云端协议仍是 1.4）；配套镜像 `armadra-cloud` / `armadra-relay` 0.27.0（仓内无改动）。本版的主线是多 Agent 交付可靠性（总 Issue #1126）：派发时声明交付要求与文件归属，并行写者缺省各有独立 worktree；交付校验与未报告；额度、限流与未登录能识别原因并在原会话上换模型接回；按编号引用而不复述；汇合到集成分支；成员加帮手与分叉上下文；工作流步骤同样支持交付与汇合。核心库迁移到 0081，契约新增 §133–§147。另修复 Windows 安装包在取不到下载目录时启动被拒的回归。

Version aligned with armadra-cloud and armadra-agent (all three ship 0.27.0), with `@armadra/agent` 0.27.0 (`task` passes delivery, helper and fork fields through, host events carry `error_kind`) and platform protocol 0.27.0 (no shape changes, the cloud protocol is still 1.4); matching images `armadra-cloud` / `armadra-relay` 0.27.0 (no changes in that repository). The headline is multi-agent delivery reliability (umbrella issue #1126): dispatch declares delivery requirements and file ownership and parallel writers get their own worktree by default; delivery checks and unreported endings; quota, rate-limit and sign-in causes are recognized and a blocked member is moved to another model on the same session; work is referenced by number instead of restated; results are integrated into an integration branch; members can add helpers and fork a node's context; workflow steps support delivery and integration too. The core database moves to 0081 and the contract gains §133–§147. Also fixed: a regression where the Windows installer refused to start when the downloads directory could not be resolved.

### 桌面 / 服务器

- 交付声明、存储与缺省 worktree（#1127，Closes #1121，契约 §133，迁移 0075）：`open-agent` / `team` 新增 `--run`、`--expect`（commit / files / note / none，可重复）、`--owns`、`--access write|read`、`--no-worktree`、`--no-carry`；并行写者缺省各有独立 worktree，并带上派发者未提交的改动。
  Delivery declaration, storage and default worktrees (#1127, Closes #1121, contract §133, migration 0075): `open-agent` / `team` gain `--run`, `--expect` (commit / files / note / none, repeatable), `--owns`, `--access write|read`, `--no-worktree` and `--no-carry`; parallel writers get their own worktree by default, carrying the dispatcher's uncommitted changes.
- 交付校验与未报告（#1131，Closes #1120，契约 §136）：`report --state ready` 与结果 `post` 在落库前核对声明的交付要求，不过就 409 `delivery_rejected` 且什么都不写；声明了要求的成员一轮干净结束却没有报告时，core 提醒一次，再停一次转人（`failed` + `unreported`）。
  Delivery checks and unreported endings (#1131, Closes #1120, contract §136): `report --state ready` and result `post` check the declared requirements before anything is stored and answer 409 `delivery_rejected` otherwise; a member with declared requirements that ends a turn cleanly without a report is reminded once, then stopped and handed to a person (`failed` + `unreported`).
- 限流原因识别与全员空等（#1128，契约 §134，迁移 0076）：节点被提供方拒了一轮（额度用尽、被限流、没登录）时记 `blocked` 并带原因，协调者收到 `limited` 事件；所有成员都在等人时写一条全员空等事件；节点头与分派抽屉显示原因。
  Limit-reason detection and all-waiting (#1128, contract §134, migration 0076): when a provider rejects a turn (quota, rate limit, not signed in) the node is `blocked` with a reason and the coordinator gets a `limited` event; when every member is waiting for a person one all-waiting event is written; the node header and dispatch drawer show the reason.
- 就地换模型（#1132，契约 §135，迁移 0077）：被挡住的成员，协调者用 `canvas model` 在同一个会话上换模型接回，不重发任务。
  In-place model switch (#1132, contract §135, migration 0077): a blocked member is moved to another model on the same session by its coordinator with `canvas model`, without resending the task.
- ama 读取结构化错误类别（#1134，Closes #1129，契约 §134）：适配器把宿主 API minor 6 的 `error_kind` / `status` 抄进上报载荷并订阅 `auto_retry_start`，ama 节点遇到额度、限流、未登录时与 Claude 同类情形一致。
  ama reads the structured error kind (#1134, Closes #1129, contract §134): the adapter copies `error_kind` / `status` from host API minor 6 into the report payload and subscribes to `auto_retry_start`, so ama nodes behave like Claude nodes on quota, rate-limit and sign-in failures.
- 按编号引用（#1135，契约 §137，迁移 0078）：工作项 `#<id>`、报告 `#<id>:r<n>`、交回 `#<id>:h`、信箱消息 `#m<序号>`；入队前校验引用与读取许可；转交结论时写编号，不复述。
  Reference by number (#1135, contract §137, migration 0078): work items `#<id>`, reports `#<id>:r<n>`, hand-backs `#<id>:h`, mailbox messages `#m<seq>`; references and read permission are checked before enqueue; pass a conclusion on by number instead of restating it.
- 汇合（#1136，Closes #1122，契约 §138，迁移 0079）：`canvas integrate --run <run>` 把已通过交付校验的成员分支按依赖顺序合进集成分支 `armadra/<run>`（core 自管的 `.worktrees/_integrate-<run>`，不碰主检出，不推送）；冲突时停下并交回该成员；可选 `--check` 跑工作空间配置的检查命令。
  Integration (#1136, Closes #1122, contract §138, migration 0079): `canvas integrate --run <run>` merges member branches that passed the delivery check into the integration branch `armadra/<run>` in a core-managed `.worktrees/_integrate-<run>` (the main checkout is untouched, nothing is pushed); a conflict stops the merge and hands it back to that member; the optional `--check` runs the workspace's check command.
- 注意事项排序（#1137，Closes #1125，契约 §139）：共用分类器（决定 > 失败 > 审阅 > 卡住 > 额度 > 其他）用于任务行、协调者事件卡片、`canvas items` 与分派抽屉，并带来源编号。
  Attention ordering (#1137, Closes #1125, contract §139): one shared classifier (decision > failure > review > stuck > quota > other) drives task rows, coordinator event cards, `canvas items` and the dispatch drawer, with source references.
- 成员加帮手与分叉上下文（#1138、#1139，Closes #1124，契约 §140、§141，迁移 0080）：节点设置 `helpers`（`off` / `verifier` / `any`），`open-agent --helper`；`open-agent --fork <节点>` 原生分叉，不满足条件时回退为读取指针交接。
  Helpers and context fork (#1138, #1139, Closes #1124, contracts §140, §141, migration 0080): node setting `helpers` (`off` / `verifier` / `any`) and `open-agent --helper`; `open-agent --fork <node>` forks natively and falls back to a read-pointer hand-off when the conditions are not met.
- 工作流步骤的交付与汇合（#1140，契约 §142，迁移 0081）：步骤 `expect`、`collect.integrate`、保留角色 `worktree: "auto"`；校验、被拒、提醒、汇合与冲突续跑与 `team` 派发的成员一致。
  Delivery and integration in workflow steps (#1140, contract §142, migration 0081): step `expect`, `collect.integrate` and the reserved role `worktree: "auto"`; checks, rejections, reminders, integration and conflict resume match members dispatched by `team`.
- 终端卡答复未被看到生效时推送（#1148，契约 §143）：终端审批卡答复后核对结果为 `unconfirmed` / `mismatch` / `ambiguous` / `not_sent` 时，给手机与桌面推一条 `cardUnconfirmed`，请人去终端看一眼；通知设置多一个开关。
  Push when a terminal card answer was not seen to take effect (#1148, contract §143): when the check after answering a terminal approval card ends as `unconfirmed`, `mismatch`, `ambiguous` or `not_sent`, phone and desktop get a `cardUnconfirmed` push asking a person to look at the terminal; notification settings gain a switch.
- 设置里配置汇合检查命令（#1150，契约 §138.7）：设置 → 工作区新增「检查命令」一行，按工作区保存给 `canvas integrate --check` 用。
  Check command in settings (#1150, contract §138.7): Settings → Workspace gains a "check command" row, stored per workspace for `canvas integrate --check`.
- 交付产物回收（#1149，#1141 的「清理」三项）：只回收 Armadra 记过账、已终态且过了保留期的派发基线 ref、缺省 worktree、验证者帮手的快照 worktree 与集成检出；有未提交改动、分支未合入或终端还开着时什么都不删，只在日志里记原因；用户自建的 worktree、分支与 ref 不碰。
  Delivery leftovers are reclaimed (#1149, the three cleanup items of #1141): only dispatch baseline refs, default worktrees, verifier-helper snapshot worktrees and integration checkouts that Armadra recorded, that are finished and past retention are reclaimed; anything dirty, unmerged or still open is kept and only logged, and worktrees, branches and refs created by the user are never touched.
- 会话界面改版，批 A 版式与批 C 流程图（#1151、#1152，均为 #1145 的一部分）：时间线只剩无框行与抬起卡片两种形态，用户消息为右对齐气泡，栏宽按容器宽度分两档，回合尾显示用时并在悬停时给出复制 / 重新生成 / 用量；工作流运行面板新增列表 / 流程图切换，草案卡显示结构图（工作流功能开关仍关闭）。
  Session UI revamp, batch A layout and batch C flow chart (#1151, #1152, both part of #1145): the timeline has only frameless rows and raised cards, user messages are right-aligned bubbles, the column has two tiers by container width, and the turn footer shows elapsed time with copy / regenerate / usage on hover; the workflow run panel gains a list / flow chart toggle and the draft card shows its structure (the workflows feature flag stays off).
- 按驱动判能力（#1156，Closes #1010、#1016，契约 §147，#1146 的一部分）：节点能力按节点当前驱动（终端或 ACP）判定，不再按 Agent 定义一刀切；计划任务冻结 `agentLaunch.driver`，冷启动时驱动变了就拒绝（`driver_changed`）；会话列表行新增 `link:false` 与 `linkReason`。终端驱动的 agy 不再有 contextLink 与 browser，ACP 驱动的 agy / grok 有状态通道，ACP 节点不再因远程或未绑定丢通道。
  Capability judged by driver (#1156, Closes #1010, #1016, contract §147, part of #1146): node capability follows the node's current driver (terminal or ACP) instead of the agent definition; schedule plans freeze `agentLaunch.driver` and a cold start whose driver changed is refused (`driver_changed`); session summary rows gain `link:false` and `linkReason`. Terminal-driven agy no longer has contextLink and browser, ACP-driven agy / grok have a state channel, and ACP nodes no longer lose the channel because of remote or unbound state.
- 会话界面改版批 B（#1158，#1145 的一部分）：回合改动卡与会话累计改动、输入框抬起卡片与按状态的占位、空状态、别的 Agent 的左气泡、回到底部的未读点。
  Session UI revamp batch B (#1158, part of #1145): per-turn change card and session-wide changes, a raised composer with state-aware placeholders, the empty state, a left bubble for other agents' messages and an unread dot on back-to-bottom.
- 技能修订号到 38（`SKILLS_REVISION`）：`canvas` 技能随上述命令更新，已装的会话技能在下一次启动时重写。
  Skills revision 38 (`SKILLS_REVISION`): the `canvas` skill is updated with the commands above and installed skills are rewritten on next start.
- grok transcript 通道参与 blocked 撤回、agy 时间线四个小项（#1147，Closes #1055、#1056）。
  The grok transcript channel takes part in blocked withdrawal and four small agy timeline items (#1147, Closes #1055, #1056).
- 修复 Windows 安装包启动回归（#1143，Closes #1142）：#1102 之后取不到下载目录（临时 HOME）时同步抛错绕过 `.catch`，整个桌面壳启动被拒、窗口不开；现在下载目录取不到只降级浏览器驱动通道，启动照常。
  Windows installer start-up regression (#1143, Closes #1142): since #1102 an unresolvable downloads directory (a temporary HOME) threw synchronously past the `.catch` and rejected the whole desktop start so no window opened; it now only degrades the browser driver channel and start-up proceeds.
- 集成页探针按 aria-label 找导航行（#1144，Closes #1133）：设置导航行追加待处理徽标后，按文本全等的探针永远找不到，导致 ui-features-e2e 偶发超时。
  The integrations-page probe finds its nav row by aria-label (#1144, Closes #1133): once the settings nav row gained a pending-count badge the exact-text probe could no longer find it, which made ui-features-e2e time out intermittently.

### 随包 Agent

- `@armadra/agent` 0.27.0（AMA-Link/armadra-agent#349，宿主 API minor 6）：`task` 透传交付、帮手与分叉字段（`expect`、`owns`、`run`、`helper`、`fork`），宿主拒绝的错误码原样交给模型且不重试；`agent_end` 与新增的 `auto_retry_start` 带 `error_kind` 与 `status`。
  `@armadra/agent` 0.27.0 (AMA-Link/armadra-agent#349, host API minor 6): `task` passes delivery, helper and fork fields through (`expect`, `owns`, `run`, `helper`, `fork`) and host refusal codes reach the model verbatim without retry; `agent_end` and the new `auto_retry_start` carry `error_kind` and `status`.

### 部署说明

- 核心库迁移到 0081（新增 0075–0081）；云端协议（1.4）不变，没有新的 cloud 迁移。
  The core database migrates to 0081 (0075–0081 are new); the cloud protocol (1.4) is unchanged and there are no new cloud migrations.
- 配套镜像 `ghcr.io/ama-link/armadra-cloud:0.27.0`、`ghcr.io/ama-link/armadra-relay:0.27.0` 与协议包 0.27.0 同号（仓内无改动；控制台页面取自本版服务器壳镜像）；推送中继镜像 `ghcr.io/ama-link/armadra-push-relay:0.27.0` 与服务器壳镜像同号。发版顺序同 0.26.1：先打 Armadra `v0.27.0` 标签，服务器壳镜像推送完成后再打 armadra-cloud `v0.27.0`。
  Matching images `ghcr.io/ama-link/armadra-cloud:0.27.0` and `ghcr.io/ama-link/armadra-relay:0.27.0` share the number with protocol package 0.27.0 (no changes in that repository; console pages come from this version's server shell image); the push-relay image `ghcr.io/ama-link/armadra-push-relay:0.27.0` shares the number with the server shell image. Release order as in 0.26.1: tag Armadra `v0.27.0` first, then tag armadra-cloud `v0.27.0` once the server shell image has been pushed.

## 0.26.1（2026-12-08）

版本统一：Armadra、armadra-cloud、armadra-agent 同为 0.26.1。随包 `@armadra/agent` 0.26.1（单文件包更小、冷启动更快、长会话内存更省）与平台协议包 0.26.1（没有形状变化，云端协议仍是 1.4）；配套镜像 `armadra-cloud` / `armadra-relay` 0.26.1（数据面性能优化）。修复版，主线是性能：桌面渲染产物约减半、服务器壳入口约三分之一、首屏预加载与常驻内存明显下降，空闲时不再定时唤醒；修复一批依赖安全告警；另修 `upgrade --binary` 的两处问题。没有迁移，核心库仍是 0074；核心 JSON API 没有变化。

Version aligned with armadra-cloud and armadra-agent (all three ship 0.26.1), with `@armadra/agent` 0.26.1 (smaller single-file build, faster cold start, leaner long sessions) and platform protocol 0.26.1 (no shape changes, the cloud protocol is still 1.4); matching images `armadra-cloud` / `armadra-relay` 0.26.1 (data-plane performance work). A patch release focused on performance: the desktop renderer bundle is roughly halved, the server shell entry is about a third of its former size, first-load preloads and resident memory drop sharply, and idle timers no longer wake the process; a batch of dependency security alerts is fixed; and two `upgrade --binary` issues are fixed. No migration, the core database stays at 0074; the core JSON API is unchanged.

### 桌面 / 服务器

- 全栈性能优化（#1102）：桌面与 Web 构建开启压缩，桌面渲染产物约 24.7 MB → 12.2 MB；语言包、评论层、设置页、移动端登录页等按需加载，首屏 `modulepreload` 124 → 24；Service Worker 去掉运行期依赖（350 KB → 1.4 KB）；字体裁成 Latin 子集，启动图改 WebP。画布点阵改用平铺图案、缩放时复用位图；tmux 后端的终端回滚降到 500 行；多处秒级定时器与观察器共用一份。SQLite 补 `synchronous=NORMAL` 等 WAL 调优，`resource.sample` 不再落库；调度、运行、终端驱动、在场、依赖、工作流等改为按需唤醒，多处同步子进程改异步；服务器壳入口 12.4 MiB → 4.5 MiB，Sentry、ACME 与邮件按需加载。
  Full-stack performance work (#1102): desktop and web builds are minified, with the desktop renderer bundle going from about 24.7 MB to 12.2 MB; locale packs, the comment layer, settings pages and the mobile sign-in pages load on demand, cutting first-load `modulepreload` from 124 to 24; the service worker drops its runtime dependencies (350 KB → 1.4 KB); fonts are subset to Latin and the splash image is WebP. The canvas dot grid is drawn with a repeating pattern and zooming reuses a bitmap; terminal scrollback on the tmux backend drops to 500 lines; per-second timers and observers are shared. SQLite gains `synchronous=NORMAL` and related WAL tuning and `resource.sample` is no longer persisted; schedules, runs, terminal drive, presence, dependencies and workflows wake only when needed, and several synchronous child processes become async; the server shell entry goes from 12.4 MiB to 4.5 MiB with Sentry, ACME and mail loaded on demand.
- 依赖安全告警与常驻内存（#1113）：修复一批依赖安全告警（dompurify、cross-spawn、minimatch、glob 等）；`@armadra/shared` 的 schema 改为用到时才构造，服务器壳冷启 `heapUsed` 约降 38%；Mermaid 去掉不常用的布局与图种（`layout: elk` 与 `mindmap` 退回 dagre 布局，文档列出的 19 种图照常渲染），Web 产物 JS 再减约 3 MB。
  Dependency security alerts and resident memory (#1113): a batch of dependency security alerts is fixed (dompurify, cross-spawn, minimatch, glob and others); `@armadra/shared` schemas are built on first use, cutting the server shell's cold-start `heapUsed` by about 38%; Mermaid drops rarely used layouts and diagram types (`layout: elk` and `mindmap` fall back to the dagre layout, the 19 documented diagram types render as before), trimming about 3 MB more JS from the web build.
- 性能回归守护（#1114）：为上述优化补上产物体积、预加载数量、循环导入与空闲定时器的测试；修掉定时任务超时定时器在任务正常完成后不清理的问题。
  Performance regression guards (#1114): tests for bundle size, preload count, import cycles and idle timers; a schedule timeout timer that was not cleared after the task finished normally is fixed.
- 性能改动的后续修复（#1116，Closes #1115）：会话时间线在空闲回收后再读会重新加载，刷写失败时不回收；工作流与依赖扫描出错后照常安排下一次；语言包加载失败时退回已加载的语言，验证页不再白屏；服务器壳 `upgrade --binary` 与 `--rollback` 把 `main.js` 与同级 `chunks/` 当成一个整体替换和回滚。
  Follow-ups to the performance work (#1116, Closes #1115): a session timeline evicted while idle reloads on the next read and is kept when the flush fails; workflow and dependency scans reschedule after an error; a failed locale pack falls back to the loaded language so the challenge page is no longer blank; the server shell's `upgrade --binary` and `--rollback` replace and roll back `main.js` and the sibling `chunks/` as one unit.
- `upgrade` 识别脚本候选（#1118，Closes #1117）：`upgrade --binary` 的候选是 `.js` / `.cjs` / `.mjs` 时用当前 Node 运行探测，不再要求 shebang 与执行位（仍拒绝组或他人可写）。
  `upgrade` recognizes script candidates (#1118, Closes #1117): when the `upgrade --binary` candidate is a `.js` / `.cjs` / `.mjs` file it is probed with the running Node and needs neither a shebang nor the execute bit (group- or world-writable files are still refused).

### 随包 Agent

- `@armadra/agent` 0.26.1（AMA-Link/armadra-agent#345）：`ama.cjs` 压缩后约小一半，`quickjs.wasm` 不再内联而放在同目录；`--version` / `--help` 跳过界面与模型目录初始化；长会话恢复与压缩后，大的工具结果按需从会话文件读回。宿主 API 版本不变。
  `@armadra/agent` 0.26.1 (AMA-Link/armadra-agent#345): `ama.cjs` is minified to about half its size and `quickjs.wasm` ships beside it instead of being inlined; `--version` / `--help` skip the UI and model catalog setup; after resume and compaction, large tool results in long sessions are read back from the session file on demand. The host API version is unchanged.

### 部署说明

- 不需要迁移：核心库仍是 0074；云端协议（1.4）不变。
  No migration: the core database stays at 0074; the cloud protocol (1.4) is unchanged.
- 服务器壳的构建产物现在是 `main.js` 加同级 `chunks/`：桌面安装包与容器镜像已经带上；自己拷贝 `out/` 部署的要连 `chunks/` 一起拷，`upgrade --binary` 会一起替换。
  The server shell build is now `main.js` plus a sibling `chunks/` directory: desktop installers and container images already include it; deployments that copy `out/` by hand must copy `chunks/` too, and `upgrade --binary` replaces both together.
- 配套镜像 `ghcr.io/ama-link/armadra-cloud:0.26.1`、`ghcr.io/ama-link/armadra-relay:0.26.1` 与协议包 0.26.1 同号（cloud 侧是数据面性能优化与 compose 资源限额；控制台页面取自本版服务器壳镜像）；推送中继镜像 `ghcr.io/ama-link/armadra-push-relay:0.26.1` 与服务器壳镜像同号。发版顺序同 0.26.0：先打 Armadra `v0.26.1` 标签，服务器壳镜像推送完成后再打 armadra-cloud `v0.26.1`。
  Matching images `ghcr.io/ama-link/armadra-cloud:0.26.1` and `ghcr.io/ama-link/armadra-relay:0.26.1` share the number with protocol package 0.26.1 (the cloud side brings data-plane performance work and compose resource limits; console pages come from this version's server shell image); the push-relay image `ghcr.io/ama-link/armadra-push-relay:0.26.1` shares the number with the server shell image. Release order as in 0.26.0: tag Armadra `v0.26.1` first, then tag armadra-cloud `v0.26.1` once the server shell image has been pushed.

## 0.26.0（2026-12-06）

版本统一：Armadra、armadra-cloud、armadra-agent 同为 0.26.0。随包 `@armadra/agent` 0.26.0（外部 worker 简报、`report.question` 与结束原因）与平台协议包 0.26.0（没有形状变化，云端协议仍是 1.4）；配套镜像 `armadra-cloud` / `armadra-relay` 0.26.0。本版的主线是画布 worker 协议：派出去的 Agent 第一次投递带标准前缀，可以用 `canvas ask` 向上级提问，上级 `wait` 与子任务完成回流带结束原因；投递后确认目标真的开始了新一轮，没确认就给发送方写 `SUBMIT_UNCONFIRMED` 回执。另有会话页显示终端画面、技能拆成主文件与按需参考、各家 Agent 的特殊处理收进 dialect。没有迁移，核心库仍是 0074；核心 JSON API 只增 procedure 与取值（契约 §130–§132）。

Version aligned with armadra-cloud and armadra-agent (all three ship 0.26.0), with `@armadra/agent` 0.26.0 (external worker brief, `report.question` and end reasons) and platform protocol 0.26.0 (no shape changes, the cloud protocol is still 1.4); matching images `armadra-cloud` / `armadra-relay` 0.26.0. The headline is the canvas worker protocol: a dispatched agent gets a standard brief on its first delivery, can ask its supervisor with `canvas ask`, and the supervisor's `wait` and child-done notices carry an end reason; after delivery the core confirms that the target actually started a new turn and writes a `SUBMIT_UNCONFIRMED` receipt to the sender when it did not. Also: the session page shows the terminal, the skill is split into a main file and on-demand references, and per-agent special handling moves into dialects. No migration, the core database stays at 0074; the core JSON API only adds procedures and values (contract §130–§132).

### 桌面 / 服务器

- 画布 worker 协议（#1092，Closes #1091）：派活的第一任务在投递时加标准前缀（上级与任务 id、亲自完成、`canvas ask`、回报方式与 `STATUS:` 行），只对 `main` 连线下的终端 Agent 加，工作流便签不加，不占 2000 字上限。worker 用 `canvas ask` 沿 `main` 连线问上级，上级 `canvas reply` 后以 `ask-reply` 入队唤醒 worker；错误码 `NO_SUPERVISOR`、`ASK_LIMIT`（最多 4 个未答）、`ASK_NOT_FOUND`、`ASK_ANSWERED`。权限请求与原生提问仍只交给人。`wait` 结果与子任务完成正文带 `endReason`（reported / unreported / error / exited / lost / start_failed / stopped），error / exited 提示可重试一次，lost 不自动重试。契约 §130。
  Canvas worker protocol (#1092, Closes #1091): the first task of a dispatched agent gets a standard brief at delivery (supervisor and task id, do the work yourself, `canvas ask`, how to report and the `STATUS:` line), only for terminal agents under a `main` link; workflow stickies are skipped and the brief does not count toward the 2000-char cap. A worker asks its supervisor along the `main` link with `canvas ask`; the supervisor's `canvas reply` is enqueued as `ask-reply` to wake the worker; error codes `NO_SUPERVISOR`, `ASK_LIMIT` (at most 4 open), `ASK_NOT_FOUND` and `ASK_ANSWERED`. Permission requests and native questions still go only to a person. The `wait` result and the child-done body carry `endReason` (reported / unreported / error / exited / lost / start_failed / stopped); error / exited suggest one retry, lost is never retried automatically. Contract §130.
- 投递后确认已提交（#1097，Closes #1093）：有提交信号的 CLI（claude、codex、opencode、pi、omp、copilot、ama、grok；`custom:*` 跟随基础 Agent）在投递后 20 秒内（`ARMADRA_SUBMIT_CONFIRM_MS` 可调）没有进入 `working` 或上报新一轮，就给发送方收件箱写 `SUBMIT_UNCONFIRMED` 回执、记一条 `unconfirmed` 投递记录并发出 `agent.delivery` 事件；不自动重发。`--unverified` 与写入失败不登记。契约 §131。
  Submit confirmation after delivery (#1097, Closes #1093): for CLIs with a submit signal (claude, codex, opencode, pi, omp, copilot, ama, grok; `custom:*` follows its base agent), if the target does not move to `working` or report a new turn within 20 s (adjustable with `ARMADRA_SUBMIT_CONFIRM_MS`), the sender's mailbox gets a `SUBMIT_UNCONFIRMED` receipt, a delivery record is written as `unconfirmed` and an `agent.delivery` event is emitted; there is no automatic resend. `--unverified` and failed writes are not tracked. Contract §131.
- 技能拆成主文件与按需参考（#1098，Closes #1095）：`armadra` 技能的主 `SKILL.md` 缩短约 40%，协调者、worker、浏览器、命名四份参考放在 `references/`，各 CLI 安装时写在 `SKILL.md` 旁边（copilot 指向 `canvas help --topic`）；`canvas help --topic <t>` 与 MCP `canvas_help` 的 `topic` 参数返回同一份文本，未知主题答 400。`SKILLS_REVISION` 升到 28。契约 §132。
  The skill is split into a main file and on-demand references (#1098, Closes #1095): the main `SKILL.md` of the `armadra` skill is about 40% shorter, and four references (coordinator, worker, browser, naming) live in `references/`, written next to `SKILL.md` by every CLI install (copilot points to `canvas help --topic`); `canvas help --topic <t>` and the `topic` parameter of MCP `canvas_help` return the same text, and an unknown topic answers 400. `SKILLS_REVISION` is now 28. Contract §132.
- 会话页显示终端画面（#1089，Closes #1088）：终端驱动的会话在会话页里与画布节点显示同一种节点体，缺省挂实时终端（同一个 PTY 多一个查看端），切到「会话内容」才显示时间线与输入行；终端里按 Escape 不再关掉会话页；会话页开着时工具簇是右侧整高一栏，不再露出竖带。
  The session page shows the terminal (#1089, Closes #1088): terminal-driven sessions show the same body as the canvas node, a live terminal by default (one more viewer of the same PTY), with the timeline and input line only in the session-content body; Escape inside the terminal no longer closes the page; while the session page is open the tool cluster is a full-height right rail, with no stray stripe.
- 每家 Agent 一层 dialect（#1096，Closes #1094）：审批答复键、画面签名、状态来源、启动闸、ACP 适配器行与 hook 能力等各家特殊处理收进 `core/agent/dialects/`，纯重构，行为不变。
  One dialect per agent (#1096, Closes #1094): per-agent handling (approval answer keys, screen signatures, state source, launch gate, ACP adapter rows, hook capabilities) moves into `core/agent/dialects/`; a pure refactor with no behavior change.

### 随包 Agent

- `@armadra/agent` 0.26.0（AMA-Link/armadra-agent#341）：外部 worker（claude、codex、`acp:…`）第一轮带标准简报，没有原生回报时末尾的 `STATUS:` / `QUESTION:` 行当作回报；`report` 新增 `question` 向主 Agent 提问；子任务结果、`<task-notification>` 与 `task_ctl wait` 带 `endReason`，同一任务连续 3 次异常结束后拒绝继续。宿主 API 版本不变。
  `@armadra/agent` 0.26.0 (AMA-Link/armadra-agent#341): the first turn of an external worker (claude, codex, `acp:…`) carries a standard brief, and without a native report the trailing `STATUS:` / `QUESTION:` line becomes the report; `report` gains `question` for asking the main agent; task results, `<task-notification>` and `task_ctl wait` carry `endReason`, and a task that ends abnormally 3 times in a row refuses further continuation. The host API version is unchanged.

### 部署说明

- 不需要迁移：核心库仍是 0074；云端协议（1.4）不变。
  No migration: the core database stays at 0074; the cloud protocol (1.4) is unchanged.
- 配套镜像 `ghcr.io/ama-link/armadra-cloud:0.26.0`、`ghcr.io/ama-link/armadra-relay:0.26.0` 与协议包 0.26.0 同号（cloud 侧没有面向用户的改动；控制台页面取自本版服务器壳镜像）；推送中继镜像 `ghcr.io/ama-link/armadra-push-relay:0.26.0` 与服务器壳镜像同号。发版顺序同 0.25.1：先打 Armadra `v0.26.0` 标签，服务器壳镜像推送完成后再打 armadra-cloud `v0.26.0`。
  Matching images `ghcr.io/ama-link/armadra-cloud:0.26.0` and `ghcr.io/ama-link/armadra-relay:0.26.0` share the number with protocol package 0.26.0 (no user-facing changes on the cloud side; console pages come from this version's server shell image); the push-relay image `ghcr.io/ama-link/armadra-push-relay:0.26.0` shares the number with the server shell image. Release order as in 0.25.1: tag Armadra `v0.26.0` first, then tag armadra-cloud `v0.26.0` once the server shell image has been pushed.

## 0.25.1（2026-11-27）

版本统一：Armadra、armadra-cloud、armadra-agent 同为 0.25.1。随包 `@armadra/agent` 0.25.1（与统一版本对齐，代理本身没有改动）与平台协议包 0.25.1（没有形状变化，云端协议仍是 1.4）；配套镜像 `armadra-cloud` / `armadra-relay` 0.25.1。修复版：0.19 之前切到实时协同的老画布不再被格式闸拒绝；会话页与画布的侧栏、工具簇不再冲突，侧栏多了「画布 / 会话」切换。

Version aligned with armadra-cloud and armadra-agent (all three ship 0.25.1), with `@armadra/agent` 0.25.1 (aligned with the unified version, no changes in the agent) and platform protocol 0.25.1 (no shape changes, the cloud protocol is still 1.4); matching images `armadra-cloud` / `armadra-relay` 0.25.1. A patch release: realtime boards switched on before 0.19 are no longer refused by the format gate; the session page no longer fights the canvas sidebar and tool column, and the sidebar gains a "Canvas / Sessions" switch.

### 桌面 / 服务器

- 老实时板补格式号（#1083，Closes #1082）：0.19 之前切到实时协同、有内容的画布文档里没有 `meta.boardFormat`，客户端格式闸把它当成上一代格式拒绝加入，提示「这块板的数据格式与当前版本不同」，而实时板的普通保存又答 `409 realtime_active`，这类画布既进不了实时也改不了。core 加载实时文档时缺格式号就补上当前号，作为一条普通更新落库并转发；已有格式号的板不产生更新。
  Format stamp for old realtime boards (#1083, Closes #1082): boards switched to realtime before 0.19 with content had no `meta.boardFormat`, so the client format gate treated them as the previous format and refused to join, while plain saves on a realtime board answer `409 realtime_active`, leaving such boards neither live nor editable. The core now stamps the current format when it loads a realtime document without one, as a normal persisted and broadcast update; boards that already carry the key get no update.
- 会话页与画布的外壳不再冲突（#1085，#1084）：会话页打开时在侧栏点画布直接回到画布，任何换板（新建、删除、搜索、命令）都会关掉会话页，会话页打开时侧栏不高亮任何画布；会话详情的正文让开右上的工具簇，会话页打开时工具簇隐去「节点观察」与「画布偏好」。
  The session page no longer fights the canvas shell (#1085, #1084): clicking a board in the sidebar while the session page is open goes straight back to the canvas, any board change (new, delete, search, command) closes the session page, and no board is highlighted while it is open; the session detail body clears the top-right tool column, which hides "Node observation" and "Canvas preferences" while the session page is open.
- 侧栏「画布 / 会话」切换（#1086，#1084）：会话视图下会话列表放进侧栏，页面只显示详情；侧栏收起时页面自己显示列表。
  "Canvas / Sessions" switch in the sidebar (#1086, #1084): in the sessions view the session list lives in the sidebar and the page shows only the detail; with the sidebar collapsed the page shows its own list.

### 随包 Agent

- `@armadra/agent` 0.25.1：与统一版本对齐，代理本身没有改动。
  `@armadra/agent` 0.25.1: aligned with the unified version, no changes in the agent.

### 部署说明

- 不需要迁移：核心库仍是 0074；云端协议（1.4）不变。
  No migration: the core database stays at 0074; the cloud protocol (1.4) is unchanged.
- 配套镜像 `ghcr.io/ama-link/armadra-cloud:0.25.1`、`ghcr.io/ama-link/armadra-relay:0.25.1` 与协议包 0.25.1 同号（cloud 侧没有面向用户的改动；控制台页面取自本版服务器壳镜像）；推送中继镜像 `ghcr.io/ama-link/armadra-push-relay:0.25.1` 与服务器壳镜像同号。发版顺序同 0.25.0：先打 Armadra `v0.25.1` 标签，服务器壳镜像推送完成后再打 armadra-cloud `v0.25.1`。
  Matching images `ghcr.io/ama-link/armadra-cloud:0.25.1` and `ghcr.io/ama-link/armadra-relay:0.25.1` share the number with protocol package 0.25.1 (no user-facing changes on the cloud side; console pages come from this version's server shell image); the push-relay image `ghcr.io/ama-link/armadra-push-relay:0.25.1` shares the number with the server shell image. Release order as in 0.25.0: tag Armadra `v0.25.1` first, then tag armadra-cloud `v0.25.1` once the server shell image has been pushed.

## 0.25.0（2026-11-27）

版本统一：Armadra、armadra-cloud、armadra-agent 同为 0.25.0。随包 `@armadra/agent` 0.25.0（与统一版本对齐，代理本身没有改动）与平台协议包 0.25.0（没有形状变化，云端协议仍是 1.4）；配套镜像 `armadra-cloud` / `armadra-relay` 0.25.0。本版的主线是会话页：同一个 Agent 会话既能在页面里像聊天一样对话，也能钉到画布上用；下级做完一轮会回流给上级。另有投递时接回断掉的 ACP 会话、会话页一个会话只起一个适配器、Windows cmd 里带引号的 `--` 等修复。核心库迁移到 0074；核心 JSON API 只增 procedure 与取值（契约 §128、§129）。

Version aligned with armadra-cloud and armadra-agent (all three ship 0.25.0), with `@armadra/agent` 0.25.0 (aligned with the unified version, no changes in the agent) and platform protocol 0.25.0 (no shape changes, the cloud protocol is still 1.4); matching images `armadra-cloud` / `armadra-relay` 0.25.0. The headline is the session page: one agent session can be talked to like a chat in a page and pinned onto the canvas, and a sub-session reports back to its main session when it finishes a turn. Fixes include reviving dead ACP sessions on delivery, one adapter per session-page session, and a quoted `--` in Windows cmd. The core database moves to 0074; the core JSON API only adds procedures and values (contract §128, §129).

### 桌面 / 服务器

- 会话页（#1063、#1064、#1066、#1067、#1068、#1070，Closes #1062）：右侧「会话」打开一列会话列表与对话区，新建会话可选 Agent 与驱动（ACP / 终端）；会话就是工作空间会话板（迁移 0074 的 `boards.kind = 'sessions'`）上的普通 Agent 节点，状态、审批、投递、时间线全部沿用节点那一套。主从连线让下级缩进挂在上级下面；会话可以钉到画布、再收回（原地换板，不重启进程）；会话板上画布专用的动词答 `VERB_NOT_ON_SESSION_BOARD`，工具列表随之收窄。连线文档改由 core 在写板时按连线编译（契约 §128），页面只推白板内容链接。
  Session page (#1063, #1064, #1066, #1067, #1068, #1070, Closes #1062): "Sessions" on the right opens a session list and a conversation pane; a new session picks the agent and the driver (ACP / terminal). A session is an ordinary agent node on the workspace sessions board (`boards.kind = 'sessions'`, migration 0074), so status, approvals, delivery and the timeline all work as on the canvas. Supervising links indent a sub-session under its main session; a session can be pinned to a canvas and taken back (moved in place, no restart); canvas-only verbs on the sessions board answer `VERB_NOT_ON_SESSION_BOARD` and the tool lists narrow accordingly. Link documents are now compiled by core from the edges when a board is written (contract §128); pages push only whiteboard content links.
- 子会话完成回流（#1069、#1074，Closes #1073）：下级报 `done` 时往上级的队里塞一条「下级做完了一轮」，按上级节点的 `agent.childDone`（`off` / `notify` / `deliver`，缺省 `notify`）决定只提示还是带摘要；与收件箱唤醒共用队列与门链，只在报过 `working` 之后的第一次 `done` 触发。
  Child-done notices (#1069, #1074, Closes #1073): when a sub-session reports `done`, a "finished a turn" item is queued for its main session; `agent.childDone` on the main node (`off` / `notify` / `deliver`, default `notify`) chooses a hint or a summary; it shares the queue and gate chain with inbox wakes and fires only on the first `done` after a `working`.
- 投递时接回断掉的 ACP 会话（#1076、#1078，Closes #1075、#1077）：core 重启或适配器自己退出（不是人停的、不是休眠）的 ACP 会话，收到投递时自动起下一代、这一条按「还早」排队，接回后推出队泵；同一节点一分钟最多接一次。会话接回后页面不再停在「已退出」，工作空间事件重订改为 1 秒起翻倍、30 秒封顶。
  Dead ACP sessions are revived on delivery (#1076, #1078, Closes #1075, #1077): an ACP session that ended by a core restart or an adapter exit (not stopped by a person, not hibernated) is relaunched when something is delivered to it, the item queues as "not yet" and the pump is kicked once it is back; at most once per node per minute. The page no longer stays on "exited" after the revive, and the workspace event resubscribe backs off from 1 s to a 30 s cap.
- 会话页一个会话只起一个适配器（#1078，Closes #1077）：依赖编排替 ACP 节点起会话与页面挂载时的 `createSession` 共用节点锁，不再同一节点两个适配器进程。
  One adapter per session-page session (#1078, Closes #1077): dependency launches of ACP nodes share the node lock with `createSession`, so a node no longer gets two adapter processes.
- Windows 启动器的分隔符（#1080，Closes #1079）：`armadra-launch.exe` 按 C 运行库规则逐词解码找 `--`，cmd 里带引号的 `"--"` 也是分隔符，grok 的注入词不再跑进提示词；夜间 Windows 验收 `launcher.separator` 自加入起的失败就此修复。
  Windows launcher separator (#1080, Closes #1079): `armadra-launch.exe` decodes words with the C runtime rules to find `--`, so a quoted `"--"` in cmd is a separator too and grok's injected words no longer end up in the prompt; this fixes the nightly Windows acceptance `launcher.separator` failure present since it was added.
- 会话页收尾（#1072，Closes #1071）：会话页里改模型、权限档、标题经离屏写回；omp 扩展在会话板上隐藏画布动词；REST 保存连线时保留 `role`（#1065）。
  Session page follow-ups (#1072, Closes #1071): model, permission mode and title changes in the session page are written back off-canvas; the omp extension hides canvas verbs on the sessions board; REST edge saves keep `role` (#1065).

### 手机与平板

- 底部导航多一个「会话」入口（#1070），与画布控件互斥；会话页在窄屏下给切换按钮与底栏留出空间。没有原生 App 的改动。
  The bottom navigation gains a "Sessions" destination (#1070), mutually exclusive with the canvas controls; the session page leaves room for the toggle and the bottom bar on narrow screens. No native app changes.

### 随包 Agent

- `@armadra/agent` 0.25.0：与统一版本对齐，代理本身没有改动。
  `@armadra/agent` 0.25.0: aligned with the unified version, no changes in the agent.

### 部署说明

- 需要迁移：核心库升到 0074（新增 0074 `boards.kind`，向前自动执行）；云端协议（1.4）不变。
  Migration needed: the core database moves to 0074 (0074 adds `boards.kind` and runs forward automatically); the cloud protocol (1.4) is unchanged.
- 配套镜像 `ghcr.io/ama-link/armadra-cloud:0.25.0`、`ghcr.io/ama-link/armadra-relay:0.25.0` 与协议包 0.25.0 同号（cloud 侧没有面向用户的改动；控制台页面取自本版服务器壳镜像）；推送中继镜像 `ghcr.io/ama-link/armadra-push-relay:0.25.0` 与服务器壳镜像同号。发版顺序同 0.24.0：先打 Armadra `v0.25.0` 标签，服务器壳镜像推送完成后再打 armadra-cloud `v0.25.0`。
  Matching images `ghcr.io/ama-link/armadra-cloud:0.25.0` and `ghcr.io/ama-link/armadra-relay:0.25.0` share the number with protocol package 0.25.0 (no user-facing changes on the cloud side; console pages come from this version's server shell image); the push-relay image `ghcr.io/ama-link/armadra-push-relay:0.25.0` shares the number with the server shell image. Release order as in 0.24.0: tag Armadra `v0.25.0` first, then tag armadra-cloud `v0.25.0` once the server shell image has been pushed.

## 0.24.0（2026-11-25）

版本统一：Armadra、armadra-cloud、armadra-agent 同为 0.24.0。随包 `@armadra/agent` 0.24.0（ACP 客户端扩展请求 `onExtRequest`）与平台协议包 0.24.0（没有形状变化，云端协议仍是 1.4）；配套镜像 `armadra-cloud` / `armadra-relay` 0.24.0。本版以 Grok Build 与 Antigravity（agy）两个内置 Agent 的收尾为主：grok 会话文件状态源、时间线与成本、终端审批代答（缺省关）、计划审批管线，agy 终端时间线与画面门；另有 ACP 会话 `_meta`、blocked 否决的安全撤回、Agent 轮末释放驱动租约等修复。核心库迁移到 0073，核心 JSON API 协议升到 1.53（只增取值）。

Version aligned with armadra-cloud and armadra-agent (all three ship 0.24.0), with `@armadra/agent` 0.24.0 (ACP client extension requests, `onExtRequest`) and platform protocol 0.24.0 (no shape changes, the cloud protocol is still 1.4); matching images `armadra-cloud` / `armadra-relay` 0.24.0. The release mostly finishes the two built-in agents Grok Build and Antigravity (agy): grok session-file state source, timeline and cost, terminal approval answering (off by default) and the plan approval pipeline; agy terminal timeline and screen gates. It also brings ACP session `_meta`, a safe withdrawal of the blocked veto and an agent releasing its drive lease at turn end. The core database moves to 0073 and the core JSON API protocol moves to 1.53 (a value added only).

### 桌面 / 服务器

- grok 会话文件状态源、时间线、历史与成本（#1018、#1025、#1032，Refs #998、#1016、Closes #1024）：状态来自 grok 的会话文件（新增状态来源取值 `transcript`），时间线、历史与 token 成本接入，向导按节点置灰，补了接线用例与陈旧行清理。
  grok session-file state source, timeline, history and cost (#1018, #1025, #1032, Refs #998, #1016, Closes #1024): state comes from grok's session files (a new state source value `transcript`), the timeline, history and token cost are wired in, the wizard greys out per node, and wiring tests and stale-row cleanup are added.
- grok 终端审批代答（#1058、#1059，Closes #1027）：`parseGrokApprovalCard` 自底向上锚定、失败即安全；发键前三项核对，发完核对并带 `delivery`，从不重发；两道门（已验证版本清单与设置 `agents.grok.answerCards`，缺省关；节点须以 `--permission-mode` 启动）。头部常驻提示说明为何没有记录或键没生效；离线场景 19 用真 grok 1.0.92 加脚本化模型，允许、拒绝各 20 轮全部送达；已验证版本清单填入 1.0.92。
  grok terminal approval answering (#1058, #1059, Closes #1027): `parseGrokApprovalCard` anchors from the bottom and fails safe; three checks before sending keys, a check after with `delivery`, never a resend; two gates (a verified-version list and the setting `agents.grok.answerCards`, off by default; the node must be started with `--permission-mode`). A persistent header notice says why no record was made or a key did not take effect; offline scenario 19 runs real grok 1.0.92 with a scripted model, 20 allow and 20 deny turns all delivered; the verified list now holds 1.0.92.
- ACP 扩展请求与计划审批（#1038、#1043、#1044，Refs #1021、#998，Closes #1041）：以 `_` 开头的扩展请求进审批挂起表，接上 `@armadra/agent` 0.24.0 的 `onExtRequest`（grok 的 ACP 计划审批仍关闭）；计划审批卡收尾：清洗补全不可见字符与未终结的 OSC、`bodyChars` 按原文计数、结算后去掉正文、节点头部不再出一键允许 / 拒绝（改成「计划审批」按钮）。
  ACP extension requests and plan approval (#1038, #1043, #1044, Refs #1021, #998, Closes #1041): extension requests starting with `_` enter the pending-approval table and connect to `onExtRequest` of `@armadra/agent` 0.24.0 (grok's ACP plan stays off); plan approval card follow-ups: complete invisible-character cleaning and unterminated OSC handling, `bodyChars` counts the original text, the body is dropped on settle, and the node header no longer offers one-click allow / deny (a "Plan approval" button instead).
- ACP 会话 `_meta`（#1049，Closes #1035）：grok 的 `session/new|load|resume` 带 `_meta.rules`（画布说明），用隔离 `GROK_HOME` 加脚本化模型实测生效；agy 的 `_meta` 写好但未核实，不发。
  ACP session `_meta` (#1049, Closes #1035): grok's `session/new|load|resume` carry `_meta.rules` (the canvas instructions), verified with an isolated `GROK_HOME` and a scripted model; agy's `_meta` is written but unverified, so nothing is sent.
- ACP 会话取消收掉终端（#1048，Closes #1045）：`session/cancel` 时终止会话的终端，并摘除被撤回的 `terminal/wait_for_exit` 等待者。
  ACP cancel terminates terminals (#1048, Closes #1045): `session/cancel` terminates the session's terminals and drops withdrawn `terminal/wait_for_exit` waiters.
- agy 终端时间线与画面门（#1020、#1034、#1052、#1054，Refs #997、#1022、#1040，Closes #1036）：终端 agy 只到展示级（OSC 7501，不注入 hook）；按进程日志找会话并读转录，时间线可切到会话视图（Windows、远程节点与读不了日志时静默降级）；画面门登记提示符特征与工件审阅（全部未核实，等审靠 blocked 否决门）；agy 已验证版本下限 1.5.16。
  agy terminal timeline and screen gates (#1020, #1034, #1052, #1054, Refs #997, #1022, #1040, Closes #1036): a terminal agy stays display-only (OSC 7501, no hook injected); the session is found through the process log and its transcript is read, so the timeline can switch to the session view (silent degradation on Windows, remote nodes or unreadable logs); the screen gates register the prompt signature and artifact review (all unverified; waiting for review is held by the blocked veto); the verified agy floor is 1.5.16.
- blocked 否决的安全撤回（#1031、#1050，Closes #1026、#1039）：程序自报的 `blocked` 只在 CLI 自己的上报说 `idle` / `done` 且严格晚于它时撤回，只撤回、从不新增放行；`--unverified` 存进队列行，出队时带回，排队项不再以 `TARGET_STATE_UNVERIFIED` 结束；清扫核对 tracker，登记泄漏时放掉并叫醒出队泵。
  Safe withdrawal of the blocked veto (#1031, #1050, Closes #1026, #1039): a program-reported `blocked` is withdrawn only when the CLI's own report says `idle` / `done` and is strictly later, and it only withdraws, never adds a release; `--unverified` is stored on the queue row and comes back on dequeue, so queued items no longer end with `TARGET_STATE_UNVERIFIED`; the sweep checks the tracker and releases leaked registrations, waking the pump.
- Agent 轮末释放自己持有的终端驱动租约（#1033，Closes #1042，Refs #1011）：此前下一次投递要等两次 120 秒的租约；场景 18 的耗时从约 253 秒降到约 23 秒，等待上限收紧到 120 秒（#1046，Closes #1011）。
  An agent releases its own terminal drive lease at turn end (#1033, Closes #1042, Refs #1011): the next delivery used to wait for two 120 s lease timeouts; scenario 18 drops from about 253 s to about 23 s and its wait limit is tightened to 120 s (#1046, Closes #1011).
- 远程执行主机上 fork 工作副本关联 PR（#1030，Closes #1000）：除 `git.status` 的分支外再读 `git.branches`，按当前分支 upstream 的 remote 识别 head 仓库（fork）与分支名。
  PRs are linked for fork checkouts on remote hosts (#1030, Closes #1000): besides the `git.status` branch, `git.branches` is read, and the head repository (fork) and branch name come from the upstream remote of the current branch.
- 跳到节点与新建节点后相机偶发不居中（#1037，Closes #1028，Refs #1007）；两个偶发失败（goto-node 计时器、夜间模拟器崩溃）（#1029，Refs #1007、#1012）；serve.integration 在 Windows 上的启动上限放到 30 秒（#1051，Closes #1047）。
  The camera sometimes did not center after jump and reveal (#1037, Closes #1028, Refs #1007); two flakes (goto-node timer, nightly simulator crash) (#1029, Refs #1007, #1012); the serve.integration startup budget on Windows is 30 s (#1051, Closes #1047).

### 手机与平板

- 本版没有手机 App 的行为改动。注意：核心 JSON API 协议升到 1.53，`agent.status` 的 `stateSource` 多一个 `transcript`；旧页面（含已装在手机上的）的严格枚举解析不过这个值，手机端需同步升级到 0.24.0。
  No behaviour changes in the mobile app. Note: the core JSON API protocol moves to 1.53 and `stateSource` of `agent.status` gains `transcript`; older pages (including those already installed on phones) parse the strict enum and fail on this value, so update the mobile app to 0.24.0 together.

### 随包 Agent

- `@armadra/agent` 0.24.0：ACP 客户端扩展请求（`AcpClientOptions.onExtRequest(method, params, signal)`，方法名以 `_` 开头，如 grok 的 `_x.ai/exit_plan_mode`；没有回调时仍回 -32601）。
  `@armadra/agent` 0.24.0: ACP client extension requests (`AcpClientOptions.onExtRequest(method, params, signal)`, for methods starting with `_` such as grok's `_x.ai/exit_plan_mode`; without the callback they still answer -32601).

### 部署说明

- 需要迁移：核心库升到 0073（新增 0073，向前自动执行）；核心 JSON API 协议升到 1.53（只增取值），云端协议（1.4）不变。
  Migration needed: the core database moves to 0073 (0073 is new and runs forward automatically); the core JSON API protocol moves to 1.53 (a value added only) and the cloud protocol (1.4) is unchanged.
- 配套镜像 `ghcr.io/ama-link/armadra-cloud:0.24.0`、`ghcr.io/ama-link/armadra-relay:0.24.0` 与协议包 0.24.0 同号（cloud 侧没有面向用户的改动；控制台页面取自本版服务器壳镜像）；推送中继镜像 `ghcr.io/ama-link/armadra-push-relay:0.24.0` 与服务器壳镜像同号。发版顺序同 0.23.0：先打 Armadra `v0.24.0` 标签，服务器壳镜像推送完成后再打 armadra-cloud `v0.24.0`。
  Matching images `ghcr.io/ama-link/armadra-cloud:0.24.0` and `ghcr.io/ama-link/armadra-relay:0.24.0` share the number with protocol package 0.24.0 (no user-facing changes on the cloud side; console pages come from this version's server shell image); the push-relay image `ghcr.io/ama-link/armadra-push-relay:0.24.0` shares the number with the server shell image. Release order as in 0.23.0: tag Armadra `v0.24.0` first, then tag armadra-cloud `v0.24.0` once the server shell image has been pushed.

## 0.23.0（2026-11-24）

版本统一：Armadra、armadra-cloud、armadra-agent 同为 0.23.0。随包 `@armadra/agent` 0.23.0（模型档位、嵌套派发、工作流调度与 `/workflow`、ACP 会话 `_meta`）与平台协议包 0.23.0（没有形状变化，云端协议仍是 1.4）；配套镜像 `armadra-cloud` / `armadra-relay` 0.23.0。本版是功能版：项目级工作流 v2（共享约定、验证与退回、文件导入导出、托管 ama 起跑）、内置 Grok Build 与 Antigravity 两个 Agent、默认画板可删除，核心库迁移到 0072。核心 JSON API 协议仍是 1.52（只增路由与事件，没有改已有形状）。

Version aligned with armadra-cloud and armadra-agent (all three ship 0.23.0), with `@armadra/agent` 0.23.0 (model tiers, nested dispatch, workflow scheduler and `/workflow`, ACP session `_meta`) and platform protocol 0.23.0 (no shape changes, the cloud protocol is still 1.4); matching images `armadra-cloud` / `armadra-relay` 0.23.0. A feature release: project-level workflows v2 (shared contract, verification with send-back, file import/export, hosted ama runs), two new built-in agents (Grok Build and Antigravity), deletable default boards, and the core database moves to 0072. The core JSON API protocol is still 1.52 (routes and events added, no existing shape changed).

### 桌面 / 服务器

- 工作流草案 v2（#1004，Refs #996，第一批）：新增 `description`、`contract`（共享约定 `text` 与各角色的 `owns`）、角色 `tier`、collect 的 `verify`（命令与清单）和 `maxRetries`；`version` 只表示格式，v1 仍能读，写出一律是 2。模板带修订号，`PUT` 必须带 `baseVersion`，过期回 409 `template_version_stale`。共享约定与验证说明进收件箱；新动词 `workflow-verdict`（工具 `canvas_workflow_verdict`）由 collect 步骤的节点给出判定，有问题时退回点名的角色，下游已开始、次数用尽或未验证时升级成关卡由人答复。
  Workflow draft v2 (#1004, Refs #996, batch 1): adds `description`, `contract` (shared `text` and per-role `owns`), role `tier`, collect `verify` (commands and checklist) and `maxRetries`; `version` is the format only, v1 still reads and writes are always 2. Templates carry a revision, `PUT` requires `baseVersion` and a stale one answers 409 `template_version_stale`. Contract and verification notes go to the inbox; the new `workflow-verdict` verb (tool `canvas_workflow_verdict`) lets the collect step's node rule, sends the named roles back on problems, and escalates to a gate for a person when downstream has started, retries ran out or nothing was verified.
- 工作流文件导入导出与 owns 校验（#1013，Refs #996，第二批）：项目级 `.ama/workflows/<id>.md` 可导入为模板、从模板导出（本机与远端执行主机都可用，覆盖前确认并显示路径）；`contract.owns` 的 glob 语法与跨角色相交改用 ama 的纯函数校验；模板页签新增「导入」对话框与「导出到 .ama/workflows」菜单。随包 `@armadra/agent` 升到 0.23.0。
  Workflow file import/export and owns validation (#1013, Refs #996, batch 2): project `.ama/workflows/<id>.md` files import as templates and export from them (local and remote execution hosts, with a confirmation and the path before overwriting); `contract.owns` globs are checked with ama's pure functions for syntax and cross-role overlap; the templates tab gains an Import dialog and an "Export to .ama/workflows" menu. Bundled `@armadra/agent` moves to 0.23.0.
- 托管 ama 起跑项目级工作流与档位透传（#1019，Refs #996，第三批）：新动词 `workflow-run`（工具 `canvas_workflow_run`）由 core 读调用方工作空间的 `.ama/workflows` 文件，与真起跑同一套预检，通过后才写模板；托管 ama 把项目级工作流交给画布引擎起跑，用户级与配置级的出草案卡并拒绝，从不替人答关卡。`open-agent --tier` 与 runner 透传档位：ama 0.23.0 起落 `agent.tier`，claude 落别名模型，`--model` 同给时优先。迁移 0072（工作流 v2）。
  Hosted ama runs project workflows and passes tiers through (#1019, Refs #996, batch 3): the new `workflow-run` verb (tool `canvas_workflow_run`) has core read the caller workspace's `.ama/workflows` file and run the same precheck as a real start before touching templates; hosted ama hands project workflows to the canvas engine, while user- and config-level ones get a draft card and are rejected, and it never answers gates for a person. `open-agent --tier` and the runner pass the tier through: ama from 0.23.0 gets `agent.tier`, claude gets an alias model, `--model` wins. Migration 0072 (workflow v2).
- 内置 Grok Build（#1008，Refs #998）：第九个内置 Agent，注册表、启动（prompt 前隔 `--`，启动器新增放置位）、探测、画面门（目录信任与审批，首期只报等待、不代答）与 ACP 模式表，页面浅深两套 Agent 色；ACP 下限 1.0.92。
  Built-in Grok Build (#1008, Refs #998): registry, launch (a `--` before the prompt, with a new launcher placement), probing, screen gates (folder trust and approval; waiting only, no auto-answers for now) and the ACP mode table, plus light and dark agent colors; ACP floor 1.0.92.
- 内置 Antigravity（agy）（#1009，Refs #997）：注册表、`agy acp` 行（会话 id 即 ACP `sessionId`，可经 `session/load` 接回）、版本下限 1.5.15（`agy update` 指引）、品牌色与探针；集成状态为「无注入」。终端里的 agy 只显示状态，协作投递、派发与休眠续接在 ACP 下可用。
  Built-in Antigravity (agy) (#1009, Refs #997): registry, the `agy acp` row (the conversation id is the ACP `sessionId` and reattaches through `session/load`), version floor 1.5.15 (with an `agy update` hint), brand color and probes; the integration state is "no injection". In a terminal agy only shows status; collaboration delivery, dispatch and hibernation resume work under ACP.
- agy 历史列表（#1014，Refs #997）：会话索引新增 Antigravity 适配器，只读 `conversation_summaries.db`（复制后读，复制不了退到 `immutable`，读失败不清空索引），命令面板与侧栏搜索选中历史对话时开 ACP 节点接回；该来源没有记录内容，转录可用性答「不支持」。
  agy history list (#1014, Refs #997): the session index gains an Antigravity adapter that reads only `conversation_summaries.db` (copy first, falling back to `immutable`; a failed read never clears the index); picking a history conversation in the command palette or sidebar search opens an ACP node that reattaches it; the source carries no entries, so transcript availability reads "unsupported".
- 两个新 Agent 的共用前置（#1001、#1003，Refs #997、#998）：状态上报的判定与词汇表收敛到一处、core 内部上报入口、按节点判通道、状态读取槽；ACP 版本下限可以没有 npm 包；集成状态新增「无注入」形状；ACP 适配器行可带会话 `_meta`。
  Shared groundwork for the two new agents (#1001, #1003, Refs #997, #998): the report predicate and vocabulary in one place, an internal core report entry, per-node channel decisions and a state read slot; ACP version floors may carry no npm package; a "no injection" integration state; ACP adapter rows can carry a session `_meta`.
- 默认画板可删除（#1017，Closes #1015）：去掉「工作空间至少留一块画板」的限制，侧栏所有画板（含置顶组）都能删，删掉当前画板切到同一工作空间的下一块，没有就显示空状态与「新建画布」。
  Default boards can be deleted (#1017, Closes #1015): the "a workspace keeps at least one board" rule is gone; every board in the sidebar (pinned ones too) can be deleted, deleting the current board switches to the next one in the workspace, and with none left the canvas shows an empty state and "New board".

### 手机与平板

- 本版没有手机 App 的行为改动。注意：新增的内置 Agent id（`grok`、`agy`）对旧页面是未知值，旧版手机 App 的 Agent 列表会解析失败，手机端需同步升级到 0.23.0。
  No behaviour changes in the mobile app. Note: the new built-in agent ids (`grok`, `agy`) are unknown to old pages, so the Agent list of an older mobile app fails to parse; update the mobile app to 0.23.0 together.

### 随包 Agent

- `@armadra/agent` 0.23.0：模型档位（`models.tiers`、`ama --tier`、`task` 的 `tier`）、嵌套派发（`subagents.maxDepth`）、工作流调度器与 `/workflow`、`ama -p --workflow`、`workflow_save`、`alwaysAsk` 权限层、ACP 会话 `_meta`；ama 子任务的花费现在计入根会话的预算。
  `@armadra/agent` 0.23.0: model tiers (`models.tiers`, `ama --tier`, `task` `tier`), nested dispatch (`subagents.maxDepth`), the workflow scheduler and `/workflow`, `ama -p --workflow`, `workflow_save`, the `alwaysAsk` permission layer and ACP session `_meta`; ama sub-task spend now counts toward the root session's budget.

### 部署说明

- 需要迁移：核心库升到 0072（新增 0072，向前自动执行）；核心 JSON API 协议仍是 1.52，云端协议（1.4）不变。
  Migration needed: the core database moves to 0072 (0072 is new and runs forward automatically); the core JSON API protocol stays at 1.52 and the cloud protocol (1.4) is unchanged.
- 配套镜像 `ghcr.io/ama-link/armadra-cloud:0.23.0`、`ghcr.io/ama-link/armadra-relay:0.23.0` 与协议包 0.23.0 同号（cloud 侧没有面向用户的改动；控制台页面取自本版服务器壳镜像）；推送中继镜像 `ghcr.io/ama-link/armadra-push-relay:0.23.0` 与服务器壳镜像同号。发版顺序沿用 0.22.0：先打 Armadra `v0.23.0`，等服务器壳镜像推送成功后再打 armadra-cloud `v0.23.0`。
  Matching images `ghcr.io/ama-link/armadra-cloud:0.23.0` and `ghcr.io/ama-link/armadra-relay:0.23.0` share the number with protocol package 0.23.0 (no user-facing changes on the cloud side; console pages come from this version's server shell image); the push-relay image `ghcr.io/ama-link/armadra-push-relay:0.23.0` shares the number with the server shell image. Release order as in 0.22.0: tag Armadra `v0.23.0` first, then tag armadra-cloud `v0.23.0` once the server shell image has been pushed.

## 0.22.0（2026-11-24）

版本统一：Armadra、armadra-cloud、armadra-agent 同为 0.22.0。随包 `@armadra/agent` 0.22.0（`task_land`、worktree 任务继承未提交改动）与平台协议包 0.22.0（没有形状变化，云端协议仍是 1.4）；配套镜像 `armadra-cloud` / `armadra-relay` 0.22.0。本版是功能版：Agent 节点四栏交付状态（含等待子任务与汇总中），核心库迁移到 0071。核心 JSON API 协议仍是 1.52（只增路由与事件，没有改已有形状）。

Version aligned with armadra-cloud and armadra-agent (all three ship 0.22.0), with `@armadra/agent` 0.22.0 (`task_land`, worktree tasks inheriting uncommitted work) and platform protocol 0.22.0 (no shape changes, the cloud protocol is still 1.4); matching images `armadra-cloud` / `armadra-relay` 0.22.0. A feature release: four-lane delivery status for agent nodes (including waiting on children and collecting), with the core database moving to 0071. The core JSON API protocol stays at 1.52 (a new route and event only; no existing shapes change).

### 桌面 / 服务器

- Agent 节点四栏交付状态（#988，经 #990、#992、#993、#994、#999）：一个带 Agent 的终端节点在画板上处于「需要你 / 进行中 / 审查中 / 可合并」哪一栏、一句什么话，由 Agent 状态、工作项阶段与 PR 快照推出；画布右侧新增交付面板（手机竖排，已合并 / 已关闭默认收起，终态条目 24 小时内显示），节点头显示交付标记，命令面板有 `app.delivery`。后端：PR 快照（`PullSnapshot`，GitHub、GitLab、Gitea，#992）；节点按当前分支关联开着的 PR，只刷快照、不读讨论、不向终端投递（#993）；`deliveryStatus` 纯函数、路由 `GET /api/workspaces/{workspaceId}/boards/{boardId}/delivery` 与事件 `delivery.changed`（#994）。同一提交上「失败、重跑、再失败」的检查不再被吞。迁移 0068 `pull_snapshots`、0069 `node_pull_links`、0070 `agent_status.ended_by`；契约 §115–§118。
  Four-lane delivery status for agent nodes (#988, via #990, #992, #993, #994, #999): which lane (needs you / working / in review / ready to merge) and phrase an agent terminal node is in, derived from agent state, work-item stage and PR snapshots; a delivery panel on the right of the canvas (stacked on phones, merged / closed collapsed by default, ended rows shown for 24 hours), a delivery badge in node headers and `app.delivery` in the command palette. Backend: PR snapshots (`PullSnapshot` for GitHub, GitLab and Gitea, #992); a node is linked to the open PR of its current branch, only to refresh snapshots, with no discussion reads and nothing delivered to a terminal (#993); the pure `deliveryStatus`, the route `GET /api/workspaces/{workspaceId}/boards/{boardId}/delivery` and the `delivery.changed` event (#994). A check that fails, is re-run and fails again on the same commit is no longer swallowed. Migrations 0068 `pull_snapshots`, 0069 `node_pull_links`, 0070 `agent_status.ended_by`; contract §115–§117.
- 交付状态区分「等待子任务」与「汇总中」（#1002，Closes #995，Refs #988）：父节点派完子任务后停下来等结果，以前会落进「需要你」，现在留在「进行中」并带子任务计数（`n/m`）；子任务来自工作项、工作流任务与 `supervises` 连线，按此优先级去重；子任务里有需要人处理的会在父卡片上提示，计数可展开子节点列表、点击居中；`delivery.changed` 与路由带 `children`（可选字段，协议 minor 不变）。迁移 0071 `delivery_children`（`agent_status.done_at`）；契约 §118。
  Delivery status tells "waiting on children" from "collecting" (#1002, Closes #995, Refs #988): a parent that has dispatched children and idles for their results used to land in "Needs you"; it now stays in "Working" with a child count (`n/m`); children come from work items, workflow tasks and `supervises` edges, deduplicated in that order; a child that needs a person is flagged on the parent card, and the count expands into a child list that centers the node on click; `delivery.changed` and the route carry `children` (optional field, protocol minor unchanged). Migration 0071 `delivery_children` (`agent_status.done_at`); contract §118.
- 七个 CLI 的 Agent 状态信号补全（#990，Refs #988）：提问、拒绝、失败、中断不再显示成运行中或正常完成；回答问题后回合正常结束，Claude mod 接 `turn.complete`，Esc 与权限框选 No 都能收尾，Codex 订阅 `PermissionRequest` 与 `Interrupt`（只观察），Copilot 识别提问且模型报错后 120 秒无新上报判失败，OpenCode 处理提问与中断，Pi、OMP、ama 转发结束原因；契约 §114。
  Agent status signals completed on seven CLIs (#990, Refs #988): questions, denials, failures and interrupts no longer read as working or a clean finish; a turn ends normally once its question is answered, the Claude mod uses `turn.complete` so Esc and No at a permission prompt close the turn, Codex subscribes to `PermissionRequest` and `Interrupt` (observing only), Copilot recognizes questions and treats a model error followed by 120 s of silence as a failure, OpenCode handles questions and interrupts, and Pi, OMP and ama forward the stop reason; contract §114.
- macOS 安装窗口换成浅色环形轨道背景（#989，Closes #987）：7 个内置 Agent 的原生 Logo 排在轨道上，中间是拖到 Applications 的指引，窗口 660×440。
  The macOS install window gets a light orbit background (#989, Closes #987): the native logos of the seven built-in agents around a drag-to-Applications cue, in a 660×440 window.

### 修正

- ACP 工作目录不存在时起会话答 `acp_cwd_missing`（#986，Closes #984）：409 并附路径，页面写「工作目录不存在」；其余没拿到进程号的情况，消息带上原因，不再只报 cannot start。
  Starting an ACP session with a missing working directory answers `acp_cwd_missing` (#986, Closes #984): 409 with the path, and the page says the working directory does not exist; other spawn failures now say why instead of only "cannot start".

### 手机与平板

- 夜间 iOS 配对探针在配对票过期时重铸再配一轮（#982，Refs #955）。App 本身没有行为改动。
  The nightly iOS pairing probe re-mints and retries once when the pairing link has expired (#982, Refs #955). No behaviour change in the app itself.

### 构建与依赖

- 全仓 npm 依赖升级（#985，Closes #983）：pnpm 12.21.0、Electron 45.4.1、vitest 5、jsdom 31、motion 14、`@sentry/electron` 8 与 `@sentry/node` 11（崩溃上报显式全关 v11 新增的数据采集，信封里没有用户、IP、主机名）等；TypeScript 7 暂缓，保持 6.0.3（typescript-eslint 尚不支持）。
  Repository-wide npm dependency upgrade (#985, Closes #983): pnpm 12.21.0, Electron 45.4.1, vitest 5, jsdom 31, motion 14, `@sentry/electron` 8 and `@sentry/node` 11 (crash reporting turns off the new v11 data collection explicitly; envelopes carry no user, IP or server name) and more; TypeScript 7 is held at 6.0.3 until typescript-eslint supports it.
- CI 加速（#991，Refs armadra-workspace#98）：页面产物复用、并行静态检查、A 档端到端三分片、多架构容器去 QEMU。
  CI speed-up (#991, Refs armadra-workspace#98): reuse of the web build, parallel static checks, three A-tier e2e shards and QEMU-free multi-arch container builds.

### 随包 Agent

- `@armadra/agent` 0.22.0：新增 `task_land`（经权限管线把 worktree 任务的提交落到当前分支）与 `subagents.worktreeSetup`；worktree 任务从未提交改动的快照开始；`-p` 被拒提示修正。
  `@armadra/agent` 0.22.0: adds `task_land` (lands a worktree task's commits on the current branch through the permission pipeline) and `subagents.worktreeSetup`; worktree tasks start from a snapshot of uncommitted work; the `-p` denial hint is corrected.

### 部署说明

- 需要迁移：核心库升到 0071（新增 0068–0071，向前自动执行）；核心 JSON API 协议仍是 1.52，云端协议（1.4）不变。
  Migration needed: the core database moves to 0071 (0068 to 0071 are new and run forward automatically); the core JSON API protocol stays at 1.52 and the cloud protocol (1.4) is unchanged.
- 配套镜像 `ghcr.io/ama-link/armadra-cloud:0.22.0`、`ghcr.io/ama-link/armadra-relay:0.22.0` 与协议包 0.22.0 同号（cloud 侧没有面向用户的改动；控制台页面取自本版服务器壳镜像）；推送中继镜像 `ghcr.io/ama-link/armadra-push-relay:0.22.0` 与服务器壳镜像同号。发版顺序沿用 0.21.0：先打 Armadra `v0.22.0`，等服务器壳镜像推送成功后再打 armadra-cloud `v0.22.0`。
  Matching images `ghcr.io/ama-link/armadra-cloud:0.22.0` and `ghcr.io/ama-link/armadra-relay:0.22.0` share the number with protocol package 0.22.0 (no user-facing changes on the cloud side; console pages come from this version's server shell image); the push-relay image `ghcr.io/ama-link/armadra-push-relay:0.22.0` shares the number with the server shell image. Release order as in 0.21.0: tag Armadra `v0.22.0` first, then tag armadra-cloud `v0.22.0` once the server shell image has been pushed.

## 0.21.0（2026-11-19）

版本统一：Armadra、armadra-cloud、armadra-agent 同为 0.21.0。随包 `@armadra/agent` 0.21.0（没有功能改动）与平台协议包 0.21.0（没有形状变化，云端协议仍是 1.4）；配套镜像 `armadra-cloud` / `armadra-relay` 0.21.0。本版是功能版：Agent 零注入启动、节点预设名称、ACP 模型弹层、Git 日志排序。核心 JSON API 协议升到 1.52（只增字段）。

Version aligned with armadra-cloud and armadra-agent (all three ship 0.21.0), with `@armadra/agent` 0.21.0 (no functional change) and platform protocol 0.21.0 (no shape changes, the cloud protocol is still 1.4); matching images `armadra-cloud` / `armadra-relay` 0.21.0. A feature release: zero-injection agent launch, preset node names, the ACP model popover and Git log sort order. The core JSON API protocol moves to 1.52 (additive only).

### 桌面 / 服务器

- Agent 零注入启动模式（#978，Closes #975）：设置 → Agent 里每家一个开关（`agents.<id>.bareLaunch`），打开后启动器不设注入变量、不追加参数、不走 mod 的回退，凭据兑换照常；节点终端环境（本机与 SSH）加 `ARMADRA_BARE=1`，节点头显示「零注入」标记；审批入口与协作相关设置在该模式下停用并给出原因。开关关着时行为不变；`MOD_REVISION` 升到 4，旧启动器会被重写。
  Zero-injection agent launch (#978, Closes #975): a per-agent switch in Settings → Agent (`agents.<id>.bareLaunch`); when on, the launcher sets no injected variables, appends no arguments and skips the mod fallback, while credential exchange still runs; node terminal environments (local and SSH) get `ARMADRA_BARE=1` and the node header shows a "zero injection" mark; the approval entry and collaboration settings are disabled with a reason. Behaviour with the switch off is unchanged; `MOD_REVISION` goes to 4 so old launchers are rewritten.
- 节点预设名称与类型标记（#973，Closes #969）：新建终端与 Agent 节点取预设名（标题 `Atlas`，名字 `atlas`，用完后带编号），`open-terminal` / `open-agent` / team 不给标题时同样如此；终端节点头最左边加类型标记（Agent 用两字符，普通终端用图标）；没改过的预设名算占位，自动命名可以接管。
  Preset node names and type marks (#973, Closes #969): new terminal and agent nodes get preset names (title `Atlas`, name `atlas`, numbered once the pool runs out), and so do `open-terminal` / `open-agent` / team when no title is given; the terminal node header gets a type mark on its left (two characters for an agent, an icon for a plain terminal); untouched preset names count as placeholders that auto-titling may take over.
- ACP 模型按钮弹层（#971，Closes #970）：操作行只留一个模型按钮，模型、思考强度、其余配置项、速度与权限模式都收进它的弹层，支持搜索与 `⌘1`…`⌘9` 快捷键。
  ACP model popover (#971, Closes #970): the action row keeps one model button; model, reasoning level, other options, speed and permission mode move into its popover, with search and `Ctrl/⌘ 1`…`9` shortcuts.
- Git 日志排序（#979，Closes #976）：日志筛选栏加「排序」下拉（时间优先 / 拓扑优先），偏好随本地保存；请求加可选 `order`（缺省 `date`，`topo` 走 `--topo-order`），游标绑定排序，已有游标不失效；协议 1.52，只增字段。
  Git log sort order (#979, Closes #976): the log filter bar gets a Sort dropdown (date first / topology first) saved locally; the request takes an optional `order` (`date` by default, `topo` uses `--topo-order`), cursors are bound to a non-default order and existing cursors stay valid; protocol 1.52, additive only.

### 修正

- 浏览器开发模式下代码托管面板可用（#980，Closes #977）：回环主人模式下 core 对回环来源回 `allow-credentials`，hello 报 `identity.loopback-owner.v1`，页面据此免会话，Vite 开发代理给没有 Origin 的同源请求补来源；桌面壳、服务器壳与 SaaS 路径的应答不变。
  The code-hosting panel works in browser dev mode (#980, Closes #977): in loopback-owner mode the core answers `allow-credentials` for loopback origins and hello advertises `identity.loopback-owner.v1`, so the page skips the session; the Vite dev proxy fills in the origin for same-origin requests without one; desktop shell, server shell and SaaS replies are unchanged.

### 手机与平板

- 夜间 iOS 构建与探针更稳（#974，Refs #955）：构建前单独解析 Swift 包依赖并最多重试三次；OAuth 深链之后先等 App 回到前台再按文本查分区名。App 本身没有行为改动。
  A steadier nightly iOS build and probe (#974, Refs #955): Swift packages are resolved in their own step with up to three retries; after the OAuth deep link the probe waits for the app to be foreground before querying by text. No behaviour change in the app itself.

### 随包 Agent

- `@armadra/agent` 0.21.0：没有功能改动，与统一版本对齐。
  `@armadra/agent` 0.21.0: no functional change, aligned with the unified version.

### 部署说明

- 无需迁移：没有新的数据库迁移，核心库仍是 0067；核心 JSON API 协议 1.52（只增字段，旧客户端照常），云端协议（1.4）不变。
  Nothing to migrate: no new database migrations (the core database stays at 0067); the core JSON API protocol is 1.52 (additive only, older clients keep working) and the cloud protocol (1.4) is unchanged.
- 配套镜像 `ghcr.io/ama-link/armadra-cloud:0.21.0`、`ghcr.io/ama-link/armadra-relay:0.21.0` 与协议包 0.21.0 同号（cloud 侧没有面向用户的改动；控制台页面取自本版服务器壳镜像）；推送中继镜像 `ghcr.io/ama-link/armadra-push-relay:0.21.0` 与服务器壳镜像同号。发版顺序沿用 0.20.0：先打 Armadra `v0.21.0`，等服务器壳镜像推送成功后再打 armadra-cloud `v0.21.0`。
  Matching images `ghcr.io/ama-link/armadra-cloud:0.21.0` and `ghcr.io/ama-link/armadra-relay:0.21.0` share the number with protocol package 0.21.0 (no user-facing changes on the cloud side; console pages come from this version's server shell image); the push-relay image `ghcr.io/ama-link/armadra-push-relay:0.21.0` shares the number with the server shell image. Release order as in 0.20.0: tag Armadra `v0.21.0` first, then tag armadra-cloud `v0.21.0` once the server shell image has been pushed.

## 0.20.0（2026-11-17）

版本统一：Armadra、armadra-cloud、armadra-agent 同为 0.20.0。随包 `@armadra/agent` 0.20.0（没有功能改动）与平台协议包 0.20.0（没有形状变化，协议仍是 1.4）；配套镜像 `armadra-cloud` / `armadra-relay` 0.20.0。本版是功能版：自研画板引擎 `@armadra/board` 完成性能收尾并成为唯一画布，`@xyflow/react` 移除。

Version aligned with armadra-cloud and armadra-agent (all three ship 0.20.0), with `@armadra/agent` 0.20.0 (no functional change) and platform protocol 0.20.0 (no shape changes, still protocol 1.4); matching images `armadra-cloud` / `armadra-relay` 0.20.0. A feature release: the in-house board engine `@armadra/board` finishes its performance pass and becomes the only canvas, and `@xyflow/react` is removed.

### 画布与白板

- 画板引擎性能收尾（B6，#967）：与旧引擎在同一提交上做对比基准，54 项指标都不比旧引擎差；平移主线程耗时降 60%，拖动降 90%，墨迹下平移降 63%；画布层离屏缓存；会话状态变化时减少重渲染；缩放手柄只在单选时出现。
  Board engine performance pass (B6, #967): a same-commit benchmark against the old engine shows all 54 metrics no worse; main-thread time drops 60% for panning, 90% for dragging and 63% for panning over ink; offscreen canvas-layer cache; fewer re-renders on session status changes; resize handles appear only on a single selection.
- 新引擎成为唯一画布（B6b，#968，Closes #952）：`canvas.engine` 开关取消，`@xyflow/react` 移除；首屏 JS 由 837 KB 降到 693 KB，CSS 由 251 KB 降到 218 KB。
  The new engine is the only canvas (B6b, #968, Closes #952): the `canvas.engine` switch is gone and `@xyflow/react` is removed; first-screen JS drops from 837 KB to 693 KB and CSS from 251 KB to 218 KB.

### 修正

- 画布样式表改由应用入口引入（#968）。
  The canvas stylesheet is now imported from the app entry (#968).
- iOS 上手指拖动节点：指针捕获交接不再取消拖动（#968）。
  Dragging nodes with a finger on iOS: the pointer-capture handoff no longer cancels the drag (#968).
- 触屏按压按接触点命中，较小的缩放手柄也能点到（#968）。
  Touch presses resolve by contact point, so small resize handles are reachable (#968).
- 触屏长按不再弹出系统放大镜 / 菜单（#968）。
  A touch long-press no longer shows the system callout (#968).
- Dock 的缩放百分比在连续缩放时不再闪烁或卡顿（#968）。
  The Dock zoom percentage no longer flickers or stutters during continuous zoom (#968).

### 随包 Agent

- `@armadra/agent` 0.20.0：没有功能改动，与统一版本对齐。
  `@armadra/agent` 0.20.0: no functional change, aligned with the unified version.

### 部署说明

- 无需迁移：旧的 `armadra.canvas.engine` localStorage 键会被直接忽略。没有新的数据库迁移，核心库仍是 0067；核心 JSON API 协议与云端协议（1.4）不变。
  Nothing to migrate: the old `armadra.canvas.engine` localStorage key is simply ignored. No new database migrations (the core database stays at 0067); the core JSON API protocol and the cloud protocol (1.4) are unchanged.
- 配套镜像 `ghcr.io/ama-link/armadra-cloud:0.20.0`、`ghcr.io/ama-link/armadra-relay:0.20.0` 与协议包 0.20.0 同号（cloud 侧没有面向用户的改动；控制台页面取自本版服务器壳镜像）；推送中继镜像 `ghcr.io/ama-link/armadra-push-relay:0.20.0` 与服务器壳镜像同号。发版顺序沿用 0.19.0：先打 Armadra `v0.20.0`，等服务器壳镜像推送成功后再打 armadra-cloud `v0.20.0`。
  Matching images `ghcr.io/ama-link/armadra-cloud:0.20.0` and `ghcr.io/ama-link/armadra-relay:0.20.0` share the number with protocol package 0.20.0 (no user-facing changes on the cloud side; console pages come from this version's server shell image); the push-relay image `ghcr.io/ama-link/armadra-push-relay:0.20.0` shares the number with the server shell image. Release order as in 0.19.0: tag Armadra `v0.20.0` first, then tag armadra-cloud `v0.20.0` once the server shell image has been pushed.

## 0.19.0（2026-11-16）

版本统一：Armadra、armadra-cloud、armadra-agent 同为 0.19.0。随包 `@armadra/agent` 0.19.0 与平台协议包 0.19.0（没有形状变化，协议仍是 1.4）；配套镜像 `armadra-cloud` / `armadra-relay` 0.19.0。本版是功能版：自研画板引擎 `@armadra/board`（#952，B0–B5）进入应用，放在 `canvas.engine` 开关后面，缺省仍是现有引擎；白板序列化对两种引擎都切到 v3；随包的 ama 增加本地扩展。

Version aligned with armadra-cloud and armadra-agent (all three ship 0.19.0), with `@armadra/agent` 0.19.0 and platform protocol 0.19.0 (no shape changes, still protocol 1.4); matching images `armadra-cloud` / `armadra-relay` 0.19.0. A feature release: the in-house board engine `@armadra/board` (#952, B0–B5) lands behind the `canvas.engine` flag with the current engine still the default; whiteboard serialization switches to v3 for both engines; the bundled ama gains local extensions.

### 画布与白板

- 自研画板引擎（#952）：`packages/board` 分 `core` / `dom` / `react` 三层，带边界检查与行数预算（#957）；core 含几何与相机、场景与撤销、白板 v3 编解码与连线路由，web 的连线路由缩成适配层（#958）；dom 层含相机、原生指针输入与手势、分层渲染、缩略图、栅格导出与 `createBoard` 门面，展示页「画布」分区有独立演示（#959）；接入应用的 react 绑定与适配器，节点、分组与视口（#963）；连线、引用边、叠加层、协作光标与跟随，画布外不再依赖 React Flow（#964）；五种白板对象与绘图工具、文字就地编辑，PNG 导出走引擎绘制（#965）。新引擎缺省关闭、设置页不露出，`localStorage["armadra.canvas.engine"]="next"` 打开；触屏长按菜单与手机真机留给 B6。
  In-house board engine (#952): `packages/board` in three layers (`core` / `dom` / `react`) with boundary checks and a line budget (#957); core has geometry and camera, scene and undo, the whiteboard v3 codec and edge routing, with web's edge router reduced to an adapter (#958); the dom layer has the camera, native pointer input and gestures, layered rendering, minimap, raster export and the `createBoard` facade, with a standalone demo in the showcase "Canvas" section (#959); React bindings and the adapter that bring nodes, groups and the viewport into the app (#963); edges, reference edges, overlays, collaborative cursors and follow, with nothing outside the canvas depending on React Flow (#964); five whiteboard object kinds, drawing tools and in-place text editing, with PNG export rendered by the engine (#965). The new engine is off by default and not shown in Settings; `localStorage["armadra.canvas.engine"]="next"` turns it on. The touch long-press menu and real-device mobile checks are left for B6.
- 白板序列化切到 v3（两种引擎都用）：短键、墨迹点集量化差分压缩、12 位 id，300 条墨迹的样本从约 581 KB 降到约 58 KB；剪贴板载荷同为 v3。实时板格式号升到 3，格式不一致的客户端退出实时并提示（#964、#965）。
  Whiteboard serialization switches to v3 (used by both engines): short keys, quantized delta-compressed ink points and 12-character ids; a 300-stroke sample drops from about 581 KB to about 58 KB, and clipboard payloads use v3 too. The realtime board format becomes 3, and a client with a different format leaves realtime with a notice (#964, #965).

### 修正

- 桌面壳主进程的 stdout / stderr 管道断开时不再弹出未捕获的 EPIPE 异常（#962，Closes #961）。
  The desktop main process no longer shows an uncaught EPIPE error when its stdout / stderr pipe goes away (#962, Closes #961).

### 随包 Agent

- `@armadra/agent` 0.19.0：本地扩展，`<配置目录>/extensions/` 下的单文件与目录扩展按 sha256 信任，可注册工具、斜杠命令（`api.commands.register`，宿主 API 1.4）与子代理 runner；激活失败整体回滚，`-p` 与 ACP 也能派发扩展命令。
  `@armadra/agent` 0.19.0: local extensions; single-file and directory extensions under `<configDir>/extensions/` are trusted by sha256 and can register tools, slash commands (`api.commands.register`, host API 1.4) and sub-agent runners; failed activations roll back completely, and `-p` and ACP dispatch extension commands too.

### 部署说明

- **v2 白板按空白板打开，不迁移**：升级后旧的白板内容（画笔、形状、文字、图片、直线）不再显示，在新版里编辑保存会覆盖旧内容；节点与连线不受影响。实时板上 0.19.0 与旧版客户端不再同连。
  **v2 whiteboards open as empty boards, with no migration**: after upgrading, existing whiteboard content (ink, shapes, text, images, lines) is no longer shown, and editing and saving in the new version overwrites it; nodes and edges are unaffected. 0.19.0 and older clients no longer share a realtime board.
- 没有新的数据库迁移，核心库仍是 0067；契约 §16.1 补白板 v3 外壳说明（core 仍把白板条目当不透明字节），核心 JSON API 协议不变。云端协议仍是 1.4。
- 配套镜像 `ghcr.io/ama-link/armadra-cloud:0.19.0`、`ghcr.io/ama-link/armadra-relay:0.19.0` 与协议包 0.19.0 同号（cloud 侧只有推送前检查钩子与测试修正，没有新迁移；控制台页面取自本版服务器壳镜像）；推送中继镜像 `ghcr.io/ama-link/armadra-push-relay:0.19.0` 与服务器壳镜像同号。发版顺序沿用 0.18.0：先打 Armadra `v0.19.0`，等服务器壳镜像推送成功后再打 armadra-cloud `v0.19.0`。
- 开发侧：推送前本地把关（`.githooks/pre-push`，按推送改动跑对应检查，`git push --no-verify` 或 `ARMADRA_SKIP_PREPUSH=1` 跳过）与 `pnpm portability:check`（#954，Closes #953）；画布压力探针修复选择器并支持不封顶基准与对比（#960，Closes #956）。

## 0.18.0（2026-11-15）

版本统一：Armadra、armadra-cloud、armadra-agent 同为 0.18.0。随包 `@armadra/agent` 0.18.0 与平台协议包 0.18.0（没有形状变化，协议仍是 1.4）；配套镜像 `armadra-cloud` / `armadra-relay` 0.18.0。本版是功能版：新的 Git 工作台（提交图、历史视图与画布 Git 节点）、代码托管全自动识别与列表搜索，以及画布上的代码托管节点；随包的 ama 增加参数宽松强转、Anthropic 消息线程与 QuickJS 引擎的代码模式。

Version aligned with armadra-cloud and armadra-agent (all three ship 0.18.0), with `@armadra/agent` 0.18.0 and platform protocol 0.18.0 (no shape changes, still protocol 1.4); matching images `armadra-cloud` / `armadra-relay` 0.18.0. A feature release: a new Git workbench (commit graph, history view and a canvas Git node), automatic code-hosting detection with list search, and code-hosting nodes on the canvas; the bundled ama gains lenient argument coercion, Anthropic message threads and a QuickJS-based code mode.

### Git 历史与 Git 工作台

- Git 历史（#927）：按第一父折叠已合并分支的提交，主线用仓库色，仓库按钮筛选（#928）；去掉「日志 / 提交」页签，未提交的变更即提交台，详情带全高代码差异（统一 / 并排），链接 worktree 默认不进时间线（#929）；日志带 `Co-authored-by` 协作者、GitHub 头像代理与「全部 / 我的 / Agent 协作」突出显示（#930）；画布新增 `git` 节点，与侧边栏 Git 窗口一键互切，Agent 节点菜单加「Git：未提交的变更」（#931）；叠加分支依次合并时折叠不再认领错合并（#933，Closes #932）。
  Git history (#927): merged branch commits collapse onto the first parent with repository-coloured mainlines and repository filter buttons (#928); the Log / Commit tabs are gone, the uncommitted row is the commit composer and details get a full-height code diff (unified / side-by-side), linked worktrees stay out of the timeline by default (#929); the log carries `Co-authored-by` collaborators, a GitHub avatar proxy and All / Mine / With agents emphasis (#930); a new `git` canvas node switches with the side panel in one click and Agent node menus gain "Git: uncommitted changes" (#931); stacked branches merged in turn no longer credit commits to the wrong merge when collapsing (#933, Closes #932).
- Git 工作台（#935）：仓库标识列、一行筛选栏与显示设置、画布右键「添加 → Git 历史」（#936）；「日志 / 本地更改」两页、竖向工具栏、右栏上下分栏与对话框里的 Diff 查看器（#940）；两提交比较、文件路径搜索、完整提交信息与提交者（#941，core 的 `commitDetail` 加正文与提交者）。
  Git workbench (#935): a repository column, a one-line filter bar with display settings and a canvas "Add → Git history" entry (#936); Log / Local changes pages, a vertical tool rail, a split right pane and a dialog diff viewer (#940); two-commit comparison, file path search and full commit message and committer (#941, core `commitDetail` gains the body and committer).
- 提交图逐行布线：每条边在每一行都有车道、汇入与左移、长边截成箭头，车道色改为主题 token；头像在 core 落盘缓存七天、离线回落旧图（#943，Refs #942）。
  Row-by-row routed commit graph: a lane per edge on every row with converging and left-shifting lanes, long edges cut into arrows, theme lane tokens; avatars are cached on disk by core for seven days and fall back to the stale image offline (#943, Refs #942).
- Git：提交详情里超过读取上限的单文件补丁截断显示，不再报 500；改名的文件按改名显示，不再显示为整文件新增（#951，Closes #950）。
  Git: in commit details, a single-file patch beyond the read budget is shown truncated instead of failing with 500, and renamed files are shown as renames rather than whole-file additions (#951, Closes #950).

### 代码托管

- 全自动识别（#922）：打开工作空间即认出托管仓库与平台，支持 SSH 别名与多个 remote（#924）；复用本机的 `gh` / `glab` / `tea` / `git credential` 登录，不用再填令牌，桌面壳缺省开、服务器壳缺省关（`ARMADRA_FORGE_REUSE_LOGINS=1` 才开）（#926）；面板自动识别仓库、令牌，设置页列出已识别的主机（#925）；Issue / PR 详情与画布徽标悬浮卡（#923）。
  Automatic detection (#922): opening a workspace identifies its hosting repository and platform, including SSH aliases and several remotes (#924); local `gh` / `glab` / `tea` / `git credential` logins are reused so no token has to be entered, on by default in the desktop shell and off in the server shell (`ARMADRA_FORGE_REUSE_LOGINS=1` turns it on) (#926); the panel detects the repository and token and Settings lists detected hosts (#925); Issue / PR details and a hover card on canvas badges (#923).
- 列表搜索与筛选（#934）：Issue / PR 列表支持限定词搜索、筛选、排序、页码与开启 / 已关闭计数，PR 行带 CI、审查结论与评论数，PR 概览带审查者、指派与合并状态卡；GitHub、Gitea、GitLab 三个平台各自实现（#937、#938）。
  List search and filters (#934): Issue / PR lists support qualifier search, filters, sorting, page numbers and open / closed counts, PR rows carry CI, review decision and comment counts, and the PR overview shows reviewers, assignees and a merge-status card; implemented per platform for GitHub, Gitea and GitLab (#937, #938).
- 画布：右键新建「代码托管」节点（列表 / 看板），列表行与详情可「加到画板」成单条卡片；节点只存仓库、标签页、搜索串或编号，不存令牌与远端数据（#939）。
  Canvas: the context menu creates a code-hosting node (list / board) and rows or details can be added as single cards; nodes persist only the repository, tab, query or number, never tokens or remote data (#939).
- 远程执行主机：代码托管面板能识别远程执行主机上工作空间的仓库（经执行主机读取 remote，令牌与 API 请求仍在本机）；内网主机不可达时不再卡住面板，平台探测并行进行，最多等待 4 秒（#948，Closes #947）。
  Remote execution hosts: the code-hosting panel detects repositories for workspaces on remote execution hosts (remotes are read on the host; tokens and API calls stay local), and an unreachable intranet host no longer stalls the panel: platform probes run in parallel and wait at most 4 seconds (#948, Closes #947).
- 登录与识别修正：PR / Issue 后台轮询、PR 绑定与来源配置先预热再认平台，只用 `gh` 等本机登录的仓库不会在缓存过期后报未配置；本机登录按归一后的主机名查找，`ssh.github.com:443`、`www.github.com`、`altssh.gitlab.com` 的 remote 也能用上主站登录；外部命令补上 Homebrew 等 PATH 目录，从 Dock 启动也找得到 `gh` / `glab`；搜索串上限统一为 512（#951，Closes #950）。
  Login and detection fixes: background PR / issue polling, PR binding and source configuration warm up before detecting the forge, so repositories relying only on local logins such as `gh` no longer report "not configured" after the cache expires; local logins are looked up by normalized host name, so `ssh.github.com:443`, `www.github.com` and `altssh.gitlab.com` remotes use the main site's login; external commands add Homebrew and similar PATH directories so `gh` / `glab` are found from a Dock launch; the search query limit is unified at 512 (#951, Closes #950).

### 随包 Agent

- `@armadra/agent` 0.18.0：模型参数宽松强转；Anthropic 消息线程，线程请求被拒后重发去掉 beta 头并按端点关闭，fork 各用自己的线程键；代码模式的名额、`searchTools`、图片校验与被杀恢复；QuickJS 引擎（没有系统沙箱的平台上代码模式缺省开），递归可捕获，强转参数可见。
  `@armadra/agent` 0.18.0: lenient coercion of model arguments; Anthropic message threads, a rejected thread request is resent without the beta header and switched off per endpoint, forks use their own thread keys; code mode slots, `searchTools`, image validation and recovery after being killed; a QuickJS engine (code mode is on by default on platforms without an OS sandbox) with catchable recursion and visible coerced arguments.

### 部署说明

- 新增两条数据库迁移：`0066_forge_workspace_remote`（按工作空间记选中的 remote）与 `0067_forge_reuse_local_logins`（复用本机登录开关），升级时自动执行；核心库最新为 0067。契约新增 §111（代码托管自动识别）与 §112（代码托管列表搜索），§40.2 补 `commitDetail` 字段；核心 JSON API 协议到 1.57，新字段与新路由都是加法。云端协议仍是 1.4。
- 新增画布节点类型 `git`、`forge`、`forgeItem`（只记仓库坐标、标签页、搜索串或编号，不存提交、差异、令牌与远端数据）。
- 配套镜像 `ghcr.io/ama-link/armadra-cloud:0.18.0`、`ghcr.io/ama-link/armadra-relay:0.18.0` 与协议包 0.18.0 同号（cloud 侧只有 `protocol:pack` 按版本核对的脚本修复，没有新迁移；控制台页面取自本版服务器壳镜像）；推送中继镜像 `ghcr.io/ama-link/armadra-push-relay:0.18.0` 与服务器壳镜像同号。发版顺序沿用 0.17.3：先打 Armadra `v0.18.0`，再打 armadra-cloud `v0.18.0`。

## 0.17.3（2026-11-13）

版本统一：Armadra、armadra-cloud、armadra-agent 同为 0.17.3。随包 `@armadra/agent` 0.17.3（没有改动，只对齐版本）与平台协议包 0.17.3（没有形状变化，协议仍是 1.4）；配套镜像 `armadra-cloud` / `armadra-relay` 0.17.3。本版是修复版：控制面连接不再按主机版本猜版本门，`source_access_denied` 只表示访问被收回；开发依赖 `minimatch` 换成已修复版本。

Version aligned with armadra-cloud and armadra-agent (all three ship 0.17.3), with `@armadra/agent` 0.17.3 (no changes, version alignment only) and platform protocol 0.17.3 (no shape changes, still protocol 1.4); matching images `armadra-cloud` / `armadra-relay` 0.17.3. A bugfix release: control-plane connections no longer guess a version gate from the host version, and `source_access_denied` only means access was revoked; the development dependency `minimatch` moves to a fixed version.

### 桌面 / 服务器

- 删掉 0.11 之前控制面的版本门兜底：断言答 `source_access_denied` 就是访问被收回，不再去查目录、按主机版本猜是不是版本过旧；版本过旧只认 `source_core_outdated`；契约 §88.2 与共享包注释同步（#917，Closes #916）。
  Removed the pre-0.11 control-plane version-gate fallback: when the assertion answers `source_access_denied` access was revoked, with no directory lookup to guess an outdated version from the host version; an outdated version is recognised only by `source_core_outdated`; contract §88.2 and the shared-package comments follow (#917, Closes #916).
- 依赖：`minimatch` 9 / 10 用 override 换成 11.0.4，修 GHSA-g3hv-75wg-m249（只在 lint 开发链，不进发布产物；#919，Closes #918）。
  Dependencies: `minimatch` 9 / 10 is overridden to 11.0.4 to fix GHSA-g3hv-75wg-m249 (only in the lint development chain, not in release artifacts; #919, Closes #918).

### 开发流程

- 忽略 `cap sync` 生成的手机壳配置文件；用户待办清单勾掉已办完的项（#915，Closes #914）。
  `cap sync` generated mobile-shell config files are now ignored; finished items are ticked off in the user action checklist (#915, Closes #914).

### 部署说明

- 没有新的数据库迁移，契约没有新节。
- 配套镜像 `ghcr.io/ama-link/armadra-cloud:0.17.3`、`ghcr.io/ama-link/armadra-relay:0.17.3` 与协议包 0.17.3 同号（cloud 侧只有开发依赖改动；控制台页面取自本版服务器壳镜像）；推送中继镜像 `ghcr.io/ama-link/armadra-push-relay:0.17.3` 与服务器壳镜像同号。发版顺序沿用 0.17.2：先打 Armadra `v0.17.3`，再打 armadra-cloud `v0.17.3`。

## 0.17.2（2026-11-12）

版本统一：Armadra、armadra-cloud、armadra-agent 同为 0.17.2。随包 `@armadra/agent` 0.17.2（没有改动，只对齐版本）与平台协议包 0.17.2（没有形状变化，协议仍是 1.4）；配套镜像 `armadra-cloud` / `armadra-relay` 0.17.2。本版是修复版：更新的下载、检查与重启不再并发两路，ACP 会话时间线改成条目卡片版式，桌面壳重启 core 后页面不再指向旧端口。

Version aligned with armadra-cloud and armadra-agent (all three ship 0.17.2), with `@armadra/agent` 0.17.2 (no changes, version alignment only) and platform protocol 0.17.2 (no shape changes, still protocol 1.4); matching images `armadra-cloud` / `armadra-relay` 0.17.2. A bugfix release: update download, check and restart no longer run twice at once, the ACP session timeline uses an item-card layout, and after the desktop shell restarts its core the page no longer points at a stale port.

### 桌面 / 服务器

- 桌面版更新：下载、检查、重启进行中再点一次不再并发第二路；点下载后页面立即进入「正在下载」，按钮消失，进度不再被丢弃；页面进度节流到每 100ms 一条（#893，Closes #892）。
  Desktop updates: clicking download, check or restart again while one is running no longer starts a second one; after clicking download the page switches to "Downloading" right away, the button goes away and progress is no longer dropped; progress to the page is throttled to one message per 100 ms (#893, Closes #892).
- ACP 会话时间线换成条目卡片版式：工具、命令、思考与活动组是带边框的条目，所有条目共用一条左缘，宽度跟着节点走，不再限制最大宽度；命令条目写出完整命令行、退出码与耗时（运行中实时计时），运行中自动展开跟随输出、结束收起，没有输出时写「无输出」；Agent 自己跑的命令（如 Codex）在 `_meta` 里报的输出与退出码也并进时间线，展开后不再是空块（#909，Closes #908）。
  The ACP session timeline uses an item-card layout: tools, commands, thinking and activity groups are bordered items sharing one left edge, and width follows the node with no maximum; command items show the full command line, exit code and duration (live while running), expand to follow output while running and collapse when done, and say "No output" when there was none; output and exit codes an agent reports in `_meta` for commands it runs itself (such as Codex) now reach the timeline, so those commands no longer expand to an empty block (#909, Closes #908).
- 桌面壳只认自己起的 core 写下的 `endpoints.json` 记录：core 崩溃重启后，页面不再读到上一个 core 的旧端口或缺省端口而所有请求失败（#912，Closes #911）。
  The desktop shell only accepts the `endpoints.json` record written by the core it started: after the core crashes and restarts, the page no longer picks up the previous core's stale port or the fallback port and fails every request (#912, Closes #911).
- Windows 打包验收的代答探针按实测修正（ConPTY 自己应答 DA1 与 DSR 5n，结果里写明宿主路径未走到），终端 manager 与探针主文件拆分，行为不变；夜间 Android 插桩补模拟器崩溃的诊断（#910，Closes #573；#912，Refs #485）。
  The Windows packaged-acceptance host-reply probe is corrected from measurements (ConPTY answers DA1 and DSR 5n itself, and the result says the host path was not exercised); the terminal manager and the probe's main file are split without behaviour changes; the nightly Android instrumentation gains diagnostics for emulator crashes (#910, Closes #573; #912, Refs #485).

### 部署说明

- 没有新的数据库迁移，契约没有新节。
- 配套镜像 `ghcr.io/ama-link/armadra-cloud:0.17.2`、`ghcr.io/ama-link/armadra-relay:0.17.2` 与协议包 0.17.2 同号（cloud 侧没有代码改动；控制台页面取自本版服务器壳镜像）；推送中继镜像 `ghcr.io/ama-link/armadra-push-relay:0.17.2` 与服务器壳镜像同号。发版顺序沿用 0.17.1：先打 Armadra `v0.17.2`，再打 armadra-cloud `v0.17.2`。

## 0.17.1（2026-11-10）

版本统一：Armadra、armadra-cloud、armadra-agent 同为 0.17.1。随包 `@armadra/agent` 0.17.1（没有改动，只对齐版本）与平台协议包 0.17.1（没有形状变化，协议仍是 1.4）；配套镜像 `armadra-cloud` / `armadra-relay` 0.17.1。本版是修复版：远程电脑上可以新建项目与画布，缩略图不再画出切走画布留下的浏览器节点。

Version aligned with armadra-cloud and armadra-agent (all three ship 0.17.1), with `@armadra/agent` 0.17.1 (no changes, version alignment only) and platform protocol 0.17.1 (no shape changes, still protocol 1.4); matching images `armadra-cloud` / `armadra-relay` 0.17.1. A bugfix release: projects and boards can be created on a remote computer, and the minimap no longer draws browser nodes left over from a board you switched away from.

### 桌面 / 服务器

- 远程电脑上可新建项目与画布：侧栏「我的其他电脑」里在线的每一段段头都有添加项目入口，本机组的入口在打开远程工作空间后也不再消失；添加项目对话框发往指定的那台电脑（缺省目录、账号与查询缓存按电脑区分，远程目标不给本机文件夹选择器），建好即以那台电脑打开，之后「新建画布」也建在那台上（#904，Closes #903）。
  Projects and boards can be created on a remote computer: every online section under "My other computers" has an add-project entry, and the local group's entry no longer disappears after opening a remote workspace; the add-project dialog talks to the chosen computer (default folder, accounts and query caches per computer, no local folder picker for a remote target), opens the new project on that computer, and "New board" then creates boards there too (#904, Closes #903).
- 桌面版切走含浏览器节点的画布后，缩略图不再在原点画出一块看不见、点不中的灰色方块，「适应」视图也不再被它撑大；切回来时浏览器节点位置与尺寸照旧，页面不重载（#906，Closes #905）。
  On desktop, after switching away from a board with a browser node, the minimap no longer draws an invisible, unclickable grey box at the origin and fit view is no longer stretched by it; switching back keeps the browser node's position and size without reloading the page (#906, Closes #905).

### 部署说明

- 没有新的数据库迁移，契约没有新节。
- 配套镜像 `ghcr.io/ama-link/armadra-cloud:0.17.1`、`ghcr.io/ama-link/armadra-relay:0.17.1` 与协议包 0.17.1 同号（cloud 侧没有代码改动；控制台页面取自本版服务器壳镜像）；推送中继镜像 `ghcr.io/ama-link/armadra-push-relay:0.17.1` 与服务器壳镜像同号。发版顺序沿用 0.17.0：先打 Armadra `v0.17.1`，再打 armadra-cloud `v0.17.1`。

## 0.17.0（2026-11-10）

版本统一：Armadra、armadra-cloud、armadra-agent 同为 0.17.0。随包 `@armadra/agent` 0.17.0（维护版，没有用户可见的变化）与平台协议包 0.17.0（没有形状变化，协议仍是 1.4）；配套镜像 `armadra-cloud` / `armadra-relay` 0.17.0。本版主题：桌面升到 Electron 45，**macOS 最低系统要求升到 13.3**（macOS 12 上请停留在 0.16.0），ama 的模型密钥可以在它自己的设置页里填。

Version aligned with armadra-cloud and armadra-agent (all three ship 0.17.0), with `@armadra/agent` 0.17.0 (maintenance, no user-visible changes) and platform protocol 0.17.0 (no shape changes, still protocol 1.4); matching images `armadra-cloud` / `armadra-relay` 0.17.0. Highlights: the desktop app moves to Electron 45, **the minimum macOS version rises to 13.3** (stay on 0.16.0 on macOS 12), and ama's model keys can be entered on its own settings page.

### 桌面 / 服务器

- Electron 42 → 45.2.3（Chromium 156、Node 24.22.2）；macOS 包声明最低系统 13.3（Electron 44 起不支持 macOS 12）。随之而来：`safeStorage` 改用异步接口，已封存的数据照常解开、不用迁移；文件夹选择框从上次所在的目录打开（Electron 43 起缺省打开「下载」）；浏览器节点的「复制链接」适配异步剪贴板（#895，Closes #894）。
  Electron 42 → 45.2.3 (Chromium 156, Node 24.22.2); the macOS app declares a 13.3 minimum (Electron 44 drops macOS 12). With it, `safeStorage` uses the async API (existing sealed data still decrypts, no migration); the folder picker opens in the last directory used (Electron 43 defaults to Downloads); "copy link" in browser nodes handles the async clipboard (#895, Closes #894).
- ama 的模型密钥可以在「设置 → Agent CLI → Armadra Agent」里填；此前唯一的入口「凭据与密钥」页被功能开关收起，填不了（#899，Closes #898）。
  ama's model keys can be entered under Settings → Agent CLI → Armadra Agent; the only entry used to be the Credentials page, which a feature flag hides (#899, Closes #898).
- 「设置 → 本机服务」的防休眠策略在自动化下线时不再列「有自动化运行时」，已存为它的按「有活跃 Agent 会话时」显示（两者此时等效，不改存储）（#901，Closes #900）。
  The keep-awake policy under Settings → Local service no longer lists "while automations run" while automations are offline; a saved value shows as "while agent sessions are active", which is equivalent then (display only) (#901, Closes #900).
- 说明文档与源码对齐：GitHub 面板只读、连线关系名、交接与备份入口、设置分区、分组引用、工具名、手机与桌面共用版本号（#901，Closes #900）。
  Docs aligned with the source: read-only GitHub panel, link relation names, handoff and backup entry points, settings sections, frame references, tool names, and one version line for phone and desktop (#901, Closes #900).
- 依赖与工具链：同大版本内依赖升到最新（React 19.3、Vite 8.3、Tailwind 4.3、Capacitor 8.6 等约 50 个），pnpm 12.18.0，服务器壳与推送中继镜像的 Node 24.22.2（#895，Closes #894）；ESLint 10、TypeScript 6.0.3，新规则命中处逐条修复（#897，Closes #896）。
  Dependencies and toolchain: in-major upgrades of about 50 dependencies (React 19.3, Vite 8.3, Tailwind 4.3, Capacitor 8.6 and others), pnpm 12.18.0, Node 24.22.2 in the server shell and push relay images (#895, Closes #894); ESLint 10 and TypeScript 6.0.3 with the new rule findings fixed one by one (#897, Closes #896).

### 部署说明

- 没有新的数据库迁移，契约没有新节。
- macOS 12 不能再安装或更新到本版。
- 配套镜像 `ghcr.io/ama-link/armadra-cloud:0.17.0`、`ghcr.io/ama-link/armadra-relay:0.17.0` 与协议包 0.17.0 同号（cloud 侧只有 Go 1.27.3、依赖与测试的维护，没有新迁移；控制台页面取自本版服务器壳镜像）；推送中继镜像 `ghcr.io/ama-link/armadra-push-relay:0.17.0` 与服务器壳镜像同号。发版顺序沿用 0.16.0：先打 Armadra `v0.17.0`，再打 armadra-cloud `v0.17.0`。

## 0.16.0（2026-11-09）

版本统一：Armadra、armadra-cloud、armadra-agent 同为 0.16.0。随包 `@armadra/agent` 0.16.0（宿主资源命名空间 host-api 1.2、异常结束后的恢复提醒、切换权限模式重评待批、子代理结构化汇报等）与平台协议包 0.16.0（没有形状变化，协议仍是 1.4）；配套镜像 `armadra-cloud` / `armadra-relay` 0.16.0。本版主题：交接 v2（任务简报、跨 Agent 读来源原文、交给新开的 Agent），画布协作调用在各家终端 Agent 里免逐次审批，ama 协调者经 `armadra://` 资源读账本与事件。

Version aligned with armadra-cloud and armadra-agent (all three ship 0.16.0), with `@armadra/agent` 0.16.0 (host resource namespace host-api 1.2, recovery reminder after an unclean end, re-evaluating waiting approvals on a permission-mode switch, structured sub-agent reports and more) and platform protocol 0.16.0 (no shape changes, still protocol 1.4); matching images `armadra-cloud` / `armadra-relay` 0.16.0. Highlights: handoff v2 (task brief, reading the source transcript across agents, handing off to a newly opened agent), canvas collaboration verbs without per-call approval in every terminal agent, and the ama coordinator reading the ledger and events as `armadra://` resources.

### 桌面 / 服务器

- 交接 v2（#873、#874、#875、#876，Closes #872）：批准后立即唤醒目标；模板多「完成标准」一段，`handoff-read` 缺省给任务简报（要做的事、约束、完成标准、相关文件、做完后的 `post` / `ack`，命令按目标通道写）；交接包升到 v2，准备时冻结来源转录的游标，`handoff-read --part transcript` 按页读到冻结边界，Claude / Codex / Pi / omp / OpenCode / Copilot / ACP 统一成同一形状，原文与归一化输出都做凭据脱敏；交接可以交给新开的 Agent（选 Agent、模型、权限模式与终端 / ACP 形态，批准时才建节点并连线），ACP 节点也可作目标。来源可以直接 ack 目标回给它的 `handoff:<id>:result`。
  Handoff v2 (#873, #874, #875, #876, Closes #872): the target is nudged as soon as a handoff is accepted; the template gains an acceptance section and `handoff-read` defaults to a task brief (goal, constraints, acceptance, related files, and the `post` / `ack` to run afterwards, with commands written for the target's channel); bundles move to v2 and freeze a cursor into the source transcript, so `handoff-read --part transcript` pages it up to the frozen boundary in one shape for Claude / Codex / Pi / omp / OpenCode / Copilot / ACP, with credentials redacted in both raw and normalised output; a handoff can go to a newly opened agent (agent, model, permission mode and terminal / ACP surface chosen up front, the node created and linked on accept), and ACP nodes can be targets. The source can now ack the target's `handoff:<id>:result` reply.
- 画布协作调用免逐次审批：终端 Claude 带 `--mcp-config` 走注入的画布 MCP（用户开了 Claude 沙箱也能用），只放行 `armadra` 服务器与三组动词（#851、#864，Closes #849 #863）；终端 OpenCode / Copilot 同样走注入的 MCP（#855，Closes #852 #853）；ACP 下的 Copilot 改经启动参数带 MCP（#879，Closes #858）；omp 扩展在进程内注册画布工具，自动编辑档免审批，审批等待显示在画布上（#855、#880，Closes #854 #856）；ama 的画布与上下文动词按 `read` 归类，default 档不再逐个要人点（#864，Closes #862）；终端 OpenCode 的画布审批答复经插件的文件路由送达（#881，Closes #857）。
  Canvas collaboration verbs without per-call approval: terminal Claude gets the injected canvas MCP via `--mcp-config` (it works under the user's own Claude sandbox), allowing only the `armadra` server and the three verb families (#851, #864, Closes #849 #863); terminal OpenCode / Copilot also use the injected MCP (#855, Closes #852 #853); Copilot under ACP receives the MCP server through its launch arguments (#879, Closes #858); the omp extension registers the canvas tools in-process so its auto-edit mode runs them unasked, and omp approval waits show on the canvas (#855, #880, Closes #854 #856); ama files canvas and context verbs as `read`, so its default mode no longer asks for each one (#864, Closes #862); canvas approval answers reach terminal OpenCode through the plugin's file route (#881, Closes #857).
- `canvas wait` 的客户端预算改为 `--timeout + 10` 秒，缺省调用不再先在客户端超时；被拒绝的调用多一行机器可读的 `code=… retryAfterMs=… retryable=…`（#851，Closes #848 #850）。
  The client budget of `canvas wait` is now `--timeout + 10` seconds, so default calls no longer time out on the client first; refused calls get an extra machine-readable `code=… retryAfterMs=… retryable=…` line (#851, Closes #848 #850).
- ama 协调者：宿主适配器把账本与事件注册为 `armadra://items`、`armadra://items/<id>`、`armadra://items/<id>/origin`、`armadra://events` 资源，经 ama 内置的 `read` 分页读取，`canvas_items` / `canvas_events` 两个只读工具对 ama 隐藏，工具表更短（#888，Closes #885）。随本版的 ama 0.16.0 起生效。
  ama coordinator: the host adapter registers the ledger and events as `armadra://items`, `armadra://items/<id>`, `armadra://items/<id>/origin` and `armadra://events` resources read through ama's built-in `read`, and hides the read-only `canvas_items` / `canvas_events` tools, shortening the tool table (#888, Closes #885). Active with the bundled ama 0.16.0.
- ama 协调者：说明文字补一句，事件卡片和动词答复里的 `canvas items --item <id>` / `canvas events` 对应 `read armadra://items/<id>` / `read armadra://events`（#891，Closes #890）。
  ama coordinator: the note maps the event card's `canvas items --item <id>` / `canvas events` to `read armadra://items/<id>` / `read armadra://events` (#891, Closes #890).
- 会话就绪前输入的第一句 ACP 提问不再丢失：先显示排队气泡，会话开好后经同一回合 id 发出并与回显对账（#867，Closes #865）；实时板在同步层放行写入前的系统写回（终端会话 id 等）排队、放行后补写，重开画布能接回会话（#869，Closes #868）。
  The first ACP prompt typed before the session is ready is no longer lost: it shows as a queued bubble and is sent with one turn id that matches the echo once the session exists (#867, Closes #865); system write-backs (such as a terminal's session id) on a live board are queued until the sync layer allows writes and then applied, so reopening the canvas reattaches the session (#869, Closes #868).
- 隔离数据目录下，只拿到端点文件的终端 Agent 不再回退连到本机默认实例（#883，Closes #882）。
  With an isolated data directory, terminal agents that only receive the endpoint file no longer fall back to the per-user default instance (#883, Closes #882).
- 开发与测试：`pnpm verify` 一条命令并行跑本机检查，prettier 缓存与增量类型检查（#871，Closes #870）；Windows 上 web 的 vitest 改用 forks 池（#878，Closes #877）；stream-queue 慢客户端用例与快捷键场景去掉时序假设（#860，Closes #842；#884）；探针删除 Workers 中继路径、对按名字的中继带 SNI、`--issuer` 跑完撤掉新增的源与设备、场景 6 覆盖终端 OpenCode / Copilot 的画布 MCP（#846、#859，Closes #847；#861、#866）。
  Development and tests: `pnpm verify` runs the local checks in parallel with cached prettier and incremental type checks (#871, Closes #870); web vitest uses the forks pool on Windows (#878, Closes #877); timing assumptions removed from the stream-queue slow-client test and the keybindings scenario (#860, Closes #842; #884); probes drop the Workers relay path, send SNI to named relays, clean up the sources and devices `--issuer` created, and scenario 6 covers the terminal OpenCode / Copilot canvas MCP (#846, #859, Closes #847; #861, #866).

### 部署说明

- 新的数据库迁移 0065（`agent_handoffs.created_target_node_id`），core 启动时自动执行。
- 契约：新增 §105–§110（协作调用的客户端行为、终端 OpenCode / Copilot / Claude 的画布 MCP 与审批口径、ACP 下 Copilot 的 MCP、终端 OpenCode 的审批答复、omp 进程内画布工具）；§39 交接多「新开的 Agent」目标与转录分页。
- 配套镜像 `ghcr.io/ama-link/armadra-cloud:0.16.0`、`ghcr.io/ama-link/armadra-relay:0.16.0` 与协议包 0.16.0 同号（cloud 侧迁移 SQL 改由 Go 接管但逐字节不变、没有新迁移，Workers 上的 TypeScript 中继已删除，Go 个人中转新增的签名钥包裹与每日配额缺省关闭；控制台页面取自本版服务器壳镜像）；推送中继镜像 `ghcr.io/ama-link/armadra-push-relay:0.16.0` 与服务器壳镜像同号。发版顺序沿用 0.15.1：先打 Armadra `v0.16.0`，再打 armadra-cloud `v0.16.0`。

## 0.15.1（2026-11-06）

版本统一：Armadra、armadra-cloud、armadra-agent 同为 0.15.1。随包 `@armadra/agent` 0.15.1（维护版，没有用户可见的变化）与平台协议包 0.15.1（没有形状变化，协议仍是 1.4）；配套镜像 `armadra-cloud` / `armadra-relay` 0.15.1。本版主题：macOS 发布包的签名修复（0.14.0、0.15.0 的 macOS 包过不了 `codesign --verify`，建议升级），手机打开恢复上次工作空间、设置整屏与界面方向、浮层等比缩小，协调者的来源与主动接单（先 observe 后 auto）。

Version aligned with armadra-cloud and armadra-agent (all three ship 0.15.1), with `@armadra/agent` 0.15.1 (maintenance, no user-visible changes) and platform protocol 0.15.1 (no shape changes, still protocol 1.4); matching images `armadra-cloud` / `armadra-relay` 0.15.1. Highlights: properly signed macOS release packages (the 0.14.0 and 0.15.0 macOS packages fail `codesign --verify`; upgrading is recommended), the phone restores the last workspace, full-screen settings, an orientation setting and smaller overlays, and coordinator sources with active pickup (observe before auto).

### 桌面 / 服务器

- macOS：没有证书的发布包改为对整个 `.app` 做 ad-hoc 签名，标识符 `dev.armadra.desktop`，`codesign --verify --deep --strict` 能过；此前 0.14.0、0.15.0 的包只有链接器签名（标识符 `Electron`、资源未封装，x64 完全未签名）。发布作业对最终 zip 解出、dmg 挂载出的应用都验签名与标识符，不过就失败（Closes #839）。
  macOS: release builds without a certificate now ad-hoc sign the whole `.app` as `dev.armadra.desktop`, so `codesign --verify --deep --strict` passes; the 0.14.0 and 0.15.0 apps carried only the linker's signature (identifier `Electron`, no sealed resources; x64 unsigned). The release job now checks the signature and identifier of the app inside the final zip and dmg and fails otherwise (Closes #839).
- 协调者的来源与主动接单（#831、#833、#835–#838、#841，Closes #830）：分派抽屉多「来源」与「候选」两页，人给协调者配要盯的仓库（issue / PR、允许名单、规则文件）；core 轮询来源，新线程成为候选并给协调者一条 `intake` 事件，协调者用 `canvas intake` 判定、`open-agent / team --candidate` 接单。来源缺省 observe，只记判定、不起工作项；切到 auto 要求允许名单非空、规则文件已确认。接单的工作项只看地绑上 issue / PR 线程，远端的新评论原样投给成员，正文不进协调者的模型请求。
  Coordinator sources and active pickup (#831, #833, #835–#838, #841, Closes #830): the dispatch drawer gains Sources and Candidates tabs where people point a coordinator at repositories (issues / PRs, an allow list, a rules file); core polls the sources, each new thread becomes a candidate plus one `intake` event for the coordinator, which decides with `canvas intake` and picks up with `open-agent / team --candidate`. Sources default to observe, which records decisions without starting work items; switching to auto requires a non-empty allow list and a confirmed rules file. A picked-up work item binds the issue / PR thread watch-only, new remote comments go to the member as they are, and their text never reaches the coordinator's model requests.
- 中转隧道的静默看门狗到期先发一帧 `PING` 探测，有界窗口内仍无回应才断开，负载高时不再误断（#832）。
  The relay tunnel's silence watchdog now sends a probe `PING` and only disconnects if nothing arrives within a bounded window, so busy machines no longer drop the tunnel spuriously (#832).
- 依赖安全升级：electron 42.11.18、mermaid 12.3.0、shadcn 4.23.0、vitest 4.1.12 与传递依赖（#844，Closes #843）。
  Dependency security updates: electron 42.11.18, mermaid 12.3.0, shadcn 4.23.0, vitest 4.1.12 and transitive dependencies (#844, Closes #843).

### 手机与平板

- 手机端浮层、面板与表格不再比桌面端大得多（Closes #822）：手机竖屏与手机横屏里，Popover、菜单、Select、对话框与 Sheet、工作面板、整页焦点页和表格容器内的间距刻度统一乘 `--phone-scale`（0.8），宽、高、内边距、间隙同比缩小，版式与桌面一致；字号不变、输入框仍 16px，控件命中区不低于 28px，设置页不受影响。
  Phone overlays, panels and tables are no longer oversized next to desktop (Closes #822): in phone portrait and phone landscape, the spacing scale inside popovers, menus, selects, dialogs and sheets, work panels, the full-page focus view and table containers is multiplied by `--phone-scale` (0.8), so widths, heights, paddings and gaps shrink together and the layout matches desktop; font sizes and 16px inputs are unchanged, controls keep at least a 28px hit area, and the settings dialog is untouched.
- 打开后不再停在空画布、侧栏没有选中项——第一次工作空间列表答空（经中转时授予同步之前）不再算「恢复过了」，列表到齐后照常进上次的工作空间；`workspaces.open` 只有 `not_found` 才退回空状态，中转超时之类的失败保留当前工作空间（Closes #826）。设置在手机竖屏与横屏都铺满整屏、让开刘海与主页横条，横屏保留可滚动的导航列与紧凑顶栏，字号与密度同桌面，导航项与关闭钮命中区 44（Closes #828）。设置「通用」新增界面方向：跟随系统 / 竖屏 / 横屏，点一下即转，按设备记住，只在手机 App 里出现（Closes #827）。
  The app no longer opens on an empty canvas with nothing selected in the sidebar. An empty first workspace list (over the relay, before the grant sync) no longer counts as "restored", so the last workspace opens once the list arrives; `workspaces.open` falls back to the empty state only on `not_found`, and failures such as relay timeouts keep the current workspace (Closes #826). Settings fill the screen on phones in portrait and landscape and respect the notch and home indicator; landscape keeps a scrolling navigation column and a compact top bar, with desktop type and density and 44pt targets for nav items and the close button (Closes #828). General settings gain Orientation: System / Portrait / Landscape, applied on tap, remembered per device, shown only in the phone app (Closes #827).

### 部署说明

- 新的数据库迁移 0064（`router_sources`、`router_intake`），core 启动时自动执行。
- 契约：新增 §104（协调者的来源与主动接单）；§103 的工作项线程多一种只看的 `issue`。
- macOS：没有发布证书时包是 ad-hoc 签名，不公证，Gatekeeper 首次打开照样提示；应用内更新用发布公钥验过包后替换 `.app`，只在从「应用程序」运行时可装。
- 配套镜像 `ghcr.io/ama-link/armadra-cloud:0.15.1`、`ghcr.io/ama-link/armadra-relay:0.15.1` 与协议包 0.15.1 同号（cloud 只有一条邮件作业修复与开发链依赖升级，没有新迁移；控制台页面取自本版服务器壳镜像）；推送中继镜像 `ghcr.io/ama-link/armadra-push-relay:0.15.1` 与服务器壳镜像同号。发版顺序沿用 0.15.0：先打 Armadra `v0.15.1`，再打 armadra-cloud `v0.15.1`。

## 0.15.0（2026-11-05）

版本统一：Armadra、armadra-cloud、armadra-agent 同为 0.15.0。随包 `@armadra/agent` 0.15.0（驱动表收录 omp）与平台协议包 0.15.0（只加不改，协议仍是 1.4）；配套镜像 `armadra-cloud` / `armadra-relay` 0.15.0。本版主题：Pi 的 ACP 改走随包 ama 的桥，协调者的回复闸门、推送与重启恢复，工作项绑定 PR，Windows 私有通道与 hook 密钥进系统凭据库，云端控制台支持只用第三方登录的账号。

Version aligned with armadra-cloud and armadra-agent (all three ship 0.15.0), with `@armadra/agent` 0.15.0 (adds omp to the driver catalog) and platform protocol 0.15.0 (additive, still protocol 1.4); matching images `armadra-cloud` / `armadra-relay` 0.15.0. Themes: Pi's ACP now runs through the bundled ama bridge; the coordinator gains a reply gate, push triggers and restart recovery; work items can be bound to pull requests; Windows private channels and the hook secret moving into the system credential store; the cloud console supports accounts that only use third-party sign-in.

### 桌面 / 服务器

- Pi 的 ACP 改走随包 ama 的桥 `ama --mode acp --bridge pi`，社区适配器 `pi-acp` 的支持全部删除（#791，Refs #716）：Pi 的模式选择器出现，思考强度并入「模型与强度」；Pi 过旧、未安装或没有模型时按原因提示；集成页 Pi 的 ACP 行显示「随包」。以前用 `pi-acp` 开的节点按新会话开始。Pi 超出已验证的版本区间时，新开会话在时间线里提示一次（#793）。
- 协调者的回复闸门与推送（#794、#796、#808，Refs #704）：新动词 `canvas notify --purpose answer|result|attention`，只给协调者用，进度类回复被拒，同一目标只发一次；有成果等验收、有事要你决定时推送到手机（设备可按种类开关）；协调者节点头的成员标记在有未读回复时多一个点，分派抽屉的成员行显示最新回复并高亮未读。
- 重启恢复（#798）：core 重启后，进行中但成员会话已不在的工作项记一条 `interrupted` 事件，成员续接后投一次固定的恢复提示，不自动重跑。协调者记忆约定与压缩后的宿主提醒（#810）；分派基准场景 14（#811，Closes #704，不进 CI）。
- 工作项绑定 PR（#812、#815、#816，Closes #705）：成员 `canvas report --pr`、协调者 `canvas items --bind-pr` 把 PR 绑到工作项（GitHub、Gitea / Forgejo、GitLab）；core 定时读评论、评审、检查结论与合并 / 关闭，只投给绑定它的成员并标为外部资料，机器人每个 PR 至多 3 轮；自己开的 PR 全部合并或关闭后工作项结束；分派抽屉显示绑定的 PR 编号并可点开。
- 私有通道与 hook 密钥（#795、#799–#805、#809，Closes #751）：hook 实例密钥从数据目录的明文文件移进系统凭据库（macOS 钥匙串、桌面 safeStorage、服务器壳加密文件），旧文件一次性迁移，已发令牌照常有效。Windows 上：数据目录与命名管道收紧访问控制，运行时、身份、hook 与 SSH askpass 各走随机名的私有管道并先握手（此前 Windows 上没有 hook 面，需要口令的 SSH 主机也连不上）；会话宿主的 `welcome` 带服务端证明，抢占管道名的进程拿不到环境变量与凭据；服务器壳与无壳 core 用 DPAPI 封存密钥。
- 云端控制台（#797，Closes AMA-Link/armadra-cloud#195）：账号页「安全」多「登录方式」分组，可绑定、解绑第三方登录；需要再验证时弹出统一的对话框（口令、验证码或已绑定的提供方）；只用第三方登录的账号改邮箱不再要口令。
- 上下文用量改用 K / M 单位，中文界面也显示 `12.3K / 200K`（#807）。
- macOS 上只有默认数据目录的 core 用钥匙串：指了 `ARMADRA_DATA_DIR` / `--data-dir` 的实例（开发、探针、隔离运行）改用数据目录里的加密文件，不再读到或覆盖真实应用的钥匙串条目；没有默认钥匙串时密钥按不可用处理，不再弹出「找不到钥匙串」窗口（#821，Closes #818）。
- 侧栏「这台电脑」列出服务端的全部未归档工作空间，与手机、别的设备看到的同一组；本设备的打开记录只管顺序，没打开过的先收起。此前在手机上能进去的工作空间，桌面上可能看不到（#823，Closes #817）。

### 手机与平板

- 手机上用手指拉伸节点（会话、便签、分组、白板对象）走完整个手势并在松手时提交，电脑与 core 收到同一尺寸；此前只拉到第一帧就停住，残留的手势草稿还让手机此后收不到远端改动，直到刷新（#824，Closes #819）。
- 推送多两类：有成果等你验收、有事要你决定（#796）；设置 → 通知 →「推送设备」的种类开关在手机宽度下不再被裁掉首字（#814）。

### 部署说明

- 新的数据库迁移 0061（`router_replies`）、0062（`workflow_task_runs.recovery_pending`）、0063（`workflow_task_runs.threads` 与 `thread_events`），core 启动时自动执行。
- hook 实例密钥首次启动时从 `<data>/hook-secret` 迁进系统凭据库（条目名 `armadra-hook-key`，以旧文件为准，已发出的节点令牌照常有效）；凭据库不可用时本轮用内存密钥，`/health` 的 `hook.secret` 报 `ephemeral`。macOS 上此前用非默认数据目录存过的令牌需要重新登录一次。
- Windows：会话宿主协议 `PROTOCOL_MAJOR` 由 1 升到 2，升级当次仍在运行的终端会话会丢失一次，之后照常跨重启保留；`HOOK_CLIENT_REVISION` 升到 6。
- 契约：新增 §100（Pi 的桥）、§101（协调者回复闸门与重启恢复）、§102（私有通道与 hook 密钥）、§103（工作项绑定 PR）；§26.3 已由 §100 取代。
- 配套镜像 `ghcr.io/ama-link/armadra-cloud:0.15.0`、`ghcr.io/ama-link/armadra-relay:0.15.0` 与协议包 0.15.0 同号（cloud 新增只用第三方登录账号的提权、改邮箱与绑定，没有新迁移；控制台页面取自本版服务器壳镜像）；推送中继镜像 `ghcr.io/ama-link/armadra-push-relay:0.15.0` 与服务器壳镜像同号。发版顺序沿用 0.14.0：先打 Armadra `v0.15.0`，再打 armadra-cloud `v0.15.0`。

## 0.14.0（2026-11-05）

版本统一：Armadra、armadra-cloud、armadra-agent 同为 0.14.0。随包 `@armadra/agent` 0.14.0（新增 Pi 的 ACP 桥 `ama --mode acp --bridge pi`）与平台协议包 0.14.0（协议仍是 1.4，没有形状变化）；配套镜像 `armadra-cloud` / `armadra-relay` 0.14.0。本版主题：连接手机只剩一张二维码（局域网与互联网装在同一张码里），ACP 提示框接管与交还的顺序修复，macOS 首次打开说明。

Version aligned with armadra-cloud and armadra-agent (all three ship 0.14.0), with `@armadra/agent` 0.14.0 (adds a Pi ACP bridge, `ama --mode acp --bridge pi`) and platform protocol 0.14.0 (still protocol 1.4, no shape changes); matching images `armadra-cloud` / `armadra-relay` 0.14.0. Themes: connecting a phone is now a single QR code carrying both the LAN and the internet route, an ordering fix for lease takeover and release in the ACP prompt box, and macOS first-launch notes.

### 桌面 / 服务器

- 连接手机只剩一张二维码（#784–#787，Closes #749）：设置里只有一个「连接手机」，对话框点开才铸码，局域网直连与互联网中转装在同一张码里，没有来源下拉；有路可连时入口才出现，手机把码用掉就收起并提示已连接；「账号与设备」里的「配对新设备」删除。core 新增 `connect.offer`（只有 owner，经中继来的浏览器答 403）与事件 `connect.used`（契约 §99）；配对票绑定 Gateway 的来源集合（迁移 0060），集合内任一来源可兑，会话绑实际来源。旧接口 `gateway.pair`、`e2e.pairingSecret` 与 `armadra://pair` 深链删除（契约 §17.3、§80.1 标已取代）。
- 二维码是网页链接（载荷 v2，`#c=…`）：手机相机扫到可直接在浏览器打开；手机并行探各直连来源取最先通的配对，直连不通转中转，账号下没有这台电脑报 `wrongAccount`；过期、新旧版本不符与走不通都带原因回连接页（#785）。
- ACP 提示框的接管与交还按发出顺序串行，交还不再先于在途的接管落地；空闲租约上的 `terminals.drive` release 作空操作，不再答 500（#789）。
- 文档：新增 macOS 首次打开说明（README 中英同步）（#781、#782）；发布指南更正未签名包的更新安装路径（#783）。
- 测试与依赖：提示用例收尾先等全部提示移出再卸载，消除 `window is not defined`（#780，Closes #779）；会话显示全组合用例给足超时（Refs #630）；`@hono/node-server` 2.1.6（#777）、`systeminformation` 5.33.19（#778）。

### 手机与平板

- 扫一张二维码连接电脑：App 内扫码器与相机解析同一种网页链接，深链只剩分享、OAuth、通知与设备码回跳，配对深链删除；扫到旧版二维码提示把电脑升级到与 App 相同的版本（#787）。

### 部署说明

- 新的数据库迁移 0060（`identity_bootstrap_tickets.origins`），core 启动时自动执行；空串表示只认原来源，旧票照旧可兑。
- 手机与电脑要一起升到 0.14.0 才能扫码连接：0.14.0 的电脑不再签发旧二维码、不再认 `armadra://pair`，0.14.0 的 App 不再解析旧二维码。已经连上的设备不受影响。
- 契约：新增 §99（`connect.offer`、`connect.used`）；§17.3、§80.1 已由 §99 取代，§24、§73 去掉 `deepLink`。
- 配套镜像 `ghcr.io/ama-link/armadra-cloud:0.14.0`、`ghcr.io/ama-link/armadra-relay:0.14.0` 与协议包 0.14.0 同号（cloud 只对齐版本，没有代码改动）；推送中继镜像 `ghcr.io/ama-link/armadra-push-relay:0.14.0` 与服务器壳镜像同号。发版顺序沿用 0.13.0：先打 Armadra `v0.14.0`，再打 armadra-cloud `v0.14.0`。

## 0.13.0（2026-11-04）

版本统一：Armadra、armadra-cloud、armadra-agent 同为 0.13.0。随包 `@armadra/agent` 0.13.0（维护版，没有用户可见的变化）与平台协议包 0.13.0（协议仍是 1.4，没有形状变化）；配套镜像 `armadra-cloud` / `armadra-relay` 0.13.0。本版主题：设置整理（「账号与设备」合并页、每家 Agent 的启用开关、快捷键页与全选）、登录会话去重与清扫、ACP 会话视图改版与补齐（两行输入区、计划条、内联审批、自家画布工具免审批）、侧栏搜索与 ⌘K 共用内容索引、画布多选拖动与一键整理、手机布局（横屏铺满、竖屏一行 Dock、视口与触屏手势）、缺陷审计的修复批次与夜间 CI。

Version aligned with armadra-cloud and armadra-agent (all three ship 0.13.0), with `@armadra/agent` 0.13.0 (a maintenance release with no user-visible changes) and platform protocol 0.13.0 (still protocol 1.4, no shape changes). Themes: settings consolidation (a merged Account & devices page, per-agent enable switches, a compact shortcuts page and select-all), sign-in session dedupe and sweep, the ACP session view redesign and gap filling (two-row composer, plan bar, inline approvals, Armadra's own canvas tools auto-approved), one content index shared by sidebar search and ⌘K, canvas multi-drag and tidy, phone layout (full-screen landscape, one-row portrait Dock, viewport and touch gestures), and the bug-audit fix batches plus the nightly CI fix.

### 桌面 / 服务器

- 设置整理：「设备与会话」与「账号与安全」合并为「账号与设备」，「远程访问」只管主机，服务器壳的「账号与共享」改名「成员与共享」，每个概念只留一处；旧分区 `devices`、`#pair=` 与各抽屉的跳转都落到合并页，搜索命中会滚到对应分块（#725）。设置页按钮按下只降不透明度、不缩放，加载与检查连接时宽高不变（#728）。「默认」页在 Agent 列表到达前不改写权限模式，默认 Agent 下拉只列启用的 Agent；窄屏下设置行可换行（#756）。
- Agent 启用开关：设置 → Agent 里每家（含自定义 Agent）一个开关，关掉后不出现在画布右键、派生子菜单、Dock、命令面板、空画布与拖线菜单，配置保留（#709）。关掉的 Agent 对 Agent 也不可见、不可派发：core 设置新增 `agents.disabled`（契约 §97，只加字段），`canvas help`、`armadra-hook mcp` 的说明与 `open-agent` / `team` 的可用名单只列没关的；「接管会话」从新建菜单移到该 Agent 的设置子页；画布技能修订号 23（#775）。
- 快捷键：快捷键页改为按区域分组的紧凑列表；新增画布全选 `Mod+A`（`canvas.selectAll`，可改键）（#722）。弹层开着时挂起画布快捷键，Delete 与全选不再作用到弹层背后的画布（#752）。
- 登录会话：修复桌面页面每个访问期新建一条会话（core 回环 CORS 放行 `x-armadra-csrf`，刷新只允许一次在途），会话列表按设备归并并分页（#719）；整页重载后撤掉上一条会话，登出后在途刷新的结果作废（#762）；为本机设备配新会话时撤掉同种客户端闲置超过一个访问期的旧会话，core 启动时按同一规则清掉已有堆积，每种客户端留最近用过的一条（#774）。
- ACP 会话视图改版：两行输入区，模型与思考强度合成一个控件，去掉「⋯」菜单，工具行、思考、活动组与正文排版整理（#721）；计划条移到输入框上方，只有连续的只读读搜才归组，审批内联到工具行，位置标签与代码块复制按钮（#763）。
- ACP 补齐：Pi 会话起不来的修复（核对 CLI 最低版本 0.81.0，安装改用现行包，会话映射读对）（#720）；「接管会话」的列表限定在工作空间根目录内（此前服务器壳上的成员可列出主机上所有项目的会话），终端登录取消与超时必落定，装 Pi 前先卸旧包（#758）；Armadra 自己的 `armadra` MCP 画布工具在 ACP 会话里按来源免审批（契约 §98），工具行与审批卡本地化，输入框操作行的配置项不再连读（#773）。
- 搜索：侧栏搜索与 ⌘K 共用一份内容索引，别的工作空间、画布、节点、白板文字、文件与设置都搜得到（多词、拼音首字母与模糊匹配），回车跳过去并聚焦，每行带类型图标与右对齐标签（#771）。
- 画布：多选拖动整组跟着走，一键整理按视口横竖排成方正网格（#724）；双击空白不再留下空文字对象，空文字提交即丢弃，撤销栈里的「新建」一并抹掉（#723，实时板 #761）；资源面板的会话组用节点标题命名，进程树标出 Armadra 自己的进程（#718）。
- 协调者：跟进不再虚报「已转给」、不再转给已结束的成员，转不过去时给协调者补一行失败说明，点名多个工作项时每个成员只收点名它的句子（#755）。
- 界面细节：不自动消失的提示加关闭按钮，可用键盘关闭（#754）；窄屏布局（配对码、节点头标签、数据列表、两步验证密钥）与日期格式统一（#759）；浏览器节点启动失败按原因提示（#765）。
- 测试与 CI：夜间 Android 插桩加上限与现场抓取，被取消或超时的夜间也开 issue（#753）；高负载下偶发失败的用例改成等确定状态，镜像校验不再取外部地址（#764）；eslint 警告清零，未用变量与丢精度字面量升为错误（#765）；设计展示页拆分分区并补探针断言（#760）；发布流程的本地 tap 先 `brew trust`（#703）。

### 手机与平板

- 横屏铺满整屏、工具栏一个不缺：手机横屏走电脑布局（#726），根容器不再让出两侧安全区，侧栏改用覆盖式抽屉、默认收起（#769）。
- 竖屏 Dock 一行、从左到右横向滚动，与桌面工具一个不少（#769，取代 #726 的两行 Dock）。
- 打开画布时缩放可读（屏幕字号不低于 12px），触屏长按与双击新建（#726）；「适应」在内容放不下时对准选中的节点并保持可读缩放，打开时的视口适配不再写回文档；第二根手指、取消与长按菜单后的点击不再误建或误触（#757）。

### 部署说明

- 没有新的数据库迁移（最新仍是 0.12.0 的 0059）。core 启动时会按新规则撤掉一次本机设备上闲置的登录会话（每种客户端留最近用过的一条），日志只记数目。
- 契约只加不改：§94 资源采样的 `ProcessSample.origin`，§95 ACP 健壮性补丁，§96 桌面壳闲置会话的自动清理，§97 core 设置 `agents.disabled`，§98 自家 MCP 工具免审批与工具条目的 `mcp` 字段；§93 补跟进的措辞与失败行。
- 配套镜像 `ghcr.io/ama-link/armadra-cloud:0.13.0`、`ghcr.io/ama-link/armadra-relay:0.13.0` 与协议包 0.13.0 同号；推送中继镜像 `ghcr.io/ama-link/armadra-push-relay:0.13.0` 与服务器壳镜像同号。发版顺序沿用 0.12.0：先打 Armadra `v0.13.0`，再打 armadra-cloud `v0.13.0`。

## 0.12.0（2026-11-02）

版本统一：Armadra、armadra-cloud、armadra-agent 同为 0.12.0。随包 `@armadra/agent` 0.12.0 与平台协议包 0.12.0（协议仍是 1.4，只加了 OAuth 能力位与字段）；配套镜像 `armadra-cloud` / `armadra-relay` 0.12.0，新增 `armadra-push-relay` 镜像。本版主题：手机端补齐（云主机挂载走端到端通道、横屏手机布局）、画布节点按黄金比例与点阵创建、ACP 补齐（模型与权限模式选择、登录流程、`elicitation/complete`、会话列表与接管）、协调者的工作项账本、统一事件队列与进展看门狗、远程访问以 Armadra 云为缺省、工作空间归档、推送中继镜像。

Version aligned with armadra-cloud and armadra-agent (all three ship 0.12.0), with `@armadra/agent` 0.12.0 and platform protocol 0.12.0 (still protocol 1.4, additive OAuth capability bits and fields). Themes: phone fixes (cloud host mount over the end-to-end channel, landscape phone layout), golden-ratio node sizes on the dot grid, ACP gap filling (mode and model pickers, sign-in flow, `elicitation/complete`, session list and attach), the coordinator's work-item ledger, unified event queue and progress watchdog, cloud-first remote access, workspace archive, and the push-relay image.

### 桌面 / 服务器

- 画布节点尺寸：默认与最小尺寸取黄金比例（横向 φ:1，文件列表 1:φ），宽高都是 13px 点阵的整数倍（格数取相邻斐波那契数）；点阵间距按 13 / 21 / 34 三档；会话默认从 960×600 缩到 715×442，已保存节点不动。新建节点后相机居中并缩放到占视口主方向的 1/φ（夹在 100% 到 125%，字号不低于 12px），手机上装不下就按黄金比例缩小；侧栏 : 画布 = 1 : φ³，工作面板 : 画布 = 1 : φ²（#693）。整理与派发的间距改为 13px 的斐波那契倍数并对齐点阵，整理的吸附网格改为 13px，主从树居中改为向下取整，不再蹭进相邻兄弟的间距（#699）。
- ACP 会话：新建后提示框立即给模式与模型选择，Agent 报回的优先，没报时用节点与 CLI 的候选，选择先记着，目录到达后再下发；各家权限模式兼容表收进 `packages/shared/src/acp-modes.ts`，页面与 core 共用；上下文余量等首条消息发出后才显示（#689）。
- ACP 补齐（契约 §91，只加字段、路由与一个 procedure）：起不来时按失败码给具体文案；审批按钮显示 Agent 给的选项名，条目自带工具调用摘要，答复失败会撤销已答标记；推理强度等 select 与 boolean 配置项可改；`notice` 与压缩更新进时间线；内层工具调用分层；命令 `input.hint`、`messageId`、音频与非文本块；读 `audio`、`mcpCapabilities`、`logout` 能力，认证方法保留完整对象。随包 `@armadra/agent` 0.12.0 起以下四项生效：Agent 登录与登出（`acp_auth_required` 带登录方式，terminal 型方法由 core 执行适配器命令）、`elicitation/complete` 收掉 URL 型卡片（多选与带标题枚举的表单）、列出 Agent 自己的会话并「接管会话」、关闭时先 `session/close`（#694）。
- 协调者只分派：画布上的 ama 协调者以 `coordinator` 工具预设启动（`read`、只读 `grep` / `glob`、`task` 与画布工具，没有 bash / edit / write），Agent 设置里可开关；分派改由 ama 的 runner 完成事件触发，定时扫描降为 60 秒兜底；协调者的等待封顶 5 秒，不再自己阻塞（#665 #646）。
- 协调者的工作项账本（迁移 0058，契约 §90）：成员用 `canvas report` / `canvas handback` 结构化汇报，协调者用 `canvas items` 读账本，阶段由事实推出，节点头与分派抽屉显示，`person/*` 排前；阶段没变的进度不再推帧，页面容忍未知阶段，`open-agent` 与 `team` 新增 `--origin` 原样带上人的原话（#691 #695）。
- 协调者的统一事件队列（迁移 0059 `router_events`，契约 §93）：成员的报告与交回、看门狗判定、任务结束、人对某个工作项的追问、别的节点的留言都只往事件表写一行（id 确定，重复写入幂等），协调者空闲时 core 把未确认的事件合并成一张卡片投进去（最多 20 行，末尾附 `canvas items` 读取指针；忙时留在表里，投不进去按 5 秒到 300 秒退避重试，没确认前一直出现在之后的卡片里，正文不带终端原文）；新动词 `canvas events` 与 `canvas ack --event <id>`；人在对协调者说的话里点名工作项（`#<工作项 id>`）或在画布上评论成员节点，原话直接转给成员，协调者的卡片里只多一行「已转给 X」（#700）。
- Agent 进展看门狗（规则版，只提示不处置）：`stalled`（运行中却久无上报与输出）、`idleWaiting`（分派出去的任务久无结论）、`needsHuman`（等待权限或输入过久）；`agent.status` 帧、分派抽屉、节点头带标记，推送新增 `stalled`（只发给有 `canvas:read` 的人，不带终端原文），判定进协调者的事件队列（见下一条）；阈值在设置 → 通知（`watchdog.stalledMinutes` / `watchdog.needsHumanMinutes`，`0` 为关），无迁移（#690）。
- 跨连线读取先给一段并附续读位置：文件 `--offset`、转录 `--before`，单次读取不再超出连线的剩余额度（#674）。
- 远程访问以 Armadra 云为缺省：「这台电脑」精简为三行（允许访问、互联网访问、手机扫码连接），已登记即开，未登录走设备码登录，可更换空间；配对二维码缺省选内网地址；「我的其他电脑」与画布分享弹层的旧中转账号入口改为云优先，只有个人中转账号时保持一键开（#676 #686）。
- 工作空间归档（迁移 0057，契约 §89）：新增 `workspaces.archive` / `restore` / `archived`（仅 owner），归档与删除都不弹确认框，归档后可撤销；设置新增「归档」页可恢复或删除；归档时结束其终端与 Agent 会话、停掉语言服务，正看着它的订阅以 `not_found` 结束，授予与分享链接保留（#679）。
- Armadra 云登录：控制台与 `/h/` 支持 GitHub / Google 登录（按服务端能力位显示，口令入口随之隐藏）（#662）。
- 修复：壳等自己起的 core 时按输出判断进展，静默 10 秒才算卡死，总上限 60 秒（#657）。
- 依赖与 CI：`follow-redirects` 覆盖到 1.16.2，清掉 `pnpm audit --prod` 的 high（#655）；macOS 作业迁到 macos-15（#653 #654）；dev-stack 的 GHCR 镜像升到 0.11.0（#640）；探针：夜间 B 档 Windows 验收与 iOS 配对票过期（#637）、server-perf 越线复测一次（#642）、link-join 按共享解析拆链接片段（#644）；协议包 0.11.0 的兼容收尾（#645）；README 补下载、官网与英文入口（#649）。
- 协议包 0.12.0 与 `@armadra/agent` 0.12.0：协议仍是 1.4，包里多了 OAuth 能力位与字段；`@armadra/agent` 0.12.0 新增 ACP 登录与登出、`elicitation/complete`、会话列表与关闭的 `signal`，`coordinator` 预设下 `task` 默认后台、`task_ctl wait` 封顶 5 秒；`AcpClientOptions` 自带 `onElicitation` / `onElicitationComplete` / `onTerminal` / `authTerminal`，core 去掉了本地补的那几个交叉类型，能力开关（`acpClientFeatures`）保留给假客户端与测试。
- Armadra 云默认地址与直接登录：共享常量 `ARMADRA_CLOUD_ISSUER`（`https://app.armadra.com`），开发与测试可用环境变量覆盖（桌面 core / 服务器壳读进程环境，网页读构建时 `VITE_ARMADRA_CLOUD_ISSUER`，只收 https，回环另收 http）；桌面「远程访问 → 添加 Armadra 云」去掉地址输入，只留「登录」；`armadra-server cloud login` 的 `--issuer` 缺省取这个地址，自建或测试部署仍可显式给；个人中转的连接方式不变（#661）。
- 云端控制台第三方登录：登录与注册页按能力位 `auth.oauth.github` / `auth.oauth.google` 显示「使用 GitHub / Google 继续」，新路由 `/login/oauth/:provider` 回跳完成登录（`next` 含设备码批准页，两步验证复用第二步）；服务端不报 `auth.password` 时隐藏口令表单、找回与注册入口，不报 `auth.password-change` 时账号页收起「更改口令」；运营登录不变；`/h/<主机>` 未登录跳 `/login?next=/h/<主机>`（#661，配合 armadra-cloud#184）。
- 推送中继镜像：新增 `apps/push-relay/docker/Dockerfile`（node 运行时、非 root uid 10001、根文件系统可只读、`/health` 健康检查），标签发布时 `push-relay-image.yml` 推 `ghcr.io/ama-link/armadra-push-relay:<版本>`（amd64 + arm64，与服务器壳镜像同号）；APNs 与 FCM 凭据改为可选，只配 `ARMADRA_RELAY_SECRET_FILE` 也能启动，没配的平台登记与推送答 `platformUnavailable`（#658）。
- 修复：浏览器节点的 guest session 默认拒绝站点权限请求与权限检查（摄像头、麦克风、定位、通知等），只放行往剪贴板写入；此前 Electron 默认批准且 guest 里无提示（#647）。
- 修复：Windows 上同时关闭多个终端（或关一个终端的同时操作另一个）可能让其它所有终端会话一起断开。原因是 node-pty 1.1.0 的 ConPTY 句柄表没有加锁，会话宿主会在原生代码里崩溃；现在补上上游的锁（node-pty#922）。会话宿主的日志写进数据目录的 `session-host.log`，控制台管道断开时宿主也不会再跟着退出（#659）。
- 修复：Windows 上每关一个终端，会话宿主日志 `session-host.log` 里都会多一段 `AttachConsole failed` 堆栈，node-pty 还会在 5 秒后按已退出 shell 的进程号结束进程，号码若已被别的进程复用就会误杀。现在补丁让 node-pty 查不到控制台进程时只回空列表，不再按裸进程号结束进程；shell 仍由关闭伪控制台结束（#670）。
- 修复：macOS 发布包每开关一个终端泄漏一个 pty 设备（`/dev/ptmx` 与父进程那份 slave），累计到系统上限（默认 511）后整机都开不出新终端。node-pty 的这段补丁原先只在 `pnpm dev` 前打上，打包不经过它；现在和 Windows 那段一起由 pnpm 在安装时打上，开发与打包编的是同一份源码，编译前校验版本与补丁后文件的哈希（#671）。

### 手机与平板

- 手机挂载云主机走端到端通道：「选择主机」点「添加」时 core 登录改走端到端通道，与网页、分享链接一致，不再向源地址发明文 HTTP（云中转对它答 404）；失败带原始原因（远程服务错误码与 HTTP 状态、通道码、网络报错）；选择主机页加「返回」（#681）。
- 设备码批准后回到 App 并立即确认，在途时不丢结果（#667）。
- 横屏仍用手机布局：判据 `COMPACT_QUERY` 是唯一一处（宽度上限挡住键盘弹起后变矮的横屏平板），样式同一判据；矮屏（高 ≤ 500px）收紧底部导航、焦点页页头与按键条；手机 Dock 放不下时行内横向滚动（#688）。收起的小地图按钮让开底部导航与安全区（#699）。
- 连接 Armadra 云改用设备码登录：「添加连接 → Armadra 云」只有「登录」，没有地址与口令输入，用系统浏览器打开批准页（在那里用 GitHub / Google 登录），按服务端间隔轮询，限流退避，回到前台立即补一次；批准后选主机挂载；登录失效的云连接点「登录」直达；个人中转的账号口令登录不变（#661）。

### 部署说明

- 数据库迁移 0057（`workspaces.archived_at`）、0058（`workflow_task_runs` 加列）与 0059（新表 `router_events`）：只加列与新表，首次启动自动应用；回滚到 0.11.x 前请先备份数据库，旧版会拒绝带更高迁移号的库。
- 推送中继镜像 `ghcr.io/ama-link/armadra-push-relay:0.12.0`（amd64 + arm64，与服务器壳镜像同号）：非 root（uid 10001），根文件系统可只读，`/health` 健康检查；APNs 与 FCM 凭据可选，只配 `ARMADRA_RELAY_SECRET_FILE` 也能启动，没配的平台答 `platformUnavailable`。
- 配套镜像 `ghcr.io/ama-link/armadra-cloud:0.12.0`、`ghcr.io/ama-link/armadra-relay:0.12.0` 与协议包 0.12.0 同号；发版顺序沿用 0.11.0：先打 Armadra `v0.12.0`，再打 armadra-cloud `v0.12.0`。

## 0.11.0（2026-10-30）

版本统一：Armadra、armadra-cloud、armadra-agent 同为 0.11.0。随包 `@armadra/agent` 0.11.0 与平台协议包 0.11.0。部署 SaaS 时先上 web 0.11，再打开 armadra-cloud 的 CSP；控制面只给 0.11.0 及以上的 core 签只带 role 的断言。

### 桌面 / 服务器

- 界面统一：设计系统改写为令牌与组件变体（圆角、投影、字号、行高、动效时长与曲线），设置改为工作台（导航、面包屑与设置搜索、KPI 与分组卡）；Agent 状态收口为 `StatusDot / StatusPill / StatusLine`，通知、分派抽屉与节点头状态弹层带缩略 Agent 树；画布节点、ACP 时间线与审批卡、面板套新令牌，样式守卫存量归零（#495 #498 #499 #503 #517）。
- 新视觉规范：CSS 守卫拦截写死的字号、颜色、圆角与时长，选中态改为强调淡底；本地打包 Inter 与 Geist Mono（中文与系统回退不变，终端仍用系统等宽），字重与标题字距进令牌；五级中性面、四阶墨、逐级投影与 8 / 12 / 16 圆角，对比度按新面重算（#589 #591 #594）。
- 开屏动画跟随屏幕刷新率逐帧播放，卡顿时暂停而不跳段（#497）。
- 终端跟随深浅色主题，新增「始终深色」配色偏好（#504）；多个视图同看一个终端时查询应答只收一份，只看的一端不再抢租约与窗口尺寸（#522）；第二端加入时不再把未量过的 80×24 报给 core，已有的端不再整屏重绘（#628）；session-host 代答条件与回放半截序列修复（#568）。
- SaaS 准入：在按团队准入之上，分享来的来源记下所属团队，团队只从接收方自己的云得出，侧栏按团队分组（#540 #554，迁移 0054）；个人空间访客按只带 role 的断言免邀请准入（#502）；新设备待信任时上报云端（#511 #558）；SaaS 来源的会话限寿一小时，授予收窄及时生效（#559 #566，迁移 0055）；识别云端版本门的错误码 `source_core_outdated`，提示主机版本太旧（#622）。
- 云端控制台：设备码批准与 `/j/` 的 SaaS 分支、个人空间、团队、授予、设备信任与团队链接、用量与计划（只读）、审计各页，运营后台第一版；core 支持 Armadra 云设备码登录与登记到空间，分享弹层可直接授予与邀请（#513 #524 #525 #526 #529 #530 #531 #532 #533 #534 #539 #543 #544 #545 #548 #549 #550 #615 #629）。
- SaaS 主机页：桌面 / 服务器壳打开 Armadra 云远程服务，控制台 `/h/<主机>` 直接进主机，访客落到 `/h/`；主机侧分享链接、CLI 设备码登录与只绑定；控制台来源的 Trusted Types 与内容预览加固，HTTPS 控制台来源修复（#590 #593 #595 #597 #598 #599 #600 #602 #604 #608 #609 #612 #616）。
- 设备背书：控制台可背书新设备，浏览器不能批主人的设备、不能取配对秘密；每次背书进「需要人处理」并推送给主人（#553 #557 #605 #610 #611，迁移 0056）。
- 中继：core 隧道写端改为与 Go 中继一致的公平调度（#567 #575）；托管页在主机隧道恢复后换新端到端通道重连（#574）；多标签页刷新令牌串行化（#523）。
- 修复：设置弹窗四周各留 48px，上限 1280 × 860（#514）；设置导航滚动条与面包屑对齐（#503）；小地图在浅色主题下不再偏深（#503 #578）；「从中转账号添加」不再列出本机（#618）；略超前的时刻显示「刚刚」（#617）；云对话框步骤与两处偶发时序竞争（#624）。
- 依赖与测试：清掉 `pnpm audit --prod` 的 high 与 critical，nodemailer 10.1.4，探针 electron 42.11.16；终端、配对与 Windows 用例去掉计时依赖（#480 #560 #561 #570 #576 #613 #619 #625 #627 #631）。

### 手机与平板

- 连接页「他人分享」按团队分小组（#540）。
- 设备背书进通知与推送，iOS 与 Android 认新的推送种类（#610）。
- 按钮与输入走触控档，粗指针下隐藏快捷键提示（#498 #589）。

## 0.10.0（2026-10-23）

版本统一：Armadra、armadra-cloud、armadra-agent 同为 0.10.0。随包 `@armadra/agent` 0.10.0 与平台协议包 0.10.0（协议 1.4）；配套的个人中转镜像 `armadra-relay` 0.10.0 换成 Go 实现，数据格式不变，可回滚到 0.9.3（见 armadra-cloud 0.10.0 更新记录）。

### 桌面 / 服务器

- 外观：新增窗口背景色板（素、花瓣、雾、草地、黄昏），只铺在侧栏与设置弹窗左栏，画布换同色调淡底；默认「素」与之前一致。macOS 新增「半透明窗口」开关；侧栏底下的系统材质改为跟随应用主题而不是系统主题（#477）。
- 界面间距层级：设计系统新增间距语义 token 与规则，设置、抽屉、对话框、登录与连接、工作流等页面按层级调整（#476）。
- SaaS 准入改为按团队与角色（协议 1.4）：团队成员可在已信任设备上背书新设备；每台 core 新增成员终端数与每工作空间 Agent 数上限，超出答 `limit_reached`，不影响主机 owner（#479，迁移 0053）。
- 云端控制台第一批：外壳、路由、通用页面状态与数据层（尚未对外开放）（#478 #481）。
- 探针与个人中转集成测试改用 Go 中继，每次增量构建，不再用陈旧二进制（#487）。

## 0.9.3（2026-10-23）

版本统一：Armadra、armadra-cloud、armadra-agent 同为 0.9.3。

### 桌面 / 服务器

- 新建 Agent 节点的视图跟随「Agent 默认视图」偏好：派发、team、open-agent、工作流与手动新建一致；偏好为会话时，走不了 ACP 但有转录的 Agent 也默认会话体，进程由 core 起，终端表面只附着；手动切换优先（#471）。
- 修复成员兑换后偶发 403：换票在途时先等它落地再交出 CSRF 令牌（#469）。
- 依赖：vite 8.2.4（#435），探针 electron 42.11.3（#455）；随包 `@armadra/agent` 与平台协议包 0.9.3。

## 0.9.2（2026-10-23）

版本统一：Armadra、armadra-cloud、armadra-agent 同为 0.9.2。

### 桌面 / 服务器

- 权限确认提醒重做：「本次允许」为唯一主按钮并获焦点，「始终允许」降为次要，拒绝与允许分隔；命令等宽、可展开；数字键直答，读屏播报；审批卡、提问卡、只读分享页、节点头部共用一个外壳（#459）。
- 派发的 Agent 节点与手动新建一致，默认会话视图（#457）。
- 全站骨架屏与加载态统一：短于 200 ms 不出骨架，有缓存先显示，错误 / 空状态统一，遵守减少动效；修复浅色主题首帧闪深色（#461 #463 #464 #465）。
- 画布终端：程序开启键盘协议后 Ctrl+Enter 发送 CSI-u，配合 ama 的「打断并立即发送」（#467）。
- 随包 `@armadra/agent` 0.9.2（Ctrl+Enter 打断并立即发送），平台协议包 0.9.2。

## 0.9.1（2026-10-22）

版本统一：Armadra、armadra-cloud、armadra-agent 同为 0.9.1。需要中转 armadra-cloud ≥ 0.5.0。

### 桌面 / 服务器

- 会话时间线：ACP 与终端驱动的 Agent 统一为同一份时间线（快照 + 增量同步，序号去重），重连、恢复、多端同看不丢不重不乱序（#425 #434 #439 #445 #450 #453）。
- 渐进式状态：启动各阶段、恢复历史、思考、调用工具（带工具名）、等待审批 / 回答、输出中、完成 / 出错，所有视图共用同一显示规则（#433）。
- 内容转换：计划、差异、工具终端输出、思考（默认折叠）、图片、资源链接、音频的结构化展示；工具输入不再贴原始 JSON（#432）。
- 终端驱动的 Claude Code、Codex、OpenCode、Pi / OMP、Copilot、ama 从转录生成结构化内容；节点可在「会话 / 终端」之间切换；未人工命名的节点用 Agent 报的标题（#440 #443 #442 #448 #450）。
- 加载性能：打开 300 回合会话 2.1 s → 0.43 s；流式输出不再积压，期间无长任务（#426 #431 #432 #442 #451）。
- 下线旧接口 `acp.update` / `acp.log`，协议 minor 49（#453）。
- 随包 `@armadra/agent` 0.9.1，平台协议包 0.9.1。

### 手机与平板

- 焦点页与只读分享页读同一份时间线，分享页不再轮询（#442）。

## 0.9.0（2026-10-20）

版本统一：Armadra、armadra-cloud、armadra-agent 自本版起共用一个版本号。需要中转 armadra-cloud ≥ 0.5.0（`https://relay.armadra.com` 已升级）。

### 桌面 / 服务器

- 画布右上新增「节点与进度」：列出当前画布节点（按分组，Agent 带状态），点行看详情并定位（#417）。
- 随包的 `@armadra/agent` 升到 0.9.0，平台协议包升到 0.9.0（协议 1.3 不变）（#419）。
- 打包后启动时钥匙串子进程提前退出不再导致 core 崩溃（#415）。
- 夜间配对探针补全失败现场（#420）。

## 0.6.2（2026-10-17）

修复版。

### 桌面 / 服务器

- Codex 在默认沙箱里也能使用画布工具：画布启动 Codex 时挂上 armadra 工具服务，沙箱与全局配置不变（#412）。
- Copilot 1.0.9x 的成本按逐请求 token 统计，非高级模型不再为空（#411）。

## 0.6.1（2026-10-17）

修复版。

### 桌面 / 服务器

- 新建 Agent 节点不再误显示「已退出」：工作空间晚到时补建会话，创建失败显示「启动失败」与原因，后台失败时回收已起的进程（#398）。
- 退出应用时一并结束 tmux 与全部会话进程；启动时清理旧版本留下的孤儿 tmux。应用内更新与崩溃仍保留会话（#401）。
- 连线更柔和：拐角改为平滑曲线，同组派发只显示一个标签，主干与标题栏保持间距（#399）。
- 界面清理：节点标题栏只留名称、状态点、关闭与更多；资源面板折叠空闲项；设置页去掉复述性说明；连线关系统一为「共享上下文 / 派发」；浏览器页侧栏不再预留窗口按钮位置（#405）。
- 通知只提醒需要人处理的事（等待审批、等待回答、出错、交接待确认），按工作空间 → 画布 → 节点分组，点击定位；移除「后台完成通知」（#404）。
- 各家 CLI 的 hook 与 skill 试运行修复：OpenCode 节点停在运行中、Pi 在 ACP 下找不到 armadra-hook、OMP 会话索引与成本归属（#409）。

### 手机与平板

- 通知新增「等待回答」「出错」推送，不再推送「已完成」（#404）。

## 0.6.0（2026-10-17）

功能版本。经中转的连接改为端到端加密，需要中转 armadra-cloud ≥ 0.4.0（`https://relay.armadra.com` 已升级）。0.5.x 需手动安装一次本版本，之后可在应用内更新。

### 桌面 / 服务器

- 应用内更新：关于页显示版本历史，下载校验（sha256 + minisign）后重启替换，只升不降（#289–#292）。
- 端到端加密：经中转只走加密通道，中转读不到内容；每台设备一把设备钥，新设备经扫码、已信任设备背书或本机核对 6 位码接入；访客链接带电脑身份指纹（#368、#373、#384）。
- 远程访问重设计：侧栏「这台电脑 / 我的其他电脑 / 他人分享」；一个开关「允许其他设备访问这台电脑」（仅局域网 / 局域网 + 互联网）；删除「切换服务」；画布与工作空间可直接分享，默认只读 7 天（#311、#314、#322、#348、#365、#370）。
- 会话分享：访客只读查看页，读写由 core 判断；修复整机分享后对方看不到内容；只读成员不能经导出写文件（#310、#320、#349）。
- 流量统计：按设备、账号、访客链接与类别统计经中转的请求与字节，远程访问页显示实时速率与趋势（#363、#371、#376、#382、#383）。
- 界面精简：远程机器只留 SSH；代码托管只留仓库、issue 与 PR；新建工作区三种来源；暂时隐藏凭据、用量、活动卡片、定时任务与工作流；快捷键可整体关闭（#300、#304、#305、#306、#307、#321）。
- 画布：工具用后保持选中；Agent 面板按画布分组；整理保证不重叠；连线绕开节点并标注关系（#302、#303、#323、#324）。
- 其他：Cookie 会话透明续期与到期前续期、下载改流式、协调者分派改为事件推送、内存越线提醒与逐台推送偏好、评论 Markdown 预览、托管配置可按工作空间、经中转的源断线后自动恢复（#343、#345、#344、#341、#346、#350、#392、#393）。
- 协议 minor 47，平台协议 1.3。

### 手机与平板

- 连接页两组与浏览器 `/j/` 访客直达；扫码加入端到端通道；流量统计存原生存储；修复深链冷启动空白（#312、#358、#373、#385）。

## 0.5.1（2026-10-11）

修复版。仓库迁到 GitHub 组织 AMA-Link（旧地址自动跳转）。

### 桌面 / 服务器

- 通行密钥：注册时只提供 EdDSA / ES256 / RS256，修复运行在 Node 24 上时浏览器登记后量子密钥、注册返回 409（#277）。
- 服务器镜像改用 Node 24（`node:24.21.0-bookworm-slim`），发布到 `ghcr.io/ama-link/armadra-server`（#277、#278）。
- 启动动画：兜底定时器在页面环境拆除后到达时不再抛错（#277）。
- 协议包与开发环境的中转、控制面镜像对齐 armadra-cloud 0.3.10（#283）。

### 手机与平板

- GitHub Release 开始附带签名的 Android 安装包 `armadra-mobile_<版本>_android.apk`（#280）。

## 0.5.0（2026-10-10）

功能版本。中转 `https://relay.armadra.com`（armadra-cloud 0.3.10）缺省不再要求人机验证。

### 桌面 / 服务器

- 设置 → 远程访问 → 中转账号可「修改口令」：成功后该账号其他设备下线，本设备保持登录（契约 §63，#265）。
- 人机验证弹窗：修复桌面端空白与闪烁（页面来源 `http://127.0.0.1:<端口>` 未被允许嵌入）；加载失败只提示一次并可重试；中转不要求验证时不弹窗（#267）。
- Windows：运行产物读取用精确文件号比对，修复祖先目录被 junction 替换时未拒绝（#270）。
- 协议 minor 36。

### 手机与平板

- 同上：修改中转口令入口。

## 0.4.0（2026-10-10）

功能版本。中转改为部署在 Cloudflare：`https://relay.armadra.com`（armadra-cloud 0.3.9 起）。

### 桌面 / 服务器

- 远程服务登录支持 Turnstile 人机验证：中转要求时先弹出验证再提交口令，令牌带 `action=armadra-login`；`challenge_required` / `challenge_invalid` 有明确提示（契约 §62，#258、#260）。
- 服务重命名与服务端默认名：选择服务页与远程访问每行可改名（只存本设备），主机名称可在本机服务设置，中转经 `/.well-known` 提供 `name`（迁移 0046，契约 §61，#257）。
- 协议包 0.3.5（平台协议 1.2），协议 minor 35。

### 手机与平板

- 同上：添加连接时的人机验证与服务改名。

### 工程

- ESLint 堆上限调高，CI 不再在 lint 时内存溢出（#262）。

## 0.3.0（2026-10-10）

三端统一版本线的第一个版本：桌面、服务器壳与手机 / iPad App 同为 0.3.0（App 此前为独立的 1.1.0）。中转需 armadra-cloud 0.3.0（镜像 `ghcr.io/owlbay/armadra-relay:0.3.0`）。

### 桌面 / 服务器

- 分享范围：整台主机 / 工作区 / 会话，可设只读；只读在 core 侧强制，终端输入、画布修改与文件写入一律拒绝（迁移 0045，契约 §60，#252）。
- 账号与共享、设备与会话显示签发来源并按来源分组（#246）。
- Claude Code mod：输入框上方横条（上下文 / 派发对象与待收消息）、消息到达提示、状态栏画布名、设置页显示挂载状态（契约 §58，#249）；`/armadra-post`、`-inbox`、`-ack`、`-send`、`-team`、`-open`、`-list` 斜杠命令，ACP 会话同样挂载（契约 §59，#248）。
- 协议包 0.3.0 / 平台协议 1.1；协议 minor 33。

### 手机与平板

- 版本并回统一版本线，构建号继续递增（#247）。
- 分享对话框支持选择范围与只读（随桌面）。

### 工程

- 版本规则：修订号为缺陷修复、次版本为功能、主版本为特大更新，任一端升级时其他端下次对齐（#247）。
- design-showcase 减少动效检查等画面稳定后再比对（#251）。

## 0.2.6（2026-10-10）

多端切换、多中转与附件。中转仍用 armadra-cloud 0.2.1。

### 桌面 / 服务器

- 服务选择页：手机与 iPad 启动先选服务；三端设置与命令面板可「切换服务」，桌面可在新窗口打开另一服务（#240，#229）。
- 一个主机多条到达方式：经多个中转挂同一主机时凭据互不覆盖、切换不再新增设备（迁移 0044，契约 §55，#237）。
- 画布 Agent 粘贴 / 拖入图片与文件：终端上传到会话主机并插入路径；ACP 按能力发送图片与资源附件（契约 §56，#241，Closes #226）。
- 终端在节点外松开鼠标时选区正确结束（#235，Closes #227）。
- Claude Code ≥ 2.1.293 额外挂 armadra-mod：进程内上报状态、状态栏显示节点；低版本与安全模式自动降级（契约 §57，#238，#230）。
- 协议 minor 29；中继心跳用例稳定（#243）。

### 手机与平板

- 启动先进入「选择服务」，设置里可切换服务。
- 同一主机经多个中转的到达方式分开保存，连接表升级 v2。
- ACP 会话可附图片与文件。

## 0.2.5（2026-10-10）

性能、终端与 CLI 兼容。中转仍用 armadra-cloud 0.2.1。

### 性能

- Runtime 资源采样改为异步加超时、每轮一张进程表，事件循环最长卡顿由 90–237 ms 降到 6–14 ms；新增 `GET /api/diagnostics/runtime`（契约 §54，#221）。
- 离屏内存采样降频生效；系统内存压力通知页面回收；WebGL 隐藏终端 30 秒后归还名额（#219）。
- 终端分阶段生命周期：平移离屏 60 秒断开显示连接，10 分钟释放前端实例，会话保留；离屏共享调度器与背压（#222）。
- 渲染方式 DOM / WebGL / 自动与缩小时限帧（实验）进「终端外观」（#224）；终端内存探针与基线进夜间检查（#220）。

### 终端与画布

- 支持 OSC 7501 程序状态与 OSC 9;4 进度（契约 §53，#217）。
- 连线随两端相对位置选边（#213）；小地图收起钮悬停显示、连线按画布样式绘制（#218）。

### Agent CLI

- Codex 启动不再出现 hook 信任与内嵌模式两条警告，不写用户配置（#214）。

### 手机与平板

- 版本号由 App 的版本与构建号生成（iOS `MARKETING_VERSION` / `CURRENT_PROJECT_VERSION`，Android `versionName` / `versionCode`），修正 iPad 上一直显示 0.2.0；设置 → 关于显示 App 与主机版本、协议兼容提示（#225）。

### 工程

- nightly 修复：打包后 core 关停顺序与超长 socket 路径、iOS 用例、Windows 保活探针（#208、#215）；issue / PR 中英模板与需求流程（#212、#228）。

## 0.2.4（2026-10-09）

设置重组、Agent 连线与启动体验。中转仍用 armadra-cloud 0.2.1。

### 改进与修复

- 设置：弹窗按窗口比例放大不再封顶；导航重组为 8 组，每页标明作用范围（本设备 / 主机 / 账号）；新增「默认」「终端外观」（字体从本机等宽字体选择）；集成并入「Agent CLI」，SSH 与执行主机合为「远程机器」，远程服务与对外服务整合为「远程访问」「设备与会话」；旧入口与深链自动跳转（#202、#205）。
- Agent 连线：上下文线与派发线按类型分色（上下文为专用色，派发取簇色）；所有节点四边各一个连接点；修复界面改主从方向后投递授权不跟随（#200、#204）。
- 布局方向：纵向 / 横向两种（缺省纵向），整理时主 Agent 居中于其子 Agent；小地图按类型与派发簇着色，缩放加 −/+（#200、#204）。
- 删除「新建 Agent」向导；「派生」改为直接建从，从连接点拖到空白处弹出创建菜单（#204）。
- ACP 创建提速：节点出现即可输入，阶段提示，`session/new` 60 秒超时，菜单打开时预启动（契约 §51，#206）。
- 同时启动多个同类 CLI 时按配置目录排队，失败自动重试一次并可手动重试（契约 §52，#201）。
- 注入只认本产品命名，不再识别旧别名（契约 §13.5，#203）。
- 协议 minor 24。

## 0.2.3（2026-10-08）

修复版。

### 修复

- 集成与启动迁移只认本产品自己写入的 hook、技能目录与指令块；其他工具的注入不再展示、修改或删除，启动迁移不再写用户 HOME，执行主机上的 Worker 不再改 Codex 配置（#198）。

## 0.2.2（2026-10-08）

界面与多端体验修整。中转仍用 armadra-cloud 0.2.1。

### 改进与修复

- 设置 → 集成：每家一张卡片、固定五行；适配器与 CLI 都可一键安装 / 重装 / 恢复上一版本（OpenCode、Oh My Pi、GitHub Copilot、Pi 等），只跑 `npm i -g`、不写 CLI 配置（契约 §47，#193）。
- 在画布中创建 Agent：按驱动报告可用性，节点菜单「派生 Agent…」；Pi 的 ACP 适配器标为仅终端视图（契约 §48，#193）。
- ACP 会话视图：按协议内容分类展示，复制、编辑后重发、重新生成、停止、看 diff、打开文件、计划、图片与资源链接、`/` 命令与用量；会话内可选中、点击，不再拖动画布（契约 §49，#196）。
- 设置弹窗按视口比例；节点头的徽标与按钮常显、样式统一（#192）。
- 画布整理：组、导入批次、白板对象按整块移动，保持原顺序；主 Agent 在左、子 Agent 在右侧等距对齐；可只整理选中，一次撤销；导入两个以上对象自动成组（#194）。
- 多端：新端加入不再让其他端的终端整屏重绘、被压成手机尺寸；身份通知分级，续期不再全量重取；丢失租约只切只读、不重载（#195）。
- CI：runs 编排测试按平台注入、controller 通道先读完请求体再回复（#191）。

## 0.2.1（2026-10-07）

个人中转模式补齐。需要配合 armadra-cloud 0.2.1 的中继（镜像 `ghcr.io/owlbay/armadra-relay:0.2.1`）。

### 修复与补齐

- iPad 经中转发消息偶发「这一轮没有完成」：中转、云端与 core 的 HTTP 空闲 keep-alive 统一 75 秒；中转限流与预检缓存按真实使用放宽（#184、armadra-cloud#11）。
- Agent 回合对账：提示带 `clientTurnId`，core 去重；网络失败先确认再判，重连后补读断线期间的回合（契约 §39.9，#185）。
- 远程访问时的设置页：只对本机有效的项隐藏或禁用，不能停用本页正走的连接；中转托管页刷新不丢登录（#186）。
- 手机：推送点开切到对应主机，经中转时显示中转不可用提示，访客令牌不再覆盖主人（#187）。
- 媒体与下载：短期媒体票加 Range，视频音频边下边播，经中转同样可用；图片与文本设大小上限；语言会话断线后持续重连；同一中转上两台源不再共用凭据（契约 §37.4，#188、armadra-cloud#12）。
- 测试：多源探针全部经中转，新增 WebKit 往返探针。

## 0.2.0（2026-10-07）

0.1.0 之后的第一个版本。0.1.0 是 Tauri 壳加 Rust Runtime / Go Host；0.2.0 起只剩一份 TypeScript core，由 Electron 桌面壳与无窗口服务器壳装配，页面仍是同一份。

### 兼容性

- `minimumInstalled` 仍为 0.1.0：迁移只新增（0001–0013 与 0.1.0 逐字节相同，新增到 0041），0.1.0 的数据库可以直接升上来。
- 随桌面壳打包的 `@armadra/agent` 为 0.6.8，宿主 API 版本 1。
- `GET /api/agents` 的行不再有启动兼容字段 `launchWords` / `launchArgs`（从没有公开版本带过旧启动格式），页面只经 `launcher` 拼行。
- ACP 入口实测通过的版本：claude-agent-acp 0.85.1 起、pi-acp 0.0.34 起；其余五家（codex-acp、opencode、omp、copilot、ama）还没有真跑记录。

### 架构与壳（#5–#13）

- 桌面壳换成 Electron；Runtime 与 Host 合并为 Electron-free 的 TypeScript core（`apps/desktop/src/core/`），新增无窗口的服务器壳 `apps/server`。
- 远端执行主机：SSH 终端里的 Agent 拿到画布注入，远端的 Git 长操作、文件监听、语言服务、资源采样与交接都经执行主机上的 Worker。
- 节能休眠：空闲的 Agent 会话结束以释放内存，聚焦、投递或计划冷启动时用 CLI 自己的 resume 接回。
- `canvas team` 一次组一队 Agent；`open-agent` / 成员可各带一条 worktree。
- 浏览器节点的 Agent 工具补强（无障碍快照、hover / drag / fill / pdf、多选、穿 shadow root、整页截图）。
- 成员权限：组管理员管自己的组，只读共享、写租约与接管按权限判。
- Hook、技能与画布说明只在画布启动时注入，不再写全局配置；Gemini CLI 退役。
- CLI 协作第一部分：投递前的画面门、通信与共享上下文。

### 画布启动器（#14–#19）

- 启动行统一经 `run/<cli>` 启动器与委托垫片拼出，节点终端只带垫片 PATH；`/api/agents` 答 `launcher`。
- Codex 改用会话旗标，不再写信任记录；迁移 v2 清掉旧信任记录。
- Windows 启动器 `armadra-launch.exe`。

### Agent 与 ACP

- ACP 传输与适配器表（#29），会话视图页面（#37），ACP 作为同一节点的另一种驱动、与终端共用行 / 代次 / 租约 / 休眠（#51）。
- 第七个内置 Agent ama 与宿主适配器（#35）；`@armadra/agent` 升到 0.6.5（ACP 会话带画布 MCP，#52）与 0.6.7（宿主注入的 runner，ama 可以给 ama 派任务，#71）。
- `armadra-hook mcp`：stdio MCP，工具表与 `armadra-hook canvas` 一致（#44）。
- 画面门补齐，计划投递也经过它；未登记的选择菜单一律拦下（#38）。
- 节点凭据：多账号第二阶段，启动器按需兑换，节点 shell 里只有引用（#30）。
- `HostApi.runners` 与 `wait` 动词（#63）；输出到画板与新建 Agent 向导（#48）。
- Agent 权限角色：operator 驱动与审批自己起的终端，ACP 与工作流按对象落到画布（#64）。
- 跨主机交接与 Worker 舰队（#42）。

### 协作与工作流

- 实时协同：core（#32）、页面绑定与在线光标（#50）、评论与提及，Agent 可读评论（#56）。
- 工作流引擎：草案、模板、运行与关卡（#36）；工作流页面、再运行与定时（#65）。

### 账号与安全

- 身份加固：口令策略、限流锁定、passkey、TOTP（#34）；安全页面：会话 / 设备、MFA、审计、两步登录（#61）。
- OAuth / OIDC / SSO：GitHub 与通用 OIDC（#39）。
- 安全收尾：泄露口令检查、公网加固、安全审查（#73）。
- 出站地址表与用量端点政策（#40）；密钥后端按平台补齐（#25）。
- 同浏览器多窗口不再互相作废 CSRF（#58）。
- 桌面壳不再放行回环匿名请求（安全审查 L9，#114 与 G5-28）：core 回环监听上的每一条 `/api/` 与每一条 WebSocket 都要会话，本机别的回环端口上的网页与不带凭据的本机进程一律 401。桌面页面的请求带票据换来的 Bearer、流先换一次性票，托盘用自己的会话；只有设了 `ARMADRA_LOOPBACK_OWNER=1` 的裸 core（探针、`armadra.sh run web`）照旧放行。
- 依赖安全告警修复：undici、brace-expansion、ip-address、hono、fast-uri、dompurify（#46）。

### Gateway、推送与手机

- Gateway core：本地 CA、配对载荷、Bearer 模式与 `/api/gateway`（#31）；桌面 Gateway 设置页与配对（#47）。
- 推送 core：Web Push、APNs / FCM 直连与端到端加密中继（#33）。
- 移动网页连接页与手机细节（#62）；Capacitor 手机壳：iOS / Android 原生端，钥匙串、指纹钉扎、扫码、推送解密、深链（#68）。

### 平台、发布与运维

- 签名、公证与自动更新端到端；本地构建不自动更新（#53）。更新链路修正与通道（#41）。
- 服务器部署：镜像、内建 ACME、公网部署指南、备份与升级（#54）；服务端性能基线与执行主机舰队视图（#55）。
- Linux 打包验证与夜间冒烟（#57）；Windows 真机验收包与启动器凭据兑换（#66）。
- 分发渠道与第三方声明（#67）；可选崩溃上报（#59）。
- 界面：设计系统 token 与基础件（#24）、设计展示页（#43）、存量界面两轮套用（#49、#72）。

### 个人中转与远程服务（#131–#181）

- 个人中转：桌面与服务器壳经出站隧道登记到自建中转（自签 TLS 加指纹钉扎、账号口令登录），手机与浏览器经中转访问同一台主机；中转托管页面（#143、#148、#152、#169、#170）。
- 客户端源表与「远程服务」设置页：添加、登录、分享本机，侧栏按源分组并可拖动排序；地址错误给出具体提示（#138、#144、#171、#181）。
- 分享链接：可多次使用、就地可见、复制、撤销与改备注；桌面系统分享菜单（#145、#149、#175、#181）。
- 页面多源：一个标签页同时挂多台主机，查询与 store 按源区分，切源不串，中转停了单独提示；手机多连接与扫码挂载（#139、#141、#142、#178）。
- 安装包带服务器壳，`Armadra serve` 无窗口启动（#157）；单实例锁、撤销时清理中转侧记录（#154）。

### 接口与契约（#136–#182）

- 全部域迁到 oRPC 契约（§34–§43），旧路径保留并由对偶测试核对逐字节一致；控制面 WebSocket `/api/ws`，语言会话保持独立连接（§35.6）；错误码注册表补齐（#136、#146、#147、#150、#151、#153、#155、#158–#162、#164、#182）。

### 其他修复（#115–#182）

- 回环请求全部要会话（#116、#117）；GitLab / Gitea 补齐：子组、变基、合并方式与检查通过后合并（#115、#118、#179）。
- 新建 Agent 只选 Agent 即创建，目录跟画布走（#122、#168）；ACP 适配器安装与重装入口（#173）。
- 钥匙串长密钥被截断导致远程服务登录 500（#172）；「谁读过我」清单为空（#156）；资源抽屉显示不全（#124）。
- iPad 状态栏、窗口控件与浮层按安全区让开（#174、#180）；下载改为流式、浏览器画面背压（#180）。

### 工程

- 共享层、core 骨架与契约节（#22、#23、#27）；CI 端到端分档、每条一个清单文件（#26、#57）；本地 dev-stack（#28）。
- 真 CLI 端到端 C 档探针与运行手册（#70）；探针一律用临时 HOME（#69）。
- 端到端稳定性修复（#45、#60、#74）。
- macOS 上无头 Chromium 关掉 GPU，修掉 CI 虚拟机里浏览器偶发整体冻住；CDP 线路追踪与卡住时的现场采集；update-e2e 进程树清理（#76）。
- 真 CLI 端到端探针：Claude / Codex 前提改为可选、`--preflight` / `--setup-only`、TUI / ACP 只跑选中的家、信任对话框等选项画出再答；实跑通过 claude-agent-acp 0.85.1 与 pi-acp 0.0.34，记入兼容表（#77）。

### 已知限制

- 证书与发布源要由维护者提供；没有时发布按「未签名」处理，系统首次安装会警告。
- 手机壳不随本版上架商店。
