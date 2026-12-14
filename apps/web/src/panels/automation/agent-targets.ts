import { sessionModeEnabled, type CanvasNode } from "@armadra/shared";

import { buildAgentLaunchArgv } from "@/agent/launch";
import { AgentLaunchSpec, agentLaunchSpec } from "../../api/automations";

/**
 * 画布上可以作为「定时提示词」目标的 Agent 终端（自动化设计 §4）。
 *
 * 只列还活着的 Agent 终端：目标身份是节点 + 冻结的 Agent 定义，没有 Agent 的
 * 普通终端不在这里出现——往任意 TUI 里注入输入不是这个功能要做的事。
 */
export interface AgentTargetOption {
  nodeId: string;
  title: string;
  agentId: string;
  sessionId: string;
  cwd: string;
  /**
   * 这个节点现在没有状态通道：回合进行中没有任何上报，计划任务的正文加回车会落进
   * 正在工作的 pane。core 的探测对它答 `unsupported`（`schedule/dispatch.ts`），向导
   * 这里置灰，不让人建出一份必然被拒的计划。判据只在 core（按节点此刻的驱动：ACP
   * 驱动的 grok / agy 有协议自己的上报，终端里的没有），页面不按注册表猜。
   */
  noStateChannel: boolean;
}

/**
 * 把 core 按节点答的通道（`GET /api/automations/target-channels`）叠到选项上：
 * 答 `null` 的节点（终端里的 agy、Windows、读不到会话记录、远程）置灰。没答的
 * （还在问、问失败、core 不认得这个节点）不置灰——不知道不置灰，启用时 core 的
 * 探测仍会拦。
 */
export function withChannels(
  options: readonly AgentTargetOption[],
  channels: Readonly<Record<string, string | null>> | undefined,
): AgentTargetOption[] {
  return options.map((option) =>
    channels !== undefined && channels[option.nodeId] === null
      ? { ...option, noStateChannel: true }
      : option,
  );
}

export function agentTargets(
  nodes: readonly CanvasNode[] | undefined,
): AgentTargetOption[] {
  if (!nodes) return [];
  const options: AgentTargetOption[] = [];
  for (const node of nodes) {
    if (node.data.kind !== "terminal") continue;
    const { agent, sessionId, ssh, cwd } = node.data;
    // 远端会话的执行位置不在这台 Host 上，冻结它只会做出一份必然拒绝的计划。
    if (!agent?.id || !sessionId || ssh) continue;
    options.push({
      nodeId: node.id,
      title: node.title || agent.id,
      agentId: agent.id,
      sessionId,
      cwd: cwd ?? ".",
      noStateChannel: false,
    });
  }
  return options;
}

/**
 * 冻结进计划的启动定义。
 *
 * 只带 argv、目录与用于显示/核对的模式与模型；程序名不在里面——执行侧按
 * `agentId` 从自己的注册表解析，所以一份存下来的计划永远变不成「运行这个
 * 二进制」。
 */
export function frozenLaunch(
  option: AgentTargetOption,
  node: CanvasNode | undefined,
): AgentLaunchSpec {
  const agent = node?.data.kind === "terminal" ? node.data.agent : undefined;
  const argv = agent
    ? buildAgentLaunchArgv(agent)
    : { program: "", args: [] as string[] };
  return agentLaunchSpec({
    agentId: option.agentId,
    workingDirectory: option.cwd,
    args: argv.args,
    permissionMode: agent?.permissionMode ?? "",
    modelId: agent?.model ?? "",
    accountId: "default",
    // 冻结建计划时节点的驱动；终端缺省（不写），冷启动时 core 核对它没变。
    ...(sessionModeEnabled() && agent?.driver === "acp"
      ? { driver: "acp" }
      : {}),
  });
}
