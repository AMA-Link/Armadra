# 跨机器 Agent：Windows 当执行主机，一块画布派活到多台电脑

> 状态：已实施（W1–W8，总 Issue Armadra#1103；契约 §144、§148–§150、§152、§153）。真机验收项见 [跨机器验收清单](../guides/cross-machine-acceptance.md)，未做完前 #1105、#1107、#1108、#1109 保持打开。文中 `path:line` 是设计时（Armadra main `018c842d9` / v0.26.0）的位置，现状以代码为准。
> 范围：`apps/desktop/src/core/{remote,hook,acp,terminal,collab,workflow,settings,sources,relay,identity,db}`、`apps/desktop/src/{hook-client,cli/armadra-hook,agent-host/ama}`、`apps/web/src/{panels/settings,canvas/menus,nodes,sidebar}`、`packages/shared/src`；armadra-agent 只动 host-api 的 `task` 参数。
> 前置阅读：[架构](../guides/architecture.md)（执行主机与 Worker、配对通道、ACP SSH）、[远程画布注入](remote-canvas-injection.md)、[远程访问重设计](remote-access-redesign.md)、[画布启动器](canvas-launcher.md)、[终端宿主](terminal-host-design.md)、[Agent 交付](agent-delivery.md)；契约 §15.5、§21、§26、§33、§68、§78。
> 文中「同类产品」指调研过的外部方案，只取思路。

## 结论

1. **一台电脑当控制端，其余电脑当执行主机；运行状态只在控制端。** 画布、节点、连线授权、投递队列、收件箱、`wait`、审批、交付看板都留在控制端的库里。执行主机只替控制端跑进程、读写文件、跑 Git，与今天的 SSH Worker 是同一个角色。
2. **Worker 不变，换一条传输。** Worker 就是同一份 core 以 `worker --stdio` 运行，帧收发已经抽象成 `Readable`/`Writable`（`core/remote/server.ts:71-72`）。控制端只有 `Connection` 绑死在 `ChildProcess` 上（`core/remote/worker.ts:79-99`）。新增第二种传输「配对通道」：控制端用已有的配对凭据，开一条到对方 core 的 WebSocket（局域网走 Gateway TLS，互联网走中转的端到端通道）。对方 core 收到后起一个 `worker --stdio` 子进程，把两端接起来。帧格式、握手、能力、重放规则一字不改。
3. **选路线 B（配对通道 Worker），不选 A（Windows 装 OpenSSH Server）为主路线，也不选 C（远端 core 拥有节点）。** A 继续可用、不删，只是不作为 Windows 的推荐路径。C 要在两份库之间同步节点、连线、队列和审批，复杂度与出错面都比 B 大一个量级（§2）。B 用了 C 的安装与配对模型：每台电脑都装完整的 Armadra，并已在「我的其他电脑」里配对。
4. **终端与 ACP 在执行主机上起，不再借控制端的 `ssh -t`。** 今天的 SSH 终端，是控制端 tmux 里一个跑着 `ssh` 的窗格（`core/terminal/ssh/backend.ts:1-34`）。配对通道没有 TTY 可借，所以新增 Worker 侧的终端与进程操作，PTY 由执行主机自己的后端持有：POSIX 用 tmux，Windows 用 Session Host + ConPTY（`core/terminal/select.ts:60-62`）。控制端新增一种后端 `worker`，代理这些操作。连接断了会话照样活着，重连后再接上。
5. **节点级归属。** 主机记在节点数据上：Agent/终端节点带 `host.hostId`，缺省取工作空间的执行主机。工作空间级的 `executionHostId` 保留，只决定文件、Git、资源面板和主检出在哪（`core/workspaces/table.ts:46-51`）。今天 SSH 终端已经是节点级（`data.ssh.hostId`，`core/terminal/ssh-host.ts:12-19`），这里把它推广到配对主机。
6. **不同步仓库。** 跨机派活要满足三条：目标机上已登记这个项目的检出（「项目在那台电脑上的位置」）；两边的 remote 是同一个仓库；要用的分支或 commit 已推送。三条都在控制端核对，不满足就拒绝并给出原因。协调者应停下来问人，不自动 push、不自动 clone。worktree 在目标机上建（Git 队列已有 `fetch` 与 `createWorktree`，`core/git/repository/types.ts:227,272`）。
7. **`open-agent` 与 `team` 加 `--host <机器>`，`team` 还支持成员级的 `host=`，另加 `--ref`。** 投递（send、post、mailbox、child-done）、`wait`、`report` 不需要跨机中继：目标节点的状态、队列和收件箱都在控制端。远端 CLI 的 Hook 经 Worker 中继回到控制端（已有机制，见 `docs/design/remote-canvas-injection.md` §3），往远端终端写入经 `worker` 后端。
8. **Windows 当执行主机要补五块**：Hook 中继用命名管道替代 unix socket；注入产物按 win32 生成（`.exe` 启动器副本与垫片）；去掉 `integration.ts:258` 的 POSIX 拒绝；ACP 适配器不再拼 `/bin/sh -c`，改成直接给出 argv 与环境；终端用 Session Host。
9. **安全上是单向的。** 只有控制端能发请求。执行主机只能推事件和 Hook 中继帧，中继帧只能作用于分派到它身上的节点。被控那台要自己打开「允许我的其他电脑在这里运行」，缺省关闭；新增权限 `host:execute`，只给 owner，不进任何分享角色。应用令牌和 CLI 凭据都不离开所在机器。
10. **分 9 批，W1（传输与机器登记）是唯一的串行前置。** 之后 W2（终端）、W3（Windows 注入）、W4（ACP）、W7a（机器列表界面）可以并行；W5（`--host` 与仓库就绪）依赖 W1、W2；W6（离线语义）依赖 W5（§5）。

## §1 现状核实

### §1.1 已有能力

