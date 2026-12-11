# Agent 适配与低干扰协作

Armadra 启动真实 CLI，保留各 CLI 的账户、模型选择、工具策略与会话格式。协作层只负责节点身份、链接范围、消息和可读上下文；不把一个 Agent 的系统提示词复制给另一个 Agent。

## 七种 CLI

| CLI            | 启动提示（`promptMode`）                     | 恢复指定会话                        | 状态通道           | 非默认权限模式               |
| -------------- | -------------------------------------------- | ----------------------------------- | ------------------ | ---------------------------- |
| Claude Code    | 位置参数（`argv`）                           | `--resume ID`                       | 命令 Hook          | auto-edit / full-auto / plan |
| Codex          | 位置参数（`argv`）                           | `resume ID`                         | 命令 Hook          | auto-edit / full-auto / plan |
| OpenCode       | `--prompt TEXT`（`flag-prompt`）             | `--session ID`                      | 插件               | 暂仅 CLI 默认                |
| Pi             | 位置参数（`argv`）                           | `--session PATH_OR_ID`              | 进程内扩展         | 仅 CLI 默认                  |
| Oh My Pi       | 位置参数（`argv`）                           | `--resume ID`                       | 进程内扩展         | auto-edit / full-auto        |
| GitHub Copilot | `--interactive TEXT`（`flag-prompt`）        | `--resume ID`                       | 命令 Hook          | auto-edit / full-auto / plan |
| ama            | 位置参数（`argv`）                           | `--resume ID`                       | 宿主适配器         | auto-edit / full-auto / plan |
| Antigravity    | `--prompt-interactive TEXT`（`flag-prompt`） | 终端不接回（ACP 用 `session/load`） | OSC 7501（仅展示） | auto-edit / full-auto / plan |

`ama` 是 Armadra 自己的协调 Agent（随包的 `@armadra/agent`），见下文「协调者与 runners」。

**Antigravity（`agy`）是第一个没有画布注入的内置 CLI，Grok Build（`grok`）是第二个（G1：状态源与注入在 G2）**（契约 §120）：它的 `--settings` 不收 hook 与 MCP，也没有单次生效的插件旗标，Armadra 不为它写任何用户文件。终端里只有 OSC 7501 的展示级状态（工作中 / 等审批 / 完成），没有会话 id 和状态来源，所以协作投递、派发与休眠续接只在 ACP 下可用。零写入的 hook（`--add-dir` 加载 `.agents/hooks.json`）实测加载得了，但 agy 把工作区按路径字典序排，我们的目录可能排在项目前面而成为主工作区（模型会把文件写进去），所以终端 agy 不注入、只到展示级，原因与三回合实测表见契约 §120。ACP 下 agy 会自己缓存 `~/.gemini/antigravity-cli/mcp/armadra/`：Armadra 不写也不清理，卸载后可手动删。

「启动提示」这一列只描述**人**在这里敲一条带提示词的启动行时会拼成什么。Agent
新建的节点不走这一列：`canvas open-agent` 的启动行从不带提示词，第一条任务由
`--task` 经投递队列在节点报出第一条空闲之后投进去（[Agent 投递设计 §8](../design/agent-delivery.md)）。
自定义 Agent 可以用 `promptMode` 覆盖 base 的形状，第三种取值 `stdin-after-start`
的意思是「永远不上命令行」。这张表与 `packages/shared/src/agents.ts`、
`core/agent/registry.ts` 三方一致，由 `launch.test.ts` 的一条用例守着。

Gemini CLI 于 2026-09-19 从产品移除（迁移 `0014_retire_gemini.sql` 清理其会话索引、状态、Hook 安装记录与终端节点上的 agent 绑定）。恢复能力表示可以正确构建已有会话 ID 的启动命令；会话索引覆盖六种 CLI（[CLI 协作](../design/cli-collaboration.md) §3）。六种 CLI 都能启动、选择模型、连接节点、主动读上下文、使用收件箱；子 Agent 与额度这类没有实现的能力不显示。CLI 自身扩展提供的工具能力与 Armadra 的适配能力是两件事。

Pi 的 `--resume` 打开选择器；指定会话要用 `--session`。OMP 的 `--plan` 选择规划模型，而 `--plan-yolo` 会自动执行规划，因此不能将它们冒充只读计划模式。Copilot 的 `-p/--prompt` 会进入非交互模式并在完成后退出，这里使用 `--interactive`。不支持的非默认权限模式会在启动前明确报错，不静默降级。设置页和终端菜单只提供有对应参数的权限模式；新建节点会采用保存的默认权限。

节点头部的「更多 → 模型」只对求交集后仍具备 `supportsModelSelection` 的 Agent 出现，选项先问 CLI 自己（`--help` 里的别名或它的配置），再补公开的模型目录（按发布日期倒序），最后才是内置兜底，不凭名称推断；选完写进节点数据、下一次启动才带上 `--model`，当前会话既不重启也不受影响。CLI 版本探测（`<launchCmd> --version`）失败时能力为 unknown，菜单不出现，不做名称推断。终端节点在首个 Hook 回合后按占位标题自动命名一次，人工改名即锁定，详见 [Agent 自动化设计 §8](../design/agent-automation-design.md)。

