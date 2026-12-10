import { z } from "zod";

import { agentProbeSchema } from "../agent-capabilities.js";
import { AGENT_CAPABILITIES, AGENT_IDS, PROMPT_MODES } from "../agents.js";
import { agentIdSchema } from "../domain/index.js";
import { agentAcpInfoSchema, canvasAgentsSchema } from "./acp.js";
import { lazySchema } from "../lazy-schema.js";

/** One of `history.index` / `cost` / `transcript` (contract §12.2). */
export const HISTORY_STATES = [
  "available",
  "not-found",
  "unsupported",
  "disabled",
] as const;
export const historyStateSchema = lazySchema(() => z.enum(HISTORY_STATES));
export type HistoryState = z.infer<typeof historyStateSchema>;

export const agentHistorySchema = lazySchema(() =>
  z.object({
    index: historyStateSchema,
    cost: historyStateSchema,
    transcript: historyStateSchema,
  }),
);
export type AgentHistory = z.infer<typeof agentHistorySchema>;

/**
 * An execution host whose Worker is older than this build expects (contract
 * §21.2): canvas launches there carry a stale injection until it is resynced.
 * Reported on the integration state (`GET /api/agents/{id}/integration`)
 * only — the hosts are the same for every agent, so the agent rows do not
 * repeat them.
 */
export const outdatedHostSchema = lazySchema(() =>
  z.looseObject({
    hostId: z.string().min(1),
    /** The host's name in the registry, when it is still there. */
    name: z.string().optional(),
    /** The Worker version the host reported, when it reported one. */
    version: z.string().optional(),
  }),
);
export type OutdatedHost = z.infer<typeof outdatedHostSchema>;

/** `GET /api/agents` — registry entry plus local detection. */
export const agentInfoSchema = lazySchema(() =>
  z.object({
    id: agentIdSchema,
    label: z.string(),
    color: z.string(),
    launchCmd: z.string(),
    promptMode: z.enum(PROMPT_MODES),
    capabilities: z.array(z.enum(AGENT_CAPABILITIES)).default([]),
    /** Extra argv the launch line appends; always empty for a built-in agent. */
    args: z.array(z.string()).default([]),
    /**
     * The built-in agent a `custom:` entry borrows its hooks, prompt mode and
     * permission flags from (plan §24.1). Absent on the built-ins themselves.
     */
    baseAgent: z.enum(AGENT_IDS).optional(),
    /**
     * 这一行从哪来：内置、目录（`acp:` id，契约 §145）、用户的 `custom:`。老 core 不
     * 报。
     */
    kind: z.enum(["builtin", "catalog", "custom"]).optional(),
    /** 只有目录行：`verified` 默认可用，`preview` 默认关。 */
    stage: z.enum(["verified", "preview"]).optional(),
    /** 只有目录行：人在设置里打开了它（`agents.catalog.enabled`）。 */
    catalogEnabled: z.boolean().optional(),
    /** Absolute path the launch program resolves to, or null. */
    resolvedPath: z.string().nullable().default(null),
    /** The launch program exists on the augmented PATH. */
    installed: z.boolean(),
    /**
     * What to start instead of `resolvedPath` when that is an npm / pnpm
     * wrapper on Windows (`claude.cmd`): the program behind it and the words
     * that go in front of the CLI's own (`node.exe <cli.js>`). A batch wrapper
     * has `cmd.exe` read every argument again, which no quoting survives.
     * Absent when the path is the program itself or the wrapper was not read.
     */
    launchTarget: z
      .object({ program: z.string(), args: z.array(z.string()) })
      .optional(),
    /** Revision of the installed hook client, absent when hooks are not installed. */
    clientRevision: z.number().int().nonnegative().nullish(),
    /**
     * Revision of the installed collaboration skill, absent when the skill is not
     * installed. It is read from the file on disk rather than from a row, so a
     * user who deletes the skill by hand sees that here on the next refresh.
     */
    skillsRevision: z.number().int().nonnegative().nullish(),
    /**
     * Cached `--version` probe (`agent-capabilities.ts`). Absent means the CLI
     * has not been probed yet, which resolves gated capabilities to `unknown` —
     * never to supported.
     */
    probe: agentProbeSchema.nullish(),
    /**
     * The canvas launcher on the core's machine (docs/design/canvas-launcher.md
     * §8.1): `run/<cli>` in its data directory, `run\<cli>.exe` on Windows. A
     * canvas launch line starts it with the CLI's program, the words that go in
     * front of the CLI's own and the CLI's flags as its arguments; the launcher
     * appends the injection (hooks, skill, canvas instructions) and sets the
     * injected environment for the CLI process only, and only inside a canvas
     * node (`ARMADRA_NODE_ID` set). A `custom:` entry answers its base CLI's.
     *
     * Absent when there is no current launcher — not written yet, no data
     * directory, Windows without `armadra-launch.exe`: the line is then bare.
     * The injected argv is not on the row; `GET /api/agents/{id}/integration`
     * answers it as `launchArgs` (contract §13.2).
     */
    launcher: z.string().optional(),
    /**
     * Whether this machine has the CLI's local history (contract §12.2): the
     * session index, local cost, and transcripts read over a link. Optional
     * because a runtime that predates the field simply does not say.
     */
    history: agentHistorySchema.optional(),
    /**
     * How this CLI speaks the Agent Client Protocol on this machine (contract
     * §14.1). Absent from a core without ACP, and for an agent without a path.
     */
    acp: agentAcpInfoSchema.optional(),
    /**
     * 用户在设置里关掉了这家（`settings.agents.disabled`，契约 §97）。只在为
     * `true` 时出现。清单仍然列它——设置页要靠这一行把它开回来——但 core 不再把
     * 它列给 Agent、也不再替 Agent 建它的节点；已有节点不受影响。
     */
    disabled: z.boolean().optional(),
  }),
);