| 能力                                                                 | 位置                                                                                                                                                                             | 对本需求                                                                        |
| -------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| 执行位置的唯一一条缝 `executeOn` / `executeRemote`                   | `core/remote/execute.ts:56-104`                                                                                                                                                  | 已有。按 `executionHostId` 路由，远端绝不回退到本机                             |
| Worker 服务端只依赖流                                                | `core/remote/server.ts:71-72,87`（`serveWorker({input, output})`）                                                                                                               | 已有。目标机可以把任意双工流接给它                                              |
| 控制端连接                                                           | `core/remote/worker.ts:79-99`（`Connection(child: ChildProcess)`）、`:340-360`（`spawn(ssh…)`）、`:478-525`（`RemoteWorkers` 按 `SshHost` 建）                                   | **缺口**：只认 `ssh` 子进程与 `SshHost`                                         |
| 帧与「写出未答」判定                                                 | `core/remote/frames.ts` 文件头、`worker.ts:383-396`                                                                                                                              | 已有。配对通道仍是帧写入方，`unknown_outcome` 的判定照旧成立                    |
| 握手、能力、舰队、健康历史                                           | `core/remote/handshake.ts:34-58`、`capabilities.ts:10-37`、`fleet.ts:1-40`                                                                                                       | 已有。需要加传输种类与在线状态                                                  |
| 执行主机登记                                                         | `core/settings/execution-hosts.ts:1-40`（本机 id 为空串、就是 `settings.ssh.hosts[]`）、`settings/ssh-hosts.ts:53-68`                                                            | **缺口**：只有 SSH 主机                                                         |
| 节点级 SSH 归属                                                      | `core/terminal/ssh-host.ts:12-19`、web `canvas/menus/add-menu.ts:150-163`                                                                                                        | 已有，只限 SSH 终端                                                             |
| 远端工作区成员起在执行主机                                           | `core/collab/control/member-options.ts:22-31`（`memberSsh`）、`nodes.ts:318,925`                                                                                                 | 只能是工作空间的执行主机，不能指定                                              |
| 远端 `--cwd`                                                         | `member-options.ts:58-66`（交给 Worker `files.list` 判定）                                                                                                                       | 已有                                                                            |
| 远端 worktree                                                        | `collab/control/worktree.ts:94-98`                                                                                                                                               | **缺口**：远端工作区直接拒绝                                                    |
| Git 队列的 `fetch`、`createWorktree`，Worker 有 `git.operationStart` | `git/repository/types.ts:227,272`；`remote/operations.ts:702`                                                                                                                    | 已有，远端建 worktree 可以复用                                                  |
| SSH 终端                                                             | `terminal/ssh/backend.ts:1-34`（控制端 tmux 窗格里跑 `ssh -t`）、`ssh/argv.ts:182`（`remoteShellCommand`，`/bin/sh -c`）                                                         | 依赖 sshd 与 POSIX shell                                                        |
| 远端注入产物                                                         | `hook/install/remote.ts:92`（`#!/bin/sh` 启动器）、`:130-175`（`posix.join`，`windows: false`）                                                                                  | **缺口**：只有 POSIX                                                            |
| 远端 Hook 中继                                                       | `remote/integration-worker.ts:47-98`（unix socket 路径）、`:217-240`（`listen` + `chmod 0600`）、`:350`（路径必须以 `/` 开头）                                                   | **缺口**：Windows 没有 unix socket 中继                                         |
| Windows 本机注入                                                     | `hook/install/inject.ts:463,860-945`（`run\<cli>.exe` 是 `armadra-launch.exe` 的副本）、`agent/windows-shim.ts`、`cli/armadra-hook/launcher.ts:55-57,150-200`                    | 已有。远端产物生成可以复用                                                      |
| Windows 本机 Hook 通道                                               | `core/listen.ts:40`（`pipe:`）、`hook-client/http.ts:126-140`（`armadra-pipe/1` 握手，钥匙由令牌派生，`private-pipe/handshake.ts:45`）、`core/windows/acl.ts:17`（`hardenPipe`） | 已有，中继要复用这一套                                                          |
| 定位时拒绝 Windows                                                   | `remote/integration.ts:257-259`（`throw new Error("The execution host is not POSIX")`）                                                                                          | 显式缺口                                                                        |
| SSH 节点的 ACP                                                       | `acp/ssh.ts:122-150`（`remoteAcpCommand` 拼 `env … /bin/sh -c`）、`acp/host.ts:305-315`（`AcpTransport` 只改写本机子进程的 argv）                                                | **缺口**：不能接一条流                                                          |
| Windows 终端宿主                                                     | `apps/desktop/src/session-host/`、`terminal/select.ts:14,60-92`（win32 缺省 `sessionHost`）                                                                                      | 已有，但 Windows 真机验收未完成（`docs/design/terminal-host-design.md` 状态行） |
| 终端后端种类                                                         | `terminal/backend.ts:78-91`（`direct`/`tmux`/`sessionHost`/`acp`，未知种类不解析）；`db/migrations/0001_initial.sql:108`（`backend_kind TEXT`，没有 CHECK）                      | 新增 `worker` 不需要迁移                                                        |
| core 对另一台 core 发请求                                            | `sources/source-client.ts:1-8,164-200`（Bearer 模式、钉指纹、经中转只走端到端）、`relay/e2e/outbound.ts:1-14`                                                                    | 已有，但只有请求/应答                                                           |
| 端到端通道里的 WebSocket                                             | `packages/shared/src/e2e/mux.ts:285`（`open(kind: "http" \| "ws")`）、`e2e/socket.ts:70`（`channelWebSocket`）；隧道一侧 `relay/streams.ts:4` 解析 WS 升级                       | 已有。经中转的长连接可行                                                        |
| 授权维度                                                             | `identity/scopes.ts:19-30`（`Scope.ExecutionHostID`）、`:45-80`（权限词表）                                                                                                      | 维度已有，缺 `host:execute`                                                     |
| 投递与出队                                                           | `collab/send-pump.ts:16-33`（按 `agent.status` 出队、60 秒过期清扫）、`collab/send-queue.ts`                                                                                     | 已有。和机器无关                                                                |
| 在 Electron 里起 core 子进程                                         | `main/runtime-process.ts:226-231`（`ELECTRON_RUN_AS_NODE`）                                                                                                                      | 已有。目标机起 Worker 子进程走同一条路（未核实打包后的 argv）                   |
| ama runner                                                           | `agent-host/ama/runners.ts:1-30`（`task(agent=…)` 映射成 `open-agent`）                                                                                                          | 缺 `host` 参数                                                                  |

### §1.2 历史决定

- #293：设置页只讲 SSH，不显示 Worker 版本列和健康表。本设计新增的「已配对的电脑」组也照这个尺度：只显示状态点，健康放在子页。
- #334：远端工作区成员带 `ssh.hostId`，`--cwd` 交给 Worker 判定。`--host` 沿用这套判定。
- #903：远端电脑上新建项目、新开画布。说明「我的其他电脑」已经能看、能建，但每块画布只属于一台 core。
- #947、#1000：远端工作空间的 remote 经 `git.remotes` 在控制端识别，fork 能关联 PR。仓库就绪规则复用同一套 remote 选法（`collab/control/pr-bind.ts:34-36`）。

### §1.3 缺口归纳

1. Worker 只能经 `ssh` 连接，Windows 缺省没有 sshd。
2. Windows 不能当注入与 Hook 的执行主机：`integration.ts:258`、`remote.ts:92`、`integration-worker.ts:350` 三处。
3. 远端终端借控制端的 PTY，换了传输就没有 TTY 可用。
4. ACP 的远端传输只能是本机子进程的 argv 改写。
5. 主机只能取工作空间的，协调者不能指定机器；远端不能建 worktree。
6. 机器列表里只有 SSH 主机，也没有在线状态推送。

## §2 方案比较与取舍

|                        | A：Windows 装 OpenSSH Server，走现有 SSH Worker                                 | B：Worker 走配对通道（推荐）                                                                             | C：远端完整 Armadra 作为「源」做联邦                                                       |
| ---------------------- | ------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| 做法                   | 用户在 Windows 上启用 OpenSSH Server、配密钥；控制端照旧 `ssh … worker --stdio` | 每台电脑装完整 Armadra 并配对；控制端用配对凭据开一条 WS 到对方 core，对方起 `worker --stdio` 子进程接上 | 远端节点由远端 core 持有（它的库、它的终端），控制端画布上放一个「镜像节点」，经源协议读写 |
| 运行状态               | 控制端                                                                          | 控制端                                                                                                   | 分散在两台；控制端只有镜像                                                                 |
| Windows 前置           | 启用 sshd、防火墙、`authorized_keys`；默认 shell 是 cmd，还要装 node            | 安装 Armadra，打开开关                                                                                   | 安装 Armadra                                                                               |
| 网络                   | 必须能直连 22 端口（局域网或 VPN）                                              | 局域网 Gateway，或互联网中转（已有端到端加密）                                                           | 同 B                                                                                       |
| 终端                   | 现有 `ssh -t`；但 Windows 上 POSIX shell 包装不成立，要重写                     | 新增 Worker 终端操作，PTY 在目标机                                                                       | 远端 core 自己的终端，控制端订阅                                                           |
| 连线授权、投递、`wait` | 不变                                                                            | 不变                                                                                                     | 要跨库：边在控制端，目标节点在远端；收件箱、队列、审批要么双写，要么做分布式协议           |
| 改动面                 | 小，但 Windows 注入与 shell 包装照样要做                                        | 中：一种传输、一种后端、Windows 注入                                                                     | 大：跨 core 的节点、事件、审批、令牌与离线一致性                                           |
| 安全                   | sshd 是又一个对外服务                                                           | 复用配对、设备钥与 owner 会话；新增一个开关与一项权限                                                    | 同 B，另需跨 core 的节点级授权                                                             |

