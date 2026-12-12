import { app, dialog, ipcMain, safeStorage, session } from "electron";
import { writeSync } from "node:fs";
import { join } from "node:path";
import {
  ALL_CHANNELS,
  IMPLEMENTED_CHANNELS,
  IPC,
  NOT_IMPLEMENTED,
  type PickOptions,
  type NativeTicketAnswer,
  type TransportEndpoints,
  ipcError,
  ipcRejection,
} from "../shared/ipc";
import { dataDir } from "../shell-core/paths";
import { PendingCloudLink, cloudLinkFromArgv } from "../shell-core/cloud-link";
import { PendingJoinLink, joinLinkFromArgv } from "../shell-core/join-link";
import {
  type SecondInstanceData,
  instanceProfileDir,
  cloudLinkOfData,
  joinLinkOfData,
} from "../shell-core/single-instance";
import {
  APP_NAME,
  iconPath,
  setAboutPanel,
  setApplicationName,
  setDockIcon,
} from "./branding";
import { deviceName, issueCoreTicket } from "./core-ticket";
import { bindDriveChannel } from "./drive-channel";
import { CoreSession } from "../shell-core/core-session";
import {
  DesktopLifecycle,
  quitFailureDialog,
  runQuitSequence,
  sessionHostRelease,
} from "./lifecycle";
import {
  RuntimeProcess,
  externalRuntimeBase,
  ownedRuntimeAddress,
  setPackagedShell,
  waitForRuntime,
} from "./runtime-process";
import { type PageSource, startPageSource } from "./static-server";
import { traceLifecycle } from "./trace";
import {
  type CoreFetch,
  connectGrants,
  installCertificatePinning,
  installRelayOriginRewrite,
  relayResponseHeaders,
  refreshRemoteTrust,
} from "./remote-trust";
import { installDiagnostics } from "./diagnostics";
import { installUpdates } from "./updates";
import {
  endpointsSnapshot,
  fallbackEndpoints,
  publishEndpoints,
  resolveEndpoints,
  resolveOwnEndpoints,
} from "./transport";
import {
  applyContentSecurityPolicy,
  createMainWindow,
  openSourceWindow,
  getMainWindow,
  loadRenderer,
  markQuitting,
  onWindowCreated,
  revealWindow,
  sendToWindow,
  setPageUrl,
} from "./window";
import {
  type MemoryPressureWatch,
  watchMemoryPressure,
} from "./memory-pressure";
import {
  driveConnected,
  handleRegister,
  handleUnregister,
  installBrowser,
  publish,
  setCanvasZoom,
  setHostRect,
} from "./browser";
import { clearBrowsingData } from "./browser/clear-data";
import {
  setCrashChannel,
  setDriveEnvironment,
  setSecretChannel,
} from "./runtime-process";
import { secretChannel } from "./secrets";
import { pickDirectory } from "./dialogs";
import { openExternal, showItemInFolder } from "./external";
import { applyToNewWindow, setWindowAppearance } from "./appearance";
import { shareUrl } from "./share";
import {
  installApplicationMenu,
  installKeydownIntercept,
  installTextContextMenu,
  settleKeyIntent,
} from "./menu";
import { applyShortcuts, releaseShortcuts } from "./shortcuts";
import {
  createTray,
  destroyTray,
  refreshGateway,
  setUpdateStaged,
} from "./tray";
import { ownsRuntime } from "../shell-core/runtime/identity";
import { versionLine } from "./version-flag";

// `armadra --version` answers and leaves before anything below is assembled:
// no window, no Runtime, no data directory (see version-flag.ts). The write is
// synchronous because stdout to a pipe is not on every platform.
{
  const line = versionLine(process.argv, APP_NAME, app.getVersion());
  if (line !== null) {
    writeSync(1, line);
    process.exit(0);
  }
}

// 单实例锁，按数据目录分（`shell-core/single-instance.ts`）：profile 目录先定，
// 锁跟着它。已经有一个壳开着同一份数据目录时，把深链交给它（`second-instance`）
// 就走——Windows 与 Linux 上点 `armadra://join` 不再起第二个窗口。在任何服务、
// 窗口与 Runtime 装配之前判，第二个实例什么都不碰。
{
  const profile = instanceProfileDir(process.argv, process.env);
  if (profile !== null) app.setPath("userData", profile);
  const handoff: SecondInstanceData = {
    joinLink: joinLinkFromArgv(process.argv),
    cloudLink: cloudLinkFromArgv(process.argv),
  };
  if (!app.requestSingleInstanceLock(handoff)) {
    // 交接在上面那次调用里已同步送达；同步退出，后面的装配不运行。
    process.exit(0);
  }
}

