import {
  cloudBindInputSchema,
  cloudBindOutputSchema as protocolCloudBindOutputSchema,
  cloudLoginInputSchema,
  cloudLoginOutputSchema as protocolCloudLoginOutputSchema,
  cloudRegisterInputSchema,
  cloudRegisterOutputSchema,
  cloudRevokeInputSchema,
  cloudRevokeOutputSchema,
  cloudStatusOutputSchema,
  cloudTrustedOriginsInputSchema,
  cloudTrustedOriginsOutputSchema,
  tunnelStatusSchema,
} from "@armadra/platform-protocol/core-api";
import { z } from "zod";

import { errors } from "./errors.js";
import { meta, oc } from "./meta.js";
import { lazySchema } from "../lazy-schema.js";

/**
 * `identity.cloud.bind` 的出参：协议包的形状加可选的 `replaced`（契约 §88.5）——这次绑定
 * 替换了云端准入自动建的成员时为 `true`。
 */
export const cloudBindOutputSchema = lazySchema(() =>
  protocolCloudBindOutputSchema.extend({
    replaced: z.literal(true).optional(),
  }),
);

/**
 * `identity.cloud.*`（契约 §31）：本机 core 登记到远程服务（个人中转；SaaS 只留
 * 形状），用远程服务签发的源访问断言换本机会话。
 *
 * 出入参就是协议包 `@armadra/platform-protocol/core-api` 的那一组 schema 对象
 * （cloud 仓与这里同一份）。`login` 是匿名面：只经旧路径
 * `POST /api/identity/cloud/login` 暴露（`scope: null`），RPC 路径不实现。源私钥、
 * 断言原文、刷新令牌只出现在它们的用途本身里（`login` 答的原生会话），不进任何
 * 别的答案、日志与审计。
 */

/**
 * `cloud/login` 答的分享信息（契约 §68）：这个人经这个签发方拿到的授予——角色取最高
 * 的那条，到期取最晚的那条（0 = 不过期）——与这台主机主人的名字。owner 自己登录时
 * 没有。只作展示，权限照旧由这台 core 判定。
 */
export const cloudLoginShareSchema = lazySchema(() =>
  z.object({
    ownerName: z.string(),
    role: z.enum(["viewer", "editor", "operator", "driver"]),
    expiresAtMs: z.number().int(),
  }),
);

/** 协议包的形状加可选的 `share`（§68）；协议包的字段逐个沿用同一个对象。 */
export const cloudLoginOutputSchema = lazySchema(() =>
  protocolCloudLoginOutputSchema.extend({
    share: cloudLoginShareSchema.optional(),
  }),
);

/**
 * 协议包的入参加可选的 `probe`（§31.1 追加）：`true` 时只判定「这把设备钥是不是这个人的已信任
 * 设备」，答 `200 { trusted: true }`，不受信答 `403 device_untrusted`；不建待确认记录、不发
 * 事件、不开会话，且只能经端到端通道。协议包带上它后改回同一对象。
 */
export const cloudLoginProbeInputSchema = lazySchema(() =>
  cloudLoginInputSchema.extend({
    probe: z.boolean().optional(),
    /**
     * 续同一会话（§31.3 追加，#484）：当前限寿会话的刷新令牌。断言有效且主体、通道设备钥与该会话
     * 一致时在原会话上续期（会话 id 不变），否则新建会话。
     */
    refreshToken: z.string().min(1).max(512).optional(),
  }),
);

/** `probe: true` 的答案：设备已受信（不受信答 `device_untrusted`），没有会话。 */
export const cloudLoginProbeOutputSchema = lazySchema(() =>
  z.object({
    trusted: z.literal(true),
  }),
);

/** 普通登录答 {@link cloudLoginOutputSchema}，`probe` 答 {@link cloudLoginProbeOutputSchema}。 */
export const cloudLoginAnswerSchema = lazySchema(() =>
  z.union([cloudLoginOutputSchema, cloudLoginProbeOutputSchema]),
);

export { cloudLoginInputSchema, cloudStatusOutputSchema, tunnelStatusSchema };

const denied = errors.pick("unauthenticated", "forbidden");

/** 断言被拒的那几种：验签、时间、受众、重放、没登记。 */
const assertionRefused = errors.pick(
  "cloud_not_registered",
  "cloud_assertion_invalid",
  "cloud_assertion_replayed",
);

const section = (
  scope: "settings:read" | "settings:write" | "identity:read" | null,
  method: "GET" | "POST" | "PUT" | "DELETE",
  path: string,
  contract: "§31.1" | "§31.4" | "§31.5" = "§31.1",
  since = "1.3",
) =>
  meta({
    scope,
    since,
    contract,
    legacy: { method, path },
  });

