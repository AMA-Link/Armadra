import { z } from "zod";

import { AGENT_IDS, AGENT_ROLES } from "../agents.js";
import { CATALOG_AGENT_ID_PATTERN } from "../agent-catalog/types.js";
import { permissionModeSchema } from "./primitives.js";
import { lazySchema } from "../lazy-schema.js";

/**
 * Built-in agent ids, `acp:<名>` for the catalog's ACP-only agents
 * (`agent-catalog/`), plus `custom:<id>` for user-defined CLIs. The built-ins
 * come from the registry's id list, so a new built-in cannot be accepted by
 * one schema and refused by another (docs/design/coordinator-agent.md §2.1).
 */
export const agentIdSchema = lazySchema(() =>
  z
    .string()
    .min(1)
    .max(80)
    .refine(
      (value) =>
        (AGENT_IDS as readonly string[]).includes(value) ||
        CATALOG_AGENT_ID_PATTERN.test(value) ||
        /^custom:[A-Za-z0-9._:-]{1,64}$/.test(value),
      { message: "Unknown agent id" },
    ),
);

/**
 * How a terminal node's agent is driven (docs/design/acp-session-view.md
 * §4.1): a CLI typed into a PTY, or a session the core speaks the Agent Client
 * Protocol with. Absent means the core's default.
 */
export const AGENT_DRIVERS = ["terminal", "acp"] as const;
export const agentDriverSchema = lazySchema(() => z.enum(AGENT_DRIVERS));

/**
 * The body a terminal-driven agent node opens with (docs/design/session-timeline.md
 * §5.4): the read-only session timeline, or the terminal. Only the initial
 * choice — a node whose body the user switched on this device keeps that.
 */
export const AGENT_VIEWS = ["session", "terminal"] as const;
export const agentViewSchema = lazySchema(() => z.enum(AGENT_VIEWS));

/**
 * Where a sticky or editor node's content came from when an agent's reply was
 * put on the board (docs/design/acp-session-view.md §7). Display only — the
 * header's "from <node>" and "go to source"; the core never reads it, and the
 * readable link between the two is an edge, not this field.
 */
export const contentSourceSchema = lazySchema(() =>
  z.object({
    nodeId: z.string().uuid(),
    sessionId: z.string().max(200),
    messageId: z.string().max(200).optional(),
  }),
);

/** The longest a handle may be — mirrors `MAX_HANDLE_CHARS` in the runtime. */
export const MAX_HANDLE_CHARS = 24;

/**
 * A short alias an agent can address a node by, instead of quoting its title.
 *
 * 1–{@link MAX_HANDLE_CHARS} characters: a leading ASCII letter or digit, then
 * letters, digits, `-` or `_`, all lowercase. The narrow charset is what keeps
 * a handle unambiguous on a command line — nothing to quote and nothing that
 * looks like an id.
 *
 * This is a mirror of `normalize_handle` in
 * the pre-merge implementation, which stays the authority: the
 * runtime re-validates every handle it reads, so a board written by hand can
 * never register one this schema would reject.
 */
export const handleSchema = lazySchema(() =>
  z
    .string()
    .min(1)
    .max(MAX_HANDLE_CHARS)
    .regex(
      /^[a-z0-9][a-z0-9_-]*$/,
      "A handle is lowercase letters, digits, - or _, starting with a letter or digit",
    ),
);

/**
 * Spread into every node data variant. Addressing is a property of the node,
 * not of what it runs: a sticky can be handed a handle for the same reason a
 * terminal can, and a variant that dropped the key would have the canvas strip
 * a handle the runtime had just written.
 */
const addressable = { handle: handleSchema.optional() };

/** A launch armed by `open-agent --after A,B`; the PTY stays a plain shell until every dependency is done. */
export const pendingLaunchSchema = lazySchema(() =>
  z.object({
    command: z.string().max(4_000),
    after: z.array(z.string().uuid()).max(32).default([]),
  }),
);

