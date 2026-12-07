// 最先：zod 不用 `new Function`（Trusted Types）。
import "./lib/zod-config";
import { installDefaultTrustedTypesPolicy } from "./lib/trusted-types";
// 本地打包的两款界面字体（设计系统 §2.6），排在一切样式之前：Inter 开光学尺寸轴，
// Geist Mono 用默认字重轴，仅拉丁子集（woff2 由 Vite 打成本地资源）。
import "./fonts.css";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { MotionConfig } from "motion/react";
import { MOTION_TRANSITION } from "./ui/motion";
// Tailwind v4 入口；它自己 @import 了 tokens.css，这里不再单独引入
import "./styles/app.css";
import "./styles/nodes.css";
// 画布样式（舞台、宿主、把手、缩略图、连线）。它曾挂在旧画布入口上，入口删掉后要在这里引。
import "./styles/canvas.css";
import {
  applyInitialTheme,
  usePreferencesStore,
} from "./app/preferences-store";
import { ensureLocale } from "./i18n";
import { mountSplash } from "./splash/mount";
import { MobileRoot } from "./mobile/MobileRoot";
import { PendingApprovalDialog } from "./sources/e2e/PendingApprovalDialog";
import { prepareEntry, type Entry } from "./mobile/entry";
import { installPageErrorReporting } from "./diagnostics/report";
import { installShellTransport } from "./api/shell-transport";
import { isChallengePath } from "./challenge/turnstile";

/**
 * 中继托管的挑战页（`/app/challenge`，契约 §62.2）：只渲染 Turnstile 组件，令牌
 * 交给嵌它的页面；没有画布、没有开屏，也不连任何 core。
 */
/** 控制台来源要求 Trusted Types：第三方组件直接写的字符串经 `default` 策略，先于任何渲染。 */
installDefaultTrustedTypesPolicy();

if (isChallengePath(globalThis.location.pathname)) {
  void Promise.all([
    import("./challenge/ChallengePage"),
    // 文案分块取不到时照样渲染挑战页（翻译退回已加载的语言），不能停在白屏。
    ensureLocale(usePreferencesStore.getState().locale).catch(() => undefined),
  ]).then(([{ ChallengePage }]) => {
    createRoot(document.getElementById("root")!).render(
      <StrictMode>
        <ChallengePage />
      </StrictMode>,
    );
  });
} else {
  boot();
}

function boot() {
  /** 先并发拉起当前语言的文案分块，与 `prepareEntry()` 并行，不阻塞开屏。 */
  const localeReady = ensureLocale(usePreferencesStore.getState().locale).catch(
    () => undefined,
  );

  /** 浅色主题的首帧不能先闪深色：开屏与 App 挂载之前就把主题写好。 */
  applyInitialTheme();

  /**
   * 开屏动画先挂：它有自己的 root，不等下面那个 Promise，所以 Runtime 该连连、
   * App 该挂挂，动画只是浮在上面的一层（`splash/mount.tsx`）。
   */
  mountSplash();

  /**
   * 桌面壳里每个发往 core 的请求与流都带票据换来的凭据（契约 §3.2）：装在本机源
   * 上（`api/source.ts`），先于任何一次请求装好。不在壳里什么也不做。
   */
  installShellTransport();

  /** 页面错误上报（契约 §30）：默认关，core 答「开」之前一条也不收。 */
  installPageErrorReporting();

  /**
   * 入口分支（架构 §10）：原生 App 还没连上 Gateway、或手机浏览器扫码带着配对
   * 票打开时先是连接页；SaaS 控制面上是控制台（同源平台信息说了算）；其余
   * （桌面窗口、服务器壳托管的网页）直接是画布。
   */
  const entry: Promise<Entry> = prepareEntry().catch((): Entry => ({
    kind: "app",
  }));

  void Promise.all([entry, localeReady]).then(([resolvedEntry]) => {
    createRoot(document.getElementById("root")!).render(
      <StrictMode>
        <MotionConfig
          reducedMotion="user"
          // 与 tokens.css 的 `--dur-base` / `--ease-out` 同值（设计系统 §8.2）
          transition={MOTION_TRANSITION}
        >
          <MobileRoot entry={resolvedEntry} />
          <PendingApprovalDialog />
        </MotionConfig>
      </StrictMode>,
    );
  });
}
