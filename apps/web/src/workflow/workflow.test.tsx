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
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import type {
  WorkflowDraft,
  WorkflowDraftRow,
  WorkflowRunJson,
  WorkflowTemplateJson,
} from "@armadra/shared";

import { TestProviders, installDomPolyfills } from "@/app/test-harness";
import { usePreferencesStore } from "@/app/preferences-store";
import { RuntimeRequestError } from "@/api/request";
import { useCanvasStore } from "@/store/canvas-store";

/** 功能开关（#295）：这里测的是功能本身，按开着测。 */
const featureFlags = vi.hoisted(() => ({
  credentials: true,
  usage: true,
  activityCards: true,
  scheduledTasks: true,
  workflows: true,
}));
vi.mock("@armadra/shared", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@armadra/shared")>()),
  FEATURE_FLAGS: featureFlags,
}));

const api = vi.hoisted(() => ({
  drafts: vi.fn(),
  confirmDraft: vi.fn(),
  discardDraft: vi.fn(),
  templates: vi.fn(),
  updateTemplate: vi.fn(),
  upgradeSchedules: vi.fn(),
  deleteTemplate: vi.fn(),
  files: vi.fn(),
  importFile: vi.fn(),
  exportTemplate: vi.fn(),
  runs: vi.fn(),
  startRun: vi.fn(),
  cancelRun: vi.fn(),
  answerGate: vi.fn(),
}));

vi.mock("./api", async (original) => ({
  ...(await original<typeof import("./api")>()),
  workflowsApi: api,
}));

const { DraftCard } = await import("./DraftCard");
const { StartRunDialog, TemplateLibrary } = await import("./TemplateLibrary");
const { RunPanel, gateLabel } = await import("./RunPanel");
const { GateDialog } = await import("./GateDialog");
const { RunCompare } = await import("./RunCompare");
const { TemplateEditor, formatVersion, upgradableSchedules } =
  await import("./TemplateEditor");
const { FrozenScheduleAlert, refusalMessage } =
  await import("./FrozenScheduleAlert");
const { useWorkflowView } = await import("./store");
const model = await import("./model");

/** 工作流页面（设计系统 §5.5、契约 §15）。 */

const BODY: WorkflowDraft = {
  version: 1,
  title: "双人审查",
  params: [
    { name: "scope", type: "string", label: "范围", default: null },
    { name: "branch", type: "string", label: null, default: "main" },
  ],
  roles: [
    { id: "reviewer", agentId: "claude", title: "审查" },
    { id: "lead", agentId: "codex" },
  ],
  links: [{ from: "lead", to: "reviewer", role: "supervises" }],
  steps: [
    {
      id: "s1",
      kind: "prompt",
      role: "reviewer",
      prompt: "审查 {{scope}}",
      after: [],
    },
    { id: "s2", kind: "gate", label: "合并前确认", after: ["s1"] },
  ],
};

const TEMPLATE: WorkflowTemplateJson = {
  id: "tpl-1",
  name: "双人审查",
  version: 1,
  createdFromDraft: null,
  fileRef: null,
  template: BODY,
  createdAt: "2026-10-01T00:00:00.000Z",
  updatedAt: "2026-10-01T00:00:00.000Z",
};

function run(patch: Partial<WorkflowRunJson> = {}): WorkflowRunJson {
  return {
    id: "run-1",
    templateId: "tpl-1",
    templateVersion: 1,
    title: "双人审查",
    workspaceId: "ws",
    boardId: "b1",
    frameId: "frame",
    params: { scope: "src/a", branch: "main" },
    status: "waiting",
    reason: null,
    roles: { reviewer: "n1", lead: "n2" },
    startedAt: "2026-10-02T08:00:00.000Z",
    endedAt: null,
    steps: [
      {
        stepId: "s1",
        kind: "prompt",
        role: "reviewer",
        status: "done",
        nodeId: "n1",
        startedAt: "2026-10-02T08:00:00.000Z",
        endedAt: "2026-10-02T08:03:00.000Z",
        reason: null,
        outputs: [
          {
            key: "review",
            body: "结论 A",
            at: "2026-10-02T08:02:00.000Z",
            target: "n2",
          },
        ],
        decision: null,
        note: null,
      },
      {
        stepId: "s2",
        kind: "gate",
        role: null,
        status: "waiting",
        nodeId: null,
        startedAt: "2026-10-02T08:03:00.000Z",
        endedAt: null,
        reason: null,
        outputs: [],
        decision: null,
        note: null,
      },
    ],
    ...patch,
  };
}

