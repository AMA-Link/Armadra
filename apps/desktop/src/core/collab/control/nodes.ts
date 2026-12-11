import { type AgentDriver } from "@armadra/shared";

import {
  type PermissionMode,
  launchCommand,
  supportedPermissionModes,
} from "../../agent/launch";
import {
  agentDisabled,
  availableAgentIds,
  baseAgent,
  validAgentId,
} from "../../agent/registry";
import { getAgentStatus } from "../../agent/status";
import type {
  BoardDocument,
  CanvasEdge,
  CanvasNode,
} from "../../canvas/document-types";
import { getContextLinks } from "../../canvas/context-links";
import { handlesFor } from "../../canvas/handles";
import { roleLabel } from "../context-link";
import { rfc3339, uuidV7 } from "../../workspaces/support";
import { nodeOwnerPrincipal, recordNodeCreator } from "../../identity/creators";
import { type Caller, loadNode } from "../nodes";
import {
  type Args,
  Refusal,
  Refused,
  collapseNewlines,
  stripControl,
} from "../refusals";
import { MAX_HOPS, sendLimits } from "../send-limits";
import { nameFor, withHandle } from "./preset-names";
import { checkRefs, grantRefs, withExtraRefs } from "../refs";
import { type HelperPlan, helperGate, readHelpers } from "../helpers";
import { forkPointer, readFork } from "./fork";
import { enqueue } from "../send-queue";
import { type CollabContext, nowDate, nowSeconds } from "../service";
import { tierLaunch } from "./open-agent-tier";
import { INBOX_WAKE_MODES } from "../wake";
import {
  createDependencies,
  validateUpstreams,
} from "../../dependencies/create";
import { dependencyService } from "../../dependencies/registry";
import {
  DEPENDENCY_CONDITIONS,
  type DependencyCondition,
  MAX_TTL_MINUTES,
} from "../../dependencies/store";
import { asRefusal, cleanTitle, load, newNode, placement, save } from "./board";
import {
  AUTO_BRANCH_PREFIX,
  type WorktreeTarget,
  captureSnapshot,
  checkWorktreeSpec,
  dispatcherCwd,
  ensureWorktree,
  frameFor,
  insideFrame,
  itemSlug,
  sameDirectoryBaseline,
  worktreeUnavailable,
} from "./worktree";
import { parseAccess, parseExpect, parseOwns } from "../delivery/expect";
import {
  lazySnapshot,
  otherOwns,
  publicExpect,
  readRunId,
  runBaselines,
  unverifiableReason,
  warningNotes,
} from "./delivery-args";
import {
  type DispatchWarning,
  type WorktreeDeclaration,
  accessFromMode,
  buildExpect,
  decideWorktree,
  effectiveExpect,
  hasExpectation,
  ownsOverlapWarnings,
  readWorktreeDeclaration,
} from "../delivery/plan";
import { preflightAgent } from "./agents";
import { newNodeView } from "./agent-driver";
import {
  type CandidateLoad,
  candidateTaskId,
  checkCandidate,
  finishCandidate,
  holdCandidate,
  loadCandidate,
} from "./intake";
import { type Outcome, result } from "./outcome";
import { checkBody, refuse as sendRefusal } from "./send";
import { launchRoleNode } from "../../workflow/dispatch";
import { isSessionBoard } from "../../canvas/boards";
import {
  type TaskRun,
  type WorkItemOrigin,
  publishTask,
  rebindTask,
  recordTaskStart,
  taskRun,
} from "../../workflow/task-runs";
import { validTaskId } from "./wait";
import { checkCwdText, resolveCwd, resolveResume } from "./member-options";
import {
  type Placement,
  approveCrossHost,
  confirmPlacement,
  createTargetWorktree,
  crossRefusal,
  hostIdOf,
  inheritedHost,
  planPlacement,
} from "./cross-host";
import { type TargetWorktree } from "../../remote/host-checkouts";
import { nodeHostOfNode } from "../../terminal/node-host";

/**
 * `list`, the three verbs that add a node to the board, and `team`, which adds
 * several at once.
 *
 * Ported from the pre-merge implementation. `open-agent` without `--after`
 * writes a node and nothing else: the terminal node creates its own PTY and
 * types the launch line when the canvas mounts it. With `--after` the core is
 * the one that starts it — the dependencies go into the dependency tables
 * (`core/dependencies`, Agent 自动化设计 §6) and the service launches the node
 * when they are met, whether or not a page is open. The node data carries no
 * `pendingLaunch` any more; an old one is only read, and migrated by the page.
 */

export function list(context: CollabContext, caller: Caller): Outcome {
  const document = load(context, caller);
  const handles = handlesFor(
    context.database,
    document.nodes.map((node) => node.id),
  );
  // 角色是**相对调用者**的：同一块画布上的同一个节点，对它的主是「从」，对它
  // 的从是「主」。所以这一列读的是调用者自己的链接文档，与 `context list` 同
  // 一份事实（迁移 0024）。
  const roles = new Map(
    getContextLinks(context.database, caller.node.id).links.map((link) => [
      link.id,
      link.role ?? "peer",
    ]),
  );
  const rows: Record<string, unknown>[] = [];
  const lines: string[] = [];
  for (const node of document.nodes) {
    const status = getAgentStatus(context.database, node.id);
    const agent = agentOf(node);
    const state = status?.state;
    const handle = handles.get(node.id);
    const role = roles.get(node.id);
    lines.push(
      `- ${node.title} [${node.type}]` +
        (agent === null ? "" : ` ${agent}`) +
        (state === undefined ? "" : ` · ${state}`) +
        (handle === undefined ? "" : `  名字=${handle}`) +
        (role === undefined ? "" : `  角色=${roleLabel(role)}`) +
        `  id=${node.id}` +
        (node.id === caller.node.id ? "  ← 你" : ""),
    );
    rows.push({
      id: node.id,
      type: node.type,
      title: node.title,
      agent,
      handle: handle ?? null,
      role: role ?? null,
      state: state ?? null,
      self: node.id === caller.node.id,
    });
  }
  return result(
    `画布「${document.board.name}」上有 ${document.nodes.length} 个节点：\n${lines.join("\n")}`,
    rows,
  );
}

