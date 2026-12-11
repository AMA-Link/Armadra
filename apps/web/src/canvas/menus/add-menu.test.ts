import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentInfo, Position, SshHost, Workspace } from "@armadra/shared";

/** 功能开关（#295）：这里测的是功能本身，按开着测。 */
const featureFlags = vi.hoisted(() => ({
  credentials: true,
  usage: true,
  activityCards: true,
  scheduledTasks: true,
  workflows: true,
}));
vi.mock("@armadra/shared", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@armadra/shared")>()),
  FEATURE_FLAGS: featureFlags,
}));

/**
 * 新建菜单（§13.3；React Flow 计划 F18 / §4.2 的 `add-menu` 行）。
 *
 * 换引擎后这里唯一变的是两项内容项的落点：「文字」建的是一条白板对象
 * （`whiteboard.items`，不进 `nodes` 表），「画框」建的是一个 `group`
 * 节点（进 `nodes` 表）。两者都不再经旧引擎的 editor，所以断言看的是
 * store 动作被调成什么样。
 *
 * `store/defaults.ts` 会把整棵节点渲染树拉进来，所以按 `canvas-store.test`
 * 的做法给 `nodes/registry` 一份最小替身。
 */
vi.mock("@/nodes/registry", () => {
  const meta = {
    labelKey: "node.sticky",
    icon: null,
    defaultSize: { width: 240, height: 200 },
    minSize: { width: 160, height: 120 },
    defaultColor: "#ffd60a",
    hasBridgeHandles: false,
  };
  const table = new Proxy({} as Record<string, typeof meta>, {
    get: () => meta,
    has: () => true,
  });
  return {
    NODE_META: table,
    nodeMeta: () => meta,
    DRAG_HANDLE_CLASS: "drag-handle",
    NODE_DRAG_HANDLE: ".drag-handle",
  };
});

const addNode = vi.fn(() => "node-1");
const setPanel = vi.fn();
type TestItem = {
  id: string;
  kind: string;
  x: number;
  y: number;
  text: string;
};
const addItems = vi.fn((items: TestItem[]) => items.map((item) => item.id));
const select = vi.fn();
const pickFilesForCanvas = vi.fn();
const openAutomationPanel = vi.fn();
const runCanvasCommand = vi.fn();

type TestNode = {
  id: string;
  type: string;
  title: string;
  position: { x: number; y: number };
  size: { width: number; height: number };
};

/** 新建之后要选中它：菜单与 `node.created` 走的是同一个 `revealCreatedNode`。 */
const selectNodes = vi.fn();

const state = {
  addNode,
  setPanel,
  selectNodes,
  document: { nodes: [] as TestNode[] },
};

vi.mock("../../store/canvas-store", () => ({
  useCanvasStore: { getState: () => state },
}));
vi.mock("../whiteboard/store", () => ({
  addItems,
  select,
  createItemId: () => "item-1",
}));
vi.mock("../dnd/external-content", () => ({ pickFilesForCanvas }));
vi.mock("../../panels/automation/open", () => ({ openAutomationPanel }));
vi.mock("../commands", () => ({ runCanvasCommand }));
// 浏览器节点那一项按壳在不在门禁；测试里默认没有壳。
let desktop = false;
vi.mock("../../platform", () => ({ isDesktop: () => desktop }));

const { buildAddMenu, sshMenuItems, splitAgentMenu, AGENT_MENU_LIMIT } =
  await import("./add-menu");
const { useAgentMoreStore } = await import("./agent-more");

const now = "2026-09-06T00:00:00.000Z";
const workspace: Workspace = {
  id: "11111111-1111-4111-8111-111111111111",
  name: "alpha",
  rootPath: "/tmp/alpha",
  color: "#5B5BD6",
  permissions: { read: true, write: true, execute: true },
  executionHostId: "",
  lastOpenedAt: now,
  createdAt: now,
  updatedAt: now,
};

const claude: AgentInfo = {
  id: "claude",
  label: "Claude Code",
  color: "#d97757",
  launchCmd: "claude",
  promptMode: "argv",
  args: [],
  capabilities: ["hooks"],
  resolvedPath: "/usr/local/bin/claude",
  installed: true,
  clientRevision: 1,
};

/**
 * 菜单拿到的是**中心**锚点，不是左上角（`canvas/placement.ts`）。
 * 替身 registry 把所有类型的默认尺寸都给成 240×200，所以居中之后的左上角
 * 是 `{120-120, 80-100}`；「画框」自带 1157×715，另算。
 */
const position: Position = { x: 120, y: 80 };
const centered = { x: 0, y: -20 };
const framePosition = { x: -458, y: -277 };
const t = (key: string) => key;
const ctx = { addNode, position, workspace, agents: [claude] };

