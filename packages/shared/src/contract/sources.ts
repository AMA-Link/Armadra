import {
  clientSourceSchema as protocolClientSourceSchema,
  mountInputSchema,
  remoteAddInputSchema as protocolRemoteAddInputSchema,
  remoteAddOutputSchema as protocolRemoteAddOutputSchema,
  remoteDevicePollOutputSchema,
  remoteServiceSchema as protocolRemoteServiceSchema,
  remoteSessionOutputSchema,
  remoteSourceSummarySchema,
  remoteSourcesOutputSchema,
  serviceIdInputSchema,
  sourceIdInputSchema,
  sourcesAddDirectInputSchema,
  sourcesListOutputSchema as protocolSourcesListOutputSchema,
  sourcesSessionInputSchema as protocolSourcesSessionInputSchema,
  sourcesSessionOutputSchema,
  sourcesUpdateInputSchema,
  viaSchema,
} from "@armadra/platform-protocol/core-api";
import { z } from "zod";

import { type ErrorCode, errors } from "./errors.js";
import { meta, oc } from "./meta.js";
import { lazySchema } from "../lazy-schema.js";

/**
 * `sources.*`（契约 §33）：这台 core 作为「客户端宿主」记住的别的源，以及它
 * 登记过 / 能登录的远程服务。全部 owner 专用：读 `settings:read`，写
 * `settings:write`。
 *
 * 出入参就是协议包 `@armadra/platform-protocol/core-api` 的那一组 schema 对象
 * （cloud 仓与这里同一份，不另抄）；长度、地址、指纹这些语义检查在 core 的域里。
 * 凭据只在 core 的 SecretStore，答案里只有 `hasCredentials`——刷新令牌、口令从不
 * 出现在任何出参里。
 */

/**
 * 一台主机的一条到达方式（契约 §55，迁移 0044）：直连 Gateway 或经某个中继。
 * `origin` 是直连的 Gateway 来源或中继来源；没有凭据，只有地址与时刻。
 */
export const clientSourceRouteSchema = lazySchema(() =>
  z.object({
    via: viaSchema,
    origin: z.string(),
    cloudIssuer: z.string(),
    fingerprint: z.string(),
    preferred: z.boolean(),
    lastOkAtMs: z.number().int(),
  }),
);

/** 源的归属（契约 §68）。 */
export const sourceOriginSchema = lazySchema(() => z.enum(["mine", "shared"]));

/** 分享给我的角色（契约 §68）；空串 = 未知。 */
export const sourceShareRoleSchema = lazySchema(() =>
  z.enum(["", "viewer", "editor", "operator", "driver"]),
);

/**
 * 源表的一行：协议包的形状加 `routes`（§55）。原有的地址字段照旧，是首选路由的
 * 镜像。协议包是 cloud 仓的，这一处追加只在 core 契约里，字段逐个沿用协议包的。
 */
export const clientSourceSchema = lazySchema(() =>
  protocolClientSourceSchema.extend({
    routes: z.array(clientSourceRouteSchema),
    /**
     * 服务端报的名字（契约 §61，迁移 0046）：直连主机 hello 的 `hostName`、远程服务
     * 目录里的源名称、本机的「主机名称」。`label ≠ defaultLabel` 即本机改过名。
     */
    defaultLabel: z.string(),
    /**
     * 归属（契约 §68，迁移 0047）：`mine` = 我自己的电脑（本机、配对、用自己的账号挂上），
     * `shared` = 别人经分享链接给我的（`sources.mountByLink`）。
     */
    origin: sourceOriginSchema,
    /** §68：分享方报的主人名字；`mine` 与旧对端是空串。 */
    ownerLabel: z.string(),
    /** §68：分享给我的角色；空串 = 未知或 `mine`。只作展示，权限由分享方判定。 */
    shareRole: sourceShareRoleSchema,
    /** §68：分享到期的时刻；0 = 未知、不过期或 `mine`。 */
    shareExpiresAtMs: z.number().int(),
    /** §86（迁移 0054）：分享经由的团队；个人分享、`mine` 与旧对端是空串。 */
    teamId: z.string(),
    teamName: z.string(),
    /**
     * §80：本机经端到端通道连过这台时钉住的对端身份公钥（base64url）；没钉过是空串。
     * 别的设备经本机的通道读它，就不必对这台电脑做 TOFU（背书）。
     */
    identityPub: z.string(),
  }),
);

/** 远程服务一行：协议包的形状加 `defaultLabel`（§61，platform.info 的 `name`）。 */
export const remoteServiceSchema = lazySchema(() =>
  protocolRemoteServiceSchema.extend({
    defaultLabel: z.string(),
    /**
     * §68：分享链接建的访客行（个人中转、没有账号）。它存着访客的刷新令牌、换票要用，
     * 不能删；账号列表据此把它藏起来。
     */
    guest: z.boolean(),
  }),
);

