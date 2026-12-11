import { LAYER_GAP, SIBLING_GAP, boxesTooClose } from "@armadra/shared";
import type { LayoutDirection } from "@armadra/shared";

import { launchCommand } from "../../agent/launch";
import type {
  BoardDocument,
  CanvasEdge,
  CanvasNode,
  Position,
} from "../../canvas/document-types";
import { rfc3339, uuidV7 } from "../../workspaces/support";
import { isSessionBoard } from "../../canvas/boards";
import { validateUpstreams } from "../../dependencies/create";
import { launchRoleNode } from "../../workflow/dispatch";
import { publishTask, recordTaskStart } from "../../workflow/task-runs";
import type { Caller } from "../nodes";
import { Refusal, collapseNewlines, type Args } from "../refusals";
import { type CollabContext, nowDate, nowSeconds } from "../service";
import {
  type ParsedExpect,
  parseAccess,
  parseExpectValues,
  parseOwnsValues,
} from "../delivery/expect";
import {
  type DispatchWarning,
  type WorktreeDeclaration,
  accessFromMode,
  buildExpect,
  declarationOf,
  decideWorktree,
  effectiveExpect,
  hasExpectation,
  ownsOverlapWarnings,
} from "../delivery/plan";
import { type NodeName, withPresetNames } from "./preset-names";
import {
  ANCHOR_FALLBACK_WIDTH,
  NODE_FALLBACK_HEIGHT,
  asRefusal,
  cleanTitle,
  layoutDirection,
  load,
  newNode,
  placement,
  save,
} from "./board";
import { preflightAgent } from "./agents";
import { newNodeView } from "./agent-driver";
import {
  type CandidateLoad,
  checkCandidate,
  finishCandidate,
  holdCandidate,
  loadCandidate,
} from "./intake";
import { type Outcome, result } from "./outcome";
import {
  lazySnapshot,
  otherOwns,
  publicExpect,
  readRunId,
  runBaselines,
  unverifiableReason,
  warningNotes,
} from "./delivery-args";
import { checkRefs, grantRefs } from "../refs";
import { readHelpers, refuseTeamForMember } from "../helpers";
import { checkBody } from "./send";
import { checkCwdText, resolveCwd, resolveResume } from "./member-options";
import {
  AUTO_BRANCH_PREFIX,
  type WorktreeTarget,
  captureSnapshot,
  checkWorktreeSpec,
  dispatcherCwd,
  ensureWorktree,
  itemSlug,
  sameDirectoryBaseline,
  worktreeUnavailable,
} from "./worktree";
import {
  createWaits,
  firstTaskTrail,
  inheritCreator,
  originOf,
  placeInWorktree,
  queueFirstTask,
  readCondition,
  readInboxWake,
  readPermissionMode,
  readTtl,
  requireAgent,
  worktreeNote,
  worktreeRow,
  checkResumeHost,
  hostAnswer,
  placementOf,
} from "./nodes";
import {
  type Placement,
  approveCrossHost,
  confirmPlacement,
  createTargetWorktree,
} from "./cross-host";
import type { TargetWorktree } from "../../remote/host-checkouts";

/**
 * `team`：批量组队，成员段的解析与落点（`nodes.ts` 放它共用的那些件）。
 */

/**
 * 一次组队最多几个成员（不含汇总）。再多就不是一个组，是把画布铺满——而每个
 * 成员都是一个要人盯着的 CLI。
 */
export const MAX_TEAM_MEMBERS = 6;

/**
 * 一个角色：哪个 Agent、用什么模型、叫什么、第一件事是什么、在哪条 worktree、
 * 开在哪个目录（`cwd=`，还没解析）、接回哪段会话（`resume=`，还没解析）。
 */
interface TeamRole {
  readonly agentId: string;
  readonly model: string | undefined;
  readonly title: string;
  /** 没写标题：读到画布后换成预设名（`preset-names.ts`）；`null` = 还没换。 */
  readonly preset?: NodeName | null;
  readonly task: string | undefined;
  /** `worktree=` 的写法（名字 / 路径、`auto`、`none`）；没写是 `undefined`。 */
  readonly declared: WorktreeDeclaration | undefined;
  readonly cwd: string | undefined;
  readonly resume: string | undefined;
  /** `expect=`（可重复）、`owns=`、`access=`（设计稿 §2.1、§3.4）。 */
  readonly expect: ParsedExpect;
  readonly owns: readonly string[];
  readonly access: "write" | "read" | undefined;
  /** `helpers=`：这个成员允许加的帮手上限（契约 §140）。 */
  readonly helpers: string | undefined;
  /** `host=`：这个成员派到哪台机器（契约 §152）；没写取全队的 `--host`。 */
  readonly host: string | undefined;
}