**选 B。** 理由：

1. 「运行状态留在控制端」是硬要求。A 和 B 都满足，C 不满足。
2. A 要求用户在 Windows 上做系统级配置（sshd、防火墙、密钥、默认 shell），而且只能直连。B 用的是用户已经在用的配对、局域网与中转，没有新的对外服务。
3. 两份库不需要互相同步。所有协作原语（`send-queue`、`mailbox`、`child-done`、`wait`、审批）都只在控制端的一张表里，不必为跨机重写。
4. Worker 协议零改动。帧、握手、能力、`unknown_outcome` 的判定都沿用；目标机的 Worker 就是今天那份代码。
5. B 补出来的 Worker 终端操作和 win32 注入，A 路线以后也能用：SSH 主机可以按能力切到 Worker 终端，这一项留作未决（§7）。

**代价：**

- 目标机必须装 Armadra 并保持运行：它的 core 要在线，才能接受连接。服务器壳也可以。
- 终端输出经中转时多一段延迟和流量（§7 风险 1）。
- Worker 终端是一种新后端，要通过与 tmux/sessionHost 同一套后端契约测试。

**C 只借思路。** 每台都是完整主机、配对、版本门、能力探测、不同步仓库，这些都采纳；「远端节点由远端 core 持有」不采纳。

**也不采纳中心任务队列式**（守护进程只往外连服务器、领任务）。它要求控制端之外有一个常驻的任务服务器，与「运行状态在控制端」相悖；而配对通道已经解决了「被控端不开端口」的问题：经中转时被控端只有出站连接（`relay/index.ts` 文件头）。

## §3 详细设计

### §3.1 Worker 传输层抽象

```ts
// core/remote/transport.ts（新）
export interface WorkerLink {
  readonly input: Readable; // 对方写来的字节（帧流）
  readonly output: Writable; // 写给对方
  close(): void;
  onClose(listener: () => void): void;
}
export interface WorkerTransport {
  readonly kind: "ssh" | "paired";
  open(options: { languageLink: boolean }): Promise<WorkerLink>;
  /** 连接前的探测：SSH 是 Node 探测；配对是对方 core 的 `system.hello` 与开关状态。 */
  preflight(): Promise<void>;
}
```

- `Connection` 的构造参数从 `ChildProcess` 改为 `WorkerLink`（`worker.ts:86`）。SSH 实现把子进程的 stdio 包成 `WorkerLink`，行为不变；测试用的 `spawn` 选项同样包一层。
- `RemoteWorkers.get(host, hostId)`（`worker.ts:478-505`）改为按「机器记录」选传输：SSH 主机走 `SshTransport`（今天的 `argv` + askpass），配对主机走 `PairedTransport`。
- **配对传输**：
  - 地址与凭据都取自源表：`client_sources` 那一行，以及 `sources/secrets.ts` 里的本机原生会话（`NativeCredentials`）。
  - 局域网路线：`wss://<gateway>/api/worker/link`，按源表里的指纹钉扎（与 `sources/http-client.ts::pinnedAnchor` 同一份判断）。
  - 中转路线：经 `OutboundChannels` 的端到端通道开 `ws` 流（`packages/shared/src/e2e/socket.ts:70`）；没有明文退路，与 `relay/e2e/outbound.ts` 的规矩相同。
  - 两条路线都可用时先试局域网，与 `sources` 的多路线选择一致（`sources/multi-route.test.ts` 所测的规则，未核实细节）。
  - 帧映射：一个 WS 二进制消息承载一段字节流，接收端照旧交给 `FrameDecoder`，不要求消息边界与帧对齐。帧上限仍是 16 MiB（`frames.ts` `MAX_FRAME`）。中转的单消息上限与 `ws-mux` 的分片未核实，所以写端在 1 MiB 处切片。
- **目标机一侧**（被控端 core）：
  - 新路由 `GET /api/worker/link`（WS 升级）。准入：owner 主体的 Bearer 会话，权限 `host:execute`，并且这台机器的「允许我的其他电脑在这里运行」是开着的。
  - 准入后起子进程：`process.execPath` + `ELECTRON_RUN_AS_NODE=1` + core 的 `main.js worker --stdio --state-dir <数据目录>/worker-state/<控制端 id>`。服务器壳用它自己的 node。WS 与子进程的 stdio 双向对接。
  - WS 断开时关掉子进程 stdin，Worker 照现有规矩退出（`server.ts` 文件头：stdin 关闭即退出）。
  - `--language-link` 第二条连接同理，查询参数 `?language=1`。
  - 子进程用 Worker 自己的状态目录，不开数据库、不碰目标机自己的画布。这与 SSH Worker 的状态目录（缺省 `~/.armadra-worker`）分开，放在目标机数据目录下，便于随卸载一并清理。
  - 每台控制端同时最多一条控制连接、一条语言连接，后来的那条顶掉前一条。审计记一条 `worker.link.open/close`（`identity/audit.ts`）。
- **为什么不在目标机进程内直接 `serveWorker`**：Worker 的生命周期语义（断开即退出、状态随会话消失）靠的是进程边界。放进进程内，会和目标机自己的 core 共享仓库队列与 watcher，两边的写入就可能交错。

### §3.2 机器登记与舰队健康

- **统一机器列表** = 本机（id 为空串）+ SSH 主机（`settings.ssh.hosts[]`，不变）+ 已开为执行主机的配对电脑（新表 `execution_links`）。
- 配对电脑的执行主机 id 是 `p-<sourceId>`，满足 `ssh-hosts.ts` 的 id 规则 `^[A-Za-z0-9_-]+$`。同一台电脑换路线（局域网/中转）不换 id，因为源表一行就覆盖多条路线。
- `execution_links` 存在本机库里，不进 `settings.json`：`settings.json` 跟着账号走（`architecture.md` 约 L600-606），而配对凭据只属于这台控制端。
- 「开为执行主机」只对 `origin = 'mine'` 的源开放（迁移 `0047_source_origin.sql`）。他人分享的源不能当执行主机。
- **舰队**（`fleet.ts`）每条记录加 `transport`、`platform`、`architecture`（握手已带，`worker.ts:264-268`）、`online`（连接是否活着）、`lastSeenAt`。健康历史不变，只在内存里。
- **在线状态推送**：新增工作空间无关的事件 `host.status { hostId, online, outdated }`。连接起落时发出（`listenRemote` 的 `connected`/`disconnected`，`execute.ts:120-126`），页面据此刷新节点头的机器标识。
- **保活**：配对主机上开着节点（终端、ACP）时，控制端维持控制连接；断开后按 `Supervisor` 的退避重连（`supervisor.ts:16-21`：3 次、250 ms/1 s/4 s，之后冷却 30 秒），冷却后继续按 30 秒节奏试。SSH 主机今天的「开过画布 SSH 终端才自动拉起」规则不变。
- **版本门**：握手沿用 `accept()`（`handshake.ts:77`）。跨机派活另要求目标声明本设计的能力（§4.4），缺能力答 `host_outdated`，舰队记为过旧，页面给「升级那台电脑」的提示。控制端不替目标升级。

### §3.3 Windows Worker

#### §3.3.1 路径

- Worker 侧凡是拼路径的地方，用目标机的 `path`（Worker 本来就在目标机上跑，`node:path` 即是 win32）。控制端生成的路径（注入产物、令牌目录、端点文件）一律按 `integration.locate` 答的 `platform` 选 `path.win32` 或 `path.posix`。今天的 `remote.ts` 写死了 `posix.join`（`remote.ts:146-151`），改成 `pathFor(site.platform)`。
- 工作区根与 `--cwd`：沿用 Worker 的 `files.list` 判定（`member-options.ts:58-66`）。Windows 路径不区分大小写，判定在 Worker 侧做、用 Worker 的 `canonicalize`，所以控制端不比较路径字符串。
- 检出登记（§3.6）存的是目标机的原生绝对路径（`C:\src\proj`）。界面显示原样，不转换。

