import { z } from "zod";
import { lazySchema } from "../lazy-schema.js";

/**
 * Hosted forges (contract §29): GitHub, Gitea / Forgejo and (from G5-15)
 * GitLab behind one shape. GitHub keeps its own `/api/github/*` surface (§5);
 * `/api/forge/*` reaches the same client and credential for GitHub remotes.
 *
 * Tokens never appear here — a config only says whether one is stored.
 */

export const FORGE_KINDS = ["github", "gitea", "gitlab"] as const;
export const forgeKindSchema = lazySchema(() => z.enum(FORGE_KINDS));
export type ForgeKind = (typeof FORGE_KINDS)[number];

/** Forges configurable through `/api/forge/configs` (GitHub uses §5). */
export const CONFIGURABLE_FORGES = ["gitea", "gitlab"] as const;
export const configurableForgeSchema = lazySchema(() =>
  z.enum(CONFIGURABLE_FORGES),
);
export type ConfigurableForge = (typeof CONFIGURABLE_FORGES)[number];

export const forgeRepoSchema = lazySchema(() =>
  z.object({
    host: z.string(),
    owner: z.string(),
    name: z.string(),
  }),
);
export type ForgeRepo = z.infer<typeof forgeRepoSchema>;

/** Where a token came from (§111.2); `null` when there is none. */
export const FORGE_CREDENTIAL_SOURCES = [
  "ghCli",
  "glab",
  "tea",
  "gitCredential",
  "stored",
] as const;
export const forgeCredentialSourceSchema = lazySchema(() =>
  z.enum(FORGE_CREDENTIAL_SOURCES),
);
export type ForgeCredentialSource = z.infer<typeof forgeCredentialSourceSchema>;

/** `GET /api/forge/repos/{host}/{owner}/{name}`, `POST /api/forge/resolve` (§29.2). */
export const forgeDetectionSchema = lazySchema(() =>
  z.object({
    repository: forgeRepoSchema,
    forge: forgeKindSchema.nullable(),
    source: z.enum(["github", "config"]).nullable(),
    configKey: z.string().nullable(),
    apiBase: z.string().nullable(),
    webUrl: z.string().nullable(),
    credential: z.boolean(),
    /** Where the token comes from (§111.2). Older cores omit it (and `workspaceRepository` / hosts always give it). */
    credentialSource: forgeCredentialSourceSchema.nullable().optional(),
    accountLogin: z.string().nullable(),
  }),
);
export type ForgeDetection = z.infer<typeof forgeDetectionSchema>;

/** Which rule picked the workspace's main remote (§111.1). */
export const FORGE_REMOTE_SELECTED_BY = [
  "user",
  "ghResolved",
  "upstream",
  "origin",
  "first",
] as const;

/** `POST|PUT /api/forge/workspace-repository` (§111.1). */
export const workspaceRepositorySchema = lazySchema(() =>
  z.object({
    reason: z.enum(["ok", "notGit", "noRemote", "remoteHostUnavailable"]),
    selected: z.string().nullable(),
    selectedBy: z.enum(FORGE_REMOTE_SELECTED_BY).nullable(),
    remotes: z.array(
      z.object({
        name: z.string(),
        /** Credentials in the address are stripped. */
        url: z.string(),
        detection: forgeDetectionSchema.nullable(),
      }),
    ),
  }),
);
export type WorkspaceRepository = z.infer<typeof workspaceRepositorySchema>;

/** `GET /api/forge/hosts` (§111.6): hosts the core has recognised. */
export const forgeHostsSchema = lazySchema(() =>
  z.object({
    /** Whether the core reads this machine's gh / glab / tea / git logins. */
    reuseLocalLogins: z.boolean(),
    hosts: z.array(
      z.object({
        host: z.string(),
        forge: forgeKindSchema.nullable(),
        credentialSource: forgeCredentialSourceSchema.nullable(),
        accountLogin: z.string().nullable(),
        credential: z.boolean(),
      }),
    ),
  }),
);
export type ForgeHosts = z.infer<typeof forgeHostsSchema>;

/** `PUT /api/forge/reuse-local-logins` (§111.6). */
export const forgeReuseLocalLoginsSchema = lazySchema(() =>
  z.object({
    reuseLocalLogins: z.boolean(),
  }),
);

