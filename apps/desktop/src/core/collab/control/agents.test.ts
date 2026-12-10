import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { AGENT_CATALOG, type CatalogAgent } from "@armadra/shared";

import {
  type AgentFixture,
  agentFixture,
  callerFor,
} from "../../agent/fixture";
import { setPreflightDepsForTest } from "../../agent/preflight";
import { availableAgentIds } from "../../agent/registry";
import { upsertAgentStatus } from "../../hook/store";
import { loadBoard } from "../../canvas/documents";
import { setAdapterProbeForTest } from "./agent-driver";
import { controlDispatcher, type ControlOutcome } from "./index";

/** `canvas agents` 与选前预检（`open-agent` / `team` 建任何东西之前）。 */

let fixture: AgentFixture;
let boss: string;
let installed: Set<string>;

async function run(
  verb: string,
  args: Record<string, unknown> = {},
): Promise<ControlOutcome> {
  const dispatcher = controlDispatcher();
  if (dispatcher === undefined) throw new Error("no dispatcher");
  return dispatcher.dispatch(verb, callerFor(fixture, boss), args);
}

function ok(outcome: ControlOutcome): Record<string, unknown> {
  if (!outcome.ok)
    throw new Error(`refused: ${outcome.code} ${outcome.message}`);
  return outcome.body;
}

function refusal(outcome: ControlOutcome) {
  if (outcome.ok) throw new Error("expected a refusal");
  return outcome;
}

function nodeCount(): number {
  return loadBoard(fixture.database, fixture.workspaceId, fixture.boardId).nodes
    .length;
}

/** 一个有活着会话、停在某个原因上的成员。 */
function limitedMember(
  agentId: string,
  reason: "quota" | "rate_limited" | "auth",
  extra: { resetsAt?: string; model?: string; live?: boolean } = {},
): string {
  const node = fixture.agentNode(`m-${agentId}-${reason}`, agentId);
  if (extra.live !== false) fixture.session(node, agentId);
  if (extra.model !== undefined) {
    fixture.database.prepare("UPDATE nodes SET data_json = ? WHERE id = ?").run(
      JSON.stringify({
        kind: "terminal",
        agent: { id: agentId, model: extra.model },
      }),
      node,
    );
  }
  upsertAgentStatus(
    fixture.database,
    {
      nodeId: node,
      workspaceId: fixture.workspaceId,
      agentId,
      state: "blocked",
      stateSource: "hook",
      unread: false,
      sessionId: "prov",
      verified: true,
      lastEventAt: new Date().toISOString(),
      blockReason: reason,
      blockSource: "hook",
      ...(extra.resetsAt === undefined
        ? {}
        : { blockResetsAt: extra.resetsAt }),
    } as never,
    new Date().toISOString(),
  );
  return node;
}

type Row = {
  id: string;
  kind: string;
  installed: boolean;
  version: string | null;
  outdated: unknown;
  login: string;
  limit: { reason: string; resetsAt?: string; model?: string } | null;
  suspect: string | null;
  drivers: Record<
    string,
    {
      available: boolean;
      reasons: string[];
      dispatch: boolean;
      resume?: boolean;
      modes?: string[];
    }
  >;
  models: unknown[];
};

async function rows(args: Record<string, unknown> = {}): Promise<Row[]> {
  const body = ok(await run("agents", args));
  return (body.result as { agents: Row[] }).agents;
}

beforeEach(() => {
  installed = new Set(availableAgentIds(undefined));
  setPreflightDepsForTest({
    installed: (_settings, id) => installed.has(id),
    programInstalled: () => true,
    usageLogin: () => false,
  });
  // 这台机器上有没有真装 ACP 适配器不该左右用例：缺省都当没装，节点走终端驱动。
  setAdapterProbeForTest(() => undefined);
  fixture = agentFixture();
  boss = fixture.agentNode("Boss", "claude");
  fixture.session(boss, "claude");
});

afterEach(() => {
  fixture.close();
  setPreflightDepsForTest();
  setAdapterProbeForTest();
});