beforeAll(() => installDomPolyfills());
beforeEach(() => {
  for (const fn of Object.values(api)) fn.mockReset();
  usePreferencesStore.getState().setLocale("zh-CN");
  useCanvasStore.setState({ boardId: "b1", workspace: null });
  useWorkflowView.setState({
    tab: "templates",
    expanded: null,
    compare: [],
    comparing: false,
    gate: null,
    editing: null,
    starting: null,
  });
});
afterEach(() => cleanup());

describe("草案卡", () => {
  const row: WorkflowDraftRow = {
    id: "d1",
    workspaceId: "ws",
    boardId: "b1",
    proposerNodeId: "ama",
    status: "pending",
    templateId: null,
    draft: BODY,
    createdAt: "2026-10-02T08:00:00.000Z",
    updatedAt: "2026-10-02T08:00:00.000Z",
  };

  it("改了名字再保存：确认时带上新名字；丢弃走丢弃", async () => {
    api.confirmDraft.mockResolvedValue({ draft: row, template: TEMPLATE });
    api.discardDraft.mockResolvedValue(row);
    render(
      <TestProviders>
        <DraftCard row={row} />
      </TestProviders>,
    );
    expect(screen.getByText("2 角色 · 2 步 · claude / codex")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("名称"), {
      target: { value: "每周审查" },
    });
    fireEvent.click(screen.getByText("保存为工作流"));
    await waitFor(() =>
      expect(api.confirmDraft).toHaveBeenCalledWith("d1", { name: "每周审查" }),
    );
    await waitFor(() =>
      expect(useCanvasStore.getState().panels.workflow).toBe("drawer"),
    );
    fireEvent.click(screen.getByText("丢弃"));
    await waitFor(() => expect(api.discardDraft).toHaveBeenCalledWith("d1"));
  });

  it("档位不起作用的角色出提示，没有时不出", () => {
    const { rerender } = render(
      <TestProviders>
        <DraftCard row={{ ...row, hints: { tierIgnored: ["lead"] } }} />
      </TestProviders>,
    );
    expect(screen.getByText("档位不生效：lead")).toBeTruthy();
    rerender(
      <TestProviders>
        <DraftCard row={{ ...row, hints: { tierIgnored: [] } }} />
      </TestProviders>,
    );
    expect(screen.queryByText(/档位不生效/)).toBeNull();
  });

  it("名称输入框上方有只读的结构图，节点读出名称", () => {
    render(
      <TestProviders>
        <DraftCard row={row} />
      </TestProviders>,
    );
    const chart = screen.getByRole("group", { name: "流程图" });
    expect(chart.querySelectorAll("[data-slot=flow-node]")).toHaveLength(
      BODY.steps.length,
    );
    expect(chart.querySelector("[aria-pressed]")).toBeNull();
  });
});

describe("模板库与起跑", () => {
  it("空库只有一句话", () => {
    render(
      <TestProviders>
        <TemplateLibrary templates={[]} runs={[]} />
      </TestProviders>,
    );
    expect(screen.getByText("保存一次协作就会出现在这里")).toBeTruthy();
  });

  it("卡片给出角色、步骤与上次运行；运行先填参数，缺参数不发", async () => {
    api.startRun.mockResolvedValue(run({ id: "run-9", status: "running" }));
    function Harness() {
      const starting = useWorkflowView((state) => state.starting);
      return (
        <>
          <TemplateLibrary
            templates={[TEMPLATE]}
            runs={[run()]}
            now={Date.parse("2026-10-02T08:12:00.000Z")}
          />
          <StartRunDialog
            template={starting ? TEMPLATE : null}
            onClose={() => useWorkflowView.getState().start(null)}
          />
        </>
      );
    }
    render(
      <TestProviders>
        <Harness />
      </TestProviders>,
    );
    // 相对时间走 lib/format：「上次运行 12 分钟前」，不再是「上次 12分钟前」。
    expect(screen.getByText("2 角色 · 2 步 · 上次运行 12 分钟前")).toBeTruthy();
    fireEvent.click(screen.getByText("运行"));
    expect(await screen.findByText("运行「双人审查」")).toBeTruthy();
    // 「范围」没有缺省值也没填：不发。
    fireEvent.click(
      document.querySelector('[data-slot="workflow-start-submit"]')!,
    );
    expect(await screen.findByText("还有参数没填")).toBeTruthy();
    expect(api.startRun).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText("范围"), {
      target: { value: "src/b" },
    });
    fireEvent.click(
      document.querySelector('[data-slot="workflow-start-submit"]')!,
    );
    await waitFor(() =>
      expect(api.startRun).toHaveBeenCalledWith({
        templateId: "tpl-1",
        params: { scope: "src/b" },
        boardId: "b1",
      }),
    );
    await waitFor(() => expect(useWorkflowView.getState().tab).toBe("runs"));
    expect(useWorkflowView.getState().expanded).toBe("run-9");
  });
});

