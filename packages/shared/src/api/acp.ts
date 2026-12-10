import { z } from "zod";

import {
  agentDriverSchema,
  agentIdSchema,
  permissionModeSchema,
} from "../domain/index.js";
import { catalogAgent } from "../agent-catalog/table.js";
import type { InstallSource } from "../agent-catalog/types.js";
import { MAX_ACP_ATTACHMENTS } from "./uploads.js";
import { lazySchema } from "../lazy-schema.js";

/**
 * ACP — the Agent Client Protocol surface (contract §14,
 * docs/design/acp-session-view.md). §14.1 is G1-4's; the session, event and
 * approval shapes below (§14.2–§14.4) follow design §9.2 and are what the
 * session view (G1-6) reads. G2-1 serves them and writes the contract text.
 *
 * Every wire object is `looseObject`: the protocol is younger than this file,
 * and a field an adapter adds must not make the page drop a whole frame.
 */

/** How a CLI speaks ACP: its own entry point, an official adapter, or the bridge bundled with ama. */
export const ACP_SUPPORT = ["native", "official", "bundled"] as const;
export const acpSupportSchema = lazySchema(() => z.enum(ACP_SUPPORT));

/** Which ACP method resumes a session across processes; `none` = start a new one. */
export const ACP_RESUME = ["load", "resume", "none"] as const;
export const acpResumeSchema = lazySchema(() => z.enum(ACP_RESUME));

/**
 * An authentication method the agent declared in `initialize`. A `terminal`
 * method is run by the host (the adapter command with the method's own
 * arguments); its `args` / `env` never leave the core.
 */
export const acpAuthMethodInfoSchema = lazySchema(() =>
  z.looseObject({
    id: z.string(),
    name: z.string(),
    description: z.string().optional(),
    type: z.enum(["agent", "terminal"]),
    /** Whether this core can run the method (false on an older client). */
    supported: z.boolean().optional(),
  }),
);

/**
 * What the agent said in its last `initialize` (contract §14.1). Only present
 * after the adapter has been started or probed once; the list never starts one.
 */
export const agentAcpCapabilitiesSchema = lazySchema(() =>
  z.looseObject({
    load: z.boolean(),
    resume: z.boolean(),
    /** `session/list`: the agent can list its own sessions. */
    list: z.boolean(),
    /** `session/close`. */
    close: z.boolean(),
    logout: z.boolean(),
    image: z.boolean(),
    audio: z.boolean(),
    embeddedContext: z.boolean(),
    mcpHttp: z.boolean(),
    mcpSse: z.boolean(),
    authMethods: z.array(acpAuthMethodInfoSchema),
  }),
);

/** The `acp` field of a `GET /api/agents` row (contract §14.1). */
export const agentAcpInfoSchema = lazySchema(() =>
  z.looseObject({
    support: acpSupportSchema,
    /** Program looked up on the augmented PATH (`opencode`, `codex-acp`, …). */
    program: z.string(),
    installed: z.boolean(),
    version: z.string().optional(),
    resume: acpResumeSchema,
    capabilities: agentAcpCapabilitiesSchema.optional(),
  }),
);

/* ----------------------- 适配器与 CLI 的安装（§39.7、§47） ----------------------- */

/**
 * 有独立 ACP 适配器包、可以由 core 代装的那几家：键是内置 Agent id，值是 npm
 * 包名。core 的安装只认这张表与 {@link AGENT_CLI_PACKAGES}（allowlist），页面的
 * 复制命令也从这里来。
 */
export const ACP_ADAPTER_PACKAGES = {
  claude: "@agentclientprotocol/claude-agent-acp",
  codex: "@agentclientprotocol/codex-acp",
} as const;

/**
 * 各家 CLI 自己的 npm 包（§47，自 1.22 起 core 也代装）。ACP 入口就是 CLI 本身的
 * 那几家（opencode / omp / copilot / ama）装了 CLI 即装了 ACP。
 */
export const AGENT_CLI_PACKAGES = {
  claude: "@anthropic-ai/claude-code",
  codex: "@openai/codex",
  opencode: "opencode-ai",
  pi: "@earendil-works/pi-coding-agent",
  omp: "@oh-my-pi/pi-coding-agent",
  copilot: "@github/copilot",
  ama: "@armadra/agent",
  grok: "@xai-official/grok",
} as const;

