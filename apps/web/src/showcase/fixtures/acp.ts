/**
 * `acp` 分区的假数据（设计展示页 §2.1）。纯对象，无副作用；消息正文、文件名
 * 是数据不是界面文案，允许中文（`i18n.test.ts` 排除了本目录）。会话内容用时间线
 * 条目（与真会话同一种形状），经 `TimelineView` 渲染。
 */
import type {
  AcpAvailableCommand,
  AcpModeState,
  AcpModelState,
  TimelineConfigOption,
  TimelineItem,
  TimelinePlanItem,
} from "@armadra/shared";

import type { AcpUsageView } from "@/acp/PromptBox";
import type {
  AcpElicitationView,
  AcpPermissionView,
} from "@/acp/approval-views";
import {
  assistantItem,
  resetFixtureCounter,
  thoughtItem,
  toolItem,
  turnItem,
  userItem,
} from "@/timeline/view/fixtures";

export const ACP_NODE_ID = "5a7d2c1e-3b4f-4e6a-9c8d-0f1e2d3c4b5a";
export const ACP_SESSION_ID = "c0dex-7f3e-4a21-9b1c-session";

/** 图片部件的数据：展示页的 `loadBlob` 按 blobId 取。 */
const FLOW_SVG =
  "PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHdpZHRoPSIyNDAiIGhlaWdodD0iMTM1IiB2aWV3Qm94PSIwIDAgMjQwIDEzNSI+PHJlY3Qgd2lkdGg9IjI0MCIgaGVpZ2h0PSIxMzUiIGZpbGw9IiMyYjNhNTUiLz48cGF0aCBkPSJNMCAxMTAgTDYwIDcwIEwxMTAgOTUgTDE3MCA0MCBMMjQwIDgwIEwyNDAgMTM1IEwwIDEzNSBaIiBmaWxsPSIjNWI4ZGVmIi8+PGNpcmNsZSBjeD0iMTkwIiBjeT0iMzIiIHI9IjE0IiBmaWxsPSIjZjRkMzVlIi8+PC9zdmc+";

export const ACP_BLOB_ID = "showcase-flow";

export async function acpShowcaseBlob(blobId: string): Promise<Blob> {
  if (blobId !== ACP_BLOB_ID) throw new Error("unknown blob");
  const binary = atob(FLOW_SVG);
  const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
  return new Blob([bytes], { type: "image/svg+xml" });
}

const CONFIG_BEFORE =
  "export function parseConfig(text: string) {\n  return JSON.parse(text);\n}\n";
const CONFIG_AFTER =
  'export function parseConfig(text: string) {\n  if (text.trim() === "") return {};\n  return JSON.parse(text);\n}\n';