describe("导出到 .ama/workflows", () => {
  function open() {
    render(
      <TestProviders>
        <TemplateLibrary templates={[TEMPLATE]} runs={[]} />
      </TestProviders>,
    );
    fireEvent.keyDown(screen.getByLabelText("更多"), { key: "Enter" });
  }

  beforeEach(() => {
    useCanvasStore.setState({ workspace: { id: "ws" } as never });
  });

  it("菜单里导出当前工作空间，不带覆盖", async () => {
    api.exportTemplate.mockResolvedValue({
      path: ".ama/workflows/a.md",
      id: "a",
    });
    open();
    fireEvent.click(await screen.findByText("导出到 .ama/workflows"));
    await waitFor(() =>
      expect(api.exportTemplate).toHaveBeenCalledWith("tpl-1", {
        workspaceId: "ws",
        overwrite: false,
      }),
    );
  });

  it("文件已存在（409）弹确认，确认后带 overwrite 再导出；取消则不再发", async () => {
    api.exportTemplate
      .mockRejectedValueOnce(
        new RuntimeRequestError(
          409,
          ".ama/workflows/a-0190bbbb.md 已经存在。",
          "workflow_file_exists",
        ),
      )
      .mockResolvedValue({ path: ".ama/workflows/a.md", id: "a" });
    open();
    fireEvent.click(await screen.findByText("导出到 .ama/workflows"));
    const dialog = await screen.findByRole("alertdialog");
    expect(within(dialog).getByText("覆盖已有的文件？")).toBeTruthy();
    // 确认框写明要覆盖的目标文件（默认 id 撞车时带后缀）。
    expect(
      within(dialog).getByText(".ama/workflows/a-0190bbbb.md"),
    ).toBeTruthy();
    fireEvent.click(within(dialog).getByText("取消"));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(api.exportTemplate).toHaveBeenCalledTimes(1);

    api.exportTemplate.mockRejectedValueOnce(
      new RuntimeRequestError(409, "exists", "workflow_file_exists"),
    );
    fireEvent.keyDown(screen.getByLabelText("更多"), { key: "Enter" });
    fireEvent.click(await screen.findByText("导出到 .ama/workflows"));
    const again = await screen.findByRole("alertdialog");
    fireEvent.click(within(again).getByText("覆盖"));
    await waitFor(() =>
      expect(api.exportTemplate).toHaveBeenLastCalledWith("tpl-1", {
        workspaceId: "ws",
        overwrite: true,
      }),
    );
  });
});