export type AcpAdapterAgentId = keyof typeof ACP_ADAPTER_PACKAGES;
export type AgentCliAgentId = keyof typeof AGENT_CLI_PACKAGES;

/** 装哪一样：适配器包，还是 CLI 本身（§47）。 */
export const ADAPTER_INSTALL_TARGETS = ["adapter", "cli"] as const;
export type AdapterInstallTarget = (typeof ADAPTER_INSTALL_TARGETS)[number];

function has(table: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(table, key);
}

/** 这家能不能由 core 代装适配器。 */
export function acpAdapterInstallable(
  agentId: string,
): agentId is AcpAdapterAgentId {
  return has(ACP_ADAPTER_PACKAGES, agentId);
}

/** 这家的 CLI 能不能由 core 代装。 */
export function agentCliInstallable(
  agentId: string,
): agentId is AgentCliAgentId {
  return has(AGENT_CLI_PACKAGES, agentId);
}

/** 这家这一样的 npm 包；表里没有答 `null`。 */
export function installablePackage(
  agentId: string,
  target: AdapterInstallTarget,
): string | null {
  if (target === "cli") {
    return agentCliInstallable(agentId) ? AGENT_CLI_PACKAGES[agentId] : null;
  }
  return acpAdapterInstallable(agentId) ? ACP_ADAPTER_PACKAGES[agentId] : null;
}

/**
 * 这家由 core 代装时用哪个来源（设计 §5.4）：内置家答 CLI 表里的 npm 包（安装方式
 * 不变，不加 `--ignore-scripts`，故 `ignoreScripts: false`）；目录家答条目里第一个
 * 本机可用的来源，`detect` 不算。给了 `hostKey`（`<platform>-<arch>`，如
 * `darwin-arm64`）时，没有本机资产的归档来源跳过；不给就不按平台筛。没有答 `null`。
 */
export function installSourceFor(
  agentId: string,
  hostKey?: string,
): Exclude<InstallSource, { readonly kind: "detect" }> | null {
  const entry = catalogAgent(agentId);
  if (entry !== undefined) {
    for (const source of entry.install) {
      if (source.kind === "detect") continue;
      if (
        source.kind === "archive" &&
        hostKey !== undefined &&
        !Object.prototype.hasOwnProperty.call(source.assets, hostKey)
      ) {
        continue;
      }
      return source;
    }
    return null;
  }
  const name = installablePackage(agentId, "cli");
  return name === null
    ? null
    : {
        kind: "npm",
        package: name,
        ignoreScripts: false,
        scriptsReason: "内置家的安装方式不变（设计 Q6）",
      };
}

/**
 * 复制给用户的安装命令：给了 `target` 就是那一样；不给时先适配器、再 CLI（新建
 * 向导的口径：缺的是 ACP 入口）。表里都没有的答 `null`。
 */
export function acpInstallCommand(
  agentId: string,
  target?: AdapterInstallTarget,
): string | null {
  const name =
    target === undefined
      ? (installablePackage(agentId, "adapter") ??
        installablePackage(agentId, "cli"))
      : installablePackage(agentId, target);
  return name === null ? null : `npm i -g ${name}`;
}

/**
 * 「在画布中创建 Agent」能不能用（§48，`agents.integration` 的 `canvasAgents`）。
 * `terminal` 是终端驱动（注入的 `armadra-hook canvas open-agent / team`），`acp`
 * 是会话视图（MCP 工具或 ama 的宿主 runners）；这家没有 ACP 入口时 `acp` 是
 * `none`。`reasons` 是两边缺的东西，页面据此给修复动作。
 */
export const CANVAS_AGENT_STATES = [
  "available",
  "limited",
  "unavailable",
] as const;
export const CANVAS_AGENT_REASONS = [
  "hook_missing",
  "skill_missing",
  "launcher_limited",
  "cli_missing",
  "acp_missing",
  "mcp_not_wired",
  "client_without_mcp",
  "no_injection",
  "no_terminal_driver",
] as const;
export const canvasAgentsSchema = lazySchema(() =>
  z.looseObject({
    terminal: z.enum(CANVAS_AGENT_STATES),
    acp: z.enum([...CANVAS_AGENT_STATES, "none"]),
    reasons: z.array(z.string()).default([]),
  }),
);
export type CanvasAgentState = (typeof CANVAS_AGENT_STATES)[number];
export type CanvasAgentReason = (typeof CANVAS_AGENT_REASONS)[number];
export type CanvasAgents = z.infer<typeof canvasAgentsSchema>;

