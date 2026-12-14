import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setSessionModeForTest } from "@armadra/shared";
import { afterEach, describe, expect, it } from "vitest";

import { acpAdapter } from "../acp/adapters";
import { isInjected } from "../hook/install/inject";
import {
  CAPABILITY_DENIALS,
  type NodeDriver,
  capabilityOn,
  nodeCapability,
  nodeDriver,
  stateChannelOn,
} from "./node-capability";
import {
  AGENT_CAPABILITIES,
  AGENT_IDS,
  type AgentSettings,
  NO_CUSTOM_AGENTS,
  hasCapability,
  nodeStateChannel,
} from "./registry";

const DRIVERS: readonly NodeDriver[] = ["terminal", "acp"];

describe("structuredInputAck 按节点成立（grok，契约 §123 的补充）", () => {
  const grok = { agentId: "grok", driver: "terminal" as const };
  const ack = (facts: Record<string, unknown>) =>
    capabilityOn(NO_CUSTOM_AGENTS, { ...grok, ...facts }, "structuredInputAck");

  it("终端、本机、绑定成立、读取槽报了就绪才成立", () => {
    expect(ack({ ackReady: true })).toBeUndefined();
  });

  it("缺任一条件照静态表答 undeclared，不新增原因", () => {
    expect(ack({})).toBe("undeclared");
    expect(ack({ ackReady: false })).toBe("undeclared");
    expect(ack({ ackReady: true, remote: true })).toBe("undeclared");
    expect(ack({ ackReady: true, unbound: true })).toBe("undeclared");
    expect(ack({ ackReady: true, driver: "acp" })).toBe("undeclared");
  });

  it("别的家不借这条路：没有声明就是没有", () => {
    expect(
      capabilityOn(
        NO_CUSTOM_AGENTS,
        { agentId: "agy", driver: "terminal", ackReady: true },
        "structuredInputAck",
      ),
    ).toBe("undeclared");
  });
});

describe("按驱动判能力：9 家 × 2 驱动 × 9 能力", () => {
  for (const agentId of AGENT_IDS) {
    for (const driver of DRIVERS) {
      for (const capability of AGENT_CAPABILITIES) {
        it(`${agentId} / ${driver} / ${capability}`, () => {
          const declared = hasCapability(NO_CUSTOM_AGENTS, agentId, capability);
          let expected: string | undefined;
          if (!declared) expected = "undeclared";
          else if (capability === "contextLink" || capability === "browser") {
            // 唯一的变化（#1010）：没有画布注入的内置 CLI，终端驱动不成立。
            expected =
              driver === "terminal" && !isInjected(agentId)
                ? "no_injection"
                : undefined;
          } else if (capability === "resume" && driver === "acp") {
            expected =
              acpAdapter(agentId)?.resume === "none" ? "undeclared" : undefined;
          }
          expect(
            capabilityOn(NO_CUSTOM_AGENTS, { agentId, driver }, capability),
          ).toBe(expected);
        });
      }
    }
  }

  it("agy 终端里连线与浏览器都不成立，ACP 里成立（#1010）", () => {
    for (const capability of ["contextLink", "browser"] as const) {
      expect(
        capabilityOn(
          NO_CUSTOM_AGENTS,
          { agentId: "agy", driver: "terminal" },
          capability,
        ),
      ).toBe("no_injection");
      expect(
        capabilityOn(
          NO_CUSTOM_AGENTS,
          { agentId: "agy", driver: "acp" },
          capability,
        ),
      ).toBeUndefined();
    }
  });

  it("注入过的内置 CLI 两种驱动下连线都不变（#1010 验收：行为不变）", () => {
    for (const agentId of AGENT_IDS.filter((id) => id !== "agy")) {
      for (const driver of DRIVERS) {
        expect(
          capabilityOn(NO_CUSTOM_AGENTS, { agentId, driver }, "contextLink"),
          `${agentId}/${driver}`,
        ).toBeUndefined();
      }
    }
  });

  it("拒绝原因都在词汇表里", () => {
    expect([...CAPABILITY_DENIALS]).toEqual([
      "undeclared",
      "disabled",
      "no_injection",
      "no_canvas_tools",
      "no_state_channel",
    ]);
  });
});