/**
 * `sources.remoteAdd` 的入参：协议包的形状，个人中转那支加可选的 `challengeToken`
 * （§62）——远程服务的 `platform.info.challenge` 要求挑战时，挑战组件交回的一次性令牌。
 */
export const remoteAddInputSchema = lazySchema(() => {
  const [personalAddInput, saasAddInput] = protocolRemoteAddInputSchema.options;
  return z.discriminatedUnion("kind", [
    personalAddInput.extend({
      challengeToken: z.string().max(2048).optional(),
    }),
    saasAddInput,
  ]);
});

/**
 * SaaS 设备码登录的待办（§33.11）：只含给人看的部分。`deviceCode` 秘密留在 core 内存，
 * 不进任何答案；`intervalMs` 是服务端要求的最短轮询间隔。
 */
export const remoteDeviceCodeSchema = lazySchema(() =>
  z.object({
    userCode: z.string(),
    verificationUrl: z.string(),
    expiresAtMs: z.number().int(),
    // 协议包 0.10.0 的设备码没有这一项；core 总会带上，页面缺省按 5 秒轮询。
    intervalMs: z.number().int().optional(),
  }),
);

export const remoteAddOutputSchema = lazySchema(() =>
  protocolRemoteAddOutputSchema.extend({
    remote: remoteServiceSchema,
    next: z.union([
      z.literal("ready"),
      z.object({ deviceCode: remoteDeviceCodeSchema }),
    ]),
  }),
);

/** `me.spaces` 的一行（§33.11）：个人空间，或所属的一个团队与我在其中的角色。 */
export const remoteSpaceSchema = lazySchema(() =>
  z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("personal"), plan: z.string() }),
    z.object({
      kind: z.literal("team"),
      teamId: z.string(),
      slug: z.string(),
      name: z.string(),
      role: z.string(),
      plan: z.string(),
    }),
  ]),
);

export const remoteSpacesOutputSchema = lazySchema(() =>
  z.object({
    spaces: z.array(remoteSpaceSchema),
  }),
);

/** `sources.remoteRegister`（§33.11）：登记到所选空间。 */
export const remoteRegisterInputSchema = lazySchema(() =>
  z.object({
    serviceId: serviceIdInputSchema.shape.serviceId,
    space: z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("personal") }),
      z.object({ kind: z.literal("team"), teamId: z.string().min(1).max(128) }),
    ]),
    label: z.string().max(128).optional(),
  }),
);

export const remoteRegisterOutputSchema = lazySchema(() =>
  z.object({
    remote: remoteServiceSchema,
    sourceId: z.string(),
  }),
);

/** 主机角色四档（cloud-api §24）。 */
export const cloudRoleSchema = lazySchema(() =>
  z.enum(["viewer", "editor", "operator", "driver"]),
);

/** 授予的主体（cloud-api §24）。 */
export const cloudSubjectSchema = lazySchema(() =>
  z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("team"), teamId: z.string() }),
    z.object({ kind: z.literal("member"), accountId: z.string() }),
    z.object({ kind: z.literal("group"), groupId: z.string() }),
    z.object({ kind: z.literal("guest"), accountId: z.string() }),
  ]),
);

/** 一条授予：`workspaceIds` 空 = 整台主机；`expiresAtMs` 空 = 不过期。 */
export const cloudGrantSchema = lazySchema(() =>
  z.object({
    grantId: z.string(),
    subject: cloudSubjectSchema,
    role: cloudRoleSchema,
    workspaceIds: z.array(z.string()),
    expiresAtMs: z.number().int().nullable(),
  }),
);

/** 授予的目标：团队成员或访客（团队全员与分组不在分享弹层里发）。 */
export const cloudGrantTargetSchema = lazySchema(() =>
  z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("member"), accountId: z.string().min(1) }),
    z.object({ kind: z.literal("guest"), accountId: z.string().min(1) }),
  ]),
);

const cloudWorkspaceIds = lazySchema(() =>
  z.array(z.string().min(1).max(128)).max(64),
);

/** 本机登记到的空间（`sources.get` 的 `space`）。 */
export const cloudHostSpaceSchema = lazySchema(() =>
  z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("personal") }),
    z.object({ kind: z.literal("team"), teamId: z.string() }),
  ]),
);

/** `sources.cloudAccess`（§33.12）：本机在这个 Armadra 云上的授予与可授予的成员。 */
export const cloudAccessOutputSchema = lazySchema(() =>
  z.object({
    sourceId: z.string(),
    space: cloudHostSpaceSchema,
    /** 团队主机是否允许访客；个人空间恒为 true。关着时邀请非成员会被拒。 */
    allowGuests: z.boolean(),
    /** 当前账号能不能管这台主机的授予与邀请；不能时 `grants` 与 `members` 为空。 */
    canManage: z.boolean(),
    members: z.array(
      z.object({
        accountId: z.string(),
        email: z.string(),
        displayName: z.string(),
        role: z.string(),
      }),
    ),
    grants: z.array(cloudGrantSchema),
  }),
);