export const agentListSchema = lazySchema(() => z.array(agentInfoSchema));

/**
 * `GET /api/agents/{id}/models` — 节点头部「模型」菜单的候选（用户实测反馈 F7）。
 *
 * `source` 说的是这一条**从哪来**，因为三种来源不是一回事：
 *
 *   * `cli` —— CLI 自己说的（`claude --help` 的别名、Codex `config.toml` 里
 *     配好的模型）。它反映的是这台机器、这个账号的实际情况，所以排在最前；
 *   * `catalog` —— models.dev 上该 provider 的条目，按发布日期倒序；
 *   * `builtin` —— 离线兜底，只在前两者都拿不到时出现。
 *
 * 没有 `releaseDate` 的条目排在有日期的之前：别名永远指向该系列的最新模型，
 * 不可能比下面任何一条更旧，而且那是 CLI 自己文档里的写法。
 */
export const agentModelSourceSchema = lazySchema(() =>
  z.enum(["cli", "catalog", "builtin"]),
);
export type AgentModelSource = z.infer<typeof agentModelSourceSchema>;

export const agentModelSchema = lazySchema(() =>
  z.object({
    /** 原样放到启动行 `--model` 后面的值。 */
    id: z.string().min(1),
    label: z.string(),
    source: agentModelSourceSchema,
    /** `YYYY-MM-DD`，目录里有才有。 */
    releaseDate: z.string().optional(),
  }),
);
export type AgentModel = z.infer<typeof agentModelSchema>;

export const agentModelListSchema = lazySchema(() => z.array(agentModelSchema));

/**
 * How a provider's integration reaches its CLI.
 *
 * `canvas` is the only mode a current core answers for an injected CLI
 * (docs/design/canvas-only-integration.md): hook, skill and canvas
 * instructions are handed over on the launch line of a canvas node and nowhere
 * else. The older three stay parseable so a page talking to an older core
 * still draws its rows.
 *
 * `none` (contract §120) is a built-in CLI with no canvas injection at all: no
 * hook, skill or launcher artifacts exist for it, so there is nothing to
 * regenerate and nothing that can be stale.
 */
export const INJECTION_MODES = [
  "canvas",
  "launch",
  "file",
  "extension",
  "none",
] as const;

/** One half of an install unit — the adapter, or the skill. */
export const integrationHalfSchema = lazySchema(() =>
  z.object({
    installed: z.boolean(),
    /** Where it lives. Present even when it is not installed: the answer to
     * "why is this not on" is usually "look here". */
    path: z.string().optional(),
    /** The revision on disk; `0` when this half is not installed. */
    revision: z.number().int().nonnegative().default(0),
  }),
);

/** Something an earlier product name left behind (设计 §4). */
export const legacyIntegrationFindingSchema = lazySchema(() =>
  z.object({
    /** `hook_entry` / `skill_dir` / `codex_unknown_key` / `status_line` / `instruction_block`. */
    kind: z.string(),
    path: z.string(),
    /** The command, key or directory name, so a person can recognise their own. */
    detail: z.string(),
  }),
);

