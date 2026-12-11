import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

import { usePreferencesStore } from "@/app/preferences-store";

const runtime = vi.hoisted(() => ({
  data: undefined as { host?: { allowExecute?: boolean } } | undefined,
  mutate: vi.fn(),
  pending: false,
}));
vi.mock("../../use-runtime-settings", () => ({
  useRuntimeSettings: () => ({
    settings: { data: runtime.data },
    save: { mutate: runtime.mutate, isPending: runtime.pending },
  }),
}));
vi.mock("../../local-source", () => ({ LocalSourceBadge: () => null }));

import { HostExecuteRow } from "./HostAccess";

beforeEach(() => {
  usePreferencesStore.setState({ locale: "en" });
  runtime.data = { host: {} };
  runtime.pending = false;
});
afterEach(() => {
  cleanup();
  runtime.mutate.mockReset();
});

const NAME = "Allow my other computers to run agents here";

describe("被控端开关 host.allowExecute", () => {
  it("缺省关；打开写入 host.allowExecute", () => {
    render(<HostExecuteRow />);
    const toggle = screen.getByRole("switch", { name: NAME });
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(toggle);
    expect(runtime.mutate).toHaveBeenCalledWith({
      host: { allowExecute: true },
    });
  });

  it("开着时读出为开，关掉写 false", () => {
    runtime.data = { host: { allowExecute: true } };
    render(<HostExecuteRow />);
    const toggle = screen.getByRole("switch", { name: NAME });
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(toggle);
    expect(runtime.mutate).toHaveBeenCalledWith({
      host: { allowExecute: false },
    });
  });

  it("设置还没读到或正在保存时不可点；中文文案同步", () => {
    runtime.data = undefined;
    render(<HostExecuteRow />);
    expect(
      (screen.getByRole("switch", { name: NAME }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    cleanup();
    usePreferencesStore.setState({ locale: "zh-CN" });
    runtime.data = { host: {} };
    runtime.pending = true;
    render(<HostExecuteRow />);
    expect(
      (
        screen.getByRole("switch", {
          name: "允许我的其他电脑在这里运行 Agent",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
  });
});
