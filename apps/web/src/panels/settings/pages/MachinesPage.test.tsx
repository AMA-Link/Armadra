import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

import { dispatchWorkspaceEvent } from "../../../api/events";

import { usePreferencesStore } from "@/app/preferences-store";
import { TooltipProvider } from "@/ui/tooltip";

const api = vi.hoisted(() => ({
  executionHosts: vi.fn(),
  validateExecutionHost: vi.fn(),
  exportExecutionHosts: vi.fn(),
  importExecutionHosts: vi.fn(),
  resyncExecutionHost: vi.fn(),
  scanSshHostKeys: vi.fn(),
  openRemoteWorkspace: vi.fn(),
  enablePairedHost: vi.fn(),
  setPairedHostEnabled: vi.fn(),
}));
const sourceList = vi.hoisted(() => ({ value: [] as unknown[] }));
vi.mock("../../../sources", async (original) => ({
  ...(await original<typeof import("../../../sources")>()),
  useSources: () => sourceList.value.map((descriptor) => ({ descriptor })),
}));
const openWorkspace = vi.hoisted(() => vi.fn());
const toasts = vi.hoisted(() => {
  const toast = Object.assign(vi.fn(), {
    success: vi.fn(),
    error: vi.fn(),
    warning: vi.fn(),
  });
  return toast;
});
const runtime = vi.hoisted(() => ({
  hosts: [] as unknown[],
  mutate: vi.fn(),
}));
const compact = vi.hoisted(() => ({ value: false }));
vi.mock("@/api/client", () => ({ localRuntimeApi: api }));
vi.mock("@/ui/toast", () => ({ toast: toasts }));
vi.mock("../../../app/workspace-actions", () => ({
  useOpenWorkspace: () => openWorkspace,
}));
vi.mock("@/platform/layout", async (original) => ({
  ...(await original<typeof import("@/platform/layout")>()),
  useCompactLayout: () => compact.value,
}));
vi.mock("../use-runtime-settings", () => ({
  useRuntimeSettings: () => ({
    settings: { data: { ssh: { hosts: runtime.hosts } } },
    save: { mutate: runtime.mutate, isPending: false },
  }),
}));

import { MachinesPage } from "./MachinesPage";

const boxSsh = { id: "build-box", name: "Build box", host: "build.example" };

beforeEach(() => {
  usePreferencesStore.setState({ locale: "en", settingsSubpage: null });
  runtime.hosts = [
    { ...boxSsh, user: "ci", port: 2222, worker: { path: "/opt/armadra" } },
  ];
  compact.value = false;
  sourceList.value = [];
  api.executionHosts.mockResolvedValue([]);
});
afterEach(() => {
  cleanup();
  for (const spy of Object.values(api)) spy.mockReset();
  for (const spy of [toasts, toasts.success, toasts.error, toasts.warning])
    spy.mockReset();
  runtime.mutate.mockReset();
  openWorkspace.mockReset();
});

function mount() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <TooltipProvider>
        <MachinesPage />
      </TooltipProvider>
    </QueryClientProvider>,
  );
}

/** 机器列表那次查询答完、页面重画之后。 */
async function loaded() {
  await waitFor(() => expect(api.executionHosts).toHaveBeenCalled());
  await act(async () => {
    await Promise.resolve();
  });
}

async function click(element: Element) {
  await act(async () => {
    fireEvent.click(element);
  });
}