/** Why canvas launches of Claude start without the mod (契约 §57.5)。 */
export const MOD_GATE_REASONS = [
  "version_below_min",
  "version_unknown",
  "windows_launcher",
  "remote_unprobed",
] as const;

/** One session whose mod said hello (`POST /node/mod`). */
export const modSessionSchema = lazySchema(() =>
  z.object({
    nodeId: z.string(),
    version: z.string(),
    profile: z.enum(["terminal", "acp"]),
    transport: z.enum(["socket", "tcp", "process"]),
    reportedAt: z.string(),
  }),
);

/**
 * `agents.integration.mods`（契约 §57.5）：门开没开、为什么、最低版本、探测到的
 * 版本，以及这个 core 进程收到的 hello。只在内存里，core 重启后为空。
 */
export const integrationModsSchema = lazySchema(() =>
  z.object({
    gate: z.enum(["enabled", "disabled"]),
    reason: z.enum(MOD_GATE_REASONS).nullable(),
    minVersion: z.string(),
    probedVersion: z.string().nullable(),
    sessions: z.array(modSessionSchema).default([]),
  }),
);

/**
 * `GET /api/agents/{id}/integration`, and what install / uninstall answer with
 * (docs/design/agent-integration.md §5).
 *
 * Hook and skill are **one** install unit with one state: before this, a CLI
 * had two switches and three ways to be half-integrated, and no single screen
 * could say which. `revision` is what a fresh install writes — the hook
 * revision and the skill revision folded together — and `stale` is the only
 * question the page has to ask about it.
 *
 * Loose on purpose: the runtime omits what is empty and adds fields faster than
 * the settings page reads them.
 */
export const integrationStateSchema = lazySchema(() =>
  z.looseObject({
    agentId: agentIdSchema,
    mode: z.enum(INJECTION_MODES),
    hook: integrationHalfSchema,
    skill: integrationHalfSchema,
    legacy: z.object({
      found: z.array(legacyIntegrationFindingSchema).default([]),
    }),
    revision: z.number().int().nonnegative(),
    /** What the files on disk were written by; absent when nothing is installed. */
    installedRevision: z.number().int().nonnegative().optional(),
    stale: z.boolean().default(false),
    /**
     * Argv the launcher appends to a canvas launch of this agent, literal — for
     * display and for a probe that execs the CLI itself. Empty for an
     * integration that is not written.
     */
    launchArgs: z.array(z.string()).default([]),
    /** Names of the environment variables the launcher sets for the CLI. */
    launchEnv: z.array(z.string()).default([]),
    /**
     * @deprecated Files outside the data directory this integration writes:
     * none any more (docs/design/canvas-launcher.md §8.2), always `[]` from a
     * current core. Kept one release for an older core, which listed Codex's
     * `config.toml` here for its hook trust records.
     */
    globalWrites: z.array(z.string()).default([]),
    /** `run/<cli>` on the core's machine, when it is there and current. */
    launcher: z.string().optional(),
    /** `shims/<cli>` on the core's machine, when it is there. */
    shim: z.string().optional(),
    /**
     * Why canvas launches of this agent carry less than they should: no
     * launcher on Windows (`armadra-launch.exe` missing), or a Codex too old
     * for hooks without persisted trust.
     */
    launcherWarning: z.string().optional(),
    /** What the one-time move away from the old global install did here. */
    migration: z
      .object({
        migratedAt: z.string(),
        removed: z.array(z.string()).default([]),
        backups: z.array(z.string()).default([]),
        error: z.string().optional(),
        /**
         * Codex only: the session-flag trust records (`/<session-flags>/…`) the
         * migration's second step took out of `~/.codex/config.toml`.
         */
        sessionTrust: z
          .object({
            at: z.string(),
            removed: z.array(z.string()).default([]),
            backup: z.string().optional(),
            error: z.string().optional(),
          })
          .optional(),
      })
      .optional(),
    clientBin: z.string().optional(),
    /**
     * Execution hosts whose Worker needs an upgrade and a resync (contract
     * §21.2). Present from a core with the Worker fleet; usually empty.
     */
    outdatedHosts: z.array(outdatedHostSchema).optional(),
    /** Something worked but deserves a sentence in the settings page. */
    warning: z.string().optional(),
    /** 能不能在画布中创建 Agent（契约 §48，自 1.22 起）；旧 core 不带。 */
    canvasAgents: canvasAgentsSchema.optional(),
    /** Claude 的 mod 门与本进程收到的 hello（契约 §57.5，自 1.29 起）；只有 claude 带。 */
    mods: integrationModsSchema.optional(),
  }),
);