/** One comment or review of an issue / pull request (§111.4). */
export const forgeConversationItemSchema = lazySchema(() =>
  z.object({
    id: z.string(),
    kind: z.enum(["comment", "review"]),
    author: z.string().nullable(),
    body: z.string(),
    state: z.string().nullable(),
    url: z.string(),
    createdAtMs: z.number(),
  }),
);
export type ForgeConversationItem = z.infer<typeof forgeConversationItemSchema>;

/** `GET .../issues/{n}/comments`, `GET .../pulls/{n}/comments` (§111.4). */
export const forgeConversationSchema = lazySchema(() =>
  z.object({
    items: z.array(forgeConversationItemSchema),
  }),
);
export type ForgeConversationPage = z.infer<typeof forgeConversationSchema>;

/** One row of `GET /api/forge/configs` (§29.3). */
export const forgeConfigSchema = lazySchema(() =>
  z.object({
    /** 这一行属于哪个工作空间；整台机器的为 `null`（§75）。旧 core 不给。 */
    workspaceId: z.string().nullable().default(null),
    repoKey: z.string(),
    forge: forgeKindSchema,
    apiBase: z.string(),
    credential: z.boolean(),
    accountLogin: z.string().nullable(),
    revision: z.number().int().positive(),
    createdAtMs: z.number().int(),
    updatedAtMs: z.number().int(),
  }),
);
export type ForgeConfig = z.infer<typeof forgeConfigSchema>;

export const forgeConfigListSchema = lazySchema(() =>
  z.object({
    configs: z.array(forgeConfigSchema),
  }),
);

/** `PUT /api/forge/configs/{host}[/{owner}/{name}]` body. */
export const putForgeConfigSchema = lazySchema(() =>
  z.object({
    forge: configurableForgeSchema,
    /** Site root or API root (`…/api/v1` for Gitea, `…/api/v4` for GitLab). */
    apiBase: z.string().min(1).max(2048),
    /** Omit to keep the stored token (dropped if `apiBase` changes); `""` removes it. */
    token: z.string().max(512).optional(),
    expectedRevision: z.number().int().nonnegative().optional(),
  }),
);
export type PutForgeConfig = z.infer<typeof putForgeConfigSchema>;

export const forgeIssueSchema = lazySchema(() =>
  z.object({
    number: z.number().int().positive(),
    title: z.string(),
    /** Empty in list responses; the detail carries the whole text. */
    body: z.string(),
    state: z.enum(["open", "closed"]),
    author: z.string().nullable(),
    labels: z.array(z.string()),
    commentCount: z.number().int().nonnegative(),
    url: z.string(),
    createdAtMs: z.number().int(),
    updatedAtMs: z.number().int(),
    closedAtMs: z.number().int().nullable(),
    /** §112 新增；旧 core 不给时取缺省。 */
    assignees: z.array(z.string()).default([]),
    milestone: z.string().nullable().default(null),
    /** 关联的 PR 数。 */
    linkedPulls: z.number().int().nonnegative().default(0),
  }),
);
export type ForgeIssue = z.infer<typeof forgeIssueSchema>;

export const forgeReviewDecisionSchema = lazySchema(() =>
  z.enum(["approved", "changesRequested", "reviewRequired"]),
);

/** 列表行上的检查汇总：结论加「通过数 / 总数」（§112.2）。 */
export const forgeChecksSummarySchema = lazySchema(() =>
  z.object({
    rollup: z.enum(["pending", "success", "failure", "neutral", "none"]),
    passed: z.number().int().nonnegative(),
    total: z.number().int().nonnegative(),
  }),
);
export type ForgeChecksSummary = z.infer<typeof forgeChecksSummarySchema>;

