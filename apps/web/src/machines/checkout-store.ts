import { create } from "zustand";

import type { HostCheckout, HostReadiness } from "@/api/settings";
import type { Machine } from "./machines";

/** 对话框的结果：登记过的检出，加上核对时看到的分支与提交。 */
export interface CheckoutResult {
  checkout: HostCheckout;
  ref: HostReadiness["ref"];
}

export interface CheckoutRequest {
  machine: Machine;
  workspaceId: string;
  /** 从新建菜单来的：确认时带着结果继续新建；从「目录」项来的没有。 */
  resolve?: (result: CheckoutResult | null) => void;
}

interface CheckoutDialogState {
  request: CheckoutRequest | null;
  close: () => void;
}

/**
 * 检出目录对话框的开关。菜单项的 `run` 不是组件，所以请求放在这个小 store 里，
 * 对话框组件只订阅它（同 `agent-more`）。
 */
export const useCheckoutDialogStore = create<CheckoutDialogState>((set) => ({
  request: null,
  close: () => set({ request: null }),
}));

/** 打开对话框；`resolve` 在确认（给结果）或关掉（给 `null`）时调用一次。 */
export function openCheckoutDialog(request: CheckoutRequest): void {
  useCheckoutDialogStore.setState({ request });
}

/** 菜单流程用：等用户登记完或放弃。 */
export function askCheckout(
  machine: Machine,
  workspaceId: string,
): Promise<CheckoutResult | null> {
  return new Promise((resolve) => {
    openCheckoutDialog({ machine, workspaceId, resolve });
  });
}