#### §3.3.2 Hook 中继：命名管道替代 unix socket

- `integration.locate` 在 win32 上答 `pipe: "\\\\.\\pipe\\armadra-relay-<控制端 id>-<随机 8 字节>"`，不答 `socket`（`integration-worker.ts:87-98` 加分支）。
- `hook.listen` 接受 `pipe`（`integration-worker.ts:350` 放宽为「`/` 开头的 socket，或 `\\.\pipe\` 前缀的管道」），用 `core/listen.ts` 的 pipe 绑定加 `windows/acl.ts::hardenPipe`，只允许当前用户。
- **管道握手的钥匙**：Windows 的 Hook 客户端只在端点文件里同时有 `pipe` 和令牌时才走管道，钥匙由令牌派生（`hook-client/http.ts:130-140`，`private-pipe/handshake.ts:45`）。远端端点文件里的令牌今天是占位值 `relay`（`remote.ts:156-159`），用它派生的钥匙谁都算得出来，挡不住抢注管道名的进程。所以 win32 上 `hook.listen` 每次生成一个随机 `relayKey`，Worker 写进端点文件当令牌用，用它派生管道钥匙。控制端收到中继请求时照旧把令牌换成本机应用令牌（`remote-canvas-injection.md` §3），`relayKey` 不离开目标机。端点文件放在 Worker 状态目录里，状态目录 ACL 只给当前用户（复用 `paths.ts` 的 `hardenDirectory`，未核实它在 win32 上的行为）。
- POSIX 目标经配对通道时，中继仍是 unix socket，规则不变。

#### §3.3.3 启动器、垫片与各 CLI 注入

- `remoteIntegrationFiles`（`remote.ts:130-175`）按 `site.platform` 分两支：
  - **posix**：现状。
  - **win32**：Hook 客户端的启动器不写 `#!/bin/sh`。目标机本身装了 Armadra，`integration.locate` 答出它自带的 `armadra-hook.exe`/`armadra-launch.exe` 路径（新字段 `launchExe`），启动器按本机 Windows 的规矩生成：`armadra-hook.cmd`，有 `armadra-launch.exe` 时再加 `.exe` 加 `.launch`（`cli/armadra-hook/launcher.ts:189-200`）。
  - 每个 CLI 的 `run\<cli>.exe` 与 `shims\<cli>.exe` 是目标机 `armadra-launch.exe` 的**副本**。副本是二进制，不该从控制端（可能是 Mac）同步过去。所以 win32 上「同步」拆成两半：文本产物（技能、说明、插件目录、`.launch` 描述文件、端点文件）照旧按哈希同步；`.exe` 副本由 Worker 新操作 `integration.materialize` 在目标机本地从 `launchExe` 复制（只在哈希变了时做）。
  - 产物内容复用 `artifactFiles(..., { windows: true, join: win32.join })`（`inject.ts:456-463`）。`injectionFromLayout` 的 `windows` 标志改为跟目标平台走（今天 `remote.ts:137` 写死 `false`）。
- **各 CLI 的差异**（与本机 Windows 一致，以 `docs/design/canvas-launcher.md` §5.3 为准）：
  - Claude Code：`--settings`/`--plugin-dir`/`--append-system-prompt-file` 用 win32 路径；Hook 命令用 PowerShell 形态（`inject.ts:558`）。
  - Codex：`-c` 层里的信任记录按 Windows 的会话层路径计算，同样不写目标机的 `~/.codex`（零写入）。
  - OpenCode、Copilot：配置目录与说明目录经 `.launch` 设环境。
  - grok、agy、ama：与本机 Windows 相同的启动器表。ama 用目标机自带的那份，带目标机上的 `--profile`；模型密钥不兑换（契约 §26.4/§26.5）。
  - `custom:` 条目改了程序名时，远端仍不注入（`remote-canvas-injection.md` §4 的已知边）。
- **零写入**：除了 Worker 状态目录，目标机上不写任何文件；不写用户的 CLI 全局配置，不写 PATH，也不写注册表。

#### §3.3.4 终端：ConPTY / Session Host

- 新增 Worker 操作族 `term.*`（§4.4），在目标机上调用它自己的 `TerminalBackend`（`terminal/backend.ts:288-340`）。后端由目标机的 `select.ts` 选：Windows 用 `sessionHost`，POSIX 用 `tmux`，都没有时降为 `direct`。
- 会话的持久性由目标机后端决定。`sessionHost` 与 `tmux` 不随 Worker 退出（`terminal-host-design.md` §2、§3），所以链路断了 PTY 还在。
- 每个会话的 `backend_ref` 记在控制端的 `terminal_sessions` 里，格式是 `<hostId>:<内层 kind>:<内层 ref>`，`backend_kind = 'worker'`。重连时用 `term.list` 对账并接回（adopt）。
- 环境：节点身份、代次、端点文件、`ARMADRA_SHIMS` 等作为 `term.create` 的 `env` 直接传进去，不经 shell 拼接，因此也没有 `remoteShellCommand`（`ssh/argv.ts:182`）那套引号限制。PATH 前插垫片目录由 Worker 侧完成；Windows 的 PATH 分隔符是 `;`。
- shell：Windows 缺省用 PowerShell（`pwsh` 优先，没有就 `powershell.exe`），可由目标机设置覆盖。页面拼启动行时，`agent/launch.ts:195-198` 的 shell 方言判断要认出 `host.platform === "win32"`，给出 PowerShell 方言，不再因为是远端就按 posix 拼。

#### §3.3.5 ACP 适配器

- `AcpTransport`（`acp/host.ts:305-315`）扩成两种：今天的 argv 改写（本机、SSH）；新的 `stream`：返回一个已经起好的进程句柄 `{ stdin, stdout, stderr, kill, exited }`。
- 配对主机上的 ACP 适配器经 Worker 新操作族 `proc.*`（§4.4）起在目标机上：
  - argv 与 env 直接传过去，`cwd` 由 Worker 先 `chdir` 判存在，不成立就失败，不在家目录里悄悄起（与 `acp/ssh.ts:122-150` 的语义相同）。
  - stdout/stderr 以推送帧回到控制端，stdin 以请求帧写入。
  - 程序解析在目标机做，走 Windows 的 `.cmd` 处理规则（`agent/windows-shim.ts`、`agent/canvas-launch.ts:51-74,156-160`）。
- **生命周期**：适配器是 Worker 子进程的子进程，链路断了就会随之结束。v1 接受这一点：断线时 ACP 会话按「驱动意外退出」处理，主机回来后走已有的复活路径（同一行起下一代并 `session/load`，见 `architecture.md` 约 L380-390、#1075/#1077）。要让 ACP 跨断线存活，需要目标机有常驻的进程宿主，列入未决（§7）。
- 装没装由 `agents.probe` 答（`remote/node-probe.ts:159`）。画布 MCP 是目标机上的 `armadra-hook mcp`，走 Hook 中继。

#### §3.3.6 凭据

- CLI 账户、模型与权限策略留在各自那台机器上（`Armadra/AGENTS.md`「Agent 保留各 CLI 的账户」）。控制端不把节点凭据、ama 模型密钥、forge 令牌发给执行主机（契约 §26.5 的规则推广到配对主机）。
- Git 的 fetch/push 用目标机自己的凭据助手（Windows 凭据管理器）。拉不下来就答 `ref_unavailable`，原因原样给出（已脱敏）。
- 配对会话的令牌在控制端的系统钥匙串里（`sources/secrets.ts`；Windows 见 #751）。Worker 链路不新增长期凭据。

### §3.4 跨机节点与归属粒度

**结论：节点级。** 理由：

