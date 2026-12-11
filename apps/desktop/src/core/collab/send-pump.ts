import { offlineNodes } from "../agent/host-presence";
import { baseAgent, startsSilently } from "../agent/registry";
import { noteChildDone } from "./child-done";
import { currentDriverStatus } from "../terminal/manager-status";
import { stateSourceIsReported } from "../agent/target-state";
import { attempt } from "./control/send";
import { loadNode, loadSession } from "./nodes";
import { writeReceipts, writeSubmitUnconfirmed } from "./receipts";
import { submitConfirms } from "./submit-confirm";
import { sendLimits } from "./send-limits";
import {
  byId,
  expireQueue,
  hasQueueRows,
  markHostOffline,
  pendingFor,
  targetsWithPending,
} from "./send-queue";
import { type CollabContext, nowDate, nowSeconds } from "./service";
import { type ProgramBlockTracker, programBlocks } from "./program-block";
import { sweepGrants } from "./refs";
import { RouterCards } from "./router-cards";
import { wakeInbox } from "./wake";

/**
 * 出队：目标进入 `idle` 的那一刻，把排在它前面的第一条投进去。
 *
 * **不轮询队列。** 触发是 `agent.status` 的发布点——同一条让节点头的状态点变
 * 绿的事件（§4.6 的出队那一行）。收件箱也是这个规矩：这个 core 里没有为了等
 * 一件可能不会发生的事而常驻的循环。
 *
 * 唯一的定时器是每 60 秒一次的过期清扫，它做的是相反的事：让一条**永远等不到**
 * idle 的排队项有一个明确的死亡时刻，而不是在表里躺到下一次重启。
 *
 * 那把定时器上挂着这条规矩的唯一例外（§4.3）：有一类 CLI 启动完成一条事件都不
 * 发（注册表的 `startsSilently`，今天只有 Codex），它的第一条 `idle` 按定义不
 * 会来，只听事件就是在等一件不会发生的事。所以清扫时顺带对**那一类目标**各试
 * 一次出队——收窄到「队里有东西 + 标了旗 + 从未上报过」，其余目标一个都不问。
 *
 * 一次只出一条。串行门在 `send-queue.claim` 那条 SQL 里，这里只是不主动去挤：
 * 投完一条之后目标立刻变 `busy`（它开了一轮），下一条自然等下一次 idle。多条
 * 排队项不该在一次空闲窗口里连着粘贴进去——那就是自动化 §5 早就写明的「多条
 * 计划不交错粘贴」。
 */

/** 过期清扫的间隔。与出队无关：出队是事件驱动的。 */
export const SWEEP_INTERVAL_MS = 60_000;

/**
 * 「启动不上报」目标的快探间隔。只在队里真有这类目标时才转，一轮探完没有
 * 候选就停：静默启动的判据要求会话满 4 秒、安静 3 秒，等 60 秒的清扫来放行
 * 是让人干瞪眼的那种慢。
 */
export const SILENT_PROBE_INTERVAL_MS = 2_000;

export class SendPump {
  private timer: NodeJS.Timeout | undefined;
  private probeTimer: NodeJS.Timeout | undefined;
  private readonly running = new Set<string>();
  /**
   * 出队进行中又收到的唤醒：那一次出队的门链可能在唤醒（租约放开、轮末）之前就判过
   * 了，结果是「租约被占」。不补一次的话，这条唤醒就丢了，排队项要等下一个状态事件。
   */
  private readonly again = new Set<string>();
  /** 协调者的批卡片（契约 §93）；退避到点时回到 {@link drain}。 */
  readonly cards = new RouterCards((nodeId) => {
    void this.drain(nodeId);
  });

  /**
   * 上下文现取。`setTerminalBridge` 之后协作上下文整个是一个新对象，取一次存
   * 下来就会一直对着那个没有终端桥的旧的（`schedule/dispatch.ts` 的同一条）。
   */
  constructor(
    private readonly context: () => CollabContext | undefined,
    private readonly onError: (error: unknown) => void = () => {},
    /**
     * 这个 core 起来的时刻（秒）。排队项里带 `--unverified` 的、比它早建的，是上一个
     * core 留下的：当时否决它们的依据（内存里的程序自报状态）已经随重启丢了，
     * 继续按「自负其责」投进去，可能正投在一张审批卡上。缺省不设这条规则（用例）。
     */
    private readonly startedAtSeconds?: number,
    private readonly blocks: ProgramBlockTracker = programBlocks,
  ) {}