/**
 * 创建者 = 触发者（补全架构 §8.2，契约 §23）：控制动词建的节点，终端将来不管
 * 由谁、从哪条路起，创建者都是调用方节点终端的创建者——operator 起的协调者
 * 建的成员，operator 自己驱动得了、审批得了。ama 的 runner 经 `open-agent`
 * 建节点，同样落在这里。存盘之前记：页面一看见新节点就可能起终端。
 */
export function inheritCreator(
  context: CollabContext,
  caller: Caller,
  nodes: readonly CanvasNode[],
): void {
  const principal = nodeOwnerPrincipal(context.database, caller.node.id);
  for (const node of nodes) {
    recordNodeCreator(
      context.database,
      { nodeId: node.id, workspaceId: caller.node.workspaceId },
      principal,
    );
  }
}

function agentOf(node: CanvasNode): string | null {
  const data = node.data;
  if (data === null || typeof data !== "object") return null;
  const agent = (data as Record<string, unknown>).agent;
  if (agent === null || typeof agent !== "object") return null;
  const id = (agent as Record<string, unknown>).id;
  return typeof id === "string" ? id : null;
}

export function openTerminal(
  context: CollabContext,
  caller: Caller,
  args: Args,
): Outcome {
  const document = load(context, caller);
  const name = nameFor(args.text("title"), document.nodes);
  const title = name.title;
  if (args.flag("dry-run")) {
    return result(`（演练）会在你右侧创建终端节点「${title}」。`, {
      dryRun: true,
      type: "terminal",
      title,
    });
  }
  const node = newNode(
    document.board.id,
    "terminal",
    title,
    placement(document, caller.node.id),
    withHandle({ kind: "terminal" }, name),
  );
  inheritCreator(context, caller, [node]);
  save(
    context,
    caller,
    { ...document, nodes: [...document.nodes, node] },
    node,
  );
  return result(`已创建终端节点「${title}」。`, {
    id: node.id,
    type: "terminal",
    title,
  });
}

/**
 * `open-agent` —— 建一个 Agent 节点，可以带上它的第一件事（设计 §8）。
 *
 * `--prompt` 这条路删掉了，不是改好了。它今天**整段丢失**：写进
 * `agent.initialCommand` 的启动行没有任何代码会去敲，页面拿 `agent` 字段自己
 * 重拼了一条裸启动行盖掉它（§1.4 第一层）。即使敲进去了，命令行上的位置参数
 * 在 Codex 那里也只是预填 composer 而不是开一轮（第二层）——而那一点不是我们
 * 能控制的。
 *
 * 取而代之的是 `--task`：正文进 `agent_send_queue`，`origin = 'first-task'`，
 * 等新节点报出**第一条真正的 idle** 再由出队泵投进去。好处不是绕路，是**同一
 * 条路**：第一条任务与后续任何一条走同样的门链、同样的租约、同样的回执、同样
 * 的失败码，少一个只在节点生命周期第一秒存在的特例。
 *
 * 所以这个动词还多做一件今天不做的事：**建一条 `link` 边**。连线是 `send` 的
 * 授权来源（§3.2 D2），而「谁能给它投递」与「谁能读它」应该是画布上同一条看得
 * 见的线，不是一条只在渲染里存在的 rope。
 */
export async function openAgent(
  context: CollabContext,
  caller: Caller,
  args: Args,
  /** 交接新开目标指定形态；`open-agent` 动词自己不传，走用户的默认视图偏好。 */
  surface?: AgentDriver,
): Promise<Outcome> {
  // `--candidate`（契约 §104.5）：资料先读（纯读），再占住候选直到这次结束——
  // 同一个候选并发的第二次调用当场拒绝，不会建出第二个节点。
  const intake = await loadCandidate(context, caller, args);
  const release = holdCandidate(intake);
  try {
    return await openAgentHeld(context, caller, args, intake, surface);
  } finally {
    release();
  }
}

