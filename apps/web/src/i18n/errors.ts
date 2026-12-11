import type { MessageModule } from "./index";

/**
 * core 的错误码 → 界面上那句话。
 *
 * core 的 `{ code, message }` 里 `message` 是中文（它的注释与日志通篇如此），
 * 页面原样透出去，英文界面上就会冒出一句中文。所以**一律按 `code` 取文案**，
 * `message` 只在这张表认不出这个码时兜底。映射表在 `api/request.ts`。
 *
 * 代价是具体度：`bad_request` 的原话常常说得出是哪个字段，而这里只说「请求
 * 无效」。原话没有丢——`RuntimeRequestError.coreMessage` 还留着它，需要细节的
 * 调用点（执行主机改绑的 409 就是一例）自己读 `body`。一句看不懂的中文对一个
 * 英文用户的价值是零，而这张表至少说得出该怎么办。
 */
export const errors: MessageModule = {
  "zh-CN": {
    "error.notFound": "找不到这个对象",
    "error.forbidden": "没有权限执行这个操作",
    "error.badRequest": "请求无效",
    "error.methodNotAllowed": "这个接口不接受该操作",
    "error.conflict": "对象已被改动，请重新加载后重试",
    "error.payloadTooLarge": "内容太大，超出了单次请求的上限",
    "error.unavailable": "这项服务暂时不可用，请稍后重试",
    "error.notImplemented": "当前版本还没有这个功能",
    "error.internal": "核心处理这个请求时失败",
    "error.unsupported": "这台机器不支持这个操作",
    "error.unsupportedOnRemote":
      "这个操作只能在 Armadra 所在的机器上执行，当前工作区在另一台。",
    "error.unauthenticated": "登录已失效，请重新连接账户",
    "error.rateLimited": "请求过于频繁，请稍后重试",
    "error.unknownOutcome": "结果未知：请重新加载后确认是否已生效",
    "error.credentialsInvalid": "账号或口令不正确",
    "error.accountLocked": "尝试次数过多，账号已暂时锁定",
    "error.fingerprintMismatch": "证书指纹不一致，已拒绝连接",
    "error.challengeRequired": "需要先完成人机验证",
    "error.challengeInvalid": "人机验证没有通过，请重试",
    "error.addressInvalid": "地址格式不对",
    "error.addressHttpsOnly": "地址需要以 https:// 开头",
    "error.addressPlaintextLoopbackOnly": "需要 https://，http:// 只能用于本机",
    "error.addressHasCredentials": "地址里不能带账号和口令",
    "error.fingerprintInvalid": "证书指纹应为 64 位十六进制",
    "error.sourceUnreachable": "连不上，检查地址、服务是否已开启和防火墙",
    "error.sourceUnauthorized": "这台机器的登录已失效，请重新登录",
    "error.sourceOffline": "这台机器当前不在线",
    "error.cloudAccountUnlinked": "这个账号还没有关联到这台电脑",
    "error.cloudNotRegistered": "这台电脑没有经这个中转账号开启互联网路线",
    "error.cloudAssertionInvalid": "登录凭证无效或已过期，请重新打开",
    "error.cloudAlreadyRegistered": "已经经这个中转账号开启了互联网路线",
    "error.cloudIssuerMismatch": "中转的地址与它自报的不一致",
    "error.invitationInvalid": "邀请无效或已用完",
    "error.registrationTokenInvalid": "登记令牌无效或已过期",
    "error.protocolUnsupported": "中转的协议版本不兼容",
    "error.remoteSessionExpired": "中转账号的登录已失效，请重新登录",
    "error.sourceAccessDenied": "这个账号没有这台机器的权限",
    "error.sourceRevoked": "这台电脑已从中转移除",
    "error.identityChanged":
      "这台电脑的身份变了，确认无误后在设置里移除再重新连接",
    "error.deviceRejected": "这台电脑的主人没有允许此设备",
    "error.devicePending": "等待那台电脑的主人确认此设备",
    "error.e2eRequired": "这台电脑只接受端到端加密的连接",
    "error.e2eUnsupported": "这台电脑需要升级",
    "error.e2eDeviceUnavailable": "这个浏览器不支持端到端加密，请用 App",
    "error.limitReached": "已达到中转的上限",
    "error.linkInvalid": "链接已停用或不存在",
    "error.linkExpired": "链接已过期",
    "error.linkExhausted": "链接的使用次数已用完",
    "error.linkSecretInvalid": "链接不完整，请复制完整的链接",
    "error.adapterNotInstallable": "这个 Agent 没有可安装的适配器", // i18n-exempt
    "error.adapterAlreadyInstalled": "适配器已安装",
    "error.npmNotFound": "找不到 npm，请先安装 Node.js", // i18n-exempt
    "error.adapterInstallBusy": "正在装另一项",
    "error.adapterRollbackUnavailable": "没有可恢复的上一版本",
    "error.acpNodeOutdated": "Node 版本过低，需要升级后再启动", // i18n-exempt
    "error.nodeOutdated": "Node 版本过低，需要升级后再安装", // i18n-exempt
    "error.acpProtocolUnsupported": "这个 Agent 的协议版本不受支持",
    "error.driverUnsupported": "这个 Agent 只有会话视图，没有终端视图",
    "error.targetSurfaceUnsupported": "这种形态带不了画布工具，不能被派活",
    "error.npmPackageInvalid": "包名不合法", // i18n-exempt
    "error.npmVersionMissing": "包缺少版本号", // i18n-exempt
    "error.npmVersionNotExact": "包版本要写成确切的版本号", // i18n-exempt
    "error.host.unknown": "没有这台电脑", // i18n-exempt
    "error.host.disabled": "这台电脑还没有用作执行主机", // i18n-exempt
    "error.host.offline": "这台电脑不在线", // i18n-exempt
    "error.host.outdated": "这台电脑的 Armadra 需要升级", // i18n-exempt
    "error.host.forbidden": "这台电脑拒绝了请求", // i18n-exempt
    "error.host.checkoutMissing": "项目在这台电脑上还没有目录", // i18n-exempt
    "error.host.repoMismatch": "这个目录不是同一个仓库", // i18n-exempt
    "error.host.refNotPushed": "当前提交还没有推送", // i18n-exempt
    "error.host.refMismatch": "这台电脑上的分支与这里不一致", // i18n-exempt
    "error.host.refUnavailable": "这台电脑取不到当前提交", // i18n-exempt
    "error.host.worktreeConflict": "同名工作树已存在", // i18n-exempt

    /* 投递的拒绝码（`agent-delivery.md` §3.5）。机器码本身不翻译，这里给的是
       「发生了什么」，因为看着画布的人不该去读 core 的中文句子。 */
    "error.delivery.LOOP_DETECTED": "这两个节点在互相投递，已经停下",
    "error.delivery.RATE_LIMITED": "这条边上的投递太密集，已经退避",
    "error.delivery.TARGET_AWAITING_APPROVAL":
      "目标停在一个权限提示上，没有替它回答",
    "error.delivery.LEASE_HELD_BY_HUMAN": "有人正在这个终端里打字",
    "error.delivery.LEASE_REVOKED": "有人接管了这个终端",
    "error.delivery.LEASE_HELD_BY_AGENT": "另一个 Agent 正在驱动它",
    "error.delivery.TARGET_BUSY": "目标正在一轮里",
    "error.delivery.TARGET_STARTING": "目标刚起来，还没报过状态",
    "error.delivery.TARGET_INPUT_PENDING": "目标的输入行上有没提交的半行",
    "error.delivery.TARGET_NOT_AT_PROMPT":
      "目标停在 CLI 的对话框上，没有替它回答",
    "error.delivery.QUEUE_FULL": "这个目标的队伍满了",
    "error.delivery.TARGET_GONE": "目标没有在运行的会话",
  },
  en: {
    "error.notFound": "Not found",
    "error.forbidden": "You do not have permission to do this",
    "error.badRequest": "The request was not valid",
    "error.methodNotAllowed": "This endpoint does not accept that operation",
    "error.conflict": "It changed since you loaded it — reload and try again",
    "error.payloadTooLarge": "Too large for a single request",
    "error.unavailable": "Temporarily unavailable — try again shortly",
    "error.notImplemented": "This build does not have that yet",
    "error.internal": "The core failed while handling this request",
    "error.unsupported": "This machine does not support that",
    "error.unsupportedOnRemote":
      "This runs only on the machine Armadra is on; this workspace is on another.",
    "error.unauthenticated": "Your sign-in expired — reconnect the account",
    "error.rateLimited": "Too many requests — try again shortly",
    "error.unknownOutcome":
      "Outcome unknown — reload to see whether it applied",
    "error.credentialsInvalid": "Wrong account or password",
    "error.accountLocked": "Too many attempts — the account is locked for now",
    "error.fingerprintMismatch":
      "The certificate fingerprint does not match — connection refused",
    "error.challengeRequired": "Complete the human check first",
    "error.challengeInvalid": "The human check didn't pass. Try again",
    "error.addressInvalid": "That address isn't valid",
    "error.addressHttpsOnly": "The address must start with https://",
    "error.addressPlaintextLoopbackOnly":
      "Use https:// — http:// only works on this machine",
    "error.addressHasCredentials": "The address can't contain a login",
    "error.fingerprintInvalid":
      "The certificate fingerprint must be 64 hex characters",
    "error.sourceUnreachable":
      "Cannot connect — check the address, that the service is running, and the firewall",
    "error.sourceUnauthorized":
      "Your sign-in to that computer expired — sign in again",
    "error.sourceOffline": "That computer is offline",
    "error.cloudAccountUnlinked":
      "This account is not linked to that computer yet",
    "error.cloudNotRegistered":
      "This computer has no Internet route through that account",
    "error.cloudAssertionInvalid":
      "The sign-in credential is invalid or expired — open it again",
    "error.cloudAlreadyRegistered":
      "The Internet route through that account is already on",
    "error.cloudIssuerMismatch":
      "The remote access service's address does not match what it reports",
    "error.invitationInvalid": "The invitation is invalid or used up",
    "error.registrationTokenInvalid":
      "The registration token is invalid or expired",
    "error.protocolUnsupported":
      "The remote access service speaks an incompatible protocol version",
    "error.remoteSessionExpired":
      "Your sign-in to remote access expired. Sign in again.",
    "error.sourceAccessDenied": "This account has no access to that computer",
    "error.sourceRevoked": "That computer was removed from remote access",
    "error.identityChanged":
      "That computer’s identity changed. If expected, remove it in Settings and reconnect",
    "error.deviceRejected": "That computer’s owner didn’t allow this device",
    "error.devicePending":
      "Waiting for that computer’s owner to confirm this device",
    "error.e2eRequired":
      "That computer only accepts end-to-end encrypted connections",
    "error.e2eUnsupported": "That computer needs an update",
    "error.e2eDeviceUnavailable":
      "This browser can’t do end-to-end encryption. Use the app",
    "error.limitReached": "The remote access limit is reached",
    "error.linkInvalid": "This link is disabled or doesn't exist",
    "error.linkExpired": "This link has expired",
    "error.linkExhausted": "This link has no uses left",
    "error.linkSecretInvalid": "This link is incomplete. Copy the whole link.",
    "error.adapterNotInstallable": "This agent has no adapter to install",
    "error.adapterAlreadyInstalled": "The adapter is already installed",
    "error.npmNotFound": "npm not found. Install Node.js first.",
    "error.adapterInstallBusy": "Another install is running",
    "error.adapterRollbackUnavailable": "No previous version to restore",
    "error.acpNodeOutdated": "Node is too old to start this agent",
    "error.nodeOutdated": "Node is too old to install this agent",
    "error.acpProtocolUnsupported":
      "This agent's protocol version is not supported",
    "error.driverUnsupported":
      "This agent has a session view only, no terminal view",
    "error.targetSurfaceUnsupported":
      "This form cannot carry canvas tools, so it cannot be dispatched to",
    "error.npmPackageInvalid": "The package name is not valid",
    "error.npmVersionMissing": "The package has no version",
    "error.npmVersionNotExact": "The package version must be exact",
    "error.host.unknown": "This computer is not known",
    "error.host.disabled": "This computer is not enabled as an execution host",
    "error.host.offline": "This computer is offline",
    "error.host.outdated": "Armadra on this computer needs an upgrade",
    "error.host.forbidden": "This computer refused the request",
    "error.host.checkoutMissing": "The project has no folder on this computer",
    "error.host.repoMismatch": "This folder is a different repository",
    "error.host.refNotPushed": "The current commit is not pushed",
    "error.host.refMismatch": "The branch on this computer differs from here",
    "error.host.refUnavailable":
      "This computer cannot fetch the current commit",
    "error.host.worktreeConflict": "A worktree with that name already exists",

    "error.delivery.LOOP_DETECTED":
      "These two nodes are feeding each other — stopped",
    "error.delivery.RATE_LIMITED":
      "Too many deliveries on this link — backing off",
    "error.delivery.TARGET_AWAITING_APPROVAL":
      "The target is on a permission prompt; nobody answered it for them",
    "error.delivery.LEASE_HELD_BY_HUMAN": "Someone is typing in that terminal",
    "error.delivery.LEASE_REVOKED": "Someone took that terminal over",
    "error.delivery.LEASE_HELD_BY_AGENT": "Another agent is driving it",
    "error.delivery.TARGET_BUSY": "The target is in a turn",
    "error.delivery.TARGET_STARTING":
      "The target just started and has not reported yet",
    "error.delivery.TARGET_INPUT_PENDING":
      "The target has an unsubmitted half line in its input",
    "error.delivery.TARGET_NOT_AT_PROMPT":
      "The target is on one of its CLI's dialogs; nobody answered it for them",
    "error.delivery.QUEUE_FULL": "That target's queue is full",
    "error.delivery.TARGET_GONE": "The target has no running session",
  },
};