export const cloudGrantCreateInputSchema = lazySchema(() =>
  z.object({
    serviceId: serviceIdInputSchema.shape.serviceId,
    subject: cloudGrantTargetSchema,
    role: cloudRoleSchema,
    workspaceIds: cloudWorkspaceIds,
    expiresAtMs: z.number().int().optional(),
  }),
);

/** 改一条授予：角色必给；`workspaceIds` / `expiresAtMs` 给了才改（`expiresAtMs: null` = 不过期）。 */
export const cloudGrantUpdateInputSchema = lazySchema(() =>
  z.object({
    serviceId: serviceIdInputSchema.shape.serviceId,
    grantId: z.string().min(1).max(128),
    role: cloudRoleSchema,
    workspaceIds: cloudWorkspaceIds.optional(),
    expiresAtMs: z.number().int().nullable().optional(),
  }),
);

export const cloudGrantRefInputSchema = lazySchema(() =>
  z.object({
    serviceId: serviceIdInputSchema.shape.serviceId,
    grantId: z.string().min(1).max(128),
  }),
);

export const cloudInviteInputSchema = lazySchema(() =>
  z.object({
    serviceId: serviceIdInputSchema.shape.serviceId,
    email: z.string().min(3).max(320),
    role: cloudRoleSchema,
    workspaceIds: cloudWorkspaceIds,
    expiresAtMs: z.number().int().optional(),
  }),
);

/**
 * 待信任的新设备（cloud-api §31 `trust.list`）；没有校验码。`pendingId` 是主机 core 上这条待确认
 * 设备的号（`devices.approve` 的入参，不是 `requestId`），云端 0.11 起可选下发（协议包 0.11.0 的
 * `trustRequestSchema` 已带上，AMA-Link/armadra-cloud#126）。core 对页面的形状比协议宽：`email` 为空
 * 时给空串、`device.platform` 不限枚举（`RemoteClient.trustRequests` 逐字段读），所以不直接复用。
 */
export const cloudTrustRequestSchema = lazySchema(() =>
  z.object({
    requestId: z.string(),
    sourceId: z.string(),
    sourceName: z.string(),
    teamId: z.string().nullable(),
    member: z.object({
      accountId: z.string(),
      email: z.string(),
      displayName: z.string(),
    }),
    device: z.object({ name: z.string(), platform: z.string() }),
    requestedAtMs: z.number().int(),
    expiresAtMs: z.number().int(),
    pendingId: z.string().min(1).optional(),
  }),
);

export const cloudTrustRejectInputSchema = lazySchema(() =>
  z.object({
    serviceId: serviceIdInputSchema.shape.serviceId,
    requestId: z.string().min(1).max(128),
  }),
);

export const sourcesListOutputSchema = lazySchema(() =>
  protocolSourcesListOutputSchema.extend({
    sources: z.array(clientSourceSchema),
    remotes: z.array(remoteServiceSchema),
  }),
);

/** `sources.remoteUpdate`（§61）：改远程服务的显示名；空串恢复缺省名。 */
export const remoteUpdateInputSchema = lazySchema(() =>
  z.object({
    serviceId: serviceIdInputSchema.shape.serviceId,
    label: z.string().max(256),
  }),
);

/**
 * `sources.remotePasswordChange`（§63）：改远程服务账号的口令。`password` 是旧口令；
 * 远程服务要求挑战时带 `challengeToken`（同 §62）。口令不存、不记。
 */
export const remotePasswordChangeInputSchema = lazySchema(() =>
  z.object({
    serviceId: serviceIdInputSchema.shape.serviceId,
    password: z.string().min(1).max(1024),
    newPassword: z.string().min(1).max(1024),
    challengeToken: z.string().max(2048).optional(),
  }),
);

/** 一条路的标识：`(via, origin)`。 */
export const sourceRouteRefSchema = lazySchema(() =>
  z.object({
    via: viaSchema,
    origin: z.string().min(1).max(2048),
  }),
);

/**
 * `sources.session` 的入参：协议包的形状加可选的 `route`（§55）与 `relogin`（§88.2：
 * 跳过刷新，带旧刷新令牌经中继重登）。
 */
export const sourcesSessionInputSchema = lazySchema(() =>
  protocolSourcesSessionInputSchema.extend({
    route: sourceRouteRefSchema.optional(),
    relogin: z.literal(true).optional(),
  }),
);

export const sourceRouteInputSchema = lazySchema(() =>
  sourceRouteRefSchema.extend({
    sourceId: sourceIdInputSchema.shape.sourceId,
  }),
);

export { remoteSourceSummarySchema };
export const sourceSessionSchema = sourcesSessionOutputSchema;

const empty = lazySchema(() => z.object({}));