/** 角色末尾可以追加的几段，顺序不限，除 `expect=` 外每种最多一次。 */
const ROLE_OPTIONS = [
  "worktree",
  "cwd",
  "resume",
  "expect",
  "owns",
  "access",
  "helpers",
  "host",
] as const;
type RoleOption = (typeof ROLE_OPTIONS)[number];

function roleOption(segment: string): RoleOption | undefined {
  const text = segment.trim();
  return ROLE_OPTIONS.find((name) => text.startsWith(`${name}=`));
}

/**
 * `agent[@模型]|标题|任务[|worktree=…][|cwd=…][|resume=…][|expect=…][|owns=…][|access=…]`。
 * 只切前两个 `|`：任务正文里出现的竖线原样保留；末尾以这些名字加 `=` 开头的
 * 段才当成选项摘下来（没有任务时写成 `agent|标题||cwd=src`）。`expect=` 可以
 * 写多次。标题缺省为 agent 名，任务可以没有。
 */
function parseRole(
  context: CollabContext,
  raw: string,
  flag: string,
): TeamRole {
  const parts = raw.split("|");
  const options: Partial<Record<RoleOption, string>> = {};
  const expects: string[] = [];
  for (;;) {
    const last = parts.at(-1) ?? "";
    const name = parts.length >= 3 ? roleOption(last) : undefined;
    if (name === undefined) break;
    const value = last.trim().slice(name.length + 1);
    if (name === "expect") {
      expects.unshift(value);
    } else {
      if (options[name] !== undefined) {
        throw Refusal.badRequest(`${flag} 里 ${name}= 只能写一次。`);
      }
      options[name] = value;
    }
    parts.pop();
  }
  const declared =
    options.worktree === undefined
      ? undefined
      : declarationOf(checkWorktreeSpec(options.worktree, flag));
  const cwd =
    options.cwd === undefined
      ? undefined
      : checkCwdText(options.cwd, `${flag} 的 cwd=`);
  if (cwd !== undefined && declared !== undefined && declared.kind !== "none") {
    throw Refusal.badRequest(
      `${flag} 的 cwd= 与 worktree= 只能给一个：worktree 的成员终端开在检出里。`,
    );
  }
  const [head = "", title, ...rest] = parts;
  const at = head.indexOf("@");
  const agentPart = (at < 0 ? head : head.slice(0, at)).trim();
  const agentId = requireAgent(
    context,
    agentPart === "" ? undefined : agentPart,
    `${flag} 的第一段是 agent：`,
  );
  let model: string | undefined;
  if (at >= 0) {
    model = collapseNewlines(head.slice(at + 1)).trim();
    if (model === "" || model.length > 120) {
      throw Refusal.badRequest(`${flag} 里 @ 后面是 1–120 个字符的模型别名。`);
    }
  }
  const cleaned = collapseNewlines(rest.join("|"));
  return {
    agentId,
    model,
    title: cleanTitle(title?.trim() || agentId),
    preset: title?.trim() ? undefined : null,
    task: cleaned.trim() === "" ? undefined : checkBody(cleaned, flag),
    declared,
    cwd,
    resume: options.resume,
    expect: parseExpectValues(expects, `${flag} 的 expect=`),
    owns: parseOwnsValues(
      options.owns === undefined ? [] : [options.owns],
      `${flag} 的 owns=`,
    ),
    access: parseAccess(options.access, `${flag} 的 access=`),
    helpers: options.helpers,
    host: options.host,
  };
}

