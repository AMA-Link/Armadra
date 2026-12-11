import type { RouteEntry } from "./routes";

/** 从 `routes.ts` 拆出的三张「同前缀、按方法」的子表；`ROUTES` 在原位置展开它们。 */
/** `/api/workflows/*` 的路由（契约 §15、§43.2–§43.3）：路径与它收的方法。 */
export const WORKFLOW_ROUTES: readonly RouteEntry[] = (
  [
    ["/drafts", ["GET"]],
    ["/drafts/{draftId}", ["GET"]],
    ["/drafts/{draftId}/confirm", ["POST"]],
    ["/drafts/{draftId}/discard", ["POST"]],
    ["/templates", ["GET", "POST"]],
    ["/templates/{templateId}", ["GET", "PUT", "DELETE"]],
    ["/templates/{templateId}/upgrade-schedules", ["POST"]],
    ["/templates/{templateId}/export", ["POST"]],
    ["/files", ["GET"]],
    ["/files/import", ["POST"]],
    ["/runs", ["GET", "POST"]],
    ["/runs/{runId}", ["GET"]],
    ["/runs/{runId}/cancel", ["POST"]],
    ["/runs/{runId}/gates/{stepId}", ["POST"]],
    ["/tasks", ["GET"]],
    ["/integrations", ["GET"]],
    ["/tasks/read-replies", ["POST"]],
    ["/tasks/{taskId}/retry", ["POST"]],
    ["/tasks/{taskId}/reports", ["GET"]],
    ["/sources", ["GET", "POST"]],
    ["/sources/{id}", ["DELETE"]],
    ["/intake", ["GET"]],
    ["/intake/{candidateId}/review", ["POST"]],
  ] as const
).map(([path, methods]) => ({
  path: `/api/workflows${path}`,
  methods,
  surface: "runtime",
  implemented: true,
}));

/** `/api/forge/repos/{host}/{owner}/{name}/*` 的路由（契约 §41）：路径与它收的方法。 */
export const FORGE_REPO_ROUTES: readonly RouteEntry[] = (
  [
    ["", ["GET"]],
    ["/issues", ["GET"]],
    ["/issues/{number}", ["GET", "PATCH"]],
    ["/issues/{number}/comments", ["GET"]],
    ["/pulls", ["GET", "POST"]],
    ["/pulls/{number}", ["GET"]],
    ["/pulls/{number}/comments", ["GET"]],
    ["/pulls/{number}/files", ["GET"]],
    ["/pulls/{number}/checks", ["GET"]],
    ["/pulls/{number}/reviewers", ["GET"]],
    ["/pulls/{number}/commits", ["GET"]],
    ["/facets", ["GET"]],
    ["/pulls/{number}/merge", ["POST"]],
    ["/merge-options", ["GET"]],
    ["/pulls/{number}/auto-merge", ["POST", "DELETE"]],
    ["/pulls/{number}/branch", ["DELETE"]],
  ] as const
).map(([path, methods]) => ({
  path: `/api/forge/repos/{host}/{owner}/{name}${path}`,
  methods,
  surface: "runtime",
  implemented: true,
}));

/** `/api/sources/remotes/{serviceId}/*` 的路由（契约 §33.2、§33.6、§61、§63）。 */
export const REMOTE_SERVICE_ROUTES: readonly RouteEntry[] = (
  [
    ["", ["PUT", "DELETE"]],
    ["/poll", ["POST"]],
    ["/sources", ["GET"]],
    ["/spaces", ["GET"]],
    ["/register", ["POST"]],
    ["/mount", ["POST"]],
    ["/session", ["POST"]],
    ["/logout", ["POST"]],
    ["/password", ["POST"]],
  ] as const
).map(([path, methods]) => ({
  path: `/api/sources/remotes/{serviceId}${path}`,
  methods,
  surface: "runtime",
  implemented: true,
}));

/**
 * `/api/forge/*` 里不带仓库的路由，加上带仓库的 {@link FORGE_REPO_ROUTES}（契约
 * §29、§111）：账号与仓库列表、配置、`resolve`、已识别的主机、「复用本机登录」开关、
 * 工作空间 → 仓库。`resolve` 是读，登记时声明 `github:read`。
 */
export const FORGE_ROUTES: readonly RouteEntry[] = [
  ...(
    [
      ["/api/forge/accounts", ["GET"]],
      ["/api/forge/accounts/{host}/repos", ["GET"]],
      ["/api/forge/configs", ["GET"]],
      ["/api/forge/configs/{host}", ["PUT", "DELETE"]],
      ["/api/forge/configs/{host}/{owner}/{name}", ["PUT", "DELETE"]],
      ["/api/forge/resolve", ["POST"]],
      ["/api/forge/hosts", ["GET"]],
      ["/api/forge/reuse-local-logins", ["PUT"]],
      ["/api/forge/workspace-repository", ["POST", "PUT"]],
    ] as const
  ).map(([path, methods]): RouteEntry => ({
    path,
    methods,
    surface: "runtime",
    implemented: true,
  })),
  ...FORGE_REPO_ROUTES,
];

/**
 * 提交作者的 GitHub 头像（契约 §40.2，#927）：只读，体是 `{ ids }` 所以用
 * `POST`；`route-scopes.ts` 把它与 `git/log` 一样按读授权。
 */
export const GIT_AVATAR_ROUTES: readonly RouteEntry[] = [
  {
    path: "/api/workspaces/{workspaceId}/git/avatars",
    methods: ["POST"],
    surface: "runtime",
    implemented: true,
  },
];

/** 项目在别的电脑上的检出（契约 §152）：登记、读、删，与就绪核对。 */
export const CHECKOUT_ROUTES: readonly RouteEntry[] = [
  {
    path: "/api/execution-hosts/{hostId}/checkouts/{workspaceId}",
    methods: ["GET", "PUT", "DELETE"],
    surface: "runtime",
    implemented: true,
  },
  {
    path: "/api/execution-hosts/{hostId}/checkouts/{workspaceId}/readiness",
    methods: ["POST"],
    surface: "runtime",
    implemented: true,
  },
];
