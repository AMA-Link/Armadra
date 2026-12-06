import * as React from "react";
import { useCanvasZoomReadout } from "@/canvas/flow/canvas-zoom";
import {
  LayoutGrid,
  Lock,
  LockOpen,
  Minus,
  Plus,
  Redo2,
  Undo2,
} from "lucide-react";
import {
  ADD_MENU_CONTENT_CLASS,
  AddMenuContent,
} from "../canvas/menus/AddMenuContent";
import { DockTools } from "./DockTools";
import { useCanCreateBrowser } from "@/nodes/browser/availability";
import { CommentModeButton } from "@/realtime/comments/CommentModeButton";
import { setCanvasLocked, useCanvasLocked } from "../canvas/canvas-lock";
import { useMenuTooltip } from "./menu-tooltip";
import { currentViewportCenter } from "../canvas/placement";
import {
  fitView,
  MAX_ZOOM,
  MIN_ZOOM,
  zoomByStep,
  zoomToLevel,
} from "../canvas/flow/use-flow-viewport";
import { useCanUndo, useCanRedo, useCanvasStore } from "../store/canvas-store";
import { useEnabledAgents } from "../app/use-agents";
import { useT } from "../app/preferences-store";
import { rightPanelInset } from "../panels/WorkPanelSheet";
import { useCompactLayout, usePhoneLandscape } from "../platform/layout";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from "@/ui/dropdown-menu";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "@/ui/context-menu";
import { IconButton } from "@/ui/icon-button";
import { runCanvasCommand } from "@/canvas/commands";
import { tidySelection } from "@/canvas/tidy-flow";
import { tidyInDirection } from "@/canvas/layout-direction";
import { Separator } from "@/ui/separator";
import { StatusDot, type StatusTone } from "@/ui/status-pill";
import { Tooltip, TooltipTrigger } from "@/ui/tooltip";
import { cn } from "@/lib/cn";
import { CommandTip } from "./command-tip";

/** 缩放档位（右键菜单）+ 适应。以视口中心为锚点。 */
export const ZOOM_STEPS = [0.25, 0.5, 0.75, 1, 1.5, 2] as const;

/** 两端渐隐出现的阈值：滚动位置离端点不到 1px 算到头（浮点与缩放的误差）。 */
const EDGE_EPSILON = 1;

/**
 * 横向滚动的 Dock 一行（#766）：按滚动位置在滚动条上写 `data-fade-start` /
 * `data-fade-end`，样式表据此把还有内容的一端渐隐（`styles/canvas.css`）。
 * 内容或宽度变了（工具组挂载、侧栏开合、旋转）也重算。直接写属性，不经
 * React 状态：滚动时不重渲染整条 Dock。
 */
export function useScrollEdges(): React.RefCallback<HTMLElement> {
  const cleanup = React.useRef<(() => void) | null>(null);
  return React.useCallback((element: HTMLElement | null) => {
    cleanup.current?.();
    cleanup.current = null;
    if (!element) return;
    const update = () => {
      const max = element.scrollWidth - element.clientWidth;
      const left = element.scrollLeft;
      element.toggleAttribute("data-fade-start", left > EDGE_EPSILON);
      element.toggleAttribute("data-fade-end", max - left > EDGE_EPSILON);
    };
    update();
    element.addEventListener("scroll", update, { passive: true });
    // 宽度变了（旋转、侧栏开合）看 ResizeObserver；内容变了（画布挂载后工具组
    // 才出现、评论钮跟着板出现）看子节点增减。
    const resize =
      typeof ResizeObserver === "function" ? new ResizeObserver(update) : null;
    resize?.observe(element);
    const mutation =
      typeof MutationObserver === "function"
        ? new MutationObserver(update)
        : null;
    mutation?.observe(element, { childList: true, subtree: true });
    cleanup.current = () => {
      element.removeEventListener("scroll", update);
      resize?.disconnect();
      mutation?.disconnect();
    };
  }, []);
}

/** 视口缩放是浮点，夹到边界时差一点点也算到了。 */
const ZOOM_EPSILON = 0.001;

