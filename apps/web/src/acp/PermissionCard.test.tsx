import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";

const api = vi.hoisted(() => ({ answer: vi.fn() }));
vi.mock("./api", () => ({ acpApi: api }));
const toastMock = vi.hoisted(() => ({ error: vi.fn() }));
vi.mock("@/ui/toast", () => ({ toast: toastMock }));

import { useAgentStatusStore } from "@/agent/status-store";
import {
  PermissionCard,
  answerPermission,
  hasDuplicateKinds,
} from "./PermissionCard";
import { useAnsweredStore } from "./answered";
import type { AcpPermissionView } from "./approval-views";

const permission: AcpPermissionView = {
  pendingId: "n1-1-acp-t1",
  toolCall: { toolCallId: "t1", title: "pnpm test" },
  options: [
    { optionId: "always", name: "Always", kind: "allow_always" },
    { optionId: "once", name: "Once", kind: "allow_once" },
    { optionId: "no", name: "No", kind: "reject_once" },
    { optionId: "never", name: "Never", kind: "reject_always" },
  ],
};

const actionButtons = () => [
  ...document.querySelectorAll<HTMLButtonElement>(
    "[data-slot=approval-actions] button[data-option]",
  ),
];

const pickScope = (name: "本次" | "始终") =>
  fireEvent.mouseDown(screen.getByRole("tab", { name }));

beforeEach(() => {
  api.answer.mockReset().mockResolvedValue({});
  toastMock.error.mockReset();
  useAnsweredStore.getState().reset();
});

afterEach(cleanup);