export const ADAPTER_INSTALL_STATES = [
  "idle",
  "running",
  "succeeded",
  "failed",
] as const;

/**
 * 一次安装结束时的失败码（不是 HTTP 拒绝，是任务的结果）：
 * `adapter_install_failed` npm 非零退出或起不来；`adapter_install_timeout`
 * 超时被结束；`adapter_install_missing` npm 说成功了，但补齐过的 PATH 上仍找
 * 不到适配器程序（全局目录不在 PATH 上）。目录家（设计 §5）另有四个：
 * `node_outdated` 这家要的 Node 比 npm 旁边那个新（`details: { installed, required }`，
 * 不装）；`install_unsupported_platform` 归档没有本机 `<platform>-<arch>` 的资产；
 * `install_checksum_mismatch` 下载的文件与条目里的 sha256 不等（已删，没解包）；
 * `install_verify_failed` 装完 `--version` 起不来或 `bin` 不存在（已回滚）。
 */
export const ADAPTER_INSTALL_FAILURES = [
  "adapter_install_failed",
  "adapter_install_timeout",
  "adapter_install_missing",
  "node_outdated",
  "install_unsupported_platform",
  "install_checksum_mismatch",
  "install_verify_failed",
] as const;

/** 一次安装用的来源；老 core 不带。 */
export const ADAPTER_INSTALL_SOURCES = ["npm", "archive"] as const;

/** 一家一样东西的安装任务（`agents.installAdapter` / `agents.adapterInstall`）。 */
export const adapterInstallJobSchema = lazySchema(() =>
  z.looseObject({
    agentId: z.string(),
    state: z.enum(ADAPTER_INSTALL_STATES),
    package: z.string(),
    /** 装的是哪一样；1.22 之前的 core 不带，按 `adapter` 读。 */
    target: z.enum(ADAPTER_INSTALL_TARGETS).optional(),
    reinstall: z.boolean().optional(),
    /** 这次用的来源（`npm` / `archive`）；老 core 不带，按 `npm` 读。 */
    source: z.enum(ADAPTER_INSTALL_SOURCES).optional(),
    /** 归档的下载进度（已下字节 / 总字节，总数未知时缺席）。 */
    progress: z
      .looseObject({
        downloaded: z.number(),
        total: z.number().optional(),
      })
      .optional(),
    /** 这次是「恢复上一版本」。 */
    rollback: z.boolean().optional(),
    /** 开始前已装的版本；拿不到就缺席，页面也就没有「恢复上一版本」。 */
    previousVersion: z.string().optional(),
    startedAt: z.string().optional(),
    endedAt: z.string().optional(),
    exitCode: z.number().nullable().optional(),
    /** 输出的最后几行，去掉控制字符并脱敏；只在内存里，不落盘、不进日志。 */
    output: z.array(z.string()),
    /** 结束后重新探测的结果。 */
    installed: z.boolean().optional(),
    failure: z
      .looseObject({
        code: z.enum(ADAPTER_INSTALL_FAILURES),
        message: z.string(),
        /** `node_outdated` 的 `{ installed, required }` 等。 */
        details: z.record(z.string(), z.string()).optional(),
      })
      .optional(),
  }),
);

export type AdapterInstallState = (typeof ADAPTER_INSTALL_STATES)[number];
export type AdapterInstallFailure = (typeof ADAPTER_INSTALL_FAILURES)[number];
export type AdapterInstallJob = z.infer<typeof adapterInstallJobSchema>;

/* ------------------------------ ACP payloads ------------------------------ */

/**
 * One ACP content block. `text`, `image`, `resource_link` and an embedded
 * `resource` are drawn (§49); any other type is kept as is.
 */
export const acpContentBlockSchema = lazySchema(() =>
  z.looseObject({
    type: z.string(),
    text: z.string().optional(),
    /** `image` (base64 `data`) and `resource_link`. */
    mimeType: z.string().nullish(),
    data: z.string().optional(),
    /** `image` (optional) and `resource_link`. */
    uri: z.string().nullish(),
    name: z.string().optional(),
    title: z.string().nullish(),
    /** An embedded `resource`: `{ uri, text?, blob?, mimeType? }`. */
    resource: z
      .looseObject({
        uri: z.string(),
        text: z.string().optional(),
        mimeType: z.string().nullish(),
      })
      .optional(),
  }),
);