  /**
   * 一条 `agent.status` 到了。
   *
   * 两件事：发起者那一侧记一笔（它报了非 `working` 就是它那一轮结束了，扇出
   * 计数清零，§7），目标那一侧看看要不要出队。同一条事件同时是这两件事的触发
   * 点，因为「谁的一轮结束了」和「谁空出来了」问的是同一行。
   */
  noteStatus(nodeId: string, state: string | undefined): void {
    if (nodeId === "") return;
    sendLimits().noteSourceState(nodeId, state);
    // 目标开始了新一轮：投递后的提交确认到了（契约 §131）；顺带看有没有到期的。
    if (state === "working") submitConfirms().confirm(nodeId);
    this.checkSubmits();
    // 下级做完一轮：往上级的队里塞一条回流，再推上级一下（Armadra#1062 S6）。
    const context = this.context();
    if (context !== undefined) {
      try {
        for (const mainId of noteChildDone(context, nodeId, state).queued) {
          this.noteQueued(mainId);
        }
      } catch (error) {
        this.onError(error);
      }
    }
    // 一轮结束：协调者卡片的退避清零，马上再试（契约 §93.2）。
    if (state !== undefined && state !== "working") this.cards.reset(nodeId);
    // 这条事件若是一个刚接回来的 CLI 的开场，这一代往往还不够老，试一次会排
    // 回去；此后不会再有事件，快探得接着转，否则要等一分钟一次的清扫。
    void this.drain(nodeId).then(() => this.probeIfSilent(nodeId));
  }

  /**
   * 投递后期限内没等到新一轮的，给发送方写 `SUBMIT_UNCONFIRMED` 回执（契约
   * §131）。三处调：状态事件、清扫、待确认表自己的定时器。返回写了几条。
   */
  checkSubmits(): number {
    const context = this.context();
    if (context === undefined) return 0;
    const due = submitConfirms().takeDue(nowDate(context).getTime());
    for (const item of due) {
      writeSubmitUnconfirmed(context, item, nowSeconds(context));
    }
    return due.length;
  }

  /** 还有东西排着、而下一次空闲不会以事件到来的目标：把快探转起来。 */
  private probeIfSilent(nodeId: string): void {
    const context = this.context();
    if (context === undefined) return;
    try {
      if (
        this.silentStarter(context, nodeId) &&
        pendingFor(context.database, nodeId, nowSeconds(context)).some(
          (item) => item.state === "queued",
        )
      ) {
        this.armProbe();
      }
    } catch (error) {
      this.onError(error);
    }
  }

  /**
   * 目标的驱动租约放开了。
   *
   * 与 {@link noteStatus} 分开的原因只有一个：人抢占之后停手十秒，租约自己过期
   * 而**目标那一侧什么都不会报**——它本来就空闲着，没有新的一轮，也就没有新的
   * `agent.status`。只听状态事件的话，「停手十秒后自动投进去」会等一个永远不来
   * 的事件。
   */
  noteFree(nodeId: string): void {
    if (nodeId === "") return;
    void this.drain(nodeId);
  }

  /**
   * 有人往这个目标的队里放了一条（`send` 排队、`open-agent --task`、`post`
   * 的唤醒）。先照常试一次出队；若目标是「启动不上报」的那一类，再把快探
   * 转起来——它的第一条空闲不会以事件的形式到来。
   */
  noteQueued(nodeId: string): void {
    if (nodeId === "") return;
    void this.drain(nodeId);
    const context = this.context();
    if (context !== undefined && this.silentStarter(context, nodeId)) {
      this.armProbe();
    }
  }