describe("运行记录与关卡", () => {
  it("等人的关卡带说明打开答复框，通过时带上备注", async () => {
    api.answerGate.mockResolvedValue(run({ status: "running" }));
    render(
      <TestProviders>
        <RunPanel runs={[run()]} templates={[TEMPLATE]} />
        <GateDialog />
      </TestProviders>,
    );
    expect(screen.getByText("需要你")).toBeTruthy();
    fireEvent.click(screen.getByText("答复"));
    expect(await screen.findByText("合并前确认")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("备注"), {
      target: { value: "可以合" },
    });
    fireEvent.click(screen.getByText("通过"));
    await waitFor(() =>
      expect(api.answerGate).toHaveBeenCalledWith("run-1", "s2", {
        decision: "approve",
        note: "可以合",
      }),
    );
  });

  it("展开后可切到流程图，选择按运行记住；默认是列表", () => {
    useWorkflowView.setState({ expanded: "run-1", runViews: {} });
    render(
      <TestProviders>
        <RunPanel runs={[run()]} templates={[TEMPLATE]} />
      </TestProviders>,
    );
    expect(document.querySelector("[data-slot=flow-chart]")).toBeNull();
    expect(document.querySelector("[data-slot=workflow-step]")).not.toBeNull();
    fireEvent.click(screen.getByRole("radio", { name: "流程图" }));
    expect(useWorkflowView.getState().runViews["run-1"]).toBe("graph");
    expect(document.querySelector("[data-slot=flow-chart]")).not.toBeNull();
    expect(document.querySelector("[data-slot=workflow-step]")).toBeNull();
    fireEvent.click(screen.getByRole("radio", { name: "列表" }));
    expect(document.querySelector("[data-slot=workflow-step]")).not.toBeNull();
  });

  it("验证升级的汇总等人答复，对话框列原因与问题，步骤行显示轮次与结论", async () => {
    const escalated = run({
      steps: [
        {
          ...run().steps[1]!,
          stepId: "c1",
          kind: "collect",
          role: "lead",
          reason: "verifyFailed",
          round: 2,
          verdict: {
            pass: false,
            issues: [{ role: "reviewer", text: "测试没过" }],
          },
        },
      ],
    });
    useWorkflowView.setState({ expanded: "run-1" });
    render(
      <TestProviders>
        <RunPanel runs={[escalated]} templates={[TEMPLATE]} />
        <GateDialog />
      </TestProviders>,
    );
    expect(screen.getByText("第 3 轮")).toBeTruthy();
    expect(screen.getByText("验证未通过")).toBeTruthy();
    fireEvent.click(screen.getByText("答复"));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("验证没有通过，重试已用完")).toBeTruthy();
    expect(within(dialog).getByText("reviewer · 测试没过")).toBeTruthy();
  });

  it("模板改过之后关卡说明退回步骤 id", () => {
    expect(gateLabel(run(), "s2", [TEMPLATE])).toBe("合并前确认");
    expect(gateLabel(run({ templateVersion: 2 }), "s2", [TEMPLATE])).toBe("s2");
  });

  it("勾两次才能对比，第三次挤掉最早的", () => {
    render(
      <TestProviders>
        <RunPanel
          runs={[run(), run({ id: "run-2" }), run({ id: "run-3" })]}
          templates={[TEMPLATE]}
        />
      </TestProviders>,
    );
    const compare = document.querySelector<HTMLButtonElement>(
      '[data-slot="workflow-compare"]',
    )!;
    expect(compare.disabled).toBe(true);
    const boxes = screen.getAllByRole("checkbox");
    fireEvent.click(boxes[0]!);
    fireEvent.click(boxes[1]!);
    expect(compare.disabled).toBe(false);
    fireEvent.click(boxes[2]!);
    expect(useWorkflowView.getState().compare).toEqual(["run-2", "run-3"]);
  });
});

describe("两次运行对比", () => {
  it("同一步逐字比：相同标相同，不同标不同，缺的那边说没有", () => {
    const left = run({ status: "succeeded" });
    const changed = run({ id: "run-2" });
    changed.steps[0] = {
      ...changed.steps[0]!,
      outputs: [{ ...changed.steps[0]!.outputs[0]!, body: "结论 B" }],
    };
    changed.steps.push({ ...changed.steps[1]!, stepId: "s3" });
    const rows = model.compareRuns(left, changed);
    expect(rows.map((row) => [row.stepId, row.same])).toEqual([
      ["s1", false],
      ["s2", true],
      ["s3", false],
    ]);
    render(
      <TestProviders>
        <RunCompare left={left} right={changed} open onClose={() => {}} />
      </TestProviders>,
    );
    expect(screen.getByText("结论 A")).toBeTruthy();
    expect(screen.getByText("结论 B")).toBeTruthy();
    expect(screen.getAllByText("不同")).toHaveLength(2);
    expect(screen.getByText("—")).toBeTruthy();
  });
});