function itemById(
  id: string,
  agents: AgentInfo[] = [claude],
  hosts: SshHost[] = [],
) {
  const item = buildAddMenu(agents, t, hosts).find((entry) => entry.id === id);
  if (!item) throw new Error(`missing menu item: ${id}`);
  return item;
}

describe("buildAddMenu", () => {
  beforeEach(() => {
    desktop = false;
    for (const fn of [
      addNode,
      setPanel,
      addItems,
      select,
      pickFilesForCanvas,
      openAutomationPanel,
      runCanvasCommand,
      selectNodes,
    ])
      fn.mockClear();
    state.document = { nodes: [] };
    for (const key of Object.keys(featureFlags))
      featureFlags[key as keyof typeof featureFlags] = true;
  });

  it("暂时下线的功能（#295）关着时，定时计划、工作流、活动卡片三项不列", () => {
    const hidden = ["add.automation", "add.workflow", "add.agentActivity"];
    const on = buildAddMenu([claude], t, [], true).map((item) => item.id);
    for (const id of hidden) expect(on).toContain(id);
    featureFlags.scheduledTasks = false;
    featureFlags.workflows = false;
    featureFlags.activityCards = false;
    const off = buildAddMenu([claude], t, [], true).map((item) => item.id);
    for (const id of hidden) expect(off).not.toContain(id);
    // 其余各项原样，只少这三项。
    expect(off).toEqual(on.filter((id) => !hidden.includes(id)));
  });

  // ui-wave2 §6.1：向导已删，选哪家就直接建哪家。
  it("按 §3.2 的顺序分组：终端 → Agent → 内容 → 画布动作，没有向导项", () => {
    const menu = buildAddMenu([claude], t);
    expect(menu.some((item) => item.id === "add.newAgent")).toBe(false);
    const groups = menu.map((item) => item.group);
    expect(groups[0]).toBe("terminal");
    expect(groups[1]).toBe("agent");
    expect(groups.at(-1)).toBe("canvas");
    // 每个组只出现一段，不会被别的组打断（渲染时按 group 变化插分隔线）。
    expect(new Set(groups).size).toBe(
      groups.filter((group, index) => group !== groups[index - 1]).length,
    );
  });

  it("新建终端以右键那一点为中心", () => {
    itemById("add.terminal").run(ctx);
    expect(addNode).toHaveBeenCalledWith("terminal", { position: centered });
  });

  /**
   * 新建之后发生的事只有一处定义（`canvas/created-node.ts`）：选中它、把
   * 相机对准它。Agent 用控制动词建的节点收到 `node.created` 之后走的也是
   * 它，所以两条路不会再一条送到眼前、一条丢在角落。
   */
  it("新建之后选中新节点，和 node.created 走同一个函数", () => {
    itemById("add.terminal").run(ctx);
    expect(selectNodes).toHaveBeenCalledWith(["node-1"]);
  });

  it("落点压住已有节点时让开", () => {
    state.document = {
      nodes: [
        {
          id: "n1",
          type: "terminal",
          title: "shell",
          position: centered,
          size: { width: 240, height: 200 },
        },
      ],
    };
    itemById("add.terminal").run(ctx);
    // 替身节点 240×200，所以要让 7 步（224px）才完全不压住。
    expect(addNode).toHaveBeenCalledWith("terminal", {
      position: { x: centered.x + 224, y: centered.y + 224 },
    });
  });

  it("Agent 项带品牌色，且用的是 CLI 自己的名字（不翻译）", () => {
    const item = itemById("add.agent.claude");
    expect(item.label).toBe("Claude Code");
    expect(item.color).toBe("#d97757");
  });

  it("Agent 项按缺省驱动写明驱动方式：适配器没装的这一家退回终端", () => {
    itemById("add.agent.claude").run(ctx);
    expect(
      (addNode.mock.calls.at(-1) as unknown[] | undefined)?.[1],
    ).toMatchObject({
      data: { agent: { id: "claude", driver: "terminal" } },
    });
    const withAcp = {
      ...claude,
      acp: {
        support: "official",
        program: "claude-agent-acp",
        installed: true,
        resume: "load",
      },
    } as AgentInfo;
    itemById("add.agent.claude", [withAcp]).run({ ...ctx, agents: [withAcp] });
    expect(
      (addNode.mock.calls.at(-1) as unknown[] | undefined)?.[1],
    ).toMatchObject({
      data: { agent: { id: "claude", driver: "acp" } },
    });
  });

  describe("接管已有会话（入口在设置 → Agent 页）", () => {
    const withList = (list: boolean, installed = true): AgentInfo =>
      ({
        ...claude,
        acp: {
          support: "official",
          program: "claude-agent-acp",
          installed,
          resume: "load",
          capabilities: { list },
        },
      }) as unknown as AgentInfo;

    it("新建菜单里没有接管项：即使 Agent 报了 list 能力、适配器也装了", () => {
      const menu = buildAddMenu([withList(true), withList(true, false)], t);
      expect(
        menu.map((item) => item.id).filter((id) => /attach/i.test(id)),
      ).toEqual([]);
      expect(
        menu.filter((item) => item.group === "agent").map((item) => item.id),
      ).toEqual(["add.agent.claude", "add.agent.claude"]);
    });

    it("createAgentNode 带 attach 时以 ACP 驱动建出并记下会话 id 与目录", async () => {
      const { createAgentNode } = await import("./add-menu");
      createAgentNode(ctx, claude, t, {
        sessionId: "sess-9",
        cwd: "/tmp/alpha/pkg",
      });
      expect(
        (addNode.mock.calls.at(-1) as unknown[] | undefined)?.[1],
      ).toMatchObject({
        data: {
          kind: "terminal",
          cwd: "/tmp/alpha/pkg",
          agent: { id: "claude", driver: "acp", sessionId: "sess-9" },
        },
      });
      createAgentNode(ctx, claude, t, { sessionId: "sess-9" });
      const data = (
        addNode.mock.calls.at(-1) as unknown as [
          string,
          { data: Record<string, unknown> },
        ]
      )[1].data;
      expect(data).not.toHaveProperty("cwd");
    });
  });

  // coordinator-agent §4：亲手建的 ama 是协调者，别家不带角色。
  it("新建的 ama 节点是协调者，别家不带角色", () => {
    const ama = {
      ...claude,
      id: "ama",
      label: "Armadra Agent",
      launchCmd: "ama",
      resolvedPath: "/usr/local/bin/ama",
    } as AgentInfo;
    itemById("add.agent.ama", [ama]).run({ ...ctx, agents: [ama] });
    expect(
      (addNode.mock.calls.at(-1) as unknown[] | undefined)?.[1],
    ).toMatchObject({ data: { agent: { id: "ama", role: "coordinator" } } });
    itemById("add.agent.claude").run(ctx);
    const agent = (
      (addNode.mock.calls.at(-1) as unknown[])[1] as {
        data: { agent: Record<string, unknown> };
      }
    ).data.agent;
    expect(agent).not.toHaveProperty("role");
  });

  it("探测不到可执行文件的 Agent 禁用而不隐藏", () => {
    const missing = { ...claude, resolvedPath: "", installed: false };
    const item = itemById("add.agent.claude", [missing]);
    expect(item.disabledReason?.({ ...ctx, agents: [missing] })).toBe(
      "add.notInstalled",
    );
  });

  it("SSH 组按设置里的主机数展开；一台都没有时整组不出现", () => {
    const host: SshHost = {
      id: "h1",
      name: "build-box",
      host: "10.0.0.2",
      port: 22,
      user: "root",
    };
    expect(sshMenuItems([], t)).toEqual([]);
    const menu = sshMenuItems([host], t);
    expect(menu).toHaveLength(1);
    menu[0]!.run(ctx);
    expect(addNode).toHaveBeenCalledWith("terminal", {
      position: centered,
      title: "build-box",
      data: { kind: "terminal", ssh: { hostId: "h1" } },
    });
  });

  it("便签走 `addNode`", () => {
    itemById("add.sticky").run(ctx);
    expect(addNode).toHaveBeenCalledWith("sticky", { position: centered });
  });

  it("文件管理器带上工作区根路径", () => {
    itemById("add.files").run(ctx);
    expect(addNode).toHaveBeenCalledWith("files", {
      position: centered,
      data: { kind: "files", path: "/tmp/alpha" },
    });
  });

  it("右键「添加 → Git 历史」建一个 Git 节点（#935）", () => {
    itemById("add.git").run(ctx);
    expect(addNode).toHaveBeenCalledWith("git", {
      position: centered,
      data: { kind: "git" },
    });
  });

  it("代码托管：建一个 forge 节点，仓库留空按工作空间自动识别（#934）", () => {
    itemById("add.forge").run(ctx);
    expect(addNode).toHaveBeenCalledWith("forge", { position: centered });
  });

  it("「打开文件…」开的是资源管理器抽屉，不建节点", () => {
    itemById("add.openFile").run(ctx);
    expect(setPanel).toHaveBeenCalledWith("explorer", "drawer");
    expect(addNode).not.toHaveBeenCalled();
  });

  it("「导入文件…」把落点交给外部内容处理器", () => {
    itemById("add.importFiles").run(ctx);
    expect(pickFilesForCanvas).toHaveBeenCalledWith(centered);
  });

  /** F18 / §2.2：文字是白板对象，不是节点——它不该出现在 `nodes` 表里。 */
  it("「文字」建一条 `wb.text` 白板对象并选中它", () => {
    itemById("add.text").run(ctx);
    expect(addNode).not.toHaveBeenCalled();
    const items = addItems.mock.calls[0]![0];
    expect(items).toHaveLength(1);
    expect(items[0]!.kind).toBe("text");
    expect(items[0]!.text).toBe("");
    expect({ x: items[0]!.x, y: items[0]!.y }).toEqual(position);
    expect(select).toHaveBeenCalledWith(["item-1"]);
  });

  /** F05：「画框」= 分组节点，以锚点为中心摆下。 */
  it("「画框」建一个 `group` 节点", () => {
    itemById("add.frame").run(ctx);
    expect(addItems).not.toHaveBeenCalled();
    expect(addNode).toHaveBeenCalledWith("group", {
      position: framePosition,
      size: { width: 1157, height: 715 },
    });
  });

  it("浏览器走 `addNode`", () => {
    desktop = true;
    itemById("add.browser").run(ctx);
    expect(addNode).toHaveBeenCalledWith("browser", { position: centered });
  });

  it("设置了起始页时新浏览器节点打开它", async () => {
    desktop = true;
    const { usePreferencesStore } = await import("../../app/preferences-store");
    const before = usePreferencesStore.getState().browser;
    usePreferencesStore.setState({
      browser: { ...before, startPage: "https://start.test/" },
    });
    try {
      itemById("add.browser").run(ctx);
      expect(addNode).toHaveBeenCalledWith("browser", {
        position: centered,
        data: { kind: "browser", url: "https://start.test/" },
      });
    } finally {
      usePreferencesStore.setState({ browser: before });
    }
  });

  it("非桌面上整项不出现，而不是列一项点不动的", () => {
    desktop = false;
    expect(
      buildAddMenu([claude], t).some((item) => item.id === "add.browser"),
    ).toBe(false);
  });

  it("非桌面但 core 带 headless 浏览器时照样给入口", () => {
    desktop = false;
    expect(
      buildAddMenu([claude], t, [], true).some(
        (item) => item.id === "add.browser",
      ),
    ).toBe(true);
  });

  it("定时计划开的是自动化页，不建空卡片", () => {
    itemById("add.automation").run(ctx);
    expect(openAutomationPanel).toHaveBeenCalledWith(null);
    expect(addNode).not.toHaveBeenCalled();
  });

  it("画布上没有终端时活动卡片禁用", () => {
    const item = itemById("add.agentActivity");
    expect(item.disabledReason?.(ctx)).toBe("add.noTerminal");
    state.document = {
      nodes: [
        {
          id: "n1",
          type: "terminal",
          title: "shell",
          position: { x: 900, y: 900 },
          size: { width: 240, height: 200 },
        },
      ],
    };
    expect(item.disabledReason?.(ctx)).toBeNull();
    item.run(ctx);
    expect(addNode).toHaveBeenCalledWith("agentActivity", {
      position: centered,
      title: "shell",
      data: { kind: "agentActivity", sourceNodeId: "n1" },
    });
  });

  it("画布动作三项只发命令，不碰 store", () => {
    for (const id of ["canvas.selectAll", "canvas.fitView", "canvas.tidy"]) {
      itemById(id).run(ctx);
    }
    expect(runCanvasCommand.mock.calls.map(([id]) => id)).toEqual([
      "canvas.selectAll",
      "canvas.fitView",
      "canvas.tidy",
    ]);
    expect(addNode).not.toHaveBeenCalled();
  });

  it("只有真的绑了键的项才带 `shortcut`", () => {
    const shortcuts = Object.fromEntries(
      buildAddMenu([claude], t).map((item) => [item.id, item.shortcut ?? null]),
    );
    expect(shortcuts["add.terminal"]).toBe("canvas.newTerminal");
    expect(shortcuts["canvas.tidy"]).toBe("canvas.tidy");
    expect(shortcuts["add.text"]).toBeNull();
    expect(shortcuts["add.frame"]).toBeNull();
  });
});