/**
 * 底部 Dock（§3.1）：`+` / 撤销 / 重做 / 整理 / 工具 / 保存点 / 缩放 / 用量。
 * 保存状态只用一个点表示，不写文字（§14 第 4 条）。
 *
 * 用量在最右端（F9）：它以前是右下角一个独立浮层，用户要求并进 Dock。
 * 锁定视图在最左端（2026-09-14 反馈）：它以前是左下角一个独立的浮钮，
 * 用户要求并进 Dock，Dock 本身居中。
 */
export function Dock() {
  const t = useT();
  const locked = useCanvasLocked();
  // 缩放档位：React Flow 的视口，自研引擎在位时读它的相机（`flow/canvas-zoom`）。
  // 要在 `<ReactFlowProvider>` 之下：Dock 挂在 `App` 里，provider 包着整棵树（§2.9）。
  const zoom = useCanvasZoomReadout();
  const workspace = useCanvasStore((state) => state.workspace);
  // 右侧抽屉是窗口级的固定层，盖在这一行的右端上（§58）。这一行让开它，Dock
  // 就在剩下那块看得见的画布里居中；手机上抽屉铺满整屏，没有可让的。
  const compact = useCompactLayout();
  // 手机（竖屏或横屏）：工具组整排放在这一行里，不折进弹层（#766）。
  const phone = usePhoneLandscape() || compact;
  const scrollEdges = useScrollEdges();
  const inset = useCanvasStore((state) =>
    compact ? null : rightPanelInset(state.panels),
  );
  const addNode = useCanvasStore((state) => state.addNode);
  const undo = useCanvasStore((state) => state.undo);
  const redo = useCanvasStore((state) => state.redo);
  // 选区里有 ≥ 2 个顶层单元时「整理」只整理选中的（UI 设计 §6.5）。
  const tidyScoped = useCanvasStore((state) => tidySelection(state) !== null);
  const tidyLabel = tidyScoped ? t("canvas.tidySelection") : t("dock.tidy");
  const canUndo = useCanUndo();
  const canRedo = useCanRedo();
  const agents = useEnabledAgents();
  const addMenu = useMenuTooltip();
  // 「新建浏览器」要看 core 带不带浏览器，答案是一次网络往返。在 Dock 挂上时就
  // 问，菜单第一次展开时项已经齐了。等到展开才问的话，答案回来时菜单长高一行：
  // 它向上展开、按展开那一刻的高度定位，要等下一次重新定位才挪开（后台标签页里
  // 不会挪），这期间底边盖住 `+`，按住再松开就落在底部那一项上——Radix 的菜单
  // 在松开处选中。
  useCanCreateBrowser();

  if (!workspace) return null;

  const lock = (
    <Tooltip delayDuration={500}>
      <TooltipTrigger asChild>
        <IconButton
          size="dock"
          data-slot="canvas-lock"
          label={locked ? t("canvas.unlock") : t("canvas.lock")}
          aria-pressed={locked}
          active={locked}
          onClick={() => setCanvasLocked(!locked)}
        >
          {locked ? <Lock /> : <LockOpen />}
        </IconButton>
      </TooltipTrigger>
      <CommandTip label={locked ? t("canvas.unlock") : t("canvas.lock")} />
    </Tooltip>
  );

  const edit = (
    <>
      <DropdownMenu {...addMenu.menuProps}>
        <Tooltip delayDuration={500}>
          <TooltipTrigger asChild {...addMenu.tooltipTriggerProps}>
            <DropdownMenuTrigger asChild>
              <IconButton
                size="dock"
                label={t("dock.add")}
                active={addMenu.menuOpen}
              >
                <Plus />
              </IconButton>
            </DropdownMenuTrigger>
          </TooltipTrigger>
          {/* 菜单展开时不再挂提示：它会压在第一条菜单项上。 */}
          {addMenu.menuOpen ? null : <CommandTip label={t("dock.add")} />}
        </Tooltip>
        <DropdownMenuContent
          align="center"
          side="top"
          className={cn("z-[var(--z-menu)]", ADD_MENU_CONTENT_CLASS)}
        >
          {/* 落点在**展开这一刻**算：菜单开着时相机还能动。 */}
          {addMenu.menuOpen && (
            <AddMenuContent
              kind="dropdown"
              ctx={{
                addNode,
                position: currentViewportCenter(),
                workspace,
                agents,
              }}
            />
          )}
        </DropdownMenuContent>
      </DropdownMenu>

      <Tooltip delayDuration={500}>
        <TooltipTrigger asChild>
          <IconButton
            size="dock"
            label={t("dock.undo")}
            disabled={!canUndo}
            onClick={() => undo()}
          >
            <Undo2 />
          </IconButton>
        </TooltipTrigger>
        <CommandTip label={t("dock.undo")} command="canvas.undo" />
      </Tooltip>

      <Tooltip delayDuration={500}>
        <TooltipTrigger asChild>
          <IconButton
            size="dock"
            label={t("dock.redo")}
            disabled={!canRedo}
            onClick={() => redo()}
          >
            <Redo2 />
          </IconButton>
        </TooltipTrigger>
        <CommandTip label={t("dock.redo")} command="canvas.redo" />
      </Tooltip>

      <TidyButton label={tidyLabel} />
    </>
  );

  const status = (
    <>
      <SaveDot />
      <ZoomControls zoom={zoom} />
    </>
  );

  return (
    // 外层是一条贯穿画布底部的网格行（`styles/canvas.css`）：中间那格装
    // Dock，两侧留白相等时 Dock 就在画布正中；右侧留白有下限（缩略图的
    // 宽度加边距），画布不够宽时 Dock 向左让，缩略图永远留在右下角。
    <div
      className="canvas-dock-row"
      data-panel-inset={inset ? "true" : undefined}
      style={inset ? { right: `calc(14px + ${inset})` } : undefined}
    >
      <div
        data-slot="dock"
        className="canvas-dock z-[var(--z-dock)] flex h-[var(--dock-h)] overflow-hidden rounded-panel border border-border-strong bg-panel/90 shadow-overlay backdrop-blur-[12px]"
      >
        {/* 一行，从左到右与桌面同序（#766，推翻 #715 的竖屏两行）：放不下时这一
            行自己横向滚动，从最左端开始，还有内容的一端渐隐。外框（边、底、
            圆角）不跟着滚，也不跟着渐隐。 */}
        <div
          ref={scrollEdges}
          data-slot="dock-scroll"
          className="flex min-w-0 flex-1 items-center gap-1 px-1.5"
        >
          {lock}
          <Separator orientation="vertical" className="mx-1 h-5" />
          {edit}
          {/* 白板工具组（§5）；画布没挂载时整组连同分隔线一起不渲染。 */}
          <DockTools inline={phone} />
          <CommentModeButton />
          <Separator orientation="vertical" className="mx-1 h-5" />
          {status}
        </div>
      </div>
    </div>
  );
}