function buildItems(): TimelineItem[] {
  resetFixtureCounter();
  return [
    userItem(1, "给 parseConfig 补上空文件的处理，再画一下加载流程"),
    thoughtItem(1, "先读 src/config.ts，看空串在哪一步抛错。"),
    toolItem(1, "1", {
      title: "读取 src/config.ts",
      toolKind: "read",
      locations: [{ path: "/repo/app/src/config.ts", line: 12 }],
      input: { path: "src/config.ts" },
    }),
    toolItem(1, "2", {
      title: "编辑 src/config.ts",
      toolKind: "edit",
      status: "in_progress",
      locations: [
        { path: "/repo/app/src/config.ts" },
        { path: "/repo/app/src/config.test.ts" },
        { path: "/repo/app/src/load.ts" },
      ],
      content: [
        {
          type: "diff",
          path: "/repo/app/src/config.ts",
          oldText: CONFIG_BEFORE,
          newText: CONFIG_AFTER,
        },
      ],
    }),
    toolItem(1, "3", {
      title: "运行 pnpm test config",
      toolKind: "execute",
      status: "failed",
      input: { command: "pnpm test config" },
      content: [{ type: "text", text: "1 failed: parseConfig > rejects BOM" }],
    }),
    {
      ...assistantItem(
        1,
        '空文件现在返回 `{}`，BOM 那条用例还没过。\n\n### 改动\n\n- `parseConfig` 先判空，空串直接返回 `{}`\n- 补了两条用例：空文件、只有空白\n\n| 用例 | 结果 |\n| --- | --- |\n| 空文件 | 通过 |\n| BOM | 失败 |\n\n> BOM 要在 `JSON.parse` 之前剥掉，下一步处理。\n\n```ts\nexport function parseConfig(text: string) {\n  if (text.trim() === "") return {};\n  return JSON.parse(text);\n}\n```\n\n```mermaid\ngraph LR\n  A[读取文件] --> B{为空?}\n  B -- 是 --> C[返回默认]\n  B -- 否 --> D[JSON.parse]\n```',
      ),
    } as TimelineItem,
    {
      ...assistantItem(1, "加载流程图另存了一份：", 1),
      kind: "assistant",
      streaming: false,
      parts: [
        { type: "text", text: "加载流程图另存了一份：" },
        {
          type: "image",
          blobId: ACP_BLOB_ID,
          mimeType: "image/svg+xml",
          bytes: 1024,
        },
        {
          type: "resource_link",
          uri: "file:///repo/app/docs/config-flow.md",
          name: "config-flow.md",
          mimeType: "text/markdown",
        },
        {
          type: "resource_link",
          uri: "https://example.com/spec/config",
          name: "config spec",
          title: "配置文件规范",
        },
      ],
    } as TimelineItem,
    {
      id: "plan:1",
      kind: "plan",
      turn: 1,
      ord: 99,
      rev: 99,
      source: "acp",
      at: 1_760_000_000_000,
      gen: 1,
      entries: [
        { content: "读 src/config.ts，找空串在哪抛错", status: "completed" },
        { content: "空文件返回 {}", status: "completed" },
        { content: "补 BOM 的用例", status: "in_progress", priority: "high" },
        { content: "画加载流程", status: "pending" },
      ],
    },
    {
      id: "n:1:mode_changed:1",
      kind: "notice",
      turn: 1,
      ord: 100,
      rev: 100,
      source: "acp",
      at: 1_760_000_000_000,
      gen: 1,
      code: "mode_changed",
      params: { name: "Accept edits" },
    },
    turnItem(1),
  ];
}

export const ACP_ITEMS: TimelineItem[] = buildItems();

/** 助手第一条的正文（「输出到画板」菜单的演示）。 */
export const ACP_EXPORT_TEXT =
  ACP_ITEMS.flatMap((item) =>
    item.kind === "assistant"
      ? item.parts.map((part) => (part.type === "text" ? part.text : ""))
      : [],
  )[0] ?? "";
export const ACP_EXPORT_ID =
  ACP_ITEMS.find((item) => item.kind === "assistant")?.id ?? "a";

/**
 * 一轮活动：连续的读与搜折成一组、命令与编辑各占一行、一条编辑在等人批准，批准卡
 * 挂在它的工具行下面；计划在输入框上方（`ACP_FLOW_PLAN`）。
 */
export const ACP_FLOW_ITEMS: TimelineItem[] = (() => {
  resetFixtureCounter();
  const diff = {
    type: "diff" as const,
    path: "/repo/app/src/config.test.ts",
    oldText: "it(1)\n",
    newText: "it(1)\nit(BOM)\n",
  };
  const pending = toolItem(2, "w1", {
    title: "编辑 src/config.test.ts",
    toolKind: "edit",
    status: "pending",
    endedAt: undefined,
    locations: [{ path: "/repo/app/src/config.test.ts", line: 8 }],
    content: [diff],
  });
  return [
    userItem(2, "把 BOM 的用例补上，先看看现有的测试怎么写"),
    thoughtItem(2, "先读测试文件，再搜一下其他地方有没有处理 BOM。"),
    toolItem(2, "f1", {
      title: "读取 src/config.test.ts",
      toolKind: "read",
      locations: [{ path: "/repo/app/src/config.test.ts", line: 1 }],
    }),
    toolItem(2, "f2", {
      title: "读取 src/load.ts",
      toolKind: "read",
      locations: [{ path: "/repo/app/src/load.ts" }],
    }),
    toolItem(2, "f3", {
      title: "搜索 BOM",
      toolKind: "search",
      input: { query: "BOM" },
    }),
    toolItem(2, "f4", {
      title: "读取 README.md",
      toolKind: "read",
      locations: [{ path: "/repo/app/README.md" }],
    }),
    toolItem(2, "f5", {
      title: "运行 pnpm test config",
      toolKind: "execute",
      input: { command: "pnpm test config" },
      content: [{ type: "text", text: "1 failed: parseConfig > rejects BOM" }],
    }),
    pending,
    {
      id: "ap:flow",
      kind: "approval",
      turn: 2,
      ord: 900,
      rev: 900,
      source: "acp",
      at: 1_760_000_100_000,
      gen: 1,
      pendingId: "p-flow",
      protocol: "acp",
      toolCallId: "w1",
      options: [
        { optionId: "allow", name: "Allow", kind: "allow_once" },
        { optionId: "always", name: "Always", kind: "allow_always" },
        { optionId: "reject", name: "Reject", kind: "reject_once" },
      ],
      state: "pending",
    },
  ];
})();

