import type { LucideIcon } from "lucide-react";
import { WORKTREE_FRAME_SIZE, supportedPermissionModes } from "@armadra/shared";
import { toast } from "@/ui/toast";
import { usePreferencesStore } from "../../app/preferences-store";
import {
  Activity,
  Bot,
  Ellipsis,
  CalendarClock,
  FolderOpen,
  FolderTree,
  GitBranch,
  Frame,
  GitPullRequest,
  Globe,
  LayoutGrid,
  Maximize,
  Network,
  SquareDashedMousePointer,
  StickyNote,
  Terminal,
  Type,
  Upload,
  Workflow,
} from "lucide-react";
import {
  dispatchPlacement,
  type AgentInfo,
  type CanvasNode,
  type PermissionMode,
  type Position,
  type SshHost,
  type Workspace,
} from "@armadra/shared";
import type { CommandId } from "../../keybindings";
import type { CanvasActions } from "../../store/canvas-store";
import { useCanvasStore } from "../../store/canvas-store";
import type { Translate } from "../../app/preferences-store";
import { runCanvasCommand, type CanvasCommandId } from "../commands";
import { centeredAt, nodeDropPosition } from "../placement";
import { revealCreatedNode } from "../created-node";
import { pickFilesForCanvas } from "../dnd/external-content";
import { addItems, createItemId, select } from "../whiteboard/store";
import { textItemAt } from "../whiteboard/tools/draft";
import { openMermaidImport } from "../whiteboard/mermaid/open";
import { openAutomationPanel } from "../../panels/automation/open";
import { openWorkflowPanel } from "../../workflow/store";
import { isDesktop } from "../../platform";
import { preferredView } from "../../acp/driver";
import { newNodeRole } from "../../agent/launch";
import { defaultNodeSize } from "../../store/defaults";
import { beginCoalesce, endCoalesce } from "../../store/canvas/history";
import { layoutDirection } from "../layout-direction";
import { featureEnabled, type FeatureFlag } from "../../lib/features";
import { openAgentMore } from "./agent-more";
import type { MachineLaunch } from "../../machines/launch";

/**
 * 新建菜单（§13.3）。
 *
 * 一份规格驱动三个入口：画布右键、Dock 的 `+`、会话侧栏项目头的 `+`。
 * 这里只描述菜单，不渲染——渲染在 `AddMenuContent.tsx`。
 *
 * 翻译函数由调用方传入（`useT()`），菜单项因此随语言重建；Agent 名是
 * CLI 自己的品牌名，原样透传不翻译。
 */

export interface AddMenuContext {
  addNode: CanvasActions["addNode"];
  /**
   * 新节点的**中心**锚点（画布坐标），不是左上角。
   *
   * 浮层入口给视口中心，画布右键给鼠标点；节点以它为中心摆放，压住别的节点
   * 就按 32px 让开——两件事都在 `canvas/placement.ts` 里做，菜单项只管把
   * 锚点传下去。
   */
  position: Position;
  workspace: Workspace;
  agents: AgentInfo[];
}

export interface AddMenuItem {
  id: string;
  label: string;
  icon: LucideIcon;
  group: "terminal" | "agent" | "ssh" | "content" | "canvas";
  /** 右侧显示的快捷键；键位从 `keybindings.ts` 取，不在这里写死。 */
  shortcut?: CommandId;
  /** 在这一项前画一条分隔线（同组内：内置 Agent 与目录 Agent 之间）。 */
  divider?: boolean;
  /** Agent 品牌色，渲染成图标右边的小色点。 */
  color?: string;
  run: (context: AddMenuContext) => void;
  /** 返回非 null 即禁用，字符串直接当作禁用原因显示。 */
  disabledReason?: (context: AddMenuContext) => string | null;
}

function command(id: CanvasCommandId): () => void {
  return () => {
    runCanvasCommand(id);
  };
}

/**
 * 新建 + 把新节点送到眼前（契约 §3.4，2026-09-19）。
 *
 * 菜单里每一项都走它，没有一项直接调 `addNode`：默认尺寸是按 100% 设计的，
 * 而用户常常停在总览缩放上，那时候不抬相机就等于建了一张读不了的缩略图。
 * 动不动相机由 `revealCreatedNode` 判断——Agent 用控制动词建的节点走的也是
 * 它，两条路因此不会再分叉。
 */