  /**
   * 把这个目标队伍里最前面那条投出去，如果它现在真的空闲的话。
   *
   * 状态判断不在这里：`attempt` 会重跑整条门链，而在这里先猜一次只会得到第二
   * 个答案。这里只保证同一个目标不会有两次并发的出队。
   */
  async drain(targetNodeId: string): Promise<void> {
    if (this.running.has(targetNodeId)) {
      this.again.add(targetNodeId);
      return;
    }
    const context = this.context();
    if (context === undefined) return;
    // 唤醒在出队**之前**（§5 第 1 条）：它塞的是同一条队列里的一条普通排队
    // 项，所以「有没有未读」这个问题和「队伍里有没有人」是同一次回答。
    try {
      wakeInbox(context, targetNodeId);
    } catch (error) {
      this.onError(error);
    }
    const now = nowSeconds(context);
    const queued = pendingFor(context.database, targetNodeId, now);
    const next = queued.find((item) => item.state === "queued");
    if (next === undefined && queued.length > 0) return;
    this.running.add(targetNodeId);
    const tried = next?.id;
    try {
      // 队里没有别的：协调者的批卡片（契约 §93）。排在收件箱唤醒与排队项之后，
      // 同一个空闲窗口里只投一样。
      if (next === undefined) {
        await this.cards.deliver(context, targetNodeId);
        return;
      }
      // 重启前排下的 `--unverified` 项不再带回：当时否决它们的依据（内存里的程序自报
      // 状态）已随重启丢了。没有状态通道的目标会在门链里自己以
      // `TARGET_STATE_UNVERIFIED` 结束（回执由下面的 catch 写），有状态通道的目标
      // 照常投递——它们本来就不靠 `--unverified`。
      const beforeRestart =
        this.startedAtSeconds !== undefined &&
        next.createdAt < this.startedAtSeconds;
      // 排队项只带 `--unverified`：`--no-queue` 是一次性的，一条已经排进去的投递
      // 按定义就是愿意等的那种。`--interrupt` 同理——打断是投的那一刻的决定，不是
      // 五分钟后替调用者再做一次。`--unverified` 是对「这个目标没有状态通道」的
      // 自负其责，排队前后是同一个目标，所以要带回来（#1026）。
      await attempt(context, next, {
        queue: true,
        dequeued: true,
        ...(next.unverified === true && !beforeRestart
          ? { unverified: true }
          : {}),
      });
    } catch (error) {
      // 出队时被门链拒绝不是这个泵的失败：那一条已经在 `attempt` 里被落了
      // 状态与理由（`settled_by = 'gate'`）。发起者此刻没有在等回执，所以当场
      // 往它的收件箱写一条，不等一分钟后的清扫（`cli-collaboration.md` §4）。
      writeReceipts(context, nowSeconds(context));
      this.onError(error);
    } finally {
      this.running.delete(targetNodeId);
      // 只在这次试的那一条没投出去（仍是 `queued`）时补：投出去了，目标马上变忙，
      // 再试一条只会在同一个空闲窗口里连着粘贴。
      if (
        this.again.delete(targetNodeId) &&
        tried !== undefined &&
        byId(context.database, tried)?.state === "queued"
      ) {
        void this.drain(targetNodeId);
      }
    }
  }

  /**
   * 核对 tracker 里登记的节点是不是真的还被程序自报的 `blocked` 拦着。
   *
   * 两种情况靠事件接不住，只能在清扫里补：节流窗里 idle → blocked → idle、摘要
   * 相同所以一个帧都不发，登记过的否决没有任何帧来解除；节点之后再也不发
   * `terminal.program`（终端退出、节点删除）时，登记会一直留着。不再被拦的就放掉，
   * 并叫醒一次出队泵。
   */
  private releaseProgramBlocks(context: CollabContext): void {
    for (const nodeId of this.blocks.nodes()) {
      const sessionId = loadSession(context.database, nodeId)?.sessionId;
      const blocked =
        sessionId !== undefined &&
        context.terminals?.programStatus?.(sessionId)?.state === "blocked";
      if (blocked) continue;
      this.blocks.release(nodeId);
      void this.drain(nodeId);
    }
  }

  /** 过期清扫。返回这一遍标掉了几条。 */
  sweep(): number {
    const context = this.context();
    if (context === undefined) return 0;
    try {
      let expired = 0;
      if (hasQueueRows(context.database)) {
        // 清扫的同时捎带一次首投探测：这把定时器已经在转了，而那类目标需要的正好
        // 是「隔一会儿再看一眼」。不等它的结果——清扫的返回值说的是过期，不是投递。
        void this.probeSilentStarters();
        const now = nowSeconds(context);
        // 够不着的目标：过期回执要说原因是离线，不是当初排队时的忙。
        for (const nodeId of offlineNodes()) {
          markHostOffline(context.database, nodeId);
        }
        // 标完过期、删之前写回执：删的时候只删回执已经写过的（§4）。
        expired = expireQueue(context.database, now, () =>
          writeReceipts(context, now),
        );
      }
      sweepGrants(context.database, nowSeconds(context));
      for (const id of this.cards.due(context)) void this.drain(id);
      this.releaseProgramBlocks(context);
      this.checkSubmits();
      return expired;
    } catch (error) {
      this.onError(error);
      return 0;
    }
  }

