/**
 * 暂时下线的功能开关（#295）。
 *
 * 这里是唯一的开关：页面（设置导航、新建菜单、命令面板、工作面板）、core 的
 * 调度循环与桌面托盘都读这一张表。改回 `true` 即恢复，不用动别处。
 *
 * 关掉只是**不露入口**：代码、数据库里的数据与 `/api/*` 接口都保留；已保存
 * 画布里的计划卡片与活动卡片照常加载。
 */
export type FeatureFlag =
  /** 设置 → 凭据与密钥。 */
  | "credentials"
  /** 设置 → 用量与额度、工具簇用量胶囊与抽屉、托盘用量读数。 */
  | "usage"
  /** 新建菜单里的「活动卡片」。 */
  | "activityCards"
  /** 定时计划：新建菜单、自动化抽屉、手机底部导航，以及 core 的调度循环。 */
  | "scheduledTasks"
  /** 工作流：新建菜单、工作流抽屉、协调者草案卡。 */
  | "workflows"
  /**
   * 会话模式：会话页、「Agent 默认视图」与会话设置页、节点上的 ACP 会话视图。
   * 关着时产品只有终端模式：core 选驱动处恒答终端（见 `sessionModeDriver`）。
   */
  | "sessionMode";

/**
 * 会话模式总开关（Armadra#1208）。`false` 时只留终端：ACP 代码、测试与契约仍编译，
 * 只是入口不露、驱动恒为终端。改回 `true` 即恢复。
 */
export const SESSION_MODE_ENABLED: boolean = false;

let sessionModeOverride: boolean | undefined;

/** 会话模式此刻开着吗：core 与页面都读这一处。 */
export function sessionModeEnabled(): boolean {
  return sessionModeOverride ?? SESSION_MODE_ENABLED;
}

/** 仅测试用：依赖 ACP 可达的用例在内部打开；不传则恢复。 */
export function setSessionModeForTest(value?: boolean): void {
  sessionModeOverride = value;
}

export const FEATURE_FLAGS: Readonly<Record<FeatureFlag, boolean>> = {
  credentials: false,
  usage: false,
  activityCards: false,
  scheduledTasks: false,
  workflows: false,
  sessionMode: SESSION_MODE_ENABLED,
};

/**
 * 会话模式关着时，任何地方选出的驱动都收成终端；开着时原样。core 与页面共用这一条，
 * 建节点、起会话、读存下的旧节点都经它。
 */
export function sessionModeDriver<T extends string>(
  driver: T,
  enabled: boolean = sessionModeEnabled(),
): T | "terminal" {
  return enabled ? driver : "terminal";
}

export function featureEnabled(
  flag: FeatureFlag,
  flags: Readonly<Record<FeatureFlag, boolean>> = FEATURE_FLAGS,
): boolean {
  return flags[flag] === true;
}
