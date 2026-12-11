import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { AGENT_CATALOG, type CatalogAgent } from "@armadra/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { rfc3339 } from "../workspaces/support";
import { type AgentFixture, agentFixture } from "./fixture";
import { LaunchGate, launchGate, resetLaunchGate } from "./launch-gate";
import { launchOperations } from "./routes";
import { LAUNCH_FAILED_REASON, byId, enqueue } from "../collab/send-queue";

/**
 * Ported from the pre-merge implementation — the surfaces this
 * domain answers on the runtime listener.
 */

let fixture: AgentFixture;

function statusRow(
  nodeId: string,
  patch: Partial<{
    agentId: string;
    unread: number;
    transcriptPath: string;
    sessionId: string;
  }> = {},
): void {
  fixture.database
    .prepare(
      "INSERT INTO agent_status (node_id, workspace_id, agent_id, state, unread, verified, restored, " +
        "updated_at, transcript_path, session_id) VALUES (?, ?, ?, 'done', ?, 1, 0, ?, ?, ?)",
    )
    .run(
      nodeId,
      fixture.workspaceId,
      patch.agentId ?? "claude",
      patch.unread ?? 1,
      rfc3339(),
      patch.transcriptPath ?? null,
      patch.sessionId ?? null,
    );
}

beforeEach(() => {
  fixture = agentFixture();
});

afterEach(() => {
  fixture.close();
});

describe("GET /api/agents and the protocol minor", () => {
  const ids = async (query: string): Promise<string[]> => {
    const answer = await fixture.call("GET", `/api/agents${query}`);
    expect(answer.status).toBe(200);
    return (answer.body as { id: string }[]).map((row) => row.id);
  };

  it("never sends an acp: row to a page that did not report protocol 54", async () => {
    const entry = {
      id: "acp:fixture",
      label: "Fixture",
      mark: "Fx",
      color: "#123456",
      stage: "verified",
      launch: { program: "sh", args: [] },
      protocol: 1,
      cli: { checked: ">=1.0.0 <2.0.0" },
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
    try {
      for (const query of ["", "?protocolMinor=53", "?protocolMinor=x"]) {
        expect(await ids(query), query).not.toContain("acp:fixture");
      }
      expect(await ids("?protocolMinor=54")).toContain("acp:fixture");
    } finally {
      (AGENT_CATALOG as CatalogAgent[]).splice(AGENT_CATALOG.indexOf(entry), 1);
    }
  });

  it("answers the same built-in list to every page; catalog rows only go to new ones", async () => {
    const current = await ids("?protocolMinor=54");
    const old = await ids("");
    expect(current.filter((id) => !id.startsWith("acp:"))).toEqual(old);
    expect(old.some((id) => id.startsWith("acp:"))).toBe(false);
  });
});

describe("GET /api/agent-status/{nodeId}/transcript", () => {
  it("renders the node's own conversation one line per message", async () => {
    const node = fixture.agentNode("Claude");
    const path = join(fixture.directory, "t.jsonl");
    writeFileSync(
      path,
      [
        JSON.stringify({ type: "user", message: { content: "hello" } }),
        JSON.stringify({ type: "assistant", message: { content: "hi" } }),
      ].join("\n"),
    );
    statusRow(node, { transcriptPath: path });
    const answer = await fixture.call(
      "GET",
      `/api/agent-status/${node}/transcript`,
    );
    expect(answer.status).toBe(200);
    expect(answer.body).toMatchObject({ nodeId: node, truncated: false });
    expect(String((answer.body as { text: string }).text)).toBe(
      "[用户] hello\n[助手] hi",
    );
  });

  it("answers 501 for a provider that keeps nothing readable", async () => {
    // An empty excerpt would be indistinguishable from a session that has said
    // nothing yet, and the panel would draw the blank as the truth.
    const node = fixture.agentNode("OpenCode", "opencode");
    statusRow(node, { agentId: "opencode" });
    const answer = await fixture.call(
      "GET",
      `/api/agent-status/${node}/transcript`,
    );
    expect(answer.status).toBe(501);
  });

  // Antigravity 只有会话索引：定位给得出 key，但没有记录可读。读内容的入口要答
  // 501，而不是 200 加一片空白（空白会被当成「会话什么都没说」）。
  it("answers 501 for an index-only provider whose session id is known", async () => {
    const node = fixture.agentNode("Agy", "agy");
    statusRow(node, { agentId: "agy", sessionId: "11111111-2222-3333-4444" });
    const answer = await fixture.call(
      "GET",
      `/api/agent-status/${node}/transcript`,
    );
    expect(answer.status).toBe(501);
  });

  it("answers 404 for a node that has never reported", async () => {
    const answer = await fixture.call(
      "GET",
      "/api/agent-status/nobody/transcript",
    );
    expect(answer.status).toBe(404);
  });

  it("answers 501 when the file is not a conversation it renders", async () => {
    const node = fixture.agentNode("Claude");
    const path = join(fixture.directory, "junk.jsonl");
    writeFileSync(path, "not json at all\n");
    statusRow(node, { transcriptPath: path });
    const answer = await fixture.call(
      "GET",
      `/api/agent-status/${node}/transcript`,
    );
    expect(answer.status).toBe(501);
  });
});

describe("POST /api/agent-status/{nodeId}/read", () => {
  it("clears the badge once and broadcasts only that once", async () => {
    const node = fixture.agentNode("Claude");
    statusRow(node, { unread: 1 });
    const first = await fixture.call("POST", `/api/agent-status/${node}/read`);
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ nodeId: node, unread: false });
    expect(fixture.events).toHaveLength(1);
    expect(fixture.events[0]?.event.type).toBe("agent.status");
    // A node that is already read is answered normally and not re-announced:
    // one pointless frame per finished turn on every workspace socket is what
    // this avoids.
    const second = await fixture.call("POST", `/api/agent-status/${node}/read`);
    expect(second.status).toBe(200);
    expect(fixture.events).toHaveLength(1);
  });
});

