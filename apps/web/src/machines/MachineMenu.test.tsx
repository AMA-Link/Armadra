import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type { AgentInfo, Workspace } from "@armadra/shared";

const add = vi.hoisted(() => ({
  createAgentNode: vi.fn(),
  createMachineTerminal: vi.fn(),
}));
vi.mock("@/canvas/menus/add-menu", async (original) => ({
  ...(await original<typeof import("@/canvas/menus/add-menu")>()),
  ...add,
}));
const launch = vi.hoisted(() => ({ resolveMachineLaunch: vi.fn() }));
vi.mock("./launch", () => launch);

import { installDomPolyfills, TestProviders } from "@/app/test-harness";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from "@/ui/dropdown-menu";
import { MachineMenu } from "./MachineMenu";
import { useCheckoutDialogStore } from "./checkout-store";
import type { Machine } from "./machines";

const online: Machine = {
  hostId: `p-${"a".repeat(32)}`,
  name: "办公室 PC",
  kind: "paired",
  platform: "win32",
  status: "online",
};
const offline: Machine = {
  ...online,
  hostId: `p-${"b".repeat(32)}`,
  name: "笔记本",
  status: "offline",
};
const claude = {
  id: "claude",
  label: "Claude Code",
  kind: "builtin",
} as AgentInfo;
const ctx = {
  addNode: vi.fn(),
  position: { x: 0, y: 0 },
  workspace: { id: "w1", rootPath: "/r" } as Workspace,
  agents: [claude],
};

function mount() {
  return render(
    <TestProviders>
      <DropdownMenu open>
        <DropdownMenuTrigger>open</DropdownMenuTrigger>
        <DropdownMenuContent>
          <MachineMenu ctx={ctx} machines={[online, offline]} kind="dropdown" />
        </DropdownMenuContent>
      </DropdownMenu>
    </TestProviders>,
  );
}

beforeAll(installDomPolyfills);
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  useCheckoutDialogStore.setState({ request: null });
});

async function openSub(name: string) {
  const trigger = (await screen.findByText(name)).closest(
    '[data-slot="machine-menu"]',
  )!;
  fireEvent.keyDown(trigger, { key: "ArrowRight" });
}

describe("新建菜单里的机器选择", () => {
  it("每台机器一个「在 <机器> 上」，离线的不能选", async () => {
    mount();
    const first = (await screen.findByText("在 办公室 PC 上")).closest(
      '[data-slot="machine-menu"]',
    );
    const second = (await screen.findByText("在 笔记本 上")).closest(
      '[data-slot="machine-menu"]',
    );
    expect(first?.getAttribute("data-disabled")).toBeNull();
    expect(second?.hasAttribute("data-disabled")).toBe(true);
  });

  it("选 Agent：先定目录，再带着机器与目录新建", async () => {
    const result = { cwd: "C:\\src\\proj", host: { hostId: online.hostId } };
    launch.resolveMachineLaunch.mockResolvedValue(result);
    mount();
    await openSub("在 办公室 PC 上");
    fireEvent.click(await screen.findByText("Claude Code"));
    await waitFor(() =>
      expect(add.createAgentNode).toHaveBeenCalledWith(
        ctx,
        claude,
        expect.any(Function),
        undefined,
        result,
      ),
    );
    expect(launch.resolveMachineLaunch).toHaveBeenCalledWith(
      ctx.workspace,
      online,
      expect.any(Function),
    );
  });

  it("选终端：新建带机器的终端", async () => {
    const result = { cwd: "C:\\src\\proj", host: { hostId: online.hostId } };
    launch.resolveMachineLaunch.mockResolvedValue(result);
    mount();
    await openSub("在 办公室 PC 上");
    fireEvent.click(await screen.findByText("新建终端"));
    await waitFor(() =>
      expect(add.createMachineTerminal).toHaveBeenCalledWith(ctx, result),
    );
  });

  it("用户放弃目录：什么也不建", async () => {
    launch.resolveMachineLaunch.mockResolvedValue(null);
    mount();
    await openSub("在 办公室 PC 上");
    fireEvent.click(await screen.findByText("Claude Code"));
    await waitFor(() => expect(launch.resolveMachineLaunch).toHaveBeenCalled());
    expect(add.createAgentNode).not.toHaveBeenCalled();
  });

  it("「目录」项直接打开检出对话框", async () => {
    mount();
    await openSub("在 办公室 PC 上");
    fireEvent.click(await screen.findByText("检出目录…"));
    expect(useCheckoutDialogStore.getState().request).toMatchObject({
      machine: online,
      workspaceId: "w1",
    });
  });
});