function withCustom(
  baseAgentId: string,
  disabled: string[] = [],
): AgentSettings {
  return {
    customAgents: () => [
      {
        id: "custom:x",
        label: "X",
        launchCmd: "x",
        baseAgent: baseAgentId,
        disabledCapabilities: disabled,
      },
    ],
  };
}

describe("自定义 Agent", () => {
  it("关掉的能力答 disabled，base 没有的答 undeclared", () => {
    const settings = withCustom("claude", ["contextLink"]);
    expect(
      capabilityOn(
        settings,
        { agentId: "custom:x", driver: "terminal" },
        "contextLink",
      ),
    ).toBe("disabled");
    expect(
      capabilityOn(
        settings,
        { agentId: "custom:x", driver: "terminal" },
        "nativeRecurrence",
      ),
    ).toBe("undeclared");
  });

  it("按 base 判注入：包了 agy 的自定义条目终端里没有连线，ACP 里有；包了 claude 的不变", () => {
    const agy = withCustom("agy");
    expect(
      capabilityOn(
        agy,
        { agentId: "custom:x", driver: "terminal" },
        "contextLink",
      ),
    ).toBe("no_injection");
    expect(
      capabilityOn(agy, { agentId: "custom:x", driver: "acp" }, "contextLink"),
    ).toBeUndefined();
    expect(
      capabilityOn(
        withCustom("claude"),
        { agentId: "custom:x", driver: "terminal" },
        "contextLink",
      ),
    ).toBeUndefined();
  });

  it("base 不认识的自定义条目没有任何能力", () => {
    expect(
      capabilityOn(
        withCustom("nope"),
        { agentId: "custom:x", driver: "acp" },
        "contextLink",
      ),
    ).toBe("undeclared");
  });
});

describe("按驱动判状态通道", () => {
  it("ACP 驱动答 acp，不看 provider，也不受远程与绑不上的影响（#1016）", () => {
    for (const agentId of AGENT_IDS) {
      expect(
        stateChannelOn(NO_CUSTOM_AGENTS, {
          agentId,
          driver: "acp",
          remote: true,
          unbound: true,
        }),
        agentId,
      ).toBe("acp");
    }
  });

  it("终端驱动与今天的 nodeStateChannel 逐家相同", () => {
    for (const agentId of AGENT_IDS) {
      for (const remote of [false, true]) {
        expect(
          stateChannelOn(NO_CUSTOM_AGENTS, {
            agentId,
            driver: "terminal",
            remote,
          }),
          `${agentId}/${remote}`,
        ).toBe(nodeStateChannel(agentId, { remote }));
      }
    }
  });

  it("agy 终端里没有通道、ACP 里有（#1016）", () => {
    expect(
      stateChannelOn(NO_CUSTOM_AGENTS, { agentId: "agy", driver: "terminal" }),
    ).toBeUndefined();
    expect(
      stateChannelOn(NO_CUSTOM_AGENTS, { agentId: "agy", driver: "acp" }),
    ).toBe("acp");
  });

  it("没有 ACP 适配器的条目 ACP 驱动也没有通道", () => {
    expect(
      stateChannelOn(withCustom("nope"), {
        agentId: "custom:x",
        driver: "acp",
      }),
    ).toBeUndefined();
  });
});

function sessions(): DatabaseSync {
  const database = new DatabaseSync(":memory:");
  database.exec(`CREATE TABLE terminal_sessions (
 id TEXT PRIMARY KEY, owner_node_id TEXT, generation INTEGER NOT NULL,
 status TEXT NOT NULL, created_at TEXT NOT NULL, backend_kind TEXT NOT NULL
)`);
  return database;
}

function session(
  database: DatabaseSync,
  id: string,
  status: string,
  backend: string,
  generation = 1,
): void {
  database
    .prepare(
      "INSERT INTO terminal_sessions VALUES (?, 'n1', ?, ?, '2026-12-10T00:00:00Z', ?)",
    )
    .run(id, generation, status, backend);
}

const node = (driver?: string) => ({
  id: "n1",
  agentId: "agy",
  data: { agent: { id: "agy", ...(driver === undefined ? {} : { driver }) } },
});

