import { z } from "zod";

import { AGENT_IDS } from "../agents.js";
import { PERMISSION_MODES } from "../domain/primitives.js";
import { lazySchema } from "../lazy-schema.js";

/**
 * Workflows and runners (contract §15, docs/design/coordinator-agent.md §5).
 *
 * §15.1 the draft JSON (`workflow-propose`'s `args.draft` and a template's
 * body), §15.2 drafts and templates, §15.3 runs, steps and gates, §15.4 the
 * three bus events. G2-4 adds the `wait` verb (§15.5) and G2-3 the automation
 * target (§15.6).
 *
 * The core validates the same rules by hand (`core/workflow/draft.ts`): the
 * core does not depend on this package. A rule changed here is changed there.
 */

/** The three step kinds of a workflow draft. */
export const WORKFLOW_STEP_KINDS = ["prompt", "collect", "gate"] as const;
export const workflowStepKindSchema = lazySchema(() =>
  z.enum(WORKFLOW_STEP_KINDS),
);

export type WorkflowStepKind = (typeof WORKFLOW_STEP_KINDS)[number];

/** Upper bounds (contract §15.1). */
export const WORKFLOW_LIMITS = {
  title: 160,
  params: 32,
  roles: 8,
  links: 32,
  steps: 32,
  /** A prompt after `{{param}}` substitution: the send body limit. */
  prompt: 2_000,
  model: 120,
  paramValue: 2_000,
  /** `description`（`.md` 正文）。 */
  description: 4_000,
  contractText: 6_000,
  ownsGlobs: 16,
  ownsGlob: 200,
  verifyCommands: 4,
  verifyCommand: 300,
  verifyChecklist: 16,
  verifyItem: 300,
  maxRetries: 3,
  expectFiles: 16,
  expectFile: 300,
  integrateInto: 200,
  verdictIssues: 16,
  verdictIssue: 500,
} as const;

/** 角色的模型档位（§2.1）。 */
export const WORKFLOW_TIERS = ["light", "standard", "strong", "max"] as const;
export const workflowTierSchema = lazySchema(() => z.enum(WORKFLOW_TIERS));
export type WorkflowTier = (typeof WORKFLOW_TIERS)[number];

/** `role.id`, `step.id`: short identifiers a prompt can name. */
export const WORKFLOW_ID_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,31}$/;
/** `params[].name`, referenced as `{{name}}` in a prompt. */
export const WORKFLOW_PARAM_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const CUSTOM_AGENT_PATTERN = /^custom:[A-Za-z0-9._:-]{1,64}$/;

export const WORKFLOW_PARAM_TYPES = ["string", "path", "text"] as const;

const workflowId = lazySchema(() => z.string().regex(WORKFLOW_ID_PATTERN));

/** A registry id or a `custom:` id. */
export const workflowAgentIdSchema = lazySchema(() =>
  z
    .string()
    .refine(
      (value) =>
        (AGENT_IDS as readonly string[]).includes(value) ||
        CUSTOM_AGENT_PATTERN.test(value),
      { message: "unknown agentId" },
    ),
);

export const workflowParamSchema = lazySchema(() =>
  z.object({
    name: z.string().regex(WORKFLOW_PARAM_PATTERN),
    type: z.enum(WORKFLOW_PARAM_TYPES).default("string"),
    label: z.string().max(160).nullish(),
    default: z.string().max(WORKFLOW_LIMITS.paramValue).nullish(),
  }),
);

export const workflowRoleSchema = lazySchema(() =>
  z.object({
    id: workflowId,
    agentId: workflowAgentIdSchema,
    title: z.string().min(1).max(160).nullish(),
    permissionMode: z.enum(PERMISSION_MODES).nullish(),
    model: z.string().min(1).max(WORKFLOW_LIMITS.model).nullish(),
    worktree: z.string().min(1).max(200).nullish(),
    tier: workflowTierSchema.nullish(),
  }),
);

export const workflowLinkSchema = lazySchema(() =>
  z.object({
    from: workflowId,
    to: workflowId,
    role: z.enum(["peer", "supervises"]).default("peer"),
  }),
);

