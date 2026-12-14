import {
  Activity,
  Columns3,
  FolderTree,
  GitBranch,
  GitPullRequest,
  ListTree,
  MessagesSquare,
  Share2,
  Shrink,
  SlidersHorizontal,
} from "lucide-react";
import type { CommandId } from "../keybindings";
import { useCanvasStore } from "../store/canvas-store";
import { useSessionPage } from "../session-page/store";
import { useT } from "../app/preferences-store";
import { CanvasPreferencesMenu } from "../canvas/menus/CanvasPreferencesMenu";
import { openShare } from "../canvas/share/share-store";
import { useCanShareCurrent } from "../canvas/share/use-can-share";
import { displayName } from "../sidebar/display-name";
import { WORK_PANEL_WIDTH, openRightDrawer } from "../panels/WorkPanelSheet";
import { useCompactLayout } from "../platform/layout";
import { cn } from "@/lib/cn";
import { DropdownMenu, DropdownMenuTrigger } from "@/ui/dropdown-menu";
import { IconButton } from "@/ui/icon-button";
import { ClusterUsage } from "./ClusterUsage";
import { featureEnabled } from "@/lib/features";
import { noDragProps } from "./window-region";
import { Tooltip, TooltipTrigger } from "@/ui/tooltip";
import { CommandTip } from "./command-tip";
import { useMenuTooltip } from "./menu-tooltip";
import type { ReactNode } from "react";

/**
 * 右上工具簇：离上边与右边各 14px，与右下缩略图、底部 Dock 同一套边距
 * （2026-09-14 反馈；此前是贴着标题栏中心线的 3px）。
 *
 * §24.3-2：不再是一排各自带毛玻璃的圆钮，而是**一整条** `--panel` 底、
 * 圆角 10 的条子，里面是 28×28 的 ghost 钮、间距 8。
 * 每个钮只有图标，说明走 Tooltip（§14 第 1 条，延迟 500ms）。
 *
 * §26：侧栏折叠钮搬到了标题栏红绿灯右侧（`shell/LeftSidebar`），这里没有了。
 *
 * 2026-09-05 用户反馈：最后一个钮不再是应用设置，而是**画布偏好**
 * （`canvas/menus/CanvasPreferencesMenu`）。应用设置只剩侧栏左下角那一个入口，
 * 快捷键 ⌘, 照旧。
 *
 * 2026-09-15 用户反馈：命令面板的「搜索」钮去掉——它只是打开面板，快捷键
 * （`app.commandPalette`）与侧栏顶部的入口都还在。
 */

/**
 * 会话页开着时工具簇那一整栏的宽度（#1088）。会话页右边让出同一个值，
 * 用 CSS 变量 `--cluster-rail-w` 传过去（`SessionPage` 的 `pr-(--cluster-rail-w)`）。
 */
export const CLUSTER_RAIL_WIDTH = "var(--cluster-rail-w)";

/** 工具簇/侧栏钮共用的那条底。 */
const BAR =
  "flex flex-col gap-2 rounded-card border border-border-strong bg-panel/90 p-1 shadow-overlay backdrop-blur-[12px]";

/*
 * 开着的那块右侧工作面板（`panels/WorkPanelSheet`）。抽屉是窗口级的固定层，
 * 正好盖在这条工具簇上；不让开的话开着抽屉时这几个按钮一个都按不到——
 * 用户点「资源管理器」以为没反应，其实点在抽屉上。
 *
 * 手机上不让：抽屉在那里铺满整个宽度（§58），往左让只会把工具簇推到屏幕外、
 * 露出半截图标。窄屏的去处在底部导航，抽屉盖住工具簇正是想要的。
 */

