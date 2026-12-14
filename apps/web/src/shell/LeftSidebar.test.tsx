import { scoped } from "../sources/scope";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
  waitFor,
} from "@testing-library/react";
import { setSessionModeForTest, type Workspace } from "@armadra/shared";
import { useEffect } from "react";
import { Dialog, DialogContent, DialogTitle } from "@/ui/dialog";

vi.mock("../api/client", () => ({
  runtimeApi: {
    listWorkspaces: vi.fn().mockResolvedValue([]),
    createBoard: vi.fn(),
    updateBoard: vi.fn(),
    deleteBoard: vi.fn(),
    updateWorkspace: vi.fn(),
    deleteWorkspace: vi.fn(),
    openWorkspace: vi.fn().mockResolvedValue(undefined),
    sessions: vi.fn().mockResolvedValue([]),
    deliveries: vi.fn().mockResolvedValue([]),
    gitStatus: vi.fn().mockResolvedValue({
      repository: false,
      changedCount: 0,
      ahead: 0,
      behind: 0,
    }),
    agents: vi.fn().mockResolvedValue([]),
    loadBoard: vi.fn(),
    listBoards: vi.fn().mockResolvedValue([]),
    sessionBoard: vi.fn().mockResolvedValue({ boardId: "sb" }),
    conversations: vi.fn().mockResolvedValue([]),
  },
}));

const desktop = vi.fn(() => false);

vi.mock("../platform", () => ({
  pickDirectory: vi.fn().mockResolvedValue("/tmp/picked"),
  isDesktop: () => desktop(),
  onFileDrop: () => () => undefined,
}));

import { installDomPolyfills, TestProviders } from "../app/test-harness";
import { usePreferencesStore } from "../app/preferences-store";
import { useCanvasStore } from "../store/canvas-store";
import { useNeedsStore } from "../notifications/needs-store";
import { LeftSidebar } from "./LeftSidebar";
import { runtimeApi } from "../api/client";
import { useSessionPage } from "../session-page/store";
import { document as boardDocument } from "../session-page/fixtures";
import { COMPACT_QUERY, PHONE_LANDSCAPE_QUERY } from "../platform/layout";

installDomPolyfills();
const initialMatchMedia = window.matchMedia;

const timestamp = "2026-09-04T10:00:00.000Z";
const workspace: Workspace = {
  id: "019ff7d1-0d12-7421-833d-2c5e8d64ed21",
  name: "repo",
  rootPath: "/repo",
  color: "#5B5BD6",
  permissions: { read: true, write: true, execute: true },
  executionHostId: "",
  lastOpenedAt: timestamp,
  createdAt: timestamp,
  updatedAt: timestamp,
};

function SettingsFocusHarness() {
  const open = useCanvasStore((state) => state.panels.settings);
  useEffect(() => {
    const keydown = (event: KeyboardEvent) => {
      if (event.ctrlKey && event.key === ",")
        useCanvasStore.getState().setPanel("settings", true);
    };
    window.addEventListener("keydown", keydown);
    return () => window.removeEventListener("keydown", keydown);
  }, []);
  return (
    <Dialog open={open}>
      <DialogContent aria-describedby={undefined} showCloseButton={false}>
        <DialogTitle>测试设置</DialogTitle>
        <input aria-label="设置输入" />
        <button
          onClick={() => useCanvasStore.getState().setPanel("settings", false)}
        >
          关闭设置
        </button>
      </DialogContent>
    </Dialog>
  );
}

function responsiveWidth(initial: number) {
  let width = initial;
  const listeners = new Set<EventListenerOrEventListenerObject>();
  vi.spyOn(window, "matchMedia").mockImplementation((query) => {
    if (query !== COMPACT_QUERY) return initialMatchMedia(query);
    return {
      ...initialMatchMedia(query),
      matches: width <= 767,
      addEventListener: (
        _event: string,
        listener: EventListenerOrEventListenerObject,
      ) => {
        listeners.add(listener);
      },
      removeEventListener: (
        _event: string,
        listener: EventListenerOrEventListenerObject,
      ) => {
        listeners.delete(listener);
      },
    };
  });
  return (next: number) => {
    width = next;
    act(() => {
      for (const listener of listeners) {
        if (typeof listener === "function") listener(new Event("change"));
        else listener.handleEvent(new Event("change"));
      }
    });
  };
}