export const ACP_TOOL_KINDS = [
  "read",
  "edit",
  "delete",
  "move",
  "search",
  "execute",
  "think",
  "fetch",
  "switch_mode",
  "other",
] as const;
export const acpToolKindSchema = lazySchema(() => z.enum(ACP_TOOL_KINDS));

export const ACP_TOOL_CALL_STATUSES = [
  "pending",
  "in_progress",
  "completed",
  "failed",
] as const;
export const acpToolCallStatusSchema = lazySchema(() =>
  z.enum(ACP_TOOL_CALL_STATUSES),
);

/** `tool_call.content[]`: a content block, a file diff, or a terminal id. */
export const acpToolCallContentSchema = lazySchema(() =>
  z.union([
    z.looseObject({
      type: z.literal("content"),
      content: acpContentBlockSchema,
    }),
    z.looseObject({
      type: z.literal("diff"),
      path: z.string(),
      oldText: z.string().nullish(),
      newText: z.string(),
    }),
    z.looseObject({ type: z.literal("terminal"), terminalId: z.string() }),
  ]),
);

export const acpToolCallLocationSchema = lazySchema(() =>
  z.looseObject({
    path: z.string(),
    line: z.number().int().nullish(),
  }),
);

/**
 * A `tool_call` / `tool_call_update` body, and the `toolCall` of a permission
 * request. Everything but the id may be absent on an update; an unknown kind
 * or status is kept as absent rather than failing the frame.
 */
export const acpToolCallSchema = lazySchema(() =>
  z.looseObject({
    toolCallId: z.string(),
    title: z.string().optional(),
    kind: acpToolKindSchema.optional().catch(undefined),
    status: acpToolCallStatusSchema.optional().catch(undefined),
    content: z.array(acpToolCallContentSchema).optional(),
    locations: z.array(acpToolCallLocationSchema).optional(),
    rawInput: z.unknown().optional(),
    rawOutput: z.unknown().optional(),
  }),
);

export const ACP_PERMISSION_OPTION_KINDS = [
  "allow_once",
  "allow_always",
  "reject_once",
  "reject_always",
] as const;
export const acpPermissionOptionKindSchema = lazySchema(() =>
  z.enum(ACP_PERMISSION_OPTION_KINDS),
);

export const acpPermissionOptionSchema = lazySchema(() =>
  z.looseObject({
    optionId: z.string(),
    name: z.string(),
    kind: acpPermissionOptionKindSchema,
  }),
);

export const acpSessionModeSchema = lazySchema(() =>
  z.looseObject({
    id: z.string(),
    name: z.string(),
    description: z.string().nullish(),
  }),
);

export const acpModeStateSchema = lazySchema(() =>
  z.looseObject({
    currentModeId: z.string(),
    availableModes: z.array(acpSessionModeSchema),
  }),
);

export const acpPlanEntrySchema = lazySchema(() =>
  z.looseObject({
    content: z.string(),
    priority: z.string().optional(),
    status: z.string().optional(),
  }),
);

/** `usage_update` (§49): context window use; `cost` when the agent reports it. */
export const acpUsageSchema = lazySchema(() =>
  z.looseObject({
    used: z.number(),
    size: z.number(),
    cost: z.looseObject({ amount: z.number(), currency: z.string() }).nullish(),
  }),
);

/** One entry of `available_commands_update` (§49). */
export const acpAvailableCommandSchema = lazySchema(() =>
  z.looseObject({
    name: z.string(),
    description: z.string().default(""),
    /** `input.hint`: what to type after the command. */
    hint: z.string().optional(),
  }),
);

export type AcpUsage = z.infer<typeof acpUsageSchema>;
export type AcpAvailableCommand = z.infer<typeof acpAvailableCommandSchema>;

/**
 * `session/update`'s `update`, as the core forwards it verbatim. Only the
 * discriminator is required here; the page narrows each variant with the
 * schemas above and ignores the ones it does not draw.
 */
export const acpSessionUpdateSchema = lazySchema(() =>
  z.looseObject({
    sessionUpdate: z.string(),
  }),
);