function create(
  context: AddMenuContext,
  ...args: Parameters<CanvasActions["addNode"]>
): string {
  const id = context.addNode(...args);
  if (id) revealCreatedNode(id);
  return id;
}

/**
 * 新建「画框」的尺寸；装得下一个默认会话（715×442）还留出边距，
 * 与绑定 Frame（`panels/git/log/worktree-frame.ts`）、core 的 `worktree` 动词同源。
 */
const FRAME_SIZE = { ...WORKTREE_FRAME_SIZE };

/**
 * 「文字」= 一条 `whiteboard.items`（`wb.text`，不进 `nodes` 表）。
 *
 * 与文字工具点一下走的是同一条路（`whiteboard/tools/draft.textItemAt`）：
 * 空文字对象建出来就选中，`TextNode` 看到 `text` 为空自动进编辑态，所以
 * 菜单里点「新建文字」和用文字工具点一下的结果一模一样。
 */
function addTextShape(anchor: Position): void {
  const item = textItemAt(anchor, createItemId());
  addItems([item]);
  select([item.id]);
}

/** 「画框」= 分组节点（`nodes` 表里的一行），以锚点为中心摆下。 */
function addFrameShape(anchor: Position): void {
  const id = useCanvasStore.getState().addNode("group", {
    position: nodeDropPosition("group", { anchor, size: FRAME_SIZE }),
    size: FRAME_SIZE,
  });
  if (id) revealCreatedNode(id);
}

/**
 * SSH 终端项（§21）：设置里配了几台主机就有几项，一台都没有时整组不出现。
 *
 * 节点只记 `ssh.hostId`；主机地址、端口、密钥都在 Runtime 的设置里，
 * 所以改一次主机，所有指向它的节点下次启动就跟着变。
 */
export function sshMenuItems(hosts: SshHost[], t: Translate): AddMenuItem[] {
  return hosts.map((host) => ({
    id: `add.ssh.${host.id}`,
    label: t("ssh.menuItem", { name: host.name }),
    icon: Network,
    group: "ssh",
    run: (context) => {
      create(context, "terminal", {
        position: nodeDropPosition("terminal", { anchor: context.position }),
        title: host.name,
        data: { kind: "terminal", ssh: { hostId: host.id } },
      });
    },
  }));
}

/**
 * 暂时下线的功能（#295）的新建项。开关关着时整项不列——命令面板读的也是这份
 * 菜单，所以两处一起消失。
 */
const ITEM_FEATURES: Readonly<Record<string, FeatureFlag>> = {
  "add.automation": "scheduledTasks",
  "add.workflow": "workflows",
  "add.agentActivity": "activityCards",
};

function itemVisible(item: AddMenuItem): boolean {
  const flag = ITEM_FEATURES[item.id];
  return flag === undefined || featureEnabled(flag);
}

/**
 * 只说 ACP 的家：目录 Agent（契约 §145）与不借内置家的自定义 ACP 条目。它们没有终端
 * 视图，新建总是会话视图，不跟默认视图偏好。
 */
export function acpOnly(agent: Pick<AgentInfo, "kind" | "baseAgent">): boolean {
  return (
    agent.kind === "catalog" ||
    (agent.kind === "custom" && agent.baseAgent === undefined)
  );
}

/**
 * 会话模式关着（Armadra#1208）：只说 ACP 的家没有终端驱动，新建入口一律不列。
 */
function terminalCapable(agents: readonly AgentInfo[]): AgentInfo[] {
  return featureEnabled("sessionMode")
    ? [...agents]
    : agents.filter((agent) => !acpOnly(agent));
}

/** 菜单里一屏最多放几家 Agent；超出的收进「更多」。 */
export const AGENT_MENU_LIMIT = 8;

/**
 * 新建菜单里 Agent 的次序与收拢：内置在前，只说 ACP 的家在后；总数超过
 * {@link AGENT_MENU_LIMIT} 时后者只留放得下的，其余交给「更多」（可搜索的命令面板）。
 */
