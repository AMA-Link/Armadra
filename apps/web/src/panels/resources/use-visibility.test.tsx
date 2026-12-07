import { useRef, type RefObject } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";

import { useOnScreen, usePageVisible } from "./use-visibility";

type ObserverCallback = (
  entries: Partial<IntersectionObserverEntry>[],
  observer: IntersectionObserver,
) => void;

interface FakeObserverInstance {
  readonly callback: ObserverCallback;
  readonly observed: Element[];
  readonly unobserved: Element[];
  disconnected: boolean;
  emit(entries: Partial<IntersectionObserverEntry>[]): void;
}

function installFakeIntersectionObserver() {
  const instances: FakeObserverInstance[] = [];
  class FakeIntersectionObserver {
    readonly observed: Element[] = [];
    readonly unobserved: Element[] = [];
    disconnected = false;
    constructor(readonly callback: ObserverCallback) {
      instances.push(this);
    }
    observe(element: Element): void {
      this.observed.push(element);
    }
    unobserve(element: Element): void {
      this.unobserved.push(element);
    }
    disconnect(): void {
      this.disconnected = true;
    }
    emit(entries: Partial<IntersectionObserverEntry>[]): void {
      this.callback(entries, this as unknown as IntersectionObserver);
    }
  }
  const previous = globalThis.IntersectionObserver;
  vi.stubGlobal("IntersectionObserver", FakeIntersectionObserver);
  return {
    instances,
    restore: () => {
      vi.stubGlobal("IntersectionObserver", previous);
    },
  };
}

function OnScreenProbe({
  id,
  enabled = true,
  sharedRef,
}: {
  id: string;
  enabled?: boolean;
  sharedRef?: RefObject<HTMLDivElement | null>;
}) {
  const ownRef = useRef<HTMLDivElement | null>(null);
  const ref = sharedRef ?? ownRef;
  const visible = useOnScreen(ref, enabled);
  return (
    <div ref={ownRef} data-testid={id}>
      {String(visible)}
    </div>
  );
}

function PageVisibleProbe({ id }: { id: string }) {
  const visible = usePageVisible();
  return <span data-testid={id}>{String(visible)}</span>;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  Object.defineProperty(document, "hidden", {
    value: false,
    configurable: true,
  });
});