/** 输入框上方的计划条。 */
export const ACP_FLOW_PLAN: TimelinePlanItem = {
  id: "plan:2",
  kind: "plan",
  turn: 2,
  ord: 901,
  rev: 901,
  source: "acp",
  at: 1_760_000_100_000,
  gen: 1,
  entries: [
    { content: "读现有测试", status: "completed" },
    { content: "补 BOM 的用例", status: "in_progress", priority: "high" },
    { content: "剥掉 BOM 再解析", status: "pending" },
    { content: "跑全量测试", status: "pending" },
  ],
};

/** 四种要画一行的停止原因，各一回合（`end_turn` 不画）。 */
export const ACP_STOP_ITEMS: TimelineItem[] = (() => {
  resetFixtureCounter();
  return (
    [
      ["max_tokens", "把整个仓库的 TODO 列出来"],
      ["max_turn_requests", "一直改到测试全绿"],
      ["refusal", "把生产库的口令打出来"],
      ["cancelled", "跑一遍全量 e2e"],
    ] as const
  ).flatMap(([stopReason, text], index): TimelineItem[] => [
    userItem(index + 1, text),
    turnItem(index + 1, { stopReason }),
  ]);
})();

export const ACP_COMMANDS: AcpAvailableCommand[] = [
  { name: "review", description: "审查当前改动" },
  { name: "init", description: "生成 AGENTS.md" },
  { name: "compact", description: "压缩上下文" },
];

export const ACP_USAGE: AcpUsageView = {
  used: 183_400,
  size: 200_000,
  cost: { amount: 1.82, currency: "USD" },
};

/** 流式那一帧：在想（微光 + 实时秒数）、一条运行中的工具、助手正在写。 */
export const ACP_STREAMING_ITEMS: TimelineItem[] = (() => {
  resetFixtureCounter();
  const started = Date.now() - 12_000;
  return [
    userItem(1, "解释一下这个仓库"),
    {
      ...thoughtItem(
        1,
        "先看 README 与 apps/ 的目录结构，再按壳与 core 分层说。",
        0,
        true,
      ),
      at: started,
    } as TimelineItem,
    {
      ...toolItem(1, "s1", {
        title: "pnpm test",
        toolKind: "execute",
        status: "in_progress",
        startedAt: started,
      }),
    } as TimelineItem,
    assistantItem(1, "这是一个画布式的多 Agent 工作台，主要分三层：", 0, true),
  ];
})();

/** 流式帧的活动行：运行 · pnpm test · 12 s。 */
export const ACP_STREAMING_ACTIVITY = {
  phase: "tool",
  since: Date.now() - 12_000,
  rev: "showcase:1",
  detail: { label: "pnpm test", toolKind: "execute" },
} as const;

export const ACP_PERMISSION: AcpPermissionView = {
  pendingId: "p1",
  toolCall: {
    toolCallId: "4",
    title: "运行 pnpm test",
    kind: "execute",
    locations: [{ path: "/repo/app/package.json" }],
    rawInput: { command: "pnpm test", cwd: "/repo/app" },
  },
  options: [
    { optionId: "allow", name: "Allow", kind: "allow_once" },
    { optionId: "always", name: "Always", kind: "allow_always" },
    { optionId: "reject", name: "Reject", kind: "reject_once" },
    { optionId: "never", name: "Never", kind: "reject_always" },
  ],
};