const read = (path: string, method: "GET" | "POST" = "GET") =>
  meta({
    scope: "settings:read",
    since: "1.3",
    contract: "§33.1",
    legacy: { method, path },
  });

const write = (
  section: "§33.1" | "§33.2" | "§33.6" | "§33.7" | "§33.9",
  method: "POST" | "PUT" | "DELETE",
  path: string,
) =>
  meta({
    scope: "settings:write",
    since: "1.3",
    contract: section,
    legacy: { method, path },
  });

const denied = errors.pick("unauthenticated", "forbidden");

/** §33.12 各条共用的错误：登录与连接类加云端对授予、邀请、信任的拒绝。 */
const cloudBaseErrors = errors.pick(
  "bad_request",
  "rate_limited",
  "source_unauthorized",
  "source_unreachable",
  "not_implemented",
  "source_access_denied",
  "team_role_insufficient",
  "team_policy_denied",
  "guests_disabled",
  "team_deleted",
);

const cloudErrors = <const K extends ErrorCode>(...extra: readonly K[]) => ({
  ...cloudBaseErrors,
  ...errors.pick(...extra),
});

const cloudMeta = (scope: "settings:read" | "settings:write") =>
  meta({ scope, since: "1.51", contract: "§33.12" });

/**
 * `sources.mountByLink` 的入参（契约 §33.7）：分享链接原样交给 core——网页链接
 * `<issuer>/j/<linkId>#<秘密>.<邀请令牌>` 或深链 `armadra://join?…`。协议包里
 * 还没有这一条，形状在这里定义；`fingerprint` 是首次核对过的签发方指纹。
 */
export const mountByLinkInputSchema = lazySchema(() =>
  z.object({
    url: z.string().min(1).max(4096),
    fingerprint: z.string().optional(),
    label: z.string().optional(),
  }),
);

/**
 * 分享链接（契约 §33.9）：本机经一个远程服务发出的 `source_invite` 链接。`state`
 * 由 core 按远程服务的记录算：撤销 > 过期 > 用尽 > 生效。`copyable` 表示本机还
 * 存着带片段的整条链接（只有生效中的才存）；整条链接只经 `shareLinkUrl` 与创建的
 * 答案出来，列表里没有。
 */
export const shareLinkStateSchema = lazySchema(() =>
  z.enum(["active", "expired", "exhausted", "revoked"]),
);

/**
 * 分享范围（契约 §60）：整台主机、一个工作空间、或那个工作空间里的一个会话
 * （只读）。缺省 = 工作空间（§33.9 的旧行为）。
 */
export const shareTargetSchema = lazySchema(() =>
  z.enum(["host", "workspace", "session"]),
);

export const shareLinkSchema = lazySchema(() =>
  z.object({
    linkId: z.string(),
    label: z.string(),
    role: z.string(),
    /** 链接背后那张邀请指向的工作空间；本机没有记录、或分享整台时为空串。 */
    workspaceId: z.string(),
    /** §60：分享范围；本机没有记录时不出现（当作工作空间）。 */
    target: shareTargetSchema.optional(),
    /** §60：`target = session` 时的会话 id。 */
    sessionId: z.string().optional(),
    /** §60：只读（会话分享总是只读）。 */
    readOnly: z.boolean().optional(),
    createdAtMs: z.number().int(),
    expiresAtMs: z.number().int(),
    uses: z.number().int(),
    maxUses: z.number().int().nullable(),
    revokedAtMs: z.number().int().nullable(),
    state: shareLinkStateSchema,
    copyable: z.boolean(),
    /** §80：经这条链接绑定的访客设备数（已信任与待确认）。 */
    devices: z.number().int(),
    /** §80：访客设备数上限；`null` = 不限。缺省等于 `maxUses`。 */
    maxDevices: z.number().int().nullable(),
  }),
);

/** 一条链接最多可用的次数（与 core 邀请的 `maxUses` 上限相同）。 */
export const SHARE_LINK_MAX_USES = 1000;

const shareLinkRefSchema = lazySchema(() =>
  z.object({
    serviceId: z.string(),
    linkId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  }),
);

/** 改一条链接的备注（§33.10）：只改远程服务上的 `label`，空串清掉。 */
export const shareLinkUpdateInputSchema = lazySchema(() =>
  shareLinkRefSchema.extend({
    label: z.string().max(128),
  }),
);

export const shareLinkCreateInputSchema = lazySchema(() =>
  z.object({
    serviceId: z.string(),
    /** `target = host` 时为空串；其余必填（§60，core 答 `bad_request`）。 */
    workspaceId: z.string().max(256),
    /** §60：缺省 `workspace`。 */
    target: shareTargetSchema.optional(),
    /** §60：`target = session` 时必填。 */
    sessionId: z.string().min(1).max(256).optional(),
    /** §60：只读；`viewer` 之外的角色压成 `viewer`。会话分享总是只读。 */
    readOnly: z.boolean().optional(),
    role: z.string(),
    ttlMs: z.number().int().positive(),
    maxUses: z.number().int().min(1).max(SHARE_LINK_MAX_USES),
    label: z.string().max(128).optional(),
  }),
);

