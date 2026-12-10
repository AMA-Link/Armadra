import type { AgentBlockReason } from "@armadra/shared";
import type { AcpAdapter } from "../../acp/adapters";

/**
 * 每家 Agent 的「方言」（Armadra#1094）：一家 CLI 与通用行为不一样的地方，
 * 集中在 `agent/dialects/<agent>.ts` 的一个 {@link AgentDialect} 里，共享文件
 * （`approvals`、`screen-gate`、`state-source`、`launch-gate`、`acp/adapters`、
 * `hook/capabilities`、`hook/approvals`）只从注册表（`./index.ts`）查表，
 * 不再按 agent id 分支。
 *
 * 启动用的元数据（程序名、参数、权限旗标、提示投递方式）仍在 `agent/registry.ts`，
 * 不在这里；方言只放「行为差异」。
 */

/** 启动闸门的策略（`agent/launch-gate.ts` 的 `GatePolicy`）。 */
export interface GatePolicy {
  /** 同一个键上同时启动的上限。 */
  readonly concurrency: number;
  /** 持有者最长占用多久（毫秒）。 */
  readonly holdMs: number;
  /** 放行下一个之前的随机间隔（毫秒，闭区间）。 */
  readonly jitterMs: readonly [number, number];
}

/**
 * 一条特征是怎么来的。`verified` 为真表示对过本机的实物——装好的那一版 CLI
 * 安装包里的字符串，或本机实际画面；为假表示只依据官方文档或同源 CLI 推断，
 * 装机后要回来核实（`source` 写明版本与出处）。
 */
export interface SignatureOrigin {
  readonly verified: boolean;
  readonly source: string;
}

export interface DialogSignature extends SignatureOrigin {
  /** 稳定的标识，进追溯与日志：`<cli>.<对话框>`。 */
  readonly id: string;
  /** 对话框里某一行独有的文字。逐行匹配。 */
  readonly pattern: RegExp;
  /**
   * 不受位置规则放行：这一行画在输入框**上面**（页脚在它下面），位置规则会把它当成
   * 「已答过的」，但它说的是一件**还在等人**的事（agy 的「有工件等审」）。命中就
   * 拦，不看提示符在不在它下面。
   */
  readonly sticky?: boolean;
}

export interface PromptSignature extends SignatureOrigin {
  /** 输入提示符所在的那一行（或紧贴它的页脚）的特征，逐行匹配。 */
  readonly pattern: RegExp;
}

/**
 * 一条「错误文本 → 额度 / 限流 / 未登录」的特征（Armadra#1123，契约 §133）。
 * `verified` 为真才允许据此改状态；为假只在节点头显示「疑似」，不改状态、不进阶段、
 * 不写事件。`source` 同 {@link SignatureOrigin}：写明版本与出处，装机后回来核实。
 */
export interface LimitSignature extends SignatureOrigin {
  /** 稳定的标识，进追溯与日志：`<cli>.<特征>`。 */
  readonly id: string;
  /** 错误文本（一行，已小写化前的原文）的特征。 */
  readonly pattern: RegExp;
  readonly reason: AgentBlockReason;
}

/** 一家 CLI 登记的全部画面特征（含没核实的）。 */
export interface ScreenSignatures {
  readonly dialogs: readonly DialogSignature[];
  readonly prompt?: PromptSignature;
}

export interface AgentDialect {
  /** 内置 Agent 的 id；自定义条目按它的 base 查。 */
  readonly id: string;
  /**
   * 终端里替人答权限提示的按键。空串 = 这家没有可以盲发的答复键：不写，答「没答成」。
   * 没有方言的 id（未知的 base）落到 `y\r` / `n\r`。
   */
  readonly approvalKeys: { readonly allow: string; readonly deny: string };
  /** 画面特征；缺席 = 没有登记（这家整条画面门不跑）。 */
  readonly screen?: ScreenSignatures;
  /** 错误文本特征（`agent/limit-reason.ts::classifyLimit` 查）；缺席 = 只有通用词组。 */
  readonly limits?: readonly LimitSignature[];
  /** 状态通道（`hook` / `extension` / `transcript`）；缺席 = 没有适配。 */
  readonly stateSource?: string;
  /** 启动闸策略；缺席 = 不排队。 */
  readonly launchGate?: GatePolicy;
  /**
   * 配置目录：环境变量非空就用它，否则是 `<home>/<dir>`。缺席 = `<home>/.<id>`。
   */
  readonly configDir?: { readonly env: string; readonly dir: string };
  /** hook 面的两项能力（`hasCapability` 查的就是这两个）。 */
  readonly capabilities: {
    readonly hooks: boolean;
    readonly subagent: boolean;
  };
  /** 权限请求由画布经 hook 回复文件来答（契约 §5.5）。缺席 = 否。 */
  readonly answersOnCanvas?: boolean;
  /** 以 ACP 驱动时的适配器行（含 `extRequests`、`sessionMeta`）；缺席 = 不支持 ACP。 */
  readonly acp?: AcpAdapter;
}
