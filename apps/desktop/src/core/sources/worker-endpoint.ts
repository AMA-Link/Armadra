/**
 * 配对通道要的地址与会话（契约 §143.4）。
 *
 * 只给我自己的、配对来的电脑（`origin = 'mine'` 且 `kind` 为 `direct` / `relayed`）。
 * 信任锚指纹跟着选中的那条路：直连取路由行的，中继取那条中继所属远程服务的
 * （`relayFingerprint`）。会话本身由 `SourcesService.session` 选路与换票。
 */

import { fail } from "../http/errors";
import type { SourceSession } from "@armadra/shared";
import { relayFingerprint } from "./relay-login";
import type { SourcesService } from "./service";
import type { SourceAddress } from "./source-client";
import type { SourcesStore } from "./store";

export async function workerEndpoint(
  service: SourcesService,
  store: SourcesStore,
  sourceId: string,
): Promise<{ address: SourceAddress; session: SourceSession }> {
  const row = store.get(sourceId);
  if (row === undefined) throw fail("not_found", "没有这个源");
  if (
    row.origin !== "mine" ||
    (row.kind !== "direct" && row.kind !== "relayed")
  ) {
    throw fail("conflict", "只有我自己的配对电脑能当执行主机");
  }
  const session = await service.session(sourceId);
  if (session.via === "direct") {
    return {
      session,
      address: {
        base: session.httpBase,
        fingerprint:
          store.route(sourceId, "direct", session.httpBase)?.fingerprint ?? "",
      },
    };
  }
  let fingerprint = "";
  for (const route of store.routes(sourceId)) {
    if (route.via !== "relayed" || route.cloudIssuer === "") continue;
    const remote = store.remoteByIssuer(route.cloudIssuer);
    if (remote === undefined) continue;
    fingerprint = relayFingerprint(session.httpBase, remote);
    if (fingerprint !== "") break;
  }
  return {
    session,
    address: {
      base: session.httpBase,
      fingerprint,
      relayToken: session.relayToken ?? "",
      sourceId,
    },
  };
}
