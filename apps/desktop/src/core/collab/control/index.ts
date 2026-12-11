import { nodeCapability } from "../../agent/node-capability";
import { availableAgentIds } from "../../agent/registry";
import type { Caller } from "../nodes";
import { HELP, PROTOCOL, runMailbox } from "../mailbox";
import { SKILL_TOPICS, isSkillTopic, skillReference } from "../skill";
import { Args, Refusal, Refused, asRefused } from "../refusals";
import { checkRefs, grantRefs, revokeRefs, withExtraRefs } from "../refs";
import {
  type CollabContext,
  type HandoffReadOptions,
  nowSeconds,
} from "../service";
import { CoreFailure } from "../../http/errors";
import { isSessionBoard } from "../../canvas/boards";
import { hiddenOnSessionBoard } from "./session-board-verbs";
import { openBrowser } from "./browser-node";
import { cancel } from "./cancel";
import { close } from "./close";
import { color, link, rename } from "./edits";
import { interrupt } from "./interrupt";
import { model } from "./model";
import { ackEventVerb, events } from "./events";
import { hostCheckout } from "./host-checkout";
import { integrate } from "./integrate";
import { intake } from "./intake";
import { handback, items, report } from "./items";
import { resolvePullFlag } from "./pr-bind";
import { agents } from "./agents";
import { list, openAgent, openTerminal, sticky } from "./nodes";
import { team } from "./team";
import { notify } from "./notify";
import { outbox } from "./outbox";
import { ask, reply } from "./ask";
import { resolveTarget, send } from "./send";
import { type Outcome, outcomeBody, raw, result } from "./outcome";
import { wait } from "./wait";
import { workflowPropose, workflowRun, workflowVerdict } from "./workflow";

export { outcomeBody };

export {
  CONFIRM_TIMEOUT_SECS,
  answerConfirm,
  confirmWorkspace,
  pendingConfirms,
} from "./close";
export { NODE_PALETTE, PLACEMENT_GAP, PLACEMENT_STEP } from "./board";
export type { Outcome } from "./outcome";

/**
 * The canvas verbs, and the one function the Hook surface calls.
 *
 * Ported from the pre-merge implementation. The split of
 * responsibilities with the Hook domain is deliberate and is the whole reason
 * {@link ControlDispatcher} exists: the Hook server owns the socket, the
 * bearer, the node token and the body limit, and once it has decided *who is
 * calling* it hands the already-authenticated verb here. Nothing in this
 * module reads a header, and nothing in the Hook server decides what a verb
 * may do.
 *
 * `list` and `help` are the only verbs a `legacy` caller — one with no node
 * token this core minted — may run. Everything that changes something
 * requires a verified caller, and that check lives here rather than in the
 * Hook server so a route can never be a weaker door than the verb behind it.
 */

export const VERBS = [
  "help",
  "post",
  "inbox",
  "ack",
  "handoff-read",
  "list",
  "open-terminal",
  "open-agent",
  // 画布规则要 Agent 用画布里的浏览器节点；没有连着的就得能自己建一个。
  "open-browser",
  "sticky",
  "link",
  "rename",
  "color",
  "interrupt",
  "close",
  // 推式投递（设计 agent-delivery.md §3.3）。`post` 留在原处：一张表与一次
  // 按键是两件事，不是同一件事的两种写法。
  "send",
  "outbox",
  "cancel",
  // 批量组队（Agent 自动化设计 §6）：几次 `open-agent` 加上它们之间的依赖。
  "team",
  // 工作流草案（协调 Agent §5.2）：协调者只出草案，确认是人的事。
  "workflow-propose",
  // 汇总角色报验证结论（#996 §2.6）。
  "workflow-verdict",
  // 托管 ama 把项目级工作流文件交给画布引擎起跑（#996 §2.9）。
  "workflow-run",
  // 协调者的 runner 等一个成员把任务做完（补全架构 §5.3，契约 §15.5）。
  "wait",
  // 工作项账本（契约 §90，#682）：成员的结构化报告与交回，协调者读账本。
  "report",
  "handback",
  "items",
  // 协调者的统一事件队列（契约 §93，#696）：读未确认的事件；确认用 `ack --event`。
  "events",
  // 协调者对人说话的闸门（契约 §101，#704）：只有协调者能用，带前置条件与去重。
  "notify",
  // 主动接单（契约 §104.5，#830）：协调者读候选、按人写的规则判定。
  "intake",
  // worker 向上级提问、上级回答（#1091）。
  "ask",
  "reply",
  // 就地换模型（契约 §135）：额度用尽或被限流的成员换一个模型接着干。
  "model",
  // 选执行者的事实面（契约「`canvas agents` 与选前预检」）：每家 Agent 此刻能做什么。
  "agents",
  // 汇合（契约 §138，#1122）：把一次运行里各成员分支合进一条集成分支。
  "integrate",
  // 项目在别的电脑上的位置（契约 §152）：登记、查看、删除。
  "host-checkout",
] as const;

