import { z } from "zod";
import {
  type AgentDriver,
  type BuiltinAgentId,
  TERMINAL_BACKEND_CHOICES,
  answerSshPromptRequestSchema,
  customAgentSchema,
  executionHostPackageSchema,
  executionHostRefusalSchema,
  executionHostSchema,
  executionHostValidationSchema,
  importExecutionHostsRequestSchema,
  localSettingsSchema,
  powerPolicySchema,
  remoteWorkerProbeSchema,
  sshHostKeyScanSchema,
  sshHostSchema,
  sshPromptListSchema,
  sshTestResultSchema,
  switchExecutionHostRequestSchema,
  trustSshHostKeyRequestSchema,
  workspaceSchema,
  type CustomAgent,
  type JsonValue,
  type ExecutionHostRefusal,
  type ImportExecutionHostsRequest,
  type PowerPolicy,
  type SshHost,
  type SwitchExecutionHostRequest,
} from "@armadra/shared";
import {
  RuntimeRequestError,
  json,
  noContentSchema,
  query,
  request,
} from "./request";
import type { ArmadraClient } from "./client";

/** 项目在另一台电脑上的位置（契约 §152.4）。 */
export const hostCheckoutSchema = z.object({
  workspaceId: z.string(),
  hostId: z.string(),
  rootPath: z.string(),
  repoKey: z.string(),
  updatedAtMs: z.number(),
});
export type HostCheckout = z.infer<typeof hostCheckoutSchema>;

/** 就绪核对的只读结果（契约 §152.5）。 */
export const hostReadinessSchema = z.object({
  ok: z.literal(true),
  ref: z.object({
    branch: z.string(),
    commit: z.string(),
    pushed: z.boolean(),
  }),
  fetchNeeded: z.boolean(),
});
export type HostReadiness = z.infer<typeof hostReadinessSchema>;

/* ------------------------------------ 设置 -------------------------------- */

/**
 * `GET/PATCH /api/settings`。
 *
 * Runtime 侧把 settings.json 当作「已知键归一 + 未知键透传」的裸对象
 * （合并前的实现），所以这里也用宽松 object：
 * 只校验我们要读的 `terminal` 段，其它键原样留着，免得新旧版本互删配置。
 */
/**
 * 命令面板列出多大范围的历史会话。
 *
 * `workspaces`（默认）只索引本应用工作空间根目录下跑过的那些；`all` 是磁盘上
 * 所有项目。默认收着：一台开发机的 `~/.claude/projects` 装着所有仓库的历史，
 * 把它们和这块画布的会话混在一起列，找起来比不列还慢。
 */
export const CONVERSATION_SCOPES = ["workspaces", "all"] as const;
export const conversationScopeSchema = z.enum(CONVERSATION_SCOPES);
export type ConversationScope = (typeof CONVERSATION_SCOPES)[number];

