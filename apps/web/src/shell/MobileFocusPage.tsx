import * as React from "react";
import { ChevronLeft } from "lucide-react";
import { sessionModeEnabled } from "@armadra/shared";

import { useT } from "../app/preferences-store";
import { useCompactLayout } from "../platform/layout";
import { useCanvasStore } from "../store/canvas-store";
import { NODE_BODY, nodeMeta } from "../nodes/registry";
import { NodeBodyFallback } from "../nodes/NodeBodyFallback";
import { useNodeBodyMode } from "../nodes/node-body-mode";
import { terminalHandle } from "../nodes/terminal-registry";
import { canFocusOnPhone } from "./mobile-focus";
import { useHeadlessBrowser } from "../nodes/browser/availability";
import { MOBILE_CONTROL_KEYS, MOBILE_KEYS } from "./mobile-keys";
import { useVisibleArea } from "../mobile/keyboard";
import { cn } from "@/lib/cn";
import { Button } from "@/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/ui/select";

/**
 * 手机上的单节点焦点页（客户端平台设计，移动端能力矩阵）。
 *
 * 画布在手机上仍然是画布——可以摸、可以缩放——但一个终端在 390px 宽里没法用。
 * 焦点页把**同一个节点组件**铺满屏幕：不是另一套简化视图，头部按钮、审批、
 * 状态全是画布上那一份。
 *
 * 复用 `focusNodeId`：桌面的焦点模式与这里是同一个状态，所以退出焦点、切换
 * 节点、删除节点在两边表现一致。
 */