/** 目录 Agent（契约 §145）：内置在前，分隔线，目录家与 ACP 自定义在后，超出收进「更多」。 */
describe("buildAddMenu：目录 Agent 的分组与「更多」", () => {
  const catalog = (name: string): AgentInfo => ({
    ...claude,
    id: `acp:${name}` as AgentInfo["id"],
    label: name.toUpperCase(),
    capabilities: [],
    kind: "catalog",
    stage: "verified",
    resolvedPath: `/bin/${name}`,
  });
  const acpCustom: AgentInfo = {
    ...claude,
    id: "custom:mine" as AgentInfo["id"],
    label: "Mine",
    capabilities: [],
    kind: "custom",
  };
  const builtins = (count: number): AgentInfo[] =>
    Array.from({ length: count }, (_, index) => ({
      ...claude,
      id: `b${index}` as AgentInfo["id"],
      label: `B${index}`,
    }));
  const agentIds = (list: AgentInfo[], collapse = true) =>
    buildAddMenu(list, t, [], false, collapse)
      .filter((item) => item.group === "agent")
      .map((item) => item.id);

  beforeEach(() => {
    useAgentMoreStore.getState().close();
    addNode.mockClear();
  });

  it("目录为空：和以前一样，没有分隔线也没有「更多」", () => {
    const menu = buildAddMenu([claude], t, [], false, true);
    expect(menu.some((item) => item.divider)).toBe(false);
    expect(menu.some((item) => item.id === "add.agent.more")).toBe(false);
    expect(agentIds([claude])).toEqual(["add.agent.claude"]);
  });

  it("内置在前；目录家与 ACP 自定义在后，在它们之前画一条分隔线", () => {
    const list = [catalog("a"), claude, acpCustom];
    const items = buildAddMenu(list, t, [], false, true).filter(
      (item) => item.group === "agent",
    );
    expect(items.map((item) => item.id)).toEqual([
      "add.agent.claude",
      "add.agent.acp:a",
      "add.agent.custom:mine",
    ]);
    expect(items.map((item) => Boolean(item.divider))).toEqual([
      false,
      true,
      false,
    ]);
  });

  it("没有内置家时目录家不带分隔线", () => {
    const items = buildAddMenu([catalog("a")], t, [], false, true).filter(
      (item) => item.group === "agent",
    );
    expect(items.some((item) => item.divider)).toBe(false);
  });

  it("总数不超过上限：全列，没有「更多」", () => {
    const list = [...builtins(3), ...["a", "b", "c", "d", "e"].map(catalog)];
    expect(list).toHaveLength(AGENT_MENU_LIMIT);
    expect(agentIds(list)).not.toContain("add.agent.more");
    expect(agentIds(list)).toHaveLength(AGENT_MENU_LIMIT);
  });

  it("超过上限：目录家只留放得下的，末尾一项「更多」；命令面板不收拢", () => {
    const list = [
      ...builtins(3),
      ...["a", "b", "c", "d", "e", "f"].map(catalog),
    ];
    const ids = agentIds(list);
    expect(ids).toHaveLength(AGENT_MENU_LIMIT);
    expect(ids.at(-1)).toBe("add.agent.more");
    expect(ids).toContain("add.agent.acp:d");
    expect(ids).not.toContain("add.agent.acp:e");
    // 命令面板自己能搜，不需要「更多」。
    const palette = agentIds(list, false);
    expect(palette).not.toContain("add.agent.more");
    expect(palette).toHaveLength(9);
  });

  it("splitAgentMenu：内置家占满时目录家全进「更多」", () => {
    const split = splitAgentMenu([...builtins(9), catalog("a")]);
    expect(split.shown).toHaveLength(0);
    expect(split.more.map((agent) => agent.id)).toEqual(["acp:a"]);
  });

  it("「更多」打开面板并带着落点与收起的那几家", () => {
    const list = [
      ...builtins(3),
      ...["a", "b", "c", "d", "e", "f"].map(catalog),
    ];
    const more = buildAddMenu(list, t, [], false, true).find(
      (item) => item.id === "add.agent.more",
    )!;
    more.run({ ...ctx, agents: list });
    const store = useAgentMoreStore.getState();
    expect(store.open).toBe(true);
    expect(store.agents.map((agent) => agent.id)).toEqual(["acp:e", "acp:f"]);
    expect(store.context?.position).toEqual(position);
  });

  it("选目录家建会话视图的节点，且不因默认权限模式被拦", () => {
    const item = buildAddMenu([catalog("a")], t, [], false, true).find(
      (entry) => entry.id === "add.agent.acp:a",
    )!;
    item.run({ ...ctx, agents: [catalog("a")] });
    expect(
      (addNode.mock.calls.at(-1) as unknown[] | undefined)?.[1],
    ).toMatchObject({
      data: { agent: { id: "acp:a", driver: "acp" } },
    });
  });
});
