import {
  GIT_CAPABILITY,
  GIT_OPERATIONS_CAPABILITY,
  INTEGRATION_V3_CAPABILITY,
  PROCESS_CAPABILITY,
  TERMINAL_CAPABILITY,
} from "../../remote/capabilities";
import {
  type HostFacts,
  type Machine,
  hostDirectory,
  sameMinor,
} from "../../remote/host-directory";
import {
  type TargetWorktree,
  HostCheckouts,
  WORKTREE_NAME,
  ensureTargetWorktree,
  confirmReadiness,
  inspectReadiness,
} from "../../remote/host-checkouts";
import { RemoteError } from "../../remote/worker";
import { type NodeHost, nodeHostOf } from "../../terminal/node-host";
import { DomainError } from "../../workspaces/support";
import { getWorkspace } from "../../workspaces/table";
import type { Caller } from "../nodes";
import { Refusal, Refused, nonce } from "../refusals";
import type { CollabContext } from "../service";
import { requestConfirmation } from "./close";
import { dispatcherCwd } from "./worktree";

/**
 * 跨机派活：`open-agent` / `team` 的 `--host`、`--at`、成员 `host=`（契约 §152，
 * 设计 §3.5、§3.6）。
 *
 * 解析顺序固定，任何一步失败整个动词拒绝、不建半个节点：
 *   1. 主机存在且启用（`host_unknown` 404 / `host_disabled` 403）；
 *   2. 在线（`host_offline` 503）；
 *   3. 能力与版本齐全（`host_outdated` 409）；
 *   4. 仓库就绪（`checkout_missing` / `repo_mismatch` / `ref_not_pushed` /
 *      `ref_unavailable` / `ref_mismatch`，409）——目标机检出 + 起点已推送 + 目标机拉得到；
 *   5. `worktree=` 在目标机上建（`worktree_conflict` 409）；
 *   6. `--cwd` 交给目标 Worker 判定。
 * 一至四在 {@link planPlacement}，不写任何东西；五在 {@link createTargetWorktree}，
 * 之前先过审批（{@link approveCrossHost}）。
 */

export interface MemberHost {
  readonly kind: "local" | "ssh" | "paired";
  /** 本机是空串。 */
  readonly hostId: string;
  readonly name: string;
  /** 这次给了 `--host` / `host=`（否则是工作空间的缺省主机，没有就绪核对）。 */
  readonly explicit: boolean;
}

/** 目标检出：派活的成员开在哪台机器的哪个根。 */
export interface CrossPlan {
  /** 目标机上的检出根（工作空间就在那台机器上时是工作空间根）。 */
  readonly root: string;
  readonly ref: { readonly branch: string | null; readonly commit: string };
  /** 审批之后复核与 fetch 要用的：起点怎么给的、目标机当时有没有这个提交、建不建 worktree。 */
  readonly at: string | undefined;
  readonly present: boolean;
  readonly worktree: boolean;
}

/** 一个成员的放置：节点数据怎么写、是不是远端、跨机时的检出事实。 */
export interface Placement {
  readonly host: MemberHost;
  /** 节点不在控制端本机（SSH 或配对）。 */
  readonly remote: boolean;
  /** 并进节点数据：SSH 是 `ssh`，配对是 `host`（含起点）。 */
  readonly data: Record<string, unknown>;
  readonly cross?: CrossPlan;
}

const LOCAL: MemberHost = {
  kind: "local",
  hostId: "",
  name: "本机",
  explicit: false,
};

/** 域里的失败（`DomainError`、`RemoteError`）换成动词的拒绝，保留稳定码。 */
export function crossRefusal(error: unknown): Error {
  if (error instanceof Refused || error instanceof Refusal) return error;
  if (error instanceof DomainError || error instanceof RemoteError) {
    return new Refused(error.status, error.code, error.message);
  }
  return error instanceof Error ? error : new Error(String(error));
}

/** 缺省主机：工作空间的执行主机（今天的 `memberSsh`），没有就是本机。 */
export function inheritedHost(
  context: CollabContext,
  caller: Caller,
): MemberHost {
  const hostId =
    getWorkspace(context.database, caller.node.workspaceId).executionHostId ??
    "";
  if (hostId === "") return LOCAL;
  const machine = hostDirectory()
    .list()
    .find((entry) => entry.hostId === hostId);
  return {
    kind: machine?.kind ?? (hostId.startsWith("p-") ? "paired" : "ssh"),
    hostId,
    name: machine?.name ?? hostId,
    explicit: false,
  };
}

function machineNamed(raw: string): Machine {
  const wanted = raw.trim();
  const machines = hostDirectory().list();
  const found =
    machines.find((entry) => entry.hostId === wanted) ??
    machines.find((entry) => entry.name.toLowerCase() === wanted.toLowerCase());
  if (found === undefined) {
    const known = machines.map((entry) => entry.name).join(" / ");
    throw new Refused(
      404,
      "host_unknown",
      `没有叫「${wanted}」的机器。${known === "" ? "还没有可用的机器" : `可用：本机 / ${known}`}。`,
    );
  }
  return found;
}