export function MobileFocusPage() {
  const t = useT();
  const compact = useCompactLayout();
  const focusNodeId = useCanvasStore((state) => state.focusNodeId);
  const setFocusNode = useCanvasStore((state) => state.setFocusNode);
  const nodes = useCanvasStore((state) => state.document?.nodes);
  const selectNodes = useCanvasStore((state) => state.selectNodes);

  // 终端驱动的 Agent 节点把节点体换成会话内容时，同样没有 PTY 可敲键。
  const focused = nodes?.find((item) => item.id === focusNodeId);
  const sessionBody =
    useNodeBodyMode(
      focusNodeId ?? "",
      focused?.data.kind === "terminal" ? focused.data.agent : undefined,
    ) === "session";

  const headlessBrowser = useHeadlessBrowser(compact);
  const visible = useVisibleArea();

  const node = nodes?.find((item) => item.id === focusNodeId);
  const focusable = React.useMemo(
    () =>
      (nodes ?? []).filter((item) =>
        canFocusOnPhone(item.type, headlessBrowser),
      ),
    [nodes, headlessBrowser],
  );

  if (!compact || !node || !canFocusOnPhone(node.type, headlessBrowser))
    return null;
  const Body = NODE_BODY[node.type];
  const meta = nodeMeta(node.type);
  // ACP 驱动的终端节点体是会话视图（终端驱动时换成了会话内容也一样）：输入走
  // PromptBox 或终端，PTY 按键条没有对象。
  // （与 `acp/driver.ts::driverOf` 同一条判断；不 import 它，免得把设置页的
  // 钩子拖进首屏。）
  const acp =
    node.data.kind === "terminal" &&
    ((sessionModeEnabled() && node.data.agent?.driver === "acp") ||
      (sessionBody && node.data.agent !== undefined));

  return (
    <div
      // eslint-disable-next-line no-restricted-syntax -- 整页焦点页自己管 z 轴、安全区与可视视口，不是 Radix 对话框；套 ResponsiveDialog 会换掉这些，键盘上下文（keybindings/context.ts）靠这个 role 认它
      role="dialog"
      aria-modal="true"
      aria-label={t("mobile.focus.label")}
      data-slot="mobile-focus"
      className={cn(
        "fixed inset-0 z-[var(--z-focus-page)] flex flex-col bg-background",
        // 整页盖住状态栏一带：顶栏与节点体让开状态栏和左右刘海（`--safe-*`）。
        "pt-[var(--safe-top)] pr-[var(--safe-right)] pl-[var(--safe-left)]",
        // 软键盘弹起时可视高度会缩，dvh 跟着变，工具条不会被顶出屏幕。
        "h-[100dvh]",
      )}
      // iOS 的软键盘不缩视口：键盘弹起时按可视视口摆，输入框坐在键盘上沿。
      style={visible ? { height: visible.height, top: visible.top } : undefined}
    >
      {/* 「返回」在左上角：iPadOS 窗口化时让开窗口控件。 */}
      <div className="flex min-h-12 short:min-h-(--tabbar-h) shrink-0 items-center gap-2 border-b border-border pr-2 pl-[calc(0.5rem+var(--window-controls-left))]">
        <Button
          type="button"
          size="touch"
          variant="ghost"
          className="shrink-0"
          onClick={() => setFocusNode(null)}
        >
          <ChevronLeft aria-hidden />
          <span>{t("mobile.focus.back")}</span>
        </Button>
        <Select
          value={node.id}
          onValueChange={(id) => {
            setFocusNode(id);
            // 焦点跟选中一起走，退出焦点后画布上仍然是这个节点。
            selectNodes([id]);
          }}
        >
          <SelectTrigger
            size="sm"
            className="min-w-0 flex-1"
            aria-label={t("mobile.focus.switch")}
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {focusable.map((item) => (
              <SelectItem key={item.id} value={item.id}>
                {item.title || t(nodeMeta(item.type).labelKey)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      {/*
        节点体撑满剩下的高度。`meta` 的尺寸表只管画布，这里由 flex 决定。
        连线把手是画布上的东西，整屏之后既连不到别的节点也点不着，藏掉；
        圆角和边框同理——这里没有画布底色可以衬。
      */}
      <div
        className={cn(
          "relative min-h-0 flex-1 overflow-hidden",
          "[&_[data-slot=connection-handle]]:hidden",
          "[&_.node-frame]:rounded-none [&_.node-frame]:border-0",
          // 会话视图的输入框在手机上 16px，否则 iOS 聚焦时放大整页（设计系统 §2.3）。
          "[&_[data-slot=acp-session-view]_textarea]:[font-size:var(--text-input-touch)]",
          "[&_[data-slot=acp-session-view]]:pb-[var(--safe-bottom)]",
        )}
        data-node-type={node.type}
        data-min-width={meta.minSize.width}
      >
        {/* 节点体是懒加载的（`nodes/registry.ts`）；焦点页只是它的另一个
            挂载点，所以这里也要有自己的边界。 */}
        <React.Suspense fallback={<NodeBodyFallback type={node.type} />}>
          <Body id={node.id} node={node} selected collapsed={false} focused />
        </React.Suspense>
      </div>

      {node.type === "terminal" && !acp && <TerminalKeyBar nodeId={node.id} />}
    </div>
  );
}

/**
 * 软键盘工具条。触摸键盘上没有 Esc / Tab / 方向键，`sendKeys` 把它们原样写进
 * PTY；粘贴走终端自己的剪贴板路径，和右键菜单是同一条。
 */
export function TerminalKeyBar({ nodeId }: { nodeId: string }) {
  const t = useT();
  const [controls, setControls] = React.useState(false);

  const send = (data: string) => {
    terminalHandle(nodeId)?.sendKeys(data);
  };

  return (
    <div
      aria-label={t("mobile.keys.label")}
      role="toolbar"
      data-slot="mobile-key-bar"
      className="shrink-0 border-t border-border bg-panel pb-[var(--safe-bottom)]"
    >
      {controls && (
        <div className="flex gap-1 overflow-x-auto px-2 pt-2 short:pt-1">
          {MOBILE_CONTROL_KEYS.map((key) => (
            <KeyButton
              key={key.labelKey}
              label={t(key.labelKey)}
              onPress={() => {
                send(key.data);
                setControls(false);
              }}
            />
          ))}
        </div>
      )}
      <div className="flex gap-1 overflow-x-auto p-2 short:py-1">
        {MOBILE_KEYS.map((key) => (
          <KeyButton
            key={key.labelKey}
            label={t(key.labelKey)}
            onPress={() => send(key.data)}
          />
        ))}
        <KeyButton
          label={t("mobile.keys.ctrl")}
          pressed={controls}
          onPress={() => setControls((open) => !open)}
        />
        <KeyButton
          label={t("mobile.keys.paste")}
          onPress={() => terminalHandle(nodeId)?.paste()}
        />
      </div>
    </div>
  );
}

function KeyButton({
  label,
  pressed,
  onPress,
}: {
  label: string;
  pressed?: boolean;
  onPress: () => void;
}) {
  return (
    <Button
      variant="outline"
      size="touch"
      type="button"
      aria-pressed={pressed}
      className={cn(
        "min-w-11 shrink-0 border border-border px-2",
        "font-mono text-body leading-none font-normal",
        // 按下（Ctrl 锁住）是选中态：品牌浅底 + 正文色（设计系统 §2.2）。
        pressed
          ? "border-brand bg-brand-soft text-foreground"
          : "bg-card text-foreground",
      )}
      // 按下不抢终端的焦点，否则每按一个键软键盘就收一次。
      onMouseDown={(event) => event.preventDefault()}
      onPointerDown={(event) => event.preventDefault()}
      onClick={onPress}
    >
      {label}
    </Button>
  );
}
