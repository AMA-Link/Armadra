import { z } from "zod";

import {
  forgeAccountListSchema,
  forgeAutoMergeSchema,
  forgeBranchDeletionSchema,
  forgeChecksSchema,
  forgeCommitsSchema,
  forgeFacetsSchema,
  forgeReviewersSchema,
  forgeConfigListSchema,
  forgeConfigSchema,
  forgeConversationSchema,
  forgeDetectionSchema,
  forgeFilesSchema,
  forgeHostsSchema,
  forgeIssuePageSchema,
  forgeIssueSchema,
  forgeMergeOptionsSchema,
  forgeMergedSchema,
  forgePullPageSchema,
  forgePullSchema,
  forgeRepositoryPageSchema,
  forgeReuseLocalLoginsSchema,
  workspaceRepositorySchema,
} from "../api/forge.js";
import { errors } from "./errors.js";
import { meta, oc } from "./meta.js";
import { lazySchema } from "../lazy-schema.js";

/**
 * `forge.*`（契约 §41.2）：Gitea / Forgejo 与 GitLab 的 issue、PR（GitLab 的
 * merge request）与配置。GitHub 仓库走 `github.*`（§41.1）——这里只用 `resolve`
 * 认出它是 GitHub，然后把面板交还给那一面。
 *
 * 出参复用 `api/forge.ts` 那套 schema：页面本来就拿它们解析，契约不另写一份。
 * 入参只校形状（字段的类型）：缺没缺、编号是否合法、`state` / `method` 是不是
 * 认识的值、字符串多长这些判断在域里（`core/forge/`），旧路径与 procedure 走同
 * 一份实现，拒绝的码与原话一样，所以这里不加 `min` / `max` 与必填之类会让入参
 * 校验抢在域前面拒绝的约束。
 *
 * 旧路径的参数是路径段与查询串：`number`、`limit`、`expectedRevision` 以字符串
 * 到达，procedure 里是数字，两种拼法都收。GitLab 多级子组的 `owner`（`group/sub`）
 * 整条编码成一段。配置有两个路径形（只有主机、主机加仓库），各是一对 procedure。
 *
 * 令牌只在 `putHostConfig` / `putRepoConfig` 的入参里出去一次，答案、日志与错误
 * 细节都不带它。
 *
 * 权限与路由表（`core/http/route-scopes.ts`）给旧路径的一致：读是 `github:read`，
 * 写是 `github:write`；`resolve` 虽是 `POST`，只是读。
 *
 * 每个入参都可带 `workspaceId`（§75）：读与识别先用那个工作空间
 * 自己的配置，配置的增删改落在它自己的那份上；不给是整台机器。它不改权限：
 * 托管平台仍是本机管理，判定不落到工作空间上。
 */

const base = { since: "1.11", contract: "§41.2" } as const;
const REPO = "/api/forge/repos/{host}/{owner}/{name}";

/** 可选的工作空间（§75）；缺省或 `""` 是整台机器。 */
const scoped = { workspaceId: z.string().optional() };

const repoRef = lazySchema(() =>
  z.object({
    host: z.string(),
    owner: z.string(),
    name: z.string(),
    ...scoped,
  }),
);

/** 一条 issue / PR 的编号：旧路径是路径段（字符串），procedure 是数字。 */
const numbered = lazySchema(() =>
  repoRef.extend({ number: z.union([z.number(), z.string()]) }),
);

const listing = lazySchema(() =>
  repoRef.extend({
    state: z.string().optional(),
    cursor: z.string().optional(),
    limit: z.union([z.number(), z.string()]).optional(),
    /** §112.1：限定词串、排序与页码；给了其中任一项才答计数与页码。 */
    q: z.string().optional(),
    sort: z.string().optional(),
    direction: z.string().optional(),
    page: z.union([z.number(), z.string()]).optional(),
  }),
);

const config = lazySchema(() =>
  z.object({
    ...scoped,
    forge: z.string().optional(),
    apiBase: z.string().optional(),
    /** 缺省保留已存的令牌；`""` 删掉它。 */
    token: z.string().optional(),
    expectedRevision: z.number().int().optional(),
  }),
);

const mergeBody = lazySchema(() =>
  numbered.extend({
    method: z.string().optional(),
    headSha: z.string().optional(),
  }),
);