/**
 * The application's assembly. Everything with a rule worth stating lives in
 * `shell-core/` (pure) or in a named module beside this one; this file is the
 * Electron plumbing around them, the same division the pre-merge Rust shell
 * drew between its library and its binary entry point.
 */

const lifecycle = new DesktopLifecycle();
const runtime = new RuntimeProcess();
const development = !app.isPackaged;
const updates = installUpdates(lifecycle, runtime);
// 托盘「重启以完成更新」：只在更新已暂存、且这份安装能装它时出现；按下去走与
// 设置页同一个重启（`updates:install`）。系统通知由 `installUpdates` 自己发。
updates.onStaged((staged) =>
  setUpdateStaged(
    staged.ready && staged.installable,
    () => void updates.install(),
  ),
);
/**
 * 可选崩溃上报（外部服务 §11.2）：设置里没填 DSN 就什么都不加载。在 ready
 * 之前装，好让启动阶段的异常也算数；core 交来的错误经同一个通道。
 */
const diagnostics = installDiagnostics({
  dataDir: dataDir(),
  release: app.getVersion(),
  environment: app.isPackaged ? "production" : "development",
});
setCrashChannel(diagnostics);
/** Set by `start()` before any window exists; every origin decision reads it. */
let page: PageSource | null = null;
/** 主进程带会话打 core（`start()` 里装上）；源表变了时重读用。 */
let coreFetch: CoreFetch | null = null;
/** 系统内存压力的探测（`start()` 里开）；退出时停。 */
let memoryPressure: MemoryPressureWatch | null = null;

/**
 * 分享深链（`armadra://join`，客户端包 §6.2）：Windows 与 Linux 把它放进启动
 * 参数，macOS 走 `open-url`。记下来、提醒页面，页面取走后在「远程服务」里预填，
 * 人点「加入」才挂载。协议只由打包配置（`electron-builder.yml` 的 `protocols`）
 * 在安装时登记，壳运行时不改系统设置。
 */
const joinLinks = new PendingJoinLink(joinLinkFromArgv(process.argv));

function receiveJoinLink(url: unknown): void {
  if (!joinLinks.offer(url)) return;
  const window = getMainWindow();
  if (window === null) return;
  window.webContents.send(IPC.sourcesJoinLink.channel);
  revealWindow();
}

/**
 * 「回到 Armadra 云」深链（`armadra://cloud`，云端控制台 §3.5.1）：同一个模式。页面
 * 取走后只打开「添加 Armadra 云」对话框，不自动登录（`shell-core/cloud-link.ts`）。
 */
const cloudLinks = new PendingCloudLink(cloudLinkFromArgv(process.argv));

function receiveCloudLink(url: unknown): void {
  if (!cloudLinks.offer(url)) return;
  const window = getMainWindow();
  if (window === null) return;
  window.webContents.send(IPC.sourcesCloudLink.channel);
  revealWindow();
}

app.on("open-url", (event, url) => {
  event.preventDefault();
  receiveJoinLink(url);
  receiveCloudLink(url);
});
// 同一份数据目录的第二个实例（Windows 与 Linux 上点深链）：深链优先取它交来的
// 附加数据，没有再从它的 argv 找；只预填、不挂载。有没有深链都把窗口拿到前面。
app.on("second-instance", (_event, argv, _cwd, data) => {
  receiveJoinLink(joinLinkOfData(data) ?? joinLinkFromArgv(argv));
  receiveCloudLink(cloudLinkOfData(data) ?? cloudLinkFromArgv(argv));
  // 窗口还没建（启动途中）就不抢着建：页面载入后自己来取深链。
  if (getMainWindow() !== null) revealWindow();
});

/* ------------------------------ the IPC table ----------------------------- */

/**
 * Registers every channel in the table. The three this batch implements get a
 * real handler; the rest reject with `{ code: "not_implemented" }`.
 *
 * A placeholder rather than an omission on purpose: an unregistered channel
 * surfaces in the page as `Error: No handler registered for '…'`, which reads
 * like a typo, while a `not_implemented` code says which batch owes the work.
 */