1. 需求要求同一块画布上同时有本机节点和别的机器上的节点。工作空间级做不到。
2. 节点级在代码里已有先例：SSH 终端是 `data.ssh.hostId`（`ssh-host.ts:12-19`），连线授权、投递、状态都没因此分叉。
3. 文件、Git、资源面板仍然需要「这个工作空间的文件在哪」的唯一答案，所以工作空间级的 `executionHostId` 保留。

**数据：**

- 节点数据新增 `host: { hostId: string }`，只有配对主机写这个字段。SSH 节点保留 `ssh.hostId`，不改名：重命名持久数据要迁移，而且不带来行为差异。
- `terminal/ssh-host.ts` 旁边新增 `terminal/node-host.ts::nodeHostOf(data, workspace)`，统一回答 `{ kind: "local" | "ssh" | "paired", hostId }`。全 core 只在这一处读节点归属，`acp/ssh.ts`、`resources/sessions.ts` 和终端管理器都改为调它。
- 节点的 `cwd` 是目标机上的原生绝对路径，取自该工作空间在该机器上的检出（§3.6）。
- 一个节点起过之后，它的主机不能改。要换机器，用已有的跨主机交接（契约 §21.1）建新节点。

**规则：**

- 工作空间在本机、节点在配对主机上：节点的文件预览、diff 等经节点所在主机读。交付看板的分支事实经该主机的 `git.*` 读，这与 #1000 对远程主机节点的处理是同一条路径。
- 连线不受机器影响：同一块板上两节点可以连线，连线授权、链接文档由 core 编译，都与机器无关（契约 §128）。读对端转录（`context_reads`）时，如果对端在另一台机器上，经该主机的 Worker 读（参照 `handoff/remote-capture.ts`），读不到就答 `host_offline`。

### §3.5 `open-agent` / `team --host`

```text
open-agent --agent claude --task "…" --host <机器名或 id> [--ref <分支|commit>] [--worktree <名字>] [--cwd <检出内目录>]
team --member "reviewer|agent=codex|host=win-box|worktree=fix-1" --host <缺省机器> --ref <分支>
```

- `--host` 的取值：机器名（列表里的 `name`，不区分大小写）或 id；`local` 或 `this` 表示控制端本机。不给时与今天相同：取工作空间的执行主机（`memberSsh`，`member-options.ts:22-31`）。
- 解析顺序：
  1. 主机存在且启用（`host_unknown` 404 / `host_disabled` 403）；
  2. 在线（`host_offline` 503）；
  3. 能力齐全（`host_outdated` 409）；
  4. 仓库就绪（§3.6，`checkout_missing` / `repo_mismatch` / `ref_not_pushed` / `ref_unavailable`，均 409）；
  5. `--worktree` 在目标机上建；
  6. `--cwd` 交给目标 Worker 判定。

  任何一步失败都整个动词拒绝，不建半个节点。这和 `ensureWorktree` 的约定相同（`worktree.ts:85-90`）。

- `--task-id` 幂等照旧。同一个任务 id 换了 `--host`，答 `task_conflict`。
- `--resume` 只接回同一主机上的会话。跨主机接回答 `resume_unsupported`，ama runner 已经会去掉它重试（`runners.ts:11-15`）。
- `team` 的成员级 `host=` 与 `worktree=`、`cwd=`、`resume=` 不分先后。`--host` 是全队缺省。
- **派活权限**：发起者是配对主机上的节点时（它的 Hook 请求经那台的中继来），`--host` 只能是它自己所在的主机。要派到其他机器（包括控制端本机），这次 `open-agent` 会进审批卡，由人确认（复用 `agent_approvals`，类型 `cross_host_dispatch`）。见 §3.9。
- **技能与帮助**：`canvas help --topic dispatch` 加一节「派到别的机器」，写清三条就绪规则和失败时该做什么：停下，用 `ask` 问人，不要自己 push、不要自己 clone。帮助文本由 `core/browser/verb-spec` 同类的单一清单生成（契约 §132）。
- **ama**：host-api 的 `task` 增加可选参数 `host`，runner 照传 `--host`（`agent-host/ama/runners.ts`）。旧 ama 不带这个参数时行为不变。这一项要在 armadra-agent 仓开 Issue。

### §3.6 仓库就绪规则

**检出登记**：每个（工作空间，机器）对应一条「项目在那台电脑上的位置」，存进新表 `host_checkouts`。

- 登记入口有两个：界面（§3.10），或协调者经新动词 `host-checkout --host <机器> --path <目标机路径>`。后者需要人工批准，复用审批卡。
- 登记时控制端经目标 Worker 核对：
  - 路径存在、是 Git 仓库（`git.repositories`）；
  - 主 remote 与控制端工作空间选中的 remote 是同一个仓库。比较前把地址规范化并去掉凭据，选法与 `pr-bind.ts:34-36`、#947 相同；不同就答 `repo_mismatch`。
- 工作空间本身就在那台机器上（`executionHostId` 等于该主机）时，检出就是工作空间根，不需要登记。

**派活时核对 `--ref`：**

1. 缺省 ref 取发起者 `cwd` 所在检出的当前分支，以及它的 HEAD commit。发起者在控制端时经本机 Git，在别的主机上时经那台的 Worker。
2. 控制端核对这个 commit 已经在 remote 上：上游跟踪分支包含它，也就是 `git branch -r --contains`。复用 `git.branches`/`git.history`，必要时在发起者那边先 `fetch`。没推送就答 `ref_not_pushed`，消息里写明分支与 commit，并提示「先推送，或换一个已推送的 commit」。**不自动 push**：push 写的是共享状态，要由人或协调者显式执行。
3. 目标机上：在登记的检出里经仓库队列 `fetch`（`types.ts:227`），确认 commit 可达，不可达答 `ref_unavailable`。然后：
   - 给了 `--worktree <名字>`：在检出的 `.worktrees/<名字>`（`worktree.ts` 的 `WORKTREE_DIR`）用 `createWorktree`（`types.ts:272`）从该 commit 建分支 `<名字>`。已存在就复用，前提是它的 HEAD 包含该 commit，否则答 `worktree_conflict`。
   - 没给 `--worktree`：成员开在检出根里。如果检出根的 HEAD 不是该 commit，答 `ref_mismatch`，并建议加 `--worktree`。**不替人切分支**：检出根可能有人正在用。
4. 节点数据记下 `host.ref = { branch, commit }`，交付看板与交接从这里取。

**拒绝后的行为**写进技能：协调者收到这四类 409 时停止派活，用 `ask` 把原因与建议交给人。

### §3.7 投递、`wait` 与跨机中继

- **不新增跨机消息通道。** 所有队列与状态都在控制端：
  - `send`/`post`：门链（`collab/control/send.ts`）与 `send-queue` 不变。投递最后一步 `TerminalBridge.writeSubmit` 落到 `worker` 后端的 `paste`，或 ACP 的 `session/prompt`（经 `proc.stdin`）。
  - `mailbox` 与唤醒：`collab/wake.ts` 的唤醒也经同一条投递。
  - `child-done`：由 `supervises` 连线与状态事件驱动（`collab/child-done.ts`），状态来自 Hook 中继。
  - `wait` 与 `report`：读控制端的 `agent_status`、`workflow_task_runs` 与收件箱。
- **远端节点发起的动词**（它调 `armadra-hook send …`）经中继到控制端的 Hook 服务，按节点令牌鉴别，与本机节点走同一套逻辑。
- **提交确认**（契约 §131）：读屏用 `capture`，经 `term.capture` 取目标机后端的屏幕。超时预算加上一次往返，`ARMADRA_HOOK_TIMEOUT_MS=4000` 的先例见 `remote-canvas-injection.md` §2.4。

### §3.8 离线与断线语义