const read = errors.pick(
  "bad_request",
  "not_found",
  "forge_not_configured",
  "forge_credential_rejected",
  "forge_forbidden",
  "forge_scope",
  "rate_limited",
  "forge_unavailable",
);
const write = errors.pick(
  "bad_request",
  "not_found",
  "conflict",
  "rebase_started",
  "forge_not_configured",
  "forge_credential_rejected",
  "forge_forbidden",
  "forge_scope",
  "rate_limited",
  "unknown_outcome",
  "forge_unavailable",
);
const settings = errors.pick("bad_request", "not_found", "conflict");

const removal = lazySchema(() => z.object({ removed: z.boolean() }));
const cancellation = lazySchema(() => z.object({ cancelled: z.boolean() }));

export const forge = {
  /* -------------------------------- 配置 -------------------------------- */
  /** 配置行，令牌只说有没有存。 */
  configs: oc
    .input(lazySchema(() => z.object(scoped)))
    .output(forgeConfigListSchema)
    .meta(
      meta({
        ...base,
        scope: "github:read",
        legacy: { method: "GET", path: "/api/forge/configs" },
      }),
    ),
  /** 存一条主机级配置；`expectedRevision` 为 0 或缺省时新建。 */
  putHostConfig: oc
    .input(lazySchema(() => config.extend({ host: z.string() })))
    .output(forgeConfigSchema)
    .errors(settings)
    .meta(
      meta({
        ...base,
        scope: "github:write",
        legacy: { method: "PUT", path: "/api/forge/configs/{host}" },
      }),
    ),
  removeHostConfig: oc
    .input(
      lazySchema(() =>
        z.object({
          host: z.string(),
          expectedRevision: z.union([z.number(), z.string()]).optional(),
          ...scoped,
        }),
      ),
    )
    .output(removal)
    .errors(settings)
    .meta(
      meta({
        ...base,
        scope: "github:write",
        legacy: { method: "DELETE", path: "/api/forge/configs/{host}" },
      }),
    ),
  /** 存一条仓库级配置（覆盖主机级）。 */
  putRepoConfig: oc
    .input(lazySchema(() => config.extend(repoRef.shape)))
    .output(forgeConfigSchema)
    .errors(settings)
    .meta(
      meta({
        ...base,
        scope: "github:write",
        legacy: {
          method: "PUT",
          path: "/api/forge/configs/{host}/{owner}/{name}",
        },
      }),
    ),
  removeRepoConfig: oc
    .input(
      lazySchema(() =>
        repoRef.extend({ expectedRevision: z.union([z.number(), z.string()]) }),
      ),
    )
    .output(removal)
    .errors(settings)
    .meta(
      meta({
        ...base,
        scope: "github:write",
        legacy: {
          method: "DELETE",
          path: "/api/forge/configs/{host}/{owner}/{name}",
        },
      }),
    ),

  /* ------------------------------- 识别 --------------------------------- */
  /** 一个 git 远端地址 → 识别结果。地址在体里：它可能带凭据。 */
  resolve: oc
    .input(
      lazySchema(() =>
        z.object({ remoteUrl: z.string().optional(), ...scoped }),
      ),
    )
    .output(forgeDetectionSchema)
    .errors(errors.pick("bad_request"))
    .meta(
      meta({
        ...base,
        scope: "github:read",
        legacy: { method: "POST", path: "/api/forge/resolve" },
      }),
    ),
  detect: oc
    .input(repoRef)
    .output(forgeDetectionSchema)
    .errors(errors.pick("bad_request"))
    .meta(
      meta({
        ...base,
        scope: "github:read",
        legacy: { method: "GET", path: REPO },
      }),
    ),

  /* ----------------------- 工作空间 → 仓库（§111） ----------------------- */
  /** 读工作空间的 git remote、挑主 remote、识别每个 remote；读不到说原因。 */
  workspaceRepository: oc
    .input(lazySchema(() => z.object({ workspaceId: z.string() })))
    .output(workspaceRepositorySchema)
    .errors(errors.pick("bad_request", "not_found"))
    .meta(
      meta({
        since: "1.56",
        contract: "§111.1",
        scope: "github:read",
        workspaceKey: "workspaceId",
        legacy: { method: "POST", path: "/api/forge/workspace-repository" },
      }),
    ),
  /** 切工作空间的主 remote；`null` 回到默认顺序。答案同 `workspaceRepository`。 */
  selectWorkspaceRemote: oc
    .input(
      lazySchema(() =>
        z.object({ workspaceId: z.string(), remote: z.string().nullable() }),
      ),
    )
    .output(workspaceRepositorySchema)
    .errors(errors.pick("bad_request", "not_found"))
    .meta(
      meta({
        since: "1.56",
        contract: "§111.1",
        // 只改这个工作空间默认认哪个 remote，不碰远端：按读算。
        scope: "github:read",
        workspaceKey: "workspaceId",
        legacy: { method: "PUT", path: "/api/forge/workspace-repository" },
      }),
    ),

  /* ------------------- 已识别的主机与本机登录（§111.6） ------------------- */
  /** 已识别的主机：remote 里见过的、配置表里的、GitHub 凭据的，各带平台与令牌来源。 */
  hosts: oc
    .input(lazySchema(() => z.object(scoped)))
    .output(forgeHostsSchema)
    .meta(
      meta({
        since: "1.56",
        contract: "§111.6",
        scope: "github:read",
        legacy: { method: "GET", path: "/api/forge/hosts" },
      }),
    ),
  /** 开或关「复用本机登录」；关掉时缓存的令牌立即丢掉。机器设置，按设置写档。 */
  setReuseLocalLogins: oc
    .input(lazySchema(() => z.object({ enabled: z.boolean() })))
    .output(forgeReuseLocalLoginsSchema)
    .errors(errors.pick("bad_request"))
    .meta(
      meta({
        since: "1.56",
        contract: "§111.6",
        scope: "settings:write",
        legacy: { method: "PUT", path: "/api/forge/reuse-local-logins" },
      }),
    ),

  /* ------------------------------ 列仓库 -------------------------------- */
  /** 能列仓库的账号：配了凭据的 GitHub 与带令牌的主机级配置（§29.7）。 */
  accounts: oc
    .input(lazySchema(() => z.object(scoped)))
    .output(forgeAccountListSchema)
    .meta(
      meta({
        ...base,
        since: "1.38",
        scope: "github:read",
        legacy: { method: "GET", path: "/api/forge/accounts" },
      }),
    ),
  /** 一个账号能看到的仓库，带克隆地址，最近更新的在前；翻页同 issues。 */
  repositories: oc
    .input(
      lazySchema(() =>
        z.object({
          host: z.string(),
          cursor: z.string().optional(),
          limit: z.union([z.number(), z.string()]).optional(),
          ...scoped,
        }),
      ),
    )
    .output(forgeRepositoryPageSchema)
    .errors(read)
    .meta(
      meta({
        ...base,
        since: "1.38",
        scope: "github:read",
        legacy: { method: "GET", path: "/api/forge/accounts/{host}/repos" },
      }),
    ),

  /* ------------------------------- issue -------------------------------- */
  /** 列表不带正文：详情把整份拿回来。 */
  issues: oc
    .input(listing)
    .output(forgeIssuePageSchema)
    .errors(read)
    .meta(
      meta({
        ...base,
        scope: "github:read",
        legacy: { method: "GET", path: `${REPO}/issues` },
      }),
    ),
  issue: oc
    .input(numbered)
    .output(forgeIssueSchema)
    .errors(read)
    .meta(
      meta({
        ...base,
        scope: "github:read",
        legacy: { method: "GET", path: `${REPO}/issues/{number}` },
      }),
    ),
  setIssueState: oc
    .input(lazySchema(() => numbered.extend({ state: z.string().optional() })))
    .output(forgeIssueSchema)
    .errors(write)
    .meta(
      meta({
        ...base,
        scope: "github:write",
        legacy: { method: "PATCH", path: `${REPO}/issues/{number}` },
      }),
    ),

  /* --------------------------------- PR --------------------------------- */
  pulls: oc
    .input(listing)
    .output(forgePullPageSchema)
    .errors(read)
    .meta(
      meta({
        ...base,
        scope: "github:read",
        legacy: { method: "GET", path: `${REPO}/pulls` },
      }),
    ),
  createPull: oc
    .input(
      lazySchema(() =>
        repoRef.extend({
          title: z.string().optional(),
          body: z.string().optional(),
          head: z.string().optional(),
          base: z.string().optional(),
          draft: z.boolean().optional(),
        }),
      ),
    )
    .output(forgePullSchema)
    .errors(write)
    .meta(
      meta({
        ...base,
        scope: "github:write",
        legacy: { method: "POST", path: `${REPO}/pulls`, successStatus: 201 },
      }),
    ),
  pull: oc
    .input(numbered)
    .output(forgePullSchema)
    .errors(read)
    .meta(
      meta({
        ...base,
        scope: "github:read",
        legacy: { method: "GET", path: `${REPO}/pulls/{number}` },
      }),
    ),
  pullFiles: oc
    .input(numbered)
    .output(forgeFilesSchema)
    .errors(read)
    .meta(
      meta({
        ...base,
        scope: "github:read",
        legacy: { method: "GET", path: `${REPO}/pulls/{number}/files` },
      }),
    ),
  pullChecks: oc
    .input(numbered)
    .output(forgeChecksSchema)
    .errors(read)
    .meta(
      meta({
        ...base,
        scope: "github:read",
        legacy: { method: "GET", path: `${REPO}/pulls/{number}/checks` },
      }),
    ),
  /** issue 的评论（时间正序）；正文是别人写的材料。 */
  issueComments: oc
    .input(numbered)
    .output(forgeConversationSchema)
    .errors(read)
    .meta(
      meta({
        since: "1.56",
        contract: "§111.4",
        scope: "github:read",
        legacy: { method: "GET", path: `${REPO}/issues/{number}/comments` },
      }),
    ),
  /** PR 的评论、行内评论与评审（时间正序）。 */
  pullComments: oc
    .input(numbered)
    .output(forgeConversationSchema)
    .errors(read)
    .meta(
      meta({
        since: "1.56",
        contract: "§111.4",
        scope: "github:read",
        legacy: { method: "GET", path: `${REPO}/pulls/{number}/comments` },
      }),
    ),
  /** PR 的审查者与各自结论（§112.3）。 */
  pullReviewers: oc
    .input(numbered)
    .output(forgeReviewersSchema)
    .errors(read)
    .meta(
      meta({
        since: "1.57",
        contract: "§112.3",
        scope: "github:read",
        legacy: { method: "GET", path: `${REPO}/pulls/{number}/reviewers` },
      }),
    ),
  /** PR 的提交，时间正序（§112.3）。 */
  pullCommits: oc
    .input(numbered)
    .output(forgeCommitsSchema)
    .errors(read)
    .meta(
      meta({
        since: "1.57",
        contract: "§112.3",
        scope: "github:read",
        legacy: { method: "GET", path: `${REPO}/pulls/{number}/commits` },
      }),
    ),
  /** 筛选下拉的候选：标签、里程碑、可指派的人；按仓库短缓存（§112.3）。 */
  facets: oc
    .input(repoRef)
    .output(forgeFacetsSchema)
    .errors(read)
    .meta(
      meta({
        since: "1.57",
        contract: "§112.3",
        scope: "github:read",
        legacy: { method: "GET", path: `${REPO}/facets` },
      }),
    ),
  /** 这个仓库现在能用的合并方式与自动合并（GitLab 按项目设置）。 */
  mergeOptions: oc
    .input(repoRef)
    .output(forgeMergeOptionsSchema)
    .errors(read)
    .meta(
      meta({
        ...base,
        scope: "github:read",
        legacy: { method: "GET", path: `${REPO}/merge-options` },
      }),
    ),
  /** 按页面显示过的 head 合并：head 动了答 `conflict`。 */
  merge: oc
    .input(mergeBody)
    .output(forgeMergedSchema)
    .errors(write)
    .meta(
      meta({
        ...base,
        scope: "github:write",
        legacy: { method: "POST", path: `${REPO}/pulls/{number}/merge` },
      }),
    ),
  /** 流水线 / 检查通过后合并（GitLab、Gitea）；没有这个能力的平台答 `bad_request`。 */
  autoMerge: oc
    .input(mergeBody)
    .output(forgeAutoMergeSchema)
    .errors(write)
    .meta(
      meta({
        ...base,
        scope: "github:write",
        legacy: { method: "POST", path: `${REPO}/pulls/{number}/auto-merge` },
      }),
    ),
  cancelAutoMerge: oc
    .input(numbered)
    .output(cancellation)
    .errors(write)
    .meta(
      meta({
        ...base,
        scope: "github:write",
        legacy: {
          method: "DELETE",
          path: `${REPO}/pulls/{number}/auto-merge`,
        },
      }),
    ),
  /** 合并后删源分支：分支动过、受保护、来自 fork 或还没合并时答 `deleted: false`。 */
  deleteBranch: oc
    .input(
      lazySchema(() => numbered.extend({ headSha: z.string().optional() })),
    )
    .output(forgeBranchDeletionSchema)
    .errors(write)
    .meta(
      meta({
        ...base,
        scope: "github:write",
        legacy: { method: "DELETE", path: `${REPO}/pulls/{number}/branch` },
      }),
    ),
};
