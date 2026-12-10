import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type AgentFixture, agentFixture } from "../agent/fixture";
import { recordNumberedReport } from "../collab/refs";
import { installContract } from "../http/rpc";
import { WorkflowEngine } from "../workflow/engine";
import { setWorkflowDomain } from "../workflow/registry";
import { installWorkflowRoutes } from "../workflow/routes";
import { WorkflowService } from "../workflow/service";
import { recordTaskStart } from "../workflow/task-runs";
import { canonicalJson } from "./message";

/**
 * `coordinator.reports`（契约 §143）的对偶测试：路由表、旧路径（经 HTTP）与
 * procedure 三种答法一致，包括 404 与坏的分页参数。做法同 `parity-workflows.test.ts`。
 */

let f: AgentFixture;
let engine: WorkflowEngine;
let base: string;
let taskId: string;

const W = "/api/workflows";

beforeAll(async () => {
  f = agentFixture();
  const coordinator = f.agentNode("Lead", "claude");
  const member = f.agentNode("Member", "codex");
  engine = new WorkflowEngine({
    database: f.database,
    collab: () => f.collab,
    sweepEveryMs: false,
    launch: () => {},
  });
  const service = new WorkflowService({
    database: f.database,
    engine,
    collab: () => f.collab,
  });
  setWorkflowDomain({ engine, service, stop: () => engine.stop() });
  installWorkflowRoutes(f.server, service);
  installContract(f.server, { validateOutput: true, platform: f.platform });
  const listener = f.server.createListener();
  await new Promise<void>((done) => listener.listen(0, "127.0.0.1", done));
  base = `http://127.0.0.1:${(listener.address() as AddressInfo).port}`;
  taskId = `sess:${member}`;
  recordTaskStart(f.database, {
    taskId,
    coordinatorNodeId: coordinator,
    runnerId: "codex",
    nodeId: member,
    now: 1_000,
    task: "审查 src/x",
  });
  for (let n = 1; n <= 12; n += 1) {
    recordNumberedReport(f.database, taskId, {
      state: "progress",
      summary: `第 ${n} 条`,
      at: new Date(1_000 + n).toISOString(),
    });
  }
});

afterAll(async () => {
  setWorkflowDomain(undefined);
  await engine.stop();
  await f.server.close();
  f.close();
});

interface Answer {
  readonly status: number;
  readonly body: unknown;
}

async function table(path: string): Promise<Answer> {
  const answer = await f.call("GET", path);
  return { status: answer.status, body: answer.body };
}

async function legacy(path: string): Promise<Answer> {
  const response = await fetch(`${base}${path}`);
  const text = await response.text();
  return {
    status: response.status,
    body: text === "" ? undefined : JSON.parse(text),
  };
}

async function procedure(input: unknown): Promise<Answer> {
  const response = await fetch(`${base}/api/rpc/coordinator/reports`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ json: input }),
  });
  const body = JSON.parse(await response.text()) as Record<string, unknown>;
  if (response.ok) return { status: response.status, body: body.json };
  const { requestId: _requestId, ...rest } = body;
  return { status: response.status, body: rest };
}

function expectParity(answers: readonly [Answer, Answer, Answer]): void {
  const [old, rest, rpc] = answers;
  const text = (answer: Answer) => canonicalJson(answer.body as never);
  expect(rest.status).toBe(old.status);
  expect(rpc.status).toBe(old.status >= 400 ? old.status : 200);
  expect(text(rest)).toBe(text(old));
  expect(text(rpc)).toBe(text(old));
}

describe("coordinator.reports", () => {
  it("倒序分页，hasMore 与 ref 随页走，三种答法一致", async () => {
    const path = `${W}/tasks/${encodeURIComponent(taskId)}/reports`;
    const first = [
      await table(path),
      await legacy(path),
      await procedure({ taskId }),
    ] as const;
    const body = first[0].body as {
      reports: { n: number; ref: string }[];
      hasMore: boolean;
    };
    expect(first[0].status).toBe(200);
    expect(body.reports.map((row) => row.n)).toEqual([
      12, 11, 10, 9, 8, 7, 6, 5, 4, 3,
    ]);
    expect(body.reports[0]?.ref).toBe(`${taskId}:r12`);
    expect(body.hasMore).toBe(true);
    expectParity(first);
    const rest = [
      await table(`${path}?before=3&limit=5`),
      await legacy(`${path}?before=3&limit=5`),
      await procedure({ taskId, before: 3, limit: 5 }),
    ] as const;
    expect(rest[0].body).toMatchObject({
      reports: [{ n: 2 }, { n: 1 }],
      hasMore: false,
    });
    expectParity(rest);
  });

  it("缺的任务 404；坏的分页参数 400", async () => {
    const gone = [
      await table(`${W}/tasks/nope/reports`),
      await legacy(`${W}/tasks/nope/reports`),
      await procedure({ taskId: "nope" }),
    ] as const;
    expect(gone[0]).toMatchObject({ status: 404, body: { code: "not_found" } });
    expectParity(gone);
    const path = `${W}/tasks/${encodeURIComponent(taskId)}/reports`;
    for (const answer of [
      await table(`${path}?before=0`),
      await legacy(`${path}?limit=x`),
    ]) {
      expect(answer).toMatchObject({
        status: 400,
        body: { code: "bad_request" },
      });
    }
  });
});