export function splitAgentMenu(all: readonly AgentInfo[]): {
  builtin: AgentInfo[];
  shown: AgentInfo[];
  more: AgentInfo[];
} {
  const agents = terminalCapable(all);
  const builtin = agents.filter((agent) => !acpOnly(agent));
  const directory = agents.filter(acpOnly);
  if (builtin.length + directory.length <= AGENT_MENU_LIMIT)
    return { builtin, shown: directory, more: [] };
  // 「更多」自己占一项。
  const room = Math.max(0, AGENT_MENU_LIMIT - builtin.length - 1);
  return {
    builtin,
    shown: directory.slice(0, room),
    more: directory.slice(room),
  };
}

/**
 * 选了一家 Agent：建一个终端节点（权限模式按偏好，不支持就提示）。`attach` 给了
 * 就是「接管已有会话」（入口在设置 → Agent 页，不在这份菜单里）：节点以 ACP
 * 驱动建出，`agent.sessionId` 记着 Agent 自己的会话 id，起会话时走已有的接回
 * 路径；会话在工作空间里的目录一并带上。
 */
export function createAgentNode(
  context: AddMenuContext,
  agent: AgentInfo,
  t: Translate,
  attach?: { sessionId: string; cwd?: string },
  /** 落在另一台机器上：节点数据带 `host`（或 `ssh`）与那台机器上的目录（契约 §152.3）。 */
  launch?: MachineLaunch,
): void {
  if (!featureEnabled("sessionMode") && (acpOnly(agent) || attach?.sessionId)) {
    return;
  }
  const wanted = usePreferencesStore.getState().defaultPermissionMode;
  const supported = supportedPermissionModes(
    agent.baseAgent ?? agent.id,
  ).includes(wanted);
  // 只说 ACP 的家（目录、ACP 自定义）没有权限旗标：不支持的模式不写，也不拦新建。
  if (!supported && !acpOnly(agent)) {
    toast.error(t("settings.permissionUnsupported"));
    return;
  }
  const permissionMode = supported ? wanted : "default";
  const role = newNodeRole(agent.id);
  // 标题不给：`addNode` 起预设名（Armadra#969），类型看节点头的标记。
  create(context, "terminal", {
    position: nodeDropPosition("terminal", { anchor: context.position }),
    data: {
      kind: "terminal",
      ...(attach?.cwd === undefined ? {} : { cwd: attach.cwd }),
      ...(launch ?? {}),
      agent: {
        id: agent.id,
        ...(permissionMode !== "default" ? { permissionMode } : {}),
        // 用户亲手建的 ama 是协调者（coordinator-agent §4）；从别的节点派生
        // 出来的成员不带角色。
        ...(role === undefined ? {} : { role }),
        // 缺省驱动与节点体（ACP 设计 §8 第 2 条、#462）：跟随默认视图偏好；
        // 接管的会话只能在 ACP 下接回。
        ...(attach === undefined
          ? acpOnly(agent)
            ? { driver: "acp" as const }
            : preferredView(agent)
          : { driver: "acp" as const, sessionId: attach.sessionId }),
      },
    },
  });
}

/** 另一台机器上的终端：节点数据带机器与那台机器上的目录。 */
export function createMachineTerminal(
  context: AddMenuContext,
  launch: MachineLaunch,
): void {
  create(context, "terminal", {
    position: nodeDropPosition("terminal", { anchor: context.position }),
    data: { kind: "terminal", ...launch },
  });
}

/**
 * 菜单项按 §3.2 的顺序：新建终端 → 各 Agent → 便签 → 文件管理器 → 打开文件…
 * → 浏览器 → ─ → 全选 / 适应视图 / 整理画布。选哪家就直接建哪家，没有向导
 * （ui-wave2 §6.1）。
 */