describe("模板编辑器", () => {
  it("改选中步骤的提示词，保存带 baseVersion", async () => {
    api.updateTemplate.mockResolvedValue({
      template: TEMPLATE,
      frozenSchedules: [],
    });
    render(
      <TestProviders>
        <TemplateEditor template={TEMPLATE} onClose={() => {}} />
      </TestProviders>,
    );
    fireEvent.change(await screen.findByLabelText("提示词"), {
      target: { value: "仔细审查 {{scope}}" },
    });
    fireEvent.click(screen.getByText("保存"));
    await waitFor(() => expect(api.updateTemplate).toHaveBeenCalled());
    const [id, input] = api.updateTemplate.mock.calls[0]!;
    expect(id).toBe("tpl-1");
    expect(input.template.version).toBe(2);
    expect(input.baseVersion).toBe(TEMPLATE.version);
    expect(input.template.steps[0].prompt).toBe("仔细审查 {{scope}}");
    expect(formatVersion({ ...BODY, version: 1 }).version).toBe(2);
  });
});

describe("模板编辑器：增删与角色", () => {
  function open() {
    api.updateTemplate.mockResolvedValue({
      template: TEMPLATE,
      frozenSchedules: [],
    });
    return render(
      <TestProviders>
        <TemplateEditor template={TEMPLATE} onClose={() => {}} />
      </TestProviders>,
    );
  }

  async function addKind(kind: string) {
    const trigger = screen.getByRole("button", { name: "添加步骤" });
    fireEvent.pointerDown(
      trigger,
      new PointerEvent("pointerdown", { bubbles: true, button: 0 }),
    );
    const item = await waitFor(() => {
      const found = document.querySelector(
        `[data-slot="workflow-editor-add-kind"][data-kind="${kind}"]`,
      );
      if (!found) throw new Error("menu not open");
      return found;
    });
    fireEvent.click(item);
  }

  const stepIds = () =>
    [...document.querySelectorAll('[data-slot="workflow-editor-step"]')].map(
      (item) => item.getAttribute("data-step-id"),
    );

  it("加一步就选中它；正文空着不能保存，填上后保存的形状带新步骤与依赖", async () => {
    open();
    await addKind("prompt");
    expect(stepIds()).toEqual(["s1", "s2", "step3"]);
    expect(
      document
        .querySelector('[data-step-id="step3"]')
        ?.getAttribute("data-selected"),
    ).toBe("true");
    const save = screen.getByText("保存").closest("button")!;
    expect(save.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("提示词"), {
      target: { value: "写总结" },
    });
    expect(save.disabled).toBe(false);
    fireEvent.click(save);
    await waitFor(() => expect(api.updateTemplate).toHaveBeenCalled());
    const [, input] = api.updateTemplate.mock.calls[0]!;
    expect(input.template.steps.at(-1)).toEqual({
      id: "step3",
      kind: "prompt",
      role: "reviewer",
      prompt: "写总结",
      after: ["s2"],
    });
  });

  it("删一步：别的步骤对它的依赖一起去掉；只剩一步时删不了", async () => {
    open();
    const removeS1 = screen.getByRole("button", { name: "删除步骤 s1" });
    fireEvent.click(removeS1);
    expect(stepIds()).toEqual(["s2"]);
    fireEvent.click(screen.getByText("保存"));
    await waitFor(() => expect(api.updateTemplate).toHaveBeenCalled());
    const [, input] = api.updateTemplate.mock.calls[0]!;
    expect(input.template.steps).toEqual([
      { id: "s2", kind: "gate", label: "合并前确认", after: [] },
    ]);
    expect(
      (
        screen.getByRole("button", {
          name: "删除步骤 s2",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
  });

  it("角色可加可删；有步骤在用的角色删不了", async () => {
    open();
    const reviewer = screen.getByRole("button", {
      name: "删除角色 reviewer",
    }) as HTMLButtonElement;
    expect(reviewer.disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "添加角色" }));
    expect(
      [...document.querySelectorAll('[data-slot="workflow-editor-role"]')].map(
        (item) => item.getAttribute("data-role-id"),
      ),
    ).toEqual(["reviewer", "lead", "role3"]);
    fireEvent.click(screen.getByRole("button", { name: "删除角色 lead" }));
    fireEvent.change(screen.getByLabelText("role3 的名称"), {
      target: { value: "复核" },
    });
    fireEvent.click(screen.getByText("保存"));
    await waitFor(() => expect(api.updateTemplate).toHaveBeenCalled());
    const [, input] = api.updateTemplate.mock.calls[0]!;
    expect(input.template.roles.map((role: { id: string }) => role.id)).toEqual(
      ["reviewer", "role3"],
    );
    expect(input.template.roles[1]).toMatchObject({
      agentId: "claude",
      title: "复核",
    });
    // lead 删了，连着它的协作连线也去掉。
    expect(input.template.links).toEqual([]);
  });

  it("角色行窄屏换行，角色 id 截断时悬停给全名", () => {
    open();
    const row = document.querySelector(
      '[data-slot="workflow-editor-role"][data-role-id="reviewer"]',
    ) as HTMLElement;
    expect(row.className).toContain("flex-wrap");
    const id = within(row).getByText("reviewer");
    expect(id.getAttribute("title")).toBe("reviewer");
    expect(id.className).toContain("w-24");
  });

  it("依赖里会成环的那一项不让勾", async () => {
    open();
    // 打开时选中第一步 s1。
    const after = document.querySelector(
      '[data-slot="workflow-editor-after"]',
    )!;
    const box = after.querySelector(
      'button[role="checkbox"]',
    ) as HTMLButtonElement;
    // s2 等着 s1：s1 不能再依赖 s2。
    expect(box.disabled).toBe(true);
  });
});

describe("冻结的定时计划", () => {
  it("本工作空间里参数相容的才直接升级", () => {
    const base = {
      templateVersion: 1,
      missingParams: [],
      unknownParams: [],
    };
    expect(
      upgradableSchedules(
        [
          { ...base, scheduleId: "a", workspaceId: "ws", reason: "compatible" },
          {
            ...base,
            scheduleId: "b",
            workspaceId: "ws",
            reason: "missing_params",
          },
          {
            ...base,
            scheduleId: "c",
            workspaceId: "other",
            reason: "compatible",
          },
        ],
        "ws",
      ),
    ).toEqual(["a"]);
  });

  it("「更新到最新版本」升这一个计划；不相容时说出要补的参数", async () => {
    api.upgradeSchedules.mockResolvedValue({
      upgraded: [],
      frozen: [
        {
          scheduleId: "plan-1",
          reason: "missing_params",
          missingParams: ["owner"],
          unknownParams: [],
        },
      ],
    });
    render(
      <TestProviders>
        <FrozenScheduleAlert
          templateId="tpl-1"
          templateVersion={3}
          workspaceId="ws"
          planId="plan-1"
          canManage
        />
      </TestProviders>,
    );
    expect(screen.getByText("模板已更新到 v3")).toBeTruthy();
    fireEvent.click(screen.getByText("更新到最新版本"));
    await waitFor(() =>
      expect(api.upgradeSchedules).toHaveBeenCalledWith("tpl-1", "ws", [
        "plan-1",
      ]),
    );
    expect(await screen.findByText("需要补参数：owner")).toBeTruthy();
    expect(
      refusalMessage({
        scheduleId: "x",
        reason: "param_mismatch",
        missingParams: [],
        unknownParams: ["scope"],
      }),
    ).toEqual({ key: "workflow.frozen.mismatch", names: "scope" });
  });

  it("没有管理权限时只提示，不给按钮", () => {
    render(
      <TestProviders>
        <FrozenScheduleAlert
          templateId="tpl-1"
          templateVersion={2}
          workspaceId="ws"
          planId="plan-1"
          canManage={false}
        />
      </TestProviders>,
    );
    expect(screen.queryByText("更新到最新版本")).toBeNull();
  });
});

describe("编辑器的纯函数", () => {
  it("增删、拖排、成环判断与能否保存", () => {
    const added = model.addStep(BODY, "collect");
    expect(added.id).toBe("step3");
    expect(added.draft.steps.at(-1)).toMatchObject({
      kind: "collect",
      from: ["s2"],
      after: ["s2"],
      prompt: "",
    });
    expect(model.canSaveDraft(added.draft)).toBe(false);
    expect(model.incompleteSteps(added.draft)).toEqual(["step3"]);
    const removed = model.removeStep(added.draft, "s2");
    expect(removed.steps.at(-1)).toMatchObject({ from: [], after: [] });
    const moved = model.moveStep(BODY, 1, 0);
    expect(moved.steps.map((step) => step.id)).toEqual(["s2", "s1"]);
    expect(model.moveStep(BODY, 0, 5)).toBe(BODY);
    expect(model.dependsOn(BODY, "s2", "s1")).toBe(true);
    expect(model.dependsOn(BODY, "s1", "s2")).toBe(false);
    expect(model.nextId("step", ["step3"])).toBe("step2");
    expect(model.roleInUse(BODY, "reviewer")).toBe(true);
    expect(model.roleInUse(BODY, "lead")).toBe(false);
  });
});

describe("模型", () => {
  it("缺参数只算没缺省值也没填的；空值不发", () => {
    expect(model.missingParams(BODY, {})).toEqual(["scope"]);
    expect(model.missingParams(BODY, { scope: "x" })).toEqual([]);
    expect(model.filledParams({ scope: "x", branch: " " })).toEqual({
      scope: "x",
    });
    expect(model.paramSummary({ scope: "src/a", branch: "" })).toBe(
      "scope=src/a",
    );
    expect(model.runTone("succeeded")).toBe("done");
    expect(model.outputCount(run())).toBe(1);
  });
});

describe("模板编辑器：交付要求与汇合", () => {
  const WS = {
    id: "ws",
    rootPath: "/tmp/ws",
    permissions: { read: true, write: true, execute: true },
  };
  const COLLECT: WorkflowDraft = {
    ...BODY,
    steps: [
      BODY.steps[0]!,
      {
        id: "c1",
        kind: "collect",
        role: "lead",
        from: ["s1"],
        prompt: "汇总",
        after: ["s1"],
      },
      {
        id: "c2",
        kind: "collect",
        role: "lead",
        from: ["c1"],
        prompt: "再汇总",
        after: ["c1"],
      },
    ],
  };
  const tpl = (body: WorkflowDraft): WorkflowTemplateJson => ({
    ...TEMPLATE,
    template: body,
  });
  function open(body: WorkflowDraft, workspace: object | null = WS) {
    useCanvasStore.setState({ workspace: workspace as never });
    api.updateTemplate.mockResolvedValue({
      template: TEMPLATE,
      frozenSchedules: [],
    });
    return render(
      <TestProviders>
        <TemplateEditor template={tpl(body)} onClose={() => {}} />
      </TestProviders>,
    );
  }
  const saved = async () => {
    fireEvent.click(screen.getByText("保存"));
    await waitFor(() => expect(api.updateTemplate).toHaveBeenCalled());
    return api.updateTemplate.mock.calls.at(-1)![1].template as WorkflowDraft;
  };
  const choose = async (label: string) => {
    fireEvent.keyDown(screen.getByRole("combobox", { name: "交付要求" }), {
      key: "Enter",
    });
    fireEvent.click(await screen.findByRole("option", { name: label }));
  };
  const selectStep = (id: string) =>
    fireEvent.click(
      within(
        document.querySelector(`[data-step-id="${id}"]`) as HTMLElement,
      ).getByText(id),
    );

  beforeEach(() => api.updateTemplate.mockClear());

  it("三态：默认不写字段，关闭写 null，自定义写对象", async () => {
    open(BODY);
    expect((await saved()).steps[0]).not.toHaveProperty("expect");
    api.updateTemplate.mockClear();
    await choose("关闭");
    expect(JSON.parse(JSON.stringify((await saved()).steps[0]))).toMatchObject({
      expect: null,
    });
    api.updateTemplate.mockClear();
    await choose("自定义");
    // 三项全空：标错、不能保存。
    expect(screen.getByText("至少选一项")).toBeTruthy();
    expect(
      (screen.getByText("保存").closest("button") as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    fireEvent.click(screen.getByLabelText("要有提交"));
    fireEvent.click(screen.getByLabelText("要有说明"));
    fireEvent.change(screen.getByLabelText("要有文件"), {
      target: { value: "src/a.ts\n\n docs/b.md " },
    });
    expect((await saved()).steps[0]).toMatchObject({
      expect: { commit: true, note: true, files: ["src/a.ts", "docs/b.md"] },
    });
    // 回到默认：字段不写。
    api.updateTemplate.mockClear();
    await choose("跟随默认");
    expect(
      JSON.parse(JSON.stringify((await saved()).steps[0])),
    ).not.toHaveProperty("expect");
  });

  it("路径：绝对路径与 .. 当场标错并禁用保存", async () => {
    open(BODY);
    await choose("自定义");
    fireEvent.click(screen.getByLabelText("要有提交"));
    const files = screen.getByLabelText("要有文件");
    fireEvent.change(files, { target: { value: "/etc/passwd" } });
    expect(screen.getByText("只能写相对路径")).toBeTruthy();
    fireEvent.change(files, { target: { value: "a/../b" } });
    expect(screen.getByText("路径不能含 ..")).toBeTruthy();
    expect(
      (screen.getByText("保存").closest("button") as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    fireEvent.change(files, { target: { value: "a/b" } });
    expect(
      (screen.getByText("保存").closest("button") as HTMLButtonElement)
        .disabled,
    ).toBe(false);
  });

  it("汇合开关与 into：第二个汇合的 into 只读并跟随第一个", async () => {
    open(COLLECT);
    selectStep("c1");
    fireEvent.click(screen.getByLabelText("开始前汇合"));
    fireEvent.change(screen.getByLabelText("集成分支"), {
      target: { value: "armadra/wf-x" },
    });
    selectStep("c2");
    fireEvent.click(screen.getByLabelText("开始前汇合"));
    const into = screen.getByLabelText("集成分支") as HTMLInputElement;
    expect(into.readOnly).toBe(true);
    expect(into.value).toBe("armadra/wf-x");
    fireEvent.click(screen.getByLabelText("汇合后跑检查"));
    const out = await saved();
    expect(out.steps[1]).toMatchObject({ integrate: { into: "armadra/wf-x" } });
    expect(out.steps[2]).toMatchObject({
      integrate: { into: "armadra/wf-x", check: true },
    });
  });

  it("into 留空可存（缺省分支作占位）；非法分支名标错", () => {
    open(COLLECT);
    selectStep("c1");
    fireEvent.click(screen.getByLabelText("开始前汇合"));
    const into = screen.getByLabelText("集成分支") as HTMLInputElement;
    expect(into.placeholder).toBe("armadra/wf-<运行 id>");
    expect(
      (screen.getByText("保存").closest("button") as HTMLButtonElement)
        .disabled,
    ).toBe(false);
    fireEvent.change(into, { target: { value: "bad name" } });
    expect(screen.getByText("不是有效的分支名")).toBeTruthy();
    expect(
      (screen.getByText("保存").closest("button") as HTMLButtonElement)
        .disabled,
    ).toBe(true);
  });

  it("远端工作区：汇合开关禁用并说明", () => {
    open(COLLECT, { ...WS, executionHostId: "host-1" });
    selectStep("c1");
    expect(
      (screen.getByLabelText("开始前汇合") as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(screen.getByText("此工作区不支持汇合")).toBeTruthy();
  });

  it("点流程图节点等于选中左列那一步", () => {
    open(COLLECT);
    fireEvent.click(document.querySelector('[data-flow-node="c2"]')!);
    expect(
      document
        .querySelector('[data-step-id="c2"]')
        ?.getAttribute("data-selected"),
    ).toBe("true");
  });
});

describe("交付字段的纯函数", () => {
  it("路径、三态与 incompleteSteps 同口径", () => {
    expect(model.filesError(["a", "/b"])).toBe("absolute");
    expect(model.filesError(["C:\\x"])).toBe("absolute");
    expect(model.filesError(["a\\..\\b"])).toBe("parent");
    expect(
      model.filesError(Array.from({ length: 17 }, (_, i) => `f${i}`)),
    ).toBe("tooMany");
    expect(model.filesError(["a/b"])).toBeNull();
    expect(model.intoValid("armadra/wf-1")).toBe(true);
    expect(model.intoValid("a..b")).toBe(false);
    const empty = {
      ...BODY,
      steps: [
        { ...BODY.steps[0]!, expect: {} } as WorkflowDraft["steps"][number],
      ],
    };
    expect(model.incompleteSteps(empty)).toEqual(["s1"]);
    expect(model.expectMode(empty.steps[0]!)).toBe("custom");
  });
});
