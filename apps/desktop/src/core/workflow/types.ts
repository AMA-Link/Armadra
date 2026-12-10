/**
 * 工作流域的形状（契约 §15.1–§15.4）。
 *
 * 与 `packages/shared/src/api/workflows.ts` 的 zod 是同一份说法：core 不依赖
 * `@armadra/shared`，所以这里是手写的类型，校验在 `draft.ts`。改一边就改另一边，
 * `draft.test.ts` 用同样的样本钉住两边的结论。
 */

export const WORKFLOW_STEP_KINDS = ["prompt", "collect", "gate"] as const;
export type WorkflowStepKind = (typeof WORKFLOW_STEP_KINDS)[number];

export const WORKFLOW_PARAM_TYPES = ["string", "path", "text"] as const;
export type WorkflowParamType = (typeof WORKFLOW_PARAM_TYPES)[number];

export const WORKFLOW_TIERS = ["light", "standard", "strong", "max"] as const;
export type WorkflowTier = (typeof WORKFLOW_TIERS)[number];

export const WORKFLOW_LIMITS = {
  title: 160,
  params: 32,
  roles: 8,
  links: 32,
  steps: 32,
  /** 代入参数之后的提示词：就是 `send` 正文的上限。 */
  prompt: 2_000,
  model: 120,
  paramValue: 2_000,
  /** `.md` 正文。 */
  description: 4_000,
  /** `contract.text`。 */
  contractText: 6_000,
  /** 每个角色的 `owns` 条数与单条长度。 */
  ownsPerRole: 16,
  ownsGlob: 200,
  /** `verify.commands` 条数与单条长度。 */
  verifyCommands: 4,
  verifyCommand: 300,
  /** `verify.checklist` 条数与单条长度。 */
  verifyChecklist: 16,
  verifyItem: 300,
  maxRetries: 3,
  /** `expect.files` 的条数与单条长度（与 `--expect files=` 同一份限额）。 */
  expectFiles: 16,
  expectFile: 300,
  /** `collect.integrate.into` 的长度。 */
  integrateInto: 200,
  /** 草案 JSON 序列化之后的字节上限。 */
  draftBytes: 64 * 1024,
} as const;

export const WORKFLOW_ID_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,31}$/;
export const WORKFLOW_PARAM_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

export interface WorkflowParam {
  readonly name: string;
  readonly type: WorkflowParamType;
  readonly label?: string | null;
  readonly default?: string | null;
}

/** `role.worktree` 的保留值：每次运行为这个角色建一条独占的检出。 */
export const WORKFLOW_WORKTREE_AUTO = "auto";

export interface WorkflowRole {
  readonly id: string;
  readonly agentId: string;
  readonly title?: string | null;
  readonly permissionMode?: string | null;
  readonly model?: string | null;
  readonly worktree?: string | null;
  readonly tier?: WorkflowTier | null;
}

export interface WorkflowContract {
  /** ≤ 6000 字。 */
  readonly text?: string | null;
  /** 角色 id → glob；每角色 ≤ 16 条、每条 ≤ 200 字。 */
  readonly owns?: Readonly<Record<string, readonly string[]>> | null;
}

export interface WorkflowVerify {
  /** ≤ 4 条，每条 ≤ 300 字；汇总角色自己执行。 */
  readonly commands?: readonly string[] | null;
  /** ≤ 16 条，每条 ≤ 300 字。 */
  readonly checklist?: readonly string[] | null;
}

export interface WorkflowLink {
  readonly from: string;
  readonly to: string;
  readonly role: "peer" | "supervises";
}

/** `prompt` 步骤的交付要求（契约 §142）；形状同 `canvas team` 的 `expect=`。 */
export interface StepExpect {
  readonly commit?: boolean;
  /** ≤ 16 条、每条 ≤ 300 字、工作区内相对路径。 */
  readonly files?: readonly string[];
  readonly note?: boolean;
}

/** `collect` 触发汇合：`into` 缺省 `armadra/<wf-运行 id>`，`check` 缺省 `false`。 */
export interface CollectIntegrate {
  readonly into?: string | null;
  readonly check?: boolean;
}

export interface PromptStep {
  readonly id: string;
  readonly kind: "prompt";
  readonly role: string;
  readonly prompt: string;
  readonly after: readonly string[];
  /** 没写：这一步没有工作项；`null`：显式关掉缺省的 `commit`。 */
  readonly expect?: StepExpect | null;
}