export const runtimeSettingsSchema = z.looseObject({
  terminal: z
    .object({
      backend: z.enum(TERMINAL_BACKEND_CHOICES).default("auto"),
      detachedGraceMinutes: z.number().int().positive().default(1440),
      /**
       * `terminal.dormantAfterSeconds`（T03，宿主设计 §7.2）。会话没有任何
       * 客户端附着这么久之后，Runtime 放慢它的输出投递——进程照跑，回放缓冲
       * 照留，一个字节都不丢。`0` = 关闭。
       */
      dormantAfterSeconds: z.number().int().nonnegative().default(120),
      /**
       * `terminal.ecoMode` / `terminal.ecoIdleMinutes`——节能休眠（宿主设计
       * §7.2）。与上面那条不同，这一条真的结束进程：空闲满阈值、能用 CLI 的
       * resume 接回来的 Agent 会话被结束以释放内存，点开节点时接回来。
       */
      ecoMode: z.boolean().default(true),
      ecoIdleMinutes: z.number().int().positive().default(30),
    })
    .default({
      backend: "auto",
      detachedGraceMinutes: 1440,
      dormantAfterSeconds: 120,
      ecoMode: true,
      ecoIdleMinutes: 30,
    }),
  /** 每个工作空间一段（`workspaces.<id>`）。 */
  workspaces: z
    .record(
      z.string(),
      z.looseObject({
        /** 这块工作空间里新建 Agent 节点时的默认 CLI（§24.1 工作区页）。 */
        defaultAgent: z.string().optional(),
      }),
    )
    .optional(),
  /**
   * 自定义 Agent（§24.1 Agent 页）。`catch([])` 是刻意的：手改坏一条不该让
   * 整份设置解析失败，坏条目丢掉即可——和 `ssh.hosts` 同样的处理。
   */
  agents: z
    .looseObject({
      custom: z.array(customAgentSchema).catch([]).default([]),
      /** 关掉的 Agent id（契约 §97）；页面的 `agentModes` 镜像到这里。 */
      disabled: z.array(z.string()).optional().catch(undefined),
    })
    .optional(),
  /** Hook 直答（§5.5）：权限请求直接由 Runtime 回，不弹节点头部按钮。 */
  hooks: z.looseObject({ replyApprovals: z.boolean().optional() }).optional(),
  /**
   * 进展看门狗的阈值（契约 §91）：分钟，`0` = 关掉对应的判定。缺省
   * 10 / 15，由 core 归一化后下发。
   */
  watchdog: z
    .looseObject({
      stalledMinutes: z.number().int().nonnegative().optional(),
      needsHumanMinutes: z.number().int().nonnegative().optional(),
    })
    .optional(),
  /**
   * `usage.*`（§19 + §4.2）。`enabled` 关掉后 Runtime 不再向任何 provider
   * 取用量；`providers` 是逐个开关，`refreshMinutes` 的 `0` 表示只手动刷新，
   * `cost.enabled` 控制本地转录扫描。
   */
  usage: z
    .looseObject({
      enabled: z.boolean().optional(),
      refreshMinutes: z.number().int().nonnegative().optional(),
      providers: z.record(z.string(), z.boolean()).optional(),
      codexCliFallback: z.boolean().optional(),
      /** Provider 状态页徽标（roadmap §3.9），默认开。旧键，读 `statusBadges`。 */
      statusPage: z.boolean().optional(),
      statusBadges: z.boolean().optional(),
      /** 借用登录令牌读额度的两个端点，默认关（外部服务 §9.3）。 */
      claudeUsage: z.boolean().optional(),
      copilotUsage: z.boolean().optional(),
      /** 额度端点关着时按本机转录估算窗口（G5-25），默认开。 */
      claudeLocalWindow: z.boolean().optional(),
      cost: z.looseObject({ enabled: z.boolean().optional() }).optional(),
    })
    .optional(),
  /** `models.catalog.autoRefresh`：models.dev 目录的每日后台抓取，默认开。 */
  models: z
    .looseObject({
      catalog: z
        .looseObject({ autoRefresh: z.boolean().optional() })
        .optional(),
      /** `models.codexMetadata`：Codex 目录里缺的模型从 modelinfo.dev 补元数据，默认开。 */
      codexMetadata: z.boolean().optional(),
    })
    .optional(),
  /**
   * `diagnostics.crashReportDsn`：可选崩溃上报（外部服务 §11.2）。空串 = 关
   * （缺省）；壳只在它是合格 DSN 时才加载 SDK。
   */
  diagnostics: z
    .looseObject({
      crashReportDsn: z.string().optional(),
      /** 页面 JS 错误也经同一个 DSN 上报（G5-19），默认关。 */
      reportPageErrors: z.boolean().optional(),
    })
    .optional(),
  /**
   * `language.*`（语言服务设计 §1.2、§3.3）。
   *
   * `servers.<serverId>` 是用户自己的覆盖：可执行路径、参数、开关，以及
   * 原样交给 server 的 `initializationOptions` / `settings`。这里刻意没有
   * 「安装」这类键——Armadra 不下载、不安装任何 language server。
   */
  language: z
    .looseObject({
      idleStopSeconds: z.number().int().nonnegative().optional(),
      maxServers: z.number().int().positive().optional(),
      maxRssBytes: z.number().int().nonnegative().optional(),
      formatOnSave: z.boolean().optional(),
      servers: z
        .record(
          z.string(),
          z.looseObject({
            path: z.string().optional(),
            args: z.array(z.string()).optional(),
            enabled: z.boolean().optional(),
          }),
        )
        .optional(),
    })
    .optional(),
  /** `.armadra` 日志保留天数；`0` = 永久（§24.1 数据页）。 */
  logs: z
    .looseObject({ retentionDays: z.number().int().nonnegative().optional() })
    .optional(),
  /** 流量统计的保留天数（契约 §76）：30 / 90 / 180 / 365 / 730，缺省 180。 */
  traffic: z
    .looseObject({ retentionDays: z.number().int().positive().optional() })
    .optional(),
  /**
   * 更新偏好（S03 §4.1）。通道以前只是 React 局部状态，刷新就忘、桌面壳与
   * 浏览器各说各话；现在落在这份文档里。`development` 不是可选项——它描述的
   * 是「没过 CI 的构建」，不是一个能选的通道，Runtime 侧会把未知值归回
   * `stable`。
   */
  updates: z
    .looseObject({
      channel: z.enum(["stable", "beta"]).catch("stable").optional(),
      autoCheck: z.boolean().optional(),
      autoDownload: z.boolean().optional(),
      notify: z.boolean().optional(),
    })
    .optional(),
  /** Git 窗口（#927）：`avatars` = 由 core 代取提交作者的 GitHub 头像；默认开。 */
  git: z.looseObject({ avatars: z.boolean().optional() }).optional(),
  /** 防休眠策略（T02，终端宿主设计 §9）；哪些来源的租约可以生效。 */
  power: z
    .looseObject({
      policy: powerPolicySchema.optional(),
      /** 有 Agent 在干活或自动化在运行时，core 自己申请一把租约；默认开。 */
      keepAwakeWhileWorking: z.boolean().optional(),
    })
    .optional(),
  /**
   * 页面的界面语言，存一份给 core（契约 §57.6）：终端里 Claude Code mod 的
   * 文案按它生成。以本机 localStorage 为准，这里只是它的副本。
   */
  ui: z
    .looseObject({
      locale: z.enum(["zh-CN", "en"]).optional().catch(undefined),
    })
    .optional(),
  /**
   * 这台主机的名字（契约 §61）：报给别的设备、作它们添加时的缺省名。空串或
   * 没有 = 系统主机名。
   */
  host: z
    .looseObject({
      name: z.string().optional().catch(undefined),
      /** 允许我的其他电脑在这里运行 Worker（契约 §144）；缺省关。 */
      allowExecute: z.boolean().optional().catch(undefined),
    })
    .optional(),
  /** 汇合检查命令（`integrateChecks[工作区 id]`，契约 §138.7）；不合格的条目 core 已丢掉。 */
  collab: z
    .looseObject({
      integrateChecks: z.record(z.string(), z.string()).catch({}).optional(),
    })
    .optional(),
  /** 命令面板的会话索引扫多大一片。 */
  conversations: z
    .looseObject({ scope: conversationScopeSchema.optional() })
    .optional(),
  /** 资源面板打开时的采样间隔；Runtime 侧会夹在 500ms–60s 之间。 */
  resources: z
    .looseObject({
      intervalMs: z.number().int().positive().optional(),
      /** 会话内存提醒阈值（契约 §27.4）：core 越线发事件、推送叫人。 */
      memoryWarnBytes: z.number().int().positive().optional(),
    })
    .optional(),
  /**
   * 用户改过的键位（§24.1 快捷键页；终端宿主设计 §10）。
   *
   * 按平台分开存：`{ mac: { "canvas.tidy": "Mod+Shift+K" }, other: { … } }`；
   * 顶层那两格就是「默认」配置档，其余的档在 `profiles.<id>` 下面同样分平台，
   * `profile` 记当前选中哪个档（`panels/settings/keymap-profiles.ts`）。
   * 旧版本写的扁平 `{ "canvas.tidy": "Mod+Shift+K" }`（两个平台共用一条）
   * 仍然读得进来，前端首次加载时迁移一次；所以这里几种形状都收，
   * 由 `panels/settings/keymap.ts` 归一。Runtime 不认识这一段，原样存取。
   */
  keymap: z.record(z.string(), z.unknown()).optional(),
  /**
   * SSH 主机表（§21）。Runtime 在 `normalize` 里丢掉校验不过的条目，
   * 所以这里读到的一定是可以直接建终端的主机；`catch` 兜住旧 Runtime
   * （还没有这一段）与手改坏的文件，不让整份设置解析失败。
   */
  ssh: z
    .looseObject({ hosts: z.array(sshHostSchema).catch([]).default([]) })
    .optional(),
});

