// 桌面壳的 tsconfig 也会类型检查这个文件（托盘文案经 `./desktop` 引到这里），
// 它没有 Vite 的环境类型；`import.meta.env.DEV` 要靠这一行认出来。
/// <reference types="vite/client" />
import { account } from "./account";
import { agent } from "./agent";
import { agentInspect } from "./agent-inspect";
import { automation } from "./automation";
import { browser } from "./browser";
import { canvas } from "./canvas";
import { challenge } from "./challenge";
import { cloudErrors } from "./cloud-errors";
import { cloudAuth } from "./cloud-auth";
import { cloudShell } from "./cloud-shell";
import { cloudOps } from "./cloud-ops";
import { cloudHosts } from "./cloud-hosts";
import { cloudAccount } from "./cloud-account";
import { cloudAudit } from "./cloud-audit";
import { cloudBilling } from "./cloud-billing";
import { cloudTeam } from "./cloud-team";
import { collab } from "./collab";
import { connection } from "./connection";
import { commands } from "./commands";
import { executionHosts } from "./execution-hosts";
import { errors } from "./errors";
import { explorer } from "./explorer";
import { format } from "./format";
import { meta } from "./meta";
import { launcher } from "./launcher";
import { mobile } from "./mobile";
import { modals } from "./modals";
import { nodes } from "./nodes";
import { nodeObservation } from "./node-observation";
import { sessions } from "./sessions";
import { status } from "./status";
import { shell } from "./shell";
import { ssh } from "./ssh";
import { host } from "./host";
import { integration } from "./integration";
import { hostIdentity } from "./host-identity";
import { hostNative } from "./host-native";
import { sharing } from "./sharing";
import { agentCapabilities } from "./agent-capabilities";
import { desktop } from "./desktop";
import { gitHunks } from "./git-hunks";
import { handoff } from "./handoff";
import { gitCommit } from "./git-commit";
import { gitMessage } from "./git-message";
import { gitLog } from "./git-log";
import { gitStashes } from "./git-stashes";
import { github } from "./github";
import { gitIntegration } from "./git-integration";
import { gitRepository } from "./git-repository";
import { frameBinding } from "./frame-binding";
import { fileDrag } from "./file-drag";
import { resources } from "./resources";
import { fileWorkflow } from "./file-workflow";
import { languageService } from "./language-service";
import { editorMerge } from "./editor-merge";
import { editorFiles } from "./editor-files";
import { terminal } from "./terminal";
import { traffic } from "./traffic";
import { updates } from "./updates";
import { usage } from "./usage";
import { acp } from "./acp";
import { timeline } from "./timeline";
import { flow } from "./flow";
import { workflow } from "./workflow";
import { realtime } from "./realtime";
import { gateway } from "./gateway";
import { security } from "./security";
import { push } from "./push";
import { credentials } from "./credentials";
import { mobileConnect } from "./mobile-connect";
import { coordinator } from "./coordinator";
import { delivery } from "./delivery";
import { forge } from "./forge";
import { mail } from "./mail";
import { diagnostics } from "./diagnostics";
import { passwordReset } from "./password-reset";
import { remote } from "./remote";
import { e2e } from "./e2e";
import { services } from "./services";
import { links } from "./links";
import { modCommands } from "./mod-commands";
import { showcase } from "./showcase";
import { share } from "./share";
import { workspaceGroups } from "./workspace-groups";
import { sharedSession } from "./shared-session";
import { sessionPage } from "./session-page";

export type Locale = "zh-CN" | "en";

/**
 * 每个功能区一个扁平命名空间（§13.6）。
 *
 * 两种语言都是一等公民：设置页切「语言」后整棵树立刻重渲染，
 * 所以任何面向用户的串都必须经 `useT()` / `t()` 取，不许写死在组件里。
 * `i18n.test.ts` 会逐模块比对 `zh-CN` 与 `en` 的键集合。
 */
export type MessageModule = Record<Locale, Record<string, string>>;

/**
 * 全部消息模块，按模块名索引。
 *
 * 用记录而不是数组，是为了让 `i18n.test.ts` 报错时说得出是哪个模块
 * ——新加一个 `i18n/<模块>.ts` 只要挂进这里，守卫测试自动覆盖它。
 */