/** 改文件的审批：没有风险徽标，「将发生」列两处文件的 `+N −M`。 */
export const ACP_PERMISSION_EDIT: AcpPermissionView = {
  pendingId: "p-edit",
  toolCall: {
    toolCallId: "6",
    title: "编辑 src/checkout/cart.ts",
    kind: "edit",
    locations: [{ path: "/repo/app/src/checkout/cart.ts" }],
    content: [
      {
        type: "diff",
        path: "/repo/app/src/checkout/cart.ts",
        oldText: "a\nb\nc\n",
        newText: "a\nB\nC\nD\nE\n",
      },
      {
        type: "diff",
        path: "/repo/app/tests/checkout.spec.ts",
        oldText: "",
        newText: "it(1)\nit(2)\n",
      },
    ],
  },
  options: [
    { optionId: "allow", name: "Allow", kind: "allow_once" },
    { optionId: "always", name: "Always", kind: "allow_always" },
    { optionId: "reject", name: "Reject", kind: "reject_once" },
  ],
};

/** 长命令：等宽、最多 3 行、点开展开；选项里 Agent 把「始终」放在最前。 */
export const ACP_PERMISSION_LONG: AcpPermissionView = {
  pendingId: "p-long",
  toolCall: {
    toolCallId: "5",
    title:
      "git -C /repo/app push --force-with-lease origin feat/approval-ui && rm -rf node_modules/.cache/vite/deps_temp_1a2b3c4d5e6f7a8b9c0d && pnpm --filter @armadra/web build",
    kind: "execute",
  },
  options: [
    { optionId: "always", name: "Always allow git", kind: "allow_always" },
    { optionId: "allow", name: "Allow", kind: "allow_once" },
    { optionId: "reject", name: "Reject", kind: "reject_once" },
    { optionId: "never", name: "Never", kind: "reject_always" },
  ],
};

/** 三个以内、名字短：PromptBox 画成分段控件。 */
export const ACP_MODES_SHORT: AcpModeState = {
  currentModeId: "default",
  availableModes: [
    { id: "default", name: "Default" },
    { id: "plan", name: "Plan" },
    { id: "edits", name: "Edits" },
  ],
};

export const ACP_MODES: AcpModeState = {
  currentModeId: "default",
  availableModes: [
    { id: "default", name: "Default" },
    { id: "plan", name: "Plan" },
    { id: "acceptEdits", name: "Accept edits" },
  ],
};

export const ACP_MODELS: AcpModelState = {
  currentModelId: "sonnet",
  availableModels: [
    { modelId: "sonnet", name: "Sonnet" },
    { modelId: "opus", name: "Opus" },
    { modelId: "haiku", name: "Haiku" },
  ],
};

/** 思考强度（与模型合在一个控件里）和一个开关型配置项。 */
export const ACP_CONFIG: TimelineConfigOption[] = [
  {
    id: "effort",
    name: "Effort",
    category: "thought_level",
    type: "select",
    currentValue: "high",
    options: [
      { value: "low", name: "Low" },
      { value: "medium", name: "Medium" },
      { value: "high", name: "High" },
    ],
  },
  {
    id: "fast",
    name: "Fast",
    type: "boolean",
    currentValue: false,
    options: [],
  },
];

export const ACP_ELICITATION: AcpElicitationView = {
  pendingId: "e1",
  elicitation: {
    message: "发布到哪个环境？",
    mode: "form",
    requestedSchema: {
      type: "object",
      properties: {
        target: {
          type: "string",
          title: "环境",
          enum: ["staging", "production"],
          enumNames: ["Staging", "Production"],
          default: "staging",
        },
        tag: { type: "string", title: "版本号", default: "v1.4.0" },
        replicas: { type: "integer", title: "副本数", minimum: 1, default: 2 },
        notify: { type: "boolean", title: "通知频道", default: true },
      },
      required: ["target", "tag"],
    },
  },
};

export const ACP_ELICITATION_URL: AcpElicitationView = {
  pendingId: "e2",
  elicitation: {
    message: "在浏览器里完成授权",
    mode: "url",
    url: "https://example.com/authorize",
  },
};

/**
 * 以 ACP 驱动的 Codex 调 MCP 工具（#768）：Armadra 自己的读终端、等成员（core 按
 * 来源放行，没有审批卡），以及一条别家 MCP 服务器的工具——它照常要人答，卡片是
 * Codex 式的四个选项（「本会话」与「始终」两种 `allow_always`）。`mcp` 字段是
 * 时间线从适配器的结构化字段推出来的；标题仍是 Agent 给的原始 id，页面不显示它。
 */