/** 只认机器目录、不连它、不看开关：查看与删除登记不要求主机在线。 */
export function knownHost(raw: string): MemberHost {
  const wanted = raw.trim();
  const lower = wanted.toLowerCase();
  if (lower === "local" || lower === "this") {
    return { ...LOCAL, explicit: true };
  }
  const machine = machineNamed(wanted);
  return {
    kind: machine.kind,
    hostId: machine.hostId,
    name: machine.name,
    explicit: true,
  };
}

/** 只认机器、不连它：`--task-id` 换主机的判定用。 */
export function hostIdOf(raw: string): string {
  const wanted = raw.trim().toLowerCase();
  return wanted === "local" || wanted === "this"
    ? ""
    : machineNamed(raw).hostId;
}

/** 这台机器派活需要的能力。 */
function neededCapabilities(
  machine: Machine,
  driver: "terminal" | "acp",
  platform: string | undefined,
): string[] {
  const needed = [GIT_CAPABILITY, GIT_OPERATIONS_CAPABILITY];
  if (machine.kind === "paired") {
    needed.push(driver === "acp" ? PROCESS_CAPABILITY : TERMINAL_CAPABILITY);
    if (platform === "win32") needed.push(INTEGRATION_V3_CAPABILITY);
  }
  return needed;
}

/** 步骤 1–3：这台机器能不能派活。 */
export async function chooseHost(
  raw: string,
  driver: "terminal" | "acp",
): Promise<MemberHost> {
  const wanted = raw.trim();
  if (wanted === "") {
    throw Refusal.badRequest("--host 是机器名或 id；local 表示控制端本机。");
  }
  const lower = wanted.toLowerCase();
  if (lower === "local" || lower === "this") {
    return { ...LOCAL, explicit: true };
  }
  const machine = machineNamed(wanted);
  if (!machine.enabled) {
    throw new Refused(
      403,
      "host_disabled",
      `机器「${machine.name}」没有开成执行主机。`,
    );
  }
  if (!machine.workerConfigured) {
    throw new Refused(
      403,
      "host_disabled",
      `机器「${machine.name}」没有配置 Worker，只能开终端，派不了活。`,
    );
  }
  let facts: HostFacts;
  try {
    facts = await hostDirectory().facts(machine.hostId);
  } catch (failure) {
    throw crossRefusal(failure);
  }
  const missing = neededCapabilities(machine, driver, facts.platform).filter(
    (name) => !facts.capabilities.includes(name),
  );
  const stale =
    machine.kind === "paired" && !sameMinor(facts.version)
      ? `版本 ${facts.version} 与这台电脑不同`
      : facts.outdated
        ? "Worker 过旧"
        : missing.length > 0
          ? `缺少能力 ${missing.join("、")}`
          : undefined;
  if (stale !== undefined) {
    throw new Refused(
      409,
      "host_outdated",
      `机器「${machine.name}」${stale}，先升级那台电脑。`,
    );
  }
  return {
    kind: machine.kind,
    hostId: machine.hostId,
    name: machine.name,
    explicit: true,
  };
}

function dataOf(
  host: MemberHost,
  ref: CrossPlan["ref"] | undefined,
): Record<string, unknown> {
  if (host.kind === "ssh") return { ssh: { hostId: host.hostId } };
  if (host.kind === "paired") {
    return {
      host: { hostId: host.hostId, ...(ref === undefined ? {} : { ref }) },
    };
  }
  return {};
}

/** 发起者所在的主机与它的检出根（读起点要问它）。 */
function initiator(
  context: CollabContext,
  caller: Caller,
): { host: NodeHost; root: string; cwd: string } {
  const workspace = getWorkspace(context.database, caller.node.workspaceId);
  const host = nodeHostOf(caller.node.data, workspace);
  const cwd = dispatcherCwd(context, caller);
  const root =
    host.kind === "local" || host.hostId === (workspace.executionHostId ?? "")
      ? workspace.rootPath
      : (new HostCheckouts(context.database).get(workspace.id, host.hostId)
          ?.rootPath ?? cwd);
  return { host, root, cwd };
}

/**
 * 步骤 1–4。没给 `--host` 就是工作空间的缺省主机、没有就绪核对（与今天相同）；
 * 给了就核对。给的就是本机而工作空间在别的机器上时，本机没有登记的检出，拒绝。
 */