export const sources = {
  list: oc
    .input(lazySchema(() => empty.optional()))
    .output(sourcesListOutputSchema)
    .errors(denied)
    .meta(read("/api/sources")),
  /** core 代页面完成配对（`POST <origin>/api/identity/pair`），存刷新令牌。 */
  addDirect: oc
    .input(sourcesAddDirectInputSchema)
    .output(clientSourceSchema)
    .errors({
      ...denied,
      ...errors.pick(
        "bad_request",
        "address_invalid",
        "address_https_only",
        "address_plaintext_loopback_only",
        "address_has_credentials",
        "fingerprint_invalid",
        "conflict",
        "source_unreachable",
        "source_unauthorized",
        "fingerprint_mismatch",
      ),
    })
    .meta(write("§33.1", "POST", "/api/sources/direct")),
  update: oc
    .input(sourcesUpdateInputSchema)
    .output(clientSourceSchema)
    .errors({
      ...denied,
      ...errors.pick(
        "bad_request",
        "address_invalid",
        "address_https_only",
        "address_plaintext_loopback_only",
        "address_has_credentials",
        "not_found",
      ),
    })
    .meta(write("§33.1", "PUT", "/api/sources/{sourceId}")),
  /** 删行 + 删 SecretStore；`local` 行答 `conflict`。 */
  remove: oc
    .input(sourceIdInputSchema)
    .output(empty)
    .errors({ ...denied, ...errors.pick("not_found", "conflict") })
    .meta(write("§33.1", "DELETE", "/api/sources/{sourceId}")),
  /** 只删凭据，保留行（「断开」）。 */
  forget: oc
    .input(sourceIdInputSchema)
    .output(empty)
    .errors({ ...denied, ...errors.pick("not_found", "conflict") })
    .meta(write("§33.1", "POST", "/api/sources/{sourceId}/forget")),
  /** 用刷新令牌换一对新令牌（旋转写回），答访问令牌与该走的地址。 */
  session: oc
    .input(sourcesSessionInputSchema)
    .output(sourceSessionSchema)
    .errors({
      ...denied,
      ...errors.pick(
        "not_found",
        "conflict",
        "source_unauthorized",
        "source_unreachable",
        // §88.2：`relogin` 指定直连；断言被拒（`details.reason = hostOutdated` 是版本门）。
        "bad_request",
        "source_access_denied",
      ),
      // 经端到端通道（契约 §78）：待对端主人核对（`details: { pendingId, sas }`）、被拒、身份变了。
      ...errors.pick("device_pending", "device_rejected", "identity_changed"),
    })
    .meta(write("§33.1", "POST", "/api/sources/{sourceId}/session")),
  /** 设为首选的路（§55）：镜像随之改写。 */
  routePrefer: oc
    .input(sourceRouteInputSchema)
    .output(clientSourceSchema)
    .errors({ ...denied, ...errors.pick("not_found", "conflict") })
    .meta(
      meta({
        scope: "settings:write",
        since: "1.27",
        contract: "§55.2",
        legacy: {
          method: "POST",
          path: "/api/sources/{sourceId}/routes/prefer",
        },
      }),
    ),
  /** 删一条路与它的凭据（§55）；最后一条答 `conflict`（删源用 `remove`）。 */
  routeRemove: oc
    .input(sourceRouteInputSchema)
    .output(clientSourceSchema)
    .errors({ ...denied, ...errors.pick("not_found", "conflict") })
    .meta(
      meta({
        scope: "settings:write",
        since: "1.27",
        contract: "§55.2",
        legacy: {
          method: "POST",
          path: "/api/sources/{sourceId}/routes/remove",
        },
      }),
    ),
  remoteAdd: oc
    .input(remoteAddInputSchema)
    .output(remoteAddOutputSchema)
    .errors({
      ...denied,
      ...errors.pick(
        "bad_request",
        "conflict",
        "address_invalid",
        "address_https_only",
        "address_plaintext_loopback_only",
        "address_has_credentials",
        "fingerprint_invalid",
        "credentials_invalid",
        "account_locked",
        "rate_limited",
        "fingerprint_mismatch",
        "challenge_required",
        "challenge_invalid",
        "source_unreachable",
        "not_implemented",
      ),
    })
    .meta(write("§33.2", "POST", "/api/sources/remotes")),
  remoteDevicePoll: oc
    .input(serviceIdInputSchema)
    .output(remoteDevicePollOutputSchema)
    .errors({
      ...denied,
      ...errors.pick(
        "not_found",
        "rate_limited",
        "source_unreachable",
        "not_implemented",
      ),
    })
    .meta(write("§33.2", "POST", "/api/sources/remotes/{serviceId}/poll")),
  /** Armadra 云：登录后可登记的空间（`me.spaces`，§33.11）。 */
  remoteSpaces: oc
    .input(serviceIdInputSchema)
    .output(remoteSpacesOutputSchema)
    .errors({
      ...denied,
      ...errors.pick(
        "not_found",
        "source_unauthorized",
        "source_unreachable",
        "not_implemented",
      ),
    })
    .meta(
      meta({
        scope: "settings:read",
        since: "1.50",
        contract: "§33.11",
        legacy: {
          method: "GET",
          path: "/api/sources/remotes/{serviceId}/spaces",
        },
      }),
    ),
  /** Armadra 云：按所选空间取注册令牌并把本机登记进去（§33.11）。 */
  remoteRegister: oc
    .input(remoteRegisterInputSchema)
    .output(remoteRegisterOutputSchema)
    .errors({
      ...denied,
      ...errors.pick(
        "bad_request",
        "not_found",
        "conflict",
        "rate_limited",
        "limit_reached",
        "source_unauthorized",
        "source_unreachable",
        "cloud_already_registered",
        "cloud_issuer_mismatch",
        "registration_token_invalid",
        "protocol_unsupported",
        "email_unverified",
        "team_role_insufficient",
        "team_policy_denied",
        "host_registration_disabled",
        "team_suspended",
        "team_deleted",
        "not_implemented",
      ),
    })
    .meta(
      meta({
        scope: "settings:write",
        since: "1.50",
        contract: "§33.11",
        legacy: {
          method: "POST",
          path: "/api/sources/remotes/{serviceId}/register",
        },
      }),
    ),
  /** Armadra 云：本机主机的授予、可授予的团队成员与主机设置（§33.12）。 */
  cloudAccess: oc
    .input(serviceIdInputSchema)
    .output(cloudAccessOutputSchema)
    .errors({ ...denied, ...cloudErrors("not_found", "conflict") })
    .meta(cloudMeta("settings:read")),
  /** Armadra 云：给成员 / 访客发一条授予（`grants.create`，§33.12）。 */
  cloudGrantCreate: oc
    .input(cloudGrantCreateInputSchema)
    .output(lazySchema(() => z.object({ grant: cloudGrantSchema })))
    .errors({
      ...denied,
      ...cloudErrors("conflict", "limit_reached", "email_unverified"),
    })
    .meta(cloudMeta("settings:write")),
  /** Armadra 云：改一条授予的角色（`grants.update`）。 */
  cloudGrantUpdate: oc
    .input(cloudGrantUpdateInputSchema)
    .output(lazySchema(() => z.object({ grant: cloudGrantSchema })))
    .errors({ ...denied, ...cloudErrors("not_found") })
    .meta(cloudMeta("settings:write")),
  /** Armadra 云：撤销一条授予（`grants.revoke`）。 */
  cloudGrantRevoke: oc
    .input(cloudGrantRefInputSchema)
    .output(empty)
    .errors({ ...denied, ...cloudErrors("not_found") })
    .meta(cloudMeta("settings:write")),
  /** Armadra 云：按邮箱发主机邀请（`invitations.create`，`kind = host`）。 */
  cloudInvite: oc
    .input(cloudInviteInputSchema)
    .output(
      lazySchema(() =>
        z.object({
          invitation: z.object({
            invitationId: z.string(),
            email: z.string(),
            expiresAtMs: z.number().int(),
          }),
        }),
      ),
    )
    .errors({
      ...denied,
      ...cloudErrors(
        "conflict",
        "member_exists",
        "limit_reached",
        "email_unverified",
      ),
    })
    .meta(cloudMeta("settings:write")),
  /** Armadra 云：我能背书的待信任新设备（`trust.list`，§33.12）。 */
  cloudTrustList: oc
    .input(serviceIdInputSchema)
    .output(
      lazySchema(() =>
        z.object({ requests: z.array(cloudTrustRequestSchema) }),
      ),
    )
    .errors({ ...denied, ...cloudErrors("not_found") })
    .meta(cloudMeta("settings:read")),
  /** Armadra 云：拒绝一条待信任请求（`trust.reject`）；批准走端到端通道，不经云端。 */
  cloudTrustReject: oc
    .input(cloudTrustRejectInputSchema)
    .output(empty)
    .errors({
      ...denied,
      ...cloudErrors("not_found", "conflict", "device_untrusted"),
    })
    .meta(cloudMeta("settings:write")),
  /** 改远程服务的显示名，只在本机；空串恢复成它报的名字（§61）。 */
  remoteUpdate: oc
    .input(remoteUpdateInputSchema)
    .output(remoteServiceSchema)
    .errors({ ...denied, ...errors.pick("bad_request", "not_found") })
    .meta(
      meta({
        scope: "settings:write",
        since: "1.34",
        contract: "§61.2",
        legacy: { method: "PUT", path: "/api/sources/remotes/{serviceId}" },
      }),
    ),
  /** 删远程服务：尽力登出，删行与凭据。 */
  remoteRemove: oc
    .input(serviceIdInputSchema)
    .output(empty)
    .errors({ ...denied, ...errors.pick("not_found") })
    .meta(write("§33.2", "DELETE", "/api/sources/remotes/{serviceId}")),
  remoteSources: oc
    .input(serviceIdInputSchema)
    .output(remoteSourcesOutputSchema)
    .errors({
      ...denied,
      ...errors.pick(
        "not_found",
        "source_unauthorized",
        "source_unreachable",
        "not_implemented",
      ),
    })
    .meta(
      meta({
        scope: "settings:read",
        since: "1.3",
        contract: "§33.2",
        legacy: {
          method: "GET",
          path: "/api/sources/remotes/{serviceId}/sources",
        },
      }),
    ),
  /** 取断言 → 经 `relayBaseUrl` `cloud/login` → 存刷新令牌；建 `relayed` 行。 */
  mount: oc
    .input(mountInputSchema)
    .output(clientSourceSchema)
    .errors({
      ...denied,
      ...errors.pick(
        "not_found",
        "conflict",
        "source_offline",
        "source_unauthorized",
        "source_unreachable",
        "cloud_account_unlinked",
        "not_implemented",
        // §88.2：取断言被拒原样透传（`details.reason = hostOutdated` 是版本门）。
        "source_access_denied",
      ),
    })
    .meta(write("§33.2", "POST", "/api/sources/remotes/{serviceId}/mount")),
  /** 页面要直接调远程服务（分享、链接）时用的访问令牌。 */
  remoteSession: oc
    .input(serviceIdInputSchema)
    .output(remoteSessionOutputSchema)
    .errors({
      ...denied,
      ...errors.pick(
        "not_found",
        "source_unauthorized",
        "source_unreachable",
        "not_implemented",
      ),
    })
    .meta(write("§33.2", "POST", "/api/sources/remotes/{serviceId}/session")),
  /** 登出远程服务：尽力 `auth.logout`，删凭据，留行（契约 §33.6）。 */
  remoteLogout: oc
    .input(serviceIdInputSchema)
    .output(empty)
    .errors({ ...denied, ...errors.pick("not_found") })
    .meta(write("§33.6", "POST", "/api/sources/remotes/{serviceId}/logout")),
  /**
   * 改远程服务账号的口令（§63，cloud-api §18）：远程服务撤销账号的其它设备，这台设备
   * 换新的刷新令牌写回；远程服务不报 `auth.password-change` 答 `not_implemented`。
   */
  remotePasswordChange: oc
    .input(remotePasswordChangeInputSchema)
    .output(empty)
    .errors({
      ...denied,
      ...errors.pick(
        "not_found",
        "credentials_invalid",
        "account_locked",
        "rate_limited",
        "password_too_short",
        "password_too_long",
        "password_contains_name",
        "password_too_common",
        "password_breached",
        "challenge_required",
        "challenge_invalid",
        "source_unauthorized",
        "source_unreachable",
        "not_implemented",
      ),
    })
    .meta(
      meta({
        scope: "settings:write",
        since: "1.36",
        contract: "§63.1",
        legacy: {
          method: "POST",
          path: "/api/sources/remotes/{serviceId}/password",
        },
      }),
    ),
  /**
   * 按分享链接挂载（§33.7）：`links.accept` → 经中继 `cloud/login`（断言 + 邀请
   * 令牌）→ 存凭据，建 `relayed` 行（远程服务没登记过的顺带建一行访客的）。
   */
  mountByLink: oc
    .input(mountByLinkInputSchema)
    .output(clientSourceSchema)
    .errors({
      ...denied,
      ...errors.pick(
        "bad_request",
        "address_invalid",
        "address_https_only",
        "address_plaintext_loopback_only",
        "address_has_credentials",
        "fingerprint_invalid",
        "conflict",
        "fingerprint_mismatch",
        "link_invalid",
        "link_expired",
        "link_exhausted",
        "link_secret_invalid",
        "invitation_invalid",
        "rate_limited",
        "source_offline",
        "source_unauthorized",
        "source_unreachable",
        "cloud_not_registered",
        "not_implemented",
      ),
    })
    .meta(write("§33.7", "POST", "/api/sources/join")),
  /**
   * 本机经这个远程服务发出的分享链接（§33.9），含已撤销、过期、用尽的；顺带删掉
   * 不再生效的那些存着的整条链接。本机没登记到它时答空表。
   */
  shareLinks: oc
    .input(lazySchema(() => z.object({ serviceId: z.string() })))
    .output(lazySchema(() => z.object({ links: z.array(shareLinkSchema) })))
    .errors({
      ...denied,
      ...errors.pick(
        "not_found",
        "source_unauthorized",
        "source_unreachable",
        "not_implemented",
      ),
    })
    .meta(
      meta({
        scope: "settings:read",
        since: "1.16",
        contract: "§33.9",
        legacy: {
          method: "GET",
          path: "/api/sources/remotes/{serviceId}/links",
        },
      }),
    ),
  /** 签一张本机邀请，请远程服务建一条指向它的链接，整条链接存进 SecretStore。 */
  shareLinkCreate: oc
    .input(shareLinkCreateInputSchema)
    .output(
      lazySchema(() => z.object({ link: shareLinkSchema, url: z.string() })),
    )
    .errors({
      ...denied,
      ...errors.pick(
        "bad_request",
        "not_found",
        "cloud_not_registered",
        "source_unauthorized",
        "source_unreachable",
        "rate_limited",
        "not_implemented",
        // §88.4：Armadra 云按团队设置拒绝建链接（cloud-api §5 `links.create`）。
        "source_access_denied",
        "team_role_insufficient",
        "team_policy_denied",
        "guests_disabled",
        "team_suspended",
      ),
    })
    .meta(
      meta({
        scope: "settings:write",
        since: "1.16",
        contract: "§33.9",
        legacy: {
          method: "POST",
          path: "/api/sources/remotes/{serviceId}/links",
        },
      }),
    ),
  /** 再取一次整条链接（含 `#` 片段）；本机没存着答 `not_found`。 */
  shareLinkUrl: oc
    .input(shareLinkRefSchema)
    .output(lazySchema(() => z.object({ url: z.string() })))
    .errors({ ...denied, ...errors.pick("not_found") })
    .meta(
      meta({
        scope: "settings:write",
        since: "1.16",
        contract: "§33.9",
        legacy: {
          method: "POST",
          path: "/api/sources/remotes/{serviceId}/links/{linkId}/url",
        },
      }),
    ),
  /**
   * 改备注（§33.10）：远程服务 `links.update`；它不报 `links.update` 能力时答
   * `not_implemented`。答改过之后的这条链接。
   */
  shareLinkUpdate: oc
    .input(shareLinkUpdateInputSchema)
    .output(lazySchema(() => z.object({ link: shareLinkSchema })))
    .errors({
      ...denied,
      ...errors.pick(
        "bad_request",
        "not_found",
        "source_unauthorized",
        "source_unreachable",
        "not_implemented",
      ),
    })
    .meta(
      meta({
        scope: "settings:write",
        since: "1.17",
        contract: "§33.10",
        legacy: {
          method: "PUT",
          path: "/api/sources/remotes/{serviceId}/links/{linkId}",
        },
      }),
    ),
  /** 远程服务撤链接（连同它名下的访客），本机作废那张邀请、删存着的整条链接。 */
  shareLinkRevoke: oc
    .input(shareLinkRefSchema)
    .output(empty)
    .errors({
      ...denied,
      ...errors.pick(
        "not_found",
        "source_unauthorized",
        "source_unreachable",
        "not_implemented",
      ),
    })
    .meta(
      meta({
        scope: "settings:write",
        since: "1.16",
        contract: "§33.9",
        legacy: {
          method: "DELETE",
          path: "/api/sources/remotes/{serviceId}/links/{linkId}",
        },
      }),
    ),
};