/**
 * `team` —— 批量组队（Agent 自动化设计 §6 的组合操作）：一个动词建一组 Agent
 * 节点，连好线、排好依赖，可选再加一个等大家做完的汇总节点。
 *
 * 不是一套新的调度：每个成员就是一次 `open-agent`——同样的节点数据、同样的
 * 「从调用者连一条主从线过去」、第一条任务同样走投递队列；成员之间的先后同样
 * 写进依赖表，由依赖服务在条件满足后起。这里只多做编排：
 *
 *   * 缺省**并行**：所有成员一起起（带 `--after` 时一起等那些外部节点）。
 *   * `--chain`：流水线，第 N 个等第 N−1 个，彼此连一条对等线好读上一棒的上下文。
 *   * `--gather`：汇总节点，并行时等所有成员、流水线时等最后一棒，并与每个成员
 *     连对等线——它要读的就是他们的结论。
 *
 * 校验全部在建节点之前：外部依赖不成立、某个 CLI 不认 `--permission-mode`、
 * 来源链超限，都不该留下半个团。
 */
export async function team(
  context: CollabContext,
  caller: Caller,
  args: Args,
): Promise<Outcome> {
  const intake = await loadCandidate(context, caller, args);
  const release = holdCandidate(intake);
  try {
    return await teamHeld(context, caller, args, intake);
  } finally {
    release();
  }
}