export const ACP_STOP_REASONS = [
  "end_turn",
  "max_tokens",
  "max_turn_requests",
  "refusal",
  "cancelled",
] as const;
export const acpStopReasonSchema = lazySchema(() => z.enum(ACP_STOP_REASONS));

/* ------------------------------ §14.2 routes ------------------------------ */

/**
 * `POST /api/acp/sessions` → the session row (`terminalSessionSchema`,
 * `backend: "acp"`).
 */
export const createAcpSessionRequestSchema = lazySchema(() =>
  z.object({
    workspaceId: z.string(),
    nodeId: z.string(),
    cwd: z.string(),
    agentId: agentIdSchema,
    permissionMode: permissionModeSchema.optional(),
    model: z.string().optional(),
    /** The CLI's own session id to pick up again. */
    resume: z.string().optional(),
    /** The first prompt, sent once the session is open. */
    prompt: z.string().optional(),
  }),
);

/**
 * `POST /api/acp/sessions/{id}/prompt`. `clientTurnId` (§39.9) is the page's
 * own id for this turn: the same id on the same session is delivered once and
 * answers the same `turnId`, so a retry after a lost answer cannot send twice.
 */
export const acpPromptAttachmentSchema = lazySchema(() =>
  z.object({
    /** An `agent-uploads` id (§56) on the session's core. */
    uploadId: z.string().regex(/^[0-9a-f]{32}$/),
  }),
);

/**
 * `attachments` (§56): uploads sent with the text — an image as an `image`
 * block (only when the agent declared `promptCapabilities.image`), any other
 * file as an embedded `resource` or a `resource_link`. With attachments the
 * text may be empty.
 */
export const acpPromptRequestSchema = lazySchema(() =>
  z
    .object({
      text: z.string(),
      clientTurnId: z.string().min(1).max(128).optional(),
      attachments: z
        .array(acpPromptAttachmentSchema)
        .max(MAX_ACP_ATTACHMENTS)
        .optional(),
    })
    .refine(
      (body) => body.text.trim() !== "" || (body.attachments?.length ?? 0) > 0,
      { message: "text or attachments are required", path: ["text"] },
    ),
);
export const acpPromptResponseSchema = lazySchema(() =>
  z.looseObject({ turnId: z.string() }),
);

/**
 * §39.9: one recent turn of a live session, as `…/log` lists it. `queued` has
 * not reached the agent yet, `running` is in flight, `ended` carries the same
 * outcome its `acp.turn` frame did.
 */
export const acpTurnRecordSchema = lazySchema(() =>
  z.looseObject({
    turnId: z.string(),
    clientTurnId: z.string().optional(),
    state: z.enum(["queued", "running", "ended"]),
    stopReason: z.string().optional(),
    error: z.looseObject({ code: z.string(), message: z.string() }).optional(),
  }),
);

/** `POST /api/acp/sessions/{id}/mode`. */
export const acpModeRequestSchema = lazySchema(() =>
  z.object({ modeId: z.string().min(1) }),
);

/**
 * A pending `session/request_permission`, as stored in
 * `agent_approvals.request_json` and as `agent.approval` carries it.
 */
export const acpPermissionRequestSchema = lazySchema(() =>
  z.looseObject({
    protocol: z.literal("acp"),
    toolCall: acpToolCallSchema,
    options: z.array(acpPermissionOptionSchema),
  }),
);

/** A pending permission listed with the log, so a reload can draw the card. */
export const acpPendingPermissionSchema = lazySchema(() =>
  acpPermissionRequestSchema.extend({
    pendingId: z.string(),
  }),
);

/* -------------------- §26.1 elicitation, §26.2 models -------------------- */

/** One field of an elicitation form: the flat primitive types the spec allows. */
export const acpElicitationFieldSchema = lazySchema(() =>
  z.union([
    z.looseObject({
      type: z.literal("string"),
      title: z.string().optional(),
      description: z.string().optional(),
      enum: z.array(z.string()).optional(),
      enumNames: z.array(z.string()).optional(),
      format: z.string().optional(),
      minLength: z.number().optional(),
      maxLength: z.number().optional(),
      default: z.string().optional(),
    }),
    z.looseObject({
      type: z.enum(["number", "integer"]),
      title: z.string().optional(),
      description: z.string().optional(),
      minimum: z.number().optional(),
      maximum: z.number().optional(),
      default: z.number().optional(),
    }),
    z.looseObject({
      type: z.literal("boolean"),
      title: z.string().optional(),
      description: z.string().optional(),
      default: z.boolean().optional(),
    }),
    /**
     * Multi-select: an array of the strings in `items.enum` (titles in
     * `items.enumNames`, the core folds `anyOf` / `oneOf` into this form).
     */
    z.looseObject({
      type: z.literal("array"),
      title: z.string().optional(),
      description: z.string().optional(),
      items: z.looseObject({
        enum: z.array(z.string()),
        enumNames: z.array(z.string()).optional(),
      }),
      minItems: z.number().optional(),
      maxItems: z.number().optional(),
      default: z.array(z.string()).optional(),
    }),
  ]),
);

