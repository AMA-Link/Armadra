/**
 * 客户端源表与远程服务域（契约 §33，迁移 0039，平台规格 core 包 §1）。
 *
 * `sources.*` 的 procedure 都在这里登记；它们的旧路径（`/api/sources/*`）
 * 由 RPC 门面挂回同一份实现，路由表里那几条 handler 是门面没装时的回落，调的
 * 也是同一份。全部 owner 专用：读 `settings:read`，写 `settings:write`
 * （`http/route-scopes.ts`）。
 *
 * 装配只做一件事：upsert 本机那一行。不联网、不读凭据——远程服务不可达不会让
 * core 起不来，也不会拖慢任何一条本机 API（旁路保证）。
 */

import { hostname } from "node:os";

import { contract } from "@armadra/shared";

import { connectGrantsOf, providePageConnectGrants } from "../gateway/csp";
import { AccountsService } from "../identity/accounts";
import { cloudDomain, cloudProvider } from "../identity/cloud";
import { currentSubject, requestIdentity } from "../identity/gate";
import { disableLinkGuests } from "../identity/grant-sync";
import { IdentityStore } from "../identity/store";
import { CoreFailure, fail } from "../http/errors";
import { type DomainHandlers, registerProcedures } from "../http/rpc";
import type { CoreRequest, HandlerResult, RouteMatch } from "../http/router";
import type { CoreContext } from "../main";
import { secretsFor } from "../secrets";
import { currentHostName } from "../settings";
import { DeviceKey } from "../relay/e2e/device-key";
import { OutboundChannels } from "../relay/e2e/outbound";
import { linkApprover } from "../relay/e2e/pairing";
import { e2eDevices, e2eShareLinks } from "../relay/e2e/peer";
import { identityFingerprint } from "@armadra/platform-protocol/e2e";
import {
  networkTransport,
  pinnedAnchor,
  presentedAnchor,
  type Transport,
} from "./http-client";
import type { LinkSupport } from "../remote/paired-transport";
import { RemoteClient } from "./remote-client";
import { SourceSecrets } from "./secrets";
import { SourcesService } from "./service";
import { ShareLinks } from "./share-links";
import { type ChannelRequest, SourceClient } from "./source-client";
import { SourcesStore } from "./store";
import { workerEndpoint } from "./worker-endpoint";

export { SourcesService, parsePairLink } from "./service";
export { SourcesStore } from "./store";
export { SourceSecrets, sourceSecretName, remoteSecretName } from "./secrets";
export {
  networkTransport,
  normalizeFingerprint,
  normalizeOrigin,
} from "./http-client";
export type { Transport, OutboundRequest, OutboundAnswer } from "./http-client";

export interface SourcesInstallOptions {
  /** 换掉出站发送点（测试用假的远程服务与假 Gateway）。 */
  readonly transport?: Transport;
  readonly now?: () => number;
  /** 端到端通道（测试注入）；缺省只在真网络上开。 */
  readonly channels?: OutboundChannels;
  /** 测试的假对端：经中继的请求交给它（代替真的端到端通道）。 */
  readonly sealed?: ChannelRequest;
}

let assembled: SourcesService | undefined;
let outbound: OutboundChannels | undefined;

/** 本机作为客户端的端到端通道（`e2e.waitSource` 用）；没装是 `undefined`。 */
export function outboundChannels(): OutboundChannels | undefined {
  return outbound;
}

let linkSupport: LinkSupport | undefined;

/** 配对通道拨号要用的端点、对端调用与中转通道（契约 §144）；没装是 `undefined`。 */
export function sourceLinkClient(): LinkSupport | undefined {
  return linkSupport;
}

/** 这一轮 core 装好的源服务；A1-4 / A2-3 / A3-2 经它读源表。 */
export function sourcesDomain(): SourcesService | undefined {
  return assembled;
}

type Procedure = keyof typeof contract.sources;

interface StandardSchema {
  "~standard": {
    validate(
      value: unknown,
    ):
      | { value: unknown; issues?: undefined }
      | { issues: readonly { message: string }[] }
      | Promise<
          | { value: unknown; issues?: undefined }
          | { issues: readonly { message: string }[] }
        >;
  };
}

/** 回落 handler 的入参：路径参数 + JSON 体，按契约的入参 schema 校验。 */
async function inputOf(
  procedure: Procedure,
  match: RouteMatch,
  request: CoreRequest,
): Promise<unknown> {
  let body: unknown = {};
  if (request.body.byteLength > 0) {
    try {
      body = request.json();
    } catch {
      throw fail("bad_request", "请求体不是 JSON");
    }
  }
  const raw =
    typeof body === "object" && body !== null && !Array.isArray(body)
      ? { ...(body as Record<string, unknown>), ...match.params }
      : body;
  const schema = (
    contract.sources[procedure] as unknown as {
      "~orpc": { inputSchema?: StandardSchema };
    }
  )["~orpc"].inputSchema;
  if (schema === undefined) return raw;
  const result = await schema["~standard"].validate(raw);
  if (result.issues !== undefined) {
    throw fail("bad_request", "Input validation failed");
  }
  return result.value;
}