async function openAgentHeld(
  context: CollabContext,
  caller: Caller,
  args: Args,
  intake: CandidateLoad | undefined,
  surface?: AgentDriver,
): Promise<Outcome> {
  const agentId = requireAgent(
    context,
    args.text("agent"),
    "open-agent 需要 --agent",
  );
  // 成员加帮手（契约 §140）：判定在建任何东西之前；帮手永远在自己的快照 / worktree 里。
  const helper = helperGate(context, caller, args, agentId);
  if (
    helper !== undefined &&
    (args.text("worktree") !== undefined ||
      args.text("cwd") !== undefined ||
      args.text("resume") !== undefined)
  ) {
    throw Refusal.badRequest(
      "帮手的目录由 core 定（验证者在快照里、写者在自己的 worktree 里），不能给 --worktree / --cwd / --resume。",
    );
  }
  const helperMode =
    helper === undefined ? readHelpers(caller, args.text("helpers")) : "off";
  const declared = readWorktreeDeclaration(args, checkWorktreeSpec);
  const parsedExpect = parseExpect(args);
  const owns = parseOwns(args);
  const run = readRunId(args);
  // 过渡期：`--prompt` 等价于 `--task` 并带一行 warning。没有第二版的兼容窗口
  // ——这是给模型看的命令行，不是给脚本看的 API（§8.3）。
  const legacyPrompt = args.text("prompt");
  // `--fork`（契约 §141）：原生分叉，或退回「冷启动 + 读取指针」，后者把指针放在任务最前。
  const fork = readFork(context, caller, args, agentId, surface);
  const forkNative = fork?.kind === "native";
  const forkHead =
    fork?.kind === "handoff" ? forkPointer(fork.source) : undefined;
  const typedTask = args.text("task") ?? legacyPrompt;
  const rawTask =
    forkHead === undefined
      ? typedTask
      : typedTask === undefined
        ? forkHead
        : `${forkHead} ${typedTask}`;
  const collapsed =
    rawTask === undefined ? undefined : (collapseNewlines(rawTask) ?? "");
  // 引用编号（契约 §137.2）：先校验，`--ref` 补进任务正文，建节点后给它写读取许可。
  const taskRefs =
    collapsed === undefined || collapsed.trim() === ""
      ? undefined
      : checkRefs(
          context.database,
          caller.node.id,
          collapsed,
          args.all("ref"),
          nowSeconds(context),
        );
  const task =
    collapsed === undefined || taskRefs === undefined
      ? undefined
      : checkBody(withExtraRefs(collapsed, taskRefs.extra), "--task");
  // `--name`（runner 起节点用，补全架构 §5.3）与 `--title` 同义；都没给用预设名（#969）。
  const explicitTitle = args.text("title") ?? args.text("name");
  let permissionMode =
    readPermissionMode(context, agentId, args) ?? helper?.permissionMode;
  // 验证者只报告不修：读写按角色定，不看权限模式。
  let access: "write" | "read" =
    helper !== undefined
      ? helper.role === "verifier"
        ? "read"
        : "write"
      : (parseAccess(args.text("access")) ?? accessFromMode(permissionMode));
  const tier = tierLaunch(context, agentId, args);
  const model = readModel(args) ?? tier.model;
  const inboxWake = readInboxWake(args);
  const after = args.list("after");
  const condition = readCondition(args);
  const ttlMinutes = readTtl(args);
  // 没给 `--task-id` 时接单的工作项 id 由候选定，重试也是同一个。
  const explicitKey =
    readTaskId(args) ??
    (intake === undefined ? undefined : candidateTaskId(intake.id));
  const rawResume = args.text("resume");
  const resume =
    rawResume === undefined
      ? undefined
      : resolveResume(context, caller, agentId, rawResume);
  // 接单的八条检查（同步）：与下面查旧行、建节点之间不再等远端。
  const pickup =
    intake === undefined
      ? undefined
      : checkCandidate(context, caller, intake, explicitKey);
  // `--task-id` 是幂等键（契约 §15.5）：同一个协调者重试同一个任务，节点还在
  // 就答回那个节点，不起第二个。
  const previous =
    explicitKey === undefined
      ? undefined
      : taskRun(context.database, explicitKey);
  if (previous !== undefined) {
    if (previous.coordinatorNodeId !== caller.node.id) {
      throw new Refused(
        409,
        "task_conflict",
        `任务 id \`${explicitKey}\` 已经被另一个节点用过了。`,
      );
    }
    // 同一个任务 id 换了 `--host`：旧节点在另一台机器上，不能当同一件事（契约 §152）。
    const asked = args.text("host");
    if (
      (asked === undefined
        ? inheritedHost(context, caller).hostId
        : hostIdOf(asked)) !==
      nodeHostOfNode(context.database, previous.nodeId).hostId
    ) {
      throw new Refused(
        409,
        "task_conflict",
        `任务 id \`${explicitKey}\` 已经派在另一台机器上了，换机器要用新的任务 id。`,
      );
    }
    const kept = reusedTask(context, previous);
    if (kept !== undefined) return kept;
  }
  // 成员开在哪台机器（契约 §152）：`--host` / `--at`，没给就是工作空间的缺省主机；
  // 解析与就绪核对都在建任何东西之前，不写任何东西。
  const site = await placementOf(context, caller, args, {
    driver:
      newNodeView(context.settings, agentId, {
        resume: resume !== undefined || forkNative,
        withTask: task !== undefined,
        ...(surface === undefined ? {} : { surface }),
      }).driver === "acp"
        ? "acp"
        : "terminal",
    worktree: declared !== undefined && declared.kind === "spec",
  });
  checkResumeHost(context, caller, site, rawResume);
  const cwd = await readCwd(context, caller, args, declared, site);
  const remote = site.remote;
  // 缺省 worktree 与交付要求（设计稿 §3.1）：同一次运行（`--run`）里会改文件的
  // 成员各有一条；显式的写法永远优先。缺省建不了不拒绝，退回同目录并在答复里说明。
  const warnings: DispatchWarning[] = [];
  const myCwd = dispatcherCwd(context, caller);
  let decision: ReturnType<typeof decideWorktree> =
    helper !== undefined
      ? { kind: "auto" }
      : decideWorktree({
          declared,
          differentCwd: cwd !== undefined && !remote && cwd !== myCwd,
          resume: rawResume !== undefined || forkNative,
          access,
          implicitAuto: run !== undefined,
        });
  if (decision.kind === "auto") {
    const skip = remote
      ? ("REMOTE_HOST" as const)
      : await worktreeUnavailable(context, caller);
    if (skip !== undefined) {
      if (helper?.role === "writer") {
        throw new Refused(
          409,
          "helper_worktree_unavailable",
          `这里建不了 worktree（${skip}），写者帮手没有地方干活。`,
        );
      }
      if (helper?.role === "verifier") {
        // 退到计划权限模式；该 CLI 没有计划模式就当场拒绝。
        if (
          !supportedPermissionModes(
            baseAgent(context.settings, agentId),
          ).includes("plan")
        ) {
          throw new Refused(
            409,
            "helper_readonly_unsupported",
            `这里建不了快照（${skip}），${agentId} 也没有计划模式，验证者没法保证只读。`,
          );
        }
        permissionMode = "plan";
        access = "read";
      }
      decision = { kind: "none" };
      warnings.push({ code: "worktree_skipped", reason: skip });
    }
  }
  const auto = decision.kind === "auto";
  // 每个 `--task` 都有工作项（契约 §140）：没给 `--task-id` 就铸一个。
  const taskKey =
    explicitKey ??
    (auto || task !== undefined || helper !== undefined
      ? `item-${uuidV7().slice(0, 13)}`
      : undefined);
  const slug = taskKey === undefined ? undefined : itemSlug(taskKey);
  const effective =
    helper?.role === "verifier"
      ? { commit: false, files: [] as string[], note: false }
      : effectiveExpect(parsedExpect, auto);
  let document = load(context, caller);
  let name = nameFor(explicitTitle, document.nodes);
  let title = name.title;
  for (const id of after) {
    if (!document.nodes.some((node) => node.id === id)) {
      throw Refusal.badRequest(`--after 里的 \`${id}\` 不是这块画布上的节点。`);
    }
  }
  // 建节点之前就把不成立的依赖拒掉（普通终端、环、别的画布），带任务时连来
  // 源链一起查：否则画布上会多出一个没有任何边在等、页面一挂载就自己启动的
  // 节点。
  const delayedTrail =
    after.length > 0 && task !== undefined
      ? firstTaskTrail(context, caller)
      : [];
  if (after.length > 0) {
    try {
      validateUpstreams(
        context.database,
        {
          workspaceId: caller.node.workspaceId,
          boardId: caller.node.boardId,
        },
        after,
      );
    } catch (error) {
      throw asRefusal(error);
    }
  }
  // 启动行只负责把 CLI 起起来，从此不带提示词（§8.3）。自定义 Agent 的程序名
  // 与提示词形状由 `settings` 解析，不再从原样的 `custom:foo` 猜（§8.2 E1）。
  const command = launchCommand(context.settings, agentId);

  // 没有依赖时 core 不起进程：页面挂载节点时自己起 PTY、敲启动行。有依赖时
  // 由依赖服务在条件满足后起——节点数据里不再写 `pendingLaunch`。
  const agent: Record<string, unknown> = { id: agentId };
  // 页面用 `agent` 字段重拼启动行：字段不在，启动行就不带它（§8.2 E3 的后半段）。
  if (permissionMode !== undefined) agent.permissionMode = permissionMode;
  if (model !== undefined) agent.model = model;
  if (tier.tier !== undefined) agent.tier = tier.tier;
  if (inboxWake !== undefined) agent.inboxWake = inboxWake;
  // `--resume`：core 起这个节点时敲的是 CLI 自己的 resume 行（契约 §15.5）。
  if (resume !== undefined) agent.resume = resume;
  // `--fork`：core 起这个节点时敲的是 CLI 自己的分叉行（契约 §141）。
  if (fork?.kind === "native") agent.fork = fork.sessionId;
  // 与页面新建同一条默认驱动规则；`--resume` 例外，敲 resume 行只有终端驱动做得到。
  Object.assign(
    agent,
    newNodeView(context.settings, agentId, {
      resume: resume !== undefined || forkNative,
      withTask: task !== undefined,
      ...(surface === undefined ? {} : { surface }),
    }),
  );
  // 选前预检（契约「`canvas agents` 与选前预检」）：没装、过旧、未登录、额度用尽、
  // 这种形态派不了活，在建任何东西之前拒绝；display 档的事实放行并进 `warnings`。
  for (const code of await preflightAgent(
    context,
    agentId,
    {
      driver: agent.driver === "acp" ? "acp" : "terminal",
      model,
      dispatch: task !== undefined,
      ignoreLimit: args.flag("ignore-limit"),
    },
    site.host,
  )) {
    warnings.push({ code });
  }
  if (args.flag("dry-run")) {
    return result(
      `（演练）会创建 ${agentId} 节点「${title}」，连一条线过去，启动行：${command}` +
        (task === undefined ? "" : `，并在它第一次空闲时投出第一条任务。`),
      {
        dryRun: true,
        agent: agentId,
        title,
        command,
        after,
        ...(after.length === 0 ? {} : { afterTurn: condition }),
        task: task ?? null,
        worktree:
          decision.kind === "spec"
            ? decision.spec
            : decision.kind === "auto"
              ? "auto"
              : null,
        cwd: cwd ?? site.cross?.root ?? null,
        resume: resume ?? null,
        ...hostAnswer(site),
        ...(fork === undefined ? {} : { fork: forkAnswer(fork) }),
        ...(run === undefined ? {} : { run }),
        access,
        expect: publicExpect(effective, owns),
        ...(warnings.length === 0 ? {} : { warnings }),
      },
    );
  }
  // 配对主机上的节点派到别处要人确认；建 worktree 之前过，什么都还没写。
  await approveCrossHost(
    context,
    caller,
    "open-agent",
    [site.host],
    `起 ${agentId} 成员`,
  );
  await confirmPlacement(context, caller, site);

  // worktree 在建节点之前备好：Git 拒绝就整个拒绝，画布上不留一个没处放的
  // 节点。建检出要一会儿，画布可能已经被改过，所以之后重新读一次。
  // 同目录成员的基线：派发时那个检出的 HEAD（账本里有行才记）。
  const sameDir =
    taskKey !== undefined && decision.kind === "none" && !remote
      ? await sameDirectoryBaseline(context, caller, cwd ?? myCwd)
      : { baseline: null, branch: null };
  let target: WorktreeTarget | undefined;
  // 跨机的 worktree 建在目标机检出的 `.worktrees/` 下；画布上没有绑它的 Frame，
  // 节点直接开在那个目录里。
  let remoteTarget: TargetWorktree | undefined;
  if (decision.kind === "spec" && site.cross !== undefined) {
    remoteTarget = await createTargetWorktree(
      site.cross,
      site.host,
      decision.spec,
    );
  } else if (decision.kind !== "none") {
    const base = lazySnapshot(() =>
      captureSnapshot(context, caller, {
        slugs: [
          slug ?? itemSlug(decision.kind === "spec" ? decision.spec : "item"),
        ],
        carry: !args.flag("no-carry"),
        reuse: run === undefined ? [] : runBaselines(context, run),
      }),
    );
    target =
      decision.kind === "auto"
        ? await ensureWorktree(context, caller, slug as string, {
            base,
            branch: `${AUTO_BRANCH_PREFIX}${slug}`,
          })
        : await ensureWorktree(context, caller, decision.spec, { base });
    document = load(context, caller);
    // 等检出的这会儿画布可能多了节点：预设名按新读到的画布重取一次。
    name = nameFor(explicitTitle, document.nodes);
    title = name.title;
  }
  const unverifiable = unverifiableReason(
    effective,
    remote,
    target === undefined && sameDir.baseline === null,
  );
  if (unverifiable !== undefined) {
    warnings.push({ code: "expect_unverifiable", reason: unverifiable });
  }
  if (run !== undefined && owns.length > 0) {
    warnings.push(
      ...ownsOverlapWarnings(owns, otherOwns(context, run, taskKey)),
    );
  }
  const expectRecord =
    taskKey === undefined
      ? undefined
      : buildExpect({
          expect: effective,
          owns,
          access,
          cwd: remote ? null : (target?.absolute ?? cwd ?? myCwd),
          baseline: target === undefined ? sameDir.baseline : target.baseOid,
          branch: target === undefined ? sameDir.branch : target.branch,
          worktree:
            target === undefined
              ? null
              : {
                  relative: target.relative,
                  own: true,
                  carried: target.carried,
                  carryReason: target.carryReason,
                },
        });
  const nodeCwd = remoteTarget?.absolute ?? cwd ?? site.cross?.root;
  const data = {
    kind: "terminal",
    agent,
    ...(nodeCwd === undefined ? {} : { cwd: nodeCwd }),
    ...site.data,
  };
  let node = newNode(
    document.board.id,
    "terminal",
    title,
    placement(document, caller.node.id),
    withHandle(data, name),
  );
  let frame: CanvasNode | undefined;
  if (target !== undefined) {
    const placed = placeInWorktree(document, caller, node, target);
    document = placed.working;
    node = placed.node;
    frame = placed.frame;
  }
  const now = rfc3339();
  const edges: CanvasEdge[] = [
    ...document.edges,
    {
      id: uuidV7(),
      boardId: document.board.id,
      source: caller.node.id,
      target: node.id,
      kind: "link",
      // 建它的那个节点是它的主（迁移 0024）。这不是一条礼貌的默认：`--task`
      // 就是一次自上而下的指派，而一个刚被建出来的节点回头去驱动建它的那个，
      // 是环最短的那条路。
      role: "supervises",
      createdAt: now,
      updatedAt: now,
    },
    // 回退分叉：新节点要读得到源的转录，补一条它指向源的对等线（源是调用者自己时
    // 已有主从线，不重复）。
    ...(fork?.kind === "handoff" && fork.source.id !== caller.node.id
      ? [
          {
            id: uuidV7(),
            boardId: document.board.id,
            source: node.id,
            target: fork.source.id,
            kind: "link" as const,
            role: "peer",
            createdAt: now,
            updatedAt: now,
          },
        ]
      : []),
  ];
  inheritCreator(context, caller, [node]);
  save(
    context,
    caller,
    { ...document, nodes: [...document.nodes, node], edges },
    node,
  );
  // 两端的链接文档已在 `save` 的同一事务里按这条边重算（Armadra#1062 S1）。

  // 有依赖时第一条任务**不**现在排：队列项五分钟过期，而依赖可能等上几个小
  // 时。它跟着启动记录一起落库，由依赖服务在启动之后排进同一条队列。来源链
  // 现在就算好，第四跳照样当场拒绝。
  const waits =
    after.length === 0
      ? undefined
      : createWaits(context, caller, node, {
          after,
          condition,
          ttlMinutes,
          task,
          trail: delayedTrail,
        });
  if (taskRefs !== undefined) {
    grantRefs(
      context.database,
      taskRefs.refs,
      node.id,
      caller.node.id,
      nowSeconds(context),
    );
  }
  const queued =
    task === undefined || waits !== undefined
      ? undefined
      : queueFirstTask(context, caller, node, task);
  if (taskKey !== undefined) {
    const nowMs = nowDate(context).getTime();
    if (previous !== undefined) {
      rebindTask(context.database, taskKey, node.id, nowMs);
    } else {
      recordTaskStart(context.database, {
        taskId: taskKey,
        coordinatorNodeId: caller.node.id,
        runnerId: agentId,
        nodeId: node.id,
        now: nowMs,
        task,
        // 账本的标题：`--item-title`（runner 给的，任务正文的第一行），否则
        // `--title`，再否则任务正文的第一行，最后是节点标题。
        title:
          args.text("item-title") ??
          args.text("title") ??
          (task === undefined ? undefined : task.split("\n", 1)[0]) ??
          title,
        ...(pickup === undefined
          ? originOf(caller, args)
          : { origin: pickup.origin, mandate: pickup.mandate }),
        ...(helper === undefined ? {} : helperRecord(helper)),
        ...(helper === undefined
          ? { helpers: helperMode, rootNodeId: caller.node.id }
          : {}),
        ...(run === undefined ? {} : { runId: run }),
        ...(expectRecord === undefined ? {} : { expect: expectRecord }),
      });
    }
    if (pickup !== undefined) finishCandidate(context, pickup, taskKey);
    publishTask(context.database, context.publish, taskKey);
  }
  // runner 起的成员由 core 起终端、敲启动行（与工作流的角色节点同一条路），
  // 页面开不开都一样；有依赖时依赖服务本来就会起它。`--resume` 也走这一条：
  // 页面自己敲的是一条新开的启动行，接不回那段会话。
  // 会话板上也由 core 起：那块板不会在画布上打开，没有页面去挂载它
  // （Armadra#1062 S4）。
  // 配对主机上的节点页面不认识（`host` 字段）：一律由 core 起。
  if (
    (taskKey !== undefined ||
      resume !== undefined ||
      forkNative ||
      site.host.kind === "paired" ||
      isSessionBoard(context.database, document.board.id)) &&
    waits === undefined
  ) {
    launchRoleNode(
      context.database,
      {
        nodeId: node.id,
        workspaceId: caller.node.workspaceId,
        boardId: document.board.id,
      },
      nowSeconds(context),
    );
  }

  const parts = [`已创建 ${agentId} 节点「${title}」，并连了一条线过去。`];
  parts.push(
    after.length === 0
      ? "它会自己启动。"
      : `它会等 ${after.length} 个依赖${condition === "next" ? "下一次成功结束" : "完成手上这一轮"}后由 core 启动，页面开不开都一样。`,
  );
  if (queued !== undefined) {
    parts.push(
      "第一条任务已经排上，等它报出第一条空闲（起来之后不报状态的 CLI 则等终端安静下来）就投进去；投不成会出现在 canvas outbox 里。",
    );
  } else if (waits !== undefined && task !== undefined) {
    parts.push("第一条任务会在它启动之后排进投递队列。");
  }
  if (target !== undefined) parts.push(worktreeNote(title, target));
  if (remoteTarget !== undefined) {
    parts.push(
      `在「${site.host.name}」上${remoteTarget.created ? "新建" : "沿用"}了 worktree ${remoteTarget.relative}（分支 ${remoteTarget.branch}），成员开在 ${remoteTarget.absolute}。`,
    );
  }
  for (const note of warningNotes(warnings)) parts.push(note);
  return result(parts.join(""), {
    id: node.id,
    agent: agentId,
    title,
    command,
    ...hostAnswer(site),
    ...(remoteTarget === undefined
      ? {}
      : {
          worktree: {
            path: remoteTarget.absolute,
            relative: remoteTarget.relative,
            branch: remoteTarget.branch,
            created: remoteTarget.created,
          },
        }),
    after,
    ...(taskKey === undefined ? {} : { item: taskKey }),
    ...(run === undefined ? {} : { run }),
    access,
    ...(hasExpectation(effective) || owns.length > 0
      ? { expect: publicExpect(effective, owns) }
      : {}),
    ...(target === undefined
      ? warnings.some((warning) => warning.code === "worktree_skipped")
        ? { worktree: null }
        : {}
      : {
          worktree: {
            ...worktreeRow(target),
            frameId: node.parentId,
            frameCreated: frame !== undefined,
          },
        }),
    ...(warnings.length === 0 ? {} : { warnings }),
    ...(waits === undefined
      ? {}
      : {
          afterTurn: condition,
          dependencies: waits.map((dependency) => ({
            id: dependency.id,
            upstreamNodeId: dependency.upstreamNodeId,
            state: dependency.state,
          })),
        }),
    linked: true,
    ...(cwd === undefined ? {} : { cwd }),
    ...(resume === undefined ? {} : { resume }),
    ...(fork === undefined ? {} : { fork: forkAnswer(fork) }),
    ...(queued === undefined || task === undefined
      ? {}
      : { taskId: queued, taskChars: [...task].length }),
    ...(args.text("task") === undefined && legacyPrompt !== undefined
      ? { warning: "--prompt 已更名为 --task" }
      : {}),
    ...(taskKey === undefined ? {} : { taskRunId: taskKey, reused: false }),
    ...(helper === undefined
      ? helperMode === "off"
        ? {}
        : { helpers: helperMode }
      : { helper: { role: helper.role, parent: helper.parent.taskId } }),
  });
}