export const acpElicitationFormSchema = lazySchema(() =>
  z.looseObject({
    type: z.literal("object"),
    properties: z.record(z.string(), acpElicitationFieldSchema),
    required: z.array(z.string()).optional(),
  }),
);

/**
 * An `elicitation/create` as the core stores it. `requestedSchema` is absent
 * when the agent sent a form the page cannot draw (only decline / cancel
 * remain); `url` only in `url` mode.
 */
export const acpElicitationSchema = lazySchema(() =>
  z.looseObject({
    message: z.string(),
    mode: z.enum(["form", "url"]).catch("form"),
    requestedSchema: acpElicitationFormSchema.optional(),
    url: z.string().optional(),
  }),
);

/**
 * A pending `elicitation/create`, as stored in `agent_approvals.request_json`
 * and as `agent.approval` carries it (contract §26.1).
 */
export const acpElicitationRequestSchema = lazySchema(() =>
  z.looseObject({
    protocol: z.literal("acp"),
    elicitation: acpElicitationSchema,
  }),
);

/** A pending elicitation listed with the log (`elicitations`). */
export const acpPendingElicitationSchema = lazySchema(() =>
  acpElicitationRequestSchema.extend({
    pendingId: z.string(),
  }),
);

export const ACP_ELICITATION_ACTIONS = ["accept", "decline", "cancel"] as const;
export const acpElicitationActionSchema = lazySchema(() =>
  z.enum(ACP_ELICITATION_ACTIONS),
);

/** The answer the agent receives; `content` only with `accept`. */
export const acpElicitationAnswerSchema = lazySchema(() =>
  z.object({
    action: acpElicitationActionSchema,
    content: z
      .record(
        z.string(),
        z.union([z.string(), z.number(), z.boolean(), z.array(z.string())]),
      )
      .optional(),
  }),
);

/**
 * `POST /api/approvals/{pendingId}/answer` for an elicitation: `decision` may
 * be left out (it follows from the action).
 */
export const acpElicitationAnswerRequestSchema = lazySchema(() =>
  z.object({
    decision: z.enum(["allow", "deny"]).optional(),
    elicitation: acpElicitationAnswerSchema,
  }),
);

export const acpModelSchema = lazySchema(() =>
  z.looseObject({
    modelId: z.string(),
    name: z.string(),
    description: z.string().nullish(),
  }),
);

/** The model catalog (same shape as `modes`). */
export const acpModelStateSchema = lazySchema(() =>
  z.looseObject({
    currentModelId: z.string(),
    availableModels: z.array(acpModelSchema),
  }),
);

/** `PUT /api/acp/sessions/{id}/model`. */
export const acpModelRequestSchema = lazySchema(() =>
  z.object({ modelId: z.string().min(1) }),
);

/** `PUT /api/acp/sessions/{id}/config`: set one session config option (select value or boolean). */
export const acpConfigOptionRequestSchema = lazySchema(() =>
  z.object({
    configId: z.string().min(1),
    value: z.union([z.string(), z.boolean()]),
  }),
);

/** §56: what the agent said it accepts in a prompt (`initialize`). */
export const acpPromptCapabilitiesSchema = lazySchema(() =>
  z.looseObject({
    image: z.boolean(),
    embeddedContext: z.boolean(),
  }),
);

/** `POST /api/acp/nodes/{nodeId}/driver` (design §4.2). */
export const acpDriverRequestSchema = lazySchema(() =>
  z.object({ driver: agentDriverSchema }),
);
export const acpDriverResponseSchema = lazySchema(() =>
  z.looseObject({
    sessionId: z.string(),
    resumed: z.boolean(),
  }),
);

/* ------------------------------ §14.3 events ------------------------------ */