function registerIpc(): void {
  const handlers: Record<string, (...args: unknown[]) => unknown> = {
    [IPC.transportEndpoints.channel]: transportEndpoints,
    [IPC.identityTicket.channel]: nativeTicket,
    [IPC.appLocale.channel]: () => app.getLocale(),
    [IPC.windowIsFocused.channel]: () => getMainWindow()?.isFocused() ?? false,
    // 页面错误上报（契约 §30）：开关、限流与再剥离都在 `main/diagnostics.ts`。
    [IPC.diagnosticsReport.channel]: (report) => diagnostics.reportPage(report),
    [IPC.gatewayRefresh.channel]: async () => {
      await refreshGateway();
      return { ok: true };
    },
    // 页面改了源表（远程服务、挂载的源）：壳自己重读，不信页面带来的数据。
    [IPC.sourcesChanged.channel]: () =>
      coreFetch === null ? { reload: false } : refreshRemoteTrust(coreFetch),
    [IPC.sourcesTakeJoinLink.channel]: () => joinLinks.take(),
    [IPC.sourcesTakeCloudLink.channel]: () => cloudLinks.take(),
    // 分享链接交给系统分享菜单；没有菜单的平台答 false，页面退回复制。
    [IPC.appShare.channel]: (request) => shareUrl(request, getMainWindow()),
    // 「切换服务」的「在新窗口打开」：同一张页面另开一扇窗，`?source=` 定初始当前源。
    [IPC.windowOpen.channel]: (request) => ({
      opened:
        openSourceWindow(
          (request as { sourceId?: unknown } | null)?.sourceId,
        ) !== null,
    }),
    // 主题偏好与半透明开关：系统材质跟着应用主题走（#474）。
    [IPC.windowAppearance.channel]: (request) => setWindowAppearance(request),
    // The page answering a claimed chord. `menu.ts` owns the arbitration,
    // because it is the module that claimed the chord in the first place.
    [IPC.windowKeyIntentResult.channel]: (result) => {
      const answer = result as { token?: unknown; handled?: unknown };
      settleKeyIntent(answer?.token, answer?.handled);
      return { ok: true };
    },
    // W2.2: the seven update channels. The updater is assembled here because
    // it is the one place that holds both the Host's lifecycle and the
    // Runtime — it has to stop both before an installer may run (§2.3).
    ...updates.handlers,
    [IPC.dialogPickDirectory.channel]: (options) =>
      pickDirectory(options as PickOptions | undefined),
    [IPC.shellOpenExternal.channel]: (url) => openExternal(url),
    // Revealing is its own channel with its own allow-list; see
    // `shell-core/reveal-path.ts` for why it is not a `file://` URL through
    // the line above.
    [IPC.shellShowItemInFolder.channel]: (path) => {
      showItemInFolder(path);
      return { ok: true };
    },
    [IPC.shortcutsApply.channel]: (bindings) => applyShortcuts(bindings),
    // W3.3 / W3.4. Registration is validated in `main/browser/registry.ts`,
    // including the `getType() === 'webview'` check the page cannot be trusted
    // to have made: the id it sends later selects a webContents to attach a
    // debugger to.
    [IPC.browserRegister.channel]: (registration) =>
      handleRegister(registration),
    [IPC.browserUnregister.channel]: (id) => handleUnregister(id),
    [IPC.browserView.channel]: (view) => {
      const geometry = view as
        | {
            webContentsId?: unknown;
            hostX?: unknown;
            hostY?: unknown;
            zoom?: unknown;
          }
        | undefined;
      setHostRect(geometry?.webContentsId, geometry?.hostX, geometry?.hostY);
      setCanvasZoom(geometry?.zoom);
      return { ok: true };
    },
    // Stop travels ON, to the Runtime's lease machine. A Stop that stopped
    // here would hide a badge and leave a debugger attached, which is the one
    // failure the whole ownership design is written against.
    [IPC.browserControl.channel]: (control) => {
      const asked = control as
        { nodeId?: unknown; action?: unknown } | undefined;
      if (
        typeof asked?.nodeId !== "string" ||
        typeof asked.action !== "string"
      ) {
        return { ok: false };
      }
      publish({
        type: "event",
        event: "control",
        nodeId: asked.nodeId,
        action: asked.action,
      });
      return { ok: driveConnected() };
    },
    [IPC.browserClearData.channel]: (request) =>
      clearBrowsingData(
        {
          partitionsDir: join(app.getPath("userData"), "Partitions"),
          sessionFor: (partition) => session.fromPartition(partition),
        },
        request,
      ),
  };
  // The page decides its Runtime base before its first `await`, so the same
  // channel also answers synchronously from the snapshot taken at startup.
  ipcMain.on(IPC.transportEndpoints.channel, (event) => {
    event.returnValue = endpointsSnapshot(fallbackTransport);
  });
  // The table and the implementation list must agree: a handler added here
  // without being listed there (or the reverse) is how a channel quietly
  // becomes reachable, or quietly stops being.
  const declared = Object.keys(handlers).sort().join(",");
  if (declared !== [...IMPLEMENTED_CHANNELS].sort().join(",")) {
    throw new Error(
      "IMPLEMENTED_CHANNELS does not match the handlers registered here",
    );
  }
  for (const spec of ALL_CHANNELS) {
    if (spec.direction !== "invoke") continue;
    const handler = handlers[spec.channel];
    if (handler) {
      ipcMain.handle(spec.channel, (_event, ...args) => handler(...args));
      continue;
    }
    ipcMain.handle(spec.channel, () => {
      throw ipcRejection(
        NOT_IMPLEMENTED,
        `${spec.channel} is not implemented yet`,
      );
    });
  }
}