| 情况                             | 目标机上                                                                            | 控制端                                                                                                      | 恢复                                                                                                                          |
| -------------------------------- | ----------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| 链路断开（网络、对方 core 重启） | tmux/sessionHost 会话继续跑；ACP 适配器随 Worker 退出                               | 节点头显示「主机离线」；状态保持最后一次上报的值，另加 `hostOffline: true`；`send` 照常入队，不立即失败     | 重连后先 `term.list` 对账并接回，再补一次 `capture` 与程序状态，修正 `agent_status`；ACP 走复活路径；队列在下一次 `idle` 出队 |
| 断开期间 CLI 上报 Hook           | Hook 客户端连不上中继，按原规矩静默退出，不挡 CLI                                   | 这段时间的事件丢失                                                                                          | 重连后按 `capture` 与程序状态（`terminal/program-status.ts`）推断一次，不伪造中间事件                                         |
| 排队项一直等不到                 | —                                                                                   | 照 60 秒清扫与 TTL 过期（`send-pump.ts:16-33`），回执写 `host_offline` 作为原因                             | —                                                                                                                             |
| `wait`                           | —                                                                                   | 目标离线超过 `wait` 本次超时，答 `status: "hostOffline"`（新增值，不算 `failed`）；协调者自己决定等还是改派 | —                                                                                                                             |
| 控制端休眠或退出                 | 会话继续；中继不在                                                                  | 回来后按上面「重连」处理                                                                                    | 同上                                                                                                                          |
| 目标机 Armadra 退出              | tmux 会话活着；Windows 的 Session Host 独立于桌面壳（`terminal-host-design.md` §2） | 同链路断开                                                                                                  | 目标 core 回来、链路重建后接回                                                                                                |
| 目标机重启                       | 会话全部丢失                                                                        | 接回时 `term.list` 里没有这个会话，按「运行丢失」把行结束（`end_reason = host_lost`）                       | 用户或协调者重新派活                                                                                                          |

- 主机离线时，新的 `open-agent --host` 立即答 `host_offline`，不排队。派活需要拿到就绪结论，排队等主机回来会让结论过期。
- 页面不把离线节点画成「已退出」。只在真正确认运行丢失后才结束行。

### §3.9 安全

- **开关**：被控端「远程访问」页新增一行开关「允许我的其他电脑在这里运行 Agent」，存进 `worker-settings.json`（只属于这台机器），缺省关闭。关着时 `/api/worker/link` 答 403 `host_disabled`；关闭的那一刻断开所有现存链路。
- **授权**：
  - 新增权限 `host:execute`（`identity/scopes.ts` 的 `PERMISSIONS`）。只在 owner 的全量授权里，不进任何分享角色，也不能被分享链接与访客兑换（`identity/roles.ts`、`share-scope` 矩阵测试加一条）。
  - 路由声明 `host:execute`，并要求主体是 owner、会话绑定设备钥。经中转时本来就绑定（契约 §78）；局域网 Gateway 路线要求是配对设备会话，不接受浏览器 Cookie 会话。
- **单向**：
  - 链路上只有控制端发请求。目标 Worker 只推事件帧和 `hook.request`。
  - 控制端对 `hook.request` 增加一道核对：请求里的节点令牌对应的节点，归属必须正好是这条链路的主机（`nodeHostOf`）。不是就拒绝，并记审计。这样目标机即使被攻破，也只能冒充分派到它身上的节点，不能冒充控制端本机或其他主机上的节点。现状 SSH 中继是否已有这道核对，未核实；如果没有，一并补上。
  - 目标机拿不到控制端的任何凭据：应用令牌只在控制端替换（`remote-canvas-injection.md` §3）；节点令牌是每个节点一份，只同步给它所在的主机（`integration.ts:193-194`）。
  - 配对主机上的节点发起跨主机派活要过审批（§3.5）。这是为了让「被攻破的执行主机经 Hook 让控制端在别的机器上起进程」这条路必须经过人。
- **令牌**：
  - Hook 中继：Windows 用每链路随机的 `relayKey`，POSIX 用 0600 的 socket。
  - Worker 链路：不新增令牌，用配对会话（可刷新、可撤销）。撤销设备（「账号与设备」页）立即断开链路。
- **范围**：Worker 能读写目标机当前用户有权限的一切，与 SSH Worker 相同。v1 不做目录白名单，列入未决（§7）。
- **审计**：目标机记录链路的开、关与来源设备；控制端记录跨机派活与跨机审批。

### §3.10 界面

界面遵循 `docs/design/design-system.md` 与极简原则：无说明性文字，文案进 i18n，中英同步，只用现有 shadcn 组件。

- **设置 →「机器」**（今天的 `MachinesPage.tsx`，导航名照 #293 是「SSH」；改为「机器」或保留「SSH」并新增一组，二选一见 §7）：
  - 列表三组：这台电脑 / SSH 主机 / 我的其他电脑。
  - 「我的其他电脑」只列 `origin = 'mine'` 的源。每行：名字、平台图标、状态点（在线、离线、待升级）、「用作执行主机」开关。
  - 行的子页：平台与版本、最近健康记录（舰队 §21.3）、本机各项目在那台电脑上的位置（检出登记的增删）。
- **被控端「远程访问」页**：在「这台电脑」那三行下面加一行开关（§3.9）。
- **新建菜单**：有启用的配对主机或 SSH 主机时，Agent 项旁出现机器选择（子菜单「在 <机器> 上」）。选了一台还没登记检出的机器时，弹出一个小对话框选择目标机上的目录：经 Worker `files.list` 浏览，确认后登记并核对 remote。ACP 与终端两种驱动都支持。
- **节点头**：节点主机不是本机时显示机器标识，复用 `panels/ExecutionHostBadge.tsx`，内容是名字加状态点。离线时节点体上覆一层「主机离线」，不清屏。
- **协调者分派面板、会话页**：会话列表的每行带机器标识，可按机器筛选。
- **侧栏**：不变。「我的其他电脑」组照旧用来打开对方自己的画布（#903）。跨机节点是在控制端的画布上。

## §4 契约与数据

### §4.1 迁移 `NNNN_execution_links.sql`

```sql
CREATE TABLE execution_links (
  host_id     TEXT PRIMARY KEY,              -- 'p-' || source_id
  source_id   TEXT NOT NULL UNIQUE REFERENCES client_sources(source_id) ON DELETE CASCADE,
  enabled     INTEGER NOT NULL DEFAULT 1,
  added_at_ms INTEGER NOT NULL
);
CREATE TABLE host_checkouts (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  host_id      TEXT NOT NULL,                -- SSH 主机 id 或 execution_links.host_id
  root_path    TEXT NOT NULL,                -- 目标机原生绝对路径
  repo_key     TEXT NOT NULL,                -- 规范化的仓库标识（去凭据）
  updated_at_ms INTEGER NOT NULL,
  PRIMARY KEY (workspace_id, host_id)
);
```

- 编号合并时取 main 的最大号 +1，并同步 `migrations.lock`。不做旧数据迁移。
- `client_sources` 的主键列名未核实，以 `sources/store.ts:194` 的 `source_id` 为准。
- 节点归属与 ref 存在 `nodes.data_json` 里，不加列。`terminal_sessions.backend_kind` 新值 `worker` 不需要迁移（`0001_initial.sql:108` 没有 CHECK），`parseBackendKind` 加上这个值（`backend.ts:84-91`）。

### §4.2 新增节（号在合并时取）

1. **新增节「配对通道上的 Worker」**：
   - `GET /api/worker/link`（WS；查询参数 `language=1`）的准入、权限 `host:execute`、开关、错误 `host_disabled`/`forbidden`；
   - 帧格式同 §21 引用的 Worker 帧，WS 二进制消息只是字节流的切片；
   - 同一控制端后到的连接顶掉前一条。