describe("设置 → SSH", () => {
  it("页头有「添加主机」且没有副标题；表格卡：名称 · 地址 · Worker · 操作，不再查执行主机表", async () => {
    mount();
    const heading = await screen.findByTestId("settings-heading");
    expect(heading.tagName).toBe("H2");
    expect(
      heading.parentElement?.querySelectorAll("p, [data-slot=description]"),
    ).toHaveLength(0);
    expect(screen.getByRole("button", { name: "Add host" })).toBeTruthy();
    const table = await screen.findByRole("table");
    const row = within(table).getByText("Build box").closest("tr")!;
    expect(within(row).getByText("ci@build.example:2222")).toBeTruthy();
    expect(within(row).getByRole("button", { name: "Validate" })).toBeTruthy();
    expect(within(row).getByRole("button", { name: "Resync" })).toBeTruthy();
    expect(within(row).getByRole("button", { name: "Open" })).toBeTruthy();
    expect(
      within(table)
        .getAllByRole("columnheader")
        .map((cell) => cell.textContent),
    ).toEqual(["Name", "Address", "Worker", "Actions"]);
    expect(screen.queryByRole("button", { name: "Resync all" })).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Import / export" }),
    ).toBeNull();
  });

  it("打开远程项目：切到那块工作空间，并提示已打开（切换在对话框背后，看不见）", async () => {
    api.openRemoteWorkspace.mockResolvedValue({
      id: "ws-remote",
      name: "project",
    });
    mount();
    const table = await screen.findByRole("table");
    await click(within(table).getByRole("button", { name: "Open" }));
    const path = await screen.findByRole("textbox", {
      name: "Remote project path",
    });
    fireEvent.change(path, { target: { value: "/srv/project" } });
    await click(screen.getByRole("button", { name: "Open remote project" }));
    await waitFor(() =>
      expect(toasts.success).toHaveBeenCalledWith("Opened project"),
    );
    expect(api.openRemoteWorkspace).toHaveBeenCalledWith({
      name: "project",
      executionHostId: "build-box",
      rootPath: "/srv/project",
    });
    expect(openWorkspace).toHaveBeenCalledWith({
      id: "ws-remote",
      name: "project",
    });
  });

  it("没配 Worker 的主机不给「重新同步」", async () => {
    runtime.hosts = [boxSsh];
    mount();
    const table = await screen.findByRole("table");
    expect(within(table).queryByRole("button", { name: "Resync" })).toBeNull();
  });

  it("验证一步问完：结论落在 Worker 胶囊上，只有失败才弹提示", async () => {
    api.validateExecutionHost.mockResolvedValue({
      executionHostId: "build-box",
      reachable: true,
      workerOk: false,
      capabilities: [],
      reason: "noWorkerConfigured",
      detail: "",
    });
    mount();
    const status = (name: string) =>
      screen.findByText(name, { selector: "[data-slot=status-pill]" });
    expect(screen.queryByText("Reachable, no Worker")).toBeNull();
    await click(await screen.findByRole("button", { name: "Validate" }));
    expect((await status("Reachable, no Worker")).dataset.tone).toBe("paused");
    expect(toasts.error).not.toHaveBeenCalled();

    api.validateExecutionHost.mockResolvedValue({
      executionHostId: "build-box",
      reachable: false,
      workerOk: false,
      capabilities: [],
      reason: "unreachable",
      detail: "ssh: connect timed out",
    });
    await click(screen.getByRole("button", { name: "Validate" }));
    expect((await status("Unreachable")).dataset.tone).toBe("failed");
    await waitFor(() =>
      expect(toasts.error).toHaveBeenCalledWith("Unreachable", {
        description: "ssh: connect timed out",
      }),
    );

    api.validateExecutionHost.mockResolvedValue({
      executionHostId: "build-box",
      reachable: true,
      workerOk: true,
      platform: "linux",
      architecture: "aarch64",
      runtimeVersion: "0.1.0",
      capabilities: [],
      detail: "",
    });
    await click(screen.getByRole("button", { name: "Validate" }));
    expect((await status("Worker 0.1.0 · linux/aarch64")).dataset.tone).toBe(
      "done",
    );
    expect(toasts.success).not.toHaveBeenCalled();
  });

  it("表里「重新同步」直接重连 Worker", async () => {
    api.resyncExecutionHost.mockResolvedValue({
      executionHostId: "build-box",
      name: "Build box",
    });
    mount();
    await click(await screen.findByRole("button", { name: "Resync" }));
    expect(api.resyncExecutionHost).toHaveBeenCalledWith("build-box");
    await waitFor(() =>
      expect(toasts.success).toHaveBeenCalledWith("Resynced Build box"),
    );
  });

  it("点名称进子页：连接参数、在那台机器上打开项目、主机密钥；Worker 填过时「高级」展开", async () => {
    mount();
    await click(await screen.findByRole("button", { name: "Build box" }));
    expect(usePreferencesStore.getState().settingsSubpage).toBe(
      "ssh:build-box",
    );
    expect((screen.getByLabelText("Host") as HTMLInputElement).value).toBe(
      "build.example",
    );
    expect(
      (screen.getByLabelText("Worker path") as HTMLInputElement).value,
    ).toBe("/opt/armadra");
    expect(screen.getByLabelText("Remote project path")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Host key" })).toBeTruthy();
    expect(screen.queryByText("Health history")).toBeNull();
    api.resyncExecutionHost.mockResolvedValue({
      executionHostId: "build-box",
      name: "Build box",
    });
    await click(screen.getByRole("button", { name: "Resync" }));
    await waitFor(() =>
      expect(toasts.success).toHaveBeenCalledWith("Resynced Build box"),
    );
  });

  it("新建主机：五项平铺，额外参数与 Worker 收在「高级」里，保存带上已有主机", async () => {
    runtime.hosts = [boxSsh];
    mount();
    await click(await screen.findByRole("button", { name: "Add host" }));
    expect(screen.getByTestId("settings-heading").textContent).toBe("Add host");
    expect(screen.getByLabelText("Name")).toBeTruthy();
    expect(screen.getByLabelText("Key")).toBeTruthy();
    expect(screen.queryByLabelText("Worker path")).toBeNull();
    expect(screen.queryByRole("button", { name: "Resync" })).toBeNull();
    await click(screen.getByRole("button", { name: "Advanced" }));
    expect(screen.getByLabelText("Worker path")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Name"), {
      target: { value: "Far" },
    });
    fireEvent.change(screen.getByLabelText("Host"), {
      target: { value: "far.example" },
    });
    await click(screen.getByRole("button", { name: "Save" }));
    const saved = runtime.mutate.mock.calls[0]![0] as {
      ssh: { hosts: Array<{ name: string; host: string }> };
    };
    expect(saved.ssh.hosts.map((host) => host.host)).toEqual([
      "build.example",
      "far.example",
    ]);
  });

  it("没有主机：卡内一句空态，页头仍有「添加主机」", async () => {
    runtime.hosts = [];
    mount();
    expect(await screen.findByText("No hosts yet")).toBeTruthy();
    expect(screen.queryByRole("table")).toBeNull();
    expect(screen.getAllByRole("button", { name: "Add host" })).toHaveLength(1);
  });

  it("窄屏：一台一张条目，不画表格", async () => {
    compact.value = true;
    mount();
    expect(await screen.findByText("Build box")).toBeTruthy();
    expect(screen.queryByRole("table")).toBeNull();
    expect(screen.getByText("ci@build.example:2222")).toBeTruthy();
  });
});

