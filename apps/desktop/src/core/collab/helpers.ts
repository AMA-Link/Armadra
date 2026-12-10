import { type HelperMode, HELPER_MODES } from "@armadra/shared";

import { type PermissionMode, supportedPermissionModes } from "../agent/launch";
import { baseAgent } from "../agent/registry";
import {
  HELPER_ROLES,
  type HelperRole,
  type TaskRun,
  runningHelpersOf,
  runningUnderRoot,
  takeStoppedHelpers,
  taskRun,
} from "../workflow/task-runs";
import { loadNode, loadSession } from "./nodes";
import type { Caller } from "./nodes";
import { type Args, Refusal, Refused } from "./refusals";
import type { CollabContext } from "./service";

/**
 * 成员加帮手（契约 §140，#1124）。
 *
 * 这里只有判定，不建节点：`open-agent` / `team` 在建任何东西之前调一次，拒绝
 * 就整个动词拒绝。三条边界都是常量，不做设置项：层级 2（协调者 0、成员 1、帮手
 * 2，帮手不能再加）、每个成员同时 3 个帮手、一次运行同时 12 个进行中的成员
 * （含帮手）。
 */

export const MAX_HELPER_DEPTH = 2;
export const MAX_HELPERS_PER_MEMBER = 3;
export const MAX_RUN_MEMBERS = 12;

/** 权限模式由窄到宽；帮手的不得比加它的成员的宽。 */
const MODE_ORDER: readonly PermissionMode[] = [
  "plan",
  "default",
  "auto-edit",
  "full-auto",
];

const MODE_RANK: Readonly<Record<HelperMode, number>> = {
  off: 0,
  verifier: 1,
  any: 2,
};

/** `data.agent.helpers`，读不出来就是 `off`。 */
export function helpersOf(data: unknown): HelperMode {
  if (data === null || typeof data !== "object") return "off";
  const agent = (data as Record<string, unknown>).agent;
  if (agent === null || typeof agent !== "object") return "off";
  const wanted = (agent as Record<string, unknown>).helpers;
  return (HELPER_MODES as readonly string[]).includes(wanted as string)
    ? (wanted as HelperMode)
    : "off";
}

/** `data.agent.permissionMode`，没写就是缺省档。 */
function permissionModeOf(data: unknown): PermissionMode {
  if (data === null || typeof data !== "object") return "default";
  const agent = (data as Record<string, unknown>).agent;
  if (agent === null || typeof agent !== "object") return "default";
  const wanted = (agent as Record<string, unknown>).permissionMode;
  return (MODE_ORDER as readonly string[]).includes(wanted as string)
    ? (wanted as PermissionMode)
    : "default";
}

/**
 * 派发时 `--helpers`：不给取调用者节点设置里的上限；给的值高于上限
 * `400 helpers_exceeds_setting`。只管派发者（不是被派出的成员）。
 */
export function readHelpers(
  caller: Caller,
  value: string | undefined,
  label = "--helpers",
): HelperMode {
  const ceiling = helpersOf(caller.node.data);
  if (value === undefined) return ceiling;
  if (!(HELPER_MODES as readonly string[]).includes(value)) {
    throw Refusal.badRequest(`${label} 只能是 ${HELPER_MODES.join(" / ")}。`);
  }
  const wanted = value as HelperMode;
  if (MODE_RANK[wanted] > MODE_RANK[ceiling]) {
    throw new Refused(
      400,
      "helpers_exceeds_setting",
      `${label} ${wanted} 高于这个节点设置里的上限 ${ceiling}；帮手的上限只有人能改。`,
      { setting: ceiling },
    );
  }
  return wanted;
}

/** 调用者自己进行中的成员行（它是被派出去做事的那个）；没有就空。 */
export function memberRowOf(
  context: CollabContext,
  caller: Caller,
): TaskRun | undefined {
  const row = context.database
    .prepare(
      "SELECT task_id FROM workflow_task_runs WHERE node_id = ? AND status = 'running' " +
        "ORDER BY started_at DESC, rowid DESC LIMIT 1",
    )
    .get(caller.node.id) as { task_id: string } | undefined;
  return row === undefined ? undefined : taskRun(context.database, row.task_id);
}

/** 一次成员加帮手的判定结果：建节点与记账本要用的全部。 */
export interface HelperPlan {
  readonly role: HelperRole;
  /** 加它的成员的行。 */
  readonly parent: TaskRun;
  /** 这次运行的根协调者节点。 */
  readonly rootNodeId: string;
  readonly depth: number;
  /** 帮手的权限模式：显式给的、或取调用者的；`undefined` 是缺省档。 */
  readonly permissionMode: PermissionMode | undefined;
}

/** `--helper` 的值。 */
export function readHelperRole(args: Args): HelperRole | undefined {
  const wanted = args.text("helper");
  if (wanted === undefined) return undefined;
  if (!(HELPER_ROLES as readonly string[]).includes(wanted)) {
    throw Refusal.badRequest(`--helper 只能是 ${HELPER_ROLES.join(" / ")}。`);
  }
  return wanted as HelperRole;
}