function renderSidebar(withSettings = false) {
  return render(
    <TestProviders>
      <LeftSidebar />
      {withSettings && <SettingsFocusHarness />}
    </TestProviders>,
  );
}

const initialPlatform = window.navigator.platform;

afterEach(() => {
  cleanup();
  useSessionPage.setState({ open: false, creating: false });
  window.matchMedia = initialMatchMedia;
  desktop.mockReturnValue(false);
  Object.defineProperty(window.navigator, "platform", {
    value: initialPlatform,
    configurable: true,
  });
});

beforeEach(() => {
  useCanvasStore.setState({ workspace, boards: [], boardId: null });
  useCanvasStore.getState().setPanel("sidebar", "open");
  useCanvasStore.getState().setPanel("settings", false);
  usePreferencesStore.setState({
    openWorkspaceKeys: [scoped(workspace.id)],
    collapsedWorkspaceKeys: [],
    pinnedBoardKeys: [],
  });
});

/** 桌面壳 + macOS：`isDesktop()` 与 `isMacPlatform()` 都得为真。 */
function asMacDesktopShell(): void {
  desktop.mockReturnValue(true);
  Object.defineProperty(window.navigator, "platform", {
    value: "MacIntel",
    configurable: true,
  });
}

describe("画布 / 会话切换（#1084）", () => {
  it("停靠时树上方有两种视图；切到会话换成会话列表并打开会话页，切回关掉", async () => {
    vi.mocked(runtimeApi.loadBoard).mockResolvedValue(
      boardDocument("sb", []) as never,
    );
    renderSidebar();
    const canvasTab = screen.getByRole("tab", { name: "画布" });
    const sessionsTab = screen.getByRole("tab", { name: "会话" });
    expect(canvasTab.getAttribute("aria-selected")).toBe("true");
    expect(screen.getByText("新建画布")).toBeTruthy();

    // Radix 的 Tabs 在按下时切换。
    fireEvent.mouseDown(sessionsTab);
    expect(useSessionPage.getState().open).toBe(true);
    const create = await screen.findByRole("button", { name: "新建会话" });
    expect(screen.queryByText("新建画布")).toBeNull();
    fireEvent.click(create);
    expect(useSessionPage.getState().creating).toBe(true);

    fireEvent.mouseDown(screen.getByRole("tab", { name: "画布" }));
    expect(useSessionPage.getState().open).toBe(false);
    expect(screen.getByText("新建画布")).toBeTruthy();
  });

  it("会话页从别处打开（工具簇、命令）时侧栏同步到会话视图", async () => {
    vi.mocked(runtimeApi.loadBoard).mockResolvedValue(
      boardDocument("sb", []) as never,
    );
    renderSidebar();
    act(() => useSessionPage.getState().show());
    expect(
      screen.getByRole("tab", { name: "会话" }).getAttribute("aria-selected"),
    ).toBe("true");
    expect(
      await screen.findByRole("button", { name: "新建会话" }),
    ).toBeTruthy();
  });

  it("窄屏抽屉里没有切换：手机走底部导航", async () => {
    const original = window.matchMedia;
    vi.spyOn(window, "matchMedia").mockImplementation((query) => ({
      ...original(query),
      matches: query === COMPACT_QUERY,
    }));
    renderSidebar();
    const drawer = await screen.findByRole("dialog", { name: "侧栏" });
    expect(within(drawer).queryByRole("tab")).toBeNull();
  });
});

describe("会话模式关着（Armadra#1208）", () => {
  it("侧栏没有「画布 | 会话」切换，只有画布树；会话页打不开", () => {
    setSessionModeForTest(false);
    renderSidebar();
    expect(screen.queryByRole("tab")).toBeNull();
    expect(screen.getByText("新建画布")).toBeTruthy();
    act(() => useSessionPage.getState().show());
    expect(useSessionPage.getState().open).toBe(false);
  });
});

