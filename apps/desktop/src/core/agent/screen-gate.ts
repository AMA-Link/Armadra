/**
 * 投递前看一眼终端画面：是不是停在 CLI 自己的对话框上（设计
 * `agent-delivery.md` §4.3「画面门」）。
 *
 * 纯函数，没有 I/O：画面由调用方经终端桥的 `capture` 取来（tmux 读真屏幕，
 * direct 后端读回放缓冲重放出来的屏幕，`terminal/replay-screen.ts`），这里只
 * 判。
 *
 * 为什么要有它：状态通道说的是「这一轮结束了 / 会话开场了」，不是「输入框在
 * 前台」。2026-10-02 实测（Claude Code 2.1.286，用户缺省权限为
 * `bypassPermissions`）：Claude 一起来就弹「Make auto mode your default
 * permission mode?」，缺省选项是「是」；Hook 照样报了开场，首投放行门把对端
 * `send` 的正文加回车打了进去——回车替人确认了那个对话框，改写了真实的
 * `~/.claude/settings.json`。
 *
 * 范围刻意收窄（§12 第 3 条的例外只开这么大）：
 *
 *   1. 只认**已知的**对话框。每家 CLI 一张特征表，特征是对话框里独有的标题
 *      或选项文字（取自 CLI 安装包里的字符串、本机实际画面或官方文档），不
 *      做通用的屏幕理解。唯一的通用判据是「选择菜单」（{@link MENU_CUES}）：
 *      高亮的编号选项或「回车确认 / Esc 取消」一类页脚出现在最后一处提示符
 *      之后，就当作一个没登记的对话框——宁可排队，也不让回车替人选了缺省项。
 *   2. 「画面上没有输入提示符」只在**首投**时才拦——会话起来 / 恢复之后、
 *      按首投放行门（`silentStartIdle` / `sessionStartIdle`）放行的那一次。
 *      那一次放行凭的是「会话够老」，不是任何一条说「输入框在前台」的事实，
 *      所以要求画面上看得见提示符。只有提示符特征核实过的 CLI 才做这一条，
 *      没核实过的提示符认不出来，拦了就是永远投不进去。
 *
 * 判据只看画面的最后 {@link SCREEN_GATE_LINES} 行，并且按位置判：对话框的特征
 * 出现在最后一处提示符**之后**才算「此刻停在对话框上」。direct 后端的
 * capture 带着滚出屏幕的历史，一个答过的对话框的字还留在上面；tmux 读的是
 * 真屏幕，没有这个问题，但同一条规矩对它也成立。
 */

import {
  DIALECTS,
  type DialogSignature,
  type PromptSignature,
  type ScreenSignatures,
  type SignatureOrigin,
} from "./dialects";

export type {
  DialogSignature,
  PromptSignature,
  ScreenSignatures,
  SignatureOrigin,
};

/** 取画面的行数。与 `agent/routes.ts` 取标题时的 40 行同量级，多留一点给高的节点。 */
export const SCREEN_GATE_LINES = 60;

/**
 * 判定实际用到的那一份，由 {@link screenProfile} 从特征表里取出。
 *
 * 对话框不论核实与否都用：认错一个对话框的代价是排队，认漏的代价是替人答题。
 * 提示符只用核实过的：要求看得见一个没核实过的提示符，认不出来就永远投不进
 * 去。
 */
export interface ScreenProfile {
  /** 进追溯的 CLI 名，通用菜单判据的 id 以它为前缀。 */
  readonly agent: string;
  readonly dialogs: readonly DialogSignature[];
  /** 缺席表示首投时不要求看得见提示符，只拦对话框。 */
  readonly prompt?: RegExp;
}

/**
 * 通用的「选择菜单」特征：不认是哪个对话框，只认「这里正等人选一项」。
 *
 *   * 高亮的编号选项：`❯ 1.`（Claude、Copilot）、`› 2.`（Codex）、`> 1.`。
 *   * 菜单页脚：`Enter to confirm · Esc to cancel`（Claude）、`enter continue ·
 *     esc skip`（Codex）、`Press Enter to continue.`（Codex 重建本地库）、
 *     `[y/N]` 一类的问句。
 *
 * 只在它们出现在最后一处提示符**之后**才算；答过的菜单留在历史里不算。
 */