/**
 * 整理钮：单击按设置的布局方向整理；右键两项「纵向整理 / 横向整理」是一次性
 * 覆盖，不写设置（ui-wave2 §4.2）。
 */
export function TidyButton({ label }: { label: string }) {
  const t = useT();
  return (
    <ContextMenu>
      <Tooltip delayDuration={500}>
        <TooltipTrigger asChild>
          <ContextMenuTrigger asChild>
            <IconButton
              size="dock"
              label={label}
              onClick={() => runCanvasCommand("canvas.tidy")}
            >
              <LayoutGrid />
            </IconButton>
          </ContextMenuTrigger>
        </TooltipTrigger>
        <CommandTip label={label} command="canvas.tidy" />
      </Tooltip>
      <ContextMenuContent className="z-[var(--z-menu)] w-auto min-w-32">
        <ContextMenuItem onSelect={() => tidyInDirection("vertical")}>
          {t("canvas.tidyVertical")}
        </ContextMenuItem>
        <ContextMenuItem onSelect={() => tidyInDirection("horizontal")}>
          {t("canvas.tidyHorizontal")}
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  );
}

/**
 * 缩放段 `[−] [NN%] [+]`（ui-wave2 §5.3）。到 `MIN_ZOOM` / `MAX_ZOOM` 时对应
 * 一侧禁用。百分比钮：单击 = 适应视图（用户反馈 2026-09-22：这一格该像
 * 「适应全屏」那样一下到位），右键才是缩放档位。⌘ / Ctrl + 滚轮的缩放走画布
 * 自己那条。
 */
