import * as React from "react";

type Page = () => React.ReactElement | null;

/**
 * 每一页按需懒加载：打开设置只拉当前分区，不再把 21 页的表单、表格与图表
 * 一次打进 `SettingsDialog`。包成函数组件以保持 `typeof SECTION_PAGES[id] === "function"`。
 */
function lazyPage(
  loader: () => Promise<{ default: React.ComponentType }>,
): Page {
  const Lazy = React.lazy(loader);
  return function LazySettingsPage() {
    return React.createElement(Lazy);
  };
}

/** 分区 id → 页面。顺序由 `nav.ts` 决定，这里只管挂组件；一页一个组件。 */
export const SECTION_PAGES: Readonly<Record<string, Page>> = {
  defaults: lazyPage(() =>
    import("./DefaultsPage").then((m) => ({ default: m.DefaultsPage })),
  ),
  general: lazyPage(() =>
    import("./GeneralPage").then((m) => ({ default: m.GeneralPage })),
  ),
  notifications: lazyPage(() =>
    import("./NotificationsPage").then((m) => ({
      default: m.NotificationsPage,
    })),
  ),
  whiteboard: lazyPage(() =>
    import("./WhiteboardPage").then((m) => ({ default: m.WhiteboardPage })),
  ),
  terminalLook: lazyPage(() =>
    import("./TerminalLookPage").then((m) => ({ default: m.TerminalLookPage })),
  ),
  browser: lazyPage(() =>
    import("./BrowserPage").then((m) => ({ default: m.BrowserPage })),
  ),
  keybindings: lazyPage(() =>
    import("./KeybindingsPage").then((m) => ({ default: m.KeybindingsPage })),
  ),
  agents: lazyPage(() =>
    import("./AgentsPage").then((m) => ({ default: m.AgentsPage })),
  ),
  customAgents: lazyPage(() =>
    import("./CustomAgentsPage").then((m) => ({ default: m.CustomAgentsPage })),
  ),
  sessions: lazyPage(() =>
    import("./SessionsPage").then((m) => ({ default: m.SessionsPage })),
  ),
  credentials: lazyPage(() =>
    import("./CredentialsPage").then((m) => ({ default: m.CredentialsPage })),
  ),
  usage: lazyPage(() =>
    import("./UsagePage").then((m) => ({ default: m.UsagePage })),
  ),
  workspace: lazyPage(() =>
    import("./WorkspacePage").then((m) => ({ default: m.WorkspacePage })),
  ),
  archive: lazyPage(() =>
    import("./ArchivePage").then((m) => ({ default: m.ArchivePage })),
  ),
  service: lazyPage(() =>
    import("./ServicePage").then((m) => ({ default: m.ServicePage })),
  ),
  machines: lazyPage(() =>
    import("./MachinesPage").then((m) => ({ default: m.MachinesPage })),
  ),
  forge: lazyPage(() =>
    import("./ForgePage").then((m) => ({ default: m.ForgePage })),
  ),
  remoteAccess: lazyPage(() =>
    import("./remote-access/RemoteAccessPage").then((m) => ({
      default: m.RemoteAccessPage,
    })),
  ),
  security: lazyPage(() =>
    import("./security/SecurityPage").then((m) => ({
      default: m.SecurityPage,
    })),
  ),
  accounts: lazyPage(() =>
    import("./AccountsSharingPage").then((m) => ({
      default: m.AccountsSharingPage,
    })),
  ),
  about: lazyPage(() =>
    import("./AboutPage").then((m) => ({ default: m.AboutPage })),
  ),
};
