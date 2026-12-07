import { Skeleton } from "@/ui/skeleton";
import { RelayFormSkeleton } from "../shell/RelayFormSkeleton";
import * as React from "react";

import { App } from "../app/App";
import { syncDocumentPreferences, useT } from "../app/preferences-store";
import type { Entry } from "./entry";
import { GuestFrame } from "./GuestBar";
import { PushPermission } from "./PushPermission";
import { hostedRelay } from "../sources/hosted";
import { usePushOpen } from "./push-open";
import { usePushRotation } from "./push-rotation";
import { applyStoredOrientation } from "./orientation";

const ConsoleRoot = React.lazy(() => import("../cloud/ConsoleRoot"));
const HostRoot = React.lazy(() => import("../cloud/host/HostRoot"));
const JoinPage = React.lazy(() =>
  import("../shell/JoinPage").then((module) => ({ default: module.JoinPage })),
);
const NativeMfa = React.lazy(() =>
  import("./NativeMfa").then((module) => ({ default: module.NativeMfa })),
);
const RelaySignIn = React.lazy(() =>
  import("../shell/RelaySignIn").then((module) => ({
    default: module.RelaySignIn,
  })),
);
const MobileConnectView = React.lazy(() =>
  import("./MobileConnectView").then((module) => ({
    default: module.MobileConnectView,
  })),
);

/**
 * 入口分支（`main.tsx`）：连接页，或者画布本体加两样手机细节——推送权限提示
 * 、「点通知进焦点页」与推送令牌轮换后的重新登记。桌面窗口里 `entry` 恒为 `app`，这两样也不出现
 * （提示只在手机布局与原生 App 里问；深链只有通知会带来）。
 */
export function MobileRoot({ entry: initial }: { entry: Entry }) {
  const [entry, setEntry] = React.useState(initial);
  const [connected, setConnected] = React.useState(entry.kind === "app");
  // 记下的界面方向在第一屏就交给原生（#827），连接页也按它摆。
  React.useEffect(applyStoredOrientation, []);
  // 主题与语言写到文档上原本只由画布（App）做：连接页与分享链接落地页在它之前，
  // 自己跟上偏好（明暗、语言），进画布后交还给 App。
  React.useEffect(
    () => (connected ? undefined : syncDocumentPreferences()),
    [connected],
  );
  if (entry.kind === "host")
    return (
      <React.Suspense fallback={<EntrySkeleton />}>
        <HostRoot
          hostId={entry.hostId}
          {...(entry.workspaceId === undefined
            ? {}
            : { workspaceId: entry.workspaceId })}
        >
          <ConnectedApp />
        </HostRoot>
      </React.Suspense>
    );
  if (connected) return <ConnectedApp />;
  if (entry.kind === "console")
    return (
      <React.Suspense fallback={<EntrySkeleton />}>
        <ConsoleRoot onJoined={() => setConnected(true)} />
      </React.Suspense>
    );
  if (entry.kind === "join")
    return (
      <React.Suspense fallback={<EntrySkeleton />}>
        <JoinPage onJoined={() => setConnected(true)} />
      </React.Suspense>
    );
  if (entry.kind === "mfa") {
    return (
      <React.Suspense fallback={<EntrySkeleton />}>
        <NativeMfa
          challengeId={entry.challengeId}
          onSignedIn={() => setConnected(true)}
          onBack={() =>
            setEntry({ kind: "connect", mode: "native", origin: entry.origin })
          }
        />
      </React.Suspense>
    );
  }
  if (entry.kind === "relay") {
    const relay = hostedRelay();
    return relay === null ? (
      <EntrySkeleton />
    ) : (
      <React.Suspense fallback={<EntrySkeleton />}>
        <RelaySignIn relay={relay} onEntered={() => setConnected(true)} />
      </React.Suspense>
    );
  }
  if (entry.kind !== "connect") return <EntrySkeleton />;
  return (
    <React.Suspense fallback={<EntrySkeleton />}>
      <MobileConnectView entry={entry} onConnected={() => setConnected(true)} />
    </React.Suspense>
  );
}

/** 入口还认不出是哪一页：品牌位加连接表单的形状，不留整页空白。 */
function EntrySkeleton() {
  const t = useT();
  return (
    <main
      data-slot="entry-skeleton"
      className="flex min-h-[100dvh] w-full flex-col items-center bg-background pt-[max(var(--safe-top),15vh)] short:pt-[max(var(--safe-top),16px)] pr-[calc(1.5rem+var(--safe-right))] pl-[calc(1.5rem+var(--safe-left))]"
    >
      <div className="flex w-full max-w-sm flex-col gap-(--space-section)">
        <div className="flex flex-col items-center gap-3">
          <Skeleton className="size-12 rounded-panel" />
          <Skeleton className="h-(--row-h) w-48" />
        </div>
        <RelayFormSkeleton label={t("state.loading")} />
      </div>
    </main>
  );
}

function ConnectedApp() {
  usePushOpen();
  usePushRotation();
  // 画布里要管理连接（设置页的入口、通知）：把地址改成 `#connections` 即回连接页。
  React.useEffect(() => {
    const open = () => {
      if (location.hash === "#connections") location.reload();
    };
    window.addEventListener("hashchange", open);
    return () => window.removeEventListener("hashchange", open);
  }, []);
  return (
    <>
      <GuestFrame>
        <App />
      </GuestFrame>
      <PushPermission />
    </>
  );
}
