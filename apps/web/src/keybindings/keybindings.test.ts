import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render } from "@testing-library/react";
import { t } from "../app/preferences-store";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "../ui/dialog";
import {
  COMMANDS,
  COMMAND_BY_ID,
  commandKeys,
  commandKeysLabel,
  commandsInScope,
  formatKeys,
  isTerminalTarget,
  isTypingTarget,
  isWindowShortcut,
  suspendKeybindings,
  matchKeyboardEvent,
  setActiveKeymap,
  setShortcutsEnabled,
  SCOPE_ATTRIBUTE,
  useKeybindings,
  type CommandId,
} from "./index";

const MAC = { mac: true } as const;
const PC = { mac: false } as const;

function keydown(init: KeyboardEventInit & { key: string }): KeyboardEvent {
  return new KeyboardEvent("keydown", {
    bubbles: true,
    cancelable: true,
    ...init,
  });
}

describe("命令表", () => {
  it("id 唯一", () => {
    const ids = COMMANDS.map((command) => command.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("每条命令都有一个能翻出中文的 labelKey", () => {
    for (const command of COMMANDS) {
      expect(command.labelKey).toBe(`cmd.${command.id}`);
      expect(t(command.labelKey)).not.toBe(command.labelKey);
      expect(t(command.labelKey)).toMatch(/[一-龥]/);
    }
  });

  it("§8 列出的几条壳级命令在终端里放行，其余都进 xterm", () => {
    const allowed = COMMANDS.filter((command) => command.allowInTerminal).map(
      (command) => command.id,
    );
    expect([...allowed].sort()).toEqual(
      [
        "app.commandPalette",
        "app.explorer",
        "app.resources",
        "app.projectSearch",
        "app.quickOpen",
        "app.sidebar",
        "app.sessions",
        "app.settings",
        "app.sourceControl",
        "canvas.closeNode",
        "terminal.search",
      ].sort(),
    );
  });

  it("撤销/重做在输入框里让给浏览器", () => {
    expect(COMMAND_BY_ID["canvas.undo"].allowWhileTyping).toBe(false);
    expect(COMMAND_BY_ID["canvas.redo"].allowWhileTyping).toBe(false);
  });

  it("提交信息输入框里的 ⌘⏎ 必须放行", () => {
    expect(COMMAND_BY_ID["scm.commit"].allowWhileTyping).toBe(true);
    expect(commandKeys("scm.commit", MAC)).toBe("Mod+Enter");
  });

  it("scope 过滤可用", () => {
    expect(commandsInScope("scm").map((command) => command.id)).toEqual([
      "scm.commit",
    ]);
    expect(commandsInScope("app").length).toBeGreaterThan(1);
  });

  it("没有两条命令在同一平台上抢同一组键", () => {
    for (const platform of [MAC, PC]) {
      const seen = new Map<string, CommandId>();
      for (const command of COMMANDS) {
        const keys = commandKeys(command.id, platform);
        if (!keys) continue;
        for (const chord of keys.split(",")) {
          const existing = seen.get(chord);
          expect(
            existing,
            `${chord} 同时绑定给 ${existing} 和 ${command.id}`,
          ).toBeUndefined();
          seen.set(chord, command.id);
        }
      }
    }
  });
});

describe("matchKeyboardEvent", () => {
  it("Mod 在 mac 上是 ⌘、其余平台是 Ctrl", () => {
    const meta = keydown({ key: "k", metaKey: true });
    const ctrl = keydown({ key: "k", ctrlKey: true });
    expect(matchKeyboardEvent(meta, "Mod+K", MAC)).toBe(true);
    expect(matchKeyboardEvent(meta, "Mod+K", PC)).toBe(false);
    expect(matchKeyboardEvent(ctrl, "Mod+K", PC)).toBe(true);
    expect(matchKeyboardEvent(ctrl, "Mod+K", MAC)).toBe(false);
  });

  it("修饰键必须完全一致", () => {
    const withShift = keydown({ key: "K", metaKey: true, shiftKey: true });
    expect(matchKeyboardEvent(withShift, "Mod+K", MAC)).toBe(false);
    expect(matchKeyboardEvent(withShift, "Mod+Shift+K", MAC)).toBe(true);
  });

  it("非拉丁布局下回退到 event.code", () => {
    // 俄文布局按 ⌘K 时 event.key 是 "л"
    const cyrillic = keydown({ key: "л", code: "KeyK", metaKey: true });
    expect(matchKeyboardEvent(cyrillic, "Mod+K", MAC)).toBe(true);
  });

  it("认得 Comma / Enter / 方向键这些名字", () => {
    expect(
      matchKeyboardEvent(
        keydown({ key: ",", metaKey: true }),
        "Mod+Comma",
        MAC,
      ),
    ).toBe(true);
    expect(
      matchKeyboardEvent(
        keydown({ key: "Enter", metaKey: true, shiftKey: true }),
        "Mod+Shift+Enter",
        MAC,
      ),
    ).toBe(true);
    expect(
      matchKeyboardEvent(
        keydown({ key: "ArrowLeft", metaKey: true }),
        "Mod+ArrowLeft",
        MAC,
      ),
    ).toBe(true);
  });

  it("逗号分隔的多个写法任一命中即可", () => {
    const keys = commandKeys("canvas.delete", MAC);
    expect(matchKeyboardEvent(keydown({ key: "Backspace" }), keys, MAC)).toBe(
      true,
    );
    expect(matchKeyboardEvent(keydown({ key: "Delete" }), keys, MAC)).toBe(
      true,
    );
    expect(matchKeyboardEvent(keydown({ key: "x" }), keys, MAC)).toBe(false);
  });

  it("未绑定或写法非法时永不命中", () => {
    const event = keydown({ key: "b", metaKey: true, shiftKey: true });
    expect(matchKeyboardEvent(event, null, MAC)).toBe(false);
    expect(matchKeyboardEvent(event, "", MAC)).toBe(false);
    expect(matchKeyboardEvent(event, "Hyper+B", MAC)).toBe(false);
  });
});

describe("formatKeys", () => {
  it("mac 用符号，顺序 ⌃⌥⇧⌘", () => {
    expect(formatKeys("Mod+Shift+K", MAC)).toBe("⇧⌘K");
    expect(formatKeys("Ctrl+Alt+Shift+Meta+K", MAC)).toBe("⌃⌥⇧⌘K");
    expect(formatKeys("Mod+Comma", MAC)).toBe("⌘,");
    expect(formatKeys("Mod+Shift+Enter", MAC)).toBe("⇧⌘⏎");
  });

  it("其余平台写成 Ctrl+Shift+K", () => {
    expect(formatKeys("Mod+Shift+K", PC)).toBe("Ctrl+Shift+K");
    expect(formatKeys("Mod+Enter", PC)).toBe("Ctrl+Enter");
  });

  it("多个等价写法用 / 连接", () => {
    expect(formatKeys("Backspace,Delete", MAC)).toBe("⌫ / ⌦");
  });

  it("未绑定返回空串", () => {
    expect(formatKeys(null, MAC)).toBe("");
    expect(formatKeys(undefined, PC)).toBe("");
  });
});

describe("上下文判定", () => {
  it("识别 xterm 容器", () => {
    const wrapper = document.createElement("div");
    wrapper.className = "xterm";
    const textarea = document.createElement("textarea");
    wrapper.append(textarea);
    expect(isTerminalTarget(textarea)).toBe(true);
    expect(isTerminalTarget(document.createElement("textarea"))).toBe(false);
  });

  it("识别可编辑控件，但不把复选框算成打字", () => {
    const text = document.createElement("input");
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    const editable = document.createElement("div");
    editable.setAttribute("contenteditable", "true");
    expect(isTypingTarget(text)).toBe(true);
    expect(isTypingTarget(document.createElement("textarea"))).toBe(true);
    expect(isTypingTarget(editable)).toBe(true);
    expect(isTypingTarget(checkbox)).toBe(false);
    expect(isTypingTarget(document.createElement("div"))).toBe(false);
  });
});

describe("useKeybindings", () => {
  afterEach(() => {
    cleanup();
    document.body.innerHTML = "";
  });

  /** 只为装 hook 的空组件——快捷键没有 DOM 产物，断言全在 handler 上。 */
  function Harness({
    handlers,
    options,
  }: {
    handlers: Partial<Record<CommandId, () => void>>;
    options?: Parameters<typeof useKeybindings>[1];
  }) {
    useKeybindings(handlers, { mac: true, ...options });
    return null;
  }

  function mount(
    handlers: Partial<Record<CommandId, () => void>>,
    options?: Parameters<typeof useKeybindings>[1],
  ) {
    render(createElement(Harness, { handlers, options }));
  }

  function fire(
    init: KeyboardEventInit & { key: string },
    target: EventTarget = window,
  ): KeyboardEvent {
    const event = keydown(init);
    act(() => {
      target.dispatchEvent(event);
    });
    return event;
  }

  it("命中后调用 handler 并阻止默认行为", () => {
    const onPalette = vi.fn();
    mount({ "app.commandPalette": onPalette });
    const event = fire({ key: "k", metaKey: true });
    expect(onPalette).toHaveBeenCalledTimes(1);
    expect(event.defaultPrevented).toBe(true);
  });

  it("没注册 handler 的命令不拦截按键", () => {
    mount({});
    const event = fire({ key: "k", metaKey: true });
    expect(event.defaultPrevented).toBe(false);
  });

  /**
   * ⌘V 是唯一一条 `native` 命令（2026-09-06 用户反馈：从别处复制的内容粘不
   * 进画布）。截走它就等于让浏览器不发原生 `paste`，而那是唯一能拿到剪贴板
   * 里图片与文件的通道，所以这里命中之后必须原样放行。
   */
  it("`native` 的命令命中即放行：不 preventDefault、也不派发", () => {
    const onPaste = vi.fn();
    const onCopy = vi.fn();
    mount({ "canvas.paste": onPaste, "canvas.copy": onCopy });

    const paste = fire({ key: "v", metaKey: true });
    expect(onPaste).not.toHaveBeenCalled();
    expect(paste.defaultPrevented).toBe(false);

    // ⌘C 相反：我们要写自己的 JSON，放行会被文档选区盖掉。
    const copy = fire({ key: "c", metaKey: true });
    expect(onCopy).toHaveBeenCalledTimes(1);
    expect(copy.defaultPrevented).toBe(true);
  });

  /**
   * 「整个软件里内容都复制不了」：画布命令 ⌘C 没有 `when`，在文字被选中的时候
   * 也会 `preventDefault`，浏览器的原生复制于是不发生。有选中文字时让给浏览器。
   */
  describe("有选中文字时 ⌘C / ⌘X 归浏览器", () => {
    function selectText(text: string): HTMLElement {
      const paragraph = document.createElement("p");
      paragraph.textContent = text;
      document.body.append(paragraph);
      const range = document.createRange();
      range.selectNodeContents(paragraph);
      const selection = window.getSelection()!;
      selection.removeAllRanges();
      selection.addRange(range);
      return paragraph;
    }

    afterEach(() => window.getSelection()?.removeAllRanges());

    it("放行：不 preventDefault、也不派发画布复制 / 剪切", () => {
      const onCopy = vi.fn();
      const onCut = vi.fn();
      mount({ "canvas.copy": onCopy, "canvas.cut": onCut });
      const target = selectText("echo hello");

      const copy = fire({ key: "c", metaKey: true, bubbles: true }, target);
      const cut = fire({ key: "x", metaKey: true, bubbles: true }, target);

      expect(copy.defaultPrevented).toBe(false);
      expect(cut.defaultPrevented).toBe(false);
      expect(onCopy).not.toHaveBeenCalled();
      expect(onCut).not.toHaveBeenCalled();
    });

    it("没有选中文字时仍是画布复制", () => {
      const onCopy = vi.fn();
      mount({ "canvas.copy": onCopy });
      const target = selectText("echo hello");
      window.getSelection()?.removeAllRanges();

      const copy = fire({ key: "c", metaKey: true, bubbles: true }, target);
      expect(onCopy).toHaveBeenCalledTimes(1);
      expect(copy.defaultPrevented).toBe(true);
    });

    it("只让给复制 / 剪切：撤销照常归画布", () => {
      const onUndo = vi.fn();
      mount({ "canvas.undo": onUndo });
      const target = selectText("echo hello");

      fire({ key: "z", metaKey: true, bubbles: true }, target);
      expect(onUndo).toHaveBeenCalledTimes(1);
    });
  });

  it("终端里只放行 allowInTerminal 的命令", () => {
    const onPalette = vi.fn();
    const onUndo = vi.fn();
    mount({ "app.commandPalette": onPalette, "canvas.undo": onUndo });

    const terminal = document.createElement("div");
    terminal.className = "xterm";
    const textarea = document.createElement("textarea");
    terminal.append(textarea);
    document.body.append(terminal);

    fire({ key: "k", metaKey: true }, textarea);
    fire({ key: "z", metaKey: true }, textarea);

    expect(onPalette).toHaveBeenCalledTimes(1);
    expect(onUndo).not.toHaveBeenCalled();
  });

  it("输入框里只放行 allowWhileTyping 的命令", () => {
    const onCommit = vi.fn();
    const onUndo = vi.fn();
    mount({ "scm.commit": onCommit, "canvas.undo": onUndo });

    // ⌘⏎ 只在提交页里算数（`when: scmFocus`），所以输入框放在那一页里。
    const page = document.createElement("div");
    page.setAttribute(SCOPE_ATTRIBUTE, "scm");
    const textarea = document.createElement("textarea");
    page.append(textarea);
    document.body.append(page);

    fire({ key: "Enter", metaKey: true }, textarea);
    fire({ key: "z", metaKey: true }, textarea);

    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(onUndo).not.toHaveBeenCalled();
  });

  it("⌘⏎ 只在提交页里提交：别的输入框与画布上都放行", () => {
    const onCommit = vi.fn();
    mount({ "scm.commit": onCommit });

    // 评论框之类的 textarea 自己用 ⌘⏎ 发送，不能被截成 Git 提交。
    const comment = document.createElement("textarea");
    document.body.append(comment);
    const typed = fire({ key: "Enter", metaKey: true }, comment);
    const canvas = fire({ key: "Enter", metaKey: true });

    expect(onCommit).not.toHaveBeenCalled();
    expect(typed.defaultPrevented).toBe(false);
    expect(canvas.defaultPrevented).toBe(false);
  });

  describe("全选 canvas.selectAll", () => {
    it("登记在命令表里：两个平台都是 Mod+A，终端与输入框里不放行", () => {
      const spec = COMMAND_BY_ID["canvas.selectAll"];
      expect(spec.scope).toBe("canvas");
      expect(commandKeys("canvas.selectAll", MAC)).toBe("Mod+A");
      expect(commandKeys("canvas.selectAll", PC)).toBe("Mod+A");
      expect(formatKeys("Mod+A", MAC)).toBe("⌘A");
      expect(spec.allowInTerminal).toBe(false);
      expect(spec.allowWhileTyping).toBe(false);
      expect(t(spec.labelKey)).toBe("全选");
    });

    it("画布上 ⌘A 触发并拦下浏览器的文档全选", () => {
      const onSelectAll = vi.fn();
      mount({ "canvas.selectAll": onSelectAll });
      const event = fire({ key: "a", metaKey: true });
      expect(onSelectAll).toHaveBeenCalledTimes(1);
      expect(event.defaultPrevented).toBe(true);
    });

    it("输入框、文本域、可编辑区、终端里都保留原生全选", () => {
      const onSelectAll = vi.fn();
      mount({ "canvas.selectAll": onSelectAll });

      const input = document.createElement("input");
      const textarea = document.createElement("textarea");
      const editable = document.createElement("div");
      editable.setAttribute("contenteditable", "true");
      const terminal = document.createElement("div");
      terminal.className = "xterm";
      const helper = document.createElement("textarea");
      terminal.append(helper);
      document.body.append(input, textarea, editable, terminal);

      for (const target of [input, textarea, editable, helper]) {
        const event = fire({ key: "a", metaKey: true }, target);
        expect(event.defaultPrevented).toBe(false);
      }
      expect(onSelectAll).not.toHaveBeenCalled();
    });

    it("编辑器、浏览器节点里也不接管", () => {
      const onSelectAll = vi.fn();
      mount({ "canvas.selectAll": onSelectAll });
      for (const scope of ["editor", "browser"]) {
        const host = document.createElement("div");
        host.setAttribute(SCOPE_ATTRIBUTE, scope);
        const inner = document.createElement("button");
        host.append(inner);
        document.body.append(host);
        fire({ key: "a", metaKey: true }, inner);
      }
      expect(onSelectAll).not.toHaveBeenCalled();
    });

    it("非 Mac 上是 Ctrl+A，改键后新键生效、旧键失效", () => {
      const onSelectAll = vi.fn();
      mount({ "canvas.selectAll": onSelectAll }, { mac: false });
      fire({ key: "a", ctrlKey: true });
      expect(onSelectAll).toHaveBeenCalledTimes(1);

      setActiveKeymap({
        "canvas.selectAll": { mac: "Mod+Shift+A", other: "Mod+Shift+A" },
      });
      try {
        fire({ key: "a", ctrlKey: true });
        expect(onSelectAll).toHaveBeenCalledTimes(1);
        fire({ key: "A", ctrlKey: true, shiftKey: true });
        expect(onSelectAll).toHaveBeenCalledTimes(2);
      } finally {
        setActiveKeymap({});
      }
    });
  });

  describe("模态层与浮层", () => {
    const LAYERS: Array<[string, string]> = [
      ["dialog", `<div role="dialog" data-state="open">%</div>`],
      ["alertdialog", `<div role="alertdialog" data-state="open">%</div>`],
      ["aria-modal", `<div aria-modal="true">%</div>`],
      ["popover", `<div data-radix-popper-content-wrapper>%</div>`],
      ["menu", `<div role="menu" data-state="open">%</div>`],
    ];

    function mountCanvasHandlers() {
      const handlers = {
        "canvas.delete": vi.fn(),
        "canvas.selectAll": vi.fn(),
        "canvas.undo": vi.fn(),
        "app.commandPalette": vi.fn(),
      };
      mount(handlers);
      return handlers;
    }

    it.each(LAYERS)("%s 里的按钮上，画布命令一个都不触发", (_name, html) => {
      const handlers = mountCanvasHandlers();
      document.body.innerHTML = html.replace(
        "%",
        `<button id="b">确定</button>`,
      );
      const button = document.getElementById("b")!;
      const del = fire({ key: "Delete" }, button);
      const back = fire({ key: "Backspace" }, button);
      const all = fire({ key: "a", metaKey: true }, button);
      fire({ key: "z", metaKey: true }, button);
      expect(handlers["canvas.delete"]).not.toHaveBeenCalled();
      expect(handlers["canvas.selectAll"]).not.toHaveBeenCalled();
      expect(handlers["canvas.undo"]).not.toHaveBeenCalled();
      // 原生行为留给弹窗：Delete / ⌘A 都没被拦
      expect(del.defaultPrevented).toBe(false);
      expect(back.defaultPrevented).toBe(false);
      expect(all.defaultPrevented).toBe(false);
    });

    it("弹窗打开着、焦点落回 body 或画布时也不触发画布命令", () => {
      const handlers = mountCanvasHandlers();
      document.body.innerHTML = `<div role="dialog" data-state="open"></div><div id="canvas"></div>`;
      fire({ key: "Delete" });
      fire({ key: "a", metaKey: true }, document.getElementById("canvas")!);
      expect(handlers["canvas.delete"]).not.toHaveBeenCalled();
      expect(handlers["canvas.selectAll"]).not.toHaveBeenCalled();
    });

    it("弹窗里 app 级命令（⌘K）照常触发", () => {
      const handlers = mountCanvasHandlers();
      document.body.innerHTML = `<div role="dialog" data-state="open"><button id="b"></button></div>`;
      fire({ key: "k", metaKey: true }, document.getElementById("b")!);
      expect(handlers["app.commandPalette"]).toHaveBeenCalledTimes(1);
    });

    it("弹窗关闭（data-state=closed，退场动画中）后画布命令恢复", () => {
      const handlers = mountCanvasHandlers();
      document.body.innerHTML = `<div role="dialog" data-state="closed"></div>`;
      fire({ key: "Delete" });
      fire({ key: "a", metaKey: true });
      expect(handlers["canvas.delete"]).toHaveBeenCalledTimes(1);
      expect(handlers["canvas.selectAll"]).toHaveBeenCalledTimes(1);
    });

    it("只是悬浮的 tooltip 不算浮层：节点选中时 Delete 照常", () => {
      const handlers = mountCanvasHandlers();
      document.body.innerHTML = `<div data-radix-popper-content-wrapper><div role="tooltip">提示</div></div><div id="canvas"></div>`;
      fire({ key: "Delete" }, document.getElementById("canvas")!);
      expect(handlers["canvas.delete"]).toHaveBeenCalledTimes(1);
    });

    it("真实的 Radix Dialog 打开、焦点在按钮上：Delete 与 ⌘A 都不动画布", () => {
      const handlers = {
        "canvas.delete": vi.fn(),
        "canvas.selectAll": vi.fn(),
      };
      mount(handlers);
      render(
        createElement(
          Dialog,
          { open: true },
          createElement(
            DialogContent,
            null,
            createElement(DialogTitle, null, "设置"),
            createElement(DialogDescription, null, "说明"),
            createElement("button", { id: "ok" }, "确定"),
          ),
        ),
      );
      const button = document.getElementById("ok")!;
      button.focus();
      expect(document.activeElement).toBe(button);
      fire({ key: "Delete" }, button);
      fire({ key: "Backspace" }, button);
      fire({ key: "a", metaKey: true }, button);
      expect(handlers["canvas.delete"]).not.toHaveBeenCalled();
      expect(handlers["canvas.selectAll"]).not.toHaveBeenCalled();
    });

    it("ACP 时间线里 ⌘A 交给浏览器选文字，不选节点", () => {
      const handlers = mountCanvasHandlers();
      document.body.innerHTML = `<div data-slot="timeline-view"><p id="p">转录</p></div>`;
      const event = fire(
        { key: "a", metaKey: true },
        document.getElementById("p")!,
      );
      expect(handlers["canvas.selectAll"]).not.toHaveBeenCalled();
      expect(event.defaultPrevented).toBe(false);
    });
  });

  it("画布上（非输入、非终端）的 ⌘Z 正常触发", () => {
    const onUndo = vi.fn();
    mount({ "canvas.undo": onUndo });
    fire({ key: "z", metaKey: true });
    expect(onUndo).toHaveBeenCalledTimes(1);
  });

  it("scopes 可以关掉整组命令", () => {
    const onUndo = vi.fn();
    mount({ "canvas.undo": onUndo }, { scopes: ["app"] });
    fire({ key: "z", metaKey: true });
    expect(onUndo).not.toHaveBeenCalled();
  });

  it("enabled=false 时完全不装监听", () => {
    const onPalette = vi.fn();
    mount({ "app.commandPalette": onPalette }, { enabled: false });
    const event = fire({ key: "k", metaKey: true });
    expect(onPalette).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(false);
  });

  it("自定义键位覆盖默认键", () => {
    const onTidy = vi.fn();
    mount(
      { "canvas.tidy": onTidy },
      { keymap: { "canvas.tidy": { mac: "Mod+Shift+P", other: null } } },
    );
    fire({ key: "a", metaKey: true, shiftKey: true });
    expect(onTidy).not.toHaveBeenCalled();
    fire({ key: "p", metaKey: true, shiftKey: true });
    expect(onTidy).toHaveBeenCalledTimes(1);
  });

  it("窗口快捷键不触发节点或旧自定义绑定，终端与输入框也放行", () => {
    const onClose = vi.fn();
    const onPalette = vi.fn();
    mount(
      { "canvas.closeNode": onClose, "app.commandPalette": onPalette },
      {
        keymap: {
          "canvas.closeNode": { mac: "Mod+W", other: null },
          "app.commandPalette": { mac: "Mod+Q", other: null },
        },
      },
    );
    const terminal = document.createElement("div");
    terminal.className = "xterm";
    const textarea = document.createElement("textarea");
    terminal.append(textarea);
    document.body.append(terminal);
    for (const target of [window, textarea]) {
      for (const key of ["w", "q"]) {
        expect(fire({ key, metaKey: true }, target).defaultPrevented).toBe(
          false,
        );
      }
    }
    expect(onClose).not.toHaveBeenCalled();
    expect(onPalette).not.toHaveBeenCalled();
    expect(commandKeys("canvas.closeNode", MAC)).toBeNull();
  });

  it("录制暂停先注册的监听器，结束后恢复且清理可重复", () => {
    const onPalette = vi.fn();
    mount({ "app.commandPalette": onPalette });
    const resume = suspendKeybindings();
    try {
      expect(fire({ key: "k", metaKey: true }).defaultPrevented).toBe(false);
      expect(onPalette).not.toHaveBeenCalled();
    } finally {
      resume();
      resume();
    }
    fire({ key: "k", metaKey: true });
    expect(onPalette).toHaveBeenCalledOnce();
  });

  it("原生键支持物理布局回退且不占用CtrlQ", () => {
    expect(
      isWindowShortcut(
        keydown({ key: "ц", code: "KeyW", metaKey: true }),
        true,
      ),
    ).toBe(true);
    expect(isWindowShortcut(keydown({ key: "q", ctrlKey: true }), false)).toBe(
      false,
    );
    expect(
      isWindowShortcut(
        keydown({ key: "w", metaKey: true, shiftKey: true }),
        true,
      ),
    ).toBe(false);
  });

  it("输入法组词中的按键不算命令", () => {
    const onPalette = vi.fn();
    mount({ "app.commandPalette": onPalette });
    const event = keydown({ key: "k", metaKey: true });
    Object.defineProperty(event, "isComposing", { value: true });
    act(() => {
      window.dispatchEvent(event);
    });
    expect(onPalette).not.toHaveBeenCalled();
  });

  it("用户改过的条件决定这组键在哪儿算数", () => {
    const onPalette = vi.fn();
    mount(
      { "app.commandPalette": onPalette },
      { keymap: { "app.commandPalette": { ...PALETTE, when: "editorFocus" } } },
    );
    fire({ key: "k", metaKey: true });
    expect(onPalette).not.toHaveBeenCalled();

    const editor = document.createElement("div");
    editor.setAttribute(SCOPE_ATTRIBUTE, "editor");
    const inside = document.createElement("span");
    editor.append(inside);
    document.body.append(editor);
    fire({ key: "k", metaKey: true }, inside);
    expect(onPalette).toHaveBeenCalledTimes(1);
  });

  it("清空的绑定什么也不截", () => {
    const onPalette = vi.fn();
    mount(
      { "app.commandPalette": onPalette },
      { keymap: { "app.commandPalette": { mac: "", other: "" } } },
    );
    const event = fire({ key: "k", metaKey: true });
    expect(onPalette).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(false);
  });

  /**
   * 节点自己装在子树上的监听器不传 `keymap`。它们以前只认默认键，用户在设置
   * 里改过的编辑器 / 浏览器键位与条件到了节点里就不作数。
   */
  it("不传 keymap 时认生效中的那一份", () => {
    const onPalette = vi.fn();
    setActiveKeymap({
      "app.commandPalette": { mac: "Mod+J,Mod+Alt+J", other: "Mod+J" },
    });
    try {
      mount({ "app.commandPalette": onPalette });
      fire({ key: "k", metaKey: true });
      expect(onPalette).not.toHaveBeenCalled();
      fire({ key: "j", metaKey: true });
      fire({ key: "j", code: "KeyJ", metaKey: true, altKey: true });
      expect(onPalette).toHaveBeenCalledTimes(2);
    } finally {
      setActiveKeymap({});
    }
  });
});

const PALETTE = COMMAND_BY_ID["app.commandPalette"].defaultKeys;

describe("总开关与终端控制键", () => {
  afterEach(() => {
    setShortcutsEnabled(true);
    cleanup();
    document.body.innerHTML = "";
  });

  function Harness({
    handlers,
    mac,
  }: {
    handlers: Partial<Record<CommandId, () => void>>;
    mac: boolean;
  }) {
    useKeybindings(handlers, { mac });
    return null;
  }

  function terminalTextarea(): HTMLTextAreaElement {
    const terminal = document.createElement("div");
    terminal.className = "xterm";
    const textarea = document.createElement("textarea");
    terminal.append(textarea);
    document.body.append(terminal);
    return textarea;
  }

  function fire(
    init: KeyboardEventInit & { key: string },
    target: EventTarget = window,
  ): KeyboardEvent {
    const event = keydown(init);
    act(() => {
      target.dispatchEvent(event);
    });
    return event;
  }

  it("关掉之后所有监听器都不接，按键原样放行；打开立刻恢复", () => {
    const onPalette = vi.fn();
    const onSave = vi.fn();
    render(
      createElement(Harness, {
        handlers: { "app.commandPalette": onPalette, "editor.save": onSave },
        mac: true,
      }),
    );
    const editor = document.createElement("div");
    editor.setAttribute(SCOPE_ATTRIBUTE, "editor");
    const code = document.createElement("div");
    code.setAttribute("contenteditable", "true");
    editor.append(code);
    document.body.append(editor);

    setShortcutsEnabled(false);
    const palette = fire({ key: "k", metaKey: true });
    const save = fire({ key: "s", metaKey: true }, code);
    expect(onPalette).not.toHaveBeenCalled();
    expect(onSave).not.toHaveBeenCalled();
    expect(palette.defaultPrevented).toBe(false);
    expect(save.defaultPrevented).toBe(false);
    expect(commandKeysLabel("app.commandPalette", MAC)).toBe("");

    setShortcutsEnabled(true);
    fire({ key: "k", metaKey: true });
    expect(onPalette).toHaveBeenCalledTimes(1);
    expect(commandKeysLabel("app.commandPalette", MAC)).toBe("⌘K");
  });

  it("关掉之后终端里的 ⌘K 也不截", () => {
    const onPalette = vi.fn();
    render(
      createElement(Harness, {
        handlers: { "app.commandPalette": onPalette },
        mac: true,
      }),
    );
    setShortcutsEnabled(false);
    const event = fire({ key: "k", metaKey: true }, terminalTextarea());
    expect(onPalette).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(false);
  });

  it("Windows / Linux 终端里 Ctrl+K / P / F / , 归 shell，Ctrl+Shift+P 开命令面板", () => {
    const onPalette = vi.fn();
    const onQuickOpen = vi.fn();
    const onSearch = vi.fn();
    const onSettings = vi.fn();
    render(
      createElement(Harness, {
        handlers: {
          "app.commandPalette": onPalette,
          "app.quickOpen": onQuickOpen,
          "terminal.search": onSearch,
          "app.settings": onSettings,
        },
        mac: false,
      }),
    );
    const textarea = terminalTextarea();
    for (const key of ["k", "p", "f", ","]) {
      const event = fire({ key, ctrlKey: true }, textarea);
      expect(event.defaultPrevented, key).toBe(false);
    }
    // Alt+B 是 shell 的按词后退，也不截。
    expect(fire({ key: "b", altKey: true }, textarea).defaultPrevented).toBe(
      false,
    );
    expect(onPalette).not.toHaveBeenCalled();
    expect(onQuickOpen).not.toHaveBeenCalled();
    expect(onSearch).not.toHaveBeenCalled();
    expect(onSettings).not.toHaveBeenCalled();

    fire({ key: "P", ctrlKey: true, shiftKey: true }, textarea);
    expect(onPalette).toHaveBeenCalledTimes(1);
    // 终端外 Ctrl+K 照旧。
    fire({ key: "k", ctrlKey: true });
    expect(onPalette).toHaveBeenCalledTimes(2);
  });
});