/**
 * Which account a node runs as — the domain mirror of `AccountRef` and
 * `CredentialBinding` in `proto/armadra/v1/account.proto` (S02).
 *
 * Reserved: absent on every node today, and the runtime still refuses any
 * `accountId` other than `default`. `credentialRef` is a **name** in the
 * execution host's credential store — never a token, key or password. Nothing
 * in this object may be treated as authorization: the Host re-checks the
 * binding against the authenticated principal when it is eventually honoured.
 */
export const accountRefSchema = lazySchema(() =>
  z.object({
    accountId: z.string().min(1).max(120),
    /** CLI/vendor namespace the account belongs to (`claude`, `codex`, …). */
    providerId: z.string().max(120).optional(),
    /** Display text only; a label never decides what a session may do. */
    label: z.string().max(200).optional(),
    credentialRef: z.string().max(200).optional(),
  }),
);

export type AccountRef = z.infer<typeof accountRefSchema>;

/** The three settings of the inbox wake (docs/design/agent-delivery.md §5). */
export const INBOX_WAKE_MODES = ["off", "notify", "deliver"] as const;

export type InboxWake = (typeof INBOX_WAKE_MODES)[number];

/** What a supervisor hears when one of its subs finishes a turn (Armadra#1062 S6). */
export const CHILD_DONE_MODES = ["off", "notify", "deliver"] as const;

export type ChildDone = (typeof CHILD_DONE_MODES)[number];

/**
 * How many helpers the members this node dispatches may add (contract §140):
 * none, read-only verifiers, or verifiers and writers. Absent means `off`.
 */
export const HELPER_MODES = ["off", "verifier", "any"] as const;

export type HelperMode = (typeof HELPER_MODES)[number];

export const terminalAgentSchema = lazySchema(() =>
  z.object({
    id: agentIdSchema,
    accountId: z.string().max(120).optional(),
    /** Reserved account binding (S02); absent until multi-account ships. */
    account: accountRefSchema.optional(),
    permissionMode: permissionModeSchema.optional(),
    model: z.string().max(120).optional(),
    /**
     * The node's role on the canvas (docs/design/coordinator-agent.md §4):
     * `coordinator` dispatches and runs nothing itself. Absent is a regular
     * member. Only a CLI with a `roleFlag` for it acts on it (ama today); it
     * takes effect when the CLI next starts. Not the link role (`main` / `sub`),
     * which the context links decide.
     */
    role: z.enum(AGENT_ROLES).optional(),
    /** Session id reported by the CLI (via hooks) or pre-minted by us. */
    sessionId: z.string().max(200).optional(),
    /**
     * The CLI session the core resumes when it launches this node
     * (`open-agent --resume`, contract §15.5). Only the core's launch reads it.
     */
    resume: z.string().max(200).optional(),
    /**
     * The CLI session the core forks into a new one when it launches this node
     * (`open-agent --fork`, contract §141). Mutually exclusive with `resume`.
     */
    fork: z.string().max(200).optional(),
    /** Launch line written into the shell once it is ready. */
    initialCommand: z.string().max(4_000).optional(),
    pendingLaunch: pendingLaunchSchema.optional(),
    /**
     * What happens when this node goes idle with unread canvas mail
     * (docs/design/agent-delivery.md §5): nothing, a one-line notice, or the
     * earliest unread message itself. Absent means the core's default.
     */
    inboxWake: z.enum(INBOX_WAKE_MODES).optional(),
    /**
     * When a sub of this node finishes a turn: nothing, a one-line notice, or
     * the sub's summary (Armadra#1062 S6). Absent means the core's default
     * (`notify`).
     */
    childDone: z.enum(CHILD_DONE_MODES).optional(),
    /**
     * The ceiling for the helpers the members this node dispatches may add
     * (contract §140). Only a person sets it; absent means `off`.
     */
    helpers: z.enum(HELPER_MODES).optional(),
    /**
     * Whether a sub may type into this node's terminal (migration 0024).
     * Off by default: a link that says "I supervise you" is not a request for
     * the other direction.
     */
    acceptSubDelivery: z.boolean().optional(),
    /**
     * 这个节点对相连的 Agent 开放到什么程度
     * （docs/design/agent-delivery.md §13 第 6 条）。
     *
     * `full` 是缺省：转录原文、终端画面与文件都读得到。`summary` 只开放
     * `context summary` 那一份 ≤ 2 KB 的摘要，`transcript` / `terminal` 与文件
     * 读取一律回 `FORBIDDEN`——一个在做敏感事情的节点，应该能在不下线的前提下
     * 只交出「我在干什么」。
     */
    contextShare: z.enum(["full", "summary"]).optional(),
    /** PTY or ACP (`AGENT_DRIVERS`); absent means the core's default. */
    driver: agentDriverSchema.optional(),
    /**
     * The body a terminal-driven node opens with; absent means the terminal. Set
     * once when the node is created, from the user's default view.
     */
    view: agentViewSchema.optional(),
  }),
);