2. **新增节「机器列表」**：
   - `GET /api/execution-hosts` 的行加 `transport: "local" | "ssh" | "paired"`、`sourceId?`、`platform?`、`online`；
   - `POST /api/execution-hosts/paired { sourceId }`、`PATCH …/{id} { enabled }`、`DELETE …/{id}`（有节点或工作空间在用时答 409，与 `execution-hosts.ts` 的第 3 条规则相同）；
   - 事件 `host.status`。
3. **新增节「项目在机器上的位置」**：
   - `GET/PUT/DELETE /api/workspaces/{id}/hosts/{hostId}/checkout`，`PUT { rootPath }` 答 `{ rootPath, repoKey }` 或 `repo_mismatch`/`not_git`/`host_offline`；
   - `POST …/readiness { ref? }` 答 `{ ready, branch, commit, reason? }`，派活前页面可以先问；
   - 动词 `host-checkout`。
4. **新增节「Worker 终端与进程」**：Worker 操作与推送帧。
   - `term.create/attach/detach/input/paste/resize/capture/signal/terminate/list`；推 `term.output`（按 attachment）、`term.exit`；
   - `proc.spawn/stdin/closeStdin/kill`；推 `proc.stdout`、`proc.stderr`、`proc.exit`；
   - `integration.materialize`；
   - 能力名见 §4.4。
5. **新增节「跨机派活」**：
   - `open-agent`/`team` 的 `--host`、`--ref`、成员 `host=`；
   - 拒绝码 `host_unknown`(404)、`host_disabled`(403)、`host_offline`(503)、`host_outdated`(409)、`checkout_missing`(409)、`repo_mismatch`(409)、`ref_not_pushed`(409)、`ref_unavailable`(409)、`ref_mismatch`(409)、`worktree_conflict`(409)、`host_forbidden`(403)；
   - 节点数据 `host: { hostId, ref? }`；
   - `wait` 的新状态 `hostOffline`；
   - 审批类型 `cross_host_dispatch`；
   - `end_reason = host_lost`。

### §4.3 要同步修订的既有节（只修订内容，不改号）

- §15.5：`--host`、`--ref`、`hostOffline`。
- §21.2、§21.3：舰队字段 `transport`、`online`、`platform`。
- §13.4：远端注入加 win32 一支。
- §26（SSH 小节）：ACP 的流式传输，以及配对主机遵循 §26.5。
- §33、§68：源行带出 `executionHostId`（已开为执行主机时）。

### §4.4 能力与版本

- 新能力名：
  - `remote.terminal.v1`（`term.*`）；
  - `remote.process.v1`（`proc.*`）；
  - `remote.integration.v3`（含 win32 产物、`pipe` 中继、`materialize`）；
  - `remote.link.v1`（目标 core 支持 `/api/worker/link`，由 `system.hello` 声明，在 Worker 握手之前判定）。
- 新能力登记进 `WORKER_CAPABILITIES`（`capabilities.ts`），舰队据此判定过旧。
- Worker 协议主版本不变（`PROTOCOL_MAJOR = 2`）；契约版本 `CONTRACT_VERSION` 是否要加一，由 W1 评审定（未核实现有 `accept` 对新增操作是否要求加）。
- 统一版本号：跨机派活要求两边版本号的 X.Y 相同，不同就答 `host_outdated`，页面提示升级那台。理由：画布的启动器表与技能随版本变化，两边版本不一致时注入结果不可预期。

## §5 分批

每批一个 PR，每个模块一个提交；CI 全绿后用 merge commit 合并。

| 批  | 内容                                                                                                                                                                                                                           | 仓库                                   | 依赖                           | 可并行               |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------- | ------------------------------ | -------------------- |
| W1  | **传输与机器登记**：`WorkerLink`/`WorkerTransport`，SSH 传输重构为同一接口；目标机 `/api/worker/link` 与开关、`host:execute`；控制端配对传输（局域网 + 中转）；`execution_links` 迁移；机器列表 API 与 `host.status`；舰队字段 | Armadra                                | —                              | 串行前置             |
| W2  | **Worker 终端**：`term.*` 操作（目标机后端 tmux/sessionHost/direct）、控制端 `worker` 后端、接回对账、提交确认的 capture                                                                                                       | Armadra                                | W1                             | 与 W3、W4、W7a 并行  |
| W3  | **Windows 注入与中继**：`integration.locate` 的 win32 分支与 `launchExe`；`remote.ts` 平台分支；`integration.materialize`；管道中继与 `relayKey`；去掉 `integration.ts:258`；hook.request 的节点归属核对                       | Armadra                                | W1                             | 与 W2、W4 并行       |
| W4  | **ACP 经配对通道**：`proc.*`；`AcpTransport` 的 stream 形态；Windows 程序解析；断线后复活                                                                                                                                      | Armadra                                | W1（画布 MCP 依赖 W3）         | 与 W2 并行           |
| W5  | **跨机派活**：`nodeHostOf`；`host_checkouts` 与检出登记 API、`host-checkout` 动词；就绪核对；目标机 worktree；`open-agent/team --host/--ref`、成员 `host=`；跨机审批；技能与帮助；交付看板经主机读分支                         | Armadra                                | W1、W2（终端成员）、W3（注入） | W4 合入后补 ACP 成员 |
| W5b | ama host-api `task(host=…)` 与 runner 照传                                                                                                                                                                                     | armadra-agent + Armadra（runner 一侧） | W5 契约定稿                    | 与 W6 并行           |
| W6  | **离线语义**：`hostOffline` 覆盖状态、`wait` 的 `hostOffline`、排队回执原因、`host_lost`、重连后对账                                                                                                                           | Armadra                                | W5                             | 与 W5b、W7b 并行     |
| W7a | **界面·机器**：机器列表三组、「用作执行主机」、被控端开关、子页健康                                                                                                                                                            | Armadra（web）                         | W1                             | 与 W2–W4 并行        |
| W7b | **界面·画布**：新建菜单选机器、检出目录对话框、节点头机器标识与离线覆盖、会话列表的机器筛选                                                                                                                                    | Armadra（web）                         | W5、W7a                        | 与 W6 并行           |
| W8  | **验收与文档**：`link-e2e` 探针、Windows CI 用例、`architecture.md`、`client-platforms.md` 与设计文档转正、真机验收清单                                                                                                        | Armadra                                | 全部                           | —                    |

- 迁移只在 W1 和 W5（如果 `host_checkouts` 拆出去）。编号在合并时取，不预占。
- W2、W3、W4 改的文件不重叠：分别是 `terminal/worker-backend` + `remote/terminal-worker`、`hook/install/remote` + `remote/integration*`、`acp/host` + `remote/process-worker`。
- W5 是唯一改 `collab/control/{nodes,member-options,worktree}.ts` 的批，避免并行冲突。

## §6 测试与验收

### §6.1 单元与集成（三平台 CI）

- **W1**：
  - `transport.test`：SSH 与配对两种传输都喂给同一套 `Connection` 用例：写出未答答 `unknown_outcome`、只读重放一次、过大帧在写前拒绝。
  - `link-route.test`：开关关、非 owner、非设备会话、缺 `host:execute` 都拒绝；关闭开关时断开现有链路；同一控制端第二条连接顶掉第一条；WS 断开后 Worker 子进程退出（只按自己的 PID 判断）。
  - 只读授权矩阵：`host:execute` 不出现在任何分享角色里。
- **W2**：`worker-backend.test` 让 `worker` 后端跑通 `backend.test` 的契约用例（create、attach、input、paste、resize、capture、terminate），内层分别用 direct 与假 sessionHost；断线后 `term.list` 接回；目标会话已消失时结束为 `host_lost`。
- **W3**：
  - win32 产物生成在任何平台都能测（传 `platform: "win32"`）：路径分隔、`.launch` 内容、端点文件里是 `relayKey` 而不是应用令牌。
  - Windows 作业（`describe.skipIf(process.platform !== "win32")`）：真管道中继，Hook 客户端经管道到 Worker，再经帧到控制端 Hook 服务；用错的钥匙握手被拒；管道 ACL 只给当前用户。
