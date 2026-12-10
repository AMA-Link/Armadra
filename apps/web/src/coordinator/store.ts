import { create } from "zustand";

import { useCanvasStore } from "@/store/canvas-store";

/**
 * 分派抽屉看的是哪一个协调者（设计系统 §5.4）。抽屉的开合是画布的工作面板
 * （`panels.dispatch`，一次只开一个由 `setPanel` 保证）；这里只记节点。
 */
export const useDispatchTarget = create<{ nodeId: string | null }>(() => ({
  nodeId: null,
}));

export function openDispatchDrawer(nodeId: string): void {
  useDispatchTarget.setState({ nodeId });
  useCanvasStore.getState().setPanel("dispatch", "drawer");
}

export function closeDispatchDrawer(): void {
  useCanvasStore.getState().setPanel("dispatch", "closed");
}

export type DispatchViewMode = "list" | "graph";

const VIEW_KEY = "armadra.dispatchView";

function readView(): DispatchViewMode {
  try {
    return localStorage.getItem(VIEW_KEY) === "graph" ? "graph" : "list";
  } catch {
    return "list";
  }
}

/**
 * 成员页看列表还是流程图：默认列表，记住上一次的选择（设计稿 §9 Q7）。手机上
 * 不读这份记忆、始终从列表开始，所以那边的切换只是本次打开有效。
 */
export const useDispatchViewMode = create<{
  mode: DispatchViewMode;
  setMode: (mode: DispatchViewMode) => void;
}>((set) => ({
  mode: readView(),
  setMode: (mode) => {
    set({ mode });
    try {
      localStorage.setItem(VIEW_KEY, mode);
    } catch {
      /* 偏好只是可选的持久化。 */
    }
  },
}));