  /**
   * 「启动时不上报」的那些目标，各试一次出队。返回试了几个。
   *
   * 这是这条路唯一的触发源，理由是它**没有别的触发源可用**：泵听的是
   * `agent.status`，而 Codex 这类 CLI 在人提交第一条输入之前一条状态都不发
   * （§4.3）。只听事件的话，`open-agent --task` 的第一条任务会一直排到 TTL 过
   * 期——用户实测到的正是这个。
   *
   * 三条一起收窄，轮询没有扩大到所有目标：队里真有东西、目标是这类 CLI、而且
   * 它**从未上报过**。报过一条的节点此后由事件驱动，与从前一模一样。
   */
  async probeSilentStarters(): Promise<number> {
    const context = this.context();
    if (context === undefined) return 0;
    let targets: string[];
    try {
      targets = targetsWithPending(
        context.database,
        nowSeconds(context),
      ).filter((nodeId) => this.silentStarter(context, nodeId));
    } catch (error) {
      this.onError(error);
      return 0;
    }
    // 还有候选就再探一轮；没有了就让它停，下一次入队再转起来。
    if (targets.length > 0) this.armProbe();
    for (const nodeId of targets) {
      await this.drain(nodeId);
    }
    return targets.length;
  }

  private armProbe(): void {
    if (this.probeTimer !== undefined) return;
    this.probeTimer = setTimeout(() => {
      this.probeTimer = undefined;
      void this.probeSilentStarters();
    }, SILENT_PROBE_INTERVAL_MS);
    this.probeTimer.unref?.();
  }

  /**
   * 这个目标的第一次空闲会不会以事件的形式到来。两种不会：
   *
   *   * 标了 `startsSilently`、且从未上报过（Codex）；
   *   * 只报过一条开场、还没开过一轮（Claude：`SessionStart` 把状态清空，下一
   *     条事件要等人提交输入）。`restored` 的行不算——它等的是新进程的上报。
   *
   * 另有一种不看 CLI、看队头：最前面那条是因为画面停在对话框上退回来的
   * （`TARGET_NOT_AT_PROMPT`，§4.3「画面门」）。人在终端里答掉那个对话框不会
   * 产生任何上报——Hook 早就报过空闲了——所以同样得靠快探再看一眼画面。
   */
  private silentStarter(context: CollabContext, nodeId: string): boolean {
    const node = loadNode(context.database, nodeId);
    if (node?.agentId == null) return false;
    const head = pendingFor(context.database, nodeId, nowSeconds(context)).find(
      (item) => item.state === "queued",
    );
    if (head?.lastReason === "TARGET_NOT_AT_PROMPT") return true;
    // 与门链同一口径：只看当前驱动写下的行。Codex 从 ACP 切到终端之后，库里那条
    // `acp` 行不是它的终端报的，按「已上报过」处理就不会再有人去探它。
    const status = currentDriverStatus(context.database, nodeId);
    if (
      status !== undefined &&
      stateSourceIsReported(status.stateSource) &&
      (status.state === undefined || status.state === "") &&
      status.sessionPhase === "start" &&
      !status.restored
    ) {
      return loadSession(context.database, nodeId) !== undefined;
    }
    if (!startsSilently(baseAgent(context.settings, node.agentId)))
      return false;
    return !stateSourceIsReported(status?.stateSource);
  }

  /** 武装那个 `unref` 的定时器。装配一步都不等它。 */
  start(): void {
    submitConfirms().bind(() => this.checkSubmits());
    if (this.timer !== undefined) return;
    this.timer = setInterval(() => {
      this.sweep();
    }, SWEEP_INTERVAL_MS);
    this.timer.unref?.();
  }

  stop(): void {
    submitConfirms().bind(undefined);
    this.cards.stop();
    if (this.probeTimer !== undefined) {
      clearTimeout(this.probeTimer);
      this.probeTimer = undefined;
    }
    if (this.timer === undefined) return;
    clearInterval(this.timer);
    this.timer = undefined;
  }
}

/**
 * `agent/index.ts` 挂在事件总线上的那一个处理函数：`terminal.program` 里放开了
 * `blocked` 的节点，叫醒出队泵（`pump.noteFree`）。答「这条事件是不是它的」，
 * 好让调用方在是的时候不再往下走。
 */
export function programFreeHook(
  pump: { noteFree(nodeId: string): void },
  tracker: ProgramBlockTracker = programBlocks,
): (event: {
  readonly type: string;
  readonly nodeId?: unknown;
  readonly status?: unknown;
}) => boolean {
  return (event) => {
    if (event.type !== "terminal.program") return false;
    const freed = tracker.observe(event);
    if (freed !== undefined) pump.noteFree(freed);
    return true;
  };
}
