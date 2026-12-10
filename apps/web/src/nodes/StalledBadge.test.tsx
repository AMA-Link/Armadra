import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";

import { TestProviders } from "@/app/test-harness";
import { usePreferencesStore } from "@/app/preferences-store";
import { useAgentStatusStore } from "@/agent/status-store";
import type { MirroredStatus } from "@/agent/status-store";
import { scoped } from "../sources/scope";
import { StalledBadge } from "./StalledBadge";

const NODE = "00000000-0000-4000-8000-000000000001";

const status = (extra: Partial<MirroredStatus> = {}): MirroredStatus =>
  ({
    nodeId: NODE,
    workspaceId: "w",
    agentId: "claude",
    state: "working",
    unread: false,
    verified: true,
    restored: false,
    updatedAt: "2026-10-04T08:00:00.000Z",
    ...extra,
  }) as MirroredStatus;

beforeEach(() => {
  usePreferencesStore.setState({ locale: "zh-CN" });
  useAgentStatusStore.setState({ statuses: {} });
});
afterEach(cleanup);

describe("节点头的看门狗标记（契约 §91）", () => {
  it("没有标记不画，三种标记各是一句话，标记消失就跟着消失", () => {
    render(
      <TestProviders>
        <StalledBadge nodeId={NODE} />
      </TestProviders>,
    );
    expect(document.querySelector('[data-slot="stalled-badge"]')).toBeNull();
    for (const [kind, text] of [
      ["stalled", "停滞"],
      ["idleWaiting", "空等"],
      ["needsHuman", "久未处理"],
    ] as const) {
      act(() =>
        useAgentStatusStore.setState({
          statuses: { [scoped(NODE)]: status({ stalled: kind }) },
        }),
      );
      expect(screen.getByText(text)).toBeTruthy();
    }
    act(() =>
      useAgentStatusStore.setState({
        statuses: { [scoped(NODE)]: status() },
      }),
    );
    expect(document.querySelector('[data-slot="stalled-badge"]')).toBeNull();
  });

  it("英文界面用英文", () => {
    usePreferencesStore.setState({ locale: "en" });
    useAgentStatusStore.setState({
      statuses: { [scoped(NODE)]: status({ stalled: "stalled" }) },
    });
    render(
      <TestProviders>
        <StalledBadge nodeId={NODE} />
      </TestProviders>,
    );
    expect(screen.getByText("Stalled")).toBeTruthy();
  });
});

describe("节点头的限流原因（契约 §133）", () => {
  it("三种原因各是一句话；核实过的是原因，没核实的是「疑似」", () => {
    render(
      <TestProviders>
        <StalledBadge nodeId={NODE} />
      </TestProviders>,
    );
    expect(document.querySelector('[data-slot="limit-badge"]')).toBeNull();
    for (const [reason, text] of [
      ["quota", "额度用尽"],
      ["rate_limited", "被限流"],
      ["auth", "未登录"],
    ] as const) {
      act(() =>
        useAgentStatusStore.setState({
          statuses: {
            [scoped(NODE)]: status({ state: "blocked", blockReason: reason }),
          },
        }),
      );
      expect(screen.getByText(text)).toBeTruthy();
      expect(
        document
          .querySelector('[data-slot="limit-badge"]')
          ?.getAttribute("data-suspect"),
      ).toBeNull();
    }
    act(() =>
      useAgentStatusStore.setState({
        statuses: {
          [scoped(NODE)]: status({ state: "done", suspect: "quota" }),
        },
      }),
    );
    expect(screen.getByText("疑似额度用尽")).toBeTruthy();
    expect(
      document
        .querySelector('[data-slot="limit-badge"]')
        ?.getAttribute("data-suspect"),
    ).toBe("true");
  });

  it("原因随下一帧消失，全员空等是协调者节点上的一句话", () => {
    useAgentStatusStore.setState({
      statuses: {
        [scoped(NODE)]: status({ state: "blocked", blockReason: "auth" }),
      },
    });
    render(
      <TestProviders>
        <StalledBadge nodeId={NODE} />
      </TestProviders>,
    );
    expect(screen.getByText("未登录")).toBeTruthy();
    act(() =>
      useAgentStatusStore.setState({
        statuses: { [scoped(NODE)]: status({ stalled: "allWaiting" }) },
      }),
    );
    expect(document.querySelector('[data-slot="limit-badge"]')).toBeNull();
    expect(screen.getByText("全员空等")).toBeTruthy();
  });
});