export function buildAddMenu(
  agents: AgentInfo[],
  t: Translate,
  hosts: SshHost[] = [],
  browser: boolean = isDesktop(),
  /** 菜单（下拉与右键）收拢超出的 Agent；命令面板自己能搜，不收拢。 */
  collapse: boolean = false,
): AddMenuItem[] {
  const visible = terminalCapable(agents);
  const split = collapse
    ? splitAgentMenu(agents)
    : {
        builtin: visible.filter((a) => !acpOnly(a)),
        shown: visible.filter(acpOnly),
        more: [],
      };
  const agentItem = (agent: AgentInfo): AddMenuItem => ({
    id: `add.agent.${agent.id}`,
    label: agent.label,
    icon: Bot,
    group: "agent",
    color: agent.color,
    run: (context) => createAgentNode(context, agent, t),
    // 探测不到可执行文件时不隐藏、只禁用：用户需要知道这个 CLI 存在。
    disabledReason: () => (agent.resolvedPath ? null : t("add.notInstalled")),
  });
  const agentItems: AddMenuItem[] = [
    ...split.builtin.map(agentItem),
    ...split.shown.map((agent, index) => ({
      ...agentItem(agent),
      ...(index === 0 && split.builtin.length > 0 ? { divider: true } : {}),
    })),
    ...(split.more.length > 0
      ? [
          {
            id: "add.agent.more",
            label: t("add.more"),
            icon: Ellipsis,
            group: "agent" as const,
            ...(split.shown.length === 0 && split.builtin.length > 0
              ? { divider: true }
              : {}),
            run: (context: AddMenuContext) =>
              openAgentMore(context, split.more),
          } satisfies AddMenuItem,
        ]
      : []),
  ];

  const items: AddMenuItem[] = [
    {
      id: "add.terminal",
      label: t("add.terminal"),
      icon: Terminal,
      group: "terminal",
      shortcut: "canvas.newTerminal",
      run: (context) => {
        create(context, "terminal", {
          position: nodeDropPosition("terminal", { anchor: context.position }),
        });
      },
    },
    ...agentItems,
    ...sshMenuItems(hosts, t),
    {
      id: "add.sticky",
      label: t("add.sticky"),
      icon: StickyNote,
      group: "content",
      run: (context) => {
        create(context, "sticky", {
          position: nodeDropPosition("sticky", { anchor: context.position }),
        });
      },
    },
    {
      id: "add.files",
      label: t("add.files"),
      icon: FolderTree,
      group: "content",
      run: (context) => {
        create(context, "files", {
          position: nodeDropPosition("files", { anchor: context.position }),
          data: { kind: "files", path: context.workspace.rootPath },
        });
      },
    },
    {
      // Git 节点（#935）：与侧边栏同一个历史组件，右键就能摆到画布上。
      id: "add.git",
      label: t("add.git"),
      icon: GitBranch,
      group: "content",
      run: (context) => {
        create(context, "git", {
          position: nodeDropPosition("git", { anchor: context.position }),
          data: { kind: "git" },
        });
      },
    },
    {
      id: "add.forge",
      label: t("add.forge"),
      icon: GitPullRequest,
      group: "content",
      // 节点内容是侧边面板的列表与详情；仓库留空，按工作空间自动识别（#934）。
      run: (context) => {
        create(context, "forge", {
          position: nodeDropPosition("forge", { anchor: context.position }),
        });
      },
    },
    {
      id: "add.openFile",
      label: t("add.openFile"),
      icon: FolderOpen,
      group: "content",
      shortcut: "app.explorer",
      // 打开文件走资源管理器抽屉：文件树里点一下才知道要开哪个文件。
      run: () => useCanvasStore.getState().setPanel("explorer", "drawer"),
    },
    {
      id: "add.importFiles",
      label: t("add.importFiles"),
      icon: Upload,
      group: "content",
      run: (context) =>
        pickFilesForCanvas(
          nodeDropPosition("editor", { anchor: context.position }),
        ),
    },
    {
      id: "add.text",
      label: t("add.text"),
      icon: Type,
      group: "content",
      run: (context) => addTextShape(context.position),
    },
    {
      id: "add.frame",
      label: t("add.frame"),
      icon: Frame,
      group: "content",
      run: (context) => addFrameShape(context.position),
    },
    {
      id: "add.importMermaid",
      label: t("add.importMermaid"),
      icon: Workflow,
      group: "content",
      shortcut: "canvas.importMermaid",
      // 落点交给对话框：它盖着画布，确认时用视口中心比用这里的锚点合理。
      run: () => openMermaidImport(),
    },
    /*
      浏览器节点要么是桌面壳里的 `<webview>`，要么是 core 起的 headless
      Chromium（服务器壳）。两样都没有时整项不出现，不做成「显示但禁用」：
      这个页面开着的时候它不会变得可用，灰着也没有等待的意义。`browser` 由
      调用方从 `useCanCreateBrowser()` 传进来。
    */
    ...(browser
      ? [
          {
            id: "add.browser",
            label: t("add.browser"),
            icon: Globe,
            group: "content",
            run: (context: AddMenuContext) => {
              // 设置里的起始页优先；没设就用节点默认数据里的那一页。
              const startPage =
                usePreferencesStore.getState().browser.startPage;
              create(context, "browser", {
                position: nodeDropPosition("browser", {
                  anchor: context.position,
                }),
                ...(startPage
                  ? { data: { kind: "browser" as const, url: startPage } }
                  : {}),
              });
            },
          } satisfies AddMenuItem,
        ]
      : []),
    {
      id: "add.automation",
      label: t("add.automation"),
      icon: CalendarClock,
      group: "content",
      // 计划本身住在 Host 上，所以这一项开的是自动化页，而不是先造一张
      // 指向不存在计划的空卡片。
      run: () => openAutomationPanel(null),
    },
    {
      id: "add.workflow",
      label: t("add.workflow"),
      icon: Workflow,
      group: "content",
      // 工作流是模板库里的东西，不是一张卡：这一项开模板库（设计系统 §5.5）。
      run: () => openWorkflowPanel("templates"),
    },
    {
      id: "add.agentActivity",
      label: t("add.agentActivity"),
      icon: Activity,
      group: "content",
      run: (context) => {
        const source = useCanvasStore
          .getState()
          .document?.nodes.find((node) => node.type === "terminal");
        if (!source) return;
        create(context, "agentActivity", {
          position: nodeDropPosition("agentActivity", {
            anchor: context.position,
          }),
          title: source.title,
          data: { kind: "agentActivity", sourceNodeId: source.id },
        });
      },
      // 没有终端节点就没有可观察的对象；这时禁用而不是造一张空卡片。
      disabledReason: () =>
        useCanvasStore
          .getState()
          .document?.nodes.some((node) => node.type === "terminal")
          ? null
          : t("add.noTerminal"),
    },
    {
      id: "canvas.selectAll",
      label: t("canvas.selectAll"),
      icon: SquareDashedMousePointer,
      group: "canvas",
      shortcut: "canvas.selectAll",
      run: command("canvas.selectAll"),
    },
    {
      id: "canvas.fitView",
      label: t("canvas.fitView"),
      icon: Maximize,
      group: "canvas",
      run: command("canvas.fitView"),
    },
    {
      id: "canvas.tidy",
      label: t("canvas.tidy"),
      icon: LayoutGrid,
      group: "canvas",
      shortcut: "canvas.tidy",
      run: command("canvas.tidy"),
    },
  ];
  return items.filter(itemVisible);
}

