# 跨机器验收清单

多台电脑当执行主机（契约 §144、§148–§150、§152、§153，设计见[跨机器 Agent](../design/cross-machine-agents.md)）的验收分两层：

- **回环探针（自动）**：`node tools/probes/agent-e2e.mjs <输出目录> --only 30`，CI 条目 `link-e2e`。同一台电脑起两个真 core（控制端 A、执行主机 B，各自 `ARMADRA_DATA_DIR=/tmp/armadra-w8-{a,b}-<随机>` 与临时 HOME，只听 `127.0.0.1`），覆盖配对与开关、跨机派活、投递与回报、断线排队与重连、就绪核对、跨机审批、ACP。前置：`pnpm libs:build`、`pnpm --filter @armadra/desktop build`、tmux、git。
- **真机（手动，本页）**：回环探针替代不了的项。下面每条由维护者在两台真电脑上做，做完在 PR 或 Issue 里记结果。

回环探针没有覆盖、也没有在 CI 里跑的：

| 项                                           | 原因                                                                                                                                     |
| -------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| 经中继（端到端通道）重复派活与投递           | 要 armadra-cloud 的中继，探针环境里没有；只在真机清单第 1 条的中继路线验                                                                 |
| Windows 作业里的探针场景（B 侧 sessionHost） | CI 的 Windows 作业没有 tmux，场景 30 只在 Linux、macOS 上跑；Windows 只有单元用例（命名管道中继、`.cmd` 适配器解析、根登记取规范长路径） |
| 自定义 ACP 条目在配对主机上                  | 没有画布注入，起会话答 500（`custom:… has no canvas injection`），探针改用内置 `claude` 的适配器位；是否要支持另议                       |

## 通用约定

- 两台电脑都用隔离数据目录：`ARMADRA_DATA_DIR=<临时目录>`，不碰真实数据。Windows 上用 PowerShell 的 `$env:ARMADRA_DATA_DIR`。
- 只结束自己起的进程。
- 两边装同一个版本（主次号相同），否则跨机派活会答 `host_outdated`。
- 路线有两条，每个项都在两条上各做一遍：**局域网**（同一网段，Gateway 配对）与**中继**（`relay.armadra.com`，两台电脑在不同网络）。

## 1. Windows 当执行主机，Mac 当控制端

Windows 用家用版或专业版，不装 sshd。

- [ ] 在 Mac 的设置里配对 Windows（二维码或配对链接），把它开成执行主机；Windows 上打开「允许我的其他电脑在这里运行」。机器列表里它在线，版本无「待升级」。
- [ ] 在 Windows 上新建工作空间：文件面板与 Git 面板可用。
- [ ] 项目登记检出：选 Windows 上的目录，remote 核对通过；换成另一个仓库答 `repo_mismatch`。
- [ ] Windows 上的 Claude Code 终端节点拿到注入：启动器与垫片在 Windows 状态目录下，Hook 状态点正常变化（`working` / `idle`）。
- [ ] Codex 的 ACP 节点能对话、能审批（`.cmd` 适配器在 Windows 上解析成功）。
- [ ] ama 节点用 Windows 上自己的登录，不借 Mac 的。
- [ ] Session Host 在 Windows 上起得来、关掉桌面壳后会话仍在（终端宿主真机验收的前置，见[终端宿主](../design/terminal-host-design.md)状态行）。先跑这一条。

## 2. 本机与 Windows 成员组队

- [ ] Mac 的协调者 `team` 派一个成员到 Windows（`host=win`，带 `worktree`），另一个留在本机。
- [ ] 连线授权、`send`、`wait`、`report`、交付看板都正常；Windows 成员的 worktree 在 Windows 检出的 `.worktrees/<名字>` 下。
- [ ] 未推送的起点答 `ref_not_pushed`；Windows 成员请求在别处派活时界面弹出审批，拒绝后什么都不建。

## 3. 断网恢复（30 秒）

- [ ] Windows 断网 30 秒后恢复：节点头显示「主机离线」后回到正常，没有画成已退出。
- [ ] 离线期间 `send` 给它的消息排队，回来后送达且只送一次；`wait` 在离线时答 `hostOffline`（不是 `failed`）；没有重复的 `child-done`。
- [ ] 把同样的断网延长到 5 分钟：排队项到期，发送方收件箱收到 `host_offline` 回执。

## 4. 休眠

- [ ] Mac（控制端）休眠后恢复：Windows 上的会话还在，状态经一次对账后正确。
- [ ] Windows（执行主机）休眠后恢复：同上，链路自动重连。

## 5. 目标机重启

- [ ] 重启 Windows：回来后链路重建；原来的终端会话丢失，对应节点以 `host_lost` 结束（不是 `exited`），附「重新派活」提示；重新派活后正常。
- [ ] 只退出 Windows 上的 Armadra（不重启系统）：会话由 Session Host 保活，重新启动后接回。

## 6. 真实局域网与中继

- [ ] 局域网：第 1–5 条在同一网段上做一遍。
- [ ] 中继：两台电脑在不同网络，经 `relay.armadra.com` 做第 1–5 条；终端输出的延迟可接受，没人看节点时不持续推屏幕内容。
- [ ] 中继对长连接与单消息的限制：派一个会持续大量输出的任务，链路不被中继掐断（设计 §7 风险 1 的测量项）。

## 7. 反向与撤销

- [ ] Windows 当控制端、Mac 当执行主机：两边的「允许我的其他电脑在这里运行」各自独立，互不影响。
- [ ] 撤销 Windows 对 Mac 的设备授权后，链路立即断开，Windows 上的节点显示「主机离线」，`wait` 答 `hostOffline` 且 `permanent: true`、`cause` 为 `host_forbidden`。
- [ ] 关掉被控端开关：同样立即断开，`cause` 为 `host_disabled`。
