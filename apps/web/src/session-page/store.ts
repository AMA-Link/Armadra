import { sessionModeEnabled } from "@armadra/shared";
import { create } from "zustand";

/**
 * 刚新开、还没出现在任何板文档里的会话：core 起进程之后才把 `sessionId` 写进
 * 节点并发 `board.changed`，这段时间列表要先把它画出来。
 */
export interface StartingSession {
  readonly nodeId: string;
  readonly boardId: string;
  readonly title: string;
  readonly agentId: string;
  readonly driver: "terminal" | "acp";
}

/** 换工作空间之后要接着做的事：页面保持打开，可选地选中并补上刚起的会话。 */
export interface AfterSwitch {
  readonly workspaceId: string;
  readonly starting?: StartingSession | undefined;
}

interface SessionPageState {
  readonly open: boolean;
  readonly selectedNodeId: string | null;
  readonly starting: readonly StartingSession[];
  /** 「新建会话」对话框开着（列表在侧栏或页面里都从这里开）。 */
  readonly creating: boolean;
  readonly afterSwitch: AfterSwitch | null;
  /** 本次运行里新建会话最近选用的工作空间。 */
  readonly lastWorkspaceId: string | null;
  show(nodeId?: string): void;
  close(): void;
  toggle(): void;
  select(nodeId: string | null): void;
  addStarting(session: StartingSession): void;
  setCreating(creating: boolean): void;
  setAfterSwitch(next: AfterSwitch | null): void;
  setLastWorkspace(workspaceId: string): void;
}

/** 会话页（Armadra#1062）：开关、选中的会话、刚新开的会话。 */
export const useSessionPage = create<SessionPageState>((set) => ({
  open: false,
  selectedNodeId: null,
  starting: [],
  creating: false,
  afterSwitch: null,
  lastWorkspaceId: null,
  // 会话模式关着：会话页不可达，任何入口调到这里都是空操作（Armadra#1208）。
  show: (nodeId) =>
    set((state) =>
      sessionModeEnabled()
        ? { open: true, selectedNodeId: nodeId ?? state.selectedNodeId }
        : state,
    ),
  close: () => set({ open: false }),
  toggle: () =>
    set((state) => (sessionModeEnabled() ? { open: !state.open } : state)),
  select: (nodeId) => set({ selectedNodeId: nodeId }),
  setCreating: (creating) => set({ creating }),
  setAfterSwitch: (afterSwitch) => set({ afterSwitch }),
  setLastWorkspace: (lastWorkspaceId) => set({ lastWorkspaceId }),
  addStarting: (session) =>
    set((state) => ({
      starting: [
        ...state.starting.filter((item) => item.nodeId !== session.nodeId),
        session,
      ],
      selectedNodeId: session.nodeId,
    })),
}));
