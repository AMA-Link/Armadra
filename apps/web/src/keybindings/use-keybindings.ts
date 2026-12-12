/**
 * 全应用唯一的那个 keydown 监听器。
 *
 * 三道闸门，顺序固定：
 *  1. `scopes` —— 调用方只启用自己关心的那几组命令；
 *  2. `allowInTerminal` / `allowWhileTyping` —— 「终端优先」与「输入框区别
 *     对待」，这两条比按键本身更早决定放不放行；
 *  3. `when` —— 「只在编辑器里」「只在 mac 上」这类条件（见 `when.ts`）。
 *
 * 此外，弹窗 / 弹出层 / 菜单开着或焦点在其中时，`canvas` 组整体挂起（见
 * `context.ts` 的 `isOverlayOpen` / `isOverlayTarget`），在三道闸门之前判定。
 *
 * 第 3 道是后加的，故意排在最后：`when` 能表达前两道的一部分，但前两道是
 * 每条命令都必须回答的问题，写成条件表达式反而会让每一行都重复一遍。
 */
import * as React from "react";

import {
  isMacPlatform,
  isTerminalControlEvent,
  isWindowShortcut,
  matchKeyboardEvent,
} from "./chords";
import { COMMANDS, type CommandId, type CommandScope } from "./commands";
import type { MatchOptions } from "./chords";
import {
  commandWhen,
  getActiveKeymap,
  shortcutsEnabled,
  type ActiveKeymap,
} from "./active";
import {
  hasTextSelection,
  isOverlayOpen,
  isOverlayTarget,
  keybindingContext,
} from "./context";
import { evaluateWhen } from "./when";

let keybindingSuspensions = 0;

/** Recording must suspend even handlers registered earlier on window. */
export function suspendKeybindings(): () => void {
  keybindingSuspensions += 1;
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    keybindingSuspensions -= 1;
  };
}

/** 页面上有选中文字时让给浏览器原生复制 / 剪切的画布命令。 */
const YIELDS_TO_TEXT_SELECTION: ReadonlySet<string> = new Set([
  "canvas.copy",
  "canvas.cut",
]);

export type KeybindingHandlers = Partial<Record<CommandId, () => void>>;

export interface UseKeybindingsOptions extends MatchOptions {
  /** 关掉整套快捷键（例如全屏 overlay 自己接管键盘时）。 */
  enabled?: boolean;
  /** 只启用这些 scope 的命令。 */
  scopes?: readonly CommandScope[];
  /**
   * 用户自定义键位。不传时读 `setActiveKeymap` 推进来的那一份：编辑器、浏览器
   * 节点各自装在子树上的监听器也该认用户改过的键和条件，而不是只认默认值。
   */
  keymap?: ActiveKeymap;
  /** 监听目标，默认 `window`。 */
  target?: Window | Document | HTMLElement | null;
}

/**
 * 装一个捕获阶段的 keydown 监听器，把命中的命令派发给 `handlers`。
 *
 * 捕获阶段是必须的：xterm 自己在 textarea 上监听 keydown，
 * 冒泡阶段再拦就晚了（键已经写进 PTY）。
 */
export function useKeybindings(
  handlers: KeybindingHandlers,
  options: UseKeybindingsOptions = {},
): void {
  const handlersRef = React.useRef(handlers);
  handlersRef.current = handlers;
  const optionsRef = React.useRef(options);
  optionsRef.current = options;

  const enabled = options.enabled ?? true;
  const target = options.target;

  React.useEffect(() => {
    if (!enabled) return;
    const host: Window | Document | HTMLElement | null =
      target ?? (typeof window === "undefined" ? null : window);
    if (!host) return;

    function onKeyDown(event: Event) {
      const keyboardEvent = event as KeyboardEvent;
      // 输入法组词过程中的按键不是命令
      if (keyboardEvent.isComposing || keyboardEvent.keyCode === 229) return;

      // 总开关关着：一个键都不接，原样交给终端、编辑器与浏览器。
      if (!shortcutsEnabled()) return;

      const current = optionsRef.current;
      const mac = current.mac ?? isMacPlatform();
      if (keybindingSuspensions > 0 || isWindowShortcut(keyboardEvent, mac))
        return;
      const scopes = current.scopes;
      const context = keybindingContext({
        target: keyboardEvent.target,
        mac,
      });
      const inTerminal = context.terminalFocus === true;
      // 弹层开着（或焦点在弹层里）：画布命令一律挂起，弹窗背后的画布不该被
      // Delete / ⌘A / ⌘Z 等键动到；app 级命令（⌘K、设置）照常。
      const overlay =
        !inTerminal &&
        (isOverlayTarget(keyboardEvent.target) || isOverlayOpen());
      const typing = context.editing === true;
      // 终端里的控制键（Ctrl+K、Alt+B……）不论绑给了谁都归 shell。
      if (inTerminal && isTerminalControlEvent(keyboardEvent)) return;

      const keymap = current.keymap ?? getActiveKeymap();
      for (const command of COMMANDS) {
        const handler = handlersRef.current[command.id];
        if (!handler) continue;
        if (scopes && !scopes.includes(command.scope)) continue;
        if (overlay && command.scope === "canvas") continue;
        // 终端优先：终端里的 textarea 也算 typing，但只看 allowInTerminal
        if (inTerminal && !command.allowInTerminal) continue;
        if (typing && !command.allowWhileTyping) continue;
        if (!evaluateWhen(commandWhen(command.id, keymap), context)) continue;

        const keys =
          keymap[command.id]?.[mac ? "mac" : "other"] ??
          command.defaultKeys[mac ? "mac" : "other"];
        if (!matchKeyboardEvent(keyboardEvent, keys, { mac })) continue;

        // 放行的那一条（⌘V）：浏览器接着发原生 `paste`，别的命令不再看这一下。
        // `COMMANDS` 是 `as const`，只有真的写了 `native` 的那一条才有这个键。
        if ("native" in command && command.native) return;

        // 有选中的文字时，⌘C / ⌘X 是浏览器的：放行，不 `preventDefault`。
        if (YIELDS_TO_TEXT_SELECTION.has(command.id) && hasTextSelection())
          return;

        keyboardEvent.preventDefault();
        keyboardEvent.stopPropagation();
        handler();
        return;
      }
    }

    host.addEventListener("keydown", onKeyDown, true);
    return () => host.removeEventListener("keydown", onKeyDown, true);
  }, [enabled, target]);
}