/**
 * A turn ended. `error` is present when the prompt failed with a JSON-RPC
 * error rather than a stop reason.
 */
export const acpTurnEventSchema = lazySchema(() =>
  z.object({
    type: z.literal("acp.turn"),
    sessionId: z.string(),
    nodeId: z.string(),
    turnId: z.string(),
    /** §39.9: the page's id for this turn, when the prompt carried one. */
    clientTurnId: z.string().optional(),
    stopReason: acpStopReasonSchema.optional().catch(undefined),
    error: z.looseObject({ code: z.string(), message: z.string() }).optional(),
  }),
);

export const acpDriverEventSchema = lazySchema(() =>
  z.object({
    type: z.literal("acp.driver"),
    nodeId: z.string(),
    driver: agentDriverSchema,
    sessionId: z.string(),
    resumed: z.boolean(),
  }),
);

/**
 * 起 ACP 会话的阶段（契约 §51，自 1.24）：起进程、协商、开会话、落设置，每阶段
 * 开始时一次。页面在会话就绪前画阶段提示。
 */
export const ACP_START_PHASES = [
  "spawn",
  "initialize",
  "session",
  "configure",
] as const;
export const acpStartPhaseSchema = lazySchema(() => z.enum(ACP_START_PHASES));

export const acpStartingEventSchema = lazySchema(() =>
  z.object({
    type: z.literal("acp.starting"),
    nodeId: z.string(),
    phase: acpStartPhaseSchema,
    at: z.string(),
  }),
);

/**
 * `POST /api/acp/prestart`（契约 §51）：菜单打开时预启动默认 Agent 的适配器；
 * 答 204，幂等。
 */
export const acpPrestartRequestSchema = lazySchema(() =>
  z.object({
    workspaceId: z.string().min(1),
    agentId: agentIdSchema,
    /**
     * 接回已有节点（契约 §82.4）：节点进入视口或获得焦点时带上，core 按节点的目录
     * 预启动；省略就是菜单打开时的老用法（工作空间根目录）。
     */
    nodeId: z.string().min(1).optional(),
  }),
);

/**
 * `acp_auth_required` carries the agent's sign-in methods in the error's
 * `details` (additive; the `{ code, message }` shape is unchanged).
 */
export const acpAuthRequiredDetailsSchema = lazySchema(() =>
  z.looseObject({
    authMethods: z.array(acpAuthMethodInfoSchema),
  }),
);

/**
 * `acp_cli_outdated` (409) carries the installed and the minimum CLI version and
 * the package to install in the error's `details`; core answers it before it
 * starts the adapter, instead of waiting for `session/new` to time out.
 */
export const acpCliOutdatedDetailsSchema = lazySchema(() =>
  z.looseObject({
    agentId: z.string(),
    installed: z.string(),
    minimum: z.string(),
    package: z.string().optional(),
    updateCommand: z.string().optional(),
  }),
);

/**
 * `POST /api/acp/auth/authenticate`: complete one of the agent's sign-in
 * methods (answers 204). Needs a newer ACP client than the pinned one; an older
 * core answers `acp_auth_unsupported` (409) and lists every method with
 * `supported: false`.
 */
export const acpAuthenticateRequestSchema = lazySchema(() =>
  z.object({
    workspaceId: z.string().min(1),
    agentId: agentIdSchema,
    methodId: z.string().min(1),
    /** A node of that workspace; an SSH node is refused (the CLI lives elsewhere). */
    nodeId: z.string().min(1).optional(),
  }),
);

/** `POST /api/acp/auth/logout` (answers 204; `acp_auth_unsupported` when the agent or client cannot). */
export const acpLogoutRequestSchema = lazySchema(() =>
  z.object({
    workspaceId: z.string().min(1),
    agentId: agentIdSchema,
    nodeId: z.string().min(1).optional(),
  }),
);

/** One session of the agent's own history (`session/list`). */
export const acpAgentSessionSchema = lazySchema(() =>
  z.looseObject({
    sessionId: z.string(),
    cwd: z.string(),
    title: z.string().optional(),
    updatedAt: z.string().optional(),
  }),
);

/**
 * `POST /api/acp/agent-sessions`: the agent's own sessions, for attaching one.
 * `cursor` pages; without it the core returns everything it can (at most 200).
 * `acp_list_unsupported` (409) when the agent does not declare `session/list`.
 */