export type ControlVerb = (typeof VERBS)[number];

/** Verbs a caller with no node token may run: the read-only ones. */
const LEGACY_VERBS: readonly string[] = ["list", "help"];

/**
 * What the Hook surface hands over once it knows who is calling.
 *
 * `caller` is fully resolved: the node row was loaded from the board and the
 * verdict is the Hook server's judgement about the node token. A dispatcher
 * never re-reads a header, and never trusts a node id out of the body that the
 * Hook server did not authenticate.
 */
export interface ControlDispatcher {
  /** The verbs this build answers. `help` is derived from exactly this list. */
  readonly verbs: readonly string[];
  dispatch(
    verb: string,
    caller: Caller,
    args: Readonly<Record<string, unknown>>,
  ): Promise<ControlOutcome>;
}

export type ControlOutcome =
  | { readonly ok: true; readonly body: Record<string, unknown> }
  | {
      readonly ok: false;
      readonly status: number;
      readonly code: string;
      readonly message: string;
      /** 机器读的附加字段，原样摊进拒绝体里。 */
      readonly detail?: Record<string, unknown>;
    };

/**
 * The dispatcher for one assembled core.
 *
 * Held in a module-level slot rather than passed around because the Hook
 * domain is installed separately and must not have to reach into this one's
 * internals to find it. `undefined` before this domain is installed, which is
 * an answer the Hook server can give honestly (503) rather than a crash.
 */
let dispatcher: ControlDispatcher | undefined;

export function controlDispatcher(): ControlDispatcher | undefined {
  return dispatcher;
}

export function setControlDispatcher(next: ControlDispatcher | undefined) {
  dispatcher = next;
}

export function createControlDispatcher(
  context: CollabContext,
): ControlDispatcher {
  return {
    verbs: VERBS,
    dispatch: async (verb, caller, args) => {
      try {
        const outcome = await run(context, caller, verb, new Args(args));
        return { ok: true, body: outcomeBody(outcome) };
      } catch (error) {
        const refused = asRefused(error);
        return {
          ok: false,
          status: refused.status,
          code: refused.code,
          message: refused.message,
          // `retryable` / `retryAfterMs` / 来源链：一个要靠解析中文句子才能
          // 知道该退避多久的调用者，没有退避，只有猜测（§3.5、§3.7）。
          ...(refused.detail === undefined ? {} : { detail: refused.detail }),
        };
      }
    },
  };
}

/** 调用者在会话板上吗（没有库或板的调用者——单测里的空上下文——不算）。 */
function onSessionBoard(context: CollabContext, caller: Caller): boolean {
  const boardId = caller.node.boardId as string | undefined;
  if (context.database === undefined || boardId === undefined) return false;
  return isSessionBoard(context.database, boardId);
}

