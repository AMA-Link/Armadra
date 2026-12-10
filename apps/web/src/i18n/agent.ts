import type { MessageModule } from "./index";

/**
 * Agent 文案（v3）。ACP 已删除；Agent 就是终端里跑的 CLI，
 * 这里只剩启动/权限/状态几个词（计划书 §5.1、§3.4）。
 */
const zh = {
  "agent.restart": "重启 Agent",
  "agent.amaKeys": "Armadra Agent 的模型密钥",
  "agent.amaKeys.provider": "供应商",
  "agent.amaKeys.key": "API Key",
  "agent.amaKeys.save": "保存",
  "agent.amaKeys.clear": "清除",
  "agent.amaKeys.set": "已设置",
  "agent.amaKeys.failed": "保存失败",
  "agent.permissionMode": "权限模式",
  "agent.mode.default": "默认",
  "agent.mode.auto-edit": "自动编辑",
  "agent.mode.full-auto": "全自动",
  "agent.mode.plan": "计划",
  "agent.recycle": "回收会话",
  "agent.model": "模型",
  "agent.modelDefault": "CLI 默认",
  "agent.modelSwitchNow": "立即切换",
  "agent.modelSwitched": "已切换到 {model}",
  "agent.modelSwitchFailed": "切换模型失败",
  "agent.modelQueued": "下一次启动使用 {model}；当前会话不受影响。",

  /* 程序自报（契约 §53）：进度跟在胶囊后面。胶囊文案在 `status.*`。 */
  "agent.program.progress": "{percent}%",
  /* 启动闸门（契约 §52）：自动重试一次之后仍没起来。 */
  "agent.launch.failed": "启动失败",
  "agent.launch.retry": "重试",

  /* 进展看门狗的标记（契约 §91）。 */
  "agent.stall.stalled": "停滞",
  "agent.stall.idleWaiting": "空等",
  "agent.stall.needsHuman": "久未处理",
  "agent.stall.allWaiting": "全员空等",

  /* 额度、限流、未登录（契约 §134）：`blocked` 但没有审批可答。 */
  "agent.limit.quota": "额度用尽",
  "agent.limit.rate_limited": "被限流",
  "agent.limit.auth": "未登录",
  "agent.limit.suspect.quota": "疑似额度用尽",
  "agent.limit.suspect.rate_limited": "疑似被限流",
  "agent.limit.suspect.auth": "疑似未登录",
} as const;

const en: Record<keyof typeof zh, string> = {
  "agent.restart": "Restart agent",
  "agent.amaKeys": "Armadra Agent model keys",
  "agent.amaKeys.provider": "Provider",
  "agent.amaKeys.key": "API key",
  "agent.amaKeys.save": "Save",
  "agent.amaKeys.clear": "Clear",
  "agent.amaKeys.set": "Set",
  "agent.amaKeys.failed": "Could not save",
  "agent.permissionMode": "Permission mode",
  "agent.mode.default": "Default",
  "agent.mode.auto-edit": "Auto edit",
  "agent.mode.full-auto": "Full auto",
  "agent.mode.plan": "Plan",
  "agent.recycle": "Recycle session",
  "agent.model": "Model",
  "agent.modelDefault": "CLI default",
  "agent.modelSwitchNow": "Switch now",
  "agent.modelSwitched": "Switched to {model}",
  "agent.modelSwitchFailed": "Could not switch the model",
  "agent.modelQueued":
    "The next session will use {model}. The running one is unaffected.",

  "agent.program.progress": "{percent}%",
  "agent.launch.failed": "Launch failed",
  "agent.launch.retry": "Retry",

  "agent.stall.stalled": "Stalled",
  "agent.stall.idleWaiting": "Idle, no result",
  "agent.stall.needsHuman": "Waiting too long",
  "agent.stall.allWaiting": "All waiting",

  "agent.limit.quota": "Out of quota",
  "agent.limit.rate_limited": "Rate limited",
  "agent.limit.auth": "Signed out",
  "agent.limit.suspect.quota": "Maybe out of quota",
  "agent.limit.suspect.rate_limited": "Maybe rate limited",
  "agent.limit.suspect.auth": "Maybe signed out",
};

export const agent: MessageModule = { "zh-CN": zh, en };