/** 答复里的 `fork`：原生分叉，或退回读取指针（带原因）；源可能有最后几条还没落盘。 */
function forkAnswer(
  fork: NonNullable<ReturnType<typeof readFork>>,
): Record<string, unknown> | string {
  return fork.kind === "native"
    ? { mode: "native", source: fork.source.id, mayLag: fork.mayLag }
    : {
        mode: "handoff",
        reason: fork.reason,
        source: fork.source.id,
        mayLag: fork.mayLag,
      };
}

/** 帮手行的账本字段：角色、归属、根与层级，授权继承加它的成员（`scope` 前加 `helper:`）。 */
export function helperRecord(helper: HelperPlan): {
  helper: { role: HelperPlan["role"]; parentTaskId: string; depth: number };
  rootNodeId: string;
  mandate: { by: string; basis: "asked" | "rule"; scope: string };
} {
  const parent = helper.parent.mandate;
  return {
    helper: {
      role: helper.role,
      parentTaskId: helper.parent.taskId,
      depth: helper.depth,
    },
    rootNodeId: helper.rootNodeId,
    mandate: {
      by: parent?.by ?? helper.parent.coordinatorNodeId,
      basis: parent?.basis ?? "asked",
      scope: `helper:${parent?.scope ?? "dispatch"}`,
    },
  };
}