describe("POST /api/agent-status/{nodeId}/suggest-title", () => {
  it("prefers the transcript, then the pane, then the agent's own label", async () => {
    const node = fixture.agentNode("Claude");
    const path = join(fixture.directory, "t.jsonl");
    writeFileSync(
      path,
      `${JSON.stringify({ type: "user", cwd: "/a", message: { content: "port the index" } })}\n`,
    );
    statusRow(node, { transcriptPath: path });
    const fromTranscript = await fixture.call(
      "POST",
      `/api/agent-status/${node}/suggest-title`,
    );
    expect(fromTranscript.body).toEqual({
      title: "port the index",
      source: "transcript",
    });

    const second = fixture.agentNode("Second");
    statusRow(second);
    fixture.session(second, "claude");
    fixture.terminal.capture = "$ pnpm test\n";
    const fromTerminal = await fixture.call(
      "POST",
      `/api/agent-status/${second}/suggest-title`,
    );
    expect(fromTerminal.body).toEqual({
      title: "pnpm test",
      source: "terminal",
    });

    const third = fixture.agentNode("Third");
    statusRow(third);
    const fromAgent = await fixture.call(
      "POST",
      `/api/agent-status/${third}/suggest-title`,
    );
    // Always available and never wrong. No model is called for a rename.
    expect(fromAgent.body).toEqual({ title: "Claude Code", source: "agent" });
  });
});

describe("GET /api/conversations", () => {
  it("lists the index and refreshes it on demand", async () => {
    const listed = await fixture.call("GET", "/api/conversations");
    expect(listed.status).toBe(200);
    expect(Array.isArray(listed.body)).toBe(true);
    const refreshed = await fixture.call("POST", "/api/conversations/refresh");
    expect(refreshed.status).toBe(200);
    expect(refreshed.body).toHaveProperty("total");
  });
});

describe("GET /api/workspaces/{id}/deliveries", () => {
  it("answers the history without ever carrying a message body", async () => {
    fixture.database
      .prepare(
        "INSERT INTO agent_deliveries (trace_id, workspace_id, source_node_id, target_node_id, outcome, receipt, body_chars, created_at) " +
          "VALUES ('t-1', ?, 'a', 'b', 'delivered', 'echo', 42, ?)",
      )
      .run(fixture.workspaceId, rfc3339());
    const answer = await fixture.call(
      "GET",
      `/api/workspaces/${fixture.workspaceId}/deliveries`,
    );
    expect(answer.status).toBe(200);
    const rows = answer.body as Record<string, unknown>[];
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      traceId: "t-1",
      outcome: "delivered",
      bodyChars: 42,
    });
    expect(JSON.stringify(rows[0])).not.toContain('body":');
  });

  it("answers 404 for a workspace nobody has, not an empty list", async () => {
    const answer = await fixture.call("GET", "/api/workspaces/nope/deliveries");
    expect(answer.status).toBe(404);
  });
});