export async function planPlacement(
  context: CollabContext,
  caller: Caller,
  request: {
    readonly host: string | undefined;
    readonly at: string | undefined;
    readonly driver: "terminal" | "acp";
    /** 成员要在检出里建 worktree：起点不必等于检出根的 HEAD。 */
    readonly worktree: boolean;
  },
  chosen?: MemberHost,
): Promise<Placement> {
  const workspace = getWorkspace(context.database, caller.node.workspaceId);
  if (request.host === undefined) {
    if (request.at !== undefined) {
      throw Refusal.badRequest("--at 要和 --host 一起给：它是目标机上的起点。");
    }
    const host = inheritedHost(context, caller);
    return {
      host,
      remote: host.kind !== "local",
      data: dataOf(host, undefined),
    };
  }
  const host = chosen ?? (await chooseHost(request.host, request.driver));
  const inWorkspace =
    host.kind === "local"
      ? (workspace.executionHostId ?? "") === ""
      : (workspace.executionHostId ?? "") === host.hostId;
  if (host.kind === "local") {
    if (!inWorkspace) {
      throw new Refused(
        409,
        "checkout_missing",
        "工作空间在别的机器上，控制端本机没有登记的检出。",
      );
    }
    // 本机没有「起点」可言：成员开在你当前的检出里（要独立的检出用 worktree=）。
    if (request.at !== undefined) {
      throw Refusal.badRequest(
        "--host local 时不能给 --at：成员就开在控制端本机当前的检出里。",
      );
    }
    return { host, remote: false, data: {} };
  }
  const root = inWorkspace
    ? workspace.rootPath
    : new HostCheckouts(context.database).get(workspace.id, host.hostId)
        ?.rootPath;
  if (root === undefined) {
    throw new Refused(
      409,
      "checkout_missing",
      `项目在「${host.name}」上还没有登记检出。停下，用 ask 问人：请在设置的机器页或用 host-checkout 登记它在那台电脑上的位置。`,
    );
  }
  const from = initiator(context, caller);
  let ref;
  try {
    ref = await inspectReadiness(
      { hostId: from.host.hostId, root: from.root, cwd: from.cwd },
      { hostId: host.hostId, name: host.name, root },
      request.at,
      request.worktree,
    );
  } catch (failure) {
    throw crossRefusal(failure);
  }
  const cross: CrossPlan = {
    root,
    ref: { branch: ref.branch, commit: ref.commit },
    at: request.at,
    present: ref.present,
    worktree: request.worktree,
  };
  return {
    host,
    remote: true,
    data: dataOf(host, cross.ref),
    cross,
  };
}

/**
 * 派发者在别的机器上（配对主机上的节点）而目标不是它自己所在的主机：这次派活要
 * 人确认（设计 §3.9）。被攻破的执行主机经 Hook 让控制端在别处起进程，必须经过人。
 */
export async function approveCrossHost(
  context: CollabContext,
  caller: Caller,
  verb: "open-agent" | "team" | "host-checkout",
  targets: readonly MemberHost[],
  what: string,
): Promise<void> {
  const workspace = getWorkspace(context.database, caller.node.workspaceId);
  const from = nodeHostOf(caller.node.data, workspace);
  // 只有控制端本机的节点免审批；SSH 与配对主机上的节点（都可能是被攻破的机器）一律问人。
  if (from.kind === "local") return;
  const foreign = targets.filter((target) => target.hostId !== from.hostId);
  if (foreign.length === 0) return;
  const names = [...new Set(foreign.map((target) => target.name))].join("、");
  const verdict = await requestConfirmation(context, caller, {
    requestId: nonce(16),
    targetId: caller.node.id,
    verb,
    // 摘要由控制端按固定格式生成：不拼节点标题或任何节点能自己改的文字。
    summary: `跨机派活：另一台电脑上的一个节点请求${what}，目标是「${names}」。`,
  });
  if (verdict === "approved") return;
  throw new Refused(
    403,
    "host_forbidden",
    verdict === "denied"
      ? "用户拒绝了这次跨机派活。"
      : verdict === "timeout"
        ? "等待用户确认超时，这次跨机派活已取消。"
        : "界面没有连接到这个工作空间，跨机派活无法获得确认。",
  );
}

/**
 * 审批之后、建 worktree 与起节点之前（步骤 5 的前置）：目标机缺提交就 fetch，并复核
 * 起点与检出根的 HEAD 没有在等待期间变化。不是跨机的放置什么都不做。
 */
export async function confirmPlacement(
  context: CollabContext,
  caller: Caller,
  site: Placement,
): Promise<void> {
  if (site.cross === undefined) return;
  const from = initiator(context, caller);
  try {
    await confirmReadiness(
      { hostId: from.host.hostId, root: from.root, cwd: from.cwd },
      { hostId: site.host.hostId, name: site.host.name, root: site.cross.root },
      {
        commit: site.cross.ref.commit,
        at: site.cross.at,
        present: site.cross.present,
      },
      site.cross.worktree,
    );
  } catch (failure) {
    throw crossRefusal(failure);
  }
}

/** 步骤 5：`worktree=<名字>` 在目标机上建（只认名字，不认路径）。 */
export async function createTargetWorktree(
  plan: CrossPlan,
  host: MemberHost,
  spec: string,
): Promise<TargetWorktree> {
  if (!WORKTREE_NAME.test(spec)) {
    throw Refusal.badRequest(
      "跨机派活的 worktree 只认名字（字母、数字、. _ -），建在目标机检出的 .worktrees/ 下。",
    );
  }
  try {
    return await ensureTargetWorktree(
      host.hostId,
      plan.root,
      spec,
      plan.ref.commit,
    );
  } catch (failure) {
    throw crossRefusal(failure);
  }
}