/** `--origin` 最多记这么多字。 */
const MAX_ORIGIN_CHARS = 8_000;

/**
 * 账本的来源（契约 §90.1）：`--origin` 是协调者原样带上的人的原话；没给就是缺省
 * （任务正文）。去控制字符，截到 {@link MAX_ORIGIN_CHARS} 字。
 */
export function originOf(
  caller: Caller,
  args: Args,
): { origin?: WorkItemOrigin } {
  const raw = args.text("origin");
  const text = raw === undefined ? "" : stripControl(raw).trim();
  if (text === "") return {};
  return {
    origin: {
      kind: "human",
      ref: caller.node.id,
      text: [...text].slice(0, MAX_ORIGIN_CHARS).join(""),
    },
  };
}

/** `--task-id`：形状不对当场拒绝。 */
function readTaskId(args: Args): string | undefined {
  const wanted = args.text("task-id") ?? args.text("taskId");
  if (wanted === undefined) return undefined;
  if (!validTaskId(wanted)) {
    throw Refusal.badRequest("--task-id 是 1–100 个字母、数字或 . _ : - 。");
  }
  return wanted;
}

/**
 * 步骤 1–4（契约 §152）：`--host` / `--at` 解析成放置；域里的失败换成带稳定码的拒绝。
 * 对 `team`，`--host` 是全队缺省、成员的 `host=` 优先，所以主机名也可以直接给。
 */