export const forgePullSchema = lazySchema(() =>
  z.object({
    number: z.number().int().positive(),
    title: z.string(),
    body: z.string(),
    state: z.enum(["open", "closed", "merged"]),
    draft: z.boolean(),
    author: z.string().nullable(),
    baseRef: z.string(),
    headRef: z.string(),
    headSha: z.string(),
    mergeable: z.enum(["mergeable", "conflicting", "unknown"]),
    url: z.string(),
    createdAtMs: z.number().int(),
    updatedAtMs: z.number().int(),
    mergedAtMs: z.number().int().nullable(),
    /** Queued to merge when the pipeline succeeds (GitLab, §29.6). */
    autoMerge: z.boolean().default(false),
    /** The head branch lives in another repository. */
    fromFork: z.boolean().default(false),
    /* §112.2: everything below is optional with a default. */
    labels: z.array(z.string()).default([]),
    assignees: z.array(z.string()).default([]),
    milestone: z.string().nullable().default(null),
    commentCount: z.number().int().nonnegative().default(0),
    reviewDecision: forgeReviewDecisionSchema.nullable().default(null),
    checks: forgeChecksSummarySchema.nullable().default(null),
    additions: z.number().int().nonnegative().nullable().default(null),
    deletions: z.number().int().nonnegative().nullable().default(null),
    changedFiles: z.number().int().nonnegative().nullable().default(null),
    commitCount: z.number().int().nonnegative().nullable().default(null),
    /** Issue numbers this PR closes (`Closes #n`). */
    linkedIssues: z.array(z.number().int().positive()).default([]),
    /** `member` / `contributor` / `firstTimeContributor`…; `null` when unknown. */
    authorAssociation: z.string().nullable().default(null),
  }),
);
export type ForgePull = z.infer<typeof forgePullSchema>;

/** Counts and page numbers, given only for a search/sort/page request (§112.1). */
const pageExtras = {
  totalCount: z.number().int().nonnegative().nullable().optional(),
  openCount: z.number().int().nonnegative().nullable().optional(),
  closedCount: z.number().int().nonnegative().nullable().optional(),
  page: z.number().int().positive().nullable().optional(),
  pageCount: z.number().int().positive().nullable().optional(),
  /** Qualifiers this forge cannot apply and ignored. */
  unsupported: z.array(z.string()).optional(),
};
export const forgeIssuePageSchema = lazySchema(() =>
  z.object({
    items: z.array(forgeIssueSchema),
    nextCursor: z.string().nullable(),
    ...pageExtras,
  }),
);
export const forgePullPageSchema = lazySchema(() =>
  z.object({
    items: z.array(forgePullSchema),
    nextCursor: z.string().nullable(),
    ...pageExtras,
  }),
);

/** `GET …/pulls/{n}/reviewers` (§112.3). */
export const forgeReviewerSchema = lazySchema(() =>
  z.object({
    login: z.string(),
    state: z.enum([
      "approved",
      "changesRequested",
      "commented",
      "pending",
      "dismissed",
    ]),
    submittedAtMs: z.number().int().nullable(),
  }),
);
export const forgeReviewersSchema = lazySchema(() =>
  z.object({
    reviewers: z.array(forgeReviewerSchema),
  }),
);
export type ForgeReviewer = z.infer<typeof forgeReviewerSchema>;

/** `GET …/pulls/{n}/commits` (§112.3). */
export const forgeCommitSchema = lazySchema(() =>
  z.object({
    sha: z.string(),
    title: z.string(),
    author: z.string().nullable(),
    authoredAtMs: z.number().int(),
    url: z.string(),
  }),
);
export const forgeCommitsSchema = lazySchema(() =>
  z.object({
    commits: z.array(forgeCommitSchema),
  }),
);
export type ForgeCommit = z.infer<typeof forgeCommitSchema>;

/** `GET …/facets` (§112.3): candidates for the filter dropdowns. */
export const forgeFacetsSchema = lazySchema(() =>
  z.object({
    labels: z.array(
      z.object({ name: z.string(), color: z.string().nullable() }),
    ),
    milestones: z.array(z.object({ title: z.string(), open: z.boolean() })),
    assignees: z.array(z.string()),
  }),
);
export type ForgeFacets = z.infer<typeof forgeFacetsSchema>;

/**
 * One repository an account can see (§29.7). `owner` may be a GitLab
 * namespace path; `cloneUrl` is the http(s) clone URL, `sshUrl` is `""` when
 * the forge gave none.
 */
export const forgeRepositorySchema = lazySchema(() =>
  z.object({
    host: z.string(),
    owner: z.string(),
    name: z.string(),
    forge: forgeKindSchema,
    description: z.string(),
    private: z.boolean(),
    fork: z.boolean(),
    archived: z.boolean(),
    defaultBranch: z.string(),
    cloneUrl: z.string(),
    sshUrl: z.string(),
    webUrl: z.string(),
    updatedAtMs: z.number().int(),
  }),
);
export type ForgeRepository = z.infer<typeof forgeRepositorySchema>;