/**
 * Where the page should send its traffic.
 *
 * Both bases come from `endpoints.json`, whether this shell started the
 * Runtime or attached to somebody else's: the port is kernel-assigned either
 * way, so the published document is the only thing that knows it. The
 * documented default port is the fallback, not a guess dressed up as an
 * answer — without the document there is nothing else the page could try.
 */
function transportEndpoints(): Promise<TransportEndpoints> {
  return resolveEndpoints(dataDir(), externalRuntimeBase());
}

function fallbackTransport(): TransportEndpoints {
  return fallbackEndpoints(externalRuntimeBase(), dataDir());
}

/**
 * 给页面的一张原生会话票（§4.4）。
 *
 * 来源永远是壳自己的页面来源，不是页面报的那个。配对本身留在桥的这一侧：页面拿到
 * 的是一张票，而不是配对的能力。
 *
 * A refusal is RETURNED, not thrown. Electron serializes a rejected
 * `ipcMain.handle` to its message alone — `{ code, message }` would arrive as
 * prose the page has to parse — and "the Host is not up yet" is an answer the
 * page acts on, not a transport fault. The shape is the one AGENTS.md asks
 * for, carried in the result.
 */
async function nativeTicket(): Promise<NativeTicketAnswer> {
  // 票由 core 的私有通道直接签（设计 D6）：core 与壳在同一棵进程树里，通道是
  // 数据目录下一个 0600 的 socket，文件权限就是鉴权。
  try {
    return {
      ok: true,
      ticket: await issueCoreTicket({
        dataDir: dataDir(),
        origin: page?.origin ?? "",
        deviceName: deviceName(app.getLocale()),
      }),
    };
  } catch (thrown) {
    return ticketRefusal(thrown);
  }
}

/**
 * 只有那个稳定标记会传出去。core 写了什么在读到的地方就已经丢掉了，这里不许
 * 加回来。
 */
function ticketRefusal(thrown: unknown): NativeTicketAnswer {
  const reason =
    thrown instanceof Error && "reason" in thrown
      ? String((thrown as { reason: unknown }).reason)
      : "cliFailed";
  return {
    ok: false,
    error: ipcError(reason, `no native session ticket (${reason})`),
  };
}

/* ------------------------------- the quit path ---------------------------- */

let quitRequested = false;