export function ControlsCluster() {
  const t = useT();
  const preferences = useMenuTooltip();
  const panels = useCanvasStore((state) => state.panels);
  const setPanel = useCanvasStore((state) => state.setPanel);
  const focusNodeId = useCanvasStore((state) => state.focusNodeId);
  const setFocusNode = useCanvasStore((state) => state.setFocusNode);
  const compact = useCompactLayout();
  const drawer = compact ? null : openRightDrawer(panels);
  const workspace = useCanvasStore((state) => state.workspace);
  const canShare = useCanShareCurrent();
  const sessionsOpen = useSessionPage((state) => state.open);
  const toggleSessions = useSessionPage((state) => state.toggle);

  // 手机上会话页铺满、底部导航能回画布：簇压在页面上只会挡住列表（#1062 S7）。
  if (compact && sessionsOpen) return null;
  // 会话页（桌面）：簇是右侧整高的一栏，页面在它左边结束（#1088）。浮着的卡片
  // 压在会话上要么挡字、要么得让出一条露底色的竖带。
  const rail = sessionsOpen;

  return (
    <>
      <div
        data-slot="controls-cluster"
        // 簇的第一格落在窗口顶部 44px 的拖拽带里；不写回 no-drag，那一格按下去
        // 是拖窗口。
        {...noDragProps()}
        data-rail={rail ? "true" : undefined}
        style={{
          // 窗口窄、抽屉宽时不能把簇推出容器：右缘最多让到「容器宽 − 簇宽 − 边距」，
          // 此时簇压在抽屉上，但仍然整个看得见、够得着。
          right: drawer
            ? rail
              ? `min(min(100vw, ${WORK_PANEL_WIDTH[drawer]}), calc(100% - ${CLUSTER_RAIL_WIDTH}))`
              : `min(calc(14px + min(100vw, ${WORK_PANEL_WIDTH[drawer]})), calc(100% - 58px))`
            : undefined,
        }}
        className={cn(
          rail
            ? // 整栏：宽度与会话页让出的那一截同一个值（`CLUSTER_RAIL_WIDTH`）。
              "absolute inset-y-0 right-[var(--surface-inset-right,0px)] flex w-(--cluster-rail-w) flex-col items-center gap-2 border-l border-border bg-panel px-1 pt-[14px] pb-2"
            : cn(
                BAR,
                // 右边再让开安全区（手机横屏的刘海与圆角，#766）；开着抽屉时 `style` 接管。
                "absolute top-[14px] right-[calc(14px+var(--surface-inset-right,0px))]",
                // 窗口很矮时簇自己滚，不被裁掉。
                "max-h-[calc(100%-28px)]",
              ),
          "z-[var(--z-cluster)] overflow-y-auto",
          "transition-[right] duration-(--dur-base) ease-(--ease-out) motion-reduce:transition-none",
        )}
      >
        {/* 节点观察与画布偏好只对画布有意义：会话页盖着画布时不挂（#1084）。 */}
        {!sessionsOpen && (
          <ClusterButton
            label={t("nodeObservation.open")}
            active={panels.observation === "drawer"}
            onClick={() =>
              setPanel(
                "observation",
                panels.observation === "drawer" ? "closed" : "drawer",
              )
            }
          >
            <ListTree />
          </ClusterButton>
        )}

        {featureEnabled("sessionMode") && (
          <ClusterButton
            label={t("sessionPage.title")}
            command="app.sessions"
            active={sessionsOpen}
            onClick={toggleSessions}
          >
            <MessagesSquare />
          </ClusterButton>
        )}

        <ClusterButton
          label={t("cluster.explorer")}
          command="app.explorer"
          active={panels.explorer !== "closed"}
          onClick={() =>
            setPanel(
              "explorer",
              panels.explorer === "closed" ? "drawer" : "closed",
            )
          }
        >
          <FolderTree />
        </ClusterButton>

        <ClusterButton
          label={t("cluster.scm")}
          command="app.sourceControl"
          active={panels.scm !== "closed"}
          onClick={() =>
            // 底部停靠：Git 工具窗口的三栏要的是宽度（Git 工具窗口设计 §2.1）。
            setPanel("scm", panels.scm === "closed" ? "bottom" : "closed")
          }
        >
          <GitBranch />
        </ClusterButton>

        <ClusterButton
          label={t("cluster.github")}
          command="app.github"
          active={panels.github !== "closed"}
          onClick={() =>
            setPanel("github", panels.github === "closed" ? "drawer" : "closed")
          }
        >
          <GitPullRequest />
        </ClusterButton>

        <ClusterButton
          label={t("delivery.title")}
          command="app.delivery"
          active={panels.delivery !== "closed"}
          onClick={() =>
            setPanel(
              "delivery",
              panels.delivery === "closed" ? "drawer" : "closed",
            )
          }
        >
          <Columns3 />
        </ClusterButton>

        <ClusterButton
          label={t("cluster.resources")}
          command="app.resources"
          active={panels.resources !== "closed"}
          onClick={() =>
            setPanel(
              "resources",
              panels.resources === "closed" ? "drawer" : "closed",
            )
          }
        >
          <Activity />
        </ClusterButton>

        {/* 用量暂时下线（#295）：胶囊不挂，它背后的轮询也就不发。 */}
        {featureEnabled("usage") ? <ClusterUsage /> : null}

        {/* 分享这块工作空间（#301 B5）：只有主人、且它在这台电脑上。 */}
        {canShare && workspace && (
          <ClusterButton
            label={t("share.action")}
            onClick={() =>
              openShare({
                workspaceId: workspace.id,
                workspaceName: displayName(workspace.name, t),
              })
            }
          >
            <Share2 />
          </ClusterButton>
        )}

        {focusNodeId && (
          <ClusterButton
            label={t("cluster.exitFocus")}
            command="canvas.focusMode"
            onClick={() => setFocusNode(null)}
          >
            <Shrink />
          </ClusterButton>
        )}

        {!sessionsOpen && (
          <DropdownMenu {...preferences.menuProps}>
            <Tooltip delayDuration={500}>
              <TooltipTrigger asChild {...preferences.tooltipTriggerProps}>
                <DropdownMenuTrigger asChild>
                  <IconButton
                    size="cluster"
                    label={t("wb.menu")}
                    active={preferences.menuOpen}
                  >
                    <SlidersHorizontal />
                  </IconButton>
                </DropdownMenuTrigger>
              </TooltipTrigger>
              {/* 菜单展开时不要再挂 Tooltip：它会压在第一条勾选项上。
                菜单**关掉**之后也不该弹回来，那一下由 `useMenuTooltip` 拦。 */}
              {preferences.menuOpen ? null : (
                <CommandTip side="left" label={t("wb.menu")} />
              )}
            </Tooltip>
            <CanvasPreferencesMenu />
          </DropdownMenu>
        )}
      </div>
    </>
  );
}

function ClusterButton({
  label,
  command,
  active,
  onClick,
  children,
}: {
  label: string;
  command?: CommandId;
  active?: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <Tooltip delayDuration={500}>
      <TooltipTrigger asChild>
        <IconButton
          size="cluster"
          label={label}
          active={active}
          onClick={onClick}
        >
          {children}
        </IconButton>
      </TooltipTrigger>
      <CommandTip side="left" label={label} command={command} />
    </Tooltip>
  );
}