export const forgeRepositoryPageSchema = lazySchema(() =>
  z.object({
    items: z.array(forgeRepositorySchema),
    nextCursor: z.string().nullable(),
  }),
);
export type ForgeRepositoryPage = z.infer<typeof forgeRepositoryPageSchema>;

/** An account that can list repositories: GitHub or a host-level config. */
export const forgeAccountSchema = lazySchema(() =>
  z.object({
    host: z.string(),
    forge: forgeKindSchema,
    accountLogin: z.string().nullable(),
  }),
);
export type ForgeAccount = z.infer<typeof forgeAccountSchema>;

export const forgeAccountListSchema = lazySchema(() =>
  z.object({
    accounts: z.array(forgeAccountSchema),
  }),
);

export const forgeFileSchema = lazySchema(() =>
  z.object({
    path: z.string(),
    previousPath: z.string().nullable(),
    status: z.enum(["added", "modified", "removed", "renamed", "other"]),
    additions: z.number().int().nonnegative(),
    deletions: z.number().int().nonnegative(),
    patch: z.string().nullable(),
  }),
);
export type ForgeFile = z.infer<typeof forgeFileSchema>;
export const forgeFilesSchema = lazySchema(() =>
  z.object({ files: z.array(forgeFileSchema) }),
);

export const forgeCheckStateSchema = lazySchema(() =>
  z.enum(["pending", "success", "failure", "neutral"]),
);
export const forgeChecksSchema = lazySchema(() =>
  z.object({
    headSha: z.string(),
    rollup: z.enum(["pending", "success", "failure", "neutral", "none"]),
    checks: z.array(
      z.object({
        name: z.string(),
        state: forgeCheckStateSchema,
        url: z.string().nullable(),
      }),
    ),
  }),
);
export type ForgeChecks = z.infer<typeof forgeChecksSchema>;

export const createForgePullSchema = lazySchema(() =>
  z.object({
    title: z.string().min(1).max(256),
    body: z.string().max(65_536).optional(),
    head: z.string().min(1).max(255),
    base: z.string().min(1).max(255),
    draft: z.boolean().optional(),
  }),
);

export const mergeForgePullSchema = lazySchema(() =>
  z.object({
    method: z.enum(["merge", "squash", "rebase"]).optional(),
    headSha: z.string().regex(/^([0-9a-f]{40}|[0-9a-f]{64})$/),
  }),
);

export const forgeMergedSchema = lazySchema(() =>
  z.object({
    merged: z.literal(true),
    sha: z.string().nullable(),
  }),
);

/** `GET …/merge-options` (§29.4): the methods this repository accepts now. */
export const forgeMergeOptionsSchema = lazySchema(() =>
  z.object({
    methods: z.array(z.enum(["merge", "squash", "rebase"])),
    /** "Merge when the pipeline succeeds" is available (GitLab). */
    autoMerge: z.boolean().default(false),
    /** The project runs merge trains: auto-merge joins the train. */
    mergeTrain: z.boolean().default(false),
  }),
);
export type ForgeMergeOptions = z.infer<typeof forgeMergeOptionsSchema>;

/** `POST …/pulls/{number}/auto-merge`: merged now, or queued (maybe on a train). */
export const forgeAutoMergeSchema = lazySchema(() =>
  z.object({
    merged: z.boolean(),
    sha: z.string().nullable(),
    train: z.boolean(),
  }),
);
export type ForgeAutoMerge = z.infer<typeof forgeAutoMergeSchema>;

/** `DELETE …/pulls/{number}/branch`: deleted, or why not (`reasonCode`). */
export const forgeBranchDeletionSchema = lazySchema(() =>
  z.object({
    deleted: z.boolean(),
    reasonCode: z.string(),
  }),
);

/** Refusal codes of `/api/forge/*` besides the shared ones (§29.5). */
export const FORGE_ERROR_CODES = [
  "forge_not_configured",
  "forge_credential_rejected",
  "forge_forbidden",
  "forge_scope",
  "forge_unavailable",
  "unknown_outcome",
  "rate_limited",
  "conflict",
  "rebase_started",
] as const;
