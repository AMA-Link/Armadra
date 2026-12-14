import {
  AGENT_CATALOG,
  type CatalogAgent,
  setSessionModeForTest,
} from "@armadra/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { type AgentFixture, agentFixture } from "../agent/fixture";
import { forgetProbes, rememberProbe } from "../agent/probe";
import type { AgentSettings } from "../agent/registry";
import { isDrivenOverAcp, spawnAcpNode } from "./acp-node-spawn";

import type { TerminalManager, TerminalSession } from "./manager";

/**
 * 终端侧起 ACP 节点与「这个节点按 ACP 驱动吗」都按 `adapterFor` 判：目录家
 * （`acp:<名>`，契约 §145）与内置家走同一条路。
 */

const catalog = AGENT_CATALOG as CatalogAgent[];
const settings: AgentSettings = { customAgents: () => [] };
let fixture: AgentFixture;
let entry: CatalogAgent;

beforeEach(() => {
  fixture = agentFixture();
  entry = {
    id: "acp:spawn-fixture",
    label: "Fixture",
    mark: "Fx",
    color: "#123456",
    stage: "verified",
    launch: { program: "armadra-spawn-fixture", args: [] },
    protocol: 1,
    cli: { checked: ">=1.0.0 <2.0.0" },
    install: [{ kind: "detect" }],
    docs: { install: "https://example.com/install" },
    modes: { default: {}, "auto-edit": null, "full-auto": null, plan: null },
    verified: {
      load: true,
      mcp: false,
      modes: false,
      models: false,
      login: false,
      limits: false,
      source: "fixture 1.0.0",
    },
  };
  catalog.push(entry);
  rememberProbe({
    agentId: entry.id,
    launchCmd: "armadra-spawn-fixture",
    version: "1.0.0",
    status: "ok",
    probedAt: new Date().toISOString(),
  });
});

afterEach(() => {
  catalog.splice(catalog.indexOf(entry), 1);
  forgetProbes();
  fixture.close();
});

describe("spawnAcpNode", () => {
  function run(agentId: string): Promise<unknown[]> {
    const nodeId = fixture.agentNode("Agent", agentId);
    const specs: unknown[] = [];
    const manager = {
      isAlive: () => false,
      session: () => {
        throw new Error("no session");
      },
      spawn: async (spec: unknown) => {
        specs.push(spec);
        return { id: "s1" } as unknown as TerminalSession;
      },
    } as unknown as TerminalManager;
    return spawnAcpNode(fixture.database, manager, () => [], {
      workspaceId: fixture.workspaceId,
      nodeId,
      agentId,
      cwd: fixture.directory,
    }).then(() => specs);
  }

  it("目录家以条目里的程序起 ACP 行", async () => {
    const [spec] = await run(entry.id);
    expect(spec).toMatchObject({
      command: "armadra-spawn-fixture",
      backend: "acp",
      agentId: entry.id,
    });
  });

  it("内置家仍用适配器表里的程序", async () => {
    const [spec] = await run("opencode");
    expect(spec).toMatchObject({ command: "opencode", backend: "acp" });
  });
});

describe("isDrivenOverAcp", () => {
  it("driver 为 acp 且 adapterFor 认得这个 Agent 才算", () => {
    const acp = { id: entry.id, driver: "acp" };
    expect(isDrivenOverAcp(acp, settings, entry.id)).toBe(true);
    expect(isDrivenOverAcp({ id: entry.id }, settings, entry.id)).toBe(false);
    expect(isDrivenOverAcp(acp, settings, "acp:unknown")).toBe(false);
    expect(
      isDrivenOverAcp({ id: "claude", driver: "acp" }, settings, "claude"),
    ).toBe(true);
    expect(isDrivenOverAcp(null, settings, entry.id)).toBe(false);
  });
});

describe("isDrivenOverAcp，会话模式关着（Armadra#1208）", () => {
  afterEach(() => setSessionModeForTest(true));

  it("节点数据说 acp 也按终端起：没有任何节点走适配器", () => {
    setSessionModeForTest(false);
    expect(
      isDrivenOverAcp({ id: entry.id, driver: "acp" }, settings, entry.id),
    ).toBe(false);
    expect(
      isDrivenOverAcp({ id: "claude", driver: "acp" }, settings, "claude"),
    ).toBe(false);
  });
});