describe("canvas agents", () => {
  it("answers one row per available agent with the documented shape", async () => {
    const all = await rows();
    expect(all.map((row) => row.id)).toEqual(
      availableAgentIds(fixture.collab.settings),
    );
    const claude = all.find((row) => row.id === "claude") as Row;
    expect(claude).toMatchObject({
      id: "claude",
      kind: "builtin",
      installed: true,
      outdated: null,
      login: "unknown",
      limit: null,
      suspect: null,
    });
    expect(Object.keys(claude.drivers).sort()).toEqual(["acp", "terminal"]);
    expect(claude.drivers.terminal).toMatchObject({
      available: true,
      dispatch: true,
    });
    expect(claude.drivers.acp?.modes).toContain("default");
    expect(Array.isArray(claude.models)).toBe(true);
  });

  it("--agent narrows to one row; an unknown one is a 400", async () => {
    expect((await rows({ agent: "claude" })).map((row) => row.id)).toEqual([
      "claude",
    ]);
    expect(refusal(await run("agents", { agent: "nope" })).status).toBe(400);
  });

  it("reports an agent that is not installed, with cli_missing", async () => {
    installed.delete("codex");
    const codex = (await rows({ agent: "codex" }))[0] as Row;
    expect(codex.installed).toBe(false);
    expect(codex.drivers.terminal?.available).toBe(false);
    expect(codex.drivers.terminal?.reasons).toContain("cli_missing");
  });

  it("agy has no terminal injection: not dispatchable there", async () => {
    const agy = (await rows({ agent: "agy" }))[0] as Row;
    expect(agy.drivers.terminal?.dispatch).toBe(false);
    expect(agy.drivers.terminal?.reasons).toContain("no_injection");
  });

  it("shows limit from a member with a live session; expired resetsAt and sessionless nodes do not count", async () => {
    limitedMember("claude", "quota", { resetsAt: "2099-01-01T00:00:00.000Z" });
    expect(((await rows({ agent: "claude" }))[0] as Row).limit).toMatchObject({
      reason: "quota",
      resetsAt: "2099-01-01T00:00:00.000Z",
    });

    limitedMember("codex", "quota", { resetsAt: "2000-01-01T00:00:00.000Z" });
    expect(((await rows({ agent: "codex" }))[0] as Row).limit).toBeNull();

    limitedMember("opencode", "quota", { live: false });
    expect(((await rows({ agent: "opencode" }))[0] as Row).limit).toBeNull();
  });

  it("login: required from an auth-blocked live member, ok from usage", async () => {
    limitedMember("codex", "auth");
    expect(((await rows({ agent: "codex" }))[0] as Row).login).toBe("required");
    setPreflightDepsForTest({
      installed: () => true,
      programInstalled: () => true,
      usageLogin: (_s, id) => id === "claude",
    });
    expect(((await rows({ agent: "claude" }))[0] as Row).login).toBe("ok");
  });

  it("lists a catalog entry as kind catalog with no terminal driver", async () => {
    const entry = {
      id: "acp:fixture",
      label: "Fixture",
      mark: "Fx",
      color: "#123456",
      stage: "verified",
      launch: { program: "sh", args: [] },
      protocol: 1,
      cli: {},
      install: [{ kind: "detect" }],
      docs: { install: "https://example.com" },
      modes: { default: {}, "auto-edit": null, "full-auto": null, plan: null },
      verified: {
        load: false,
        mcp: false,
        modes: false,
        models: false,
        login: false,
        limits: false,
        source: "fixture",
      },
    } as unknown as CatalogAgent;
    (AGENT_CATALOG as CatalogAgent[]).push(entry);
    installed.add("acp:fixture");
    try {
      const row = (await rows({ agent: "acp:fixture" }))[0] as Row;
      expect(row.kind).toBe("catalog");
      expect(row.drivers.terminal).toMatchObject({
        available: false,
        reasons: ["no_terminal_driver"],
      });
      expect(row.models).toEqual([]);
    } finally {
      (AGENT_CATALOG as CatalogAgent[]).splice(AGENT_CATALOG.indexOf(entry), 1);
    }
  });
});