/**
 * 同一条路径的第二个切片（设计 §4.6 的可见性、§10 的「排队 N」）：目标那一侧
 * 的人要看得见排在自己终端前面的是什么，并且能拒收一条。
 */
describe("GET /api/workspaces/{id}/deliveries?node=", () => {
  function queueRow(
    id: string,
    target: string,
    patch: Partial<{ source: string; state: string; reason: string }> = {},
  ): void {
    const now = Math.floor(Date.now() / 1000);
    fixture.database
      .prepare(
        "INSERT INTO agent_send_queue (id, workspace_id, source_node_id, target_node_id, origin, " +
          "message_key, body, hops, trail, created_at, expires_at, attempts, state, last_reason) " +
          "VALUES (?, ?, ?, ?, 'send', NULL, ?, 1, '[]', ?, ?, 0, ?, ?)",
      )
      .run(
        id,
        fixture.workspaceId,
        patch.source ?? "planner",
        target,
        "请你看一眼",
        now,
        now + 300,
        patch.state ?? "queued",
        patch.reason ?? null,
      );
  }

  it("列出排在这个目标前面的那些，带位置与理由，不带正文", async () => {
    const target = fixture.agentNode("Codex", "codex");
    queueRow("q-1", target, { reason: "LEASE_HELD_BY_HUMAN" });
    queueRow("q-2", target);
    queueRow("q-other", "somebody-else");
    const answer = await fixture.call(
      "GET",
      `/api/workspaces/${fixture.workspaceId}/deliveries?node=${target}`,
    );
    expect(answer.status).toBe(200);
    const rows = answer.body as Record<string, unknown>[];
    expect(rows.map((row) => row.id)).toEqual(["q-1", "q-2"]);
    expect(rows[0]).toMatchObject({
      position: 1,
      bodyChars: 5,
      reason: "LEASE_HELD_BY_HUMAN",
    });
    expect(JSON.stringify(rows)).not.toContain("请你看一眼");
  });

  it("人拒收一条还排着的；已经在投的那条收不回来", async () => {
    const target = fixture.agentNode("Codex", "codex");
    queueRow("q-1", target);
    queueRow("q-2", target, { state: "delivering" });
    const cancelled = await fixture.call(
      "DELETE",
      `/api/workspaces/${fixture.workspaceId}/deliveries/q-1`,
    );
    expect(cancelled.status).toBe(200);
    expect(cancelled.body).toEqual({ cancelled: true });

    const late = await fixture.call(
      "DELETE",
      `/api/workspaces/${fixture.workspaceId}/deliveries/q-2`,
    );
    expect(late.body).toEqual({ cancelled: false });

    const rest = await fixture.call(
      "GET",
      `/api/workspaces/${fixture.workspaceId}/deliveries?node=${target}`,
    );
    expect((rest.body as { id: string }[]).map((row) => row.id)).toEqual([
      "q-2",
    ]);
  });

  it("别的工作空间的 id 删不掉这一条", async () => {
    const target = fixture.agentNode("Codex", "codex");
    queueRow("q-1", target);
    const answer = await fixture.call(
      "DELETE",
      "/api/workspaces/nope/deliveries/q-1",
    );
    expect(answer.status).toBe(404);
  });
});

describe("POST /api/control/confirm/{requestId}", () => {
  it("says the dialog was too late rather than failing", async () => {
    const answer = await fixture.call(
      "POST",
      "/api/control/confirm/never-minted",
      { approve: true },
    );
    expect(answer.status).toBe(200);
    expect(answer.body).toEqual({
      requestId: "never-minted",
      approve: true,
      accepted: false,
    });
  });

  it("refuses a body that does not say yes or no", async () => {
    const answer = await fixture.call("POST", "/api/control/confirm/x", {});
    expect(answer.status).toBe(400);
  });
});

