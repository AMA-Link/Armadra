import { liveAgentSettings } from "../settings/custom-agents";
import { settingsDomain } from "../settings";
import {
  createControlDispatcher,
  setControlDispatcher,
} from "../collab/control";
import { DeliveryCleaner } from "../collab/delivery/cleanup";
import { runContextLink } from "../collab/context-link";
import { SendPump, programFreeHook } from "../collab/send-pump";
import { installCollaborationSkill } from "../collab/skill";
import {
  followupFromComment,
  followupsFromPrompt,
} from "../collab/router-followup";
import { setPromptSink } from "../collab/prompt-sink";
import { prepareAtStartup } from "../hook/install/integration";
import type { Caller } from "../collab/nodes";
import { Args } from "../collab/refusals";
import {
  type CollabContext,
  type TerminalBridge,
  collabContext,
} from "../collab/service";
import { eventStream } from "../events";
import type { CoreContext } from "../main";
import {
  authorizeMailboxAck,
  noteAcknowledged,
  readForCaller,
} from "../handoff/store";
import {
  ORPHAN_MINUTES,
  cancelStaleCardApprovals,
  pendingDir,
  sweepOrphans,
} from "./approvals";
import { GROK_CARD_PROTOCOL } from "./grok-answer";
import { prepareCodexModelCatalog } from "./canvas-launch";
import { armProbeSweep } from "./probe";

/** 装配之后多久预热 Codex 模型目录补全。 */
const CODEX_CATALOG_WARM_MS = 8_000;
import { installRoutes } from "./routes";
import { AmaCredentials, setAmaCredentials } from "./ama-credentials";
import { secretsFor } from "../secrets";
import { suggestDeps, suggestFor } from "../models/suggest";
import { installHookBridge } from "./hook-bridge";
import { installLaunchGate } from "./launch-gate";
import { clearHostLost } from "./host-presence";
import { applyHostStatus } from "./host-status";
import { invalidateTargetInstalls } from "./target-install";
import {
  AdapterInstaller,
  installAdapterInstallRoutes,
} from "./adapter-install";

/**
 * The agent domain's assembly point — agent status, approvals, collaboration,
 * handoff and the conversations index.
 *
 * Three things are published from here rather than registered as routes,
 * because the Hook surface (its own domain, its own credentials, its own body
 * limit) is what receives them from an agent CLI and this is what decides what
 * they may do:
 *
 *   * {@link import("../collab/control").ControlDispatcher} — the thirteen
 *     canvas verbs;
 *   * {@link contextLinkReader} — `context list | summary | transcript |
 *     terminal`.
 *
 * The terminal bridge is the other direction: this domain needs a PTY for
 * `interrupt`, `close`, the terminal read and the title suggestion, and it
 * gets one from R2 through {@link setTerminalBridge} rather than by importing
 * the manager. A build with no terminal domain still answers every route; the
 * verbs that need a pane refuse with a sentence instead of throwing.
 */

let assembled: CollabContext | undefined;

/**
 * 出队泵（设计 `agent-delivery.md` §4.6）。上下文现取，因为
 * `setTerminalBridge` 之后它整个是一个新对象。
 */
const pump = new SendPump(
  () => assembled,
  undefined,
  // 重启前排下的 `--unverified` 项不再沿用当时的自负其责（契约 §120）。
  Math.floor(Date.now() / 1000),
);

/** 待投队列的出队泵，供用例与装配点使用。 */
export function sendPump(): SendPump {
  return pump;
}

/** The collaboration context of the running core, for the Hook domain. */
export function collab(): CollabContext | undefined {
  return assembled;
}

/**
 * Runs one context-link verb. The Hook surface authenticates, then calls this.
 *
 * Prose in, prose out: the client prints the body verbatim, so a refusal is
 * one readable sentence and nothing else.
 */