/**
 * The SSH host a terminal node connects to (plan §21). Only the id is stored:
 * host, user, port and key live in `settings.ssh.hosts[]`, so editing a host
 * changes every node that points at it and a board file never carries a
 * command line.
 */
export const sshTargetSchema = lazySchema(() =>
  z.object({
    hostId: z.string().min(1).max(64),
  }),
);

/**
 * The paired computer a terminal node runs on (contract §152.3): `hostId` is
 * `p-<sourceId>`; `ref` is the branch and commit the dispatch was checked
 * against. Absent means the local machine (or `ssh`).
 */
export const pairedHostTargetSchema = lazySchema(() =>
  z.object({
    hostId: z.string().min(1).max(64),
    ref: z
      .object({
        branch: z.string().max(512),
        commit: z.string().max(64),
      })
      .optional(),
  }),
);

export const terminalNodeDataSchema = lazySchema(() =>
  z.object({
    kind: z.literal("terminal"),
    /** Absent on legacy nodes: launch on open. Manual nodes attach only; core starts runs. */
    launchPolicy: z.enum(["onOpen", "manual"]).optional(),
    ...addressable,
    sessionId: z.string().uuid().optional(),
    cwd: z.string().max(4_000).optional(),
    shell: z.string().max(1_024).optional(),
    ssh: sshTargetSchema.optional(),
    host: pairedHostTargetSchema.optional(),
    agent: terminalAgentSchema.optional(),
    lastExitCode: z.number().int().nullable().optional(),
  }),
);

export const MAX_STICKY_CONTENT = 20_000;

export const stickyNodeDataSchema = lazySchema(() =>
  z.object({
    kind: z.literal("sticky"),
    ...addressable,
    content: z.string().max(MAX_STICKY_CONTENT).default(""),
    source: contentSourceSchema.optional(),
  }),
);

/**
 * A Frame bound to a worktree (G03). The binding is a *record of* a checkout
 * that already exists, never the checkout itself: unbinding clears these fields
 * and leaves the directory on disk untouched, and removing the checkout goes
 * through the repository service's safe removal.
 *
 * `worktreePath` is workspace-relative — the same value every repository
 * request takes as its `path` — so a bound Frame and the repository switcher
 * name the same checkout. `repositoryId` is the discovery record's id.
 */
export const frameBindingSchema = lazySchema(() =>
  z.object({
    worktreePath: z.string().min(1).max(4096),
    branch: z.string().min(1).max(1024),
    repositoryId: z.string().min(1),
    /**
     * A one-shot setup command run inside the checkout when the binding is
     * created. It is never re-run on its own: `pending` and `running` are states
     * a user action moved through, and a `failed` script leaves the binding in
     * place so the output stays readable.
     */
    initScript: z.string().max(4096).nullable().default(null),
    initScriptState: z
      .enum(["none", "pending", "running", "succeeded", "failed"])
      .default("none"),
    /** The terminal node the init script's output went to, when there is one. */
    initScriptNodeId: z.string().nullable().default(null),
  }),
);