async function requestQuit(): Promise<void> {
  if (!lifecycle.state.beginQuit()) return;
  quitRequested = true;
  const outcome = await runQuitSequence(
    lifecycle,
    runtime,
    runtime.owns() ? sessionHostRelease(dataDir()) : undefined,
  );
  if (!outcome.ok) {
    quitRequested = false;
    process.stderr.write(
      `Application shutdown incomplete: ${outcome.message}\n`,
    );
    revealWindow();
    const text = quitFailureDialog(outcome.message ?? "");
    dialog.showErrorBox(text.title, text.body);
    return;
  }
  markQuitting();
  // A global hotkey outlives the window but not the process, and the tray's
  // poll must not keep the loop alive past the last service stopping.
  releaseShortcuts();
  memoryPressure?.stop();
  destroyTray();
  app.quit();
}

/* --------------------------------- startup -------------------------------- */

/**
 * The startup order, and why it is this order.
 *
 * 1. The page source first. Everything downstream is derived from its origin:
 *    the Host's `--allow-origin`, the CSP, and the ticket the page will spend.
 * 2. The Host, configured with that origin. It runs in the background — a
 *    shell whose Host is down still opens a window and says so.
 * 3. The Runtime, awaited when this shell owns it, because its port is
 *    kernel-assigned and the page cannot be loaded before the answer exists.
 * 4. The transport snapshot, then the window. The page reads its Runtime base
 *    synchronously at module load, so it must be published before the load.
 */
async function start(): Promise<void> {
  traceLifecycle("setup");
  // Where the managed binaries are is Electron's answer, not an environment
  // variable's: a double-clicked application inherits nobody's shell.
  setPackagedShell(app.isPackaged);
  registerIpc();

  // Overlap independent startup I/O:
  // 1) `secretChannel(safeStorage)` + `installBrowser(...)` must finish before
  //    spawning core (their env vars travel into the child process).
  // 2) `startPageSource(...)` is independent of core spawn and can bind in
  //    parallel with both channel setup and core startup.
  const pagePromise = startPageSource(
    process.env.ELECTRON_RENDERER_URL,
    app.isPackaged,
    join(__dirname, "../renderer"),
    process.env.ARMADRA_DESKTOP_EXTERNAL_RENDERER === "1",
  );
  const [secrets, wiring] = await Promise.all([
    secretChannel(safeStorage),
    // The drive channel binds BEFORE the Runtime is spawned, because its address
    // and one-time token only reach the Runtime through that spawn's environment.
    // A shell that cannot bind it opens anyway: browser nodes then answer
    // `browser_unavailable`, which is a named absence rather than a broken window.
    // The downloads directory is Electron's answer, and only this file is in
    // a position to ask: a download a PERSON started goes there rather than
    // into the agent's staging queue (`shell-core/browser/downloads.ts`).
    bindDriveChannel(
      (downloads) => installBrowser(dataDir(), downloads),
      () => app.getPath("downloads"),
      (message) => process.stderr.write(message),
    ),
  ]);
  // core 拿不到 `safeStorage`，封与解经 fork 的 IPC 问这里（W-SECRETS）。
  setSecretChannel(secrets);
  if (wiring !== undefined) {
    setDriveEnvironment(wiring.driveAddress, wiring.driveToken);
    traceLifecycle("browser drive channel ready");
  }

  // Spawn core as early as possible so Node boot + DB open + socket bind overlap
  // with menu/tray/pressure setup and static page server binding.
  const owns = ownsRuntime(
    development,
    process.env.ARMADRA_DESKTOP_OWNS_RUNTIME,
  );
  const runtimeReady: Promise<string | undefined> = owns
    ? (() => {
        const address = ownedRuntimeAddress();
        runtime.start(address);
        return waitForRuntime(runtime, address)
          .then(() => runtime.announcedInstance())
          .catch((error) => {
            const message =
              error instanceof Error ? error.message : String(error);
            process.stderr.write(`${message}\n`);
            // A Runtime that never became ours is not a degraded window, it is a
            // window whose every request will fail (用户实测反馈 F1 was read as
            // "install failed, 404"). Say so where the user is looking.
            dialog.showErrorBox("Armadra 后台未就绪", message);
            return undefined;
          });
      })()
    : Promise.resolve(undefined);

  // The system integration (W2.1). All of it is installed before the window
  // exists: the intercept is a per-window hook, so registering it afterwards
  // would miss the first window, and the menu is process-wide.
  // `main`: a claimed chord is answered through `sendToWindow`, which only
  // reaches the main window; a per-source window keeps the page's own keys.
  onWindowCreated(installKeydownIntercept, "main");
  // 右键菜单：Electron 默认没有，选中的字与输入框里的剪切 / 复制 / 粘贴靠它。
  onWindowCreated(installTextContextMenu);
  // 新窗口（从 Dock 重建、按源另开）沿用页面最后一次送来的半透明开关。
  onWindowCreated((window) => applyToNewWindow(window));
  installApplicationMenu();
  // 系统内存压力（性能设计 A3）：只在等级变化时推给页面；页面重载会丢掉状态，
  // 所以每次载入完再补一次非 normal 的当前档。
  const pressure = watchMemoryPressure({
    send: (level) => sendToWindow(IPC.memoryPressure.channel, { level }),
  });
  memoryPressure = pressure;
  void pressure.tick();
  onWindowCreated((window) => {
    window.webContents.on("did-finish-load", () => {
      const level = pressure.current();
      if (level !== "normal") {
        window.webContents.send(IPC.memoryPressure.channel, { level });
      }
    });
  });
  // 托盘打 core 也带会话（契约 §3.2）：票经和页面同一条私有通道签，来源是
  // core 自己的回环基址，与页面的会话分开。
  const coreSession = new CoreSession({
    base: async () => (await transportEndpoints()).httpBase,
    ticket: async (origin) =>
      (
        await issueCoreTicket({
          dataDir: dataDir(),
          origin,
          deviceName: deviceName(app.getLocale()),
        })
      ).ticket,
  });
  coreFetch = (path, init) => coreSession.fetch(path, init);
  createTray({
    runtimeBase: async () => (await transportEndpoints()).httpBase,
    request: (path, init) => coreSession.fetch(path, init),
    quit: () => app.quit(),
  });

  page = await pagePromise;
  setPageUrl(page.url);
  // Only the Vite dev server serves inline scripts (the refresh preamble).
  applyContentSecurityPolicy(page.origin, {
    devServer: Boolean(process.env.ELECTRON_RENDERER_URL),
    connect: connectGrants,
    otherResponse: relayResponseHeaders,
  });
  installCertificatePinning();
  installRelayOriginRewrite();
  traceLifecycle(`page origin ${page.origin}`);

  // 自己起的 core 就绪后的实例号；没起来或不归这个壳管就没有。
  const ownInstance = await runtimeReady;

  // 自己起的 core：只认带着它宣告的实例号的那条记录，不用上一个被杀掉的 core 留下的（#485）。
  publishEndpoints(
    ownInstance === undefined
      ? await transportEndpoints()
      : await resolveOwnEndpoints(
          dataDir(),
          externalRuntimeBase(),
          ownInstance,
        ),
  );
  // 源表里记着的远程服务与源：CSP 与证书钉扎在页面载入前就位。零配置时表里
  // 只有本机，什么也不放行；读不到不挡窗口。
  await refreshRemoteTrust((path, init) => coreSession.fetch(path, init));
  void loadRenderer(createMainWindow());
}