export async function contextLinkReader(
  caller: Caller,
  verb: string,
  args: Readonly<Record<string, unknown>>,
): Promise<string> {
  const context = assembled;
  if (context === undefined) throw new Error("agent domain is not assembled");
  return runContextLink(context, caller, verb, new Args(args));
}

/**
 * Hands the terminal domain's PTY operations to the collaboration verbs.
 *
 * Called by R2 after it builds its manager. Kept mutable rather than required
 * at install time because the two domains are installed in sequence and this
 * one is installed first — the routes have to exist before a terminal does.
 */
let terminals: TerminalBridge | undefined;

export function setTerminalBridge(bridge: TerminalBridge | undefined): void {
  terminals = bridge;
  if (assembled !== undefined) {
    assembled = { ...assembled, terminals: bridge };
    setControlDispatcher(createControlDispatcher(assembled));
  }
}

export function install(context: CoreContext): CollabContext {
  // 上一个进程留下的 grok 终端卡审批（契约 §127）：槽与登记表随进程没了，记
  // `cancelled`，与 ACP 域启动时对它自己的审批做的一样。
  try {
    cancelStaleCardApprovals(
      {
        database: context.db.database,
        publish: (workspaceId, event) => {
          context.bus.emit("workspace.event", { workspaceId, event });
        },
      },
      GROK_CARD_PROTOCOL,
    );
  } catch (error) {
    context.log.warn("could not settle stale grok card approvals", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
  const collabState = collabContext({
    database: context.db.database,
    // Read through the settings store on every call rather than snapshotted:
    // a custom Agent whose `contextLink` the user just switched off must stop
    // being readable now, not at the next restart.
    settings: liveAgentSettings(
      () => settingsDomain()?.settings.snapshot() ?? {},
    ),
    publish: (workspaceId, event) => {
      context.bus.emit("workspace.event", { workspaceId, event });
    },
    // `close` is the only verb that needs an audience count, and it needs the
    // real one: a dialog nobody can see is a two-minute wait for nothing.
    audience: (workspaceId) => eventStream()?.subscriberCount(workspaceId) ?? 0,
    terminals,
    dataDir: context.dataDir,
    // `post` 往一个空闲节点的收件箱里放了一条：那个节点不会因此报任何状态，
    // 所以唤醒要么现在发生，要么等到它下一次跑完一轮——而那正是它最不需要被
    // 提醒的时刻（§5）。
    nudge: (nodeId) => {
      pump.noteQueued(nodeId);
    },
    // 模型建议（契约 §135）：每次问的时候才读设置与终端桥，两者都可能在装配之后变。
    suggest: (nodeId) =>
      suggestFor(
        context.db.database,
        nodeId,
        suggestDeps(
          liveAgentSettings(() => settingsDomain()?.settings.snapshot() ?? {}),
          (id) => terminals?.acpModels?.(id),
        ),
      ),
  });
  const withHandoff: CollabContext = {
    ...collabState,
    handoff: {
      authorizeMailboxAck: (caller, handoffId, sessionId, generation) =>
        authorizeMailboxAck(
          withHandoff,
          caller,
          handoffId,
          sessionId,
          generation,
        ),
      noteAcknowledged: (mailboxId) => noteAcknowledged(withHandoff, mailboxId),
    },
    handoffReader: (caller, handoffId, sessionId, generation, options) =>
      readForCaller(
        withHandoff,
        caller,
        handoffId,
        sessionId,
        generation,
        options,
      ),
  };
  assembled = withHandoff;
  setControlDispatcher(createControlDispatcher(withHandoff));
  // ama 的模型密钥（协调 Agent §7、契约 §12.4）：只存在密钥后端；画布启动器
  // `run/ama` 凭节点 token 经 hook 通道兑换、只设给 ama 进程。读后端是异步的
  // （钥匙串是个进程），装配时先在后台读一遍。
  const amaKeys = new AmaCredentials(secretsFor(context).backend);
  setAmaCredentials(amaKeys);
  installRoutes({
    server: context.server,
    collab: withHandoff,
    amaCredentials: amaKeys,
  });
  // ACP 适配器的安装（契约 §39.7）：任务在内存里，页面轮询。
  installAdapterInstallRoutes(
    context.server,
    new AdapterInstaller({ dataDir: context.dataDir }),
  );
  amaKeys.load().catch((error: unknown) => {
    context.log.warn("could not read ama's model keys", {
      error: error instanceof Error ? error.message : String(error),
    });
  });
  // The hook surface authenticates; these two families answer.
  installHookBridge(context.db.database, contextLinkReader);
  // The skill half of the install unit (docs/design/agent-integration.md §2).
  // The body describes *these* verbs, so this domain owns it; the hook domain
  // only knows where the file goes. Registered at assembly rather than
  // imported by the installer, so a build with no collaboration domain writes
  // no skill instead of writing one that promises verbs nobody answers.
  installCollaborationSkill();
  // 画布内注入（docs/design/canvas-only-integration.md）：升级后第一次启动时
  // 把旧的全局安装备份后清掉（只一次，结果记在数据目录里），再把六个 CLI 的
  // 注入产物写成当前版本。放在技能正文注册之后：产物里有技能与画布说明。
  try {
    const startup = prepareAtStartup({ dataDir: context.dataDir });
    const cleaned = Object.entries(startup.migration?.agents ?? {}).filter(
      ([, entry]) => entry.removed.length > 0 || entry.error !== undefined,
    );
    if (cleaned.length > 0) {
      context.log.info("旧的全局 CLI 集成已迁移为画布内注入", {
        agents: Object.fromEntries(cleaned),
      });
    }
    for (const failure of startup.failures) {
      context.log.warn("画布注入产物没有写成", failure);
    }
  } catch (error) {
    context.log.warn("画布注入的启动准备失败", {
      error: error instanceof Error ? error.message : String(error),
    });
  }

  // 启动闸门（契约 §52）：持有者报出第一条状态就放行下一个。
  installLaunchGate(context.bus);

  const programFree = programFreeHook(pump);
  // 出队挂在 `agent.status` 的发布点上，不轮询（§4.6）。同一条事件回答两个
  // 问题：谁的一轮结束了（扇出计数清零），以及谁空出来了（该出队了）。
  // 配对电脑的控制连接起落（契约 §153）：给它上面的节点标上或摘掉 `hostOffline`，
  // 推一帧让页面刷新；回来的那一刻叫醒这些节点的出队泵（排着的投递按序补投）。
  // 这些帧不是目标自己的上报，泵只当「空出来了」处理，不当「一轮结束 / 开始」。
  let presenceFrame = false;
  const hostPresence = (hostId: string, online: boolean): void => {
    const database = assembled?.database;
    if (database === undefined) return;
    try {
      applyHostStatus(database, hostId, online, {
        emit: (workspaceId, status) => {
          presenceFrame = true;
          try {
            context.bus.emit("workspace.event", {
              workspaceId,
              event: { type: "agent.status", status },
            });
          } finally {
            presenceFrame = false;
          }
        },
        free: (nodeId) => {
          pump.noteFree(nodeId);
        },
      });
    } catch (error) {
      context.log.warn("主机离线标记没有写成", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };
  context.bus.on("workspace.event", ({ event }) => {
    if (event.type === "host.status") {
      // 目标机的安装探测不跨在线 / 离线保留（契约 §155）。
      if (typeof event.hostId === "string") {
        invalidateTargetInstalls(event.hostId);
      }
      if (
        typeof event.hostId === "string" &&
        typeof event.online === "boolean"
      ) {
        hostPresence(event.hostId, event.online);
      }
      return;
    }
    if (event.type === "agent.status") {
      const status = event.status as { nodeId?: unknown; state?: unknown };
      const nodeId = typeof status.nodeId === "string" ? status.nodeId : "";
      const state = typeof status.state === "string" ? status.state : undefined;
      if (presenceFrame) return;
      if (state === "working") clearHostLost(nodeId);
      pump.noteStatus(nodeId, state);
      return;
    }
    // 人在画布上评论了一个成员节点：对它那件工作项的跟进，原话转给成员
    // （契约 §93.4）。评论路由只发 `board.comment`，这里读正文。
    if (event.type === "board.comment") {
      const comment = event.comment as {
        id?: unknown;
        anchorKind?: unknown;
        anchorId?: unknown;
      };
      if (
        event.action === "created" &&
        comment.anchorKind === "node" &&
        typeof comment.anchorId === "string" &&
        typeof comment.id === "string" &&
        typeof event.boardId === "string" &&
        assembled !== undefined
      ) {
        try {
          followupFromComment(
            assembled,
            event.boardId,
            comment.id,
            comment.anchorId,
          );
        } catch (error) {
          context.log.warn("评论跟进没有转出去", {
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
      return;
    }
    // 程序自报的 `blocked`（契约 §53、§120）是投递的否决项：它放开时（变成别的
    // 状态，或记录没了）也是一次「现在可以投了」，而目标那一侧可能什么 agent.status
    // 都不会再报。
    if (programFree(event)) return;
    // 租约放开也是一次「现在可以投了」。人抢占之后停手十秒，租约自己过期并广播
    // 一帧 `free`——而目标那一侧此时什么状态都不会再报（它本来就空闲着）。没有
    // 这一条，「停手十秒后自动投进去」就会等一个永远不来的状态事件。
    if (event.type !== "terminal.lease") return;
    const lease = event.lease as { state?: unknown };
    if (lease.state !== "free") return;
    if (typeof event.nodeId !== "string") return;
    pump.noteFree(event.nodeId);
  });
  // 人对协调者说的话里点名了工作项（`#<id>`）：原话直接转给成员（契约 §93.4）。
  setPromptSink((nodeId, text) => {
    if (assembled === undefined) return;
    try {
      followupsFromPrompt(assembled, nodeId, text);
    } catch (error) {
      context.log.warn("提示词跟进没有转出去", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });
  pump.start();
  // 交付产物（派发基线、缺省 worktree、汇合检出）的回收：任务结束时与定时清扫。
  const cleaner = new DeliveryCleaner({
    database: () => assembled?.database,
    log: (message, detail) => {
      context.log.info(message, detail);
    },
  });
  cleaner.start();
  context.onStop?.(() => cleaner.stop());

  // A client that was killed mid-wait leaves a pending request and its answer
  // behind, and they contain the tool call the agent wanted to make.
  const removed = sweepOrphans(
    pendingDir(withHandoff),
    ORPHAN_MINUTES * 60_000,
    Date.now(),
  );
  if (removed > 0) {
    context.log.info("cleared orphaned permission requests", { removed });
  }

  // CLI 版本探测（Agent 自动化设计 §1）。装配一步都不等它：武装一个 `unref` 的
  // 定时器，扫描在后台跑，`GET /api/agents` 读的永远是缓存。一次探不到只是少一
  // 条缓存——那一条本身就是「问过了，问不出来」，而那正是 §1 要的答案。
  armProbeSweep((error) => {
    context.log.warn("could not probe the agent CLIs", {
      error: error instanceof Error ? error.message : String(error),
    });
  });
  // Codex 模型目录补全（契约 §156）：开机后台预热，第一个 Codex 节点起来时文件
  // 多半已经在。同样是 `unref` 的定时器，不等、不抛；没有 codex 或设置关着就什么
  // 都不做。
  const warmCodexCatalog = setTimeout(() => {
    prepareCodexModelCatalog(context.dataDir);
  }, CODEX_CATALOG_WARM_MS);
  warmCodexCatalog.unref?.();
  return withHandoff;
}

export type { CollabContext } from "../collab/service";