- **W4**：`proc.*` 回显适配器（复用 `acp/fixture.ts`），跑 `initialize` → `session/new` → `prompt` → `cancel`；断线后复活走 `session/load`。Windows 作业验证 `.cmd` 适配器的解析。
- **W5**：
  - `cross-host.test`：`--host` 的解析顺序与每个拒绝码；`--task-id` 换主机答 `task_conflict`；`team` 的成员 `host=`；配对主机上的节点跨机派活进审批；`hook.request` 冒充别的主机上的节点被拒。
  - 就绪规则覆盖：未推送、remote 不同、检出缺失、目标 fetch 不到、worktree 已存在但 HEAD 不含该 commit。
- **W6**：离线期间 `send` 入队、TTL 到期回执 `host_offline`、`wait` 答 `hostOffline`、重连后出队且 `child-done` 只发一次。

### §6.2 e2e 探针（新增 `tools/ci/e2e.d/link-e2e.json`）

- 同一台 CI 机器起两份 core：A 是控制端，B 是执行主机。各自用隔离的 `ARMADRA_DATA_DIR` 和 `probe-home.mjs` 的临时 HOME，经回环 Gateway 配对（复用 `gateway-e2e` 的配对步骤）。
- 场景：
  1. B 开关关着时 A 连不上，打开后连上；机器列表里 B 在线。
  2. A 登记 B 上的检出（同一个本地 bare remote），用 `open-agent --host B --worktree w1` 起假 CLI（`terminal-agent.fixture.mjs`）。假 CLI 经垫片拿到注入，SessionStart 经中继到达 A。
  3. A 上的协调者 `send` 给 B 节点 → 投递 → 假 CLI 完成并 `report` → A 的 `wait` 返回 `done`、`child-done` 回流。
  4. 杀掉 B 的链路（只杀探针自己记下的 PID）：B 节点显示离线；`send` 入队；恢复后出队；PTY 内容不丢。
  5. 未推送的 ref 答 `ref_not_pushed`；remote 不同答 `repo_mismatch`。
  6. 经假中转（`fake-relay.fixture.ts`）重复场景 2–3，验证端到端通道上的 WS 链路。
- Windows CI 跑场景 1–4，B 侧终端后端是 sessionHost。前提是 CI 的 Windows 作业能起 sessionHost，未核实；起不了就用 direct，并在清单里标明。

**实际落地（W8）：** 探针是 `tools/probes/agent-e2e/scenario-30-cross-machine.mjs`（`tools/ci/e2e.d/link-e2e.json` 跑 `--only 30`，A 档，约 1 分钟）。与上面的设想不同之处：

- 假 CLI 是探针自带的脚本（借 Claude 的 hook 适配），不是 `terminal-agent.fixture.mjs`；ACP 一格用目录批的假 ACP 代理，经目标机 `PATH` 上的 `claude-agent-acp` 起。自定义 ACP 条目在配对主机上没有画布注入，起不来，所以没用它。
- 场景 4 的「杀链路」是杀 B 的 core 进程（探针自己的 PID）再用同一端口重启；目标机上的假 CLI 留在 tmux 里不受影响，重连后收到排队的消息且只收到一次。
- 场景 6（假中转）没有跑：需要 armadra-cloud 的中继，列入真机清单。
- 场景 1–4 没有进 Windows 作业（没有 tmux）；Windows 一侧只有 `describe.skipIf(process.platform !== "win32")` 的单元用例（命名管道中继、`.cmd` 适配器解析、根登记取规范长路径），B 侧终端后端是 sessionHost 的真机验证在清单里。

### §6.3 真机验收（需用户，写进验收清单）

1. Mac 当控制端，Windows（家用版或专业版，无 sshd）当执行主机，分别在局域网和经 relay.armadra.com 两条路线上：
   - 在 Windows 上新建工作空间，文件与 Git 面板可用；
   - Windows 上的 Claude Code 终端节点拿到注入，Hook 状态点变化正常；
   - Codex 的 ACP 节点能对话、能审批；
   - ama 节点用 Windows 上自己的登录。
2. 同一块 Mac 画布上：Mac 的协调者 `team` 派一个成员到 Windows（`host=win`，worktree），一个留在本机；连线授权、`send`、`wait`、`report`、交付看板都正常。
3. Windows 合上盖或断网 5 分钟后恢复：节点接回，排队消息送达，没有重复的 `child-done`。
4. Mac 休眠后恢复：Windows 上的会话还在，状态在一次对账后正确。
5. 反向：Windows 当控制端，Mac 当执行主机。验证两边的开关各自独立。
6. 撤销 Windows 对 Mac 的设备授权后，链路立即断开。

全部真机项都用隔离数据目录：两台都设 `ARMADRA_DATA_DIR`，不碰真实数据。

## §7 风险与未决问题

**风险：**

1. **经中转的终端流量。** 终端输出是持续流，经互联网路线有延迟、占流量配额（流量计量见契约 §76）。缓解：
   - `term.output` 只在有 attachment 时推送；
   - 没人看的时候只靠程序状态与 Hook 事件，不推送屏幕内容；
   - 节能休眠（`terminal-host-design.md` §7）照旧生效。

   中转对长连接与单消息的限制未核实，需要在 W1 里测量。

2. **Windows 会话宿主还没完成真机验收**（`terminal-host-design.md` 状态行）。W2 在 Windows 上的可靠性受它限制，所以真机验收应该先跑本机 Windows 的终端。
3. **控制端是单点。** 控制端不在线时，远端运行照常，但状态、投递与审批都停摆。这是「运行状态在控制端」的直接代价，界面要让人看得出来：节点头显示「控制端离线期间的事件已按屏幕推断」。
4. **版本偏差。** 两台电脑升级不同步时，跨机派活会被版本门挡住。要在机器列表里清楚提示升级哪一台。
5. **目标机被攻破的影响面。** 有了节点归属核对和跨机审批，影响限于它自己的节点；但它仍能读到发给这些节点的投递内容。投递内容本来就是给那台机器上的 Agent 的，可以接受。

**未决**（2026-12-07 按各条建议暂定：1 改成「机器」；2 另开 Issue；3 v1 用复活；4 v1 不做白名单；5 走审批；6 两者都有、动词经审批；7、8 在 W5、W1 评审时定）：

1. 设置页导航名：改成「机器」，还是保留 #293 的「SSH」再新增「我的其他电脑」组。建议改成「机器」，因为现在不止 SSH 一种。
2. SSH 主机要不要也切到 Worker 终端（能力齐全时）。这样会统一远端 PTY 归属，代价是改变 SSH 节点「控制端 tmux 窗格可重连」的现状。建议另开 Issue，不在本批做。
3. 跨断线存活的 ACP：目标机需要一个常驻的进程宿主（可以扩展 Session Host，让它管理非 PTY 进程）。v1 用复活代替。
4. 目标机目录白名单（只允许 Worker 访问登记过的检出）：更安全，但会挡住「浏览目录来登记检出」这一步。建议 v1 不做，设置里留一个开关作为后续。
5. 配对主机上的节点跨机派活走审批，还是干脆禁止。建议走审批，并可以按主机设置「信任此主机派活」。
6. 检出登记是否允许协调者自己发起（`host-checkout` 动词加审批），还是只在界面上做。建议两者都有，动词必须经过审批。
7. 交付看板对配对主机上 fork 检出的 PR 关联，是否完全复用 #1000 的实现（未核实 #1000 对 SSH 主机的实现能否直接泛化到经 `executeOn` 的配对主机）。
8. `CONTRACT_VERSION` 要不要加一（§4.4）。