describe("LeftSidebar", () => {
  it("自上而下是标题栏、Armadra、新建画布、这台电脑、设置", () => {
    renderSidebar();

    // 顶行写的是系统名；工作空间名只出现在「这台电脑」组里那一行
    expect(screen.getByText("Armadra")).toBeTruthy();
    expect(screen.getAllByText("repo")).toHaveLength(1);
    expect(screen.getByText("新建画布")).toBeTruthy();
    expect(screen.getByText("这台电脑")).toBeTruthy();
    expect(screen.getByLabelText("添加项目")).toBeTruthy();
    expect(screen.getByText("设置")).toBeTruthy();
    expect(screen.getByTestId("window-titlebar-inset")).toBeTruthy();
  });

  it("不在桌面壳里时产品名并进标题栏那一行，不另占一行", () => {
    renderSidebar();
    const titlebar = screen.getByTestId("window-titlebar-inset");
    expect(titlebar.contains(screen.getByText("Armadra"))).toBe(true);
  });

  it("桌面壳里标题栏留给红绿灯，产品名在它下面一行", () => {
    asMacDesktopShell();
    renderSidebar();
    const titlebar = screen.getByTestId("window-titlebar-inset");
    expect(titlebar.contains(screen.getByText("Armadra"))).toBe(false);
  });

  it("搜索与通知都在标题栏那一行里，与折叠钮同排", () => {
    renderSidebar();
    const titlebar = screen.getByTestId("window-titlebar-inset");

    expect(titlebar.contains(screen.getByLabelText("搜索"))).toBe(true);
    expect(titlebar.contains(screen.getByLabelText("通知"))).toBe(true);
    // 折叠钮画在侧栏外面（fixed），所以不在这条流里
    expect(titlebar.contains(screen.getByLabelText("收起侧栏"))).toBe(false);
  });

  it("侧栏抬到全局拖拽层之上，标题栏那一行自带拖拽、按钮写回 no-drag", () => {
    // `.material-sidebar` 的 backdrop-filter 把 aside 变成独立层叠上下文，里面的
    // z 出不来；不抬 aside，搜索与通知按到的就是「拖窗口」。
    asMacDesktopShell();
    // 拖拽属性只看 `window.armadra` 在不在（window-region.ts 的 isShell）。
    (window as { armadra?: unknown }).armadra = {};
    try {
      renderSidebar();
      const titlebar = screen.getByTestId("window-titlebar-inset");
      const aside = screen.getByRole("complementary", { hidden: true });

      expect(aside.className).toContain("z-[calc(var(--z-pills)+1)]");
      expect(titlebar.getAttribute("data-app-region")).toBe("drag");
      expect(
        screen.getByLabelText("搜索").closest('[data-app-region="no-drag"]'),
      ).not.toBeNull();
    } finally {
      delete (window as { armadra?: unknown }).armadra;
    }
  });

  it("折叠钮留在标题栏，拖拽交给全局拖拽层，这里不再自带拖拽带", () => {
    renderSidebar();
    const toggle = screen.getByLabelText("收起侧栏");

    fireEvent.click(toggle);
    expect(useCanvasStore.getState().panels.sidebar).toBe("collapsed");
    // 折叠之后按钮还在（同一个元素，没有被卸载），只是换了名字
    expect(screen.getByLabelText("展开侧栏")).toBe(toggle);
    expect(screen.queryByTestId("window-drag-strip")).toBeNull();
  });

  it("搜索打开搜索面板，不再是命令面板", async () => {
    renderSidebar();

    fireEvent.click(screen.getByLabelText("搜索"));
    expect(await screen.findByPlaceholderText("搜索")).toBeTruthy();
    expect(useCanvasStore.getState().panels.palette).toBe(false);
  });

  it("通知在「这台电脑」的位置展开 Agent 面板，再按一次收回", () => {
    renderSidebar();
    const bell = screen.getByLabelText("通知");

    fireEvent.click(bell);
    expect(screen.queryByText("这台电脑")).toBeNull();

    fireEvent.click(bell);
    expect(screen.getByText("这台电脑")).toBeTruthy();
  });

  it("Esc 收回 Agent 面板", () => {
    renderSidebar();

    fireEvent.click(screen.getByLabelText("通知"));
    expect(screen.queryByText("这台电脑")).toBeNull();

    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.getByText("这台电脑")).toBeTruthy();
  });

  it("折叠把宽度收到 0，展开再放回来", () => {
    renderSidebar();
    const aside = screen.getByLabelText("侧栏");
    expect(aside.getAttribute("data-state")).toBe("open");
    expect(aside.style.width).toBe("calc(var(--sidebar-w) + var(--safe-left))");

    act(() => useCanvasStore.getState().setPanel("sidebar", "collapsed"));
    expect(aside.getAttribute("data-state")).toBe("collapsed");
    expect(aside.style.width).toBe("0px");
    expect(aside.getAttribute("aria-hidden")).toBe("true");

    act(() => useCanvasStore.getState().setPanel("sidebar", "open"));
    expect(aside.style.width).toBe("calc(var(--sidebar-w) + var(--safe-left))");
  });

  it("开合状态同步进偏好（重启后恢复的依据）", () => {
    renderSidebar();
    act(() => useCanvasStore.getState().setPanel("sidebar", "collapsed"));
    expect(usePreferencesStore.getState().sidebarOpen).toBe(false);
    act(() => useCanvasStore.getState().setPanel("sidebar", "open"));
    expect(usePreferencesStore.getState().sidebarOpen).toBe(true);
  });
  it("窄屏侧栏作为抽屉打开，关闭后画布仍保留完整宽度", async () => {
    const original = window.matchMedia;
    vi.spyOn(window, "matchMedia").mockImplementation((query) => ({
      ...original(query),
      matches: query === COMPACT_QUERY,
    }));
    useCanvasStore.getState().setPanel("sidebar", "collapsed");
    renderSidebar();
    expect(screen.queryByRole("complementary")).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "展开侧栏" }));
    const drawer = await screen.findByRole("dialog", { name: "侧栏" });
    expect(within(drawer).getByRole("button", { name: "搜索" })).toBeTruthy();
    fireEvent.click(within(drawer).getByRole("button", { name: "收起侧栏" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(useCanvasStore.getState().panels.sidebar).toBe("collapsed");
  });

  it("手机横屏（电脑布局）侧栏也是覆盖式抽屉，不占画布宽度（#766）", async () => {
    const original = window.matchMedia;
    vi.spyOn(window, "matchMedia").mockImplementation((query) => ({
      ...original(query),
      matches: query === PHONE_LANDSCAPE_QUERY,
    }));
    useCanvasStore.getState().setPanel("sidebar", "collapsed");
    renderSidebar();
    // 没有停靠的 <aside>：画布那一格永远是整屏宽。
    expect(screen.queryByRole("complementary")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "展开侧栏" }));
    const drawer = await screen.findByRole("dialog", { name: "侧栏" });
    expect(screen.queryByRole("complementary")).toBeNull();
    // 抽屉从屏幕左缘铺起，内容让开左侧刘海。
    const content = drawer.closest("[data-slot='sheet-content']") ?? drawer;
    expect(content.className).toContain("pl-[var(--safe-left)]");
    fireEvent.click(within(drawer).getByRole("button", { name: "收起侧栏" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("停靠的侧栏开着时自己让开左侧安全区，收起时不留那一截", () => {
    renderSidebar();
    const aside = screen.getByLabelText("侧栏");
    expect(aside.className).toContain(
      "data-[state=open]:pl-[var(--safe-left)]",
    );
    expect(aside.className).not.toMatch(/(^|\s)pl-\[var\(--safe-left\)\]/);
  });

  it("从手机侧栏打开设置时先收起抽屉", async () => {
    const original = window.matchMedia;
    vi.spyOn(window, "matchMedia").mockImplementation((query) => ({
      ...original(query),
      matches: query === COMPACT_QUERY,
    }));
    renderSidebar();
    const drawer = await screen.findByRole("dialog", { name: "侧栏" });
    fireEvent.click(within(drawer).getByRole("button", { name: "设置" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(useCanvasStore.getState().panels.settings).toBe(true);
    expect(useCanvasStore.getState().panels.sidebar).toBe("collapsed");
    expect(usePreferencesStore.getState().sidebarOpen).toBe(false);
  });

  it("设置已打开时从桌面缩到手机宽度不会新开侧栏弹层或丢失偏好", async () => {
    const resize = responsiveWidth(1280);
    useCanvasStore.getState().setPanel("settings", true);
    renderSidebar(true);
    const input = await screen.findByRole("textbox", { name: "设置输入" });
    input.focus();
    resize(390);
    expect(screen.queryByRole("dialog", { name: "侧栏" })).toBeNull();
    expect(screen.getByRole("dialog", { name: "测试设置" })).toBeTruthy();
    expect(screen.getByRole("textbox", { name: "设置输入" })).toBe(input);
    expect(document.activeElement).toBe(input);
    expect(useCanvasStore.getState().panels.sidebar).toBe("open");
    expect(usePreferencesStore.getState().sidebarOpen).toBe(true);
    expect(
      document
        .querySelector('[data-slot="sidebar-toggle"] button')
        ?.getAttribute("aria-label"),
    ).toBe("展开侧栏");
    fireEvent.click(screen.getByRole("button", { name: "关闭设置" }));
    expect(await screen.findByRole("dialog", { name: "侧栏" })).toBeTruthy();
    expect(usePreferencesStore.getState().sidebarOpen).toBe(true);
  });

  it("窄屏快捷键打开设置会暂时隐藏侧栏且不把焦点抢回折叠按钮", async () => {
    responsiveWidth(390);
    renderSidebar(true);
    await screen.findByRole("dialog", { name: "侧栏" });
    const toggle = document.querySelector<HTMLButtonElement>(
      '[data-slot="sidebar-toggle"] button',
    )!;
    const focusToggle = vi.spyOn(toggle, "focus");
    fireEvent.keyDown(window, { key: ",", ctrlKey: true });
    const input = await screen.findByRole("textbox", { name: "设置输入" });
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "侧栏" })).toBeNull(),
    );
    await waitFor(() => expect(document.activeElement).toBe(input));
    expect(focusToggle).not.toHaveBeenCalled();
    expect(useCanvasStore.getState().panels.sidebar).toBe("open");
    expect(usePreferencesStore.getState().sidebarOpen).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "关闭设置" }));
    expect(await screen.findByRole("dialog", { name: "侧栏" })).toBeTruthy();
  });

  it("折叠钮、搜索、通知三个按钮尺寸一致，且折叠钮不带常亮的高亮底", () => {
    renderSidebar();
    const toggle = screen.getByLabelText("收起侧栏");
    const search = screen.getByLabelText("搜索");
    const bell = screen.getByLabelText("通知");

    // 三个都是 IconButton 的 `cluster` 预设：28×28，同一套圆角。
    for (const button of [toggle, search, bell]) {
      expect(button.className).toContain("size-[28px]");
    }
    // 侧栏默认展开，是多数/中性状态，不是「当前有东西盖在上面」——折叠钮不该
    // 像通知钮显示 Agent 面板时那样常亮一块方形底，那会让它显得比另外两个
    // 更「重」，看起来尺寸、基线都不齐。
    expect(toggle.getAttribute("data-active")).toBeNull();
    expect(search.getAttribute("data-active")).toBeNull();
  });

  it("桌面壳 macOS 下标题栏左侧给红绿灯留白，折叠钮不会贴着它们", () => {
    asMacDesktopShell();
    renderSidebar();
    const toggle = document.querySelector<HTMLElement>(
      '[data-slot="sidebar-toggle"]',
    )!;

    // 红绿灯占位（`trafficLightInset()`）+ 8px 的呼吸间距，而不是紧贴在 x=8。
    const left = Number.parseFloat(toggle.style.left);
    expect(left).toBeGreaterThan(8);
  });

  it("浏览器（非桌面壳）下折叠钮紧贴左边，不留红绿灯占位", () => {
    renderSidebar();
    const toggle = document.querySelector<HTMLElement>(
      '[data-slot="sidebar-toggle"]',
    )!;

    expect(toggle.style.left).toBe("8px");
  });
});

describe("LeftSidebar 铃铛与折叠钮的角标", () => {
  afterEach(() => useNeedsStore.getState().set([], []));

  it("有待处理的事：两处都是状态族的 StatusDot 6（attention、贴角），没有就不画", () => {
    renderSidebar();
    expect(document.querySelectorAll("[data-slot=status-dot]")).toHaveLength(0);

    act(() =>
      useNeedsStore.getState().set(
        [
          {
            key: "w:n",
            workspaceId: "w",
            boardId: "b",
            nodeId: "n",
            title: "claude",
            need: "approval",
            updatedAt: timestamp,
          },
        ],
        [],
      ),
    );
    const dots = [...document.querySelectorAll("[data-slot=status-dot]")];
    // 铃铛一颗，折叠钮一颗
    expect(dots).toHaveLength(2);
    for (const dot of dots) {
      expect(dot.getAttribute("data-tone")).toBe("attention");
      expect(dot.getAttribute("data-size")).toBe("6");
      expect(dot.getAttribute("aria-label")).toBe("有待处理的事");
    }
    expect(screen.getByLabelText("通知").contains(dots[0]!)).toBe(true);
  });
});
