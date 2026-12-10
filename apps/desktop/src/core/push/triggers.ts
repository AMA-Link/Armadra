import { agentHumanNeed, type HumanNeed } from "@armadra/shared";

import type { PushKind, PushPayload } from "./types";

/**
 * 触发规则：哪条工作空间事件变成一条通知、发给谁（补全架构 §10、§8.1）。
 *
 * 推送只是事件总线的又一个订阅者。规则只读事件里的**标识与状态**（节点 id、
 * 状态名、结果码），从不读请求正文、终端输出、消息文本——`agent.status` 帧上
 * 挂着的 `lastMessage` 就是一句终端里的话，这里一个字都不碰。标题是工作空间名，
 * 正文是按种类写死的一句话，深链指向节点。
 *
 * 发给谁：对这个工作空间有 `canvas:read` 的 principal 名下的设备（调用方判），
 * 评论提及再收窄到被提及的人。
 */

/** 一条事件帧：`type` 与它自己的字段并排（`bus.ts` 的 WorkspaceEvent）。 */
export type EventFrame = { readonly type: string } & Readonly<
  Record<string, unknown>
>;

/** 规则的产物：还没有渲染成某种语言的那一半。 */
export interface Draft {
  readonly kind: PushKind;
  readonly workspaceId: string;
  readonly nodeId?: string;
  /** 用在正文里的 Agent 名（注册表里的名字，不是用户写的任何东西）。 */
  readonly agentId?: string;
  readonly tag: string;
  /**
   * 同一种类里换一句正文（契约 §27.3）：调度的「失败」「要人处理」与「到点」
   * 同属 `schedule`，设备偏好按种类开关，正文按这个分。
   */
  readonly variant?:
    | "failed"
    | "attention"
    | "idleWaiting"
    | "needsHuman"
    | "needsHumanLimit"
    | "allWaiting"
    | "quota"
    | "rateLimited"
    | "auth";
  /** 只发给这些 principal（评论提及）；不给就是全部有权限的人。 */
  readonly principals?: readonly string[];
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

function record(value: unknown): Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/** 投递的这些结果算「没送到」，值得叫人。 */
const DELIVERY_FAILURES = new Set([
  "refused",
  "failed",
  "expired",
  // 回执里的 cancelled 只来自目标侧拒收或出队门链（`collab/receipts.ts`），
  // 发送方自己取消不写回执。
  "cancelled",
]);

/** 终端卡答复没有被看到生效的几种核对结果（`confirmed` 不在其中）。 */
const CARD_UNCONFIRMED: ReadonlySet<string> = new Set([
  "unconfirmed",
  "mismatch",
  "ambiguous",
  "not_sent",
]);

type StallKind = "stalled" | "idleWaiting" | "needsHuman" | "allWaiting";
const STALL_VARIANTS: ReadonlySet<string> = new Set([
  "stalled",
  "idleWaiting",
  "needsHuman",
  "allWaiting",
]);

/** 限流原因 → 正文变体。 */
const LIMIT_VARIANTS: Readonly<
  Record<string, "quota" | "rateLimited" | "auth" | undefined>
> = { quota: "quota", rate_limited: "rateLimited", auth: "auth" };

/** 状态帧上的「需要人处理」→ 通知种类；审批不在其中（见 `agent.approval`）。 */
const AGENT_NEED_KIND: Readonly<Record<string, PushKind | undefined>> = {
  input: "agentWaiting",
  error: "agentError",
};

/**
 * 有状态的那一半：`agent.status` 每次上报都广播整行，要的是**进入**某种
 * 「需要人处理」的那一下，不是之后每一帧。记住每个节点上一次的分类就够了。
 * `agentDone` 已退役（完成不叫人，契约 §81）；种类和正文留着，只为已存的
 * 设备偏好与旧客户端仍认得它。
 */
export class TriggerRules {
  private readonly lastNeed = new Map<string, HumanNeed | null>();
  /** 看门狗上一次在这个节点上的判定（契约 §91）；只在**进入**时推。 */
  private readonly lastStalled = new Map<string, string | null>();
  /** 终端退出的时刻（毫秒）；此后没有活的上报，节点就当进程已死（S8）。 */
  private readonly exitedAt = new Map<string, number>();