// Must run before `app.whenReady()` resolves: Electron reads the process
// name for the Dock and the menu bar at ready time, so a call placed inside
// the callback below is already too late and the Dock keeps showing
// "Electron" for the rest of the run.
setApplicationName();

app.whenReady().then(() => {
  traceLifecycle("ready");
  // Development only — a packaged build's Dock icon and About panel icon
  // come from electron-builder's `mac.icon`, already inside the bundle;
  // `build/icons/` itself is not.
  if (development) {
    setDockIcon();
    setAboutPanel(iconPath());
  } else {
    setAboutPanel();
  }
  void start();
  traceLifecycle("enter event loop");

  // macOS: the dock icon reopens the window the close button only hid.
  app.on("activate", () => {
    traceLifecycle("reopen");
    revealWindow();
  });
});

app.on("before-quit", (event) => {
  if (lifecycle.state.canExit()) {
    traceLifecycle("exit");
    return;
  }
  traceLifecycle("exit requested; stopping services");
  // Nothing exits until the Host and the Runtime have both confirmed.
  event.preventDefault();
  if (!quitRequested) void requestQuit();
});

// Closing the last window is not quitting on any platform here: the Runtime,
// the Host and the user's terminals keep running, and the dock icon (macOS) or
// the tray (W2.1) brings the window back.
app.on("window-all-closed", () => {});

app.on("quit", () => {
  traceLifecycle("event loop returned");
});