export const MESSAGE_MODULES = {
  shell,
  launcher,
  canvas,
  nodes,
  "node-observation": nodeObservation,
  browser,
  agent,
  "agent-inspect": agentInspect,
  automation,
  account,
  terminal,
  resources,
  sessions,
  status,
  ssh,
  "execution-hosts": executionHosts,
  host,
  "host-identity": hostIdentity,
  sharing,
  "host-native": hostNative,
  integration,
  "agent-capabilities": agentCapabilities,
  "git-repository": gitRepository,
  "frame-binding": frameBinding,
  "git-hunks": gitHunks,
  "git-commit": gitCommit,
  "git-message": gitMessage,
  "git-log": gitLog,
  "git-stashes": gitStashes,
  "git-integration": gitIntegration,
  github,
  handoff,
  "file-drag": fileDrag,
  "file-workflow": fileWorkflow,
  "language-service": languageService,
  "editor-merge": editorMerge,
  "editor-files": editorFiles,
  explorer,
  mobile,
  modals,
  commands,
  format,
  collab,
  connection,
  meta,
  updates,
  usage,
  errors,
  acp,
  timeline,
  flow,
  workflow,
  realtime,
  gateway,
  security,
  push,
  credentials,
  "mobile-connect": mobileConnect,
  coordinator,
  delivery,
  forge,
  mail,
  diagnostics,
  "password-reset": passwordReset,
  remote,
  e2e,
  challenge,
  "cloud-errors": cloudErrors,
  "cloud-auth": cloudAuth,
  "cloud-shell": cloudShell,
  "cloud-ops": cloudOps,
  "cloud-hosts": cloudHosts,
  "cloud-account": cloudAccount,
  "cloud-audit": cloudAudit,
  "cloud-billing": cloudBilling,
  "cloud-team": cloudTeam,
  services,
  links,
  "workspace-groups": workspaceGroups,
  share,
  "shared-session": sharedSession,
  "session-page": sessionPage,
  traffic,
  // 桌面壳托盘与 Claude mod 斜杠命令只在桌面/core 与开发测试里读，不进网页生产包。
  ...(import.meta.env.DEV ? { desktop, "mod-commands": modCommands } : {}),
  // 设计展示页只在开发构建里存在：生产构建里 `import.meta.env.DEV` 是字面量
  // false，这一项连同 `./showcase` 的文案一起被摇掉，不进产物。
  ...(import.meta.env.DEV ? { showcase } : {}),
} satisfies Record<string, MessageModule>;

const modules: MessageModule[] = Object.values(MESSAGE_MODULES);

function merge(locale: Locale): Record<string, string> {
  return Object.assign(
    {},
    ...modules.map((module) => module[locale]),
  ) as Record<string, string>;
}

export const messages: Record<Locale, Record<string, string>> = {
  "zh-CN": merge("zh-CN"),
  en: merge("en"),
};

export const LOCALES: readonly Locale[] = ["zh-CN", "en"];
export const DEFAULT_LOCALE: Locale = "zh-CN";

const noopUnsubscribe = (): void => undefined;

/**
 * 确保指定语言包已加载：开发态与测试里全部语言已同步就绪；生产构建由
 * `vite.config.ts` 的 `splitI18nLocales` 替换为按语言分块的动态加载器。
 */
export function ensureLocale(_locale: Locale): Promise<void> {
  return Promise.resolve();
}

export function subscribeLocaleLoaded(_listener: () => void): () => void {
  return noopUnsubscribe;
}

export function getLocaleVersion(): number {
  return 0;
}

export type TranslateValues = Record<string, string | number>;

/**
 * 纯函数翻译。缺键时依次退回 `zh-CN` 与键名本身——界面上宁可看到键名，
 * 也不要一个空白按钮。
 */
export function translate(
  locale: Locale,
  key: string,
  values: TranslateValues = {},
): string {
  const template = messages[locale][key] ?? messages["zh-CN"][key] ?? key;
  // 一次扫过：替换进去的值里即使带着 `{name}` 也不会被再替换一遍。
  return template.replace(/\{(\w+)\}/g, (whole, name: string) =>
    Object.prototype.hasOwnProperty.call(values, name)
      ? String(values[name])
      : whole,
  );
}
