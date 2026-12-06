import * as React from "react";

/**
 * 全局共享的 1 秒节拍时钟（`useSyncExternalStore`）。
 *
 * 状态行、活动行、时间线计时、子代理卡片等数十个位置共用同一个 1 s 定时器：
 * - 0 个订阅者时停止定时器并卸掉 `visibilitychange` 监听；
 * - 页面不可见（`document.hidden`）时暂停，切回前台立刻刷新一次并恢复。
 */

const listeners = new Set<() => void>();
let current = Date.now();
let timer: ReturnType<typeof setInterval> | null = null;
let listeningVisibility = false;

function isHidden(): boolean {
  return typeof document !== "undefined" && document.hidden;
}

function tick(): void {
  current = Date.now();
  for (const listener of [...listeners]) listener();
}

function startTimer(): void {
  if (timer !== null || listeners.size === 0 || isHidden()) return;
  timer = setInterval(tick, 1_000);
}

function stopTimer(): void {
  if (timer === null) return;
  clearInterval(timer);
  timer = null;
}

function onVisibilityChange(): void {
  if (isHidden()) {
    stopTimer();
  } else if (listeners.size > 0) {
    tick();
    startTimer();
  }
}

function subscribe(listener: () => void): () => void {
  if (listeners.size === 0) {
    current = Date.now();
    if (!listeningVisibility && typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibilityChange);
      listeningVisibility = true;
    }
  }
  listeners.add(listener);
  startTimer();
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      stopTimer();
      if (listeningVisibility && typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibilityChange);
        listeningVisibility = false;
      }
    }
  };
}

const noopSubscribe = (): (() => void) => () => undefined;

function getSnapshot(): number {
  return current;
}

/** 订阅共享 1 秒时钟；`active` 为假或给了 `fixed` 时不订阅定时器。 */
export function useSecondClock(
  active: boolean,
  fixed?: number | undefined,
): number {
  const enabled = active && fixed === undefined;
  const fallback = React.useMemo(
    () => (fixed !== undefined ? fixed : Date.now()),
    [fixed],
  );
  if (enabled && listeners.size === 0) {
    current = Date.now();
  }
  const value = React.useSyncExternalStore(
    enabled ? subscribe : noopSubscribe,
    enabled ? getSnapshot : () => fallback,
    enabled ? getSnapshot : () => fallback,
  );
  return fixed ?? value;
}

/** 测试用：查看当前共享时钟的活跃订阅者数。 */
export function secondClockSubscriberCount(): number {
  return listeners.size;
}