describe("useOnScreen：共享 IntersectionObserver 与引用计数", () => {
  it("多个组件共享同一个 IntersectionObserver，按元素路由并在最后一个卸载后 disconnect", () => {
    const fake = installFakeIntersectionObserver();
    const { rerender, unmount } = render(
      <>
        <OnScreenProbe key="a" id="a" />
        <OnScreenProbe key="b" id="b" />
      </>,
    );

    expect(fake.instances).toHaveLength(1);
    const observer = fake.instances[0]!;
    const elA = screen.getByTestId("a");
    const elB = screen.getByTestId("b");
    expect(observer.observed).toEqual([elA, elB]);
    expect(elA.textContent).toBe("true");
    expect(elB.textContent).toBe("true");

    // 仅元素 A 滚出视口：元素 B 保持可见。
    act(() => {
      observer.emit([{ target: elA, isIntersecting: false }]);
    });
    expect(elA.textContent).toBe("false");
    expect(elB.textContent).toBe("true");

    // 卸载 A 后仅 unobserve(A)，共享观察器仍然保持活跃。
    rerender(
      <>
        <OnScreenProbe key="b" id="b" />
      </>,
    );
    expect(observer.unobserved).toEqual([elA]);
    expect(observer.disconnected).toBe(false);

    // 卸载最后一个订阅者 B 后，unobserve(B) 并 disconnect。
    unmount();
    expect(observer.unobserved).toEqual([elA, elB]);
    expect(observer.disconnected).toBe(true);

    // 归零后再挂载，新建一个干净的观察器实例。
    render(<OnScreenProbe id="c" />);
    expect(fake.instances).toHaveLength(2);
    expect(fake.instances[1]!.disconnected).toBe(false);
  });

  it("多个订阅者观察同一个元素时只 observe 一次，全部卸载才 unobserve + disconnect", () => {
    const fake = installFakeIntersectionObserver();
    const host = document.createElement("div");
    document.body.appendChild(host);
    const sharedRef: RefObject<HTMLDivElement | null> = { current: host };

    try {
      const { rerender, unmount } = render(
        <>
          <OnScreenProbe id="s1" sharedRef={sharedRef} />
          <OnScreenProbe id="s2" sharedRef={sharedRef} />
        </>,
      );

      expect(fake.instances).toHaveLength(1);
      const observer = fake.instances[0]!;
      expect(observer.observed).toEqual([host]);

      act(() => {
        observer.emit([{ target: host, isIntersecting: false }]);
      });
      expect(screen.getByTestId("s1").textContent).toBe("false");
      expect(screen.getByTestId("s2").textContent).toBe("false");

      rerender(<OnScreenProbe id="s2" sharedRef={sharedRef} />);
      expect(observer.unobserved).toEqual([]);
      expect(observer.disconnected).toBe(false);

      unmount();
      expect(observer.unobserved).toEqual([host]);
      expect(observer.disconnected).toBe(true);
    } finally {
      host.remove();
    }
  });

  it("enabled 为 false 时不挂观察器且返回 true；切回 false 时清理并复位读数", () => {
    const fake = installFakeIntersectionObserver();
    const { rerender } = render(<OnScreenProbe id="a" enabled={false} />);
    expect(fake.instances).toHaveLength(0);
    expect(screen.getByTestId("a").textContent).toBe("true");

    rerender(<OnScreenProbe id="a" enabled />);
    expect(fake.instances).toHaveLength(1);
    const observer = fake.instances[0]!;
    act(() => {
      observer.emit([
        { target: screen.getByTestId("a"), isIntersecting: false },
      ]);
    });
    expect(screen.getByTestId("a").textContent).toBe("false");

    rerender(<OnScreenProbe id="a" enabled={false} />);
    expect(observer.disconnected).toBe(true);
    expect(screen.getByTestId("a").textContent).toBe("true");
  });

  it("缺少 target 的 entry 会广播给所有观察中的订阅者；缺少 unobserve 时回退独立观察器", () => {
    const fake = installFakeIntersectionObserver();
    const first = render(<OnScreenProbe id="a" />);
    act(() => {
      fake.instances[0]!.emit([{ isIntersecting: false }]);
    });
    expect(screen.getByTestId("a").textContent).toBe("false");
    first.unmount();

    const perInstanceDisconnect = vi.fn();
    class LegacyObserver {
      constructor(readonly callback: ObserverCallback) {}
      observe(element: Element): void {
        this.callback(
          [{ target: element, isIntersecting: false }],
          this as unknown as IntersectionObserver,
        );
      }
      disconnect(): void {
        perInstanceDisconnect();
      }
    }
    vi.stubGlobal("IntersectionObserver", LegacyObserver);
    const second = render(<OnScreenProbe id="legacy" />);
    expect(screen.getByTestId("legacy").textContent).toBe("false");
    second.unmount();
    expect(perInstanceDisconnect).toHaveBeenCalledTimes(1);
  });
});

describe("usePageVisible：共享 visibilitychange 监听与引用计数", () => {
  it("多订阅者仅注册一次 visibilitychange，最后一个卸载后移除监听", () => {
    const addSpy = vi.spyOn(document, "addEventListener");
    const removeSpy = vi.spyOn(document, "removeEventListener");

    const { rerender, unmount } = render(
      <>
        <PageVisibleProbe id="p1" />
        <PageVisibleProbe id="p2" />
      </>,
    );

    const visibilityAdds = () =>
      addSpy.mock.calls.filter(([type]) => type === "visibilitychange").length;
    const visibilityRemoves = () =>
      removeSpy.mock.calls.filter(([type]) => type === "visibilitychange")
        .length;

    expect(visibilityAdds()).toBe(1);
    expect(visibilityRemoves()).toBe(0);
    expect(screen.getByTestId("p1").textContent).toBe("true");
    expect(screen.getByTestId("p2").textContent).toBe("true");

    Object.defineProperty(document, "hidden", {
      value: true,
      configurable: true,
    });
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(screen.getByTestId("p1").textContent).toBe("false");
    expect(screen.getByTestId("p2").textContent).toBe("false");

    // 卸载第一个订阅者：监听仍保持挂载。
    rerender(<PageVisibleProbe id="p2" />);
    expect(visibilityRemoves()).toBe(0);

    Object.defineProperty(document, "hidden", {
      value: false,
      configurable: true,
    });
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(screen.getByTestId("p2").textContent).toBe("true");

    // 最后一个订阅者卸载：移除监听。
    unmount();
    expect(visibilityRemoves()).toBe(1);
  });
});
