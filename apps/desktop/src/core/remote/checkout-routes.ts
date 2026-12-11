import type { DatabaseSync } from "node:sqlite";

import { coreError } from "../http/errors";
import type { CoreContext } from "../main";
import { DomainError } from "../workspaces/support";
import { getWorkspace } from "../workspaces/table";
import { hostDirectory } from "./host-directory";
import {
  HostCheckouts,
  inspectReadiness,
  registerCheckout,
} from "./host-checkouts";

/**
 * 项目在别的电脑上的位置（契约 §152）。路由挂在机器下面，权限与机器登记同档
 * （`settings:*`，owner）：
 *
 *   GET    /api/execution-hosts/{hostId}/checkouts/{workspaceId}
 *   PUT    /api/execution-hosts/{hostId}/checkouts/{workspaceId}   { rootPath }
 *   DELETE /api/execution-hosts/{hostId}/checkouts/{workspaceId}
 *   POST   /api/execution-hosts/{hostId}/checkouts/{workspaceId}/readiness   { at? }
 */
export function installCheckoutRoutes(context: CoreContext): void {
  const { router } = context.server;
  const database: DatabaseSync = context.db.database;
  const failed = (failure: unknown) => {
    if (failure instanceof DomainError) {
      return coreError(failure.status, failure.code, failure.message);
    }
    throw failure;
  };
  const known = (workspaceId: string, hostId: string) => {
    getWorkspace(database, workspaceId);
    if (
      !hostDirectory()
        .list()
        .some((entry) => entry.hostId === hostId)
    ) {
      throw new DomainError(404, "host_unknown", "没有这台机器。");
    }
  };
  const body = (request: { json(): unknown }): Record<string, unknown> => {
    let value: unknown;
    try {
      value = request.json();
    } catch {
      throw new DomainError(400, "bad_request", "请求体不是 JSON");
    }
    return typeof value === "object" && value !== null
      ? (value as Record<string, unknown>)
      : {};
  };
  const base = "/api/execution-hosts/{hostId}/checkouts/{workspaceId}";

  router.handle("GET", base, (match) => {
    try {
      const hostId = match.params.hostId ?? "";
      const workspaceId = match.params.workspaceId ?? "";
      known(workspaceId, hostId);
      return {
        status: 200,
        body: {
          checkout:
            new HostCheckouts(database).get(workspaceId, hostId) ?? null,
        },
      };
    } catch (failure) {
      return failed(failure);
    }
  });
  router.handle("PUT", base, async (match, request) => {
    try {
      const hostId = match.params.hostId ?? "";
      const workspaceId = match.params.workspaceId ?? "";
      known(workspaceId, hostId);
      const rootPath = body(request).rootPath;
      if (typeof rootPath !== "string" || rootPath.trim() === "") {
        throw new DomainError(
          400,
          "bad_request",
          "rootPath 是那台电脑上仓库的绝对路径",
        );
      }
      return {
        status: 200,
        body: {
          checkout: await registerCheckout(
            database,
            workspaceId,
            hostId,
            rootPath.trim(),
          ),
        },
      };
    } catch (failure) {
      return failed(failure);
    }
  });
  router.handle("DELETE", base, (match) => {
    try {
      const hostId = match.params.hostId ?? "";
      const workspaceId = match.params.workspaceId ?? "";
      known(workspaceId, hostId);
      return {
        status: 200,
        body: {
          removed: new HostCheckouts(database).remove(workspaceId, hostId),
        },
      };
    } catch (failure) {
      return failed(failure);
    }
  });
  router.handle("POST", `${base}/readiness`, async (match, request) => {
    try {
      const hostId = match.params.hostId ?? "";
      const workspaceId = match.params.workspaceId ?? "";
      known(workspaceId, hostId);
      const workspace = getWorkspace(database, workspaceId);
      const machine = hostDirectory()
        .list()
        .find((entry) => entry.hostId === hostId);
      const at = body(request).at;
      const registered =
        (workspace.executionHostId ?? "") === hostId
          ? workspace.rootPath
          : new HostCheckouts(database).get(workspaceId, hostId)?.rootPath;
      if (registered === undefined) {
        throw new DomainError(
          409,
          "checkout_missing",
          "项目在这台机器上还没有登记检出。",
        );
      }
      const ref = await inspectReadiness(
        {
          hostId: workspace.executionHostId ?? "",
          root: workspace.rootPath,
          cwd: workspace.rootPath,
        },
        { hostId, name: machine?.name ?? hostId, root: registered },
        typeof at === "string" ? at : undefined,
        // 设置页只问「能不能派」：派活时通常会在检出旁建 worktree，所以不核对根的 HEAD。
        true,
      );
      return {
        status: 200,
        body: {
          ok: true,
          ref: { branch: ref.branch, commit: ref.commit, pushed: ref.pushed },
          fetchNeeded: !ref.present,
        },
      };
    } catch (failure) {
      return failed(failure);
    }
  });
}