/**
 * `open-agent` 开头的判定（设计稿 §3.2）。答 `undefined`：调用者不是被派出的
 * 成员，走今天的路。答 {@link HelperPlan}：这是一次「成员加帮手」。
 *
 * `agentId` 用来核对帮手的权限模式（该 CLI 没有对应的模式就不能用调用者的）。
 */
export function helperGate(
  context: CollabContext,
  caller: Caller,
  args: Args,
  agentId: string,
): HelperPlan | undefined {
  const role = readHelperRole(args);
  const row = memberRowOf(context, caller);
  if (row === undefined) {
    if (role !== undefined) {
      throw Refusal.badRequest(
        "--helper 只用于被派出的成员加帮手；你名下没有进行中的工作项。",
      );
    }
    return undefined;
  }
  if (row.helpers === "off") {
    throw new Refused(
      403,
      "helpers_off",
      "这次任务没有开帮手；需要就用 `canvas ask` 问上级，不要自己开节点。",
    );
  }
  if (role === undefined) {
    throw Refusal.badRequest(
      "成员建节点必须说明是哪种帮手：--helper verifier 或 writer。",
    );
  }
  if (row.helpers === "verifier" && role === "writer") {
    throw new Refused(
      403,
      "helper_kind_refused",
      "这次任务只允许只读的验证者；写者需要上级把帮手档调到 any。",
    );
  }
  const depth = row.depth + 1;
  if (depth > MAX_HELPER_DEPTH) {
    throw new Refused(
      409,
      "helper_depth",
      "帮手不能再加帮手：层级最多两层（协调者、成员、帮手）。",
    );
  }
  if (
    runningHelpersOf(context.database, caller.node.id).length >=
    MAX_HELPERS_PER_MEMBER
  ) {
    throw new Refused(
      409,
      "helper_limit",
      `你同时最多有 ${MAX_HELPERS_PER_MEMBER} 个帮手；等一个做完或停掉再加。`,
    );
  }
  const rootNodeId = row.rootNodeId ?? row.coordinatorNodeId;
  if (runningUnderRoot(context.database, rootNodeId) >= MAX_RUN_MEMBERS) {
    throw new Refused(
      409,
      "run_member_limit",
      `这次运行同时最多 ${MAX_RUN_MEMBERS} 个成员（含帮手）；等一个做完再加。`,
    );
  }
  const permissionMode = helperPermissionMode(context, caller, args, agentId);
  return { role, parent: row, rootNodeId, depth, permissionMode };
}

/** 帮手的权限模式不得比调用者的宽；不给就取调用者的（该 CLI 没有就拒绝）。 */
function helperPermissionMode(
  context: CollabContext,
  caller: Caller,
  args: Args,
  agentId: string,
): PermissionMode | undefined {
  const mine = permissionModeOf(caller.node.data);
  const wanted = args.text("permission-mode") ?? args.text("permissionMode");
  const supported = supportedPermissionModes(
    baseAgent(context.settings, agentId),
  );
  if (wanted === undefined) {
    if (mine === "default") return undefined;
    if (supported.includes(mine)) return mine;
    throw new Refused(
      403,
      "permission_mode_escalation",
      `你的权限模式是 ${mine}，${agentId} 没有同样窄的模式，不能给它当帮手；换一个 CLI。`,
    );
  }
  if (!(MODE_ORDER as readonly string[]).includes(wanted)) {
    throw Refusal.badRequest(`不认识的权限模式 \`${wanted}\`。`);
  }
  if (MODE_ORDER.indexOf(wanted as PermissionMode) > MODE_ORDER.indexOf(mine)) {
    throw new Refused(
      403,
      "permission_mode_escalation",
      `帮手的权限模式 ${wanted} 比你的 ${mine} 宽；帮手不得比加它的成员权限大。`,
    );
  }
  return wanted as PermissionMode;
}

/** `team` 对被派出的成员一律拒绝：帮手一次加一个。 */
export function refuseTeamForMember(
  context: CollabContext,
  caller: Caller,
): void {
  if (memberRowOf(context, caller) === undefined) return;
  throw new Refused(
    403,
    "helpers_off",
    "被派出的成员不能用 team 开节点；要帮手用 `open-agent --helper`，一次加一个。",
  );
}

/**
 * 成员结束后被连带停掉的帮手：给它们的终端发一次 Escape（同 `interrupt`），节点留在
 * 画布上。终端不在或写不进去都不算错——行已经落了 `stopped`。
 */
export async function interruptStoppedHelpers(
  context: CollabContext,
): Promise<void> {
  for (const row of takeStoppedHelpers()) {
    const node = loadNode(context.database, row.nodeId);
    const session = loadSession(context.database, row.nodeId);
    if (
      node === undefined ||
      session === undefined ||
      session.status !== "running" ||
      context.terminals === undefined
    ) {
      continue;
    }
    try {
      await context.terminals.write(
        session.sessionId,
        session.generation,
        "\u001b",
      );
    } catch {
      // 节点可能已经退出。
    }
  }
}