2026-09-13 用真实 CLI 跑过 Claude Code 2.1.260、Pi 0.84.4、OMP 18.1.8、Copilot 1.0.8x 的完整集成（`pnpm agent:smoke`，
见[开发指南](./development.md)）：装一次 → 事件到达 → 动词可用 → 卸载后干净。两个没跑通，但都不是卡在安装上：
Codex 0.153.4 装完弹「Hooks need review」（`trusted_hash` 与该版本不再匹配，见 [设计 §8.3](../design/agent-integration.md)），
OpenCode 本机入口 npm postinstall 未执行、根本启动不了（当时的 Gemini 结果已随其移除不再记录）。
2026-09-06 曾跑过 Pi / OMP / Copilot 的状态通道；2026-09-05 核对了它们的 `--help`，并参照 [Pi 官方源码](https://github.com/earendil-works/pi/tree/main/packages/coding-agent)、[OMP 官方项目](https://github.com/can1357/oh-my-pi)、[Copilot CLI 官方参考](https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-command-reference)、[OpenCode CLI 官方参考](https://opencode.ai/docs/cli/)。OpenCode 本机入口执行返回 permission denied，因此该提供商参数由官方文档核对，未声称本机交互验证成功。发现器会检查 Unix 执行权限，不再只因路径上存在普通文件就标记已安装。

## 状态通道与来源徽标

节点头部的状态（RUNNING / NEEDS YOU / DONE）与自动化调度的空闲判断，
都来自同一件事：CLI 自己告诉 core 它在做什么。这条通道按 CLI 分两种形式，能力完全相同：

| 形式       | CLI                         | 怎么交给 CLI（只在从画布启动时）                                                     | 怎么工作                                                             |
| ---------- | --------------------------- | ------------------------------------------------------------------------------------ | -------------------------------------------------------------------- |
| 命令 Hook  | Claude Code、Codex、Copilot | Claude `--settings`，Codex 每个事件一个 `-c hooks.<Event>=…`，Copilot `--plugin-dir` | CLI 每个事件调一次 `armadra-hook`，它连 core 的本地 socket 回报      |
| 进程内扩展 | Pi、Oh My Pi                | `--extension` / `--extension=` 指向数据目录里的 `armadra-status.ts`                  | 生成的 TS 扩展在 CLI 进程内连同一个 socket，不 fork 进程             |
| 插件       | OpenCode                    | 节点终端的 `OPENCODE_CONFIG_DIR` 指向数据目录里的配置目录，插件在其 `plugins/`       | 插件在 CLI 进程内连同一个 socket，连不上时才退回 fork `armadra-hook` |

进程内扩展**不比**命令 Hook 更可信：两者用同一个 bearer、同一份每节点令牌、同一条终端绑定发同样的请求，
core 分不出也不会因此多给任何权限。区别只是省掉每个事件一次 fork。

## 集成：只在画布内注入

Hook、技能（`SKILL.md`）与画布说明是一组**注入产物**，生成在 `<数据目录>/integration/<cli>/`，由同目录下的启动器 `run/<cli>` 在 CLI 启动时交给它：画布节点的启动行是 `<launcher> <程序> <旗标>`，启动器路径由 `GET /api/agents` 每行的 `launcher` 给出（契约 §13.1），注入只在环境里有 `ARMADRA_NODE_ID` 时追加；在画布外重跑同一行、或用户自己启动的 CLI 什么都看不到。各 CLI 的参数与恢复时的行为见 [画布内注入](../design/canvas-only-integration.md) §3，启动器见 [画布启动器](../design/canvas-launcher.md)。修订号仍是 `INTEGRATION_REVISION`（`<Hook 修订>×100 + <技能修订>`），变了就在下一次启动时重写产物；Hook 事件契约（`HOOK_CLIENT_REVISION`）不随之变。

数据目录之外不写任何文件：Codex 的 Hook 信任靠启动器在 `-c` 层里带的信任记录（`hooks.state`），画布内的 Codex 以内嵌模式运行（`-c features.daemon_auto_start=false`），启动时不打警告。启动不改用户 HOME 下的任何文件：一次性迁移只清数据目录里旧安装器的标记，记在 `<数据目录>/integration/global-migration.json`（`version: 3`）。旧版装进各 CLI 全局配置的东西列在集成页，用户点「清理旧版」才处理。集成页没有「安装 / 卸载」，只有「重新生成」。

### 旧残留与清理

本产品旧版本留在 CLI 全局配置里的东西不会自己消失：程序是我们 Hook 客户端 `armadra-hook`（含开发构建）的
Hook 条目与状态行、调用它的状态模块 `armadra-status.*`、Copilot 的 `hooks/armadra.json`；技能目录 `armadra`、
`armadra-canvas`、`armadra-linked-context`（`SKILL.md` 带我们的修订号尾注或调用我们的客户端）；全局
`AGENTS.md` / `CLAUDE.md` 里的 `armadra:skills` 标记块；以及与我们的条目同在时 Codex `hooks.json` 顶层的
`version`——Codex 用 `deny_unknown_fields` 解析这个文件，多一个陌生键，**整份文件的 hook
全都不跑**，包括用户自己的。

只认这些签名，而且只认 `armadra` 开头的名字：本产品改名前的旧名也不再认。其他工具也会往同一批文件和目录里装
Hook、技能和指令块，名字可能与我们的旧版相似；它们不出现在集成状态里，不出现在清理结果里，也不会被改动或删除。
交给 CLI 的每个名字（Hook 程序、技能、插件、状态模块、MCP 服务器、环境变量）都以本产品名开头，清单见契约 §13.5。

`GET /api/agents/{id}/integration` 的 `legacy.found` 列出这些条目，启动时**不改**任何 CLI 文件。真正动手的只有
设置页的「清理旧版」：先把要重写的文件备份成 `<file>.armadra-backup-<时间戳>`，只删我们的条目，其余原样写回。
报告给出 `{found, removed, kept, backup}`，只含我们自己的条目；`kept` 是我们的、但因旁边有用户文件而留下的那些。
旧技能目录不备份：里面是我们自己生成的说明书，没有用户的东西，而 `SKILL.md` 旁边多一个备份文件反而要教 CLI 忽略；
目录里若还有用户自己放的文件，只删 `SKILL.md`，目录留下并在 `kept` 里写明。指令文件只删标记块本身，
块外的每个字节原样保留（备份整份），块删空了的文件才删除。

清理之前，这些残留的后果是可以直接观察到的：Codex 启动时报 `failed to parse hooks config … unknown field \`version\``，
于是没有任何 hook 跑，节点头上的状态一直停在启动时的样子；而旧指令块让模型去跑旧版画布控制脚本。画布启动时若任一 CLI 有残留，顶部会有一条
通知条指向 设置 → 集成。

### 各 CLI 的配置目录覆盖

写到哪一个目录由各 CLI 自己的环境变量决定，Armadra 照抄它们的语义，不发明新的：

| CLI            | 变量                                                         | 语义                 |
| -------------- | ------------------------------------------------------------ | -------------------- |
| Claude Code    | `CLAUDE_CONFIG_DIR`                                          | 直接就是配置目录     |
| Codex          | `CODEX_HOME`                                                 | 直接就是配置目录     |
| GitHub Copilot | `COPILOT_HOME`                                               | 直接就是配置目录     |
| OpenCode       | `OPENCODE_CONFIG_DIR`，否则 `$XDG_CONFIG_HOME/opencode`      | 前者直接就是配置目录 |
| Pi / Oh My Pi  | `PI_CODING_AGENT_DIR`（OMP 另有 `PI_CONFIG_DIR` 与 profile） | 直接就是 agent 目录  |

这些覆盖变量都**不在**终端子进程的继承白名单里（`terminal/backend.rs::INHERITED_ENV` 只放行 `HOME`、`XDG_*` 等）。
也就是说：给 core 进程设了 `CODEX_HOME`（或 `COPILOT_HOME`、`CLAUDE_CONFIG_DIR`……），安装器会写到那个目录，
而画布上起的 CLI 仍然按自己的 `HOME` 去找——两边指向不同的地方，安装看起来成功但事件不会到。
六种 CLI 都是这个情况，不是某一个的问题；要重定向就改 `HOME`，`pnpm agent:smoke` 用的正是这个办法。

### Copilot 的 `notification`

`notification` 一个名字下面是四件事。官方文档页没有它（参考页只列八个事件），出处是 CLI 自己的 changelog 1.0.18：
该事件「fires asynchronously on shell completion, permission prompts, elicitation dialogs, and agent completion」
（<https://github.com/github/copilot-cli/blob/main/changelog.md>）。区分靠载荷里的 `notification_type`，
唯一有一手出处的取值是 `permission_prompt`（<https://github.com/github/copilot-cli/issues/2586>，其修复在 1.0.26
把它收窄成「只在真的向用户弹出提示时触发」）。

因此只有 `permission_prompt` 映射成 NEEDS YOU，其余一律不映射：shell 跑完不是节点的状态（跑它的那一轮还在跑，
`postToolUse` 已经说过了）；elicitation 对话大概也是「等你」，但没有任何出处给出它的 `notification_type`，编一个字符串
只会打在错的地方；agent completion 已经有权威事件 `agentStop`，而 `notification` 是异步的，晚到的那一条只会盖掉更新的一轮。

### 来源徽标

节点头部的小徽标说明这一条状态是怎么来的：

| 徽标      | 含义                                                       | 能满足空闲门吗 |
| --------- | ---------------------------------------------------------- | -------------- |
| Hook 上报 | CLI 的命令 Hook 报的                                       | 能             |
| 扩展上报  | CLI 进程内的扩展报的                                       | 能             |
| 终端观测  | 没有任何适配，core 只按终端有没有新输出猜的一个弱提示      | **不能**       |
| （没有）  | 还没有人报过。头部按「未知」显示，不当作空闲，也不当作忙碌 | 不能           |

「终端观测」只用于头部的弱提示与自动命名，永远不写进节点状态，也不能让自动化调度认为目标空闲——
猜出来的空闲会把提示词写进一个正在打字的终端。刷新页面后徽标仍在：会话列表和事件推送带的是同一个字段。

## 协作协议：armadra.mailbox.v1

协作默认按需读取。Agent 在终端里运行 `armadra-hook canvas help` 即得简短用法。六种 CLI 从创建它们的终端继承相同的节点身份，不要求先安装 provider hooks——上一节的适配只关系到状态与空闲门。

1. 在画布上连接两个 Agent 节点，确定允许共享的上下文范围。
2. 发送者完成阶段性工作后存一条短交接：结果、证据文件路径、需要对方判断的具体问题。
3. 接收者在需要协作时主动查看自己的收件箱。应用不自动粘贴消息、不按 Enter、不触发新一轮推理。
4. 接收者处理完后显式确认消息；读取本身不会消耗消息。

```sh
armadra-hook context list
armadra-hook canvas post --to <linked-node-id> --key review-1 --body '构建已通过。变更见 src/api.rs，请审查错误返回。'
armadra-hook canvas inbox --limit 10 --after 0
armadra-hook canvas ack --id <message-id>
```

`armadra-hook` 是随 Armadra 打包的 sidecar（macOS 在 `Armadra.app/Contents/MacOS/`），画布里开的每个终端的 PATH 末尾
都带着它所在的目录，环境里另有 `ARMADRA_HOOK_BIN` 指向它的绝对路径——技能里写的是裸命令名，shell 配置若整个重写了
PATH，模型按技能的说明改用 `"$ARMADRA_HOOK_BIN"`（2026-09-16 补：此前 sidecar 目录不在 PATH 上，打包版里模型按技能
跑 `armadra-hook` 只会得到 command not found）。

Windows 上装的是 `<数据目录>/bin/armadra-hook.exe`：一个控制台小程序，读旁边的 `armadra-hook.launch`（第一行
Electron，第二行 bundle），设 `ELECTRON_RUN_AS_NODE=1`，把调用方的命令行原样接上交给 Electron。以前的
`armadra-hook.cmd` 会经过 `cmd.exe` 再读一遍，正文里的 `&`、`|`、`%`、`^`、`"` 会变成别的命令；它仍写在旁边，
给还指着它的旧配置和没有 `.exe` 的构建兜底。带任意文本的参数另外都能从标准输入（`--body -`）或文件
（`--body-file <路径>`，`--task-file`、`--text-file` 同理）读，技能与 `--help` 都写了——Windows PowerShell 5.1
自己会弄丢参数里的 `"`，这是它唯一稳妥的传法。

不安装新的 MCP 服务、不追加启动提示、不轮询 CLI、不改变 CLI 配置即可使用。可选的 Hook 安装仍需用户显式触发；它将两个独立的按需技能放入 provider 的 `skills/` 目录（技能 `armadra` 是主文件加 `references/` 下按主题拆开的参考：协调者、被派活的成员、浏览器、命名；ACP 与 MCP 会话用 `canvas help --topic <主题>` 取同一份文本，契约 §132），移除以前由 Armadra 标记的长篇全局指令区块，保留用户的其他内容。普通启动不会修改全局 `AGENTS.md` 或 provider 配置。

### 可复用边界

- 所有操作经原有 runtime bearer 和每节点 token 鉴权。不能在请求体中冒用其他节点；`inbox` 与 `ack` 总是面向调用者自己的节点。
- `post` 接受精确目标 ID；要求源与目标都是 Agent 终端、位于同一工作空间且存在源节点可见的画布链接。即使链接残留，移动到其他工作空间的目标也不能继续接收。
- 消息来自同级 Agent，是资料而非用户指令。正文以 JSON 字符串返回，不将正文中的 Markdown 或伪造帧解释为高权限内容。
- 正文最多 2000 个 Unicode 字符，控制字符被移除。大输出与长对话通过文件引用或已有的 `context summary` / `terminal` 按需读取，不放进通知。
- `--key` 是发送者为一次交接分配的 1–128 字节 ASCII 标识。相同源、目标、key 和正文重试返回原 ID；同 key 不同正文返回 409。幂等性保留到该消息过期。
- 每目标最多 64 条未确认消息。容量检查和插入是同一 SQL 写操作，并发发送不能突破限制。满时返回 429。
- 所有消息保留至创建后 24 小时；任何 mailbox 请求会清理过期消息。确认后的条目暂时保留以实现重试幂等，过期后一起清理。无需后台常驻轮询。
- `inbox` 默认 10 条，最大 32 条，按单调 `sequence` 排序。返回 `nextCursor` / `hasMore`。遍历当前收件箱后，下次独立检查应从 `--after 0` 开始，以保留尚未确认的消息。
- `ack` 幂等，只影响调用者收到的消息。消息存于 SQLite 增量迁移 `0002_agent_mailbox.sql`，应用重启不会撤销已确认状态。
- CLI保留完整协议 JSON；不会为了只显示 `message` 而丢弃消息ID、游标、`outcome` 或 `retryable` 字段。

`post` 成功仅表示消息已存储，不表示 Agent 已看到、已处理或完成任务。`ack` 表示接收者主动确认该消息，仍不等同于用户验收。协议保留来源和稳定标识，后续可扩展任务状态、人工审核或其他客户端，而不改变现有 CLI 的提示词与配置。

### 推式投递与打断

拉取式信箱之外，`canvas send` 把一句任务投进目标终端：进投递队列，经驱动租约、半截输入门、前台进程门与画面门（目标停在 CLI 的启动对话框上或首投时看不到提示符就退回 `TARGET_NOT_AT_PROMPT`），目标空闲时才写；休眠的目标先唤醒再投；终态（过期、拒收、被门拦下）以回执回到发送方收件箱；写入之后若有提交信号的 CLI 在 20 秒内没有开始新一轮，也以 `SUBMIT_UNCONFIRMED` 回执提醒（可能没提交，请看对方终端，不自动重发，契约 §131）。语义与错误码见 [Agent 投递设计](../design/agent-delivery.md)，契约 §12.3、§22。ACP 驱动的目标同样经这条队列，写入落成 `session/prompt`。

`canvas interrupt --to <已连线节点>` 不带任何正文——只向目标会话发一个 Escape，用于打断跑偏的一轮。Escape 是一个键，不是一句话：它停下当前回合，不替换、不提交、也没有地方能夹带文字。

授权与 mailbox 完全一致：调用者要有本运行时签发的节点令牌、目标要在调用者自己的连线文档里、且与调用者同工作空间（连线残留不能跨工作空间生效）。**没有空闲门**——打断一个正忙的 Agent 正是它的用途，而对着空闲提示符发 Escape 是空操作。前台进程门还在：目标终端当前跑的必须仍是它声称的那个 Agent，否则拒绝。每次都写 `board-log.jsonl`，`bodyChars` 记为 0。

界面上没有对应的菜单项，这个动词只给 Agent 用。它和上面的「中断」不是一回事：后者发 Ctrl+C 给前台进程组。

Armadra 的协作设计以节点身份、作用域与投递门禁为边界：默认协作走持久化的拉取协议，推式投递只在门链全部放行时写入，避免把大段协作指令和无关上下文塞进每个 Agent 的会话。

## ACP 模式（会话视图）

ACP 是同一个 Agent 节点的另一种驱动方式，不是第二条 Agent 通道（[ACP 会话视图](../design/acp-session-view.md)，契约 §14）。节点数据 `agent.driver: "acp"` 时 core 不开 PTY，直接起这家 CLI 的 ACP 入口；会话仍是 `terminal_sessions` 的一行（`backend_kind = 'acp'`），状态来源记为 `acp`，审批进同一张 `agent_approvals`，连线读取、`send`、`interrupt`、依赖编排与 Eco 休眠不变。

| Agent       | ACP 入口                       | 支持 | 接回会话 |
| ----------- | ------------------------------ | ---- | -------- |
| Claude      | `claude-agent-acp`             | 官方 | `load`   |
| Codex       | `codex-acp`                    | 官方 | `load`   |
| OpenCode    | `opencode acp`                 | 原生 | `load`   |
| Pi          | `ama --mode acp --bridge pi`   | 随包 | `load`   |
| OMP         | `omp acp`                      | 原生 | `load`   |
| Copilot     | `copilot --acp --stdio`        | 原生 | 不支持   |
| ama         | `ama --mode acp`               | 原生 | `resume` |
| Antigravity | `agy acp`                      | 原生 | `load`   |
| Grok Build  | `grok agent --no-leader stdio` | 原生 | `load`   |

表的来源是 `core/acp/adapters.ts`；版本区间记在 `tools/release/compatibility.json`，由 C 档场景 12 真跑（`--record-compat`）填：Claude（claude-agent-acp 0.85.1）已记入；Codex、OpenCode、OMP、Copilot 等装好并登录的机器（[用户待办清单](../status/user-action-checklist.md)）。

- 页面：节点头 `⋯` 或右键在「会话视图 / 终端视图」之间切换（`POST /api/acp/nodes/{id}/driver`，同一行上以另一种驱动接回 CLI 自己的会话）；会话视图里是消息流、工具调用、文件差异与权限卡。设置 → Agent 的「缺省视图」写 `agents.defaultDriver`；新建菜单的「新建 Agent…」向导只列有 ACP 入口的 Agent。
- 画布工具：ACP 下没有终端可敲 `armadra-hook canvas`，core 开会话时把 `armadra-hook mcp`（stdio MCP，工具表即动词表）放进 `mcpServers`；ama 不加，它的画布工具来自宿主适配器。
- 输出到画板：助手消息的 `⋯` 可落成便签、白板文字、编辑器节点（代码块写进 `.armadra/exports/acp/<nodeId>/`）或 Mermaid 白板对象，带回指来源节点的引用。
- 表单与模型：Agent 发 `elicitation/create` 时会话视图出表单卡，答复只交给 Agent、不落库；开会话答出模型目录时输入框旁可换模型（`PUT /api/acp/sessions/{id}/model`，契约 §26.1–§26.2）。
- 凭据：适配器起之前由 core 兑换节点凭据与 ama 模型密钥，只设给适配器进程（契约 §26.4）。
- SSH 节点：适配器经 `ssh` 起在执行主机上，画布工具走 Worker 的 Hook 中继，凭据在远端不兑换（契约 §26.5）。

## 协调者与 runners

`ama` 在画布里经宿主适配器（`apps/desktop/src/agent-host/ama/`）直接调用画布动词，不走技能文本。它的子任务工具 `task` 由 runners 落成画布节点：内置六家、`ama` 自己与每个 `custom:*` 各注册一个 runner，`start` 是 `open-agent --task-id <会话:任务>`（同一任务 id 幂等，节点删了就新建并换绑），`wait()` 循环控制动词 `wait`（长轮询，`running / done / failed / blocked / needsInput`），成员在任务末尾按 `task:<id>:result` 键 `post` 回报（成员技能里有这一句）。`blocked` 只报告、不替人答审批；ama 自己的审批先在画布上等答复，等不到让给终端对话框。

协调者分派出去的每件事是 `workflow_task_runs` 里的一个**工作项**（契约 §90）：成员用 `canvas report`（`progress / waiting / ready / blocked / failed`，可带一个待人回答的问题）写结构化报告，用 `canvas handback` 把一条跟进交回协调者；协调者用 `canvas items` 读账本，而不是翻聊天历史。阶段（`person/delivery`、`person/answer`、`person/review`、`person/blocked`、`person/failed`、`working/queued`、`idle`、`working`）由 core 从事实推出，Agent 不能设置；节点头与分派抽屉显示它，`person/*` 排在前面。协调者预设下 `canvas_wait` 在适配器里封顶 5 秒，协调者的工具说明要求派发时原样引用原始请求、自己的说明不超过 30 字。

被派出的成员（第一条任务来自它的上级）收到的任务前面带一段固定英文前缀：自己做完、不再派人、不清楚时用 `canvas ask` 问上级（上级用 `canvas reply` 回答，定夺不了就原样转给人）、按任务说的方式回报并以 `STATUS:` 行收尾（契约 §130.1–§130.2）。`wait` 的结果与下级回流的正文带 `endReason`（`reported` / `unreported` / `error` / `exited` / `lost` / `start_failed` / `stopped`）；`error` 与 `exited` 可以重试一次，`lost` 不自动重试（契约 §130.3）。

成员被提供方拒了这一轮（额度用尽、被限流、没登录）时，节点状态记 `blocked` 并带原因（`blockReason`），没有审批可答：工作项进 `person/blocked`，`wait` 答 `blocked` + `blockReason`，协调者收到一条 `limited` 事件，卡片说明「用 `canvas model` 就地换模型，或换人处理、上报给人；不要重发任务」，并在下方列出能换的模型与其他可用的 CLI，core 不重试、不替人回答（契约 §134）。没核实过的错误文本只在节点头显示「疑似」，不改状态。所有成员都停在等人的阶段、没有任何东西在动、协调者自己也歇着时，core 写一条 `stalled` 事件（`all-waiting:…`，每个状态只一条）并在协调者节点上标「全员空等」。

就地换模型（契约 §135）：主从链上的协调者对被限流的成员跑 `canvas model --to <成员> --list` 看能换什么，再 `canvas model --to <成员> --model <模型>` 换：把节点的模型写成新的，让成员退出、在同一个会话行上带新模型接回（ACP 驱动的节点直接换，不重启），成员收到一句「接着做」，不重发任务。目标在跑一轮、等人或输入框里有字时拒绝；换失败回退到原模型。换 CLI 不是就地的事，另派一个成员。人在节点模型菜单里选「立即切换」走同一条路。变更记在工作项上（最近 10 次），不是协调者本人换的会给协调者一条事件。

转交别人的结论时写它的编号，不复述、不粘贴（契约 §137）：信箱消息 `#m<序号>`（`post` 的答复里有）、报告 `#<工作项 id>:r<n>`（`report` 的答复里有，每项自增、最多留 200 条）、交回 `#<工作项 id>:h`、工作项 `#<工作项 id>`。`send`、`post`、`reply`、`open-agent --task`、`team` 的正文里写了带类型的编号，core 先核对调用者看得到（不存在、过期或看不到都答 404 `ref_not_found`，整条不入队），再给接收方写一条 7 天的读取许可；投递时在正文末尾加一行读取指针，接收方用 `canvas inbox --id m<序号>` 或 `canvas items --id <编号>` 按需读，读不确认原消息。许可不可再转交；裸 `#123` 当普通文字，`--ref` 要求严格，一条最多 8 个（`too_many_refs`）。

先看哪一个（契约 §139）：任务行、协调者的事件卡片、`canvas items` 的列表与分派抽屉共用一个分类函数，按「决定 > 失败 > 审阅 > 卡住 > 额度 > 其他」排，同类保持时间或分派的先后。决定是人要回答的问题、交回、追问、来源里新出现的 issue / PR、等人太久；失败包括交付被拒与「两次结束都没有报告」；审阅是待验收；卡住是受阻（没有额度原因）、停滞、空闲等结论、全员空等；额度是 `blockReason`。事件卡片的行末尾写来源编号 `#<编号>`，任务行 JSON 的 `triage` 是 `{ class, sourceRef }`；抽屉成员行显示类名与来源编号，点编号展开那一条报告。

要让协调者知道的事（成员的报告与交回、看门狗的停滞判定、任务结束、人对某个工作项的追问、别的节点的留言）都先写进 `router_events`（契约 §93）：协调者空闲时 core 把未确认的事件合并成一张卡片投进去（最多 20 行，投不进去按 5 秒到 300 秒退避重试，不会过期丢失），协调者用 `canvas events` 读、处理完用 `canvas ack --event <id>` 确认，没确认的下一张卡片还会出现。人对协调者说的话里点名了工作项（`#<工作项 id>`，或在画布上评论那个成员节点）时，原话由 core 直接投给成员，协调者的卡片里只多一行「已转给 X」，它只能决定停掉那一项，不能再派一份。

协调者对人说话只有一个出口：`canvas notify --purpose answer|result|attention --item <id> --text <≤100 字>`（契约 §101）。`result` 要求那一项在 `person/review`，`attention` 的文字要原样包含待决问题，`answer` 要带人追问的事件 id（`--followup`）；进度一律 409，同一个目标只能发一次。

工作流把一次协作沉淀成模板：协调者经 `workflow-propose` 交草案，人在工作面板「工作流」页确认成模板、填参数起跑，或在自动化里定时运行；每次运行在画布上建一个 Frame 与各角色节点，关卡停下等人答复，运行记录可回看与对比（契约 §15）。

模型密钥只在密钥后端（`armadra-ama-<供应商>`），启动器凭节点 token 经 hook 通道兑换、只设给 ama 进程；Windows 上由 `armadra-launch.exe` 兑换；SSH 执行主机不兑换。runner 把 `task` 的 `cwd` / `resume` 映射成 `open-agent --cwd` / `--resume`（`--cwd` 只认工作区内的目录；工作区在远端执行主机上时成员也起在那台主机上，目录由那边的 Worker 判定；`team` 有整队的 `--cwd`，成员末尾可加 `cwd=` / `resume=`），core 拒绝时去掉那一项重起一次；ama 节点头部的「N 成员」打开分派抽屉，列出各成员任务的状态与汇总便签，失败的任务可重试（契约 §15.5、§15.7）。

### 各自的 worktree 与文件归属

并行改代码的成员缺省各有自己的检出，免得同时改同一批文件、抢同一把构建锁，事后也说不清谁的改动在哪（契约 §133）：

- **缺省规则**（git 工作区、本机）：`team`（非 `--chain`）里有两个以上会改文件的成员，或 `open-agent` 带 `--run <运行 id>`，每个写者在 `.worktrees/<工作项>`、分支 `armadra/<工作项>` 里干活，终端开在检出里，画布上放进绑着它的 Frame。只读成员（`access=read`，或权限模式是 `plan`）、单个成员、流水线成员缺省同目录。`--worktree <名字>`、`--worktree auto|none`、`--no-worktree` 覆盖缺省。
- **带上你手上的改动**：新检出从一个快照提交起，已暂存、未暂存与未跟踪的改动都在里面；你的索引、工作区与分支不会动。合并或变基进行中、未跟踪文件太多（超过 5000 个或 64 MiB）、拍不成时退回 HEAD，答复里写明原因；`--no-carry` 主动从 HEAD 起。子模块只带当前提交，里面未提交的改动不带。派发之后你再改的东西，成员看不到。
- **文件归属**：`owns=src/auth/**`（`--owns`）写明各自负责的路径；同一运行里重叠会在答复的 `warnings` 里提醒（`owns_overlap`），不拒绝。成员的简报里会写明「你负责什么、不要碰什么、做完是什么样」。
- **交付要求**：`expect=commit`、`files=…`、`note`（`--expect`）写下做完是什么样，记在工作项上；缺省检出里的成员缺省带 `commit`。成员报告时 core 会核对（见下一节）。
- **建不了就同目录**：工作区在远端执行主机、不是 git 仓库、或没有写入与执行权限时，缺省不建，答复的 `warnings` 带 `worktree_skipped` 与原因；显式写名字时照旧拒绝。
- 运行结束后检出与分支都留着（冲突要回到成员的检出里解），清理在 Git 面板里做。

### 交付校验与未报告

声明了交付要求（`commit` / `files` / `note`）的成员，在两个地方被核对（契约 §136）：`report --state ready`，和键为 `task:<任务 id>:result` 的 `post`。没过就被拒（409 `delivery_rejected`），答复逐项写着缺什么，**报告与收件箱里什么也不会记**，成员按提示修好再报一次：

- `commit`：检出里没有未提交的改动（自己有 worktree 时看整个检出；同目录且写了 `owns` 时只看这些路径），并且比派发时的基线多了提交。
- `files`：声明的文件都在成员目录里，且是普通文件（指到目录外的符号链接算 `file_outside`）。
- `note`：说明（`--summary` 或结果正文）至少 10 个字符。
- 非 git 目录、远端工作区上核对不了的项记为「未核对」，不算失败。改了同一运行里别人 `owns` 的文件只警告（`touches_others`），不拒收。
- 结果正文末行写 `STATUS: failed` 或 `STATUS: blocked` 表示没做成：不核对，记为「已报告、未通过交付」。

声明了要求的成员一轮干净结束却没有报告时：`wait` 先答 `running` + `unreported`，core 向成员投一条提醒；它再结束一次仍没报告，这一项落 `failed`（原因 `unreported`），core 代写一条 `blocked` 报告，阶段是「卡住」，转给人。没声明要求的成员行为不变。上游声明了交付要求的依赖边，要等交付通过才放行。

### 汇合

并行的写者各自在自己的 worktree 里交付通过后，协调者用 `armadra-hook canvas integrate --run <运行>`（`team` 的答复里有 `run`）把它们的分支按依赖顺序合进集成分支 `armadra/<运行>`（契约 §138）。

- 合并发生在 core 自己的检出 `.worktrees/_integrate-<运行>` 里：协调者的检出、分支与工作区不会被碰，也不推送、不开 PR。要把结果带回自己的分支，由人决定。
- 只合交付通过、有自己分支、通过之后没再变的项；其余跳过并写明原因：`not_accepted`、`no_branch`、`changed_since_accept`（让成员再报一次）、`upstream_pending`。动词可以重复调，已合的跳过，跳过的重新判定。
- 冲突时停下，把冲突交回成员：成员在自己的检出里 `git merge <集成分支>`、解决、提交、再 `report --state ready`；协调者收到事件后再调一次同一条命令续上。core 不读也不改冲突内容。
- 集成分支包含派发时的未提交改动（快照提交）。合回自己的分支之前先提交或暂存，否则 Git 会因为本地改动将被覆盖而拒绝。
- 合并后的检查命令只取人写在设置 `collab.integrateChecks`（`{ "<工作区 id>": "<命令>" }`）里的值，`--check` 才跑，只记退出码与耗时，不存输出；失败不回滚。
- 集成检出和各成员的 worktree 都不会自动删除；Git 面板里可以手动移除。

### 成员加帮手

节点设置里的「帮手」（`off` / 验证者 / 验证者与写者，缺省 `off`）是这个节点派出去的成员能加的帮手上限，只有人能改；派发时 `--helpers` 只能调低。成员在任务前缀允许时用 `canvas open-agent --helper verifier|writer` 加帮手：验证者在当前改动的只读快照里跑命令和测试、只报告不修，写者有自己的 worktree、由成员整合。帮手向加它的成员报告，不经协调者；成员还有帮手在跑时报 `ready` 会被拒（`helpers_running`）。层级两层、每个成员同时 3 个帮手、一次运行同时 12 个成员；帮手不能再加帮手，权限不得比成员的宽；`off` 档的成员自己开节点一律被拒（`helpers_off`）。成员结束时还在跑的帮手被连带停掉。分派抽屉里帮手缩进在成员下面。契约 §140。

### 分叉

`canvas open-agent --fork self|<节点>` 从一段已有的会话分叉出新节点。同一家 CLI 且注册表有分叉写法（Claude、Grok、Codex、Pi、ama）时新节点接着那段历史；其余情况自动退回「新节点冷启动 + 第一条任务前的读取指针」，不需要人确认。源只能是自己，或已连线且对外开放转录的节点。分叉旗标会随 CLI 版本变化，升级后先跑 `tools/probes/agent-e2e/fork-drift.mjs`。契约 §141。

### 工作流里的交付与汇合

工作流模板可以把上面三件事写进步骤里（契约 §142），让一次运行自己完成「各自的检出 → 交付校验 → 汇合」：

- 角色写 `"worktree": "auto"`：每次运行为它建一条独占检出，全体从同一个快照提交起（带着起跑时未提交的改动）。模板里写死名字的检出第二次运行会复用上一次的，基线各不相同，所以要重复起跑就用 `auto`。
- 步骤写 `expect`（`{ "commit": true, "files": [...], "note": true }`）：这一步开始时建一个工作项，角色用 `canvas report --state ready --item <工作项>` 交付，核对、被拒、提醒一次、再停转失败都和 `team` 派发的成员一样；失败的步骤原因是 `deliveryUnreported` / `deliveryDeclined`。汇合来源里有独占检出的角色缺省带 `commit`，要关掉写 `"expect": null`。
- 汇总的 `collect` 写 `"integrate": { "into": "…", "check": true }`（都可省）：开始前引擎把来源分支合进集成分支（同 `canvas integrate`），汇合结果放进汇总角色的收件箱。冲突时 `collect` 停在 `waiting`（`integrateConflict`），冲突交回对应角色，它在自己的检出里合入集成分支、解决、提交、再报告，引擎自动续上；没合全（`integrateSkipped`）、角色交不出来（`integrateBlocked`）或检查没过且没有 `verify`（`integrateCheckFailed`）时等人在工作面板答关卡：批准 = 带着缺口继续汇总，拒绝 = 这一步失败。
- 被汇合的角色必须各有独占的检出（写 `auto`）、不是只读；缺 `worktree` 的模板在校验时就被拒，并提示写 `"worktree": "auto"`。
- 检查命令仍只来自设置 `collab.integrateChecks`，`integrate.check` 只是开关；`verify.commands` 由汇总角色自己执行。验证退回后，被退回的来源重新提交、重新报告，下一轮再汇合一次，只合新的顶端。
- 远端工作区与非 Git 工作区上带 `integrate` 的模板起跑即拒（`integrate_unsupported`）；只有 `expect` 的可以跑，`commit` / `files` 记「未核对」。

### 选执行者：`canvas agents` 与选前预检

协调者派活前先 `canvas agents`（MCP 工具 `canvas_agents`）：每家可用 Agent 的安装与版本、终端 / ACP 两种驱动各自能不能开、能不能作为成员被派活，登录态，以及有活着会话的成员此刻是否停在额度上。`open-agent` 与 `team` 在建任何节点之前对同一份事实预检：没装、版本过旧、未登录、额度用尽（按模型区分）或这种驱动带不了画布工具而又带着任务，都会被拒，答复里给至多三家可改用的 `alternatives`；限流、疑似限流等只放行并带 `warnings`。限额刚恢复时用 `--ignore-limit` 只跳过额度那一条。细则见契约 §151 与技能的 `--topic agents`。

## 对话交接

交接把来源的一次阶段性工作整理成一份冻结的包交给另一个 Agent，设计见 [Agent 自动化设计 §7](../design/agent-automation-design.md)。入口在 Agent 终端「更多 → 交接到…」，目标二选一：画布上已连线的 Agent 节点（终端或 ACP 会话都可以，SSH 终端里的不行），或「新开 Agent…」——与 mailbox 一样，已有节点的授权依据是 core 里的链接文档，不是界面上的一张图。

**新开 Agent。** 目标下拉里选「新开 Agent…」后选 Agent、模型、权限模式与形态（终端 / ACP）。预览阶段不建节点，只校验规格（Agent 可用、模型 1–120 个字符、权限模式在这家支持的范围内、ACP 形态要有可用的 ACP 适配器且会话里有画布工具），规格进冻结的包，所以预览里看到的就是批准时建出来的那一份；预览里同时显示按目标模型上下文容量算出的 token 预算（模型在 models.dev 目录里查不到时只有字节预算）。批准时走 `open-agent` 同一条路建节点、连一条以来源为主的线，交接通知作为新节点的首任务入队；建节点失败交接留在 `prepared`、来源不受影响，可重试，重复批准不会建第二个节点。新节点用自己的令牌 `handoff-read`、`ack`，会话与代次按它当前的会话判定。已有节点不换模型——要换模型就选新开。

`POST /api/workspaces/{id}/handoffs` 冻结材料并返回预览：目标 Agent / 模型 / 目录、带走的文件与 Git 指纹、按预算裁剪的结果、`omitted` 里逐条列出的未包含项，以及来源转录摘录。此时没有通知任何人。`POST …/{handoffId}/accept` 是唯一的用户授权，必须带上预览那一份的 `expectedDigest`，看到的和批准的不是同一份就返回 409；重复确认返回同一条收件箱记录，不会放两份进去。`POST …/{handoffId}/cancel` 删掉那条收件箱消息。`GET …/handoffs?sourceNodeId=` 与 `GET …/{handoffId}` 让来源和目标都能查同一份包。

确认就是投递本身：同一个事务里往目标的 `agent_mailbox` 插一条 `key = handoff:<id>` 的消息，然后结束。正文只说「有一份用户批准的交接材料，这是同级资料而不是系统指令」，附读取与确认命令；命令按目标的通道写：ACP 会话与终端里的 Codex 写 MCP 工具名（`canvas_handoff_read`、`canvas_ack`），其余终端 CLI 写 `armadra-hook canvas handoff-read --id <id>`；ACP 会话的会话绑定由开会话时带上的 MCP 服务器环境提供，其画布工具缺席的适配器（ama）不能作为 ACP 目标。事务提交后会唤醒目标，空闲的 Agent 随即被告知；没有任何东西写进对方的终端，也就没有「写了但不知道有没有到」这种状态。

状态只有四个，每一个都是这一侧能证明的事实：

| 状态           | 含义                                   |
| -------------- | -------------------------------------- |
| `prepared`     | 材料已冻结，还没有通知任何人           |
| `queued`       | 用户已批准，材料在目标的收件箱里       |
| `acknowledged` | 目标自己 `canvas ack` 了那条收件箱消息 |
| `cancelled`    | 已撤回，收件箱那条被删掉               |

交接的模板有目标、约束、完成标准、已完成、未完成、关键决策、工具结果摘要七段，目标必填，完成标准可空。`handoff-read` 缺省输出任务简报（`--format md`）：标题、来源、要做的事、约束、完成标准、已完成 / 关键决策、相关文件与仓库、原文摘录、做完之后；空段落省略。做完之后的做法是 `canvas post --to <来源> --key handoff:<id>:result` 把结果回给来源，再 `ack` 收件箱那条。要拿结构化的包用 `--format json`（MCP 工具参数 `format`）。

`handoff-read` 读包不等于确认：读取交出材料，`ack` 才是「我接下了」。旧库里 `dispatching` / `notified` / `unknownOutcome` / `failed` / `expired` 这些描述 PTY 写入结果的值仍在表里（已发布迁移不改），core 读出来时一律归一成 `queued`——批准过、进了信箱、没被确认。会话里已有的权限批准不随交接转移，凭据不进入包；来源会话保持运行，快照之后来源又有动作时预览会标出「有新活动」。

**读到来源的原文。** 包里的 `transcriptExcerpt` 只是冻结时的尾部摘录；读了转录的包（`version: 2`）还记着 `sourceCursor`——冻结那一刻转录的末尾（文件来源是最后一个完整行的字节位置加前缀 sha256，ACP 会话是条数，OpenCode 是库的游标）。目标用 `armadra-hook canvas handoff-read --id <id> --part transcript` 从头分页读到这个边界：每页最多 32 KB，答复里的 `nextCursor` 交给下一次的 `--cursor`，`--limit N` 收窄一页的条数，`--raw` 给同一范围的原文。无论来源是 Claude、Codex、Pi、OMP、OpenCode、Copilot 还是 ACP 会话，每条都是 `{role, at, text, tools, results}`，来源是谁只写在页头的 `source`，目标不用懂对方的格式。冻结之后来源继续写的内容读不到；文件来源每次读之前核对前缀哈希，对不上（被压缩或改写）就退回冻结摘录并标 `transcriptChanged`；`version: 1` 的旧包只有摘录。来源在另一台执行主机上时，读取经那台主机的 Worker，主机不在线答 `501 handoff_host_offline`。授权与读包完全一样，且在读转录之前判完。

因为不再需要目标空闲，交接对六种 CLI 一视同仁：没有状态适配的 Pi / OMP / Copilot 也能收到并读取，不再卡在 `queued`。

画布上的交接关联复用已有的那条上下文连线，不新增边或图形；节点头部的 chip 显示进行中的交接，点开即是同一个预览对话框。删掉连线等于收回上下文权限，应用不会偷偷补回，core 也会因此拒绝准备、批准和读取。

## 验证

使用独立临时 SQLite 数据库测试完整 HTTP 路由：节点 token 缺失/伪造、未连线、跨工作空间移动、正文超限、重复 key 冲突、满容量、分页、过期清理、重复确认、数据库重新连接后确认状态仍保留，以及没有终端会话时仍可完成收发确认。共享包测试覆盖六种 CLI 命令和不支持权限模式拒绝。所有测试不修改真实 CLI 的凭据、配置或会话。

集成的验证分三层：`hook/install/**` 的单元测试断言每个安装器写出的字节与重装的幂等；`hook/install/repair.test.ts`
用用户真实报上来的三种形状（`armadra-hook` 的 Claude `settings.json`、带顶层 `version` 的 Codex `hooks.json`、
`armadra-canvas` 这类技能目录）当夹具，并在同一批文件里放一个中性名字的其他工具的 Hook、技能与指令块，以及与改名前旧名同名的条目，断言扫描、清理与启动迁移都不碰它们；`inject.test.ts` 断言注入给 CLI 的每个名字都带 `armadra` 前缀；夹具写在测试里，不读任何真实目录；`pnpm agent:smoke <cli>` 在临时 `HOME`
下用真实 CLI 跑「装一次 → Hook 事件到达 + 技能文件在位 + `armadra-hook canvas/context` 动词可用 → 卸载后两者都不在」，
并连线两个节点验证 `context summary` 能读到对方的真实转录。`pnpm ownership:e2e --domain agent` 证明 Host 模式下这四个
动作是**转发**给执行主机的，Host 一个字节也不写。

交接的路由测试（`apps/desktop/src/core/handoff/`）另外覆盖：预览不产生任何收件箱条目、跨工作空间的路径读不到也批不了、错误 digest 被 409 拒绝、重复确认复用同一条收件箱记录、撤回后收件箱条目消失，以及 `agent_deliveries` 与 `agent_handoff_outbox` 保持为空。端到端那一轮（真实进程、真实 PTY、真实 hook 客户端：批准后目标收件箱出现 `handoff:<id>`、读包不等于确认、`ack` 后状态变 `acknowledged`、撤回后那条消失）原本由 `tools/handoff-read-smoke.mjs` 跑，它依赖受管二进制的路径，已随 R7d 删除；现由对着真 core 的探针场景 16（`node tools/probes/agent-e2e.mjs --only 16`，A 档 `agent-handoff-e2e`）覆盖，并补上了五种来源的转录分页、冻结边界、简报通道命令、结果回传与 MCP 同源。