/* ------------------------------ 派生（§6.2） ------------------------------ */

/**
 * 从的权限模式：跟父一样；这家不支持父的模式就不写（由它自己的缺省决定）。
 */
function inheritedPermission(
  agent: AgentInfo,
  parent: CanvasNode,
): PermissionMode | undefined {
  const mode =
    parent.data.kind === "terminal"
      ? parent.data.agent?.permissionMode
      : undefined;
  if (!mode || mode === "default") return undefined;
  return supportedPermissionModes(agent.baseAgent ?? agent.id).includes(mode)
    ? mode
    : undefined;
}

/**
 * 父节点的从放在哪：与 core 的 `open-agent` 同一条 `dispatchPlacement`（契约
 * §50）。只和父在同一个坐标系里的对象比（父在分组里时就是同组的兄弟）；白板
 * 对象也算障碍，新从不会压到画好的框线上（#319）。
 */
export function spawnPosition(
  nodes: readonly CanvasNode[],
  edges: readonly { source: string; target: string; role?: string }[],
  parentId: string,
  items: readonly {
    id: string;
    x: number;
    y: number;
    w: number;
    h: number;
    parentId?: string | null;
  }[] = [],
): Position | null {
  const parent = nodes.find((node) => node.id === parentId);
  if (!parent) return null;
  const frame = parent.parentId ?? null;
  const boxes = [
    ...nodes
      .filter((node) => (node.parentId ?? null) === frame)
      .map((node) => {
        const size = node.size ?? defaultNodeSize(node.type);
        return { id: node.id, ...node.position, ...size };
      }),
    ...items
      .filter((item) => (item.parentId ?? null) === frame)
      .map((item) => ({
        id: `wb:${item.id}`,
        x: item.x,
        y: item.y,
        width: item.w,
        height: item.h,
      })),
  ];
  const children = edges
    .filter((edge) => edge.role === "supervises" && edge.source === parentId)
    .map((edge) => edge.target);
  return dispatchPlacement(
    boxes,
    parentId,
    defaultNodeSize("terminal"),
    layoutDirection(),
    children,
  );
}