export type CloudAccess = z.infer<typeof cloudAccessOutputSchema>;
export type CloudGrant = z.infer<typeof cloudGrantSchema>;
export type CloudGrantCreateInput = z.infer<typeof cloudGrantCreateInputSchema>;
export type CloudGrantUpdateInput = z.infer<typeof cloudGrantUpdateInputSchema>;
export type CloudInviteInput = z.infer<typeof cloudInviteInputSchema>;
export type CloudTrustRequest = z.infer<typeof cloudTrustRequestSchema>;
export type ClientSource = z.infer<typeof clientSourceSchema>;
export type ClientSourceRoute = z.infer<typeof clientSourceRouteSchema>;
export type SourceRouteRef = z.infer<typeof sourceRouteRefSchema>;
export type RemoteService = z.infer<typeof remoteServiceSchema>;
export type RemoteSourceSummary = z.infer<typeof remoteSourceSummarySchema>;
export type SourceSession = z.infer<typeof sourceSessionSchema>;
export type RemoteAddInput = z.infer<typeof remoteAddInputSchema>;
export type MountByLinkInput = z.infer<typeof mountByLinkInputSchema>;
export type ShareLink = z.infer<typeof shareLinkSchema>;
export type ShareTarget = z.infer<typeof shareTargetSchema>;
export type ShareLinkState = z.infer<typeof shareLinkStateSchema>;
export type ShareLinkCreateInput = z.infer<typeof shareLinkCreateInputSchema>;
export type ShareLinkUpdateInput = z.infer<typeof shareLinkUpdateInputSchema>;
