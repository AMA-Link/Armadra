import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";

import { secondClockSubscriberCount, useSecondClock } from "./second-clock";

function ClockProbe({
  id,
  active,
  fixed,
}: {
  id: string;
  active: boolean;
  fixed?: number;
}) {
  const now = useSecondClock(active, fixed);
  return <span data-testid={id}>{now}</span>;
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  Object.defineProperty(document, "hidden", {
    value: false,
    configurable: true,
  });
});

describe("useSecondClock", () => {
  it("多订阅者共用单个 1s 定时器，卸载清零后停止计时", () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");

    const { unmount } = render(
      <>
        <ClockProbe id="a" active />
        <ClockProbe id="b" active />
      </>,
    );
    expect(secondClockSubscriberCount()).toBe(2);
    expect(setIntervalSpy).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("a").textContent).toBe("10000");
    expect(screen.getByTestId("b").textContent).toBe("10000");

    act(() => {
      vi.advanceTimersByTime(3_000);
    });
    expect(screen.getByTestId("a").textContent).toBe("13000");
    expect(screen.getByTestId("b").textContent).toBe("13000");

    unmount();
    expect(secondClockSubscriberCount()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("页面隐藏时暂停，切回前台立刻刷新并恢复", () => {
    vi.useFakeTimers();
    vi.setSystemTime(20_000);
    render(<ClockProbe id="a" active />);
    expect(screen.getByTestId("a").textContent).toBe("20000");

    Object.defineProperty(document, "hidden", {
      value: true,
      configurable: true,
    });
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(vi.getTimerCount()).toBe(0);

    act(() => {
      vi.advanceTimersByTime(5_000);
    });
    // 隐藏期间不触发重渲。
    expect(screen.getByTestId("a").textContent).toBe("20000");

    Object.defineProperty(document, "hidden", {
      value: false,
      configurable: true,
    });
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    // 切回前台立即同步到最新时间并恢复定时器。
    expect(screen.getByTestId("a").textContent).toBe("25000");
    expect(vi.getTimerCount()).toBe(1);
  });

  it("非活跃或传入 fixed 时不订阅共享定时器", () => {
    vi.useFakeTimers();
    vi.setSystemTime(30_000);
    render(
      <>
        <ClockProbe id="inactive" active={false} />
        <ClockProbe id="fixed" active fixed={12_345} />
      </>,
    );
    expect(secondClockSubscriberCount()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    expect(screen.getByTestId("fixed").textContent).toBe("12345");
  });
});