/**
 * 中继侧待清理（§31.4 追加）：撤销后没能删掉的中继侧源记录。这两条是 Armadra
 * 自己的，协议包里没有；码是 core 的错误码（页面按码取文案）。
 */
export const relayPendingSchema = lazySchema(() =>
  z.object({
    issuer: z.string(),
    revokedAtMs: z.number().int(),
    code: z.string(),
  }),
);
export const cloudRelayPendingOutputSchema = lazySchema(() =>
  z.object({
    pending: z.array(relayPendingSchema),
  }),
);
export const cloudRelayCleanupOutputSchema = lazySchema(() =>
  z.object({
    pending: z.boolean(),
    code: z.string().nullable(),
  }),
);
export type RelayPending = z.infer<typeof relayPendingSchema>;

export const cloud = {
  /** 匿名：断言（+ 邀请令牌）换本机会话。Bearer 来源答 `session.native`。 */
  login: oc
    .input(cloudLoginProbeInputSchema)
    .output(cloudLoginAnswerSchema)
    .errors({
      ...assertionRefused,
      ...errors.pick(
        "bad_request",
        "forbidden",
        "device_untrusted",
        "cloud_account_unlinked",
        "invitation_invalid",
        "rate_limited",
      ),
    })
    .meta(section(null, "POST", "/api/identity/cloud/login")),
  /** 登记到一个远程服务：源密钥对、`sources.register`、取 JWKS、起隧道。 */
  register: oc
    .input(cloudRegisterInputSchema)
    .output(cloudRegisterOutputSchema)
    .errors({
      ...denied,
      ...errors.pick(
        "bad_request",
        "cloud_already_registered",
        "cloud_issuer_mismatch",
        "registration_token_invalid",
        "address_invalid",
        "address_https_only",
        "address_plaintext_loopback_only",
        "address_has_credentials",
        "fingerprint_invalid",
        "source_unreachable",
        "fingerprint_mismatch",
        "protocol_unsupported",
        "rate_limited",
        "not_implemented",
      ),
    })
    .meta(section("settings:write", "POST", "/api/identity/cloud/register")),
  /** 撤销登记：停隧道，行记撤销时刻；不删已映射的账号。 */
  revoke: oc
    .input(cloudRevokeInputSchema)
    .output(cloudRevokeOutputSchema)
    .errors({ ...denied, ...errors.pick("not_found") })
    .meta(section("settings:write", "DELETE", "/api/identity/cloud/register")),
  status: oc
    .input(lazySchema(() => z.object({}).optional()))
    .output(cloudStatusOutputSchema)
    .errors(denied)
    .meta(section("settings:read", "GET", "/api/identity/cloud")),
  /** 把断言的 `sub` 映射到当前登录的人（本人）。 */
  bind: oc
    .input(cloudBindInputSchema)
    .output(cloudBindOutputSchema)
    .errors({
      ...denied,
      ...assertionRefused,
      ...errors.pick("bad_request", "conflict", "rate_limited"),
    })
    .meta(section("identity:read", "POST", "/api/identity/cloud/bind")),
  trustedOrigins: oc
    .input(cloudTrustedOriginsInputSchema)
    .output(cloudTrustedOriginsOutputSchema)
    .errors({ ...denied, ...errors.pick("bad_request", "not_found") })
    .meta(
      section(
        "settings:write",
        "PUT",
        "/api/identity/cloud/{issuer}/trusted-origins",
      ),
    ),
  /** 已撤销、中继侧还欠着清理的登记。 */
  relayPending: oc
    .input(lazySchema(() => z.object({}).optional()))
    .output(cloudRelayPendingOutputSchema)
    .errors(denied)
    .meta(
      section(
        "settings:read",
        "GET",
        "/api/identity/cloud/relay-pending",
        "§31.4",
      ),
    ),
  /** 重试删一条待清理的中继侧源记录。 */
  relayCleanup: oc
    .input(cloudRevokeInputSchema)
    .output(cloudRelayCleanupOutputSchema)
    .errors({ ...denied, ...errors.pick("not_found") })
    .meta(
      section(
        "settings:write",
        "POST",
        "/api/identity/cloud/relay-cleanup",
        "§31.4",
      ),
    ),
  /**
   * 放弃一条待清理（§31.5 追加）：只删本机的登记，中继侧那条源记录留给远程服务
   * 自己处理。不欠的答 `not_found`。
   */
  relayDismiss: oc
    .input(cloudRevokeInputSchema)
    .output(lazySchema(() => z.object({})))
    .errors({ ...denied, ...errors.pick("not_found") })
    .meta(
      section(
        "settings:write",
        "POST",
        "/api/identity/cloud/relay-dismiss",
        "§31.5",
        "1.17",
      ),
    ),
};