describe("nodeDriver，会话模式关着（Armadra#1208）", () => {
  afterEach(() => setSessionModeForTest(true));

  it("存下来的 ACP 节点解析成终端；活着的 ACP 会话行也不改变这一点", () => {
    setSessionModeForTest(false);
    expect(nodeDriver(sessions(), node("acp"))).toBe("terminal");
    const live = sessions();
    session(live, "s1", "running", "acp");
    expect(nodeDriver(live, node("acp"))).toBe("terminal");
    expect(nodeDriver(live, node())).toBe("terminal");
  });

  it("打开开关后原样（不丢 ACP 能力）", () => {
    setSessionModeForTest(true);
    expect(nodeDriver(sessions(), node("acp"))).toBe("acp");
  });
});

describe("nodeDriver", () => {
  it("有活着的会话取它的后端；ACP 会话 → acp，其余 → terminal", () => {
    const acp = sessions();
    session(acp, "s1", "running", "acp");
    // 节点数据说终端也不看：会话是事实。
    expect(nodeDriver(acp, node())).toBe("acp");
    const tmux = sessions();
    session(tmux, "s1", "running", "tmux");
    expect(nodeDriver(tmux, node("acp"))).toBe("terminal");
  });

  it("没有会话（或只有死的）取节点数据的 agent.driver，缺省终端", () => {
    const empty = sessions();
    expect(nodeDriver(empty, node())).toBe("terminal");
    expect(nodeDriver(empty, node("acp"))).toBe("acp");
    const dead = sessions();
    session(dead, "s1", "exited", "tmux");
    expect(nodeDriver(dead, node("acp"))).toBe("acp");
  });

  it("切驱动后下一次调用就是新值，不缓存", () => {
    const database = sessions();
    session(database, "s1", "running", "tmux", 1);
    expect(nodeDriver(database, node())).toBe("terminal");
    expect(
      nodeCapability(
        { database, settings: NO_CUSTOM_AGENTS },
        node(),
        "contextLink",
      ),
    ).toBe("no_injection");
    database.prepare("UPDATE terminal_sessions SET status = 'exited'").run();
    session(database, "s2", "running", "acp", 2);
    expect(nodeDriver(database, node())).toBe("acp");
    expect(
      nodeCapability(
        { database, settings: NO_CUSTOM_AGENTS },
        node(),
        "contextLink",
      ),
    ).toBeUndefined();
  });

  it("裸终端（没有 Agent）没有这些能力", () => {
    expect(
      nodeCapability(
        { database: sessions(), settings: NO_CUSTOM_AGENTS },
        { id: "n1", agentId: null, data: {} },
        "contextLink",
      ),
    ).toBe("undeclared");
  });
});

describe("静态检查", () => {
  const root = join(__dirname, "..");

  function sources(dir: string): string[] {
    return readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) return sources(path);
      return /\.ts$/.test(name) && !/\.test\./.test(name) ? [path] : [];
    });
  }

  const files = sources(root).map((path) => ({
    name: relative(root, path).split(sep).join("/"),
    text: readFileSync(path, "utf8"),
  }));

  it("连线与浏览器的能力位只经 nodeCapability / capabilityOn 判，不再直接问注册表", () => {
    const offenders = files
      .filter(
        (file) =>
          /hasCapability\([^)]*"(contextLink|browser)"/.test(file.text) &&
          // 历史可用性按 Agent 判，不是按节点（设计 §6.3 明确不改）。
          !["agent/node-capability.ts", "history/availability.ts"].includes(
            file.name,
          ),
      )
      .map((file) => file.name);
    expect(offenders).toEqual([]);
  });

  it("节点此刻的驱动只有 nodeDriver 一份，没有各写各的 driverOf", () => {
    const offenders = files
      .filter((file) => /function driverOf\(/.test(file.text))
      .map((file) => file.name);
    expect(offenders).toEqual([]);
  });

  it("没有调用点自己拿 nodeStateChannel 判节点的通道（schedule / send 走 stateChannelOn）", () => {
    const offenders = files
      .filter(
        (file) =>
          /\bnodeStateChannel\(/.test(file.text) &&
          !["agent/node-capability.ts", "agent/state-source.ts"].includes(
            file.name,
          ),
      )
      .map((file) => file.name);
    expect(offenders).toEqual([]);
  });
});