/** One control verb. Throws {@link Refused} or {@link Refusal} on refusal. */
export async function run(
  context: CollabContext,
  caller: Caller,
  verb: string,
  args: Args,
): Promise<Outcome> {
  // A custom Agent that had `contextLink` switched off may not draw one
  // either: `link` is how an unreadable peer becomes a readable one.
  if (
    verb === "link" &&
    caller.node.agentId?.startsWith("custom:") === true &&
    nodeCapability(context, caller.node, "contextLink") !== undefined
  ) {
    throw Refusal.forbidden(
      "Node context links are disabled for this custom Agent",
    );
  }
  if (!(VERBS as readonly string[]).includes(verb)) {
    throw Refusal.badRequest(
      `未知的画布动词 \`${verb}\`，可用：${VERBS.join(" / ")}。`,
    );
  }
  if (!LEGACY_VERBS.includes(verb) && caller.verdict !== "verified") {
    throw Refusal.forbidden(
      `\`${verb}\` 需要本运行时签发的节点令牌；这个终端没有，已拒绝。`,
    );
  }
  // 会话板上的会话没有画布（Armadra#1062 S4）：只对画布有意义的动词当场拒绝。
  if (hiddenOnSessionBoard(verb) && onSessionBoard(context, caller)) {
    throw new Refused(
      400,
      "VERB_NOT_ON_SESSION_BOARD",
      `这个会话不在画布上，\`${verb}\` 不可用；要用它，先把会话钉到画布上。`,
    );
  }
  switch (verb) {
    case "help": {
      // `--topic`：技能参考文件的同一份文本（契约 §132），不带则是总览。
      const topic = args.value("topic");
      if (topic !== undefined) {
        const name = String(topic).trim();
        if (!isSkillTopic(name)) {
          throw Refusal.badRequest(
            `未知的帮助主题 \`${name}\`，可用：${SKILL_TOPICS.join(" / ")}。`,
          );
        }
        return result(skillReference(name), {
          protocol: PROTOCOL,
          topic: name,
          topics: [...SKILL_TOPICS],
        });
      }
      // 会话板上只列能用的（Armadra#1062 S4）。
      const usable = onSessionBoard(context, caller)
        ? VERBS.filter((entry) => !hiddenOnSessionBoard(entry))
        : VERBS;
      // Derived from the registry above rather than restated: a verb added to
      // `VERBS` without a line in the help text would be invisible, and a line
      // left behind after a verb was removed would be a lie.
      return result(
        `${HELP}\n可用画布动词：${usable.join(" / ")}\n帮助主题（canvas help --topic <主题>）：${SKILL_TOPICS.join(" / ")}`,
        {
          protocol: PROTOCOL,
          verbs: usable,
          // 这台机器上 `open-agent --agent` 认的 id：内置的与设置里的自定义
          // Agent，去掉用户在设置里关掉的（契约 §97）。ama 的适配器据此为每一个
          // 注册一个 runner（契约 §15.5）。
          agents: availableAgentIds(context.settings),
          topics: [...SKILL_TOPICS],
        },
      );
    }
    case "handoff-read":
      return handoffRead(context, caller, args);
    case "post":
    case "inbox":
    case "ack": {
      // `ack --event` 确认协调者事件（契约 §93）；没有它是收件箱消息的确认。
      if (verb === "ack" && args.value("event") !== undefined) {
        return ackEventVerb(context, caller, args);
      }
      const body = await runMailbox(context, caller, verb, args);
      return raw(body, String(body.message ?? verb));
    }
    case "list":
      return list(context, caller);
    case "open-terminal":
      return openTerminal(context, caller, args);
    case "open-agent":
      return openAgent(context, caller, args);
    case "open-browser":
      return openBrowser(context, caller, args);
    case "sticky":
      return sticky(context, caller, args);
    case "link":
      return link(context, caller, args);
    case "rename":
      return rename(context, caller, args);
    case "color":
      return color(context, caller, args);
    case "interrupt":
      return interrupt(context, caller, args);
    case "close":
      return close(context, caller, args);
    case "send":
      wakeTarget(context, caller, args);
      return sendWithRefs(context, caller, args);
    case "outbox":
      return outbox(context, caller, args);
    case "cancel":
      return cancel(context, caller, args);
    case "team":
      return team(context, caller, args);
    case "workflow-propose":
      return workflowPropose(context, caller, args);
    case "workflow-verdict":
      return workflowVerdict(context, caller, args);
    case "workflow-run":
      return workflowRun(context, caller, args);
    case "wait":
      return wait(context, caller, args);
    case "report":
      return report(
        context,
        caller,
        args,
        await resolvePullFlag(context, caller, args, "pr"),
      );
    case "handback":
      return handback(context, caller, args);
    case "items":
      return items(
        context,
        caller,
        args,
        await resolvePullFlag(context, caller, args, "bind-pr"),
      );
    case "events":
      return events(context, caller, args);
    case "notify":
      return notify(context, caller, args);
    case "intake":
      return intake(context, caller, args);
    case "ask":
      return ask(context, caller, args);
    case "reply":
      return reply(context, caller, args);
    case "model":
      return model(context, caller, args);
    case "agents":
      return agents(context, caller, args);
    case "integrate":
      return integrate(context, caller, args);
    case "host-checkout":
      return hostCheckout(context, caller, args);
    default:
      throw Refusal.badRequest(`未知的画布动词 \`${verb}\`。`);
  }
}

/**
 * `send` 加引用编号（契约 §137）：入队前校验，给接收方写读取许可（投递时据此附指
 * 针）；整件事失败就撤回这一次新建的许可。
 */