describe("the handoff routes", () => {
  it("prepares, previews, accepts and lists over HTTP", async () => {
    const source = fixture.agentNode("Source");
    const target = fixture.agentNode("Target", "codex");
    fixture.link(source, target);
    const sourceSession = fixture.session(source, "claude");
    const targetSession = fixture.session(target, "codex");

    const prepared = await fixture.call(
      "POST",
      `/api/workspaces/${fixture.workspaceId}/handoffs`,
      {
        sourceNodeId: source,
        sourceSessionId: sourceSession,
        sourceGeneration: 1,
        target: {
          kind: "node",
          nodeId: target,
          sessionId: targetSession,
          generation: 1,
        },
        sections: { goal: "finish it" },
        byteBudget: 8192,
        includeTranscript: false,
      },
    );
    expect(prepared.status).toBe(200);
    const view = prepared.body as {
      bundle: { handoffId: string };
      digest: string;
    };

    const fetched = await fixture.call(
      "GET",
      `/api/workspaces/${fixture.workspaceId}/handoffs/${view.bundle.handoffId}`,
    );
    expect(fetched.status).toBe(200);

    const accepted = await fixture.call(
      "POST",
      `/api/workspaces/${fixture.workspaceId}/handoffs/${view.bundle.handoffId}/accept`,
      { expectedDigest: view.digest },
    );
    expect(accepted.status).toBe(200);
    expect(accepted.body).toMatchObject({ state: "queued", attempts: 1 });

    const listed = await fixture.call(
      "GET",
      `/api/workspaces/${fixture.workspaceId}/handoffs`,
    );
    expect(listed.body).toHaveLength(1);
    const forNode = await fixture.call(
      "GET",
      `/api/workspaces/${fixture.workspaceId}/handoffs?sourceNodeId=${target}`,
    );
    // Both directions: a target sees what was addressed to it.
    expect(forNode.body).toHaveLength(1);

    const cancelled = await fixture.call(
      "POST",
      `/api/workspaces/${fixture.workspaceId}/handoffs/${view.bundle.handoffId}/cancel`,
      {
        expectedDigest: (accepted.body as { digest: string }).digest,
      },
    );
    expect(cancelled.body).toMatchObject({ state: "cancelled" });
  });

  it("refuses a prepare body that is missing what it needs", async () => {
    const answer = await fixture.call(
      "POST",
      `/api/workspaces/${fixture.workspaceId}/handoffs`,
      { sections: { goal: "x" } },
    );
    expect(answer.status).toBe(400);
  });

  it("answers 404 for a handoff that is not in this workspace", async () => {
    const answer = await fixture.call(
      "GET",
      `/api/workspaces/${fixture.workspaceId}/handoffs/nope`,
    );
    expect(answer.status).toBe(404);
  });
});