/* ----------------------------- 我的其他电脑（W7a） ---------------------------- */

const PAIRED = "a".repeat(32);
const SHARED = "b".repeat(32);
const NEW = "c".repeat(32);
const descriptor = (sourceId: string, label: string, extra = {}) => ({
  sourceId,
  kind: "direct",
  label,
  baseUrl: "",
  relayOrigin: "",
  cloudIssuer: "",
  fingerprint: "",
  orderIndex: 1,
  ...extra,
});
const pairedRow = (extra = {}) => ({
  executionHostId: `p-${PAIRED}`,
  name: "Studio PC",
  kind: "paired",
  transport: "paired",
  sourceId: PAIRED,
  enabled: true,
  workerConfigured: true,
  workspaceCount: 0,
  ...extra,
});

describe("设置 → 机器：三组", () => {
  beforeEach(() => {
    sourceList.value = [
      descriptor("local", "This Mac", { kind: "local" }),
      descriptor(PAIRED, "Studio PC", { origin: "mine" }),
      descriptor(NEW, "Office Mac", { origin: "mine", kind: "relayed" }),
      descriptor(SHARED, "Friend PC", { origin: "shared" }),
    ];
  });

  it("三组按序：这台电脑 / SSH 主机 / 我的其他电脑；只列我自己的配对电脑", async () => {
    api.executionHosts.mockResolvedValue([pairedRow()]);
    mount();
    const titles = await screen.findAllByRole("heading", { level: 3 });
    expect(titles.map((node) => node.textContent)).toEqual([
      "This computer",
      "My other computers",
    ]);
    expect(screen.getByText("SSH hosts")).toBeTruthy();
    expect(screen.getByText("Studio PC")).toBeTruthy();
    expect(screen.getByText("Office Mac")).toBeTruthy();
    expect(screen.queryByText("Friend PC")).toBeNull();
    expect(screen.queryByText("This Mac")).toBeNull();
  });

  it("状态点：开着的按在线、离线、待升级；没开的没有状态", async () => {
    sourceList.value = [
      descriptor(PAIRED, "Studio PC", { origin: "mine" }),
      descriptor(NEW, "Office Mac", { origin: "mine" }),
      descriptor("d".repeat(32), "Old box", { origin: "mine" }),
      descriptor("e".repeat(32), "Idle box", { origin: "mine" }),
    ];
    api.executionHosts.mockResolvedValue([
      pairedRow({ online: true, worker: workerOf({ connected: true }) }),
      pairedRow({
        executionHostId: `p-${NEW}`,
        sourceId: NEW,
        name: "Office Mac",
        online: false,
      }),
      pairedRow({
        executionHostId: `p-${"d".repeat(32)}`,
        sourceId: "d".repeat(32),
        name: "Old box",
        worker: workerOf({ outdated: true }),
      }),
      pairedRow({
        executionHostId: `p-${"e".repeat(32)}`,
        sourceId: "e".repeat(32),
        name: "Idle box",
        enabled: false,
      }),
    ]);
    mount();
    await loaded();
    const pills = await screen.findAllByText(
      /^(Online|Offline|Needs upgrade)$/,
      { selector: "[data-slot=status-pill]" },
    );
    expect(pills.map((pill) => [pill.textContent, pill.dataset.tone])).toEqual([
      // 本机行永远在线。
      ["Online", "done"],
      ["Online", "done"],
      ["Offline", "paused"],
      ["Needs upgrade", "attention"],
    ]);
  });

  it("开关：没登记过的先登记并打开，已开的关掉，被拒时弹出原因", async () => {
    api.executionHosts.mockResolvedValue([pairedRow()]);
    api.enablePairedHost.mockResolvedValue(pairedRow({ sourceId: NEW }));
    api.setPairedHostEnabled.mockResolvedValue(pairedRow({ enabled: false }));
    mount();
    // 源表先画出各行，执行主机表晚一步才到；先等 Studio PC 的开关随登记状态变为开，再动手。
    await loaded();
    const studioSwitch = () =>
      screen.getByRole("switch", { name: "Use as execution host: Studio PC" });
    await waitFor(() =>
      expect(studioSwitch().getAttribute("aria-checked")).toBe("true"),
    );
    const fresh = await screen.findByRole("switch", {
      name: "Use as execution host: Office Mac",
    });
    expect(fresh.getAttribute("aria-checked")).toBe("false");
    await click(fresh);
    expect(api.enablePairedHost).toHaveBeenCalledWith(NEW);

    await click(studioSwitch());
    expect(api.setPairedHostEnabled).toHaveBeenCalledWith(`p-${PAIRED}`, false);

    api.setPairedHostEnabled.mockRejectedValue(
      new Error("workspaces still run here"),
    );
    await click(studioSwitch());
    await waitFor(() =>
      expect(toasts.error).toHaveBeenCalledWith(
        "Could not change the execution host",
        { description: "workspaces still run here" },
      ),
    );
  });

  it("连接起落（host.status）时重读机器列表", async () => {
    api.executionHosts.mockResolvedValue([pairedRow()]);
    mount();
    await screen.findByText("Studio PC");
    const before = api.executionHosts.mock.calls.length;
    await act(async () => {
      dispatchWorkspaceEvent({
        type: "host.status",
        hostId: `p-${PAIRED}`,
        online: true,
        outdated: false,
      } as never);
    });
    await waitFor(() =>
      expect(api.executionHosts.mock.calls.length).toBeGreaterThan(before),
    );
  });

  it("没有其他电脑：第三组一句空态", async () => {
    sourceList.value = [];
    mount();
    expect(await screen.findByText("No other computers")).toBeTruthy();
  });
});