const after = lazySchema(() =>
  z.array(workflowId).max(WORKFLOW_LIMITS.steps).default([]),
);
const promptText = lazySchema(() =>
  z.string().min(1).max(WORKFLOW_LIMITS.prompt),
);

/** `collect` 的验证说明：命令由汇总角色自己执行，core 不跑（§2.6）。 */
export const workflowVerifySchema = lazySchema(() =>
  z
    .object({
      commands: z
        .array(z.string().min(1).max(WORKFLOW_LIMITS.verifyCommand))
        .max(WORKFLOW_LIMITS.verifyCommands)
        .nullish(),
      checklist: z
        .array(z.string().min(1).max(WORKFLOW_LIMITS.verifyItem))
        .max(WORKFLOW_LIMITS.verifyChecklist)
        .nullish(),
    })
    .refine(
      (verify) =>
        (verify.commands?.length ?? 0) + (verify.checklist?.length ?? 0) > 0,
      { message: "verify needs commands or checklist" },
    ),
);

/** 共享约定：`owns` 的键是角色 id（键是否在草案里由草案级检查）。 */
export const workflowContractSchema = lazySchema(() =>
  z.object({
    text: z.string().max(WORKFLOW_LIMITS.contractText).nullish(),
    owns: z
      .record(
        z.string(),
        z
          .array(z.string().max(WORKFLOW_LIMITS.ownsGlob))
          .max(WORKFLOW_LIMITS.ownsGlobs),
      )
      .nullish(),
  }),
);

/** 步骤的交付要求（契约 §142）：三项都是空的拒绝，要关掉就写 null。 */
export const workflowStepExpectSchema = lazySchema(() =>
  z
    .object({
      commit: z.boolean().nullish(),
      files: z
        .array(
          z
            .string()
            .min(1)
            .max(WORKFLOW_LIMITS.expectFile)
            .refine(
              (file) =>
                !file.startsWith("/") &&
                !/^[A-Za-z]:/.test(file) &&
                !file.replace(/\\/g, "/").split("/").includes(".."),
              { message: "files are relative paths without .." },
            ),
        )
        .max(WORKFLOW_LIMITS.expectFiles)
        .nullish(),
      note: z.boolean().nullish(),
    })
    .refine(
      (expect) =>
        expect.commit === true ||
        expect.note === true ||
        (expect.files?.length ?? 0) > 0,
      {
        message: "expect needs commit, files or note; use null to turn it off",
      },
    ),
);