export async function placementOf(
  context: CollabContext,
  caller: Caller,
  args: Args,
  options: {
    readonly driver: "terminal" | "acp";
    readonly worktree: boolean;
    readonly host?: string | undefined;
  },
): Promise<Placement> {
  try {
    return await planPlacement(context, caller, {
      host: options.host ?? args.text("host"),
      at: args.text("at"),
      driver: options.driver,
      worktree: options.worktree,
    });
  } catch (error) {
    throw crossRefusal(error);
  }
}

/** 答复里的 `host`：只在给了 `--host` 时出现。 */
export function hostAnswer(site: Placement): Record<string, unknown> {
  if (!site.host.explicit) return {};
  return {
    host: {
      id: site.host.hostId,
      name: site.host.name,
      kind: site.host.kind,
      ...(site.cross === undefined ? {} : { ref: site.cross.ref }),
    },
  };
}

/** `--resume` 只接回同一主机上的会话：跨主机答 `resume_unsupported`。 */
export function checkResumeHost(
  context: CollabContext,
  caller: Caller,
  site: Placement,
  raw: string | undefined,
): void {
  if (raw === undefined || !site.host.explicit) return;
  const member = loadNode(context.database, raw.trim());
  const sameHost =
    member !== undefined &&
    member.workspaceId === caller.node.workspaceId &&
    nodeHostOfNode(context.database, member.id).hostId === site.host.hostId;
  if (!sameHost) {
    throw new Refused(
      400,
      "resume_unsupported",
      "接回会话只能在会话所在的那台机器上：跨主机接不回，去掉 --resume 新开一个。",
    );
  }
}