async function sendWithRefs(
  context: CollabContext,
  caller: Caller,
  args: Args,
): Promise<Outcome> {
  const rawBody = args.text("body");
  let target: ReturnType<typeof resolveTarget>;
  try {
    target = resolveTarget(context, caller, args);
  } catch {
    return send(context, caller, args);
  }
  if (rawBody === undefined || args.flag("dry-run")) {
    return send(context, caller, args);
  }
  const now = nowSeconds(context);
  const checked = checkRefs(
    context.database,
    caller.node.id,
    rawBody,
    args.all("ref"),
    now,
  );
  const folded = args.with("body", withExtraRefs(rawBody, checked.extra));
  const created = grantRefs(
    context.database,
    checked.refs,
    target.id,
    caller.node.id,
    now,
  );
  try {
    return await send(context, caller, folded);
  } catch (error) {
    revokeRefs(context.database, created, target.id);
    throw error;
  }
}

/**
 * 投给一个休眠节点（Eco 模式，终端宿主设计 §7.2）：踢一下唤醒，**不等**它接回
 * 来，直接走 `send` 自己的整条门链。
 *
 * 不等：接回来要起 shell、等提示符、敲恢复行、等前台变成 CLI，秒级；而
 * `armadra-hook canvas` 整个请求只有 1.5 秒。等下去的结果是客户端先超时、报「可
 * 能已经生效」并以非零退出——发送方的 Agent 看到失败，消息却排上了、随后也投
 * 了出去（2026-09-26 端到端实测）。门链在目标 `sleeping` 期间把「没有会话 /
 * 前台不是 CLI」当成「还早」排队（`send.ts::attempt`），接回来之后唤醒方推一下
 * 出队泵。
 *
 * 放在 `send` 外面而不是里面：`send` 的门链不为唤醒多一条分支。目标解析不出
 * 来、演练，都交给 `send` 自己如实拒绝。接不回来的由唤醒方记日志、在节点上标
 * 失败；排着的那条由队列的 TTL 决定死期。
 */
function wakeTarget(context: CollabContext, caller: Caller, args: Args): void {
  const wake = context.terminals?.wakeNode;
  if (wake === undefined || args.flag("dry-run")) return;
  let targetId: string;
  try {
    targetId = resolveTarget(context, caller, args).id;
  } catch {
    return;
  }
  void wake(targetId).catch(() => {
    // 没接回来：唤醒方已经记了日志、发了 `failed`。
  });
}

/**
 * `handoff-read` — the frozen bundle a peer approved for this session.
 *
 * The session binding is not optional and not a convenience: a bundle is
 * addressed to one session of one generation, and a receipt that could be
 * re-pointed at another session would stop being evidence.
 */
async function handoffRead(
  context: CollabContext,
  caller: Caller,
  args: Args,
): Promise<Outcome> {
  const id = args.text("id");
  if (id === undefined) {
    throw Refusal.badRequest("handoff-read requires --id");
  }
  const sessionId = args.text("sessionId");
  if (sessionId === undefined) {
    throw Refusal.forbidden("Current session binding is required");
  }
  const generation = args.count(["generation"]);
  if (generation === undefined || generation < 0) {
    throw Refusal.forbidden("Current generation binding is required");
  }
  const format = args.text("format") ?? "md";
  if (format !== "md" && format !== "json") {
    throw Refusal.badRequest("--format must be md or json");
  }
  const reader = context.handoffReader;
  if (reader === undefined) {
    throw new Refused(
      503,
      "internal_error",
      "交接域还没有装配好，无法读取交接材料。",
    );
  }
  const part = args.text("part");
  if (part !== undefined && part !== "brief" && part !== "transcript") {
    throw Refusal.badRequest("--part must be brief or transcript");
  }
  const cursor = args.count(["cursor"]);
  if (cursor !== undefined && cursor < 0) {
    throw Refusal.badRequest("--cursor must be a non-negative integer");
  }
  const limit = args.count(["limit"]);
  if (limit !== undefined && limit < 1) {
    throw Refusal.badRequest("--limit must be at least 1");
  }
  const options: HandoffReadOptions = {
    format,
    ...(part === undefined ? {} : { part }),
    ...(cursor === undefined ? {} : { cursor }),
    ...(limit === undefined ? {} : { limit }),
    ...(args.flag("raw") ? { raw: true } : {}),
  };
  try {
    const value = await reader(caller, id, sessionId, generation, options);
    return raw(
      value,
      part === "transcript"
        ? "Frozen source transcript"
        : "Frozen peer context",
    );
  } catch (error) {
    if (error instanceof CoreFailure && error.status === 501) {
      throw new Refused(error.status, error.code, error.message);
    }
    if (error instanceof RangeError) throw Refusal.badRequest(error.message);
    const message = error instanceof Error ? error.message : String(error);
    throw Refusal.forbidden(message);
  }
}