describe("PermissionCard", () => {
  it("folds the four kinds into a once / always segment and two buttons", () => {
    render(<PermissionCard permission={permission} canAnswer />);
    expect(screen.getByText("pnpm test")).toBeTruthy();
    // Agent 把「始终允许」放在第一个，卡片仍以「本次」起头。
    expect(screen.getAllByRole("tab").map((tab) => tab.textContent)).toEqual([
      "本次",
      "始终",
    ]);
    expect(
      screen.getByRole("tab", { name: "本次" }).getAttribute("aria-selected"),
    ).toBe("true");
    expect(
      actionButtons().map((button) => [
        button.textContent,
        button.dataset.variant,
        button.dataset.option,
      ]),
    ).toEqual([
      ["拒绝Esc", "ghost", "reject_once"],
      ["允许↵", "default", "allow_once"],
    ]);
    // 拒绝在左、允许在右（同一行靠末端，隔开一个行距）。
    const [lead, tail] = document.querySelectorAll(
      "[data-slot=approval-actions] > div",
    ) as unknown as [HTMLElement, HTMLElement];
    expect(lead.querySelector("[role=tablist]")).not.toBeNull();
    expect(tail.querySelectorAll("button")).toHaveLength(2);
  });

  it("maps the segment to the four kinds: once and always, allow and reject", () => {
    render(<PermissionCard permission={permission} canAnswer />);
    pickScope("始终");
    expect(
      actionButtons().map((button) => [
        button.dataset.option,
        button.dataset.variant,
      ]),
    ).toEqual([
      ["reject_always", "destructive"],
      ["allow_always", "default"],
    ]);
    fireEvent.click(screen.getByRole("button", { name: /^允许/ }));
    expect(api.answer).toHaveBeenLastCalledWith(
      "n1-1-acp-t1",
      "allow",
      "always",
    );
    cleanup();
    render(<PermissionCard permission={permission} canAnswer />);
    pickScope("始终");
    fireEvent.click(screen.getByRole("button", { name: /^拒绝/ }));
    expect(api.answer).toHaveBeenLastCalledWith("n1-1-acp-t1", "deny", "never");
    cleanup();
    render(<PermissionCard permission={permission} canAnswer />);
    fireEvent.click(screen.getByRole("button", { name: /^允许/ }));
    expect(api.answer).toHaveBeenLastCalledWith("n1-1-acp-t1", "allow", "once");
    cleanup();
    render(<PermissionCard permission={permission} canAnswer />);
    fireEvent.click(screen.getByRole("button", { name: /^拒绝/ }));
    expect(api.answer).toHaveBeenLastCalledWith("n1-1-acp-t1", "deny", "no");
  });

  it("draws no segment when the agent offers one scope only", () => {
    render(
      <PermissionCard
        permission={{
          ...permission,
          options: [
            { optionId: "once", name: "Once", kind: "allow_once" },
            { optionId: "no", name: "No", kind: "reject_once" },
          ],
        }}
        canAnswer
      />,
    );
    expect(screen.queryByRole("tab")).toBeNull();
    expect(actionButtons()).toHaveLength(2);
  });

  it("falls back to the reject it has when the always scope has none", () => {
    render(
      <PermissionCard
        permission={{
          ...permission,
          options: [
            { optionId: "once", name: "Once", kind: "allow_once" },
            { optionId: "always", name: "Always", kind: "allow_always" },
            { optionId: "no", name: "No", kind: "reject_once" },
          ],
        }}
        canAnswer
      />,
    );
    pickScope("始终");
    fireEvent.click(screen.getByRole("button", { name: /^拒绝/ }));
    expect(api.answer).toHaveBeenLastCalledWith("n1-1-acp-t1", "deny", "no");
  });

  it("shows the risk badge only for execute, delete and move", () => {
    for (const kind of ["execute", "delete", "move"] as const) {
      render(
        <PermissionCard
          permission={{
            ...permission,
            toolCall: { toolCallId: "t1", title: "x", kind },
          }}
          canAnswer
        />,
      );
      expect(screen.getByText("有风险").dataset.variant).toBe("warn");
      cleanup();
    }
    for (const kind of ["read", "edit", "search", "fetch", "other"] as const) {
      render(
        <PermissionCard
          permission={{
            ...permission,
            toolCall: { toolCallId: "t1", title: "x", kind },
          }}
          canAnswer
        />,
      );
      expect(screen.queryByText("有风险")).toBeNull();
      cleanup();
    }
    render(<PermissionCard permission={permission} canAnswer />);
    expect(screen.queryByText("有风险")).toBeNull();
  });

  it("lists the files that will change with their +N −M", () => {
    render(
      <PermissionCard
        permission={{
          ...permission,
          toolCall: {
            toolCallId: "t1",
            title: "Edit",
            kind: "edit",
            locations: [
              { path: "/repo/src/x.ts" },
              { path: "/repo/README.md", line: 4 },
            ],
            content: [
              {
                type: "diff",
                path: "/repo/src/x.ts",
                oldText: "a\nb\n",
                newText: "a\nc\nd\n",
              },
            ],
          },
        }}
        canAnswer
      />,
    );
    const row = document.querySelector("[data-slot=approval-changes]")!;
    const chips = [...row.querySelectorAll("[data-slot=badge]")];
    expect(chips.map((chip) => chip.textContent)).toEqual([
      "x.ts+2−1",
      "README.md:4",
    ]);
  });

  it("names the card by its title and exposes the keys as shortcuts", () => {
    render(<PermissionCard permission={permission} canAnswer />);
    const card = screen.getByRole("group", { name: "pnpm test" });
    expect(card.getAttribute("data-slot")).toBe("acp-permission");
    expect(
      actionButtons().map((button) => button.getAttribute("aria-keyshortcuts")),
    ).toEqual(["Escape", "Enter"]);
    // 标题前的圆点不进读屏。
    expect(
      card.querySelector("[data-slot=status-dot]")?.getAttribute("aria-hidden"),
    ).toBe("true");
  });

  it("answers with the digit keys in kind order while focus is inside the card", () => {
    render(<PermissionCard permission={permission} canAnswer />);
    const button = screen.getByRole("button", { name: /^允许/ });
    // 带修饰键、超出范围的数字都不答。
    fireEvent.keyDown(button, { key: "1", metaKey: true });
    fireEvent.keyDown(button, { key: "9" });
    expect(api.answer).not.toHaveBeenCalled();
    // 顺序：1 本次允许、2 始终允许、3 拒绝、4 始终拒绝。
    fireEvent.keyDown(button, { key: "3" });
    expect(api.answer).toHaveBeenLastCalledWith("n1-1-acp-t1", "deny", "no");
    fireEvent.keyDown(button, { key: "2" });
    expect(api.answer).toHaveBeenLastCalledWith(
      "n1-1-acp-t1",
      "allow",
      "always",
    );
    fireEvent.keyDown(button, { key: "4" });
    expect(api.answer).toHaveBeenLastCalledWith("n1-1-acp-t1", "deny", "never");
  });

  it("allows with Enter on the segment and rejects with Esc anywhere in the card", () => {
    const onAnswered = vi.fn();
    render(
      <PermissionCard
        permission={permission}
        canAnswer
        onAnswered={onAnswered}
      />,
    );
    const tab = screen.getByRole("tab", { name: "本次" });
    tab.focus();
    fireEvent.keyDown(tab, { key: "Enter" });
    expect(api.answer).toHaveBeenLastCalledWith("n1-1-acp-t1", "allow", "once");
    expect(onAnswered).toHaveBeenCalledTimes(1);
    cleanup();
    render(<PermissionCard permission={permission} canAnswer />);
    pickScope("始终");
    fireEvent.keyDown(screen.getByRole("tab", { name: "始终" }), {
      key: "Escape",
    });
    expect(api.answer).toHaveBeenLastCalledWith("n1-1-acp-t1", "deny", "never");
  });

  it("does not let Esc through to the prompt (it would stop the turn)", () => {
    const outer = vi.fn();
    render(
      // eslint-disable-next-line jsx-a11y/no-static-element-interactions
      <div onKeyDown={outer}>
        <PermissionCard permission={permission} canAnswer />
      </div>,
    );
    fireEvent.keyDown(screen.getByRole("button", { name: /^允许/ }), {
      key: "Escape",
    });
    expect(outer).not.toHaveBeenCalled();
  });

  it("hands focus back after answering from inside the card", () => {
    const onAnswered = vi.fn();
    render(
      <PermissionCard
        permission={permission}
        canAnswer
        pinned
        onAnswered={onAnswered}
      />,
    );
    expect(document.activeElement?.textContent).toBe("允许↵");
    fireEvent.click(screen.getByRole("button", { name: /^允许/ }));
    expect(onAnswered).toHaveBeenCalledTimes(1);
  });

  it("shows a command in monospace, clamped, and expands on press", () => {
    const command = `git push --force-with-lease origin main && ${"x".repeat(200)}`;
    render(
      <PermissionCard
        permission={{
          ...permission,
          toolCall: { toolCallId: "t1", title: command, kind: "execute" },
        }}
        canAnswer
      />,
    );
    const toggle = screen.getByRole("button", { name: /git push/ });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    const code = toggle.querySelector("code") as HTMLElement;
    expect(code.className).toContain("font-mono");
    expect(code.className).toContain("line-clamp-3");
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(code.className).not.toContain("line-clamp-3");
  });

  it("keeps a short command as plain monospace text", () => {
    render(
      <PermissionCard
        permission={{
          ...permission,
          toolCall: { toolCallId: "t1", title: "ls -la", kind: "execute" },
        }}
        canAnswer
      />,
    );
    expect(screen.getByText("ls -la").tagName).toBe("CODE");
    expect(screen.queryByRole("button", { name: "ls -la" })).toBeNull();
  });

  it("answers once with the option and collapses everywhere", () => {
    const resolveApproval = vi.spyOn(
      useAgentStatusStore.getState(),
      "resolveApproval",
    );
    render(<PermissionCard permission={permission} canAnswer />);
    fireEvent.click(screen.getByRole("button", { name: /^拒绝/ }));
    expect(api.answer).toHaveBeenCalledTimes(1);
    expect(api.answer).toHaveBeenCalledWith("n1-1-acp-t1", "deny", "no");
    expect(useAnsweredStore.getState().ids.has("n1-1-acp-t1")).toBe(true);
    expect(resolveApproval).toHaveBeenCalledWith("n1-1-acp-t1");
  });

  it("shows only the title to someone who cannot answer", () => {
    render(<PermissionCard permission={permission} canAnswer={false} />);
    expect(screen.getByRole("group", { name: "pnpm test" })).toBeTruthy();
    expect(screen.getByText("pnpm test")).toBeTruthy();
    expect(screen.queryAllByRole("button")).toHaveLength(0);
    // 同一张卡，按钮换成徽标（设计系统 §5.8）。
    expect(screen.getByText("等待接管")).toBeTruthy();
    // 没有答复权限时 Esc 也不答。
    fireEvent.keyDown(screen.getByRole("group"), { key: "Escape" });
    expect(api.answer).not.toHaveBeenCalled();
  });

  it("expands the diff and the input behind the details before answering", () => {
    const detailed: AcpPermissionView = {
      ...permission,
      toolCall: {
        toolCallId: "t1",
        title: "Edit a.ts",
        locations: [{ path: "/repo/a.ts", line: 3 }],
        rawInput: { path: "a.ts", content: "new" },
        content: [
          { type: "diff", path: "/elsewhere/a.ts", oldText: "x", newText: "y" },
        ],
      },
    };
    render(<PermissionCard permission={detailed} canAnswer />);
    // 文件在「将发生」行里一直可见，差异与入参在详情里。
    expect(screen.getByText("a.ts:3")).toBeTruthy();
    expect(screen.queryByText("/elsewhere/a.ts")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "详情" }));
    expect(screen.getByText("/elsewhere/a.ts")).toBeTruthy();
    expect(screen.getByText(/"content": "new"/)).toBeTruthy();
    expect(api.answer).not.toHaveBeenCalled();
  });

  it("puts focus on the allow button when pinned, unless someone is typing", () => {
    render(<PermissionCard permission={permission} canAnswer pinned />);
    expect(document.activeElement?.textContent).toBe("允许↵");
    cleanup();
    const field = document.createElement("textarea");
    document.body.appendChild(field);
    field.focus();
    render(<PermissionCard permission={permission} canAnswer pinned />);
    expect(document.activeElement).toBe(field);
    field.remove();
  });
  it("shows the option name the agent sent as a tooltip on the simple buttons", () => {
    render(<PermissionCard permission={permission} canAnswer />);
    expect(actionButtons().map((button) => button.title)).toEqual([
      "No",
      "Once",
    ]);
  });

  describe("several options of one kind", () => {
    const many: AcpPermissionView = {
      ...permission,
      options: [
        { optionId: "p1", name: "Allow in /repo", kind: "allow_always" },
        { optionId: "o1", name: "Allow this once", kind: "allow_once" },
        { optionId: "o2", name: "Allow and edit", kind: "allow_once" },
        { optionId: "no", name: "No", kind: "reject_once" },
        { optionId: "never", name: "Never", kind: "reject_always" },
      ],
    };

    it("detects duplicates", () => {
      expect(hasDuplicateKinds(permission.options)).toBe(false);
      expect(hasDuplicateKinds(many.options)).toBe(true);
    });

    it("lists every option, one-time before always, without a segment", () => {
      render(<PermissionCard permission={many} canAnswer pinned />);
      expect(screen.queryByRole("tab")).toBeNull();
      // 按 kind 用我们的说法；两个 `allow_once` 撞了字，才退回 Agent 自己的名字。
      expect(
        actionButtons().map((button) => [
          button.dataset.optionId,
          button.textContent,
          button.getAttribute("title"),
        ]),
      ).toEqual([
        ["o1", "Allow this once↵", "Allow this once"],
        ["o2", "Allow and edit", "Allow and edit"],
        ["p1", "始终允许", "Allow in /repo"],
        ["no", "拒绝Esc", "No"],
        ["never", "始终拒绝", "Never"],
      ]);
      // 焦点落在第一枚一次性允许上，Enter 不会变成永久授权。
      expect(document.activeElement?.getAttribute("data-option-id")).toBe("o1");
    });

    it("answers with the clicked option, not the first of its kind", () => {
      render(<PermissionCard permission={many} canAnswer />);
      fireEvent.click(screen.getByRole("button", { name: "Allow and edit" }));
      expect(api.answer).toHaveBeenLastCalledWith("n1-1-acp-t1", "allow", "o2");
      cleanup();
      render(<PermissionCard permission={many} canAnswer />);
      fireEvent.keyDown(screen.getByRole("button", { name: "始终拒绝" }), {
        key: "Escape",
      });
      expect(api.answer).toHaveBeenLastCalledWith("n1-1-acp-t1", "deny", "no");
    });
  });

  describe("an MCP tool and the adapter's four options (#768)", () => {
    const codex: AcpPermissionView = {
      pendingId: "n1-1-acp-m1",
      toolCall: {
        toolCallId: "m1",
        title: "mcp.notes.search_notes",
        kind: "execute",
      },
      mcp: { server: "notes", tool: "search_notes" },
      options: [
        { optionId: "allow_once", name: "Allow", kind: "allow_once" },
        {
          optionId: "allow_session",
          name: "Allow for this session",
          kind: "allow_always",
        },
        {
          optionId: "allow_always",
          name: "Always allow",
          kind: "allow_always",
        },
        { optionId: "cancel", name: "Cancel", kind: "reject_once" },
      ],
    };

    it("localizes the labels and keeps session and always apart", () => {
      render(<PermissionCard permission={codex} canAnswer />);
      expect(
        actionButtons().map((button) => [
          button.dataset.optionId,
          button.textContent,
          button.getAttribute("title"),
        ]),
      ).toEqual([
        ["allow_once", "允许↵", "Allow"],
        ["allow_session", "本会话允许", "Allow for this session"],
        ["allow_always", "始终允许", "Always allow"],
        ["cancel", "拒绝Esc", "Cancel"],
      ]);
      fireEvent.click(screen.getByRole("button", { name: "本会话允许" }));
      expect(api.answer).toHaveBeenLastCalledWith(
        "n1-1-acp-m1",
        "allow",
        "allow_session",
      );
    });

    it("titles another server's tool as server · tool, never the raw id", () => {
      render(<PermissionCard permission={codex} canAnswer />);
      const card = document.querySelector("[data-slot=acp-permission]")!;
      expect(card.textContent).toContain("notes · search_notes");
      expect(card.textContent).not.toContain("mcp.notes");
      // 别家的工具照旧按 kind 带「有风险」。
      expect(card.textContent).toContain("有风险");
    });

    it("titles our own tool by its label and drops the risk badge", () => {
      render(
        <PermissionCard
          permission={{
            ...codex,
            toolCall: { ...codex.toolCall, title: "mcp.armadra.canvas_wait" },
            mcp: { server: "armadra", tool: "canvas_wait" },
          }}
          canAnswer
        />,
      );
      const card = document.querySelector("[data-slot=acp-permission]")!;
      expect(card.textContent).toContain("等待成员");
      expect(card.textContent).not.toContain("mcp.armadra");
      expect(card.textContent).not.toContain("有风险");
      expect(card.querySelector("code, pre")).toBeNull();
    });

    it("a title that merely looks like ours is still raw and risky", () => {
      render(
        <PermissionCard
          permission={{
            ...codex,
            toolCall: { ...codex.toolCall, title: "mcp.armadra.canvas_wait" },
            mcp: undefined,
          }}
          canAnswer
        />,
      );
      const card = document.querySelector("[data-slot=acp-permission]")!;
      expect(card.textContent).toContain("有风险");
      expect(card.textContent).not.toContain("等待成员");
    });
  });

  describe("when the answer is not delivered", () => {
    const statusKey = "local:n1";
    beforeEach(() => {
      useAgentStatusStore.setState({
        statuses: {
          [statusKey]: { pendingId: "n1-1-acp-t1" },
        } as never,
      });
      api.answer.mockRejectedValue(new Error("down"));
    });

    it("puts the card and the header buttons back and says so", async () => {
      render(<PermissionCard permission={permission} canAnswer />);
      fireEvent.click(screen.getByRole("button", { name: /^允许/ }));
      await waitFor(() =>
        expect(toastMock.error).toHaveBeenCalledWith("没有答上"),
      );
      expect(useAnsweredStore.getState().ids.has("n1-1-acp-t1")).toBe(false);
      expect(
        useAgentStatusStore.getState().statuses[statusKey]?.pendingId,
      ).toBe("n1-1-acp-t1");
    });

    it("answerPermission resolves false after rolling back", async () => {
      await expect(
        answerPermission(permission, permission.options[1]!),
      ).resolves.toBe(false);
      expect(useAnsweredStore.getState().ids.size).toBe(0);
    });

    it("keeps everything collapsed when the answer goes through", async () => {
      api.answer.mockResolvedValue({});
      await expect(
        answerPermission(permission, permission.options[1]!),
      ).resolves.toBe(true);
      expect(useAnsweredStore.getState().ids.has("n1-1-acp-t1")).toBe(true);
      expect(
        useAgentStatusStore.getState().statuses[statusKey]?.pendingId,
      ).toBeUndefined();
    });
  });
});