/** `open-agent --cwd`：与 `--worktree` 互斥，判定在 `member-options.ts`。 */
async function readCwd(
  context: CollabContext,
  caller: Caller,
  args: Args,
  worktree: WorktreeDeclaration | undefined,
  site: Placement,
): Promise<string | undefined> {
  const raw = args.text("cwd");
  if (raw === undefined) return undefined;
  const value = checkCwdText(raw);
  // `--worktree none` 只是不要缺省 worktree，不排斥 `--cwd`。
  if (worktree !== undefined && worktree.kind !== "none") {
    throw Refusal.badRequest(
      "--cwd 与 --worktree 只能给一个：worktree 的成员终端开在检出里。",
    );
  }
  return await resolveCwd(
    context,
    caller,
    value,
    "--cwd",
    site.cross === undefined
      ? undefined
      : { rootPath: site.cross.root, executionHostId: site.host.hostId },
  );
}

/** 同一个任务的节点还在：原样答回去，不建、不投、不起。 */
function reusedTask(context: CollabContext, run: TaskRun): Outcome | undefined {
  const node = loadNode(context.database, run.nodeId);
  if (node === undefined) return undefined;
  return result(
    `任务 ${run.taskId} 已经有节点「${node.title}」了，沿用它，没有再建。`,
    {
      id: node.id,
      agent: run.runnerId,
      title: node.title,
      linked: true,
      taskRunId: run.taskId,
      reused: true,
      status: run.status,
    },
  );
}

/**
 * 给 Agent 看的「可用 agent」：内置的与自定义的，去掉用户在设置里关掉的
 * （契约 §97）。报错里的名单与 `canvas help` 的 `agents` 是同一份。
 */
function agentChoices(context: CollabContext): string {
  return availableAgentIds(context.settings).join(" / ");
}

export function requireAgent(
  context: CollabContext,
  agentId: string | undefined,
  missing: string,
): string {
  if (agentId === undefined) {
    throw Refusal.badRequest(`${missing} ${agentChoices(context)}。`);
  }
  if (!validAgentId(agentId)) {
    throw Refusal.badRequest(
      `不认识的 agent \`${agentId}\`；可用：${agentChoices(context)}。`,
    );
  }
  // 关掉只拦**派发**：已有节点照常工作，只是不能再替用户建新的。
  if (agentDisabled(context.settings, agentId)) {
    throw new Refused(
      403,
      "AGENT_DISABLED",
      `agent \`${agentId}\` 已被用户在设置里关闭，不能派发；可用：${agentChoices(context)}。`,
    );
  }
  return agentId;
}

/**
 * 把成员放进它那条 worktree 的 Frame：检出与 Frame 都已由 `ensureWorktree`
 * / `frameFor` 备好，这里只改落点、父节点与 `cwd`。新建的 Frame 先进文档，
 * 父节点必须排在子节点前面。
 */
export function placeInWorktree(
  working: BoardDocument,
  caller: Caller,
  node: CanvasNode,
  target: WorktreeTarget,
): { working: BoardDocument; node: CanvasNode; frame?: CanvasNode } {
  const { frame, created, children } = frameFor(working, caller, target);
  const data = node.data as Record<string, unknown>;
  const placed: CanvasNode = {
    ...node,
    parentId: frame.id,
    position: insideFrame(children),
    data: { ...data, cwd: target.absolute },
  };
  return {
    working: created
      ? { ...working, nodes: [...working.nodes, frame] }
      : working,
    node: placed,
    ...(created ? { frame } : {}),
  };
}

/** 回答里那一句：在哪条 worktree、是不是这次建的。 */
export function worktreeNote(title: string, target: WorktreeTarget): string {
  return `「${title}」在 worktree ${target.relative}（分支 ${target.branch}${target.created ? "，这次新建" : ""}）里。`;
}

export function worktreeRow(target: WorktreeTarget): Record<string, unknown> {
  return {
    path: target.relative,
    branch: target.branch,
    created: target.created,
    baseOid: target.baseOid,
    carried: target.carried,
    ...(target.carryReason === undefined
      ? {}
      : { carryReason: target.carryReason }),
  };
}

/**
 * `--after` 的依赖行（Agent 自动化设计 §6）。节点已经存好了才写：写在前面，
 * 一次撞上并发保存的 `save` 会留下一组等着一个不存在的节点的边。
 */
export function createWaits(
  context: CollabContext,
  caller: Caller,
  node: { readonly id: string },
  wait: {
    readonly after: readonly string[];
    readonly condition: DependencyCondition;
    readonly ttlMinutes: number | undefined;
    readonly task: string | undefined;
    readonly trail: readonly string[];
  },
): { id: string; upstreamNodeId: string; state: string }[] {
  const { after, condition, ttlMinutes, task, trail } = wait;
  let created;
  try {
    created = createDependencies(context.database, {
      workspaceId: caller.node.workspaceId,
      boardId: caller.node.boardId,
      downstreamNodeId: node.id,
      after,
      condition,
      ...(ttlMinutes === undefined ? {} : { ttlSeconds: ttlMinutes * 60 }),
      ...(task === undefined
        ? {}
        : {
            task: {
              body: task,
              sourceNodeId: caller.node.id,
              hops: trail.length,
              trail,
            },
          }),
      now: nowSeconds(context),
    });
  } catch (error) {
    throw asRefusal(error);
  }
  // `current` 且上游早已干净地结束的，现在就能启动；不等下一轮扫描。
  void dependencyService()?.created(node.id);
  return created.dependencies;
}