  draft(workspaceId: string, event: EventFrame): Draft | undefined {
    switch (event.type) {
      case "agent.approval": {
        const request = record(event.request);
        // 答复复用同一种事件（`request.resolved`）：那是答案，不是新的问题。
        // 只有终端卡答复后没有被看到生效（契约 §143）才叫人去终端看一眼。
        if (request.resolved === true) {
          const delivery = str(request.delivery);
          const answered = str(event.nodeId);
          const answeredId = str(event.pendingId);
          if (
            delivery === undefined ||
            !CARD_UNCONFIRMED.has(delivery) ||
            answered === undefined ||
            answeredId === undefined
          ) {
            return undefined;
          }
          return {
            kind: "cardUnconfirmed",
            workspaceId,
            nodeId: answered,
            tag: `cardUnconfirmed:${answeredId}`,
          };
        }
        const nodeId = str(event.nodeId);
        const pendingId = str(event.pendingId);
        if (nodeId === undefined || pendingId === undefined) return undefined;
        return {
          kind: "approval",
          workspaceId,
          nodeId,
          tag: `approval:${pendingId}`,
        };
      }
      case "terminal.exit": {
        // 进程没了就没有人能回答它：记下来，之后的状态帧带上 `alive`。
        const nodeId = str(event.nodeId);
        if (nodeId !== undefined) {
          this.exitedAt.set(nodeId, Date.now());
          this.lastNeed.set(nodeId, null);
        }
        return undefined;
      }
      case "agent.status": {
        const status = record(event.status);
        const nodeId = str(status.nodeId);
        if (nodeId === undefined) return undefined;
        const alive = this.alive(nodeId, status);
        // 「要不要叫人」只有一份定义（共享层的 `agentHumanNeed`，契约 §81）：
        // 完成、空闲、运行中都不推；审批由 `agent.approval` 事件推（带
        // `pendingId` 做折叠键），这里只记下它，免得状态帧再推一遍。
        const need = agentHumanNeed({
          state: str(status.state),
          pendingId: str(status.pendingId),
          blockReason: str(status.blockReason),
          errored: status.errored === true,
          unread: status.unread === true,
          alive,
        });
        const previous = this.lastNeed.get(nodeId) ?? null;
        this.lastNeed.set(nodeId, need);
        // 看门狗的判定随状态帧来（契约 §91）：同一个判定只在进入时推一次，
        // 帧上的标记消失（节点有了新进展）后再进入才会再推。只读判定的枚举值，
        // 不读帧上的其它文本。
        const stalled = STALL_VARIANTS.has(str(status.stalled) ?? "")
          ? (str(status.stalled) as StallKind)
          : null;
        const previousStalled = this.lastStalled.get(nodeId) ?? null;
        this.lastStalled.set(nodeId, stalled);
        if (stalled !== null && stalled !== previousStalled) {
          return {
            kind: "stalled",
            workspaceId,
            nodeId,
            agentId: str(status.agentId),
            ...(stalled === "stalled"
              ? {}
              : {
                  variant:
                    stalled === "needsHuman" &&
                    str(status.blockReason) !== undefined
                      ? "needsHumanLimit"
                      : stalled,
                }),
            tag: `stalled:${nodeId}`,
          };
        }
        // 重启后恢复出来的行不是一次新的请求。
        if (status.restored === true || previous === need) return undefined;
        const kind = AGENT_NEED_KIND[need ?? ""];
        if (kind === undefined) return undefined;
        const limit = LIMIT_VARIANTS[str(status.blockReason) ?? ""];
        return {
          kind,
          workspaceId,
          nodeId,
          agentId: str(status.agentId),
          // 额度 / 限流 / 未登录的 `blocked` 按原因写死一句（契约 §134），不读原文。
          ...(limit === undefined || need !== "error"
            ? {}
            : { variant: limit }),
          tag: `status:${nodeId}`,
        };
      }
      case "agent.delivery": {
        const outcome = str(event.outcome) ?? "";
        if (!DELIVERY_FAILURES.has(outcome)) return undefined;
        const nodeId = str(event.sourceNodeId);
        return {
          kind: "deliveryFailed",
          workspaceId,
          ...(nodeId === undefined ? {} : { nodeId }),
          tag: `delivery:${str(event.traceId) ?? nodeId ?? ""}`,
        };
      }
      case "resources.threshold": {
        // 只读标识与指标名；`value` / `threshold` 是数字，但正文不写它们——
        // 锁屏上一句「超过了阈值」够叫人回来看，数字在面板里。
        const nodeId = str(event.nodeId);
        const sessionId = str(event.sessionId);
        return {
          kind: "resources",
          workspaceId,
          ...(nodeId === undefined ? {} : { nodeId }),
          tag: `resources:${str(event.metric) ?? ""}:${nodeId ?? sessionId ?? ""}`,
        };
      }
      case "board.comment": {
        const comment = record(event.comment);
        const mentions = (
          Array.isArray(event.mentions) ? event.mentions : comment.mentions
        ) as unknown;
        // 只有提及才叫人：一块热闹的板上每条评论都推一遍，等于没有推送。
        if (!Array.isArray(mentions)) return undefined;
        const principals = mentions.filter(
          (item): item is string => typeof item === "string" && item !== "",
        );
        if (principals.length === 0) return undefined;
        const nodeId =
          str(comment.anchorKind) === "node"
            ? str(comment.anchorId)
            : undefined;
        return {
          kind: "comment",
          workspaceId,
          ...(nodeId === undefined ? {} : { nodeId }),
          tag: `comment:${str(comment.id) ?? str(event.commentId) ?? ""}`,
          principals,
        };
      }
      case "workflow.gate": {
        // 只有「开始等人」叫人：答复与取消是结果，不是新的问题。
        if (str(event.state) !== "waiting") return undefined;
        const nodeId = str(event.nodeId);
        return {
          kind: "workflowGate",
          workspaceId,
          ...(nodeId === undefined ? {} : { nodeId }),
          tag: `gate:${str(event.runId) ?? ""}:${str(event.stepId) ?? ""}`,
        };
      }
      case "workflow.reply": {
        // 协调者经 `canvas notify` 对人说话（契约 §101）：交付结果与需要决定叫人，
        // 正文是写死的一句。`answer` 是对人刚说的话的回应，人就在画布前，不推。
        // 帧里没有 `--text`，这里也不读任何文字。
        const purpose = str(event.purpose);
        if (purpose !== "result" && purpose !== "attention") return undefined;
        const nodeId = str(event.nodeId);
        return {
          kind: purpose,
          workspaceId,
          ...(nodeId === undefined ? {} : { nodeId }),
          tag: `${purpose}:${str(event.taskId) ?? str(event.replyId) ?? ""}`,
        };
      }
      case "schedule.fired":
      case "schedule.failed":
      case "schedule.attention": {
        // 调度三时刻（契约 §27.3）：同一个计划的新通知替换旧的——到点之后的
        // 失败顶掉「到点了」，不在锁屏上堆两条。
        const nodeId = str(event.nodeId);
        const planId = str(event.planId);
        if (planId === undefined) return undefined;
        return {
          kind: "schedule",
          workspaceId,
          ...(nodeId === undefined ? {} : { nodeId }),
          ...(event.type === "schedule.failed"
            ? { variant: "failed" as const }
            : event.type === "schedule.attention"
              ? { variant: "attention" as const }
              : {}),
          tag: `schedule:${planId}`,
        };
      }
      default:
        return undefined;
    }
  }

