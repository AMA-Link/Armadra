import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const api = vi.hoisted(() => ({
  hostCheckout: vi.fn(),
  registerHostCheckout: vi.fn(),
  removeHostCheckout: vi.fn(),
  hostReadiness: vi.fn(),
}));
vi.mock("@/api/client", async (original) => ({
  ...(await original<typeof import("@/api/client")>()),
  localRuntimeApi: api,
}));

import { installDomPolyfills, TestProviders } from "@/app/test-harness";
import { RuntimeRequestError } from "@/api/request";
import { CheckoutDialog } from "./CheckoutDialog";
import {
  askCheckout,
  openCheckoutDialog,
  useCheckoutDialogStore,
} from "./checkout-store";
import type { Machine } from "./machines";

const machine: Machine = {
  hostId: `p-${"a".repeat(32)}`,
  name: "办公室 PC",
  kind: "paired",
  platform: "win32",
  status: "online",
};
const checkout = {
  workspaceId: "w1",
  hostId: machine.hostId,
  rootPath: "C:\\src\\proj",
  repoKey: "github.com/acme/proj",
  updatedAtMs: 1,
};
const ready = {
  ok: true as const,
  ref: { branch: "main", commit: "abc123", pushed: true },
  fetchNeeded: false,
};

function mount() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <TestProviders>
        <CheckoutDialog />
      </TestProviders>
    </QueryClientProvider>,
  );
}

beforeAll(installDomPolyfills);
beforeEach(() => {
  for (const fn of Object.values(api)) fn.mockReset();
});
afterEach(() => {
  cleanup();
  useCheckoutDialogStore.setState({ request: null });
});

describe("检出目录对话框", () => {
  it("没登记：输入路径登记，登记后显示就绪", async () => {
    api.hostCheckout.mockResolvedValueOnce(null).mockResolvedValue(checkout);
    api.registerHostCheckout.mockResolvedValue(checkout);
    api.hostReadiness.mockResolvedValue(ready);
    mount();
    act(() => openCheckoutDialog({ machine, workspaceId: "w1" }));
    const input = await screen.findByLabelText("目录路径");
    expect((input as HTMLInputElement).placeholder).toBe("C:\\src\\project");
    fireEvent.change(input, { target: { value: " C:\\src\\proj " } });
    fireEvent.click(screen.getByRole("button", { name: "登记" }));
    await waitFor(() =>
      expect(api.registerHostCheckout).toHaveBeenCalledWith(
        machine.hostId,
        "w1",
        "C:\\src\\proj",
      ),
    );
    expect(await screen.findByText("C:\\src\\proj")).toBeTruthy();
    expect(await screen.findByText("就绪")).toBeTruthy();
  });

  it("登记被拒：显示按码换过的文案，不露码", async () => {
    api.hostCheckout.mockResolvedValue(null);
    api.registerHostCheckout.mockRejectedValue(
      new RuntimeRequestError(409, "raw core text", "repo_mismatch"),
    );
    mount();
    act(() => openCheckoutDialog({ machine, workspaceId: "w1" }));
    fireEvent.change(await screen.findByLabelText("目录路径"), {
      target: { value: "D:\\other" },
    });
    fireEvent.click(screen.getByRole("button", { name: "登记" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe("这个目录不是同一个仓库");
    expect(document.body.textContent).not.toContain("repo_mismatch");
  });

  it("已登记：需要拉取是注意态，仍可确认", async () => {
    api.hostCheckout.mockResolvedValue(checkout);
    api.hostReadiness.mockResolvedValue({ ...ready, fetchNeeded: true });
    const resolve = vi.fn();
    mount();
    act(() => openCheckoutDialog({ machine, workspaceId: "w1", resolve }));
    expect(await screen.findByText("需要拉取")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "确定" }));
    expect(resolve).toHaveBeenCalledWith({ checkout, ref: ready.ref });
    expect(useCheckoutDialogStore.getState().request).toBeNull();
  });

  it("就绪被拒（未推送）：显示原因，从菜单来时不能确认", async () => {
    api.hostCheckout.mockResolvedValue(checkout);
    api.hostReadiness.mockRejectedValue(
      new RuntimeRequestError(409, "raw", "ref_not_pushed"),
    );
    mount();
    act(() =>
      openCheckoutDialog({ machine, workspaceId: "w1", resolve: vi.fn() }),
    );
    expect((await screen.findByRole("alert")).textContent).toBe(
      "当前提交还没有推送",
    );
    expect(
      (screen.getByRole("button", { name: "确定" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
  });

  it("核对中显示等待态", async () => {
    api.hostCheckout.mockResolvedValue(checkout);
    api.hostReadiness.mockReturnValue(new Promise(() => undefined));
    mount();
    act(() => openCheckoutDialog({ machine, workspaceId: "w1" }));
    expect(await screen.findByText("核对中")).toBeTruthy();
  });

  it("移除：调删除并回到输入", async () => {
    api.hostCheckout.mockResolvedValueOnce(checkout).mockResolvedValue(null);
    api.hostReadiness.mockResolvedValue(ready);
    api.removeHostCheckout.mockResolvedValue(true);
    mount();
    act(() => openCheckoutDialog({ machine, workspaceId: "w1" }));
    await screen.findByText("就绪");
    fireEvent.click(screen.getByRole("button", { name: "移除" }));
    await waitFor(() =>
      expect(api.removeHostCheckout).toHaveBeenCalledWith(machine.hostId, "w1"),
    );
    expect(await screen.findByLabelText("目录路径")).toBeTruthy();
  });

  it("取消：等待方收到 null", async () => {
    api.hostCheckout.mockResolvedValue(null);
    mount();
    const asked = askCheckout(machine, "w1");
    await screen.findByLabelText("目录路径");
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    await expect(asked).resolves.toBeNull();
  });
});