/**
 * 来源链跟着消息走：一个被别人指使来建节点的 Agent，它建出来的那个节点收到
 * 的第一条任务仍然在同一条链上，所以第四跳照样会被拦下（§7）。
 */
export function firstTaskTrail(
  context: CollabContext,
  caller: Caller,
): string[] {
  const nowMs = nowDate(context).getTime();
  const trail = sendLimits().trailFor(caller.node.id, nowMs);
  if (trail.length > MAX_HOPS) {
    throw sendRefusal(
      "LOOP_DETECTED",
      `这条消息已经转了 ${trail.length} 跳，超过上限 ${MAX_HOPS}，新节点建好了但第一条任务没有排上。`,
      { hops: trail.length },
    );
  }
  return [...trail];
}

/** `--task` 的排队项。第一条任务与第二条任务是同一条路（§8.1）。 */
export function queueFirstTask(
  context: CollabContext,
  caller: Caller,
  node: { readonly id: string },
  body: string,
): string {
  const trail = firstTaskTrail(context, caller);
  const inserted = enqueue(context.database, {
    id: uuidV7(),
    workspaceId: caller.node.workspaceId,
    sourceNodeId: caller.node.id,
    targetNodeId: node.id,
    origin: "first-task",
    body,
    hops: trail.length,
    trail,
    now: nowSeconds(context),
    state: "queued",
  });
  if (inserted.kind !== "inserted") {
    throw sendRefusal(
      "QUEUE_FULL",
      "第一条任务没有排上；新节点已经建好了，可以用 canvas send 再投一次。",
    );
  }
  // 推一下泵：目标若是「启动不上报」的那一类，它的第一条空闲只能靠探（§4.3）。
  context.nudge?.(node.id);
  return inserted.item.id;
}

/** `--after-turn`：等上游手上这一轮（缺省），还是它下一次成功结束。 */
export function readCondition(args: Args): DependencyCondition {
  const wanted = args.text("after-turn") ?? args.text("afterTurn");
  if (wanted === undefined) return "current";
  if (!(DEPENDENCY_CONDITIONS as readonly string[]).includes(wanted)) {
    throw Refusal.badRequest(
      `--after-turn 只能是 ${DEPENDENCY_CONDITIONS.join(" / ")}。`,
    );
  }
  return wanted as DependencyCondition;
}

/** `--ttl`：最多等多少分钟，缺省一天。 */
export function readTtl(args: Args): number | undefined {
  // 命令行上来的是字符串，JSON 调用可能直接给数字。
  const raw = args.text("ttl");
  const minutes = raw === undefined ? args.count(["ttl"]) : Number(raw);
  if (minutes === undefined) return undefined;
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > MAX_TTL_MINUTES) {
    throw Refusal.badRequest(`--ttl 是 1–${MAX_TTL_MINUTES} 之间的整数分钟。`);
  }
  return minutes;
}

/** `--permission-mode`：这个 CLI 真的有对应参数的那几个，别的当场拒绝。 */
export function readPermissionMode(
  context: CollabContext,
  agentId: string,
  args: Args,
): string | undefined {
  const wanted = args.text("permission-mode") ?? args.text("permissionMode");
  if (wanted === undefined) return undefined;
  const base = baseAgent(context.settings, agentId);
  if (!supportedPermissionModes(base).includes(wanted as PermissionMode)) {
    // 码与工作流起跑时的同一个（契约 §15.3）：runner 据此退回缺省模式重试。
    throw new Refused(
      400,
      "permission_mode_unsupported",
      `${agentId} 没有 \`${wanted}\` 这个权限模式；可用：${supportedPermissionModes(base).join(" / ")}。`,
      { supported: [...supportedPermissionModes(base)] },
    );
  }
  return wanted;
}

export function readModel(args: Args): string | undefined {
  const wanted = args.text("model");
  if (wanted === undefined) return undefined;
  const model = collapseNewlines(wanted) ?? "";
  if (model === "" || model.length > 120) {
    throw Refusal.badRequest("--model 是 1–120 个字符的模型别名。");
  }
  return model;
}

export function readInboxWake(args: Args): string | undefined {
  const wanted = args.text("inbox-wake") ?? args.text("inboxWake");
  if (wanted === undefined) return undefined;
  if (!(INBOX_WAKE_MODES as readonly string[]).includes(wanted)) {
    throw Refusal.badRequest(
      `--inbox-wake 只能是 ${INBOX_WAKE_MODES.join(" / ")}。`,
    );
  }
  return wanted;
}

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function sticky(
  context: CollabContext,
  caller: Caller,
  args: Args,
): Outcome {
  const title = cleanTitle(args.text("title") ?? "便签");
  const content = args.text("content") ?? "";
  if ([...content].length > 20_000) {
    throw Refusal.badRequest("便签内容太长了。");
  }
  if (args.flag("dry-run")) {
    return result(`（演练）会创建便签「${title}」。`, {
      dryRun: true,
      type: "sticky",
      title,
    });
  }
  const document = load(context, caller);
  const node = newNode(
    document.board.id,
    "sticky",
    title,
    placement(document, caller.node.id),
    {
      kind: "sticky",
      content,
      // 来源是写它的节点（设计系统 §4「来源链接」）：节点头部显示「来自 ·<节点名>」，
      // 协调者的分派抽屉据此认出它的汇总便签（§5.4）。没有会话的概念，留空串。
      ...(UUID_PATTERN.test(caller.node.id)
        ? { source: { nodeId: caller.node.id, sessionId: "" } }
        : {}),
    },
  );
  save(
    context,
    caller,
    { ...document, nodes: [...document.nodes, node] },
    node,
  );
  return result(`已创建便签「${title}」。`, {
    id: node.id,
    type: "sticky",
    title,
  });
}