export function ZoomControls({ zoom }: { zoom: number }) {
  const t = useT();
  const atMin = zoom <= MIN_ZOOM + ZOOM_EPSILON;
  const atMax = zoom >= MAX_ZOOM - ZOOM_EPSILON;
  return (
    <>
      <Tooltip delayDuration={500}>
        <TooltipTrigger asChild>
          <IconButton
            size="dock"
            label={t("cmd.canvas.zoomOut")}
            disabled={atMin}
            onClick={() => zoomByStep(-1)}
          >
            <Minus />
          </IconButton>
        </TooltipTrigger>
        <CommandTip label={t("cmd.canvas.zoomOut")} command="canvas.zoomOut" />
      </Tooltip>
      <ContextMenu>
        <Tooltip delayDuration={500}>
          <TooltipTrigger asChild>
            <ContextMenuTrigger asChild>
              <IconButton
                size="dock"
                label={t("dock.zoomFit")}
                className="w-[52px] text-caption font-medium tabular-nums"
                onClick={fitView}
              >
                {/* 连续缩放时读数每 100ms 一换，不走 TextSwap：淡入淡出与宽度
                    过渡来不及播完就被下一个数打断，看起来是数字在跳。 */}
                <span data-slot="zoom-readout">{`${Math.round(zoom * 100)}%`}</span>
              </IconButton>
            </ContextMenuTrigger>
          </TooltipTrigger>
          <CommandTip label={t("dock.zoomFitHint")} command="canvas.fitView" />
        </Tooltip>
        <ContextMenuContent className="z-[var(--z-menu)] w-auto min-w-32">
          {ZOOM_STEPS.map((step) => (
            <ContextMenuItem
              key={step}
              data-checked={Math.abs(zoom - step) < 0.005 ? "true" : undefined}
              onSelect={() => zoomToLevel(step)}
            >
              {Math.round(step * 100)}%
            </ContextMenuItem>
          ))}
          <ContextMenuSeparator />
          <ContextMenuItem onSelect={fitView}>
            {t("dock.zoomFit")}
          </ContextMenuItem>
        </ContextMenuContent>
      </ContextMenu>
      <Tooltip delayDuration={500}>
        <TooltipTrigger asChild>
          <IconButton
            size="dock"
            label={t("cmd.canvas.zoomIn")}
            disabled={atMax}
            onClick={() => zoomByStep(1)}
          >
            <Plus />
          </IconButton>
        </TooltipTrigger>
        <CommandTip label={t("cmd.canvas.zoomIn")} command="canvas.zoomIn" />
      </Tooltip>
    </>
  );
}

/** 保存态 → 状态点：未保存与保存中同色（保存中呼吸），失败红，其余绿。 */
const SAVE_TONE: Record<string, StatusTone> = {
  error: "failed",
  saving: "attention",
  dirty: "attention",
};

/** 保存状态：一个 6px 的状态点，说明只在 Tooltip 里。 */
function SaveDot() {
  const t = useT();
  const saveState = useCanvasStore((state) => state.saveState);
  const label = t(`dock.save.${saveState}`);
  return (
    <Tooltip delayDuration={500}>
      <TooltipTrigger asChild>
        <StatusDot
          tone={SAVE_TONE[saveState] ?? "done"}
          size={6}
          pulse={saveState === "saving"}
          data-slot="save-dot"
          data-state={saveState}
          role="status"
          label={label}
          className="mx-1.5"
        />
      </TooltipTrigger>
      <CommandTip label={label} />
    </Tooltip>
  );
}