export const acpAgentSessionsRequestSchema = lazySchema(() =>
  z.object({
    workspaceId: z.string().min(1),
    agentId: agentIdSchema,
    cwd: z.string().min(1).optional(),
    cursor: z.string().min(1).optional(),
    nodeId: z.string().min(1).optional(),
  }),
);

export const acpAgentSessionsResponseSchema = lazySchema(() =>
  z.looseObject({
    sessions: z.array(acpAgentSessionSchema),
    nextCursor: z.string().optional(),
  }),
);

/* §14.4: the answer is `answerApprovalRequestSchema` (`agents.ts`) with its
 * optional `optionId`. */

export type AcpSupport = (typeof ACP_SUPPORT)[number];
export type AcpResume = (typeof ACP_RESUME)[number];
export type AgentAcpInfo = z.infer<typeof agentAcpInfoSchema>;
export type AcpAuthMethodInfo = z.infer<typeof acpAuthMethodInfoSchema>;
export type AcpAgentSession = z.infer<typeof acpAgentSessionSchema>;
export type AcpAgentSessionsResponse = z.infer<
  typeof acpAgentSessionsResponseSchema
>;
export type AgentAcpCapabilities = z.infer<typeof agentAcpCapabilitiesSchema>;
export type AcpContentBlock = z.infer<typeof acpContentBlockSchema>;
export type AcpToolKind = (typeof ACP_TOOL_KINDS)[number];
export type AcpToolCallStatus = (typeof ACP_TOOL_CALL_STATUSES)[number];
export type AcpToolCallContent = z.infer<typeof acpToolCallContentSchema>;
export type AcpToolCall = z.infer<typeof acpToolCallSchema>;
export type AcpPermissionOptionKind =
  (typeof ACP_PERMISSION_OPTION_KINDS)[number];
export type AcpPermissionOption = z.infer<typeof acpPermissionOptionSchema>;
export type AcpSessionMode = z.infer<typeof acpSessionModeSchema>;
export type AcpModeState = z.infer<typeof acpModeStateSchema>;
export type AcpPlanEntry = z.infer<typeof acpPlanEntrySchema>;
export type AcpSessionUpdate = z.infer<typeof acpSessionUpdateSchema>;
export type AcpStopReason = (typeof ACP_STOP_REASONS)[number];
export type CreateAcpSessionRequest = z.infer<
  typeof createAcpSessionRequestSchema
>;
export type AcpPermissionRequest = z.infer<typeof acpPermissionRequestSchema>;
export type AcpPendingPermission = z.infer<typeof acpPendingPermissionSchema>;
export type AcpDriverResponse = z.infer<typeof acpDriverResponseSchema>;
export type AcpTurnEvent = z.infer<typeof acpTurnEventSchema>;
export type AcpTurnRecord = z.infer<typeof acpTurnRecordSchema>;
export type AcpPromptRequest = z.infer<typeof acpPromptRequestSchema>;
export type AcpPromptAttachment = z.infer<typeof acpPromptAttachmentSchema>;
export type AcpPromptCapabilities = z.infer<typeof acpPromptCapabilitiesSchema>;
export type AcpDriverEvent = z.infer<typeof acpDriverEventSchema>;
export type AcpStartPhase = (typeof ACP_START_PHASES)[number];
export type AcpStartingEvent = z.infer<typeof acpStartingEventSchema>;
export type AcpPrestartRequest = z.infer<typeof acpPrestartRequestSchema>;
export type AcpElicitationField = z.infer<typeof acpElicitationFieldSchema>;
export type AcpElicitationForm = z.infer<typeof acpElicitationFormSchema>;
export type AcpElicitation = z.infer<typeof acpElicitationSchema>;
export type AcpElicitationRequest = z.infer<typeof acpElicitationRequestSchema>;
export type AcpPendingElicitation = z.infer<typeof acpPendingElicitationSchema>;
export type AcpElicitationAction = (typeof ACP_ELICITATION_ACTIONS)[number];
export type AcpElicitationAnswer = z.infer<typeof acpElicitationAnswerSchema>;
export type AcpElicitationAnswerRequest = z.infer<
  typeof acpElicitationAnswerRequestSchema
>;
export type AcpModel = z.infer<typeof acpModelSchema>;
export type AcpModelState = z.infer<typeof acpModelStateSchema>;
