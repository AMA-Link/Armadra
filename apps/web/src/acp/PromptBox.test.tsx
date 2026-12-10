import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";

const api = vi.hoisted(() => ({ drive: vi.fn() }));
vi.mock("./api", () => ({ acpApi: api }));

import { PromptBox } from "./PromptBox";
import {
  modeNames,
  modelTrigger,
  openModelPopover,
  optionSwitch,
  permissionsTrigger,
  pickLevel,
  pickMode,
  pickModel,
  pickOption,
} from "./test-support";

const onSubmit = vi.fn<(text: string) => Promise<boolean>>();
const onCancel = vi.fn();
const onMode = vi.fn();
const onModel = vi.fn();

const MODES = {
  currentModeId: "default",
  availableModes: [
    { id: "default", name: "Default" },
    { id: "plan", name: "Plan" },
  ],
};
const MODELS = {
  currentModelId: "small",
  availableModels: [
    { modelId: "small", name: "Small" },
    { modelId: "large", name: "Large" },
  ],
};

/** 让 `(max-width: 767px)` 命中（窄屏），测完还原。 */
function narrowViewport() {
  const original = window.matchMedia;
  window.matchMedia = ((query: string) => ({
    ...original(query),
    matches: query.includes("767"),
  })) as typeof window.matchMedia;
  return () => {
    window.matchMedia = original;
  };
}

function renderBox(
  props: Partial<React.ComponentProps<typeof PromptBox>> = {},
) {
  return render(
    <PromptBox
      sessionId="s1"
      disabled={false}
      streaming={false}
      modes={null}
      onSubmit={onSubmit}
      onCancel={onCancel}
      onMode={onMode}
      {...props}
    />,
  );
}

beforeEach(() => {
  api.drive.mockReset().mockResolvedValue({});
  onSubmit.mockReset().mockResolvedValue(true);
  onCancel.mockReset();
  onMode.mockReset();
  onModel.mockReset();
});

afterEach(cleanup);

const IDLE = {
  offline: false,
  awaitingApproval: false,
  rejected: false,
  streaming: false,
  noTurns: false,
};

describe("PromptBox 外形与占位", () => {
  it("输入面是抬起的卡片：没有边框，聚焦时一圈 ring；与时间线同栏", () => {
    renderBox();
    const composer = document.querySelector("[data-slot=acp-composer]");
    expect(composer?.className).toContain("shadow-card");
    expect(composer?.className).toContain("bg-card");
    expect(composer?.className).toContain("min-h-14");
    expect(composer?.className).not.toMatch(/\bborder\b/);
    expect(
      document.querySelector("[data-slot=acp-prompt]")?.className,
    ).toContain("max-w-(--timeline-measure)");
  });

  it("占位随状态变：还没有回合是「给 {agent} 发消息」，其余是「回复」，进行中是「本轮进行中」", () => {
    const view = renderBox({
      agentId: "codex",
      placeholderState: { ...IDLE, noTurns: true },
    });
    const input = screen.getByLabelText("消息") as HTMLTextAreaElement;
    expect(input.placeholder).toBe("给 Codex 发消息");
    view.rerender(
      <PromptBox
        sessionId="s1"
        disabled={false}
        streaming
        modes={null}
        onSubmit={onSubmit}
        onCancel={onCancel}
        onMode={onMode}
        agentId="codex"
        placeholderState={{ ...IDLE, streaming: true }}
      />,
    );
    expect(input.placeholder).toBe("本轮进行中");
    view.rerender(
      <PromptBox
        sessionId="s1"
        disabled
        streaming={false}
        modes={null}
        onSubmit={onSubmit}
        onCancel={onCancel}
        onMode={onMode}
        agentId="codex"
        placeholderState={{ ...IDLE, offline: true }}
      />,
    );
    expect(input.placeholder).toBe("已离线");
  });

  it("斜杠命令的参数提示压过状态占位", () => {
    renderBox({
      agentId: "codex",
      placeholderState: IDLE,
      commands: [{ name: "review", description: "d", hint: "pr number" }],
    });
    const input = screen.getByLabelText("消息") as HTMLTextAreaElement;
    expect(input.placeholder).toBe("回复");
    fireEvent.change(input, { target: { value: "/review " } });
    expect(input.placeholder).toBe("pr number");
  });

  it("模型按钮前有本会话 Agent 的头像", () => {
    renderBox({ agentId: "codex", models: MODELS, onModel });
    const trigger = modelTrigger();
    expect(trigger.querySelector("[data-agent=codex]")).not.toBeNull();
  });
});

