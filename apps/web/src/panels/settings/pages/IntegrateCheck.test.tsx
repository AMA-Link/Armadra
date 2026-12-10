import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

import { usePreferencesStore } from "@/app/preferences-store";

const store = vi.hoisted(() => ({
  member: false,
  data: undefined as unknown,
  mutate: vi.fn(),
}));
vi.mock("@/app/use-access", () => ({
  useAccess: () => ({ member: store.member }),
}));
vi.mock("@/panels/settings/use-runtime-settings", () => ({
  useRuntimeSettings: () => ({
    settings: { data: store.data, isLoading: false },
    save: { mutate: store.mutate, isPending: false },
  }),
}));

import { checkError, IntegrateCheck } from "./IntegrateCheck";

function input() {
  return screen.getByRole("textbox", { name: "Check command" });
}

beforeEach(() => {
  usePreferencesStore.setState({ locale: "en" });
  store.member = false;
  store.data = { collab: { integrateChecks: { w1: "pnpm test", w2: "make" } } };
});
afterEach(() => {
  cleanup();
  store.mutate.mockReset();
});

describe("汇合检查命令设置", () => {
  it("显示当前工作区的命令，失焦时只发这一条", () => {
    render(<IntegrateCheck workspaceId="w1" />);
    expect((input() as HTMLInputElement).value).toBe("pnpm test");
    fireEvent.change(input(), { target: { value: "  pnpm lint " } });
    fireEvent.blur(input());
    expect(store.mutate).toHaveBeenCalledWith({
      collab: { integrateChecks: { w1: "pnpm lint" } },
    });
  });

  it("回车保存；没改不发请求", () => {
    render(<IntegrateCheck workspaceId="w1" />);
    fireEvent.change(input(), { target: { value: "pnpm build" } });
    fireEvent.keyDown(input(), { key: "Enter" });
    expect(store.mutate).toHaveBeenCalledTimes(1);
    fireEvent.change(input(), { target: { value: "pnpm test" } });
    fireEvent.blur(input());
    expect(store.mutate).toHaveBeenCalledTimes(1);
  });

  it("清空即删除这一条", () => {
    render(<IntegrateCheck workspaceId="w1" />);
    fireEvent.change(input(), { target: { value: "" } });
    fireEvent.blur(input());
    expect(store.mutate).toHaveBeenCalledWith({
      collab: { integrateChecks: { w1: null } },
    });
  });

  it("超过 300 个字符：标错、不保存", () => {
    render(<IntegrateCheck workspaceId="w1" />);
    fireEvent.change(input(), { target: { value: "x".repeat(301) } });
    fireEvent.blur(input());
    expect(input().getAttribute("aria-invalid")).toBe("true");
    expect(screen.getByText("At most 300 characters")).toBeTruthy();
    expect(store.mutate).not.toHaveBeenCalled();
  });

  it("成员不渲染整组", () => {
    store.member = true;
    const { container } = render(<IntegrateCheck workspaceId="w1" />);
    expect(container.textContent).toBe("");
  });

  it("校验口径：换行与控制字符、长度", () => {
    expect(checkError("a\nb")).toBe("integrateCheck.multiline");
    expect(checkError("x".repeat(300))).toBeNull();
    expect(checkError("x".repeat(301))).toBe("integrateCheck.tooLong");
  });
});