export type RuntimeSettings = z.infer<typeof runtimeSettingsSchema>;

/** PATCH 是按段浅合并，因此每段都可以只给一部分键。 */
export interface RuntimeSettingsPatch {
  terminal?: Partial<RuntimeSettings["terminal"]>;
  workspaces?: Record<string, { defaultAgent?: string | null }>;
  /** 数组是整段替换（Runtime 的 merge 只对对象递归），删主机就是发新数组。 */
  ssh?: { hosts: SshHost[] };
  /** `defaultDriver`：新建 Agent 节点缺省走会话视图还是终端（ACP 设计 §8）。 */
  agents?: {
    custom?: CustomAgent[];
    defaultDriver?: AgentDriver;
    /** 关掉的 Agent id，整组替换（契约 §97）；空数组 = 一个都没关。 */
    disabled?: string[] | null;
    /** 目录 Agent（契约 §145.3）：人打开的 `preview` 条目，整组替换。 */
    catalog?: { enabled?: string[] };
  } & {
    /** 每家的零注入开关（契约 §113）。 */
    [Id in BuiltinAgentId]?: {
      bareLaunch?: boolean;
      /** 只有 grok：在终端里替人答审批卡（契约 §127），缺省关。 */
      answerCards?: boolean;
    };
  };
  hooks?: { replyApprovals?: boolean };
  watchdog?: { stalledMinutes?: number; needsHumanMinutes?: number };
  /** 派发树往哪个方向长（契约 §50）；整理与 core 的放置都按它。 */
  canvas?: { layoutDirection?: "vertical" | "horizontal" };
  usage?: {
    enabled?: boolean;
    refreshMinutes?: number;
    providers?: Record<string, boolean>;
    codexCliFallback?: boolean;
    statusPage?: boolean;
    statusBadges?: boolean;
    claudeUsage?: boolean;
    copilotUsage?: boolean;
    claudeLocalWindow?: boolean;
    cost?: { enabled?: boolean };
  };
  models?: {
    catalog?: { autoRefresh?: boolean };
    codexMetadata?: boolean;
  };
  /** 崩溃上报的 DSN；空串关掉。 */
  diagnostics?: { crashReportDsn?: string; reportPageErrors?: boolean };
  logs?: { retentionDays?: number };
  traffic?: { retentionDays?: number };
  /** 更新通道与两个开关（S03 §4.1）。 */
  updates?: {
    channel?: "stable" | "beta";
    autoCheck?: boolean;
    autoDownload?: boolean;
    notify?: boolean;
  };
  /**
   * 语言服务。`servers` 是按 serverId 的浅合并，所以关掉一个 server 只要
   * 发它自己那一段；`null` 让 Runtime 的 merge 删掉这个键。
   */
  language?: {
    idleStopSeconds?: number;
    maxServers?: number;
    maxRssBytes?: number;
    formatOnSave?: boolean;
    servers?: Record<
      string,
      { path?: string | null; args?: string[]; enabled?: boolean }
    >;
  };
  /** Git 窗口的 GitHub 头像（#927）。 */
  git?: { avatars?: boolean };
  /** 防休眠策略（T02）。 */
  power?: { policy?: PowerPolicy; keepAwakeWhileWorking?: boolean };
  /** 会话索引的范围。 */
  conversations?: { scope?: ConversationScope };
  /** 界面语言的副本（契约 §57.6），给 core 生成终端侧文案。 */
  ui?: { locale?: "zh-CN" | "en" };
  /** 主机名称（契约 §61）；空串恢复成系统主机名。 */
  host?: { name?: string; allowExecute?: boolean };
  /** 实时协同（契约 §16.2）：关掉就回到租约 + CAS。 */
  collab?: {
    realtime?: boolean;
    /** 汇合后的检查命令（契约 §138.7）：`{ [工作区 id]: 命令 }`，`null` 删掉一条。 */
    integrateChecks?: Record<string, string | null>;
  };
  /** 资源面板采样间隔；Runtime 侧会夹回 500ms–60s。 */
  resources?: { intervalMs?: number; memoryWarnBytes?: number };
  /**
   * 分平台的键位覆盖：`{ mac: { "canvas.tidy": "Mod+Shift+K" } }`，外加
   * `profile` 与 `profiles.<id>`。`null` 删掉一条（回到上一层），
   * 迁移与删档也用它。形状由前端保证，Runtime 只做递归合并。
   */
  keymap?: Record<string, unknown>;
}

