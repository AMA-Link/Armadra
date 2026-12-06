import * as React from "react";

import { PageCaGuide } from "../panels/settings/pages/gateway/CaInstallGuide";
import { ConnectScreen, type ConnectFailure } from "./ConnectScreen";
import {
  connectNative,
  connectWeb,
  connectNativeWithCode,
  connectWithCode,
  createRelayEnrollment,
  forgetConnection,
  openConnection,
} from "./connect";
import { connectOffer } from "./connect-offer";
import { loadConnections, renameConnection } from "./connections";
import type { Entry } from "./entry";
import { nativeBridge } from "./native-bridge";
import { mobileCredentialProvider } from "./credentials";
import { createServiceProbe, useServiceProbe } from "../services/probe";
import { loadRecent } from "../services/recent";
import { serviceRowOf } from "../services/rows";

export type ConnectEntry = Extract<Entry, { kind: "connect" }>;

/**
 * 连接页入口（Web / Native）：按需懒加载，桌面直连画布（`entry.kind === "app"`）
 * 不拉起连接页、CA 安装指南、扫码/配对码与服务探活代码。
 */
export function MobileConnectView({
  entry,
  onConnected,
}: {
  entry: ConnectEntry;
  onConnected: () => void;
}) {
  const relay = React.useMemo(() => createRelayEnrollment(), []);
  if (entry.mode === "web") {
    const done = (failure: ConnectFailure | null) => {
      if (failure === null) onConnected();
      return failure;
    };
    return (
      <ConnectScreen
        mode="web"
        origin={entry.origin}
        {...(entry.failure === undefined
          ? {}
          : { initialFailure: entry.failure })}
        caGuide={<PageCaGuide />}
        onConnect={async () => done(await connectWeb())}
        {...(entry.via === "code"
          ? {
              codeFirst: true,
              onCode: async (code: string) =>
                done(await connectWithCode(code, { mode: "web" })),
              onSignIn: onConnected,
            }
          : {})}
      />
    );
  }
  return <NativeConnect entry={entry} relay={relay} />;
}

/** 原生 App 的连接页：表非空是「选择服务」（A7-1），带在线状态。 */
function NativeConnect({
  entry,
  relay,
}: {
  entry: Extract<Entry, { kind: "connect"; mode: "native" }>;
  relay: ReturnType<typeof createRelayEnrollment>;
}) {
  const bridge = nativeBridge();
  const origin = entry.origin;
  // 改名只写连接表（契约 §61）：改完重读这张表，不重载页面。
  const [connections, setConnections] = React.useState(entry.connections);
  React.useEffect(() => setConnections(entry.connections), [entry.connections]);
  const rows = React.useMemo(() => {
    const recent = loadRecent();
    return (connections ?? []).map((row) => serviceRowOf(row, { recent }));
  }, [connections]);
  const probe = React.useMemo(() => {
    if (!connections || connections.length === 0) return null;
    const bases = new Map(
      connections.map((row) => [row.sourceId, row.baseUrl]),
    );
    return createServiceProbe((sourceId) => bases.get(sourceId) ?? "", {
      cloudAuth: mobileCredentialProvider().cloudAuth,
    });
  }, [connections]);
  const probed = useServiceProbe(rows, probe);
  return (
    <ConnectScreen
      mode="native"
      {...(origin ? { origin } : {})}
      {...(entry.link ? { initialLink: entry.link } : {})}
      {...(entry.join ? { autoJoin: true } : {})}
      {...(entry.failure ? { initialFailure: entry.failure } : {})}
      relay={relay}
      connections={rows}
      activeId={entry.activeId}
      recent={entry.recent ?? []}
      statuses={probed.statuses}
      signedOut={probed.signedOut}
      failedId={entry.failedId}
      manage={entry.manage === true}
      onOpen={(sourceId) => openConnection(sourceId)}
      onRename={(sourceId, label) => {
        renameConnection(sourceId, label);
        setConnections(loadConnections());
      }}
      onRemove={(sourceId) => {
        void forgetConnection(sourceId).then(() => {
          // 回到选择页（入口按这个片段进连接页）。
          history.replaceState(null, "", `${location.pathname}#connections`);
          location.reload();
        });
      }}
      canScan={bridge.canScan}
      onScan={() => bridge.scan()}
      onDeviceApproved={(listener) => bridge.onCloudDeviceApproved(listener)}
      onOffer={(payload) => connectOffer(payload, relay)}
      onConnect={(link) => connectNative(link)}
      // 配对码（契约 §24、§73）：人输配对卡上的地址；没钉过锚的首次连接走 PAKE。
      codeAddress
      onCode={(code: string, address: string) =>
        connectNativeWithCode(address, code)
      }
    />
  );
}