/**
 * `POST /api/agents/{id}/integration/repair` — what the pass actually did.
 *
 * `kept` is the point of the report: everything this repair recognised as not
 * ours and wrote back exactly as it read it.
 */
export const integrationRepairReportSchema = lazySchema(() =>
  z.looseObject({
    agentId: agentIdSchema,
    found: z.array(legacyIntegrationFindingSchema).default([]),
    removed: z.array(z.string()).default([]),
    kept: z.array(z.string()).default([]),
    /** The newest backup, for the sentence the settings page shows. */
    backup: z.string().optional(),
    backups: z.array(z.string()).default([]),
  }),
);

export const answerApprovalRequestSchema = lazySchema(() =>
  z.object({
    decision: z.enum(["allow", "deny"]),
    /** An ACP approval's chosen option (contract §14.4). */
    optionId: z.string().optional(),
  }),
);

/**
 * `POST /api/approvals/{pendingId}/answer` — the approval row as recorded
 * (`core/agent/approvals.ts::AgentApproval`) plus how the decision reached the
 * CLI: `file` (the waiting hook client read it), `keys` (typed into the PTY) or
 * `none`.
 */
export const answerApprovalResponseSchema = lazySchema(() =>
  z.looseObject({
    id: z.string(),
    nodeId: z.string(),
    answer: z.enum(["allow", "deny"]),
    answeredAt: z.string().datetime({ offset: true }),
    revision: z.number(),
    /** `acp`: answered on the pending `session/request_permission`. */
    route: z.enum(["file", "keys", "none", "acp"]),
    /**
     * Only for keys typed on a terminal card (contract §127): whether the answer
     * was seen to take effect. Anything but `confirmed` is shown to the person.
     */
    delivery: z
      .enum(["confirmed", "unconfirmed", "mismatch", "ambiguous", "not_sent"])
      .optional(),
  }),
);

/**
 * `POST /api/agent-status/{nodeId}/suggest-title` — the header's ✦ button.
 *
 * `source` says where the sentence came from so the UI can be honest when the
 * answer is only the agent's name: `transcript` (first user message),
 * `terminal` (last command in the pane) or `agent` (the label, nothing better
 * was available).
 */
export const suggestTitleResponseSchema = lazySchema(() =>
  z.object({
    title: z.string().min(1).max(40),
    source: z.enum(["transcript", "terminal", "agent"]),
  }),
);

/**
 * `GET /api/agent-status/{nodeId}/transcript` — the node's own conversation,
 * one prose line per message.
 *
 * `truncated` is a field rather than an ellipsis in the text because a cut-off
 * conversation read as a whole one is a wrong answer, not a short one. A
 * provider that keeps nothing readable answers 501 with a reason, so an empty
 * `text` here never stands for "this CLI has no transcript".
 */
export const agentTranscriptSchema = lazySchema(() =>
  z.object({
    nodeId: z.string().max(160),
    text: z.string(),
    truncated: z.boolean(),
  }),
);

/**
 * What a linked whiteboard shape reads as (docs/history/canvas-react-flow.md
 * §2.5). Only present when `kind === "shape"`: text items carry their text,
 * everything else is rasterised by the client and referenced by a
 * workspace-relative PNG path.
 */
export const contextLinkContentSchema = lazySchema(() =>
  z.object({
    /** Render status is explicit: a visible link need not have a ready image. */
    status: z.enum(["pending", "ready", "error"]).optional(),
    sourceShapeId: z.string().max(160).optional(),
    shapeType: z.string().max(40).optional(),
    textTruncated: z.boolean().optional(),
    text: z.string().max(20_000).optional(),
    pngPath: z.string().max(4_000).optional(),
  }),
);

export const contextLinkSchema = lazySchema(() =>
  z.object({
    /** Node id, or the uuid of the whiteboard item behind a `shape` link. */
    id: z.string().uuid(),
    title: z.string().max(160),
    /**
     * A node type, or `"shape"` for whiteboard content
     * (docs/history/canvas-react-flow.md §2.5).
     */
    kind: z.string().max(40),
    /**
     * What the other end is to this node: `sub` when this node supervises it,
     * `main` when it supervises this node, `peer` otherwise. Node links always
     * carry it (compiled by core from the board's edges); content links never do.
     */
    role: z.enum(["peer", "main", "sub"]).optional(),
    content: contextLinkContentSchema.optional(),
  }),
);

