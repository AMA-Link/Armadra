import { describe, expect, it } from "vitest";

import {
  ACP_ADAPTERS,
  acpLaunchPlan,
  acpSessionMeta,
  adapterFor,
} from "../../acp/adapters";
import {
  HOOKS_CAPABLE,
  SUBAGENT_CAPABLE,
  hasCapability,
} from "../../hook/capabilities";
import { ANSWERS_ON_CANVAS } from "../../hook/approvals";
import { answerKeys } from "../approvals";
import { GATE_POLICIES, configDirFor, policyFor } from "../launch-gate";
import { baseAgent, type AgentSettings } from "../registry";
import { SCREEN_SIGNATURES, screenProfile } from "../screen-gate";
import { stateSourceFor } from "../state-source";

/**
 * 每家 Agent 的「方言」表快照（Armadra#1094）：审批按键、画面签名、状态来源、
 * 启动闸策略、ACP 适配器差异、hook 能力。表从哪个文件读不是这里关心的——只经
 * 各共享模块的公开接口取值，所以把表搬进 `agent/dialects/` 前后，这份快照必须
 * 逐字节相同。
 */

const AGENTS = [
  "claude",
  "codex",
  "opencode",
  "pi",
  "omp",
  "ama",
  "copilot",
  "grok",
  "agy",
  "custom:wrapped",
] as const;

const settings: AgentSettings = {
  customAgents: () => [
    {
      id: "custom:wrapped",
      label: "Wrapped",
      launchCmd: "/opt/bin/my-opencode",
      args: ["--flag"],
      baseAgent: "opencode",
    },
  ],
};

function regex(pattern: RegExp): string {
  return `/${pattern.source}/${pattern.flags}`;
}

function screen(base: string) {
  const table = Object.hasOwn(SCREEN_SIGNATURES, base)
    ? SCREEN_SIGNATURES[base]
    : undefined;
  const profile = screenProfile(base);
  return {
    table:
      table === undefined
        ? null
        : {
            dialogs: table.dialogs.map((entry) => ({
              id: entry.id,
              pattern: regex(entry.pattern),
              verified: entry.verified,
              source: entry.source,
              sticky: entry.sticky ?? null,
            })),
            prompt:
              table.prompt === undefined
                ? null
                : {
                    pattern: regex(table.prompt.pattern),
                    verified: table.prompt.verified,
                    source: table.prompt.source,
                  },
          },
    profile:
      profile === undefined
        ? null
        : {
            agent: profile.agent,
            dialogIds: profile.dialogs.map((entry) => entry.id),
            prompt: profile.prompt === undefined ? null : regex(profile.prompt),
          },
  };
}

function acp(agentId: string) {
  const adapter = adapterFor(settings, agentId);
  if (adapter === undefined) return null;
  const metaInput = {
    mode: "default",
    instructions: "canvas notes",
    pluginDirs: ["/p"],
  } as const;
  return {
    agentId: adapter.agentId,
    support: adapter.support,
    program: adapter.program,
    args: adapter.args,
    trailingArgs: adapter.trailingArgs ?? null,
    profileFlag: adapter.profileFlag ?? null,
    sessionId: adapter.sessionId,
    resume: adapter.resume,
    modes: adapter.modes,
    injection: adapter.injection,
    metaVerified: adapter.metaVerified ?? null,
    metaOnNew: adapter.metaOnNew ?? null,
    expectedProcess: adapter.expectedProcess,
    canvasTools: adapter.canvasTools,
    sessionMeta: {
      raw: adapter.sessionMeta?.(metaInput) ?? null,
      effective: acpSessionMeta(adapter, metaInput) ?? null,
      empty: adapter.sessionMeta?.({ mode: "default" }) ?? null,
    },
    launchPlan: acpLaunchPlan(adapter, {
      profilePath: "/profile.json",
      injectionArgs: ["--inject", "x"],
      extraArgs: ["--extra"],
    }),
    extRequests: Object.fromEntries(
      Object.entries(adapter.extRequests ?? {}).map(([method, spec]) => [
        method,
        {
          kind: spec.kind,
          verified: spec.verified,
          card: spec.card({
            sessionId: "s",
            toolCallId: "t",
            planContent: "plan",
          }),
          reply: spec.reply({}),
        },
      ]),
    ),
  };
}

/** 配置目录按平台拼接；快照统一成正斜杠，Windows 上也比同一份。 */
function posix(path: string): string {
  return path.replaceAll("\\", "/");
}

describe("agent dialect tables", () => {
  it("pins every agent's effective values", () => {
    const table = Object.fromEntries(
      AGENTS.map((id) => {
        const base = baseAgent(settings, id);
        return [
          id,
          {
            base,
            approvalKeys: {
              allow: answerKeys(base, "allow"),
              deny: answerKeys(base, "deny"),
            },
            // 自定义条目直接按 id 查（不经 base）：落到各自的缺省。
            approvalKeysByRawId: {
              allow: answerKeys(id, "allow"),
              deny: answerKeys(id, "deny"),
            },
            screen: screen(base),
            stateSource: stateSourceFor(base) ?? null,
            launchGate: {
              policy: policyFor(base),
              configDir: posix(configDirFor(base, {}, "/home/u")),
              configDirWithEnv: posix(
                configDirFor(
                  base,
                  { CODEX_HOME: "/cx", CLAUDE_CONFIG_DIR: "/cl" },
                  "/home/u",
                ),
              ),
            },
            hooks: {
              hooks: hasCapability(base, "hooks"),
              subagent: hasCapability(base, "subagent"),
            },
            acp: acp(id),
          },
        ];
      }),
    );
    expect(table).toMatchSnapshot();
  });

  it("pins the shared lists", () => {
    expect({
      hooksCapable: [...HOOKS_CAPABLE],
      subagentCapable: [...SUBAGENT_CAPABLE],
      answersOnCanvas: [...ANSWERS_ON_CANVAS].sort(),
      gatePolicies: GATE_POLICIES,
      screenAgents: Object.keys(SCREEN_SIGNATURES).sort(),
      acpAgents: ACP_ADAPTERS.map((adapter) => adapter.agentId),
      unknownBase: {
        keys: answerKeys("nobody", "allow"),
        state: stateSourceFor("nobody") ?? null,
        screen: screenProfile("nobody") ?? null,
        policy: policyFor("nobody"),
        configDir: posix(configDirFor("nobody", {}, "/home/u")),
      },
    }).toMatchSnapshot();
  });
});