function workerOf(extra = {}) {
  return {
    version: "0.27.0",
    capabilities: [],
    outdated: false,
    connected: false,
    checkedAt: "2026-12-11T10:00:00.000Z",
    ...extra,
  };
}

describe("设置 → 机器：子页", () => {
  beforeEach(() => {
    sourceList.value = [descriptor(PAIRED, "Studio PC", { origin: "mine" })];
    usePreferencesStore.setState({
      locale: "en",
      settingsSubpage: `machine:p-${PAIRED}`,
    });
  });

  it("点名称进子页，页名是那台电脑的名字", async () => {
    usePreferencesStore.setState({ settingsSubpage: null });
    api.executionHosts.mockResolvedValue([pairedRow()]);
    mount();
    await click(await screen.findByRole("button", { name: "Studio PC" }));
    expect(usePreferencesStore.getState().settingsSubpage).toBe(
      `machine:p-${PAIRED}`,
    );
    expect((await screen.findByTestId("settings-heading")).textContent).toBe(
      "Studio PC",
    );
  });

  it("平台与版本、状态，最近健康记录新的在上", async () => {
    api.executionHosts.mockResolvedValue([
      pairedRow({
        platform: "win32",
        architecture: "x64",
        online: true,
        worker: workerOf({ connected: true }),
        health: [
          {
            at: "2026-12-11T10:00:00.000Z",
            event: "handshake",
            ok: true,
            version: "0.27.0",
          },
          {
            at: "2026-12-11T10:05:00.000Z",
            event: "disconnected",
            ok: false,
          },
          {
            at: "2026-12-11T10:06:00.000Z",
            event: "failed",
            ok: false,
            code: "host_outdated",
          },
        ],
      }),
    ]);
    mount();
    expect(await screen.findByText("Windows · x64")).toBeTruthy();
    expect(screen.getAllByText("0.27.0")).toHaveLength(2);
    expect(
      screen.getByText("Online", { selector: "[data-slot=status-pill]" }),
    ).toBeTruthy();
    const table = screen.getByRole("table");
    const rows = within(table).getAllByRole("row").slice(1);
    expect(
      rows.map((row) => (row as HTMLTableRowElement).cells[1]!.textContent),
    ).toEqual(["Failed", "Disconnected", "Handshake"]);
    // 已知原因译成文案，没有原因的失败是「—」，不露原始码。
    expect(within(rows[0]!).getByText("Needs upgrade")).toBeTruthy();
    expect(within(rows[1]!).getByText("—")).toBeTruthy();
    expect(screen.queryByText("host_outdated")).toBeNull();
    expect(within(rows[2]!).getByText("0.27.0")).toBeTruthy();
  });

  it("没有记录是空态；待升级带提示；离线、没开各自的状态", async () => {
    api.executionHosts.mockResolvedValue([
      pairedRow({ worker: workerOf({ outdated: true }) }),
    ]);
    mount();
    await loaded();
    expect(await screen.findByText("No records yet")).toBeTruthy();
    expect(screen.queryByRole("table")).toBeNull();
    expect(
      screen.getByText("Needs upgrade", {
        selector: "[data-slot=status-pill]",
      }),
    ).toBeTruthy();
  });

  it("离线", async () => {
    api.executionHosts.mockResolvedValue([pairedRow({ online: false })]);
    mount();
    expect(
      await screen.findByText("Offline", {
        selector: "[data-slot=status-pill]",
      }),
    ).toBeTruthy();
  });

  it("没开：没有状态也没有「重新同步」，开关可打开", async () => {
    api.executionHosts.mockResolvedValue([pairedRow({ enabled: false })]);
    api.setPairedHostEnabled.mockResolvedValue(pairedRow());
    mount();
    await loaded();
    const toggle = await screen.findByRole("switch", {
      name: "Use as execution host: Studio PC",
    });
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(screen.queryByRole("button", { name: "Resync" })).toBeNull();
    expect(document.querySelector("[data-slot=status-pill]")).toBeNull();
    await click(toggle);
    expect(api.setPairedHostEnabled).toHaveBeenCalledWith(`p-${PAIRED}`, true);
  });

  it("开着时「重新同步」重连那台电脑", async () => {
    api.executionHosts.mockResolvedValue([pairedRow()]);
    api.resyncExecutionHost.mockResolvedValue(pairedRow());
    mount();
    await click(await screen.findByRole("button", { name: "Resync" }));
    expect(api.resyncExecutionHost).toHaveBeenCalledWith(`p-${PAIRED}`);
  });
});