export type SuggestTitleResponse = z.infer<typeof suggestTitleResponseSchema>;
export type AgentTranscript = z.infer<typeof agentTranscriptSchema>;
export type AgentInfo = z.infer<typeof agentInfoSchema>;
export type InjectionMode = (typeof INJECTION_MODES)[number];
export type IntegrationHalf = z.infer<typeof integrationHalfSchema>;
export type LegacyIntegrationFinding = z.infer<
  typeof legacyIntegrationFindingSchema
>;
export type IntegrationState = z.infer<typeof integrationStateSchema>;
export type IntegrationRepairReport = z.infer<
  typeof integrationRepairReportSchema
>;
export type AnswerApprovalRequest = z.infer<typeof answerApprovalRequestSchema>;
export type ContextLink = z.infer<typeof contextLinkSchema>;
export type ContextLinkContent = z.infer<typeof contextLinkContentSchema>;

/**
 * `GET /api/agents/ama/credentials`（契约 §12.4）：Armadra Agent 的模型密钥。
 * 只说哪家供应商设了、存在哪个后端（与 `copilotBackendSchema` 同一组取值），
 * 从不带值；供应商列表由 core 给，页面不自己列。
 */
export const amaCredentialStatusSchema = lazySchema(() =>
  z.object({
    backend: z.enum([
      "keychain",
      "dpapi",
      "libsecret",
      "file-encrypted",
      "file",
    ]),
    providers: z.array(z.object({ id: z.string(), isSet: z.boolean() })),
  }),
);
export type AmaCredentialStatus = z.infer<typeof amaCredentialStatusSchema>;

/** `PUT /api/agents/ama/credentials/{provider}` 的请求体。 */
export const amaCredentialRequestSchema = lazySchema(() =>
  z.object({
    apiKey: z.string().min(1),
  }),
);

/* ------------------------------- launch gate ------------------------------ */

/**
 * `POST /api/agents/launch-slot` 与 `POST /api/agents/launch-result` 的入参
 * （契约 §52）：节点在哪块画布、要起哪家。
 */
export const launchSlotRequestSchema = lazySchema(() =>
  z.object({
    workspaceId: z.string().min(1),
    nodeId: z.string().min(1),
    agentId: z.string().min(1),
  }),
);
export type LaunchSlotRequest = z.infer<typeof launchSlotRequestSchema>;

/**
 * 长轮询 ≤ 30 s。`granted: false` 是等满上限没轮到（或被同一节点的新申请顶掉）：
 * 闸门只是减速带，页面照常敲启动行。
 */
export const launchSlotResponseSchema = lazySchema(() =>
  z.object({
    granted: z.boolean(),
    waitedMs: z.number(),
  }),
);
export type LaunchSlotResponse = z.infer<typeof launchSlotResponseSchema>;

export const launchResultRequestSchema = lazySchema(() =>
  launchSlotRequestSchema.extend({
    /** 第几次敲（自动重试那一次是 2）。第二次仍失败时 core 结算排给它的队列。 */
    attempt: z.number().int().min(1).max(9),
  }),
);
export type LaunchResultRequest = z.infer<typeof launchResultRequestSchema>;

export const LAUNCH_VERDICTS = ["started", "failed", "unknown"] as const;
export type LaunchVerdict = (typeof LAUNCH_VERDICTS)[number];

/**
 * 长轮询 ≤ 30 s：`started` 报过状态或看满窗口仍在跑；`failed` 窗口内 CLI 退出
 * 且一条状态都没报；`unknown` 这个终端后端答不出前台。`settled` 是这次结算掉
 * 的排队条数（原因 `launch_failed`）。
 */
export const launchResultResponseSchema = lazySchema(() =>
  z.object({
    verdict: z.enum(LAUNCH_VERDICTS),
    settled: z.number(),
  }),
);
export type LaunchResultResponse = z.infer<typeof launchResultResponseSchema>;

/** `wait --task` 在成员启动失败时答的 `reason`（契约 §52）。 */
export const LAUNCH_FAILED_REASON = "launch_failed";