function failure(error: unknown): HandlerResult {
  if (error instanceof CoreFailure) {
    return {
      status: error.status,
      body: {
        code: error.code,
        message: error.message,
        ...(error.details === undefined ? {} : { details: error.details }),
      },
    };
  }
  return { status: 500, body: { code: "internal", message: "内部错误" } };
}

export function install(
  context: CoreContext,
  options: SourcesInstallOptions = {},
): SourcesService | undefined {
  if (!context.db.unified) {
    context.log.info("源表域未装配：统一库迁移尚未应用");
    return undefined;
  }
  const transport = options.transport ?? networkTransport;
  const identity = new IdentityStore(context.db.database);
  const device = {
    platform: context.platform.shell === "server" ? "server" : "desktop",
    name: (hostname().trim() || "Armadra").slice(0, 128),
  } as const;
  const secrets = new SourceSecrets(() => secretsFor(context).backend);
  const remote = new RemoteClient(transport, device);
  const store = new SourcesStore(context.db.database);
  // 经中继连别的电脑只走端到端通道（契约 §78）：会话绑本机设备钥，页面（桌面窗口，
  // 或经 Gateway 打开的服务器壳页面）经 `e2e.sign` 用同一把钥开自己的通道。测试的
  // 假对端由调用方给通道。
  const channels =
    options.channels ??
    (transport === networkTransport
      ? new OutboundChannels({
          deviceKey: new DeviceKey(() => secretsFor(context).backend),
          pins: {
            get: (sourceId) => store.identityPub(sourceId),
            set: (sourceId, pub) => store.setIdentityPub(sourceId, pub),
          },
          name: () => device.name,
          platform: "desktop",
          anchor: (url, fingerprint) => pinnedAnchor(url, fingerprint, 10_000),
        })
      : undefined);
  outbound = channels;
  const peer = new SourceClient(
    transport,
    options.sealed ??
      (channels === undefined
        ? undefined
        : (address, request) => channels.request(address, request)),
  );
  const service = new SourcesService({
    store,
    secrets,
    remote,
    peer,
    hostId: () => identity.hostId(),
    // 本机行的缺省名跟着「主机名称」（契约 §61）。
    hostLabel: currentHostName,
    log: context.log,
    cloud: () => {
      const cloud = cloudDomain();
      if (cloud === undefined) return undefined;
      // 登记、映射的「本人」：请求的主体；没有请求主体（桌面壳的本机动作）时是 owner。
      const who = () => {
        const id = requestIdentity()?.subject.principalId;
        return id === undefined || id === ""
          ? identity.transaction((tx) => tx.owner()?.principalId ?? "")
          : id;
      };
      return {
        registered: (issuer) => cloud.registered(issuer),
        revoke: (input) => cloud.revoke(input),
        register: (input) => cloud.register(input, who()),
        bind: (assertion) => cloud.bind(who(), assertion),
        sourceId: async () => (await cloud.status()).sourceId,
      };
    },
    // 只有真网络才探信任锚；测试的假对端不探。
    ...(transport === networkTransport
      ? { anchorProbe: (origin: string) => presentedAnchor(origin) }
      : {}),
    ...(options.now === undefined ? {} : { now: options.now }),
  });
  service.ensureLocal();
  assembled = service;
  linkSupport = {
    endpoint: (sourceId) => workerEndpoint(service, store, sourceId),
    peer,
    channels,
  };
  // 服务器壳的页面按源表放行要直接连的来源（契约 §88.1）：Gateway 每次发页面时现读。
  // 直连源的地址只给带 owner 会话的请求。
  providePageConnectGrants((owner) =>
    connectGrantsOf(service.pageConnectOrigins(owner)),
  );
  // 云登录域撤销登记时删中继侧的源记录要远程服务的会话，会话在这一域：挂过去
  // （契约 §31.4）。身份域在 DOMAINS 里排在前面，这里已经装好。
  cloudDomain()?.attachRelayCleaner((issuer, sourceId) =>
    service.removeRelaySource(issuer, sourceId),
  );

  // 分享链接（契约 §33.9）：本机邀请以当前请求的主体签发、作废（与
  // `accounts.invitations.*` 同一套权限）。
  const accounts = new AccountsService({ store: identity });
  const shareLinks = new ShareLinks({
    secrets,
    remote,
    access: (serviceId) => service.remoteEndpoint(serviceId),
    issuerOf: (serviceId) => service.remoteIssuer(serviceId),
    capabilities: (serviceId, options) =>
      service.remoteCapabilities(serviceId, options),
    registrations: () => {
      const cloud = cloudDomain();
      return cloud === undefined
        ? undefined
        : {
            registered: (issuer) => cloud.registered(issuer),
            sourceId: async () => (await cloud.status()).sourceId,
          };
    },
    invitations: () => ({
      issue: (input) => accounts.issueInvitation(currentSubject(), input),
      revoke: (invitationId) =>
        accounts.revokeInvitation(currentSubject(), invitationId),
      disableGuests: (issuer, linkId) =>
        disableLinkGuests(identity, Date.now(), currentSubject(), {
          provider: cloudProvider(issuer),
          linkId,
        }),
    }),
    log: context.log,
    ...(options.now === undefined ? {} : { now: options.now }),
    e2e: () => {
      const links = e2eShareLinks();
      const devices = e2eDevices();
      const cloud = cloudDomain();
      if (links === undefined || devices === undefined || cloud === undefined)
        return undefined;
      return {
        fingerprint: async () =>
          identityFingerprint(await cloud.identityPublicKey()),
        save: (row) =>
          links.save({ ...row, createdAtMs: Date.now(), revokedAtMs: 0 }),
        maxDevices: (linkId) => links.get(linkId)?.maxDevices ?? null,
        devices: (linkId) =>
          devices.store.countApprovedBy(linkApprover(linkId)),
        revoke: (linkId) => {
          links.revoke(linkId, Date.now());
          devices.revokeApprovedBy(linkApprover(linkId));
        },
      };
    },
  });

  const handlers = {
    list: () => service.list(),
    addDirect: (input) => service.addDirect(input),
    update: (input) => service.update(input),
    remove: (input) => service.remove(input.sourceId),
    forget: (input) => service.forget(input.sourceId),
    session: (input) =>
      service.session(
        input.sourceId,
        input.via,
        input.route,
        input.relogin === true,
      ),
    routePrefer: (input) => service.routePrefer(input),
    routeRemove: (input) => service.routeRemove(input),
    remoteAdd: (input) => service.remoteAdd(input),
    remoteDevicePoll: (input) => service.remoteDevicePoll(input.serviceId),
    remoteSpaces: (input) => service.remoteSpaces(input.serviceId),
    remoteRegister: (input) => service.remoteRegister(input),
    cloudAccess: (input) => service.console.access(input.serviceId),
    cloudGrantCreate: (input) => service.console.grantCreate(input),
    cloudGrantUpdate: (input) => service.console.grantUpdate(input),
    cloudGrantRevoke: (input) =>
      service.console.grantRevoke(input.serviceId, input.grantId),
    cloudInvite: (input) => service.console.invite(input),
    cloudTrustList: (input) => service.console.trustList(input.serviceId),
    cloudTrustReject: (input) =>
      service.console.trustReject(input.serviceId, input.requestId),
    remoteUpdate: (input) => service.remoteUpdate(input),
    remoteRemove: (input) => service.remoteRemove(input.serviceId),
    remoteSources: (input) => service.remoteSources(input.serviceId),
    mount: (input) => service.mount(input),
    remoteSession: (input) => service.remoteSession(input.serviceId),
    remoteLogout: (input) => service.remoteLogout(input.serviceId),
    remotePasswordChange: (input) => service.remotePasswordChange(input),
    mountByLink: (input) => service.mountByLink(input),
    shareLinks: (input) => shareLinks.list(input.serviceId),
    shareLinkCreate: (input) => shareLinks.create(input),
    shareLinkUrl: (input) => shareLinks.url(input.serviceId, input.linkId),
    shareLinkUpdate: (input) => shareLinks.updateLabel(input),
    shareLinkRevoke: (input) =>
      shareLinks.revoke(input.serviceId, input.linkId),
  } satisfies DomainHandlers<"sources">;
  registerProcedures(context.server, "sources", handlers);

  // 路由表里的同一批路径：RPC 门面没装时的回落，调的是同一份实现。
  const { router } = context.server;
  for (const [verb, procedure] of Object.entries(contract.sources)) {
    const legacy = (
      procedure as unknown as {
        "~orpc": { meta: { legacy?: { method: string; path: string } } };
      }
    )["~orpc"].meta.legacy;
    if (legacy === undefined) continue;
    const name = verb as Procedure;
    router.handle(legacy.method, legacy.path, async (match, request) => {
      try {
        const input = await inputOf(name, match, request);
        const handler = handlers[name] as (value: unknown) => Promise<unknown>;
        return { status: 200, body: await handler(input) };
      } catch (error) {
        return failure(error);
      }
    });
  }
  return service;
}
