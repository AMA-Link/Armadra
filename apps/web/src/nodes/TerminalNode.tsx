import { scoped } from "../sources/scope";
import * as React from "react";
import {
  ArrowUpDown,
  Boxes,
  GitCommitHorizontal,
  RotateCw,
  Share2,
} from "lucide-react";
import { requestGitUncommitted } from "@/panels/git/focus";
import { useQuery } from "@tanstack/react-query";
import { toast } from "@/ui/toast";
import { errorCode, runtimeApi } from "@/api/client";

import { Badge } from "@/ui/badge";
import { IconButton } from "@/ui/icon-button";
import { Input } from "@/ui/input";
import { Popover, PopoverAnchor, PopoverContent } from "@/ui/popover";
import {
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
} from "@/ui/dropdown-menu";
import { usePreferencesStore, useT } from "@/app/preferences-store";
import { terminalSchemeAttribute } from "@/terminal/surface/appearance";
import { nextSurfaceStatus } from "./terminal-surface-status";
import { useCanAnswer } from "@/app/use-access";
import { useCanvasStore } from "@/store/canvas-store";
import { AccountBindingBadge } from "@/agent/account/AccountBindingBadge";
import { agentLabel } from "@/agent/launch";
import { NodeTypeMark } from "./NodeTypeMark";
import { useAgentModels } from "../agent/models";
import { useNodeCapabilities } from "@/agent/capabilities";
import { PendingLaunchButton } from "@/agent/PendingLaunchButton";
import { ManualRunButton } from "@/agent/ManualRunButton";
import { useSimpleMode } from "@/acp/simple-mode";
import { lineOf } from "@/agent/display";
import { useAgentStatus, useAgentStatusStore } from "@/agent/status-store";
import { useBareLaunch } from "@/app/use-bare-launch";
import {
  headerStateFor,
  useProgramSeen,
  useProgramStatus,
  useProgramStatusStore,
} from "@/agent/program-status-store";
import {
  BELL_FLASH_MS,
  TerminalSurface,
  type TerminalSurfaceHandle,
  type TerminalSurfaceStatus,
} from "@/terminal/TerminalSurface";
import { autoNameNode } from "@/meta/annotations";
import { HandoffBadge } from "@/agent/handoff/HandoffBadge";
import { ContextReadsBadge } from "./ContextReadsBadge";
import { DeliveryQueueBadge } from "./DeliveryQueueBadge";
import { DependencyWaitBadge } from "./DependencyWaitBadge";
import { DriveBadge } from "./DriveBadge";
import { StalledBadge } from "./StalledBadge";
import { MemoryBadge, MemoryMenuLabel } from "@/panels/resources/MemoryBadge";
import { openHandoff } from "@/agent/handoff/handoff-targets";
import { useSshHosts } from "@/panels/settings/ssh-hosts";
import { HostOfflineCover } from "@/machines/HostOfflineCover";
import { MachineChip } from "@/machines/MachineChip";
import {
  machineOfNode,
  nodeHostId,
  nodeHostOffline,
} from "@/machines/machines";
import { useMachines } from "@/machines/use-machines";
import { GithubReferenceBadge } from "@/panels/github/GithubReferenceBadge";
import { NodeShell, type NodeShellProps } from "./NodeShell";
import { NodeStatusPopover } from "./NodeStatusPopover";
import type { NodeBodyProps } from "./registry";
import { answerHeaderApproval } from "@/approval/header-answer";
import { headerApprovalOf } from "@/acp/plan-card";
import {
  TERMINAL_NODE_ATTRIBUTE,
  registerTerminalFind,
  registerTerminalHandle,
} from "./terminal-registry";
import { featureEnabled } from "@/lib/features";
import { canUseAcp, driverOf, switchDriver } from "@/acp/driver";
// 副作用：注册 Agent 专属的右键菜单项（重启 / 权限模式 / 回收）
import "./terminal-menu";
import { DeliveryBadge } from "@/delivery/DeliveryBadge";
import { WorkflowStepBadge } from "@/workflow/node-steps";
import { MembersChip } from "@/coordinator/MembersChip";
import { SessionSkeleton } from "@/acp/SessionSkeleton";
import { sessionsQuery } from "@/agent/sessions";
import { Button } from "@/ui/button";
import { useNodeBodyMode, useNodeBodyStore } from "./node-body-mode";
import { useSessionBodyProcess } from "./use-session-body-process";

/**
 * ACP 驱动的节点体（ACP 设计 §6）。按需加载：消息流带着 Markdown 渲染，
 * 一块只有终端的画布不该为它付体积。
 */