/**
 * 设置与执行主机。`settings.*` 已迁到契约上（§34.5），经 RPC 客户端调；客户端由
 * `api/client.ts` 交进来（这个模块被它 import）。SSH、主机密钥、执行主机这些
 * 还在 REST，迁移时逐段换。
 */
export const settingsApiFor = (rpc: () => ArmadraClient) => ({
  /* ----------------------------------- 设置 ----------------------------- */
  settings: async () =>
    runtimeSettingsSchema.parse(await rpc().settings.get({})),
  /**
   * 哪些键存在本机（迁移 §1.4）。
   *
   * 永远问 Runtime，不问 Host：本地那一半不随所有权迁移，所以无论设置文档
   * 归谁写，这份清单都由跑在这台机器上的进程回答。
   */
  localSettings: async () =>
    localSettingsSchema.parse(await rpc().settings.local({})),
  /**
   * 连通性探测（§21）：Runtime 跑一次
   * `ssh -o BatchMode=yes -o ConnectTimeout=5 <目标> true`，
   * 回 `{ok, output}`；`output` 只有末几行且已脱敏。
   */
  testSshHost: (hostId: string) =>
    request(`/api/ssh/hosts/${query(hostId)}/test`, sshTestResultSchema, {
      method: "POST",
    }),
  /** Whether the remote Armadra Worker is installed and matches this build. */
  testRemoteWorker: (hostId: string) =>
    request(
      `/api/ssh/hosts/${query(hostId)}/worker/test`,
      remoteWorkerProbeSchema,
      { method: "POST" },
    ),
  /**
   * 体按 JSON 的规矩走一遍：值为 `undefined` 的键不发（迁移前 `JSON.stringify`
   * 就是这样丢掉它们的），否则 core 的入参校验会把它当成一个不是 JSON 的值。
   */
  updateSettings: async (patch: RuntimeSettingsPatch) =>
    runtimeSettingsSchema.parse(
      await rpc().settings.update(
        JSON.parse(JSON.stringify(patch)) as Record<string, JsonValue>,
      ),
    ),

  /* --------------------------------- 主机密钥 --------------------------- */

  /**
   * 扫描主机公布的密钥（远端补完设计 §3.6）。
   *
   * 只读：不写文件，也不代替任何人做判断。回答里的 `known` 是当前已记录的
   * 指纹，界面把新旧摆在一起，由人来比对服务器自己打印的那一串。
   */
  scanSshHostKeys: (hostId: string) =>
    request(
      `/api/ssh/hosts/${query(hostId)}/host-keys/scan`,
      sshHostKeyScanSchema,
      { method: "POST" },
    ),
  /**
   * 记录一条扫描到的密钥。`line` 原样回传，写进 `known_hosts` 的就是刚才
   * 显示指纹的那几个字节；`replace` 只有替换已记录的密钥时才带。
   */
  trustSshHostKey: (hostId: string, line: string, replace = false) =>
    request(`/api/ssh/hosts/${query(hostId)}/host-keys`, sshHostKeyScanSchema, {
      method: "POST",
      ...json(
        trustSshHostKeyRequestSchema.parse(
          replace ? { line, replace: true } : { line },
        ),
      ),
    }),
  /** 清掉 Armadra 为这台主机记下的信任；用户自己的 known_hosts 不动。 */
  forgetSshHostKeys: (hostId: string) =>
    request(`/api/ssh/hosts/${query(hostId)}/host-keys`, noContentSchema, {
      method: "DELETE",
    }),

  /* ---------------------------------- 认证提示 -------------------------- */

  /** 刚连上的客户端补齐当前还等着人回答的提示。 */
  sshPrompts: () => request("/api/ssh/prompts", sshPromptListSchema),
  /**
   * 回答一条提示。答案只在 Runtime 内存里停留到 askpass 取走那一次，
   * 不落盘也不进日志——所以这里也不缓存、不重试。
   */
  answerSshPrompt: (hostId: string, promptId: string, answer: string) =>
    request(
      `/api/ssh/hosts/${query(hostId)}/prompts/${query(promptId)}`,
      noContentSchema,
      {
        method: "POST",
        ...json(answerSshPromptRequestSchema.parse({ answer })),
      },
    ),
  /** 取消：`ssh` 那边干净地失败，好过挂着等一个不会来的答案。 */
  cancelSshPrompt: (hostId: string, promptId: string) =>
    request(
      `/api/ssh/hosts/${query(hostId)}/prompts/${query(promptId)}`,
      noContentSchema,
      { method: "DELETE" },
    ),

  /* --------------------------------- 执行主机 --------------------------- */

  /** 本机 + `settings.ssh.hosts[]`，本机永远在第一行。 */
  executionHosts: () =>
    request("/api/execution-hosts", z.array(executionHostSchema)),
  /**
   * 连通性与 Worker 握手一次问完。
   *
   * `ssh` 通得了、Worker 不对，和整台机器连不上，是两件要做不同处理的事，
   * 所以答案里两个标志分开，不合成一个「失败」。
   */
  validateExecutionHost: (hostId: string) =>
    request(
      `/api/execution-hosts/${query(hostId)}/validate`,
      executionHostValidationSchema,
      { method: "POST" },
    ),
  /** 单台主机的一行，带上次握手见到的 Worker（契约 §21.2）。 */
  executionHost: (hostId: string) =>
    request(`/api/execution-hosts/${query(hostId)}`, executionHostSchema),
  /** 重连这台主机的 Worker 并重新同步画布注入；答更新后的那一行。 */
  resyncExecutionHost: (hostId: string) =>
    request(
      `/api/execution-hosts/${query(hostId)}/resync`,
      executionHostSchema,
      { method: "POST" },
    ),
  /**
   * 把一台配对电脑登记并开为执行主机（契约 §144）。只有我自己的配对电脑能开，
   * 其余答 409 `not_pairable`；已登记的只把开关打开。
   */
  enablePairedHost: (sourceId: string) =>
    request("/api/execution-hosts/paired", executionHostSchema, {
      method: "POST",
      ...json({ sourceId }),
    }),
  /** 开关一台已登记的配对电脑；关时还有工作空间在上面运行答 409。 */
  setPairedHostEnabled: (hostId: string, enabled: boolean) =>
    request(
      `/api/execution-hosts/paired/${query(hostId)}`,
      executionHostSchema,
      { method: "PATCH", ...json({ enabled }) },
    ),
  /** 项目在这台机器上登记的检出；没有登记答 `null`（契约 §152.5）。 */
  hostCheckout: (hostId: string, workspaceId: string) =>
    request(
      `/api/execution-hosts/${query(hostId)}/checkouts/${query(workspaceId)}`,
      z.object({ checkout: hostCheckoutSchema.nullable() }),
    ).then((answer) => answer.checkout),
  /** 登记：入库的是目标机 Worker 证明过的规范路径，不是传入的原文。 */
  registerHostCheckout: (
    hostId: string,
    workspaceId: string,
    rootPath: string,
  ) =>
    request(
      `/api/execution-hosts/${query(hostId)}/checkouts/${query(workspaceId)}`,
      z.object({ checkout: hostCheckoutSchema }),
      { method: "PUT", ...json({ rootPath }) },
    ).then((answer) => answer.checkout),
  removeHostCheckout: (hostId: string, workspaceId: string) =>
    request(
      `/api/execution-hosts/${query(hostId)}/checkouts/${query(workspaceId)}`,
      z.object({ removed: z.boolean() }),
      { method: "DELETE" },
    ).then((answer) => answer.removed),
  /** 只读核对：未推送、remote 不同、检出缺失这类拒绝是 409 与稳定的码。 */
  hostReadiness: (hostId: string, workspaceId: string, at?: string) =>
    request(
      `/api/execution-hosts/${query(hostId)}/checkouts/${query(workspaceId)}/readiness`,
      hostReadinessSchema,
      { method: "POST", ...json(at === undefined ? {} : { at }) },
    ),
  /** 可携带的主机表；里面没有任何能用来认证的东西。 */
  exportExecutionHosts: () =>
    request("/api/execution-hosts/export", executionHostPackageSchema),
  importExecutionHosts: (input: ImportExecutionHostsRequest) =>
    request("/api/execution-hosts/import", z.array(executionHostSchema), {
      method: "POST",
      ...json(importExecutionHostsRequestSchema.parse(input)),
    }),

  /**
   * 把工作空间改绑到另一台执行主机（设计 §3.3）。
   *
   * 这是重新绑定，不是搬文件：新根必须看起来是同一个项目，旧主机上也不能
   * 还挂着东西。被拒绝时是 409，body 里是结构化的理由——用
   * `executionHostRefusal()` 读出来，光一个「冲突」没人能据此行动。
   */
  switchExecutionHost: (
    workspaceId: string,
    input: SwitchExecutionHostRequest,
  ) =>
    request(
      `/api/workspaces/${query(workspaceId)}/execution-host`,
      workspaceSchema,
      {
        method: "PATCH",
        ...json(switchExecutionHostRequestSchema.parse(input)),
      },
    ),
});

/**
 * 从一次失败的改绑里读出结构化拒绝；不是拒绝就返回 `null`。
 *
 * 分开一个函数是为了不让调用方把「连不上 / 权限不够」当成 Runtime 做出的
 * 判断——只有 409 且 body 认得出来，才是「它看过了，然后不同意」。
 */
export function executionHostRefusal(
  error: unknown,
): ExecutionHostRefusal | null {
  if (!(error instanceof RuntimeRequestError) || error.status !== 409)
    return null;
  const parsed = executionHostRefusalSchema.safeParse(error.body);
  return parsed.success ? parsed.data : null;
}