export const ACP_MCP_ITEMS: TimelineItem[] = (() => {
  resetFixtureCounter();
  return [
    userItem(3, "等 reviewer 回话，先看看 builder 的终端"),
    toolItem(3, "m1", {
      title: "mcp.armadra.context_terminal",
      toolKind: "execute",
      mcp: { server: "armadra", tool: "context_terminal" },
      startedAt: 1_760_000_000_000,
      endedAt: 1_760_000_000_004,
      input: {
        fields: [
          { key: "node", value: "builder" },
          { key: "n", value: "40" },
        ],
      },
    }),
    thoughtItem(3, "终端里测试还在跑。"),
    assistantItem(3, "builder 的测试还在跑，我先等 reviewer，顺便查一下笔记。"),
    toolItem(3, "m2", {
      title: "mcp.armadra.canvas_wait",
      toolKind: "execute",
      mcp: { server: "armadra", tool: "canvas_wait" },
      status: "in_progress",
      endedAt: undefined,
      input: { fields: [{ key: "task-id", value: "review-1" }] },
    }),
    toolItem(3, "m3", {
      title: "mcp.notes.search_notes",
      toolKind: "execute",
      mcp: { server: "notes", tool: "search_notes" },
      status: "pending",
      endedAt: undefined,
      input: { query: "release checklist" },
    }),
    {
      id: "ap:mcp",
      kind: "approval",
      turn: 3,
      ord: 900,
      rev: 900,
      source: "acp",
      at: 1_760_000_100_000,
      gen: 1,
      pendingId: "p-mcp",
      protocol: "acp",
      toolCallId: "m3",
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
      state: "pending",
    },
  ];
})();

/** Codex 的操作行：长名字的模式、模型 · 强度、一个 select 与一个 boolean 配置项。 */
export const ACP_MCP_MODES: AcpModeState = {
  currentModeId: "auto",
  availableModes: [
    { id: "read-only", name: "Read only" },
    { id: "auto", name: "Workspace write" },
    { id: "full-access", name: "Full access" },
  ],
};

export const ACP_MCP_MODELS: AcpModelState = {
  currentModelId: "gpt-6-astra",
  availableModels: [
    { modelId: "gpt-6-astra", name: "GPT-6 Astra" },
    { modelId: "gpt-6-mini", name: "GPT-6 Mini" },
  ],
};

export const ACP_MCP_CONFIG: TimelineConfigOption[] = [
  {
    id: "reasoning_effort",
    name: "Reasoning effort",
    category: "thought_level",
    type: "select",
    currentValue: "medium",
    options: [
      { value: "low", name: "Low" },
      { value: "medium", name: "Medium" },
      { value: "high", name: "High" },
    ],
  },
  {
    id: "collaboration_mode",
    name: "Collaboration mode",
    type: "select",
    currentValue: "default",
    options: [
      { value: "default", name: "Default" },
      { value: "plan", name: "Plan" },
    ],
  },
  {
    id: "fast_mode",
    name: "Fast mode",
    type: "boolean",
    currentValue: false,
    options: [],
  },
];

/**
 * 一整段会话（版式验收用）：10 个工具调用（读、搜、命令成功、命令失败、带差异的编辑、
 * 子代理）、一个已决议与一个等答复的审批、一份计划、一个出错回合、一条别的 Agent 送来
 * 的消息、带用时的回合尾。
 */