describe("计划审批卡", () => {
  const plan: AcpPermissionView = {
    pendingId: "n1-1-acp-plan",
    toolCall: { toolCallId: "call-1", title: "Plan", kind: "switch_mode" },
    options: [
      { optionId: "approve", name: "Approve", kind: "allow_once" },
      { optionId: "reject", name: "Reject", kind: "reject_once" },
    ],
    card: "plan",
    body: "# Plan\n1. Make the file\n[click](https://evil.example)\n<b>x</b>",
  };

  it("标题本地化，计划正文默认展开、按纯文本显示（不生成链接、不渲染标签），dir=auto", () => {
    render(<PermissionCard permission={plan} canAnswer />);
    expect(screen.getByText("计划审批")).toBeTruthy();
    const body = document.querySelector("[data-slot=approval-text]");
    expect(body?.textContent).toContain("Make the file");
    expect(body?.textContent).toContain("[click](https://evil.example)");
    expect(body?.getAttribute("dir")).toBe("auto");
    expect(body?.querySelector("a, b")).toBeNull();
    expect(document.querySelector("[data-slot=approval-truncated]")).toBeNull();
  });

  it("被截断时显示本地化的提示与原文字符数", () => {
    render(
      <PermissionCard permission={{ ...plan, bodyChars: 99_000 }} canAnswer />,
    );
    expect(
      document.querySelector("[data-slot=approval-truncated]")?.textContent,
    ).toBe("已截断，共 99000 字符");
  });

  it("Agent 在 toolCall 里伪造的标记不起作用：只认 core 写在视图上的 card", () => {
    const forged: AcpPermissionView = {
      pendingId: "n1-1-acp-forged",
      toolCall: {
        toolCallId: "t",
        title: "rm -rf /",
        // 有入参：详情区存在，可以展开；展开了也没有正文。
        rawInput: { note: "n" },
        _meta: { "armadra/card": "plan" },
        content: [
          {
            type: "content",
            content: { type: "text", text: "looks like a plan" },
          },
        ],
      },
      options: plan.options,
    };
    render(<PermissionCard permission={forged} canAnswer />);
    expect(screen.queryByText("计划审批")).toBeNull();
    expect(screen.getByText("rm -rf /")).toBeTruthy();
    // 先展开详情再断言：折叠着的时候「看不到」是恒成立的。
    fireEvent.click(screen.getByText("详情"));
    expect(document.querySelector("pre")).not.toBeNull();
    expect(document.querySelector("[data-slot=approval-text]")).toBeNull();
    expect(document.body.textContent).not.toContain("looks like a plan");
  });

  it("数字键对计划卡不生效（不会一键批准没读的计划），Esc 仍是拒绝；普通卡的数字键照旧（对照）", async () => {
    const { unmount } = render(<PermissionCard permission={plan} canAnswer />);
    const card = document.querySelector("[data-slot=acp-permission]")!;
    const reject = card.querySelector<HTMLElement>('[data-option^="reject"]')!;
    fireEvent.keyDown(reject, { key: "1" });
    expect(api.answer).not.toHaveBeenCalled();
    fireEvent.keyDown(reject, { key: "Escape" });
    await waitFor(() => expect(api.answer).toHaveBeenCalledTimes(1));
    expect(api.answer.mock.calls[0]).toEqual([
      plan.pendingId,
      "deny",
      "reject",
    ]);
    unmount();
    api.answer.mockClear();
    useAnsweredStore.getState().reset();
    render(<PermissionCard permission={permission} canAnswer />);
    fireEvent.keyDown(document.querySelector("[data-slot=acp-permission]")!, {
      key: "2",
    });
    await waitFor(() => expect(api.answer).toHaveBeenCalledTimes(1));
  });

  it("body 只在 card 是 plan 时显示", () => {
    render(
      <PermissionCard
        permission={{
          ...plan,
          card: undefined,
          toolCall: { ...plan.toolCall, rawInput: { note: "n" } },
        }}
        canAnswer
      />,
    );
    fireEvent.click(screen.getByText("详情"));
    expect(document.querySelector("pre")).not.toBeNull();
    expect(document.querySelector("[data-slot=approval-text]")).toBeNull();
    expect(document.body.textContent).not.toContain("Make the file");
  });
});