describe("PromptBox", () => {
  it("sends on Enter and keeps Shift+Enter for a new line", async () => {
    renderBox();
    const input = screen.getByLabelText("消息") as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "第一行" } });
    fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
    expect(onSubmit).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith("第一行"));
    expect(input.value).toBe("");
  });

  it("does not send while an input method is composing", () => {
    renderBox();
    const input = screen.getByLabelText("消息");
    fireEvent.change(input, { target: { value: "ni" } });
    fireEvent.keyDown(input, { key: "Enter", isComposing: true });
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("keeps the text when sending fails", async () => {
    onSubmit.mockResolvedValue(false);
    renderBox();
    const input = screen.getByLabelText("消息") as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "hello" } });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() => expect(input.value).toBe("hello"));
  });

  it("takes the human lease on focus and gives it back on blur and submit", async () => {
    renderBox();
    const input = screen.getByLabelText("消息");
    fireEvent.focus(input);
    expect(api.drive).toHaveBeenLastCalledWith("s1", "takeover");
    fireEvent.blur(input);
    await waitFor(() =>
      expect(api.drive).toHaveBeenLastCalledWith("s1", "release"),
    );

    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: "go" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(api.drive).toHaveBeenCalledTimes(4));
    expect(api.drive).toHaveBeenLastCalledWith("s1", "release");
    await waitFor(() => expect(onSubmit).toHaveBeenCalled());
    expect(api.drive.mock.calls).toEqual([
      ["s1", "takeover"],
      ["s1", "release"],
      ["s1", "takeover"],
      ["s1", "release"],
    ]);
  });

  it("never lets the release overtake a takeover still in flight", async () => {
    let landTakeover: () => void = () => undefined;
    const landed: string[] = [];
    api.drive.mockImplementation(
      (_id: string, action: string) =>
        new Promise<object>((resolve) => {
          const land = () => {
            landed.push(action);
            resolve({});
          };
          if (action === "takeover") landTakeover = land;
          else land();
        }),
    );
    renderBox();
    const input = screen.getByLabelText("消息");
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: "go" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(onSubmit).toHaveBeenCalled());
    // 接管还没落地，交还不能发出去。
    expect(api.drive).toHaveBeenCalledTimes(1);
    landTakeover();
    await waitFor(() => expect(landed).toEqual(["takeover", "release"]));
  });

  it("releases the lease when unmounted while focused", async () => {
    const { unmount } = renderBox();
    fireEvent.focus(screen.getByLabelText("消息"));
    unmount();
    await waitFor(() =>
      expect(api.drive).toHaveBeenLastCalledWith("s1", "release"),
    );
  });

  it("turns the send button into stop during a turn, and Esc stops too", () => {
    renderBox({ streaming: true });
    fireEvent.click(screen.getByRole("button", { name: "停止" }));
    expect(onCancel).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(screen.getByLabelText("消息"), { key: "Escape" });
    expect(onCancel).toHaveBeenCalledTimes(2);
  });

  it("is disabled offline", () => {
    renderBox({ disabled: true });
    expect(
      (screen.getByLabelText("消息") as HTMLTextAreaElement).disabled,
    ).toBe(true);
  });

  it("offers the permission mode only when there is a choice", async () => {
    const { rerender } = renderBox({
      modes: {
        currentModeId: "default",
        availableModes: [{ id: "default", name: "Default" }],
      },
    });
    expect(modelTrigger()).toBeNull();
    rerender(
      <PromptBox
        sessionId="s1"
        disabled={false}
        streaming={false}
        modes={MODES}
        onSubmit={onSubmit}
        onCancel={onCancel}
        onMode={onMode}
      />,
    );
    // 只有模式时按钮写模式名，弹层只有底栏的权限。
    expect(modelTrigger().textContent).toContain("Default");
    const popover = await openModelPopover();
    expect(popover.querySelector("[data-slot=acp-model-column]")).toBeNull();
    expect(popover.querySelector("[data-slot=acp-effort-column]")).toBeNull();
    expect(await modeNames()).toEqual(["Default", "Plan"]);
    await pickMode("Plan");
    expect(onMode).toHaveBeenCalledWith("plan");
  });

  it("offers a model picker only when the agent gives a catalog", () => {
    const { rerender } = renderBox({ models: null, onModel });
    expect(screen.queryByLabelText("模型")).toBeNull();
    rerender(
      <PromptBox
        sessionId="s1"
        disabled={false}
        streaming={false}
        modes={null}
        models={MODELS}
        onSubmit={onSubmit}
        onCancel={onCancel}
        onMode={onMode}
        onModel={onModel}
      />,
    );
    const trigger = screen.getByLabelText("模型");
    expect(trigger.textContent).toContain("Small");
  });

  it("stacks the two columns on a narrow screen and keeps the footer", async () => {
    const restore = narrowViewport();
    try {
      renderBox({ modes: MODES, models: MODELS, onModel });
      expect(screen.queryByRole("button", { name: "更多" })).toBeNull();
      const popover = await openModelPopover();
      const column = popover.querySelector("[data-slot=acp-model-column]")!;
      expect(column.parentElement!.className).toContain("flex-col");
      expect(
        popover.querySelector("[data-slot=acp-permissions]"),
      ).not.toBeNull();
      await pickModel("Large");
      expect(onModel).toHaveBeenCalledWith("large");
      // 发送只剩图标。
      expect(
        screen.getByRole("button", { name: "发送" }).getAttribute("data-size"),
      ).toBe("icon-sm");
    } finally {
      restore();
    }
  });

  it("lays the composer out as two rows: the input above, the actions below", () => {
    renderBox({ modes: MODES, models: MODELS, onModel });
    const composer = document.querySelector("[data-slot=acp-composer]")!;
    const input = screen.getByLabelText("消息");
    const actions = composer.querySelector("[data-slot=acp-composer-actions]")!;
    expect(input.parentElement).toBe(composer);
    expect(actions.parentElement).toBe(composer);
    expect(
      input.compareDocumentPosition(actions) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    // 操作行上只有一个模型按钮，没有单独的模式控件。
    expect(actions.contains(modelTrigger())).toBe(true);
    expect(screen.queryByLabelText("模式")).toBeNull();
    expect(actions.contains(screen.getByRole("button", { name: "发送" }))).toBe(
      true,
    );
  });

  it("fills the box from an edit-and-resend without sending, cursor at the end", async () => {
    const { rerender } = renderBox({ prefill: { text: "try again", seq: 1 } });
    const input = screen.getByLabelText("消息") as HTMLTextAreaElement;
    await waitFor(() => expect(input.value).toBe("try again"));
    expect(document.activeElement).toBe(input);
    expect(onSubmit).not.toHaveBeenCalled();
    // 同一句再填一次（seq 变了）也照样填进来。
    fireEvent.change(input, { target: { value: "" } });
    rerender(
      <PromptBox
        sessionId="s1"
        disabled={false}
        streaming={false}
        modes={null}
        onSubmit={onSubmit}
        onCancel={onCancel}
        onMode={onMode}
        prefill={{ text: "try again", seq: 2 }}
      />,
    );
    await waitFor(() => expect(input.value).toBe("try again"));
  });

  it("shows context usage and turns to the warning colour near the limit", () => {
    renderBox({ usage: { used: 12_300, size: 200_000 } });
    const usage = document.querySelector("[data-slot=acp-usage]")!;
    // token 一律写 K / M，不随界面语言换成「万」（#806）。宽窄两种写法都在，操作行的容器
    // 宽度决定显示哪一种（#768）。
    expect(usage.querySelector("[data-slot=acp-usage-wide]")?.textContent).toBe(
      "12.3K / 200K",
    );
    expect(
      usage.querySelector("[data-slot=acp-usage-short]")?.textContent,
    ).toBe("6%");
    expect(usage.getAttribute("data-warn")).toBeNull();
    cleanup();
    renderBox({ usage: { used: 190, size: 200 } });
    expect(
      document
        .querySelector("[data-slot=acp-usage]")
        ?.getAttribute("data-warn"),
    ).toBe("true");
  });

  it("moves through slash commands with the arrow keys", () => {
    Element.prototype.scrollIntoView ??= () => undefined;
    renderBox({
      commands: [
        { name: "review", description: "" },
        { name: "init", description: "" },
      ],
    });
    const input = screen.getByLabelText("消息") as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "/" } });
    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "Tab" });
    expect(input.value).toBe("/init ");
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("shows a command's input hint in the list and as the placeholder after choosing it", () => {
    Element.prototype.scrollIntoView ??= () => undefined;
    renderBox({
      commands: [
        { name: "web", description: "search", hint: "query to search" },
        { name: "init", description: "" },
      ],
    });
    const input = screen.getByLabelText("消息") as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "/w" } });
    expect(
      document.querySelector("[data-slot=acp-command-hint]")?.textContent,
    ).toBe("query to search");
    expect(input.placeholder).toBe("");
    fireEvent.keyDown(input, { key: "Tab" });
    expect(input.value).toBe("/web ");
    expect(input.placeholder).toBe("query to search");
    fireEvent.change(input, { target: { value: "/web cats" } });
    expect(input.placeholder).toBe("");
  });

  describe("config options beyond model and mode", () => {
    const EFFORT = {
      id: "effort",
      name: "Effort",
      category: "thought_level",
      type: "select" as const,
      currentValue: "low",
      options: [
        { value: "low", name: "Low" },
        { value: "high", name: "High" },
      ],
    };
    const THINK = {
      id: "think",
      name: "Think",
      type: "boolean" as const,
      currentValue: false,
      options: [],
    };
    const onConfig = vi.fn();
    beforeEach(() => onConfig.mockReset());

    it("shows model and level on the trigger and lists the levels beside the models", async () => {
      renderBox({ models: MODELS, onModel, configOptions: [EFFORT], onConfig });
      const trigger = screen.getByLabelText("模型");
      expect(trigger.textContent).toContain("Small");
      expect(trigger.textContent).toContain("Low");
      // 没有单独的强度控件。
      expect(screen.queryByLabelText("Effort")).toBeNull();
      const popover = await openModelPopover();
      const column = popover.querySelector<HTMLElement>(
        "[data-slot=acp-effort-column]",
      )!;
      // 表头写「思考强度」与当前模型。
      expect(column.textContent).toContain("思考强度");
      expect(column.textContent).toContain("Small");
      expect(
        within(column)
          .getByRole("radio", { name: "Low" })
          .getAttribute("aria-checked"),
      ).toBe("true");
      await pickLevel("High");
      expect(onConfig).toHaveBeenCalledWith("effort", "high");
    });

    it("marks the current model and gives the first nine a shortcut", async () => {
      renderBox({ models: MODELS, onModel });
      const popover = await openModelPopover();
      const options = within(popover).getAllByRole("option");
      expect(
        options.map((option) => option.getAttribute("aria-selected")),
      ).toEqual(["true", "false"]);
      expect(
        options.map((option) => option.querySelector("kbd")?.textContent),
      ).toEqual(["Ctrl+1", "Ctrl+2"]);
      fireEvent.keyDown(screen.getByLabelText("搜索模型…"), {
        key: "2",
        ctrlKey: true,
      });
      expect(onModel).toHaveBeenCalledWith("large");
    });

    it("filters the models as you type and picks the highlighted one with Enter", async () => {
      renderBox({ models: MODELS, onModel });
      await openModelPopover();
      const search = screen.getByLabelText("搜索模型…");
      fireEvent.change(search, { target: { value: "zzz" } });
      expect(screen.getByText("没有匹配的模型")).toBeTruthy();
      fireEvent.change(search, { target: { value: "lar" } });
      expect(screen.getAllByRole("option").map((o) => o.textContent)).toEqual([
        "LargeCtrl+1",
      ]);
      fireEvent.keyDown(search, { key: "Enter" });
      expect(onModel).toHaveBeenCalledWith("large");
    });

    it("keeps the popover open after picking a model so its level can follow", async () => {
      renderBox({ models: MODELS, onModel, configOptions: [EFFORT], onConfig });
      await pickModel("Large");
      expect(onModel).toHaveBeenCalledWith("large");
      expect(screen.getByRole("dialog")).toBeTruthy();
      expect(screen.getByRole("radio", { name: "High" })).toBeTruthy();
    });

    it("closes after picking a model when there is nothing else to choose", async () => {
      renderBox({ models: MODELS, onModel });
      await pickModel("Large");
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    });

    it("shows the level alone when there is no model catalog", async () => {
      renderBox({ configOptions: [EFFORT], onConfig });
      expect(screen.queryByLabelText("模型")).toBeNull();
      const trigger = screen.getByLabelText("思考强度");
      expect(trigger.textContent).toContain("Low");
      const popover = await openModelPopover();
      expect(popover.querySelector("[data-slot=acp-model-column]")).toBeNull();
      await pickLevel("High");
      expect(onConfig).toHaveBeenCalledWith("effort", "high");
    });

    it("recognises a level by its id when the agent gives no category", () => {
      renderBox({
        models: MODELS,
        onModel,
        configOptions: [
          { ...EFFORT, id: "reasoning_effort", category: undefined },
        ],
        onConfig,
      });
      expect(screen.getByLabelText("模型").textContent).toContain("Low");
    });

    it("lists other options under the levels: a select opens beside, a boolean is a switch", async () => {
      const STYLE = {
        id: "style",
        name: "Style",
        type: "select" as const,
        currentValue: "brief",
        options: [
          { value: "brief", name: "Brief" },
          { value: "full", name: "Full" },
        ],
      };
      renderBox({ configOptions: [EFFORT, STYLE, THINK], onConfig });
      // 操作行上没有单独的配置项控件。
      expect(screen.queryByLabelText("Style")).toBeNull();
      const think = await optionSwitch("Think");
      expect(think.getAttribute("aria-checked")).toBe("false");
      fireEvent.click(think);
      expect(onConfig).toHaveBeenCalledWith("think", true);
      const row = screen.getByRole("button", { name: "Style: Brief" });
      expect(row.textContent).toContain("Style");
      expect(row.textContent).toContain("Brief");
      await pickOption("Style", "Full");
      expect(onConfig).toHaveBeenCalledWith("style", "full");
    });

    it("puts a fast toggle in the footer as Standard / Fast and marks the trigger", async () => {
      const FAST = {
        id: "fast_mode",
        name: "Fast mode",
        type: "boolean" as const,
        currentValue: false,
        options: [],
      };
      const { rerender } = renderBox({
        models: MODELS,
        onModel,
        configOptions: [EFFORT, FAST],
        onConfig,
      });
      expect(
        modelTrigger().querySelector("[data-slot=acp-fast-bolt]"),
      ).toBeNull();
      const popover = await openModelPopover();
      const speed = popover.querySelector<HTMLElement>(
        "[data-slot=acp-speed]",
      )!;
      expect(
        popover.querySelector("[data-slot=acp-model-footer]")!.contains(speed),
      ).toBe(true);
      // 不进右栏。
      expect(within(popover).queryByRole("switch")).toBeNull();
      expect(
        within(speed)
          .getAllByRole("radio")
          .map((radio) => [
            radio.textContent,
            radio.getAttribute("aria-checked"),
          ]),
      ).toEqual([
        ["标准", "true"],
        ["快速", "false"],
      ]);
      fireEvent.click(within(speed).getByRole("radio", { name: "快速" }));
      expect(onConfig).toHaveBeenCalledWith("fast_mode", true);
      rerender(
        <PromptBox
          sessionId="s1"
          disabled={false}
          streaming={false}
          modes={null}
          models={MODELS}
          onModel={onModel}
          configOptions={[EFFORT, { ...FAST, currentValue: true }]}
          onConfig={onConfig}
          onSubmit={onSubmit}
          onCancel={onCancel}
          onMode={onMode}
        />,
      );
      expect(
        modelTrigger().querySelector("[data-slot=acp-fast-bolt]"),
      ).not.toBeNull();
    });

    it("draws nothing extra without config options", () => {
      renderBox({ onConfig });
      expect(
        document.querySelector(
          "[data-slot=acp-config-select], [data-slot=acp-config-toggle], [data-slot=acp-model-effort]",
        ),
      ).toBeNull();
    });
  });

  it("draws the context as a 20-cell tick bar whose tone follows 80% and 95%", () => {
    const cells = () =>
      document.querySelectorAll(
        "[data-slot=acp-usage] [data-slot=progress-tick]",
      );
    const trigger = () => document.querySelector("[data-slot=acp-usage]")!;
    renderBox({ usage: { used: 50, size: 100 } });
    expect(cells()).toHaveLength(20);
    expect(
      document.querySelectorAll(
        "[data-slot=acp-usage] [data-slot=progress-tick][data-filled=true]",
      ),
    ).toHaveLength(10);
    expect(trigger().getAttribute("data-tone")).toBe("brand");
    expect(trigger().getAttribute("data-warn")).toBeNull();
    cleanup();
    renderBox({ usage: { used: 80, size: 100 } });
    expect(trigger().getAttribute("data-tone")).toBe("warn");
    expect(trigger().getAttribute("data-warn")).toBe("true");
    cleanup();
    renderBox({ usage: { used: 94, size: 100 } });
    expect(trigger().getAttribute("data-tone")).toBe("warn");
    cleanup();
    renderBox({ usage: { used: 95, size: 100 } });
    expect(trigger().getAttribute("data-tone")).toBe("danger");
    cleanup();
    // 溢出与零总量不画成 NaN。
    renderBox({ usage: { used: 500, size: 100 } });
    expect(cells()).toHaveLength(20);
    expect(
      trigger().querySelector("[data-slot=acp-usage-wide]")?.textContent,
    ).toBe("500 / 100");
  });

  it("opens the context popover: big number, remaining, cost, percent", async () => {
    renderBox({
      usage: {
        used: 183_400,
        size: 200_000,
        cost: { amount: 1.5, currency: "USD" },
      },
    });
    fireEvent.click(document.querySelector("[data-slot=acp-usage]")!);
    const popover = await waitFor(() => {
      const node = document.querySelector("[data-slot=acp-usage-popover]");
      expect(node).toBeTruthy();
      return node as HTMLElement;
    });
    expect(popover.textContent).toContain("183K");
    expect(popover.textContent).toContain("92%");
    expect(popover.textContent).toContain("$1.50");
    const remaining = popover.querySelector("[data-slot=acp-usage-remaining]")!;
    expect(remaining.textContent).toBe("剩余 16.6K");
    // ≥80% 剩余用警示文字色
    expect(remaining.className).toContain("text-warn-text");
  });

  it("offers Compact only when the agent has the command, and sends it", async () => {
    renderBox({
      usage: { used: 10, size: 100 },
      commands: [{ name: "review", description: "" }],
    });
    fireEvent.click(document.querySelector("[data-slot=acp-usage]")!);
    await screen.findByText(/剩余/);
    expect(document.querySelector("[data-slot=acp-usage-compact]")).toBeNull();
    cleanup();

    renderBox({
      usage: { used: 10, size: 100 },
      commands: [{ name: "compact", description: "" }],
    });
    fireEvent.click(document.querySelector("[data-slot=acp-usage]")!);
    const compact = await screen.findByRole("button", { name: "压缩" });
    fireEvent.click(compact);
    expect(onSubmit).toHaveBeenCalledWith("/compact");
  });

  it("disables Compact while a turn is running", async () => {
    renderBox({
      streaming: true,
      usage: { used: 10, size: 100 },
      commands: [{ name: "compact", description: "" }],
    });
    fireEvent.click(document.querySelector("[data-slot=acp-usage]")!);
    const compact = (await screen.findByRole("button", {
      name: "压缩",
    })) as HTMLButtonElement;
    expect(compact.disabled).toBe(true);
  });

  it("puts every control on the 28px tier of the action row with the Enter / Esc hints on the send button", () => {
    renderBox({
      modes: MODES,
      models: MODELS,
      onModel,
      usage: { used: 1, size: 2 },
    });
    expect(screen.getByLabelText("模型").getAttribute("data-size")).toBe("sm");
    const send = screen.getByRole("button", { name: "发送" });
    expect(send.getAttribute("data-size")).toBe("sm");
    expect(send.querySelector("[data-slot=kbd]")?.textContent).toBe("↵");
    expect(send.getAttribute("aria-keyshortcuts")).toBe("Enter");
    cleanup();
    renderBox({ streaming: true });
    const stop = screen.getByRole("button", { name: "停止" });
    expect(stop.querySelector("[data-slot=kbd]")?.textContent).toBe("Esc");
  });

  it("draws the permission modes as an icon row, or a named list when they are many", async () => {
    renderBox({
      modes: {
        currentModeId: "default",
        availableModes: [
          { id: "default", name: "Ask", description: "Ask before edits" },
          { id: "acceptEdits", name: "Accept edits" },
          { id: "bypassPermissions", name: "Full access" },
        ],
      },
    });
    const trigger = await permissionsTrigger();
    expect(trigger.textContent).toContain("Ask");
    expect(trigger.getAttribute("aria-label")).toBe("权限: Ask");
    fireEvent.pointerDown(trigger, { button: 0, pointerType: "mouse" });
    const section = await waitFor(() =>
      document.querySelector("[data-slot=acp-permissions-section]")!,
    );
    // 一排图标，下面写当前模式的名字与说明。
    expect(section.textContent).toContain("Ask before edits");
    fireEvent.click(screen.getByRole("menuitemradio", { name: "Full access" }));
    expect(onMode).toHaveBeenCalledWith("bypassPermissions");
    cleanup();
    renderBox({
      modes: {
        currentModeId: "a",
        availableModes: ["a", "b", "c", "d", "e", "f"].map((id) => ({
          id,
          name: `Mode ${id}`,
        })),
      },
    });
    fireEvent.pointerDown(await permissionsTrigger(), {
      button: 0,
      pointerType: "mouse",
    });
    await screen.findAllByRole("menuitemradio");
    expect(
      document.querySelector("[data-slot=acp-permissions-section]"),
    ).toBeNull();
    expect(
      screen.getByRole("menuitemradio", { name: "Mode f" }).textContent,
    ).toBe("Mode f");
  });
});
