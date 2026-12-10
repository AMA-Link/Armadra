import type { AcpModeMapping } from "../acp-modes.js";
import type { AgentBlockReason } from "../domain/agent-status.js";
import type { PermissionMode } from "../domain/primitives.js";

/**
 * 目录 Agent（`docs/armadra/drafts/agent-catalog-acp.md` §2）：一家一个数据
 * 文件，只说 ACP，没有终端驱动、Hook 注入、转录与历史。id 命名空间 `acp:<名>`，
 * 与内置的闭集 `AGENT_IDS` 并存、互不混入。
 *
 * 这个文件只有类型与一个 id 的写法，不起进程、不读磁盘。
 */

/** `acp:` 之后是 `[a-z0-9-]{1,40}`。 */
export const CATALOG_AGENT_ID_PATTERN = /^acp:[a-z0-9-]{1,40}$/;

export type CatalogAgentId = `acp:${string}`;

/**
 * 认得 `acp:` id 的第一个协议 minor。`agents.list` 的目录行只发给报了不低于它的
 * 页面（`protocolMinor`）：旧页面的 `agentIdSchema` 不认这个前缀，一行解析失败
 * 会让整张列表空掉。与 `core/identity/protocol.ts` 的 `PROTOCOL_MINOR` 同一次提升。
 */
export const CATALOG_PROTOCOL_MINOR = 54;

/** 一条错误文本特征，与方言的 `LimitSignature` 同形；`verified` 为假的只到展示级。 */
export interface CatalogLimitSignature {
  readonly id: string;
  readonly pattern: RegExp;
  readonly reason: AgentBlockReason;
  readonly verified: boolean;
  readonly source: string;
}

/** `verified` 里的六位，也是失败记录（`degraded.bits`）能收紧的那六位。 */
export const CATALOG_VERIFIED_BITS = [
  "load",
  "mcp",
  "modes",
  "models",
  "login",
  "limits",
] as const;
export type CatalogVerifiedBit = (typeof CATALOG_VERIFIED_BITS)[number];

export interface CatalogVerified {
  /** `session/load` 的回放完整、未知会话报错正确。 */
  readonly load: boolean;
  /** `session/new.mcpServers` 的 stdio 条目被接受，模型看得到工具。 */
  readonly mcp: boolean;
  /** `modes` 表里 `default` 以外的落点。 */
  readonly modes: boolean;
  /** 会话报的模型目录可用于 `setModel`。 */
  readonly models: boolean;
  /** `authenticate` 各方法走得通；terminal 型方法的命令是对的。 */
  readonly login: boolean;
  /** `limits` 里标 `verified` 的特征对过实物。 */
  readonly limits: boolean;
  /** 每一位核实时的版本与出处，一行一条，进日志不进界面。 */
  readonly source: string;
}

export interface ArchiveAsset {
  /** 只认 https。 */
  readonly url: string;
  /** 64 位小写十六进制。 */
  readonly sha256: string;
  readonly format: "tar.gz" | "zip";
  /** 解开后可执行文件相对归档根的路径。 */
  readonly bin: string;
}

export type InstallSource =
  | { readonly kind: "detect" }
  | {
      readonly kind: "npm";
      readonly package: string;
      /** 缺省 true：`npm install --global --ignore-scripts`。 */
      readonly ignoreScripts?: boolean;
      /** `ignoreScripts: false` 时必填：为什么这家要跑安装脚本。 */
      readonly scriptsReason?: string;
    }
  | {
      readonly kind: "archive";
      readonly version: string;
      /** 键 `<platform>-<arch>`，如 `darwin-arm64`。 */
      readonly assets: Readonly<Record<string, ArchiveAsset>>;
    };

export interface CatalogAgent {
  readonly id: CatalogAgentId;
  readonly label: string;
  /** 节点头的两字符标记与品牌色，与内置的 `mark` / `color` 同义。 */
  readonly mark: string;
  readonly color: string;
  /** `verified`：默认可用；`preview`：默认关，人在设置里打开才出现。 */
  readonly stage: "verified" | "preview";
  readonly launch: {
    /** 在补齐过的 PATH 上找的程序名；绝不在工作目录里找。 */
    readonly program: string;
    readonly args: readonly string[];
    /** 固定的环境变量（关自更新之类）；键不得以 `ARMADRA_` 开头。 */
    readonly env?: Readonly<Record<string, string>>;
    /** PATH 上找不到时再看的位置，相对用户主目录。 */
    readonly locate?: readonly string[];
    /** 前台进程门认的 argv[0] basename；缺省取 `program`。 */
    readonly expectedProcess?: readonly string[];
  };
  /** 说 ACP 的哪一版。今天只有 1。 */
  readonly protocol: 1;
  readonly cli: {
    /** 低于它起不来：答 `acp_cli_outdated`。没有依据就不写。 */
    readonly floor?: string;
    /** `verified` 位成立的版本区间（npm 区间写法）。缺省 = 没有核实过任何一版。 */
    readonly checked?: string;
    /** CLI 自己的升级命令，提示用。 */
    readonly updateCommand?: string;
  };
  /** 这家 CLI 要的 Node 区间；原生二进制不写。 */
  readonly node?: string;
  /** 按顺序试；空表 = 只探测。 */
  readonly install: readonly InstallSource[];
  /** 安装与登录的官方说明页，设置页给链接。 */
  readonly docs: { readonly install: string; readonly login?: string };
  /** 权限模式 → ACP 落点；没核实的只有 `default`。 */
  readonly modes: Readonly<Record<PermissionMode, AcpModeMapping | null>>;
  readonly verified: CatalogVerified;
  /** 错误文本特征；`verified: false` 的只到展示级。 */
  readonly limits?: readonly CatalogLimitSignature[];
}