export interface CollectStep {
  readonly id: string;
  readonly kind: "collect";
  readonly role: string;
  readonly from: readonly string[];
  readonly prompt: string;
  readonly after: readonly string[];
  readonly verify?: WorkflowVerify | null;
  /** 0–3，缺省 2，只能随 `verify`。 */
  readonly maxRetries?: number | null;
  /** 没写：只收产出，不汇合。 */
  readonly integrate?: CollectIntegrate | null;
}

export interface GateStep {
  readonly id: string;
  readonly kind: "gate";
  readonly label: string;
  readonly after: readonly string[];
}

export type WorkflowStep = PromptStep | CollectStep | GateStep;

export interface WorkflowSource {
  readonly boardId?: string | null;
  readonly nodeIds?: readonly string[] | null;
  readonly proposedBy?: string | null;
  readonly sessionId?: string | null;
}

/** 草案 JSON；模板的正文是同一个形状。`version` 是格式号：读 ≥ 1，写恒为 2。 */
export interface WorkflowDraft {
  readonly version: number;
  readonly title: string;
  readonly params: readonly WorkflowParam[];
  readonly roles: readonly WorkflowRole[];
  readonly links: readonly WorkflowLink[];
  readonly steps: readonly WorkflowStep[];
  readonly source?: WorkflowSource | null;
  /** `.md` 正文，≤ 4000 字。 */
  readonly description?: string | null;
  readonly contract?: WorkflowContract | null;
}

export const DRAFT_STATUSES = ["pending", "confirmed", "discarded"] as const;
export type DraftStatus = (typeof DRAFT_STATUSES)[number];

export const RUN_STATUSES = [
  "running",
  "waiting",
  "succeeded",
  "failed",
  "cancelled",
] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];

export const STEP_STATUSES = [
  "pending",
  "running",
  "waiting",
  "done",
  "failed",
  "skipped",
  "cancelled",
] as const;
export type StepStatus = (typeof STEP_STATUSES)[number];

/** 不会再变的步骤状态。 */
export const STEP_FINAL: readonly StepStatus[] = [
  "done",
  "failed",
  "skipped",
  "cancelled",
];

export const RUN_FINAL: readonly RunStatus[] = [
  "succeeded",
  "failed",
  "cancelled",
];

export const GATE_DECISIONS = ["approve", "reject"] as const;
export type GateDecision = (typeof GATE_DECISIONS)[number];

/** 一步的产出：角色节点在这一步里 `canvas post` 的正文。 */
export interface StepOutput {
  readonly key: string;
  readonly body: string;
  readonly at: string;
  /** 这条 `post` 发给了谁（节点 id）。 */
  readonly target: string;
}

/** 一步的交付结果（契约 §142）。 */
export interface StepDelivery {
  readonly item: string;
  readonly headOid: string | null;
  readonly warnings: number;
}

/** 一步的汇合结果：从 `integration_runs` / `integration_items` 现读现填。 */
export interface StepIntegration {
  readonly run: string;
  readonly branch: string;
  readonly head: string;
  readonly status: "merged" | "partial" | "conflicted";
  readonly merged: number;
  readonly total: number;
  readonly check: {
    readonly exitCode: number | null;
    readonly timedOut: boolean;
  } | null;
  /** 人批准了带着缺口继续。 */
  readonly waived: boolean;
}

export interface StepOutcome {
  readonly outputs?: readonly StepOutput[];
  readonly delivery?: StepDelivery;
  readonly integration?: StepIntegration;
  readonly decision?: GateDecision;
  readonly note?: string;
  /** `collect` 通过验证时的结论。 */
  readonly verdict?: {
    readonly round: number;
    readonly pass: boolean;
    readonly issues: readonly {
      readonly role: string | null;
      readonly text: string;
    }[];
    readonly at: number;
  };
}

/** 稳定的错误码（契约 §15.2–§15.3）。 */
export const WORKFLOW_ERROR_CODES = [
  "invalid_draft",
  "draft_not_pending",
  "template_version_stale",
  "missing_param",
  "prompt_too_long",
  "permission_mode_unsupported",
  "run_finished",
  "gate_not_waiting",
] as const;
export type WorkflowErrorCode = (typeof WORKFLOW_ERROR_CODES)[number];