describe("没有转录文件也读得到：OpenCode 的库与 Pi 的兜底定位", () => {
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const key of ["XDG_DATA_HOME", "PI_CODING_AGENT_DIR"]) {
      saved[key] = process.env[key];
    }
    process.env.XDG_DATA_HOME = join(fixture.directory, "xdg");
    process.env.PI_CODING_AGENT_DIR = join(fixture.directory, "pi");
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  function openCodeDatabase(title: string): void {
    const dir = join(fixture.directory, "xdg", "opencode");
    mkdirSync(dir, { recursive: true });
    const database = new DatabaseSync(join(dir, "opencode.db"));
    database.exec(
      "CREATE TABLE session (id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT NOT NULL, " +
        "title TEXT NOT NULL, time_updated INTEGER NOT NULL, cost REAL NOT NULL DEFAULT 0, " +
        "tokens_input INTEGER NOT NULL DEFAULT 0);" +
        "CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, " +
        "time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL);" +
        "CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT NOT NULL, session_id TEXT NOT NULL, " +
        "time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL);",
    );
    database
      .prepare(
        "INSERT INTO session (id, parent_id, directory, title, time_updated) VALUES (?, NULL, ?, ?, ?)",
      )
      .run("ses_x", fixture.directory, title, 2_000);
    const message = database.prepare(
      "INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, 'ses_x', ?, ?, ?)",
    );
    const part = database.prepare(
      "INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES (?, ?, 'ses_x', 0, 0, ?)",
    );
    message.run("msg_1", 1_000, 1_000, JSON.stringify({ role: "user" }));
    part.run(
      "prt_1",
      "msg_1",
      JSON.stringify({ type: "text", text: "修复导出按钮" }),
    );
    message.run("msg_2", 2_000, 2_000, JSON.stringify({ role: "assistant" }));
    part.run("prt_2", "msg_2", JSON.stringify({ type: "text", text: "好的" }));
    database.close();
  }

  it("OpenCode：转录面板按会话 id 读库，改名建议取会话标题", async () => {
    openCodeDatabase("导出按钮没反应");
    const node = fixture.agentNode("OpenCode", "opencode");
    statusRow(node, { agentId: "opencode", sessionId: "ses_x" });
    const transcript = await fixture.call(
      "GET",
      `/api/agent-status/${node}/transcript`,
    );
    expect(transcript.status).toBe(200);
    expect((transcript.body as { text: string }).text).toBe(
      "[用户] 修复导出按钮\n[助手] 好的",
    );
    const title = await fixture.call(
      "POST",
      `/api/agent-status/${node}/suggest-title`,
    );
    expect(title.body).toEqual({
      title: "导出按钮没反应",
      source: "transcript",
    });
  });

  it("OpenCode 还是占位标题时，改名建议退回首条用户消息", async () => {
    openCodeDatabase("New session - 2026-10-02T03:00:00.000Z");
    const node = fixture.agentNode("OpenCode", "opencode");
    statusRow(node, { agentId: "opencode", sessionId: "ses_x" });
    const title = await fixture.call(
      "POST",
      `/api/agent-status/${node}/suggest-title`,
    );
    expect(title.body).toEqual({ title: "修复导出按钮", source: "transcript" });
  });

  it("Pi 没报转录路径也没报会话 id：按终端的 cwd 加启动时间找到会话文件", async () => {
    const node = fixture.agentNode("Pi", "pi");
    statusRow(node, { agentId: "pi" });
    fixture.session(node, "pi");
    // 终端一分钟前起的，Pi 的会话文件在那之后才写。
    fixture.database
      .prepare(
        "UPDATE terminal_sessions SET created_at = ? WHERE owner_node_id = ?",
      )
      .run(new Date(Date.now() - 60_000).toISOString(), node);
    const dir = join(fixture.directory, "pi", "sessions", "--encoded-cwd--");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(
        dir,
        "2026-10-02T03-00-00-000Z_0f5c1d9e-0000-4000-8000-000000000001.jsonl",
      ),
      [
        JSON.stringify({
          type: "session",
          id: "0f5c1d9e-0000-4000-8000-000000000001",
          cwd: fixture.directory,
        }),
        JSON.stringify({
          type: "message",
          message: { role: "user", content: "整理一下依赖" },
        }),
      ].join("\n") + "\n",
    );
    const transcript = await fixture.call(
      "GET",
      `/api/agent-status/${node}/transcript`,
    );
    expect(transcript.status).toBe(200);
    expect((transcript.body as { text: string }).text).toBe(
      "[用户] 整理一下依赖",
    );
  });
});

describe("/api/agents/ama/credentials", () => {
  it("stores a key and answers only whether it is set", async () => {
    const key = "sk-route-test-not-real";
    const put = await fixture.call(
      "PUT",
      "/api/agents/ama/credentials/anthropic",
      { apiKey: key },
    );
    expect(put.status).toBe(200);
    expect(JSON.stringify(put.body)).not.toContain(key);
    const status = put.body as {
      backend: string;
      providers: { id: string; isSet: boolean }[];
    };
    expect(status.providers.find((entry) => entry.id === "anthropic")).toEqual({
      id: "anthropic",
      isSet: true,
    });
    const read = await fixture.call("GET", "/api/agents/ama/credentials");
    expect(JSON.stringify(read.body)).not.toContain(key);
    const cleared = await fixture.call(
      "DELETE",
      "/api/agents/ama/credentials/anthropic",
    );
    expect(
      (cleared.body as typeof status).providers.some((entry) => entry.isSet),
    ).toBe(false);
  });

  it("refuses an unknown provider and a key that is not one line", async () => {
    const unknown = await fixture.call(
      "PUT",
      "/api/agents/ama/credentials/chatgpt",
      { apiKey: "x" },
    );
    expect(unknown.status).toBe(400);
    expect(unknown.body).toMatchObject({ code: "bad_request" });
    const multiline = await fixture.call(
      "PUT",
      "/api/agents/ama/credentials/openai",
      { apiKey: "a\nb" },
    );
    expect(multiline.status).toBe(400);
  });
});