/** The group label is `node.title` and its tint is `node.color`. */
export const groupNodeDataSchema = lazySchema(() =>
  z.object({
    kind: z.literal("group"),
    ...addressable,
    /** Absent for an ordinary Frame; present once one is bound to a checkout. */
    binding: frameBindingSchema.nullish(),
    /**
     * Where the frame came from: an import batch, an agent team, or the user.
     * Absent means `manual`. Tidy treats every frame alike; this only labels it.
     */
    origin: z.enum(["import", "team", "manual"]).optional(),
  }),
);

/**
 * The editor's language tooling as the node last saw it (language service
 * design §2.9).
 *
 * Only the status summary is stored. Diagnostics, shadow documents and server
 * capabilities are process state on the execution host: persisting them would
 * let a reopened board show findings for a file that has since changed.
 */
export const languageServiceSchema = lazySchema(() =>
  z.object({
    status: z
      .enum([
        "available",
        "unavailable",
        "starting",
        "running",
        "idleStopped",
        "crashed",
        "stopped",
        "disconnected",
      ])
      .default("unavailable"),
    /** Stable reason key for the status line; never shown as a capability. */
    reason: z.string().max(200).optional(),
  }),
);

export const editorNodeDataSchema = lazySchema(() =>
  z.object({
    kind: z.literal("editor"),
    ...addressable,
    path: z.string().min(1).max(4_000),
    language: z.string().max(40).optional(),
    readonly: z.boolean().optional(),
    /** Absent until a session has been opened for this node. */
    languageService: languageServiceSchema.optional(),
    source: contentSourceSchema.optional(),
  }),
);

export const DIFF_SCOPES = ["worktree", "staged"] as const;
export const diffScopeSchema = lazySchema(() => z.enum(DIFF_SCOPES));

export const diffNodeDataSchema = lazySchema(() =>
  z.object({
    kind: z.literal("diff"),
    ...addressable,
    repoPath: z.string().min(1).max(4_000),
    scope: diffScopeSchema.default("worktree"),
    paths: z.array(z.string().max(4_000)).max(1_000).optional(),
  }),
);

export const filesNodeDataSchema = lazySchema(() =>
  z.object({
    kind: z.literal("files"),
    ...addressable,
    path: z.string().min(1).max(4_000),
  }),
);

export const browserNodeDataSchema = lazySchema(() =>
  z.object({
    kind: z.literal("browser"),
    ...addressable,
    url: z.string().max(4_000).default(""),
  }),
);

/**
 * Platform automation (design §3 / §4). The Host owns the plan; the node only
 * references it, so closing a board never cancels a schedule and a plan with no
 * node is still reachable from the automation panel.
 */
export const AUTOMATION_SCHEDULE_KINDS = [
  "once",
  "interval",
  "cron",
  "loop",
] as const;
export const automationScheduleKindSchema = lazySchema(() =>
  z.enum(AUTOMATION_SCHEDULE_KINDS),
);

export const automationNodeDataSchema = lazySchema(() =>
  z.object({
    kind: z.literal("automation"),
    ...addressable,
    /** `AutomationPlan.id` on the execution Host — the only durable binding. */
    planId: z.string().min(1).max(200),
    /** The Host workspace scope the plan lives in, not the local board id. */
    planWorkspaceId: z.string().min(1).max(200),
    executionHostId: z.string().min(1).max(200),
    /**
     * Cached for display only, so a card still reads as itself while the Host is
     * unreachable. State, next run and results always come from the Host.
     */
    scheduleKind: automationScheduleKindSchema.optional(),
    timezone: z.string().max(64).optional(),
  }),
);

/**
 * A read-only observation of a CLI's own loop/subagent activity (design §3).
 * A separate entity from `automation` on purpose: hiding this card never
 * cancels the native job, and neither type converts into the other.
 */
