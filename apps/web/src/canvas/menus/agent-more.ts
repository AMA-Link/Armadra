import { create } from "zustand";
import type { AgentInfo } from "@armadra/shared";

import type { AddMenuContext } from "./add-menu";

/**
 * 新建菜单的「更多」（契约 §145 的目录 Agent 超出一屏时）：打开一个可搜索的命令面板
 * 列出菜单里放不下的那几家。
 *
 * 菜单项的 `run` 不是组件，所以开关与落点放在这个小 store 里，面板组件
 * （`AgentMoreDialog`）只订阅它。
 */
interface AgentMoreState {
  open: boolean;
  context: AddMenuContext | null;
  agents: readonly AgentInfo[];
  close: () => void;
}

export const useAgentMoreStore = create<AgentMoreState>((set) => ({
  open: false,
  context: null,
  agents: [],
  close: () => set({ open: false, context: null, agents: [] }),
}));

/** 打开面板；`context` 是新节点的落点与工作空间，`agents` 是菜单里放不下的。 */
export function openAgentMore(
  context: AddMenuContext,
  agents: readonly AgentInfo[],
): void {
  useAgentMoreStore.setState({ open: true, context, agents });
}