describe("launch gate routes (契约 §52)", () => {
  afterEach(() => resetLaunchGate());

  const fast = { delay: async () => {}, graceMs: 0, pollMs: 0 };

  function queueFor(target: string, source: string): string {
    const id = `q-${target}`;
    const inserted = enqueue(fixture.database, {
      id,
      workspaceId: fixture.workspaceId,
      sourceNodeId: source,
      targetNodeId: target,
      origin: "first-task",
      body: "做这件事",
      hops: 0,
      trail: [],
      now: Math.floor(Date.now() / 1000),
      state: "queued",
    });
    expect(inserted.kind).toBe("inserted");
    return id;
  }

  it("grants a slot over HTTP, one codex at a time", async () => {
    resetLaunchGate(new LaunchGate());
    const a = fixture.agentNode("a", "codex");
    const b = fixture.agentNode("b", "codex");
    const first = await fixture.call("POST", "/api/agents/launch-slot", {
      workspaceId: fixture.workspaceId,
      nodeId: a,
      agentId: "codex",
    });
    expect(first).toMatchObject({ status: 200, body: { granted: true } });
    expect(launchGate().holds(a)).toBe(true);
    const second = fixture.call("POST", "/api/agents/launch-slot", {
      workspaceId: fixture.workspaceId,
      nodeId: b,
      agentId: "codex",
    });
    expect(launchGate().position(b)).toBe(1);
    launchGate().forget(b);
    expect((await second).body).toMatchObject({ granted: false });
  });

  it("refuses a node from another workspace and an unknown agent", async () => {
    const a = fixture.agentNode("a", "codex");
    const other = await fixture.call("POST", "/api/agents/launch-slot", {
      workspaceId: "elsewhere",
      nodeId: a,
      agentId: "codex",
    });
    expect(other.status).toBe(404);
    const bad = await fixture.call("POST", "/api/agents/launch-slot", {
      workspaceId: fixture.workspaceId,
      nodeId: a,
      agentId: "gemini",
    });
    expect(bad.status).toBe(400);
  });

  it("calls an emptied pane with no report a failed launch, and settles the queue on the second", async () => {
    const lead = fixture.agentNode("lead", "ama");
    const member = fixture.agentNode("member", "codex");
    fixture.session(member, "codex");
    const queued = queueFor(member, lead);
    fixture.terminal.foreground = { command: "zsh", children: [] };
    const operations = launchOperations(fixture.collab, { watch: fast });
    const body = {
      workspaceId: fixture.workspaceId,
      nodeId: member,
      agentId: "codex",
    };

    expect(await operations.result({ ...body, attempt: 1 })).toEqual({
      verdict: "failed",
      settled: 0,
    });
    expect(byId(fixture.database, queued)?.state).toBe("queued");

    expect(await operations.result({ ...body, attempt: 2 })).toEqual({
      verdict: "failed",
      settled: 1,
    });
    expect(byId(fixture.database, queued)).toMatchObject({
      state: "cancelled",
      settledBy: "gate",
      lastReason: LAUNCH_FAILED_REASON,
    });
  });

  it("is started while the CLI runs, and unknown when the backend cannot say", async () => {
    const member = fixture.agentNode("member", "codex");
    fixture.session(member, "codex");
    const operations = launchOperations(fixture.collab, {
      watch: { ...fast, windowMs: 0 },
    });
    const body = {
      workspaceId: fixture.workspaceId,
      nodeId: member,
      agentId: "codex",
    };
    fixture.terminal.foreground = { command: "zsh", children: ["codex"] };
    expect((await operations.result(body)).verdict).toBe("started");
    fixture.terminal.foreground = { children: [] };
    expect((await operations.result(body)).verdict).toBe("unknown");
  });
});