/**
 * 「派生」：建一个 Agent 节点、从父连一条 `supervises` 边，一步完成、撤销一次
 * 全回（ui-wave2 §6.2）。`anchor` 给了就以它为中心（拖线到空白处松手的落点），
 * 否则按布局方向放（{@link spawnPosition}）。父在分组里时新节点进同一组。
 * 链接文档由 core 在写板时按这条边编译（Armadra#1062），投递授权随之成立。
 */
export function spawnSubordinate(
  agent: AgentInfo,
  parentId: string,
  anchor?: Position,
): string | null {
  const state = useCanvasStore.getState();
  const document = state.document;
  const parent = document?.nodes.find((node) => node.id === parentId);
  if (!document || !parent) return null;
  const size = defaultNodeSize("terminal");
  const position =
    (anchor
      ? centeredAt(anchor, size)
      : spawnPosition(
          document.nodes,
          document.edges,
          parentId,
          state.whiteboard.items,
        )) ?? nodeDropPosition("terminal", {});
  const permissionMode = inheritedPermission(agent, parent);
  beginCoalesce("canvas.spawn");
  let id: string;
  try {
    id = state.addNode("terminal", {
      position,
      ...(parent.parentId && !anchor ? { parentId: parent.parentId } : {}),
      data: {
        kind: "terminal",
        agent: {
          id: agent.id,
          ...(permissionMode ? { permissionMode } : {}),
          ...preferredView(agent),
        },
      },
    });
    if (id) {
      const canvas = useCanvasStore.getState();
      const edge = canvas.addEdge(parentId, id);
      if (edge) canvas.setEdgeRole(edge, "supervises");
    }
  } finally {
    endCoalesce();
  }
  if (!id) return null;
  revealCreatedNode(id);
  return id;
}

/** 派生项不需要新建菜单的上下文：落点与父都在建项时定好了。 */
export type SpawnMenuItem = AddMenuItem & {
  run: () => void;
  disabledReason: () => string | null;
};

/**
 * 「派生」子菜单的项：与新建菜单同一份 Agent 列表、同一套可用性与禁用原因；
 * 与父同一家的排第一（§6.2）。
 */
export function buildSpawnItems(
  agents: readonly AgentInfo[],
  t: Translate,
  parentId: string,
  parentAgentId?: string,
  anchor?: Position,
): SpawnMenuItem[] {
  const ordered = [...agents].sort(
    (a, b) => Number(b.id === parentAgentId) - Number(a.id === parentAgentId),
  );
  return ordered.map((agent) => ({
    id: `spawn.agent.${agent.id}`,
    label: agent.label,
    icon: Bot,
    group: "agent",
    color: agent.color,
    run: () => {
      spawnSubordinate(agent, parentId, anchor);
    },
    disabledReason: () => (agent.resolvedPath ? null : t("add.notInstalled")),
  }));
}