export const AGENT_ACTIVITY_SOURCES = ["loop", "subagent"] as const;
export const agentActivitySourceSchema = lazySchema(() =>
  z.enum(AGENT_ACTIVITY_SOURCES),
);

/**
 * Which scheduler wrote the repeat rule a card observed. `cron` is a crontab
 * line, `launchd` a job's `StartCalendarInterval` / `StartInterval`.
 */
export const NATIVE_RECURRENCE_DIALECTS = ["cron", "launchd"] as const;
export const nativeRecurrenceDialectSchema = lazySchema(() =>
  z.enum(NATIVE_RECURRENCE_DIALECTS),
);

/**
 * The repeat rule a native activity card observed, kept verbatim.
 *
 * `rule` is the scheduler's own text — a crontab expression, or the JSON of a
 * launchd `StartCalendarInterval` / `StartInterval`. It is stored unparsed
 * because it is *evidence*: the panel translates it into a platform schedule
 * where it can (`panels/automation/native-recurrence.ts`) and shows the
 * original where it cannot, and a normalized copy would quietly lose the parts
 * that made it untranslatable.
 *
 * A timezone belongs with it: a crontab line means nothing without one, and
 * guessing the reader's device zone is how a plan ends up running at the wrong
 * hour. Empty means the source did not say.
 */
export const nativeRecurrenceSchema = lazySchema(() =>
  z.object({
    dialect: nativeRecurrenceDialectSchema,
    rule: z.string().min(1).max(2_000),
    timezone: z.string().max(64).default(""),
  }),
);

/**
 * 画布上的 Git 节点（#927 B4）：内容就是侧边栏那个历史组件，节点只记它是什么，
 * 不存任何提交、差异或文件正文——每次都从仓库读。
 */
export const gitNodeDataSchema = lazySchema(() =>
  z.object({
    kind: z.literal("git"),
    ...addressable,
  }),
);

/**
 * 一个托管仓库的坐标（#934）：只有主机、所有者（GitLab 可以是多级子组）与名字。
 * 令牌、正文与远端数据都不入库，每次从 core 现读。
 */
export const forgeRepoRefSchema = lazySchema(() =>
  z.object({
    host: z.string().min(1).max(255),
    owner: z.string().min(1).max(512),
    name: z.string().min(1).max(255),
  }),
);

export const FORGE_TABS = ["issues", "pulls"] as const;
export const FORGE_VIEWS = ["list", "board"] as const;
export const FORGE_ITEM_KINDS = ["issue", "pull"] as const;
/**
 * 代码托管搜索串的上限（字符）：节点数据、core 的列表路由与搜索栏共用这一个数，
 * 存得下的就查得了，查得了的也存得下。
 */
export const FORGE_QUERY_MAX = 512;

/**
 * 画布上的代码托管节点（#934）：内容是侧边面板那一份列表与详情，节点只记
 * 仓库（空则按工作空间自动识别）、标签页、搜索串、视图与打开的条目编号。
 */
export const forgeNodeDataSchema = lazySchema(() =>
  z.object({
    kind: z.literal("forge"),
    ...addressable,
    repo: forgeRepoRefSchema.nullable().default(null),
    tab: z.enum(FORGE_TABS).default("issues"),
    query: z.string().max(FORGE_QUERY_MAX).default(""),
    view: z.enum(FORGE_VIEWS).default("list"),
    open: z
      .object({
        kind: z.enum(FORGE_ITEM_KINDS),
        number: z.number().int().positive(),
      })
      .nullable()
      .default(null),
  }),
);

/** 「加到画板」的单条 Issue / PR 卡片（#934）：只记坐标与编号，标题与状态现读。 */
export const forgeItemNodeDataSchema = lazySchema(() =>
  z.object({
    kind: z.literal("forgeItem"),
    ...addressable,
    repo: forgeRepoRefSchema,
    itemKind: z.enum(FORGE_ITEM_KINDS),
    number: z.number().int().positive(),
  }),
);