const SessionView = React.lazy(() => import("@/acp/SessionView"));

/** 清未读（本地 + 回执）。已读时是空操作，可以随手调。 */
function markNodeRead(nodeId: string): void {
  const store = useAgentStatusStore.getState();
  if (store.statuses[scoped(nodeId)]?.unread) store.markRead(nodeId);
  // 程序自报的 `done` / `error` 同理：看过就收起光晕（契约 §53）。
  useProgramStatusStore.getState().markSeen(nodeId);
}

/**
 * 终端节点（含 Agent，§5.1）。节点体就是 xterm；头部按 §3.4 排：
 * Agent chip → 退出码 → 状态胶囊 →（blocked 时）允许/拒绝 → 右侧图标钮。
 */
const CARD_NOTICES: readonly string[] = [
  "unconfirmed",
  "mismatch",
  "ambiguous",
  "not_sent",
  "unverified_version",
  "mode_excluded",
];

export function TerminalNode({ id, node, selected, collapsed }: NodeBodyProps) {
  const t = useT();
  const setPanel = useCanvasStore((state) => state.setPanel);
  const data = node.data.kind === "terminal" ? node.data : undefined;
  const agent = data?.agent;
  // SSH 终端（§21）：头部 chip 显示主机名；主机被删掉时退回 id，
  // 免得节点看起来像一个普通本地终端。
  const hosts = useSshHosts();
  const sshLabel = data?.ssh
    ? (hosts.find((host) => host.id === data.ssh?.hostId)?.name ??
      data.ssh.hostId)
    : null;
  // 节点在别的机器上：头部标机器；那台机器掉线时节点体盖「主机离线」。
  const machines = useMachines(nodeHostId(data) !== null);
  const machine = machineOfNode(data, machines);
  const agentStatus = useAgentStatus(id);
  const hostOffline = nodeHostOffline(machine, agentStatus);
  // 零注入（契约 §113）：没有 hook，审批答不了、画布工具与协作消息都没有。
  const bare = useBareLaunch(agent?.id);
  // 终端程序自报的状态（契约 §53）。普通终端也有：一个跑部署脚本
  // 的 shell 一样会停下来等人。
  const programStatus = useProgramStatus(id);
  const programSeen = useProgramSeen(id);
  // 节点体二选一（ACP 设计 §4.1）：头部、徽标、菜单两种驱动共用。
  const driver = driverOf(agent);
  // 终端驱动的 Agent 节点可以把节点体换成只读的会话内容（设计 §5.3）：不切驱动。
  const bodyMode = useNodeBodyMode(id, agent);
  const sessionBody =
    Boolean(agent) && driver === "terminal" && bodyMode === "session";
  // 会话体没有终端表面：进程由 core 起（设计 §5.4）。
  useSessionBodyProcess(id, sessionBody);
  // 终端配色「始终深色」：外框与头部跟着里面的 xterm 一起深（#501）。
  // 只有节点体真是 xterm 时才算；ACP 会话视图与会话内容体不是终端。
  const termScheme = usePreferencesStore((state) =>
    driver === "terminal" && !sessionBody
      ? terminalSchemeAttribute(state.terminal.colorScheme)
      : undefined,
  );
  const surfaceRef = React.useRef<TerminalSurfaceHandle>(null);

  const [surface, setSurface] = React.useState<TerminalSurfaceStatus>({
    connection: "idle",
    exitCode: data?.lastExitCode ?? null,
    error: null,
    // 表面还没挂上，谈不上在渲染；第一次 `onStatusChange` 就会覆盖它。
    render: "offscreen",
  });
  // 换到会话视图：终端表面已经卸下，它最后报的「已退出」属于上一种驱动的那
  // 一代进程，不能挂在新会话的节点头上。
  React.useEffect(() => {
    if (driver !== "acp" && !sessionBody) return;
    setSurface((current) =>
      current.connection === "idle" && current.exitCode === null
        ? current
        : { ...current, connection: "idle", exitCode: null, error: null },
    );
  }, [driver, sessionBody]);
  const [findOpen, setFindOpen] = React.useState(false);
  const workspaceId = useCanvasStore((state) => state.workspace?.id ?? null);
  const [query, setQuery] = React.useState("");
  /** BEL：头部图标闪 600ms（§18.3 铃声行）。只换颜色，不改任何尺寸。 */
  const [bell, setBell] = React.useState(false);
  const bellTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);

  const onStatusChange = React.useCallback((next: TerminalSurfaceStatus) => {
    setSurface((current) => nextSurfaceStatus(current, next));
  }, []);

  const onBell = React.useCallback(() => {
    setBell(true);
    if (bellTimerRef.current) clearTimeout(bellTimerRef.current);
    bellTimerRef.current = setTimeout(() => setBell(false), BELL_FLASH_MS);
  }, []);

  const onFind = React.useCallback(() => setFindOpen(true), []);
  // `terminal.search`（⌘F）经命令派发找到这里。
  // 会话视图（ACP）没有终端可搜。
  React.useEffect(
    () =>
      driver === "terminal" && !sessionBody
        ? registerTerminalFind(id, onFind)
        : undefined,
    [id, onFind, driver, sessionBody],
  );

  /*
   * 模型选择（Agent 自动化设计 §1）。
   *
   * 能不能选由求交集的结果说了算：基础适配器声明 → 自定义配置 → CLI 版本
   * 探测 → 执行主机。探测答不上来就是 unknown，unknown 不出现菜单——设计
   * §10「版本降级后隐藏不可用动作」的另一半是：探测失败时也不要画伪按钮。
   */
  const executionHost = data?.ssh ? "ssh" : "local";
  const capabilities = useNodeCapabilities(agent?.id, executionHost);
  const modelSelectable = capabilities.includes("supportsModelSelection");
  // 列表由 Runtime 拼（CLI 自己报的 → models.dev 目录 → 离线写死表），
  // 用户实测过写死表里只有两个过时的 Codex 模型。
  const { models } = useAgentModels(agent?.id);
  const selectModel = React.useCallback(
    (model: string | undefined) => {
      if (!agent) return;
      const { model: _previous, ...rest } = agent;
      useCanvasStore.getState().updateNodeData(id, {
        agent: model ? { ...rest, model } : rest,
      });
      // 不重启：那会杀掉用户正在进行的对话。说清楚它什么时候生效。
      toast.info(
        t("agent.modelQueued", { model: model ?? t("agent.modelDefault") }),
      );
    },
    [agent, id, t],
  );

  // 立即换：同一个会话退出后带新模型接回（契约 §135），只在有会话时给。
  const switchNow = React.useCallback(
    (model: string) => {
      if (!workspaceId) return;
      void runtimeApi
        .switchModel(workspaceId, id, model)
        .then(() => toast.info(t("agent.modelSwitched", { model })))
        .catch((error: unknown) =>
          toast.error(t("agent.modelSwitchFailed"), {
            description: errorCode(error) ?? undefined,
          }),
        );
    },
    [workspaceId, id, t],
  );

  /*
   * 自动命名（Agent 自动化设计 §8）。
   *
   * 触发点是「第一个 Hook 回合」而不是「第一段输出」：`suggest-title` 读的是
   * 转录，而转录要等 CLI 真的应答过一轮才有内容——早于这一刻问，拿回来的只会
   * 是 Agent 的品牌名，把占位标题换成另一个占位标题。
   *
   * 判「已经有回合」用的是 `sessionPhase`/`lastEventAt` 而不是 `state`：
   * 一个刚建好的节点也会有 `state`，但没有 `lastEventAt`。
   *
   * 规则（占位标题才应用、人工改名即锁定、每代次一次）全在 `autoNameNode`
   * 里；这里只负责在合适的时刻叫它一次。
   */
  const reported = Boolean(agentStatus?.lastEventAt);
  // ACP 会话没有 PTY 绑定：会话行的 id 就在节点数据里。
  const sessionId =
    driver === "acp"
      ? (data?.sessionId ?? null)
      : (surface.binding?.sessionId ?? null);
  const generation = surface.binding?.generation ?? null;
  // 只读的会话内容按会话行 id 取时间线；表面卸下了没有绑定时，从会话列表里找。
  // `select` 只留这一个 id：即使没启用，查询的观察者照样收会话列表的每一次
  // 更新；整份列表当 `data` 读的话，每次状态跳动都让所有终端节点陪着重渲。
  const rowSessionId = useQuery({
    ...sessionsQuery(workspaceId),
    enabled: sessionBody && sessionId === null,
    select: (rows) => rows.find((row) => row.nodeId === id)?.sessionId ?? null,
  }).data;
  const bodySessionId = sessionId ?? rowSessionId ?? null;
  React.useEffect(() => {
    if (!agent || !reported) return;
    void autoNameNode(id, { sessionId, generation });
  }, [agent, id, reported, sessionId, generation]);

  React.useEffect(
    () => () => {
      if (bellTimerRef.current) clearTimeout(bellTimerRef.current);
    },
    [],
  );

  // 右键菜单和画布控制 API 拿不到组件 ref，句柄统一走 terminal-registry
  React.useEffect(() => {
    const handle = surfaceRef.current;
    if (!handle) return;
    return registerTerminalHandle(id, handle);
    // 换回终端视图时表面才挂上，句柄要在那时补登记。
  }, [id, driver, sessionBody]);

  // 胶囊 / 光晕的映射表在 status-store：会话侧栏与子代理卡片读同一张表。
  // 启动失败（契约 §52：自动重试一次之后仍没起来）压过上报的状态：此时节点上
  // 没有在跑的 CLI，任何上报都是上一代的。
  const launchFailed =
    Boolean(agent) && driver === "terminal" && surface.launch === "failed";
  // 合并规则在 `program-status-store.ts`：活的上报说了算，程序自报补进度；
  // 没有上报时程序自报画节点头。
  const header = launchFailed
    ? {}
    : headerStateFor(Boolean(agent), agentStatus, programStatus, programSeen);

  // 审批答复是替 Agent 代答（设计 S5）：服务器壳上这块画布的 driver、以及
  // 终端是自己起的 operator 答得了（契约 §23），别人看得见「在等审批」，但不
  // 给按钮。要不要出按钮读 `sessionDisplay().need`（进程已死、休眠的不出）：
  // `approval` = 允许 / 拒绝，`input` = elicitation，卡片在会话体里，按钮带人过去。
  const displayNeed = header.display?.need ?? null;
  // elicitation 的状态是 `waiting` 且带 `pendingId`（契约 §26.1）：只看 `pendingId`
  // 会把它当成审批，头部出允许 / 拒绝却答不了一个表单。按状态和活动层分开。
  const asksQuestion =
    agentStatus?.state === "waiting" ||
    agentStatus?.activity?.phase === "awaiting_input";
  const need: "approval" | "input" | null =
    displayNeed === "input" || (displayNeed === "approval" && asksQuestion)
      ? "input"
      : displayNeed === "approval"
        ? "approval"
        : null;
  const pendingId = agentStatus?.pendingId;
  const canAnswer = useCanAnswer(workspaceId ?? "", sessionId);
  // 挂起的审批不是普通审批（计划审批，core 写在状态帧的 `pendingCard` 上）：头部不给
  // 一键允许 / 拒绝——没看到计划就批准不是人要的；按钮换成「跳到卡片」。读状态帧，
  // 不读时间线：它与 `pendingId` 同一帧到。
  const headerApproval = headerApprovalOf(agentStatus);
  const cardPending = headerApproval.kind === "card";
  const approval =
    agent &&
    !bare &&
    canAnswer &&
    need === "approval" &&
    pendingId &&
    !cardPending
      ? {
          pendingId,
          onAnswer: (decision: "allow" | "deny") =>
            answerHeaderApproval(workspaceId ?? "", pendingId, decision, t),
        }
      : undefined;
  const answerQuestion = React.useCallback(() => {
    const root = document.querySelector(`[${TERMINAL_NODE_ATTRIBUTE}="${id}"]`);
    const card = root?.querySelector<HTMLElement>(
      "[data-slot=acp-elicitation]",
    );
    card?.scrollIntoView({ block: "nearest" });
    card?.querySelector<HTMLElement>("input, button, [role=combobox]")?.focus();
  }, [id]);
  // 零注入下审批入口留着但禁用，原因在悬停提示里。
  const bareApproval =
    agent && bare && (need === "approval" || need === "input") ? (
      <Button
        size="xs"
        variant="outline"
        disabled
        title={t("agents.bare.reason")}
        data-slot="bare-approval"
      >
        {t("node.answer")}
      </Button>
    ) : null;
  // 终端卡的常驻一句（契约 §127）：键没被看到生效，或设置开着却没代答的原因。
  const cardNotice = agentStatus?.cardNotice;
  const cardNoticeChip =
    agent && cardNotice !== undefined && CARD_NOTICES.includes(cardNotice) ? (
      <Badge
        variant="outline"
        size="sm"
        data-slot="card-notice"
        title={t(`node.cardNotice.${cardNotice}`)}
      >
        {t(`node.cardNotice.${cardNotice}`)}
      </Badge>
    ) : null;
  const planButton =
    agent && !bare && canAnswer && need === "approval" && cardPending ? (
      <Button
        size="xs"
        variant="outline"
        data-slot="open-plan-approval"
        onClick={() => {
          // 折叠着的节点先展开，卡片才在 DOM 里；然后按 pendingId 找到那一张卡。
          if (node.collapsed === true) {
            useCanvasStore.getState().setCollapsed(id, false);
          }
          const reveal = () => {
            const root = document.querySelector(
              `[${TERMINAL_NODE_ATTRIBUTE}="${id}"]`,
            );
            const card = pendingId
              ? root?.querySelector<HTMLElement>(
                  `[data-pending-id="${CSS.escape(pendingId)}"]`,
                )
              : null;
            card?.scrollIntoView({ block: "nearest" });
            // 焦点放在「拒绝」上：误按 Enter 也只是拒绝，不会批准一份没读的计划
            // （数字键对计划卡不生效，见 `PermissionCard.onKeyDown`）。
            (
              card?.querySelector<HTMLElement>('[data-option^="reject"]') ??
              card
            )?.focus();
          };
          requestAnimationFrame(reveal);
        }}
      >
        {headerApproval.kind === "card" && headerApproval.card === "plan"
          ? t("acp.permission.planTitle")
          : t("node.answer")}
      </Button>
    ) : null;
  const questionButton =
    agent && !bare && canAnswer && need === "input" && driver === "acp" ? (
      <Button
        size="xs"
        variant="outline"
        data-slot="answer-question"
        onClick={answerQuestion}
      >
        {t("node.answer")}
      </Button>
    ) : null;
  // 答不了的人看见的是同一个「在等审批」，按钮换成一枚「等待接管」（设计系统
  // §5.8、§5.16 权限态）——否则头部只剩一个胶囊，不知道该等谁。
  const awaitingDriver =
    agent &&
    !bare &&
    !canAnswer &&
    (need === "approval" || need === "input") ? (
      <Badge variant="outline" size="sm" data-slot="awaiting-driver">
        {t("node.awaitingDriver")}
      </Badge>
    ) : null;

  const exited =
    surface.connection === "exited" || surface.connection === "failed";
  const simple = useSimpleMode();
  // 节能休眠（终端宿主设计 §7.2）：进程不在，不占内存，也没有人在驱动它。
  const hibernated = surface.render === "hibernated";

  // 头部只有一个状态圆点，文字进悬停提示：启动失败与掉线压过退出，退出压过
  // 休眠，其余沿用 Agent 上报的状态；空闲不画。
  const exitLabel = [
    `${t(
      surface.connection === "failed" && surface.error
        ? "terminal.startFailed"
        : "terminal.exited",
    )}${surface.exitCode === null ? "" : ` ${surface.exitCode}`}`,
    surface.error,
  ]
    .filter(Boolean)
    .join(" — ");
  const nodeStatus: NodeShellProps["status"] | undefined = launchFailed
    ? { tone: "failed", label: t("agent.launch.failed") }
    : !exited && surface.render === "disconnected"
      ? { tone: "failed", label: t("terminal.render.disconnected") }
      : exited
        ? {
            tone: surface.exitCode ? "failed" : "paused",
            label: exitLabel,
          }
        : hibernated
          ? {
              tone: "paused",
              label: t(
                surface.hibernation === "resuming"
                  ? "terminal.hibernation.resuming"
                  : surface.hibernation === "failed"
                    ? "terminal.hibernation.failed"
                    : "terminal.hibernation.label",
              ),
            }
          : header.pill
            ? {
                tone: header.pill.tone,
                label:
                  header.progress === undefined
                    ? t(header.pill.labelKey)
                    : `${t(header.pill.labelKey)} ${t("agent.program.progress", { percent: header.progress })}`,
              }
            : undefined;

  // 状态段点开：Agent 节点才有（阶段一行 + 有下级时的树）。头部显示的是上报状态时
  // 用它翻出的一行，显示的是退出 / 掉线 / 休眠时退回头部自己的 tone 与文案。
  const headerDriven =
    !launchFailed &&
    !exited &&
    surface.render !== "disconnected" &&
    !hibernated &&
    Boolean(header.pill);
  const statusPopover =
    agent && nodeStatus ? (
      <NodeStatusPopover
        nodeId={id}
        status={nodeStatus}
        line={
          headerDriven && header.display
            ? lineOf(header.display, agentStatus?.activity, t)
            : undefined
        }
      />
    ) : undefined;

  /**
   * 头部只留「一眼就要看到」的那几样（F5）。
   *
   * 内存常驻；账号 / 交接 / GitHub 三个徽标只在真的有绑定、有进行中的交接、
   * 有关联条目时才出现，所以它们不算常驻噪音；退出码与掉线是异常，必须说。
   * Agent 名与 SSH 主机名挪进了 `···`：用户的原话是「只想看内存」，而那两样
   * 多数时刻只是一句重复的品牌名。
   */
  const machineChip = machine ? <MachineChip machine={machine} /> : null;
  const headerChips = (
    <>
      {machineChip}
      {agent && bare && (
        <Badge
          variant="outline"
          size="sm"
          title={t("agents.bare.reason")}
          data-slot="bare-launch"
        >
          {t("agents.bare.badge")}
        </Badge>
      )}
      {agent && <AccountBindingBadge agent={agent} nodeId={id} />}
      {agent && <HandoffBadge nodeId={id} />}
      {/* 看门狗的标记（契约 §91）；没有标记不画。 */}
      {agent && !exited && !hibernated && <StalledBadge nodeId={id} />}
      {/*
        启动前在等谁（Agent 自动化设计 §6）。等待与启动都归 core，这里读的是
        依赖表，不是节点数据里的 `pendingLaunch`；没有等待就不画。
      */}
      {agent && (
        <DependencyWaitBadge nodeId={id} workspaceId={workspaceId ?? null} />
      )}
      {/*
        谁在驱动（`agent-delivery.md` §6）。只有真的有人或有 Agent 在驱动时
        才出现：空闲是常态，画出来只是噪音。
      */}
      {!exited && !hibernated && (
        <DriveBadge nodeId={id} sessionId={sessionId} />
      )}
      {/*
        排在这个终端前面的那些（`agent-delivery.md` §4.6）。队空就不画：
        没有人排队是常态。
      */}
      {!exited && (
        <DeliveryQueueBadge nodeId={id} workspaceId={workspaceId ?? null} />
      )}
      {/*
        谁读过这个节点的转录（设计 §10）。没人读过就不画：读取是常态里的
        零次，把 `0` 画出来只是噪音。
      */}
      {agent && (
        <ContextReadsBadge nodeId={id} visible={!collapsed && !exited} />
      )}
      <GithubReferenceBadge nodeId={id} />
    </>
  );

  const headerActions = (
    // `display:contents` 的包裹层：只为了给下面的图标挂一个铃声闪烁类，
    // 它自己不占布局，头部仍然是一行 34px（§18.2 规则 1）。
    <span
      style={{ display: "contents" }}
      {...(bell ? { "data-bell": "true" } : {})}
    >
      {!data?.ssh && !exited && !hibernated && (
        <MemoryBadge
          nodeId={id}
          workspaceId={workspaceId}
          sessionId={sessionId}
          generation={generation}
          visible={!collapsed}
        />
      )}
      <PendingLaunchButton nodeId={id} />
      {data?.launchPolicy === "manual" &&
        agent &&
        ["idle", "exited", "failed"].includes(surface.connection) && (
          <ManualRunButton nodeId={id} />
        )}
      {launchFailed && !exited && (
        <IconButton
          label={t("agent.launch.retry")}
          onClick={() => surfaceRef.current?.restart()}
        >
          <RotateCw />
        </IconButton>
      )}
      {(exited || surface.hibernation === "failed") && (
        <IconButton
          label={t("terminal.rerun")}
          onClick={() => surfaceRef.current?.restart()}
        >
          <RotateCw />
        </IconButton>
      )}

      {/*
        搜索框进了 `···`，但它仍然要挂在头部右端：`PopoverAnchor` 是一个
        零尺寸的锚点，⌘F 与菜单里的「搜索」都只是把 `findOpen` 打开。
      */}
      <Popover open={findOpen} onOpenChange={setFindOpen}>
        <PopoverAnchor asChild>
          <span aria-hidden className="block size-0" />
        </PopoverAnchor>
        <PopoverContent align="end" className="w-[220px] p-1.5">
          <Input
            // eslint-disable-next-line jsx-a11y/no-autofocus -- 设计要求：表单或对话框打开时焦点落到首个输入
            autoFocus
            aria-label={t("terminal.find")}
            size="sm"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                surfaceRef.current?.find(
                  query,
                  event.shiftKey ? "previous" : "next",
                );
              }
              if (event.key === "Escape") {
                surfaceRef.current?.clearSearch();
                setFindOpen(false);
              }
            }}
          />
        </PopoverContent>
      </Popover>
    </span>
  );

  /**
   * 收进 `···` 的那些，排在通用的视图项之前。
   *
   * 只有三样：这是什么、交接给谁、下一次用哪个模型。中断 / 打断这一轮 /
   * 结束进程 / 销毁会话 / 回收 / 重新运行都不在这里——停一个 Agent 的正经
   * 办法是在终端里按键，而画布上的销毁与回收归节点自己的右键菜单。搜索也
   * 一样：⌘F 与头部那个搜索框已经是它的两个入口。
   */
  const menuItems = (
    <>
      {/* 「这是什么」先说：Agent 名与 SSH 主机名以前常驻头部，现在是菜单里
          一行静态说明——它们从来不需要每秒看一眼。 */}
      {!data?.ssh && !exited && !hibernated && (
        <MemoryMenuLabel
          workspaceId={workspaceId}
          sessionId={sessionId}
          generation={generation}
        />
      )}
      {(agent || sshLabel !== null) && (
        <DropdownMenuLabel className="flex items-center gap-1.5 font-normal text-muted-foreground">
          {agent && <span className="truncate">{agentLabel(agent.id)}</span>}
          {sshLabel !== null && (
            <>
              <Badge variant="outline" size="sm" data-slot="ssh-label">
                <ArrowUpDown />
                <span className="truncate">{sshLabel}</span>
              </Badge>
            </>
          )}
        </DropdownMenuLabel>
      )}
      {/* 协作只剩「交接给…」（用户实测反馈 F8）：发消息、读上下文这些动词
          归 CLI 自己的技能，画布这边再摆一份入口只会多一处坏掉的路。
          「引用到 Agent」不在这里重复——它的来源必须是一个白板对象或 Frame，
          入口在那些对象自己的右键菜单里（`menus/reference-menu.tsx`）。
          交接（design §7）：只有 Agent 终端、只有连上了这条 PTY 才给得出会话
          身份，Runtime 按 generation 校验，所以断开时不给入口，而不是让用户
          填完表再被拒。 */}
      {agent && surface.binding && (
        <DropdownMenuItem
          onSelect={() =>
            openHandoff({
              nodeId: id,
              sessionId: surface.binding!.sessionId,
              generation: surface.binding!.generation,
            })
          }
        >
          <Share2 />
          {t("handoff.open")}
        </DropdownMenuItem>
      )}
      {/* Git 的唯一入口（#927 B4）：打开历史并选中「未提交的变更」，Agent 改了
          什么在那里看、在那里提交——节点上不再复制一份 Git 内容。 */}
      {agent && (
        <DropdownMenuItem
          onSelect={() => {
            setPanel("scm", "bottom");
            requestGitUncommitted();
          }}
        >
          <GitCommitHorizontal />
          {t("gitLog.dock.uncommitted")}
        </DropdownMenuItem>
      )}
      {/* 模型选择（Agent 自动化设计 §1、§2.1）。
          只在 CLI 真的支持、版本探测答得上来、执行主机也允许时出现——
          `supportsModelSelection` 是求交集之后的结果，探测失败是 unknown，
          unknown 不画按钮，免得点开一个用不了的菜单。
          改模型不重启已经在跑的会话：那会杀掉用户正在进行的对话。写进
          节点数据，下一次启动的启动行带上它，并如实说明这一点。 */}
      {/* 会话视图 / 终端视图（ACP 设计 §4.2）：当前那一项打钩；没有 ACP
          入口的 Agent 不出现。 */}
      {agent && canUseAcp(agent) && (
        <>
          <DropdownMenuRadioGroup
            value={driver}
            onValueChange={(value) =>
              void switchDriver(id, value === "acp" ? "acp" : "terminal")
            }
          >
            <DropdownMenuRadioItem value="acp">
              {t("acp.view.session")}
            </DropdownMenuRadioItem>
            <DropdownMenuRadioItem value="terminal">
              {t("acp.view.terminal")}
            </DropdownMenuRadioItem>
          </DropdownMenuRadioGroup>
          <DropdownMenuSeparator />
        </>
      )}
      {/* 节点体：终端驱动时可以改看只读的会话内容（设计 §5.3），不切驱动。 */}
      {agent && driver === "terminal" && featureEnabled("sessionMode") && (
        <>
          <DropdownMenuRadioGroup
            value={sessionBody ? "session" : "terminal"}
            onValueChange={(value) =>
              useNodeBodyStore
                .getState()
                .set(id, value === "session" ? "session" : "terminal")
            }
          >
            <DropdownMenuRadioItem value="session">
              {t("acp.body.session")}
            </DropdownMenuRadioItem>
            <DropdownMenuRadioItem value="terminal">
              {t("acp.body.terminal")}
            </DropdownMenuRadioItem>
          </DropdownMenuRadioGroup>
          <DropdownMenuSeparator />
        </>
      )}
      {agent && modelSelectable && (
        <DropdownMenuSub>
          <DropdownMenuSubTrigger>
            <Boxes />
            {t("agent.model")}
          </DropdownMenuSubTrigger>
          <DropdownMenuSubContent className="w-60 max-w-[calc(100vw-24px)]">
            <DropdownMenuItem
              disabled={!agent.model}
              onSelect={() => selectModel(undefined)}
            >
              {t("agent.modelDefault")}
            </DropdownMenuItem>
            {models.map((model) => (
              <DropdownMenuItem
                key={model.id}
                disabled={agent.model === model.id}
                onSelect={() => selectModel(model.id)}
              >
                {model.label}
                {model.source === "cli" && (
                  <span className="ml-auto pl-3 text-caption text-muted-foreground">
                    CLI
                  </span>
                )}
              </DropdownMenuItem>
            ))}
            {sessionId !== null && (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuSub>
                  <DropdownMenuSubTrigger>
                    {t("agent.modelSwitchNow")}
                  </DropdownMenuSubTrigger>
                  <DropdownMenuSubContent className="w-60 max-w-[calc(100vw-24px)]">
                    {models.map((model) => (
                      <DropdownMenuItem
                        key={model.id}
                        disabled={agent.model === model.id}
                        onSelect={() => switchNow(model.id)}
                      >
                        {model.label}
                      </DropdownMenuItem>
                    ))}
                  </DropdownMenuSubContent>
                </DropdownMenuSub>
              </>
            )}
          </DropdownMenuSubContent>
        </DropdownMenuSub>
      )}
    </>
  );

  if (!data) return null;

  return (
    <div
      className="h-full w-full"
      {...{ [TERMINAL_NODE_ATTRIBUTE]: id }}
      // 摸一下终端就算读过了（`markRead` 顺手把回执 POST 给 Runtime）。
      // 指针与鼠标两条路都挂：合成点击（自动化、部分输入设备）只发其中一种。
      onPointerDownCapture={() => markNodeRead(id)}
      onMouseDownCapture={() => markNodeRead(id)}
      // 终端搜索走 `terminal.search` 命令（可改键、受总开关管）；这里以前另写死
      // 一份 ⌘F / Ctrl+F，在 Windows / Linux 上把 shell 的 Ctrl+F 也截走了。
    >
      <NodeShell
        node={node}
        selected={selected}
        headerMark={<NodeTypeMark agentId={agent?.id} />}
        {...(nodeStatus ? { status: nodeStatus } : {})}
        {...(statusPopover ? { statusPopover } : {})}
        {...(header.glow ? { glow: header.glow } : {})}
        {...(approval ? { approval } : {})}
        {...(termScheme ? { termScheme } : {})}
        // 简洁模式：头部只留状态胶囊与审批（ACP 设计 §8 第 3 条）。
        headerChips={
          simple ? (
            <>
              {machineChip}
              {awaitingDriver}
              {bareApproval}
              {questionButton}
              {planButton}
              {cardNoticeChip}
            </>
          ) : (
            <>
              {headerChips}
              {/* 协调者的「N 成员」：点开分派抽屉（设计系统 §5.4）。 */}
              {agent?.id === "ama" ? <MembersChip nodeId={id} /> : null}
              {/* 工作流运行中的步号，紧挨状态胶囊（设计系统 §4）。 */}
              <WorkflowStepBadge nodeId={id} />
              {/* 工作项的阶段：要人处理或排队时（契约 §90.4）。 */}
              <DeliveryBadge nodeId={id} />
              {awaitingDriver}
              {bareApproval}
              {questionButton}
              {planButton}
              {cardNoticeChip}
            </>
          )
        }
        headerActions={headerActions}
        menuItems={menuItems}
      >
        {/* 换驱动时节点体淡入（设计系统 §5.1），尺寸不变。 */}
        <div
          key={sessionBody ? "session" : driver}
          className="relative h-full w-full"
          data-driver={driver}
          {...(sessionBody ? { "data-body": "session" } : {})}
          style={{
            animation: "armadra-fade-in var(--dur-fast) var(--ease-out)",
          }}
        >
          {driver === "acp" ? (
            <React.Suspense fallback={<SessionSkeleton />}>
              <SessionView nodeId={id} data={data} />
            </React.Suspense>
          ) : sessionBody ? (
            <React.Suspense fallback={<SessionSkeleton />}>
              <SessionView
                nodeId={id}
                data={data}
                readOnly
                sessionId={bodySessionId}
              />
            </React.Suspense>
          ) : (
            <TerminalSurface
              ref={surfaceRef}
              nodeId={id}
              data={data}
              collapsed={collapsed}
              onStatusChange={onStatusChange}
              onBell={onBell}
              onFind={onFind}
            />
          )}
          {hostOffline && machine ? (
            <HostOfflineCover name={machine.name} />
          ) : null}
        </div>
      </NodeShell>
    </div>
  );
}
