import * as React from "react";

import { SessionSkeleton } from "@/acp/SessionSkeleton";
import { useCanvasStore } from "@/store/canvas-store";
import { useSessionPage } from "./store";

const SessionPage = React.lazy(() => import("./SessionPage"));

/** Escape 该不该归别人：弹层自己处理过的、正在写字的框里还有字的，都不关页面。 */
function escapeBelongsToPage(event: KeyboardEvent): boolean {
  if (event.key !== "Escape" || event.defaultPrevented) return false;
  const target = event.target;
  if (!(target instanceof HTMLElement)) return true;
  if (
    target.closest("[role=dialog],[role=menu],[role=listbox],[role=combobox]")
  )
    return false;
  // 终端里的 Escape 是给程序的（vim、CLI 的取消），不关页面（#1088）。
  if (target.closest(".xterm")) return false;
  if (
    (target instanceof HTMLTextAreaElement ||
      target instanceof HTMLInputElement) &&
    target.value !== ""
  )
    return false;
  return true;
}

/**
 * 盖住画布那一块的会话页（Armadra#1062）。画布仍然挂着——它的文档、选区与视口
 * 都不动，关掉页面就回到原处。入口是右上工具簇与命令 `app.sessions`。
 */
export function SessionPageHost() {
  const open = useSessionPage((state) => state.open);
  const close = useSessionPage((state) => state.close);

  React.useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (escapeBelongsToPage(event)) close();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [open, close]);

  // 换工作空间：会话属于上一个工作空间，选中与新开的清空。默认页面也关掉；
  // 会话页自己发起的切换（`afterSwitch`）保持打开，并接上刚起的会话。
  const workspaceId = useCanvasStore((state) => state.workspace?.id ?? null);
  const previous = React.useRef(workspaceId);
  // 会话页自己切的工作空间：新工作空间的画板还没选出来，那次选板不算「换画布」。
  const awaitingBoard = React.useRef(false);
  React.useEffect(() => {
    if (previous.current === workspaceId) return;
    previous.current = workspaceId;
    const after = useSessionPage.getState().afterSwitch;
    if (after !== null && after.workspaceId === workspaceId) {
      awaitingBoard.current = true;
      useSessionPage.setState({
        open: true,
        selectedNodeId: after.starting?.nodeId ?? null,
        starting: after.starting ? [after.starting] : [],
        creating: false,
        afterSwitch: null,
      });
      return;
    }
    useSessionPage.setState({
      open: false,
      selectedNodeId: null,
      starting: [],
      creating: false,
      afterSwitch: null,
    });
  }, [workspaceId]);

  // 换画布（侧栏、新建、删除、搜索、命令）：要看的是画布，页面关掉（#1084）。
  // 不清选中：再打开时还停在刚才那条会话上。
  const boardId = useCanvasStore((state) => state.boardId);
  const previousBoard = React.useRef(boardId);
  React.useEffect(() => {
    if (previousBoard.current === boardId) return;
    previousBoard.current = boardId;
    if (awaitingBoard.current) {
      if (boardId !== null) awaitingBoard.current = false;
      return;
    }
    useSessionPage.getState().close();
  }, [boardId]);

  if (!open) return null;
  return (
    <React.Suspense fallback={<SessionSkeleton />}>
      <SessionPage />
    </React.Suspense>
  );
}