export const MENU_CUES: readonly RegExp[] = [
  /^\s*[│|]?\s*[❯›>]\s*\d+\.\s+\S/,
  /\bEnter to confirm\b|\bEsc to cancel\b/i,
  /\benter (?:to )?continue\b.*\besc\b/i,
  /\bPress Enter to continue\b/i,
  /\[(?:y\/N|Y\/n|y\/n)\]\s*:?\s*$/,
];

/**
 * 各家的画面特征，取自方言注册表（`agent/dialects/<agent>.ts` 的 `screen`）。键是
 * 注册表里的基础 Agent id（自定义 Agent 按 base 查）。界面改版时到那家的方言文件改；
 * 每条都写明出处与版本。
 */
export const SCREEN_SIGNATURES: Readonly<Record<string, ScreenSignatures>> =
  Object.fromEntries(
    DIALECTS.flatMap((dialect) =>
      dialect.screen === undefined ? [] : [[dialect.id, dialect.screen]],
    ),
  );

/**
 * 这家 CLI 判定要用的画面特征；没有就整条门不跑，连 capture 都不取。
 *
 * 没有对话框、也没有核实过的提示符的 CLI 答 `undefined`。
 */
export function screenProfile(baseAgentId: string): ScreenProfile | undefined {
  const signatures = Object.hasOwn(SCREEN_SIGNATURES, baseAgentId)
    ? SCREEN_SIGNATURES[baseAgentId]
    : undefined;
  if (signatures === undefined) return undefined;
  const prompt =
    signatures.prompt?.verified === true
      ? signatures.prompt.pattern
      : undefined;
  if (signatures.dialogs.length === 0 && prompt === undefined) return undefined;
  return { agent: baseAgentId, dialogs: signatures.dialogs, prompt };
}

/** 通用菜单判据给出的对话框 id。 */
export function unrecognizedMenuId(agent: string): string {
  return `${agent}.unrecognized-menu`;
}

export type ScreenVerdict =
  | { readonly kind: "clear" }
  /** 停在一个已知对话框或一个认不出来的选择菜单上。 */
  | { readonly kind: "dialog"; readonly dialog: string }
  /** 首投时画面上看不见输入提示符。 */
  | { readonly kind: "no-prompt" };

/**
 * 判一块画面。`first` 是「这一次是不是首投」（见文件头第 2 条）。
 *
 * 画面取不到时调用方传 `undefined`：首投且这家有提示符特征就当作「看不见提
 * 示符」（宁可排队），否则放过——取画面失败不该让一条平常的投递从此投不进去。
 *
 * 一行既像提示符又像对话框（Codex 的选项 `› Trust all and continue` 没有编号
 * 时就是这样），按对话框算：错拦只是排队，错放是替人答题。
 */
export function judgeScreen(
  profile: ScreenProfile,
  screen: string | undefined,
  first: boolean,
): ScreenVerdict {
  if (screen === undefined) {
    return first && profile.prompt !== undefined
      ? { kind: "no-prompt" }
      : { kind: "clear" };
  }
  const lines = screen.split("\n").slice(-SCREEN_GATE_LINES);
  let lastPrompt = -1;
  let lastDialog = -1;
  let dialog = "";
  let sticky = "";
  for (const [index, line] of lines.entries()) {
    const hit = profile.dialogs.find((entry) => entry.pattern.test(line));
    if (hit !== undefined) {
      lastDialog = index;
      dialog = hit.id;
      if (hit.sticky === true) sticky = hit.id;
      continue;
    }
    if (MENU_CUES.some((cue) => cue.test(line))) {
      // 已知对话框的标题在上、它的选项与页脚在下：沿用那个已知的 id。
      if (lastDialog < 0 || lastPrompt > lastDialog) {
        dialog = unrecognizedMenuId(profile.agent);
      }
      lastDialog = index;
      continue;
    }
    if (profile.prompt?.test(line) === true) lastPrompt = index;
  }
  if (lastDialog >= 0 && lastDialog > lastPrompt) {
    return { kind: "dialog", dialog };
  }
  // 「还在等人」的那类提示画在输入框上面，位置规则放不了它。
  if (sticky !== "") return { kind: "dialog", dialog: sticky };
  if (first && profile.prompt !== undefined && lastPrompt < 0) {
    return { kind: "no-prompt" };
  }
  return { kind: "clear" };
}