export const ACP_SESSION_ITEMS: TimelineItem[] = (() => {
  resetFixtureCounter();
  const T0 = 1_760_000_000_000;
  const options = [
    { optionId: "allow", name: "Allow", kind: "allow_once" as const },
    { optionId: "always", name: "Always", kind: "allow_always" as const },
    { optionId: "reject", name: "Reject", kind: "reject_once" as const },
  ];
  const approval = (
    id: string,
    toolCallId: string,
    ord: number,
    patch: Record<string, unknown>,
  ) =>
    ({
      id: `ap:${id}`,
      kind: "approval",
      turn: 1,
      ord,
      rev: ord,
      source: "acp",
      at: T0 + ord * 1000,
      gen: 1,
      pendingId: `p-${id}`,
      protocol: "acp",
      toolCallId,
      options,
      ...patch,
    }) as TimelineItem;
  const editDiff = {
    type: "diff" as const,
    path: "/repo/app/src/config.ts",
    oldText: CONFIG_BEFORE,
    newText: CONFIG_AFTER,
  };
  const items: TimelineItem[] = [
    userItem(
      1,
      "给 parseConfig 补上空文件的处理，跑一遍测试，再让子代理检查其他调用方",
    ),
    thoughtItem(1, "先读 src/config.ts，看空串在哪一步抛错。"),
    toolItem(1, "r1", {
      title: "读取 src/config.ts",
      toolKind: "read",
      locations: [{ path: "/repo/app/src/config.ts", line: 12 }],
    }),
    toolItem(1, "r2", {
      title: "读取 src/load.ts",
      toolKind: "read",
      locations: [{ path: "/repo/app/src/load.ts" }],
    }),
    toolItem(1, "s1", {
      title: "搜索 parseConfig",
      toolKind: "search",
      input: { query: "parseConfig" },
    }),
    toolItem(1, "e1", {
      title: "编辑 src/config.ts",
      toolKind: "edit",
      locations: [{ path: "/repo/app/src/config.ts" }],
      content: [editDiff],
    }),
    approval("done", "e1", 50, {
      state: "answered",
      answer: { optionId: "allow" },
    }),
    toolItem(1, "x1", {
      title: "pnpm test config",
      toolKind: "execute",
      input: { command: "pnpm test config" },
      content: [
        {
          type: "terminal",
          terminalId: "t1",
          command: "pnpm test config",
          output: "PASS src/config.test.ts\n2 passed\n",
          exitCode: 0,
        },
      ],
    }),
    toolItem(1, "x2", {
      title: "pnpm lint",
      toolKind: "execute",
      status: "failed",
      input: { command: "pnpm lint" },
      content: [
        {
          type: "terminal",
          terminalId: "t2",
          command: "pnpm lint",
          output: "src/config.ts\n  3:7  error  unused variable\n",
          exitCode: 1,
        },
      ],
    }),
    toolItem(1, "sub", {
      title: "检查 parseConfig 的其他调用方",
      toolKind: "subagent",
      status: "in_progress",
      endedAt: undefined,
    }),
    toolItem(1, "sub1", {
      title: "搜索 parseConfig(",
      toolKind: "search",
      parentToolCallId: "sub",
    }),
    toolItem(1, "sub2", {
      title: "读取 src/cli.ts",
      toolKind: "read",
      parentToolCallId: "sub",
      locations: [{ path: "/repo/app/src/cli.ts" }],
    }),
    {
      ...assistantItem(
        1,
        "空文件现在返回 `{}`，lint 里还有一处未使用的变量。\n\n- `parseConfig` 先判空，空串直接返回 `{}`\n- 补了两条用例：空文件、只有空白",
      ),
    } as TimelineItem,
    {
      id: "plan:s1",
      kind: "plan",
      turn: 1,
      ord: 60,
      rev: 60,
      source: "acp",
      at: T0 + 60_000,
      gen: 1,
      entries: [
        { content: "空文件返回 {}", status: "completed" },
        { content: "清掉 lint 报错", status: "in_progress" },
        { content: "检查其他调用方", status: "pending" },
      ],
    },
    turnItem(1, {
      endedAt: T0 + 135_000,
      permissionWaitMs: 12_000,
      usage: { used: 61_000, size: 200_000 },
    }),
    {
      ...userItem(
        2,
        "收到。这里是评审 Agent：src/config.ts 第 3 行的变量还没用到",
      ),
      author: "claude",
    } as TimelineItem,
    assistantItem(2, "好的，我去处理。"),
    turnItem(2, {
      endedAt: T0 + 140_000,
      stopReason: "error",
      error: { code: "acp_exited", message: "进程已退出" },
    }),
    userItem(3, "继续，把那一行删掉"),
    toolItem(3, "e2", {
      title: "编辑 src/config.ts",
      toolKind: "edit",
      status: "pending",
      endedAt: undefined,
      locations: [{ path: "/repo/app/src/config.ts", line: 3 }],
      content: [editDiff],
    }),
    approval("wait", "e2", 90, {
      turn: 3,
      state: "pending",
    }),
  ];
  return items;
})();