async function teamHeld(
  context: CollabContext,
  caller: Caller,
  args: Args,
  intake: CandidateLoad | undefined,
): Promise<Outcome> {
  // 被派出的成员不能用 team 开节点（契约 §140）。
  refuseTeamForMember(context, caller);
  const specs = args.all("member");
  if (specs.length === 0) {
    throw Refusal.badRequest(
      'team 至少要一个 --member "agent[@模型]|标题|任务[|worktree=名字或路径][|cwd=目录][|resume=会话 id][|expect=…][|owns=…][|access=read]"。',
    );
  }
  if (specs.length > MAX_TEAM_MEMBERS) {
    throw Refusal.badRequest(`一次最多组 ${MAX_TEAM_MEMBERS} 个成员。`);
  }
  const members = specs.map((spec) => parseRole(context, spec, "--member"));
  const gatherSpec = args.text("gather");
  const gather =
    gatherSpec === undefined
      ? undefined
      : parseRole(context, gatherSpec, "--gather");
  let roster = gather === undefined ? members : [...members, gather];
  const chain = args.flag("chain");
  const after = args.list("after");
  const condition = readCondition(args);
  const ttlMinutes = readTtl(args);
  const inboxWake = readInboxWake(args);
  // `--candidate`（契约 §104.5）：每个成员行带同一份来源与授权，线程绑到汇总行
  // （没有汇总节点时是第一个成员）。
  // 检查是同步的，且候选从这里起一直被占住，建节点之前就拒掉不成立的接单。
  const pickup =
    intake === undefined
      ? undefined
      : checkCandidate(context, caller, intake, undefined);
  // 权限模式是全队一个：哪个成员的 CLI 没有这个模式，整队当场拒绝。
  const modes = roster.map((role) =>
    readPermissionMode(context, role.agentId, args),
  );
  // 成员接回哪段会话、开在哪（契约 §15.5）：`--cwd` 是全队的缺省，成员自己的
  // `cwd=` 优先；带 worktree 的成员开在检出里。都在建节点之前判，不留半个团。
  const resumes = roster.map((role) =>
    role.resume === undefined
      ? undefined
      : resolveResume(
          context,
          caller,
          role.agentId,
          role.resume,
          `「${role.title}」的 resume=`,
        ),
  );
  // 每个成员开在哪台机器（契约 §152）：成员的 `host=` 优先，否则是全队的 `--host`，
  // 再否则是工作空间的缺省主机。解析、就绪核对在建任何东西之前，不写任何东西。
  const sites: Placement[] = [];
  for (const [index, role] of roster.entries()) {
    const site = await placementOf(context, caller, args, {
      driver:
        newNodeView(context.settings, role.agentId, {
          resume: role.resume !== undefined,
          withTask: role.task !== undefined,
        }).driver === "acp"
          ? "acp"
          : "terminal",
      worktree: role.declared !== undefined && role.declared.kind === "spec",
      host: role.host ?? args.text("host"),
    });
    checkResumeHost(
      context,
      caller,
      site,
      role.resume === undefined ? undefined : (resumes[index] ?? role.resume),
    );
    sites.push(site);
  }
  const rawTeamCwd = args.text("cwd");
  const teamCwd =
    rawTeamCwd === undefined ? undefined : checkCwdText(rawTeamCwd);
  const resolved = new Map<string, string>();
  const cwds: (string | undefined)[] = [];
  for (const [position, role] of roster.entries()) {
    const text =
      role.cwd ??
      (role.declared === undefined || role.declared.kind === "none"
        ? teamCwd
        : undefined);
    if (text === undefined) {
      cwds.push(undefined);
      continue;
    }
    const cross = (sites[position] as Placement).cross;
    const via =
      cross === undefined
        ? undefined
        : {
            rootPath: cross.root,
            executionHostId: (sites[position] as Placement).host.hostId,
          };
    const key = `${via?.executionHostId ?? ""}\0${text}`;
    let real = resolved.get(key);
    if (real === undefined) {
      real = await resolveCwd(
        context,
        caller,
        text,
        role.cwd === undefined ? "--cwd" : `「${role.title}」的 cwd=`,
        via,
      );
      resolved.set(key, real);
    }
    cwds.push(real);
  }
  // 读写、缺省 worktree 与归属（设计稿 §3.1）：汇总角色缺省只读；非流水线且写者
  // 不少于两个时，每个写者缺省各有一条 worktree，显式的写法永远优先。
  const accesses = roster.map(
    (role, index) =>
      role.access ??
      (index === members.length ? "read" : accessFromMode(modes[index])),
  );
  const writers = accesses.filter(
    (access, index) => index < members.length && access === "write",
  ).length;
  const myCwd = dispatcherCwd(context, caller);
  const warnings: DispatchWarning[][] = roster.map(() => []);
  // 选前预检（契约「`canvas agents` 与选前预检」）：任一角色过不了，整次调用被拒，
  // 答复指明是哪个角色；放行的 display 档事实进各自的 `warnings`。
  for (const [index, role] of roster.entries()) {
    const view = newNodeView(context.settings, role.agentId, {
      resume: role.resume !== undefined,
      withTask: role.task !== undefined,
    });
    for (const code of await preflightAgent(
      context,
      role.agentId,
      {
        driver: view.driver === "acp" ? "acp" : "terminal",
        model: role.model,
        dispatch: role.task !== undefined,
        ignoreLimit: args.flag("ignore-limit"),
        role: role.title,
      },
      (sites[index] as Placement | undefined)?.host,
    )) {
      (warnings[index] as DispatchWarning[]).push({ code });
    }
  }
  const decisions = roster.map((role, index) =>
    decideWorktree({
      declared:
        role.declared ??
        (args.flag("no-worktree") ? { kind: "none" as const } : undefined),
      differentCwd:
        cwds[index] !== undefined &&
        !(sites[index] as Placement).remote &&
        cwds[index] !== myCwd,
      resume: role.resume !== undefined,
      access: accesses[index] as "write" | "read",
      implicitAuto: !chain && writers >= 2 && index < members.length,
    }),
  );
  if (decisions.some((decision) => decision.kind === "auto")) {
    const localSkip = await worktreeUnavailable(context, caller);
    decisions.forEach((decision, index) => {
      if (decision.kind !== "auto") return;
      const skip = (sites[index] as Placement).remote
        ? ("REMOTE_HOST" as const)
        : localSkip;
      if (skip === undefined) return;
      decisions[index] = { kind: "none" };
      (warnings[index] as DispatchWarning[]).push({
        code: "worktree_skipped",
        reason: skip,
      });
    });
  }
  const helperModes = roster.map((role) =>
    readHelpers(caller, role.helpers ?? args.text("helpers"), "helpers"),
  );
  // 节点 id 先铸好：缺省 worktree 的目录与分支取工作项 id（`team-<节点 id>`）。
  const nodeIds = roster.map(() => uuidV7());
  const itemIds = nodeIds.map((id) => `team-${id}`);
  const run = readRunId(args) ?? `team-${uuidV7().slice(0, 13)}`;
  const effectives = roster.map((role, index) =>
    effectiveExpect(role.expect, decisions[index]?.kind === "auto"),
  );
  let document = load(context, caller);
  roster = withPresetNames(roster, document.nodes);
  for (const id of after) {
    if (!document.nodes.some((node) => node.id === id)) {
      throw Refusal.badRequest(`--after 里的 \`${id}\` 不是这块画布上的节点。`);
    }
  }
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
  // 引用编号（契约 §137.2）：任一成员的任务里有认不出的带类型引用，整团不建。
  const taskRefs = roster.map((role) =>
    role.task === undefined
      ? undefined
      : checkRefs(
          context.database,
          caller.node.id,
          role.task,
          [],
          nowSeconds(context),
        ),
  );
  // 来源链只查一次：谁的任务都在同一条链上。
  const trail = roster.some((role) => role.task !== undefined)
    ? firstTaskTrail(context, caller)
    : [];

  /** 第 index 个角色等谁：外部节点的 id，或者团里前面那些成员的下标。 */
  const waitsOf = (
    index: number,
  ): { external: string[]; internal: number[] } => {
    if (index === members.length) {
      return {
        external: [],
        internal: chain
          ? [members.length - 1]
          : members.map((_, member) => member),
      };
    }
    if (chain && index > 0) return { external: [], internal: [index - 1] };
    return { external: after, internal: [] };
  };
  const commands = roster.map((role) =>
    launchCommand(context.settings, role.agentId),
  );

  if (args.flag("dry-run")) {
    const rows = roster.map((role, index) => {
      const waits = waitsOf(index);
      return {
        agent: role.agentId,
        title: role.title,
        command: commands[index],
        gather: index === members.length,
        after: waits.external,
        afterMembers: waits.internal,
        task: role.task ?? null,
        worktree:
          decisions[index]?.kind === "spec"
            ? (decisions[index] as { spec: string }).spec
            : decisions[index]?.kind === "auto"
              ? "auto"
              : null,
        cwd: cwds[index] ?? (sites[index] as Placement).cross?.root ?? null,
        resume: resumes[index] ?? null,
        ...hostAnswer(sites[index] as Placement),
        access: accesses[index],
        expect: publicExpect(effectives[index]!, role.owns),
        ...((warnings[index] as DispatchWarning[]).length === 0
          ? {}
          : { warnings: warnings[index] }),
      };
    });
    return result(
      `（演练）会组一个 ${members.length} 人的${chain ? "流水线" : "并行"}团` +
        (gather === undefined ? "" : "，外加一个汇总节点") +
        `：${roster.map((role) => `「${role.title}」`).join("、")}。`,
      { dryRun: true, chain, run, members: rows },
    );
  }

  // 配对主机上的节点把成员派到别处要人确认；建任何东西之前过一次。
  await approveCrossHost(
    context,
    caller,
    "team",
    sites.map((site) => site.host),
    `组一个 ${members.length} 人的团`,
  );
  for (const site of sites) await confirmPlacement(context, caller, site);
  // 各成员的 worktree 在建任何节点之前备好（同一条写两次只建一次）：Git 拒绝
  // 就整队拒绝，不留下半个团。建检出要一会儿，之后重新读一次画布。
  // 一次调用只拍一次快照：所有新建检出从同一个提交起。
  const base = lazySnapshot(() =>
    captureSnapshot(context, caller, {
      slugs: decisions.flatMap((decision, index) =>
        decision.kind === "none" ? [] : [itemSlug(itemIds[index] as string)],
      ),
      carry: !args.flag("no-carry"),
      reuse: runBaselines(context, run),
    }),
  );
  const targets: (WorktreeTarget | undefined)[] = [];
  const bySpec = new Map<string, WorktreeTarget>();
  // 跨机的 worktree 建在目标机检出的 `.worktrees/` 下，不进画布的 Frame。
  const remoteTargets: (TargetWorktree | undefined)[] = [];
  const remoteBySpec = new Map<string, TargetWorktree>();
  for (const [index, decision] of decisions.entries()) {
    const site = sites[index] as Placement;
    if (decision.kind === "spec" && site.cross !== undefined) {
      const key = `${site.host.hostId}\0${decision.spec}`;
      let made = remoteBySpec.get(key);
      if (made === undefined) {
        made = await createTargetWorktree(site.cross, site.host, decision.spec);
        remoteBySpec.set(key, made);
      }
      remoteTargets[index] = made;
      targets.push(undefined);
      continue;
    }
    if (decision.kind === "none") {
      targets.push(undefined);
    } else if (decision.kind === "auto") {
      const slug = itemSlug(itemIds[index] as string);
      targets.push(
        await ensureWorktree(context, caller, slug, {
          base,
          branch: `${AUTO_BRANCH_PREFIX}${slug}`,
        }),
      );
    } else {
      let target = bySpec.get(decision.spec);
      if (target === undefined) {
        target = await ensureWorktree(context, caller, decision.spec, { base });
        bySpec.set(decision.spec, target);
      }
      targets.push(target);
    }
  }
  if (
    targets.some((target) => target !== undefined) ||
    remoteTargets.some((target) => target !== undefined)
  ) {
    document = load(context, caller);
    roster = withPresetNames(roster, document.nodes);
  }
  // 同目录成员的基线：派发时那个检出的 HEAD（同一个目录只读一次）。
  const sameDirs = new Map<
    string,
    { baseline: string | null; branch: string | null }
  >();
  for (const [index, target] of targets.entries()) {
    if (target !== undefined || (sites[index] as Placement).remote) continue;
    const where = cwds[index] ?? myCwd;
    if (!sameDirs.has(where)) {
      sameDirs.set(where, await sameDirectoryBaseline(context, caller, where));
    }
  }
  const sameDirOf = (index: number) =>
    sameDirs.get(cwds[index] ?? myCwd) ?? { baseline: null, branch: null };
  // 归属重叠：与同一运行里还在干活的成员、与这一次的其他成员比，只警告。
  const earlier = otherOwns(context, run, undefined);
  roster.forEach((role, index) => {
    const unverifiable = unverifiableReason(
      effectives[index] as { commit: boolean; files: string[] },
      (sites[index] as Placement).remote,
      targets[index] === undefined &&
        !(sites[index] as Placement).remote &&
        sameDirOf(index).baseline === null,
    );
    if (unverifiable !== undefined) {
      (warnings[index] as DispatchWarning[]).push({
        code: "expect_unverifiable",
        reason: unverifiable,
      });
    }
    (warnings[index] as DispatchWarning[]).push(
      ...ownsOverlapWarnings(role.owns, [
        ...earlier,
        ...roster.flatMap((other, at) =>
          at < index && other.owns.length > 0
            ? [{ item: itemIds[at] as string, owns: other.owns }]
            : [],
        ),
      ]),
    );
  });

  let working = document;
  const created: CanvasNode[] = [];
  const direction = layoutDirection();
  roster.forEach((role, index) => {
    const agent: Record<string, unknown> = { id: role.agentId };
    const mode = modes[index];
    if (mode !== undefined) agent.permissionMode = mode;
    if (role.model !== undefined) agent.model = role.model;
    if (inboxWake !== undefined) agent.inboxWake = inboxWake;
    const resume = resumes[index];
    if (resume !== undefined) agent.resume = resume;
    Object.assign(
      agent,
      newNodeView(context.settings, role.agentId, {
        resume: resume !== undefined,
        withTask: role.task !== undefined && role.task !== null,
      }),
    );
    const site = sites[index] as Placement;
    const cwd =
      remoteTargets[index]?.absolute ?? cwds[index] ?? site.cross?.root;
    // 成员按布局方向排成一行（纵向）或一列（横向）：`placement` 撞上前一个
    // 成员就沿这一行 / 列让一格（契约 §50）。汇总节点在成员那一行的下一行居中。
    let node = newNode(
      document.board.id,
      "terminal",
      role.title,
      (index === members.length
        ? gatherPlacement(working, created, direction)
        : undefined) ?? placement(working, caller.node.id, direction),
      {
        kind: "terminal",
        agent,
        ...(cwd === undefined ? {} : { cwd }),
        ...site.data,
        ...(role.preset ? { handle: role.preset.handle } : {}),
      },
      nodeIds[index],
    );
    const target = targets[index];
    // 有 worktree 的成员放进绑着它的 Frame（没有就建），终端开在检出里。
    if (target !== undefined) {
      const placed = placeInWorktree(working, caller, node, target);
      working = placed.working;
      node = placed.node;
    }
    created.push(node);
    working = { ...working, nodes: [...working.nodes, node] };
  });

  const now = rfc3339();
  const edge = (source: string, target: string, role: string): CanvasEdge => ({
    id: uuidV7(),
    boardId: document.board.id,
    source,
    target,
    kind: "link",
    role,
    createdAt: now,
    updatedAt: now,
  });
  /** 对等线的两端：下标对。 */
  const peers: [number, number][] = [];
  if (chain) {
    for (let index = 1; index < members.length; index += 1) {
      peers.push([index - 1, index]);
    }
  }
  if (gather !== undefined) {
    for (let index = 0; index < members.length; index += 1) {
      peers.push([members.length, index]);
    }
  }
  const nodeAt = (index: number): CanvasNode => created[index] as CanvasNode;
  const edges: CanvasEdge[] = [
    ...document.edges,
    ...created.map((node) => edge(caller.node.id, node.id, "supervises")),
    ...peers.map(([from, to]) => edge(nodeAt(from).id, nodeAt(to).id, "peer")),
  ];
  inheritCreator(context, caller, created);
  // 成员与发起者、成员之间的链接文档已在 `save` 的同一事务里按这些边重算
  // （Armadra#1062 S1）。
  save(context, caller, { ...working, edges }, created[0]);

  // 依赖在所有节点都存好之后才写：上游是团里的成员时，它得先是画布上的
  // Agent 节点才过得了校验。
  const onSessionBoard = isSessionBoard(context.database, document.board.id);
  const rows = created.map((node, index) => {
    const role = roster[index] as TeamRole;
    const waits = waitsOf(index);
    const upstreams = [
      ...waits.external,
      ...waits.internal.map((member) => nodeAt(member).id),
    ];
    const dependencies =
      upstreams.length === 0
        ? undefined
        : createWaits(context, caller, node, {
            after: upstreams,
            condition,
            ttlMinutes,
            task: role.task,
            trail,
          });
    const refs = taskRefs[index];
    if (refs !== undefined) {
      grantRefs(
        context.database,
        refs.refs,
        node.id,
        caller.node.id,
        nowSeconds(context),
      );
    }
    const taskId =
      role.task === undefined || dependencies !== undefined
        ? undefined
        : queueFirstTask(context, caller, node, role.task);
    // 成员也是账本里的一行（契约 §90.1），成员的 `canvas report` 才有处可落。
    const itemId = itemIds[index] as string;
    const target = targets[index];
    const sameDir = sameDirOf(index);
    recordTaskStart(context.database, {
      taskId: itemId,
      coordinatorNodeId: caller.node.id,
      runnerId: role.agentId,
      nodeId: node.id,
      now: nowDate(context).getTime(),
      task: role.task,
      title: role.title,
      ...(pickup === undefined
        ? originOf(caller, args)
        : { origin: pickup.origin, mandate: pickup.mandate }),
      runId: run,
      helpers: helperModes[index] ?? "off",
      rootNodeId: caller.node.id,
      expect: buildExpect({
        expect: effectives[index] as {
          commit: boolean;
          files: string[];
          note: boolean;
        },
        owns: role.owns,
        access: accesses[index] as "write" | "read",
        cwd: (sites[index] as Placement).remote
          ? null
          : (target?.absolute ?? cwds[index] ?? myCwd),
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
      }),
    });
    const bindsThread =
      gather === undefined ? index === 0 : index === members.length;
    if (pickup !== undefined && bindsThread) {
      finishCandidate(context, pickup, itemId);
    }
    publishTask(context.database, context.publish, itemId);
    // 带 `resume=` 的成员由 core 起：页面敲的是新开的行，接不回那段会话。
    // 有依赖时依赖服务本来就会起它。
    const resume = resumes[index];
    if (
      (resume !== undefined ||
        onSessionBoard ||
        (sites[index] as Placement).host.kind === "paired") &&
      dependencies === undefined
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
    const cwd = (node.data as Record<string, unknown>).cwd;
    return {
      id: node.id,
      agent: role.agentId,
      title: role.title,
      command: commands[index],
      gather: index === members.length,
      after: upstreams,
      ...(typeof cwd === "string" ? { cwd } : {}),
      ...(resume === undefined ? {} : { resume }),
      ...hostAnswer(sites[index] as Placement),
      ...(remoteTargets[index] === undefined
        ? {}
        : {
            worktree: {
              path: (remoteTargets[index] as TargetWorktree).absolute,
              relative: (remoteTargets[index] as TargetWorktree).relative,
              branch: (remoteTargets[index] as TargetWorktree).branch,
              created: (remoteTargets[index] as TargetWorktree).created,
            },
          }),
      ...(target === undefined
        ? remoteTargets[index] !== undefined
          ? {}
          : (warnings[index] as DispatchWarning[]).some(
                (warning) => warning.code === "worktree_skipped",
              )
            ? { worktree: null }
            : {}
        : {
            worktree: {
              ...worktreeRow(target),
              frameId: node.parentId,
            },
          }),
      ...(taskId === undefined ? {} : { taskId }),
      item: itemId,
      access: accesses[index],
      ...(hasExpectation(
        effectives[index] as {
          commit: boolean;
          files: string[];
          note: boolean;
        },
      ) || role.owns.length > 0
        ? {
            expect: publicExpect(
              effectives[index] as {
                commit: boolean;
                files: string[];
                note: boolean;
              },
              role.owns,
            ),
          }
        : {}),
      ...((warnings[index] as DispatchWarning[]).length === 0
        ? {}
        : { warnings: warnings[index] }),
      ...(dependencies === undefined
        ? {}
        : {
            dependencies: dependencies.map((dependency) => ({
              id: dependency.id,
              upstreamNodeId: dependency.upstreamNodeId,
              state: dependency.state,
            })),
          }),
    };
  });

  const starting = rows.filter((row) => row.after.length === 0).length;
  return result(
    `已组队：${rows.map((row) => `「${row.title}」`).join("、")}，都从你这里连了线。` +
      (starting === rows.length
        ? "它们会各自启动。"
        : `${starting} 个现在启动，其余的等依赖满足后由 core 启动。`) +
      (gather === undefined
        ? ""
        : `「${gather.title}」会在${chain ? "最后一棒" : "所有成员"}完成后启动。`) +
      roster
        .map((role, index) => {
          const target = targets[index];
          return [
            target === undefined ? "" : worktreeNote(role.title, target),
            ...warningNotes(warnings[index] as DispatchWarning[]).map(
              (note) => `「${role.title}」${note}`,
            ),
          ].join("");
        })
        .join(""),
    {
      chain,
      run,
      ...(starting === rows.length ? {} : { afterTurn: condition }),
      members: rows,
    },
  );
}

/**
 * `team --gather` 的汇总节点：成员那一行再下一层、居中于成员（纵向）；横向时
 * 是成员那一列再右边一层、居中。成员有在分组里的（各自的 worktree Frame）或
 * 落点离别的节点不足兄弟间距时返回 `undefined`，由调用方退回普通的 `placement`。
 */
function gatherPlacement(
  working: BoardDocument,
  members: readonly CanvasNode[],
  direction: LayoutDirection,
): Position | undefined {
  if (members.length === 0 || members.some((node) => node.parentId)) {
    return undefined;
  }
  const width = (node: CanvasNode) => node.size?.width ?? ANCHOR_FALLBACK_WIDTH;
  const height = (node: CanvasNode) =>
    node.size?.height ?? NODE_FALLBACK_HEIGHT;
  const left = Math.min(...members.map((node) => node.position.x));
  const top = Math.min(...members.map((node) => node.position.y));
  const right = Math.max(
    ...members.map((node) => node.position.x + width(node)),
  );
  const bottom = Math.max(
    ...members.map((node) => node.position.y + height(node)),
  );
  const at: Position =
    direction === "vertical"
      ? {
          x: (left + right) / 2 - ANCHOR_FALLBACK_WIDTH / 2,
          y: bottom + LAYER_GAP.vertical,
        }
      : {
          x: right + LAYER_GAP.horizontal,
          y: (top + bottom) / 2 - NODE_FALLBACK_HEIGHT / 2,
        };
  // 和派发放置同一条「不重叠」：离任何顶层节点不足一个兄弟间距就算被占。
  const clash = working.nodes.some(
    (node) =>
      !node.parentId &&
      boxesTooClose(
        {
          x: node.position.x,
          y: node.position.y,
          width: width(node),
          height: height(node),
        },
        { ...at, width: ANCHOR_FALLBACK_WIDTH, height: NODE_FALLBACK_HEIGHT },
        SIBLING_GAP,
      ),
  );
  return clash ? undefined : at;
}