export const agentActivityNodeDataSchema = lazySchema(() =>
  z.object({
    kind: z.literal("agentActivity"),
    ...addressable,
    /** The observed terminal node on this board. */
    sourceNodeId: z.string().uuid(),
    source: agentActivitySourceSchema.default("loop"),
    /**
     * Identity of the observed job is executionHost/session/generation/nativeJobId
     * — never its title. Unknown parts stay empty rather than being guessed.
     */
    sessionId: z.string().max(200).default(""),
    executionHostId: z.string().max(200).default(""),
    generation: z
      .number()
      .int()
      .nonnegative()
      .max(2 ** 53 - 1)
      .default(0),
    nativeJobId: z.string().max(200).default(""),
    /**
     * The repeat rule the discovery read, when it read one. Absent for a card
     * built from Hook events, which report iterations rather than a schedule —
     * an activity without a readable rule must not be given an invented one.
     */
    nativeRecurrence: nativeRecurrenceSchema.optional(),
  }),
);

export const canvasNodeDataSchema = lazySchema(() =>
  z.discriminatedUnion("kind", [
    terminalNodeDataSchema,
    stickyNodeDataSchema,
    groupNodeDataSchema,
    editorNodeDataSchema,
    diffNodeDataSchema,
    filesNodeDataSchema,
    browserNodeDataSchema,
    automationNodeDataSchema,
    agentActivityNodeDataSchema,
    gitNodeDataSchema,
    forgeNodeDataSchema,
    forgeItemNodeDataSchema,
  ]),
);

export type DiffScope = (typeof DIFF_SCOPES)[number];
export type TerminalAgent = z.infer<typeof terminalAgentSchema>;
export type AgentDriver = (typeof AGENT_DRIVERS)[number];
export type AgentView = (typeof AGENT_VIEWS)[number];
export type ContentSource = z.infer<typeof contentSourceSchema>;
export type SshTarget = z.infer<typeof sshTargetSchema>;
export type PairedHostTarget = z.infer<typeof pairedHostTargetSchema>;
export type PendingLaunch = z.infer<typeof pendingLaunchSchema>;
export type CanvasNodeData = z.infer<typeof canvasNodeDataSchema>;
export type TerminalNodeData = z.infer<typeof terminalNodeDataSchema>;
export type StickyNodeData = z.infer<typeof stickyNodeDataSchema>;
export type GroupNodeData = z.infer<typeof groupNodeDataSchema>;
export type FrameBinding = z.infer<typeof frameBindingSchema>;
export type EditorNodeData = z.infer<typeof editorNodeDataSchema>;
export type LanguageService = z.infer<typeof languageServiceSchema>;
export type DiffNodeData = z.infer<typeof diffNodeDataSchema>;
export type FilesNodeData = z.infer<typeof filesNodeDataSchema>;
export type BrowserNodeData = z.infer<typeof browserNodeDataSchema>;
export type AutomationNodeData = z.infer<typeof automationNodeDataSchema>;
export type AgentActivityNodeData = z.infer<typeof agentActivityNodeDataSchema>;
export type GitNodeData = z.infer<typeof gitNodeDataSchema>;
export type ForgeRepoRef = z.infer<typeof forgeRepoRefSchema>;
export type ForgeNodeData = z.infer<typeof forgeNodeDataSchema>;
export type ForgeItemNodeData = z.infer<typeof forgeItemNodeDataSchema>;
export type AutomationScheduleKind = (typeof AUTOMATION_SCHEDULE_KINDS)[number];
export type AgentActivitySource = (typeof AGENT_ACTIVITY_SOURCES)[number];
export type NativeRecurrence = z.infer<typeof nativeRecurrenceSchema>;
export type NativeRecurrenceDialect =
  (typeof NATIVE_RECURRENCE_DIALECTS)[number];