/** `collect` 触发汇合（契约 §142）。 */
export const workflowIntegrateSchema = lazySchema(() =>
  z.object({
    into: z
      .string()
      .min(1)
      .max(WORKFLOW_LIMITS.integrateInto)
      .refine(
        (name) =>
          !/[\s~^:?*[\\\u0000-\u001f\u007f]/.test(name) &&
          !name.includes("..") &&
          !name.startsWith("/") &&
          !name.startsWith("-") &&
          !name.endsWith("/") &&
          !name.endsWith(".lock"),
        { message: "into is not a valid branch name" },
      )
      .nullish(),
    check: z.boolean().nullish(),
  }),
);

/** `role.worktree` 的保留值：每次运行为这个角色建一条独占的检出。 */
export const WORKFLOW_WORKTREE_AUTO = "auto";

export const workflowPromptStepSchema = lazySchema(() =>
  z.object({
    id: workflowId,
    kind: z.literal("prompt"),
    role: workflowId,
    prompt: promptText,
    after,
    expect: workflowStepExpectSchema.nullish(),
  }),
);

export const workflowCollectStepSchema = lazySchema(() =>
  z.object({
    id: workflowId,
    kind: z.literal("collect"),
    role: workflowId,
    from: z.array(workflowId).min(1).max(WORKFLOW_LIMITS.steps),
    prompt: promptText,
    after,
    verify: workflowVerifySchema.nullish(),
    maxRetries: z
      .number()
      .int()
      .min(0)
      .max(WORKFLOW_LIMITS.maxRetries)
      .nullish(),
    integrate: workflowIntegrateSchema.nullish(),
  }),
);

export const workflowGateStepSchema = lazySchema(() =>
  z.object({
    id: workflowId,
    kind: z.literal("gate"),
    label: z.string().min(1).max(160),
    after,
  }),
);

export const workflowStepSchema = lazySchema(() =>
  z.discriminatedUnion("kind", [
    workflowPromptStepSchema,
    workflowCollectStepSchema,
    workflowGateStepSchema,
  ]),
);

export const workflowSourceSchema = lazySchema(() =>
  z.object({
    boardId: z.string().nullish(),
    nodeIds: z.array(z.string()).max(64).nullish(),
    proposedBy: z.string().max(64).nullish(),
    sessionId: z.string().max(200).nullish(),
  }),
);

/**
 * The draft JSON (contract §15.1). A template's body is the same shape.
 * `version` is the format number (v2 writes 2, any integer >= 1 is read); the
 * template revision lives in the template row (`baseVersion`).
 */
export const workflowDraftSchema = lazySchema(() =>
  z
    .object({
      version: z.number().int().min(1),
      title: z.string().min(1).max(WORKFLOW_LIMITS.title),
      params: z
        .array(workflowParamSchema)
        .max(WORKFLOW_LIMITS.params)
        .default([]),
      roles: z.array(workflowRoleSchema).min(1).max(WORKFLOW_LIMITS.roles),
      links: z.array(workflowLinkSchema).max(WORKFLOW_LIMITS.links).default([]),
      steps: z.array(workflowStepSchema).min(1).max(WORKFLOW_LIMITS.steps),
      source: workflowSourceSchema.nullish(),
      description: z.string().max(WORKFLOW_LIMITS.description).nullish(),
      contract: workflowContractSchema.nullish(),
    })
    .superRefine((draft, context) => {
      const issue = (message: string, path: (string | number)[]) =>
        context.addIssue({ code: "custom", message, path });
      const unique = (ids: string[], where: string) => {
        const seen = new Set<string>();
        ids.forEach((id, index) => {
          if (seen.has(id))
            issue(`duplicate ${where} id ${id}`, [where, index]);
          seen.add(id);
        });
        return seen;
      };
      unique(
        draft.params.map((param) => param.name),
        "params",
      );
      const roles = unique(
        draft.roles.map((role) => role.id),
        "roles",
      );
      const steps = unique(
        draft.steps.map((step) => step.id),
        "steps",
      );
      for (const roleId of Object.keys(draft.contract?.owns ?? {})) {
        if (!roles.has(roleId))
          issue(`unknown role ${roleId} in owns`, ["contract", "owns", roleId]);
      }
      draft.links.forEach((link, index) => {
        if (
          !roles.has(link.from) ||
          !roles.has(link.to) ||
          link.from === link.to
        )
          issue("link must join two different roles", ["links", index]);
      });
      draft.steps.forEach((step, index) => {
        if (step.kind !== "gate" && !roles.has(step.role))
          issue(`unknown role ${step.role}`, ["steps", index, "role"]);
        for (const id of step.after) {
          if (!steps.has(id) || id === step.id)
            issue(`unknown step ${id} in after`, ["steps", index, "after"]);
        }
        if (step.kind === "collect") {
          if (step.maxRetries != null && !step.verify)
            issue("maxRetries needs verify", ["steps", index, "maxRetries"]);
          for (const id of step.from) {
            if (!step.after.includes(id))
              issue(`collect source ${id} must be in after`, [
                "steps",
                index,
                "from",
              ]);
          }
        }
      });
      if (hasCycle(draft.steps)) issue("after has a cycle", ["steps"]);
      checkIntegrate(draft, issue);
    }),
);

type DraftLike = {
  roles: {
    id: string;
    worktree?: string | null | undefined;
    permissionMode?: string | null | undefined;
  }[];
  steps: (
    | {
        id: string;
        kind: "prompt";
        role: string;
        expect?: { commit?: boolean | null | undefined } | null | undefined;
      }
    | {
        id: string;
        kind: "collect";
        from: string[];
        integrate?: { into?: string | null | undefined } | null | undefined;
      }
    | { id: string; kind: "gate" }
  )[];
};

/** `collect.integrate` 的模板级规则；与 core `draft.ts::checkIntegrate` 同一份。 */
function checkIntegrate(
  draft: DraftLike,
  issue: (message: string, path: (string | number)[]) => void,
): void {
  const roleOf = new Map(draft.roles.map((role) => [role.id, role]));
  const collects = draft.steps.flatMap((step, index) =>
    step.kind === "collect" && step.integrate != null ? [{ step, index }] : [],
  );
  if (
    new Set(collects.map(({ step }) => step.integrate?.into ?? "")).size > 1
  ) {
    issue("all integrate.into in a template must be equal", ["steps"]);
  }
  for (const { step, index } of collects) {
    const seen = new Set<string>();
    let merged = 0;
    for (const id of step.from) {
      const source = draft.steps.find((entry) => entry.id === id);
      if (source?.kind !== "prompt" || source.expect === null) continue;
      const role = roleOf.get(source.role);
      if (role === undefined) continue;
      const explicit = source.expect?.commit === true;
      const byDefault =
        source.expect === undefined &&
        role.worktree != null &&
        role.permissionMode !== "plan";
      if (!explicit && !byDefault) continue;
      merged += 1;
      const path = ["steps", index, "from"];
      if (role.worktree == null)
        issue(`role ${role.id} needs "worktree": "auto"`, path);
      if (role.permissionMode === "plan")
        issue(`role ${role.id} is read-only`, path);
      if (seen.has(role.id)) issue(`role ${role.id} appears twice`, path);
      seen.add(role.id);
      if (
        role.worktree != null &&
        role.worktree !== WORKFLOW_WORKTREE_AUTO &&
        draft.roles.some(
          (other) => other.id !== role.id && other.worktree === role.worktree,
        )
      ) {
        issue(`worktree of role ${role.id} is shared`, path);
      }
    }
    if (merged === 0)
      issue("integrate needs a committing prompt step in from", [
        "steps",
        index,
        "integrate",
      ]);
  }
}

function hasCycle(
  steps: readonly { readonly id: string; readonly after: readonly string[] }[],
): boolean {
  const edges = new Map(steps.map((step) => [step.id, step.after]));
  const state = new Map<string, 1 | 2>();
  const visit = (id: string): boolean => {
    const mark = state.get(id);
    if (mark === 2) return false;
    if (mark === 1) return true;
    state.set(id, 1);
    for (const next of edges.get(id) ?? []) {
      if (edges.has(next) && visit(next)) return true;
    }
    state.set(id, 2);
    return false;
  };
  return steps.some((step) => visit(step.id));
}

export type WorkflowDraft = z.infer<typeof workflowDraftSchema>;
export type WorkflowStep = z.infer<typeof workflowStepSchema>;
export type WorkflowRole = z.infer<typeof workflowRoleSchema>;

/* ------------------------------- §15.2 ------------------------------------ */

export const WORKFLOW_DRAFT_STATUSES = [
  "pending",
  "confirmed",
  "discarded",
] as const;

export const workflowDraftRowSchema = lazySchema(() =>
  z.object({
    id: z.string(),
    workspaceId: z.string(),
    boardId: z.string(),
    proposerNodeId: z.string().nullable(),
    status: z.enum(WORKFLOW_DRAFT_STATUSES),
    templateId: z.string().nullable(),
    draft: workflowDraftSchema,
    createdAt: z.string(),
    updatedAt: z.string(),
  }),
);

export const workflowTemplateSchema = lazySchema(() =>
  z.object({
    id: z.string(),
    name: z.string(),
    version: z.number().int().min(1),
    createdFromDraft: z.string().nullable(),
    /** 来自哪份项目级工作流文件；旧服务器不带。 */
    fileRef: z.string().nullable().optional(),
    template: workflowDraftSchema,
    createdAt: z.string(),
    updatedAt: z.string(),
  }),
);

/* ------------------------------- §15.3 ------------------------------------ */

export const WORKFLOW_RUN_STATUSES = [
  "running",
  "waiting",
  "succeeded",
  "failed",
  "cancelled",
] as const;

export const WORKFLOW_STEP_STATUSES = [
  "pending",
  "running",
  "waiting",
  "done",
  "failed",
  "skipped",
  "cancelled",
] as const;

export const WORKFLOW_GATE_DECISIONS = ["approve", "reject"] as const;

export const workflowStepOutputSchema = lazySchema(() =>
  z.object({
    key: z.string(),
    body: z.string(),
    at: z.string(),
    /** The node the `post` was addressed to. */
    target: z.string(),
  }),
);

export const workflowStepVerdictSchema = lazySchema(() =>
  z.object({
    pass: z.boolean(),
    issues: z.array(
      z.object({
        role: z.string().nullable(),
        text: z.string().max(WORKFLOW_LIMITS.verdictIssue),
      }),
    ),
  }),
);

export const workflowStepDeliverySchema = lazySchema(() =>
  z.object({
    item: z.string(),
    headOid: z.string().nullable(),
    warnings: z.number().int().min(0),
  }),
);

export const workflowStepIntegrationSchema = lazySchema(() =>
  z.object({
    run: z.string(),
    branch: z.string(),
    head: z.string(),
    status: z.enum(["merged", "partial", "conflicted"]),
    merged: z.number().int().min(0),
    total: z.number().int().min(0),
    check: z
      .object({ exitCode: z.number().int().nullable(), timedOut: z.boolean() })
      .nullable(),
    waived: z.boolean(),
  }),
);

export const workflowRunStepSchema = lazySchema(() =>
  z.object({
    stepId: z.string(),
    kind: workflowStepKindSchema,
    role: z.string().nullable(),
    status: z.enum(WORKFLOW_STEP_STATUSES),
    nodeId: z.string().nullable(),
    startedAt: z.string().nullable(),
    endedAt: z.string().nullable(),
    reason: z.string().nullable(),
    outputs: z.array(workflowStepOutputSchema),
    decision: z.enum(WORKFLOW_GATE_DECISIONS).nullable(),
    note: z.string().nullable(),
    /** 验证退回的轮次（0 起）；旧服务器不带。 */
    round: z.number().int().min(0).optional(),
    /** 最近一次验证结论；旧服务器不带。 */
    verdict: workflowStepVerdictSchema.nullable().optional(),
    /** 交付结果与汇合结果（契约 §142）；没有就不带。 */
    delivery: workflowStepDeliverySchema.optional(),
    integration: workflowStepIntegrationSchema.optional(),
  }),
);

export const workflowRunSchema = lazySchema(() =>
  z.object({
    id: z.string(),
    templateId: z.string(),
    templateVersion: z.number().int(),
    title: z.string(),
    workspaceId: z.string(),
    boardId: z.string(),
    frameId: z.string().nullable(),
    params: z.record(z.string(), z.string()),
    status: z.enum(WORKFLOW_RUN_STATUSES),
    reason: z.string().nullable(),
    roles: z.record(z.string(), z.string()),
    startedAt: z.string(),
    endedAt: z.string().nullable(),
    steps: z.array(workflowRunStepSchema),
  }),
);

export type WorkflowRunJson = z.infer<typeof workflowRunSchema>;
export type WorkflowRunStepJson = z.infer<typeof workflowRunStepSchema>;
export type WorkflowTemplateJson = z.infer<typeof workflowTemplateSchema>;
export type WorkflowDraftRow = z.infer<typeof workflowDraftRowSchema>;

/** `workflow_task_runs` (§15.5 is G2-4's; the row shape is defined here). */
export const WORKFLOW_TASK_RUN_STATUSES = [
  "running",
  "done",
  "failed",
  "stopped",
] as const;

/**
 * 工作项账本（契约 §90，#682）：成员 `canvas report` 的五种状态，与由事实推出
 * 的阶段。阶段按「需要人」优先排好：`person/*` 在前。
 */
export const WORK_ITEM_REPORT_STATES = [
  "progress",
  "waiting",
  "ready",
  "blocked",
  "failed",
] as const;
export type WorkItemReportState = (typeof WORK_ITEM_REPORT_STATES)[number];

export const WORK_ITEM_STAGES = [
  "person/delivery",
  "person/answer",
  "person/review",
  "person/blocked",
  "person/failed",
  "working/queued",
  "idle",
  "working",
  /** 自己开的 PR 合并或关闭后这一项结束（§103.4）。 */
  "done",
] as const;
export type WorkItemStage = (typeof WORK_ITEM_STAGES)[number];

export const workItemReportSchema = lazySchema(() =>
  z.object({
    state: z.enum(WORK_ITEM_REPORT_STATES),
    summary: z.string(),
    at: z.string(),
  }),
);

export const workItemAttentionSchema = lazySchema(() =>
  z.object({
    question: z.string(),
    raisedAt: z.string(),
  }),
);

/** 协调者经 `canvas notify` 对人说的最新一句话（§101.2）：页面显示在成员行下面。 */
export const workItemReplySchema = lazySchema(() =>
  z.object({
    purpose: z.enum(["answer", "result", "attention"]),
    text: z.string(),
    at: z.string(),
    read: z.boolean(),
  }),
);

/**
 * 工作项的交付要求、归属与缺省 worktree（契约 §N，Armadra#1121）：派发时一次写入，
 * 之后不改。`commit` / `files` / `note` 全为假或空时算没声明交付要求。
 */
export const WORK_ITEM_ACCESS = ["write", "read"] as const;
export type WorkItemAccess = (typeof WORK_ITEM_ACCESS)[number];

export const workItemExpectSchema = lazySchema(() =>
  z.object({
    commit: z.boolean(),
    files: z.array(z.string()),
    note: z.boolean(),
    owns: z.array(z.string()),
    access: z.enum(WORK_ITEM_ACCESS),
    /** 成员干活的绝对目录（本机）；远端工作区为 null。 */
    cwd: z.string().nullable(),
    /** 提交 oid；非 git、远端为 null。 */
    baseline: z.string().nullable(),
    /** 派发时 cwd 所在的分支；有自己的 worktree 时是 `armadra/<名字>`。 */
    branch: z.string().nullable(),
    worktree: z
      .object({
        relative: z.string(),
        own: z.boolean(),
        carried: z.boolean(),
        carryReason: z.string().optional(),
      })
      .nullable(),
  }),
);
export type WorkItemExpect = z.infer<typeof workItemExpectSchema>;

/** 交付校验的结果与「未报告」状态（B2 写入；B1 只定形状）。 */
export const workItemDeliverySchema = lazySchema(() =>
  z.object({
    accepted: z.boolean(),
    at: z.string(),
    via: z.enum(["report", "post"]),
    headOid: z.string().nullable(),
    attempts: z.number().int().nonnegative(),
    checks: z.array(
      z.object({
        name: z.enum(["commit", "files", "note"]),
        status: z.enum(["passed", "failed", "skipped"]),
        code: z.string().optional(),
        detail: z.string().optional(),
        paths: z.array(z.string()).optional(),
      }),
    ),
    warnings: z.array(
      z.object({
        code: z.string(),
        detail: z.string(),
        paths: z.array(z.string()).optional(),
      }),
    ),
    declared: z.enum(["failed", "blocked"]).optional(),
    unreported: z
      .object({
        remindedAt: z.string(),
        escalatedAt: z.string().optional(),
      })
      .optional(),
  }),
);
export type WorkItemDelivery = z.infer<typeof workItemDeliverySchema>;

export const workflowTaskRunSchema = lazySchema(() =>
  z.object({
    taskId: z.string(),
    coordinatorNodeId: z.string(),
    runnerId: z.string(),
    nodeId: z.string(),
    status: z.enum(WORKFLOW_TASK_RUN_STATUSES),
    startedAt: z.string(),
    endedAt: z.string().nullable(),
    result: z.unknown().nullable(),
  }),
);

/* ------------------------------- §15.4 ------------------------------------ */

export const workflowDraftEventSchema = lazySchema(() =>
  z.object({
    type: z.literal("workflow.draft"),
    draftId: z.string(),
    boardId: z.string(),
    status: z.enum(WORKFLOW_DRAFT_STATUSES),
  }),
);

export const workflowRunEventSchema = lazySchema(() =>
  z.object({
    type: z.literal("workflow.run"),
    runId: z.string(),
    boardId: z.string(),
    status: z.enum(WORKFLOW_RUN_STATUSES),
    stepId: z.string().optional(),
    stepStatus: z.enum(WORKFLOW_STEP_STATUSES).optional(),
    round: z.number().int().min(0).optional(),
  }),
);

export const workflowGateEventSchema = lazySchema(() =>
  z.object({
    type: z.literal("workflow.gate"),
    runId: z.string(),
    boardId: z.string(),
    stepId: z.string(),
    label: z.string(),
    state: z.enum(["waiting", "approved", "rejected", "cancelled"]),
    /** 运行的 Frame（推送深链打开它）。 */
    nodeId: z.string().optional(),
    /** 升级成关卡的原因（`verifyFailed` / `verdictMissing`）。 */
    reason: z.string().optional(),
  }),
);

/** 协调者分派出去的任务换了状态（§15.4、§15.7）；不带正文。 */
export const workflowTaskEventSchema = lazySchema(() =>
  z.object({
    type: z.literal("workflow.task"),
    taskId: z.string(),
    boardId: z.string(),
    coordinatorNodeId: z.string(),
    nodeId: z.string(),
    status: z.enum(["running", "done", "failed", "stopped"]),
  }),
);

/** 一次运行的汇合状态变了（§138）；不带文件与正文。 */
export const INTEGRATION_STATUSES = [
  "idle",
  "merged",
  "partial",
  "conflicted",
] as const;
export const INTEGRATION_ITEM_STATES = [
  "pending",
  "merged",
  "conflicted",
  "skipped",
] as const;

export const workflowIntegrationEventSchema = lazySchema(() =>
  z.object({
    type: z.literal("workflow.integration"),
    runId: z.string(),
    boardId: z.string(),
    status: z.enum(INTEGRATION_STATUSES),
    headOid: z.string(),
  }),
);

/** 汇合里的一个工作项（§138.5）。 */
export const integrationItemSchema = lazySchema(() =>
  z.object({
    taskId: z.string(),
    branch: z.string().nullable(),
    state: z.enum(INTEGRATION_ITEM_STATES),
    reason: z.string().nullable(),
    mergeOid: z.string().nullable(),
    files: z.array(z.string()),
  }),
);

/** 一次运行的汇合记录（§138.5）：集成分支、当前提交、检查结果与各项。 */
export const integrationRunSchema = lazySchema(() =>
  z.object({
    runId: z.string(),
    branch: z.string(),
    worktree: z.string(),
    baseOid: z.string(),
    headOid: z.string(),
    status: z.enum(INTEGRATION_STATUSES),
    check: z
      .object({
        exitCode: z.number().int().nullable(),
        durationMs: z.number().int().nonnegative(),
        timedOut: z.boolean(),
        headOid: z.string(),
        at: z.string(),
      })
      .nullable(),
    updatedAt: z.string(),
    items: z.array(integrationItemSchema),
  }),
);
export type IntegrationRunWire = z.infer<typeof integrationRunSchema>;

/** 协调者经 `canvas notify` 对人说了一句话（§101）；不带 `--text`。 */
export const workflowReplyEventSchema = lazySchema(() =>
  z.object({
    type: z.literal("workflow.reply"),
    replyId: z.string(),
    taskId: z.string(),
    boardId: z.string(),
    coordinatorNodeId: z.string(),
    nodeId: z.string(),
    purpose: z.enum(["answer", "result", "attention"]),
  }),
);

/**
 * 协调者的来源里出了新候选、候选有了判定、复核或接单（§104.4）；不带标题与正文。
 * 页面据此重读来源与候选。
 */
export const workflowIntakeEventSchema = lazySchema(() =>
  z.object({
    type: z.literal("workflow.intake"),
    boardId: z.string(),
    coordinatorNodeId: z.string(),
    candidateId: z.string(),
    sourceId: z.string(),
  }),
);

/* ------------------------------- §15.6 ------------------------------------ */

/** 自动化目标的种类名（`/api/automations/*` 的 `target.kind`）。 */
export const WORKFLOW_RUN_TARGET_KIND = "AUTOMATION_TARGET_KIND_WORKFLOW_RUN";

/**
 * 自动化目标 `WORKFLOW_RUN` 的 `target.workflowRun`：起哪个模板的哪一版、在哪块
 * 画布上。`templateVersion` 给 0 表示「定义时的当前版」，core 存成具体的数；
 * 之后模板改过，计划到点按 `TARGET_UNSUPPORTED` 跳过，要人重新存，或经
 * `POST /api/workflows/templates/{id}/upgrade-schedules` 升到新版本。
 */
export const workflowRunTargetSchema = lazySchema(() =>
  z.object({
    templateId: z.string().min(1).max(128),
    templateVersion: z.number().int().min(0),
    boardId: z.string().min(1).max(128),
  }),
);

export type WorkflowRunTarget = z.infer<typeof workflowRunTargetSchema>;

/** 这种计划的载荷：`{"params":{名字:值}}` 的 UTF-8（参数按模板校验）。 */
export const workflowRunPayloadSchema = lazySchema(() =>
  z.object({
    params: z
      .record(
        z.string().regex(WORKFLOW_PARAM_PATTERN),
        z.string().max(WORKFLOW_LIMITS.paramValue),
      )
      .default({}),
  }),
);

export type WorkflowRunPayload = z.infer<typeof workflowRunPayloadSchema>;

/** 计划载荷的文本：键按名字排好，同样的参数总是同一份字节（同一个摘要）。 */
export function workflowRunPayload(params: Record<string, string>): string {
  const sorted: Record<string, string> = {};
  for (const name of Object.keys(params).sort()) {
    sorted[name] = params[name] as string;
  }
  return JSON.stringify({ params: sorted });
}

/** 收据里与工作流目标有关的理由码（`automation_runs.reasonCode`）。 */
export const WORKFLOW_RUN_REASONS = [
  "WORKFLOW_RUNNING",
  "WORKFLOW_WAITING",
  "WORKFLOW_SUCCEEDED",
  "WORKFLOW_FAILED",
  "WORKFLOW_CANCELLED",
] as const;

/* ------------------------- §15.6 模板升级（G5-08） ------------------------- */

/**
 * 冻结在旧版本上的计划按新模板能不能直接升级：`compatible` 参数全部成立、
 * `missing_params` 新模板多了没有缺省值的参数、`param_mismatch` 存着的参数新模板
 * 不认了或代入后超长。`PUT /api/workflows/templates/{id}` 的 `frozenSchedules`。
 */
export const WORKFLOW_FROZEN_REASONS = [
  "compatible",
  "missing_params",
  "param_mismatch",
] as const;

export const workflowFrozenScheduleSchema = lazySchema(() =>
  z.object({
    scheduleId: z.string(),
    workspaceId: z.string(),
    templateVersion: z.number().int(),
    reason: z.enum(WORKFLOW_FROZEN_REASONS),
    missingParams: z.array(z.string()),
    unknownParams: z.array(z.string()),
  }),
);

export type WorkflowFrozenSchedule = z.infer<
  typeof workflowFrozenScheduleSchema
>;

/** `POST /api/workflows/templates/{id}/upgrade-schedules` 的答复。 */
export const workflowUpgradeResultSchema = lazySchema(() =>
  z.object({
    upgraded: z.array(
      z.object({ scheduleId: z.string(), revision: z.number().int() }),
    ),
    frozen: z.array(
      z.object({
        scheduleId: z.string(),
        reason: z.enum([
          ...WORKFLOW_FROZEN_REASONS,
          "not_found",
          "forbidden",
          "conflict",
          "failed",
        ]),
        missingParams: z.array(z.string()),
        unknownParams: z.array(z.string()),
      }),
    ),
  }),
);

export type WorkflowUpgradeResult = z.infer<typeof workflowUpgradeResultSchema>;