  /**
   * 这条状态帧是不是来自一个活的进程。退出之后没有再来过上报的节点按已死算；
   * 新一轮会话开始（`sessionPhase = start`）或上报时间晚于退出，说明重新起来了。
   * 页面、铃铛与推送共用 `agentHumanNeed` 的 `alive` 口径（共享层 `isProcessGone`）。
   */
  private alive(
    nodeId: string,
    status: Readonly<Record<string, unknown>>,
  ): boolean {
    const exited = this.exitedAt.get(nodeId);
    if (exited === undefined) return true;
    const reported = Date.parse(str(status.lastEventAt) ?? "");
    const revived =
      str(status.sessionPhase) === "start" ||
      (!Number.isNaN(reported) && reported > exited);
    if (revived) this.exitedAt.delete(nodeId);
    return revived;
  }

  /** 节点删了、工作空间没了：状态记录跟着丢，不让这张表只长不缩。 */
  forget(nodeId: string): void {
    this.lastNeed.delete(nodeId);
    this.lastStalled.delete(nodeId);
    this.exitedAt.delete(nodeId);
  }
}

/* ---------------------------------- 文案 ---------------------------------- */

type Locale = "zh-CN" | "en";

type BodyKey =
  | PushKind
  | "scheduleFailed"
  | "scheduleAttention"
  | "stalledIdleWaiting"
  | "stalledNeedsHuman"
  | "stalledNeedsHumanLimit"
  | "stalledAllWaiting"
  | "agentQuota"
  | "agentRateLimited"
  | "agentAuth";

const BODIES: Record<Locale, Record<BodyKey, string>> = {
  "zh-CN": {
    approval: "{agent} 等待审批",
    agentDone: "{agent} 已完成",
    agentWaiting: "{agent} 在等你回答",
    stalled: "{agent} 很久没有进展",
    stalledIdleWaiting: "{agent} 已空闲，任务还没有结论",
    stalledNeedsHuman: "{agent} 等你处理已经很久",
    stalledNeedsHumanLimit: "{agent} 的额度问题等你处理已经很久",
    stalledAllWaiting: "{agent} 的成员都在等你，任务没有在动",
    agentQuota: "{agent} 额度用尽了",
    agentRateLimited: "{agent} 被限流了",
    agentAuth: "{agent} 需要重新登录",
    agentError: "{agent} 出错了",
    deliveryFailed: "有一条投递没有送达",
    schedule: "定时任务到点了",
    scheduleFailed: "定时任务没有跑成",
    scheduleAttention: "定时任务需要处理",
    resources: "资源用量超过了阈值",
    comment: "有人在评论里提到了你",
    workflowGate: "工作流在等待确认",
    result: "有一项等你验收",
    attention: "有一项要你决定",
    cardUnconfirmed: "终端卡的答复没有确认，请去终端看一眼",
    deviceEndorsed: "有设备经背书获得了信任",
    test: "推送已连通",
  },
  en: {
    approval: "{agent} is waiting for approval",
    agentDone: "{agent} finished",
    agentWaiting: "{agent} is waiting for your answer",
    stalled: "{agent} has made no progress for a while",
    stalledIdleWaiting: "{agent} is idle and its task has no conclusion",
    stalledNeedsHuman: "{agent} has been waiting for you for a while",
    stalledNeedsHumanLimit:
      "{agent} has had a quota problem waiting for you for a while",
    stalledAllWaiting: "All of {agent}'s members are waiting for you",
    agentQuota: "{agent} ran out of quota",
    agentRateLimited: "{agent} was rate limited",
    agentAuth: "{agent} needs to sign in again",
    agentError: "{agent} hit an error",
    deliveryFailed: "A delivery was not accepted",
    schedule: "A scheduled task is due",
    scheduleFailed: "A scheduled task failed",
    scheduleAttention: "A scheduled task needs attention",
    resources: "A resource threshold was crossed",
    comment: "You were mentioned in a comment",
    workflowGate: "A workflow is waiting at a gate",
    result: "An item is waiting for your review",
    attention: "An item needs your decision",
    cardUnconfirmed:
      "A terminal card answer was not confirmed; check the terminal",
    deviceEndorsed: "A device was approved by endorsement",
    test: "Push notifications are working",
  },
};

/**
 * 通知的深链（契约 §19.4）：`armadra://w/<工作空间>[/n/<节点>][?s=<源>]`。
 *
 * `s` 是签发这条通知的 core 的源标识（`hostId`，手机连接表与中继目录里同一个
 * 键）：手机连着别的主机时点开，据此切到对应的连接。它只在载荷里——载荷经
 * Web Push / 中继 / 直连都是端到端加密的——不进日志。
 */
export function deepLink(
  workspaceId: string,
  nodeId?: string,
  sourceId?: string,
): string {
  // 与画布无关的通知（测试）只打开 App。
  if (workspaceId === "") return "armadra://";
  const base = `armadra://w/${encodeURIComponent(workspaceId)}`;
  const path =
    nodeId === undefined ? base : `${base}/n/${encodeURIComponent(nodeId)}`;
  return sourceId === undefined || sourceId === ""
    ? path
    : `${path}?s=${encodeURIComponent(sourceId)}`;
}

function clip(text: string, max: number): string {
  const chars = [...text];
  return chars.length <= max ? text : `${chars.slice(0, max - 1).join("")}…`;
}

/** 按设备的语言渲染。没说语言的设备按中文（页面的缺省语言）。 */
export function render(
  draft: Draft,
  locale: string,
  names: {
    readonly workspace: string;
    /** Agent 的显示名：draft 带了 agentId 就用它，没带就按节点去查。 */
    readonly agent: (draft: Draft) => string;
    /** 本机的源标识（`hostId`），进深链的 `s`；省略不带。 */
    readonly source?: string;
  },
): PushPayload {
  const language: Locale = locale === "en" ? "en" : "zh-CN";
  const key: BodyKey =
    draft.kind === "schedule" && draft.variant === "failed"
      ? "scheduleFailed"
      : draft.kind === "schedule" && draft.variant === "attention"
        ? "scheduleAttention"
        : draft.kind === "stalled" && draft.variant === "idleWaiting"
          ? "stalledIdleWaiting"
          : draft.kind === "stalled" && draft.variant === "needsHuman"
            ? "stalledNeedsHuman"
            : draft.kind === "stalled" && draft.variant === "allWaiting"
              ? "stalledAllWaiting"
              : draft.kind === "stalled" && draft.variant === "needsHumanLimit"
                ? "stalledNeedsHumanLimit"
                : draft.kind === "agentError" && draft.variant === "quota"
                  ? "agentQuota"
                  : draft.kind === "agentError" &&
                      draft.variant === "rateLimited"
                    ? "agentRateLimited"
                    : draft.kind === "agentError" && draft.variant === "auth"
                      ? "agentAuth"
                      : draft.kind;
  const body = BODIES[language][key].replace("{agent}", names.agent(draft));
  return {
    v: 1,
    kind: draft.kind,
    title: clip(names.workspace || "Armadra", 64),
    body: clip(body, 120),
    url: deepLink(draft.workspaceId, draft.nodeId, names.source),
    tag: clip(draft.tag, 128),
  };
}