describe("open-agent preflight", () => {
  it("refuses an uninstalled agent without creating a node", async () => {
    installed.delete("codex");
    const before = nodeCount();
    const refused = refusal(
      await run("open-agent", { agent: "codex", task: "do it" }),
    );
    expect(refused).toMatchObject({ status: 409, code: "agent_unavailable" });
    expect(refused.detail).toMatchObject({
      reason: "not_installed",
      agent: "codex",
    });
    expect(nodeCount()).toBe(before);
  });

  it("refuses a quota-limited agent with alternatives in order, capped at three", async () => {
    limitedMember("claude", "quota", { resetsAt: "2099-01-01T00:00:00.000Z" });
    const before = nodeCount();
    const refused = refusal(
      await run("open-agent", { agent: "claude", task: "do it" }),
    );
    expect(refused).toMatchObject({ status: 409, code: "agent_unavailable" });
    const detail = refused.detail as {
      reason: string;
      resetsAt: string;
      alternatives: { agent: string }[];
    };
    expect(detail.reason).toBe("limited");
    expect(detail.resetsAt).toBe("2099-01-01T00:00:00.000Z");
    expect(detail.alternatives.length).toBeLessThanOrEqual(3);
    expect(detail.alternatives.length).toBeGreaterThan(0);
    const order = availableAgentIds(fixture.collab.settings).filter(
      (id) => id !== "claude" && installed.has(id),
    );
    // 次序是注册次序的一个前缀子序列。
    const positions = detail.alternatives.map((alt) =>
      order.indexOf(alt.agent),
    );
    expect(positions.every((at) => at >= 0)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
    expect(nodeCount()).toBe(before);
  });

  it("leaves out alternatives that would be refused themselves", async () => {
    limitedMember("claude", "quota");
    const first = availableAgentIds(fixture.collab.settings).find(
      (id) => id !== "claude",
    ) as string;
    limitedMember(first, "quota");
    const refused = refusal(
      await run("open-agent", { agent: "claude", task: "do it" }),
    );
    const alts = (refused.detail as { alternatives: { agent: string }[] })
      .alternatives;
    expect(alts.map((alt) => alt.agent)).not.toContain(first);
  });

  it("quota is per model: another model passes, the limited one does not", async () => {
    limitedMember("claude", "quota", { model: "opus" });
    expect(
      refusal(
        await run("open-agent", {
          agent: "claude",
          task: "x",
          model: "opus",
        }),
      ).detail,
    ).toMatchObject({ reason: "limited" });
    ok(await run("open-agent", { agent: "claude", task: "x", model: "haiku" }));
  });

  it("--ignore-limit skips only the limit row", async () => {
    limitedMember("claude", "quota");
    ok(
      await run("open-agent", {
        agent: "claude",
        task: "x",
        "ignore-limit": true,
      }),
    );
    installed.delete("claude");
    expect(
      refusal(
        await run("open-agent", {
          agent: "claude",
          task: "x",
          "ignore-limit": true,
        }),
      ).detail,
    ).toMatchObject({ reason: "not_installed" });
  });

  it("refuses a login_required agent", async () => {
    limitedMember("codex", "auth");
    expect(
      refusal(await run("open-agent", { agent: "codex", task: "x" })).detail,
    ).toMatchObject({ reason: "login_required" });
  });

  it("a rate limit only adds a warning to the answer", async () => {
    limitedMember("claude", "rate_limited");
    const body = ok(
      await run("open-agent", { agent: "claude", task: "x", "dry-run": true }),
    );
    expect(
      (body.result as { warnings: { code: string }[] }).warnings.map(
        (warning) => warning.code,
      ),
    ).toContain("rate_limited");
  });

  it("agy with a task is dispatchable only over ACP; the refusal carries reasons", async () => {
    // 终端形态：直接指定 surface 的入口由交接走；这里 agy 缺省走 ACP，不被预检拒。
    const body = await run("open-agent", {
      agent: "agy",
      task: "x",
      "dry-run": true,
    });
    if (body.ok) return;
    expect(body.code).toBe("target_surface_unsupported");
  });
});

describe("team preflight", () => {
  it("one refused role refuses the whole call and names the role", async () => {
    limitedMember("claude", "quota");
    const before = nodeCount();
    const refused = refusal(
      await run("team", {
        member: ["codex|Scout|look around", "claude|Writer|write it"],
      }),
    );
    expect(refused).toMatchObject({ status: 409, code: "agent_unavailable" });
    expect(refused.detail).toMatchObject({ role: "Writer", reason: "limited" });
    expect(refused.message).toContain("Writer");
    expect(nodeCount()).toBe(before);
  });

  it("passes when every role passes", async () => {
    ok(
      await run("team", {
        member: ["codex|Scout|look around", "claude|Writer|write it"],
        "dry-run": true,
      }),
    );
  });
});
