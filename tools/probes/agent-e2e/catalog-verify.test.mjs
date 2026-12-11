import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { prepareHome, scrub } from "./catalog-acp.mjs";
import {
  compareReplay,
  parseArgs,
  stubArrivals,
  verifyAgent,
} from "./catalog-verify.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const AGENT = join(HERE, "catalog-verify-agent.fixture.mjs");
const A2_FIXTURE = join(
  HERE,
  "..",
  "..",
  "..",
  "apps",
  "desktop",
  "src",
  "core",
  "acp",
  "catalog-agent.fixture.mjs",
);

const MODES = {
  default: { modeId: "default" },
  "auto-edit": null,
  "full-auto": { modeId: "yolo" },
  plan: { modeId: "plan" },
};
const spec = (script, ...args) => ({
  id: "acp:fixture",
  launch: { program: process.execPath, args: [script, ...args] },
  modes: MODES,
});
const run = (target, options = {}) =>
  verifyAgent(target, {
    program: process.execPath,
    timeoutMs: 8000,
    mcpWaitMs: 1500,
    ...options,
  });

test("参数解析：id、旗标、可重复的 --env / --home-file", () => {
  const parsed = parseArgs([
    "acp:x",
    "--program",
    "/p/x",
    "--env",
    "A=1=2",
    "--home-file",
    ".c/s.json={}",
    "--authenticate",
    "m1",
    "--authenticate",
    "m2",
    "--prompt",
    "--mock-openai",
  ]);
  assert.equal(parsed.id, "acp:x");
  assert.equal(parsed.program, "/p/x");
  assert.deepEqual(parsed.env, { A: "1=2" });
  assert.deepEqual(parsed.homeFiles, { ".c/s.json": "{}" });
  assert.deepEqual(parsed.authenticate, ["m1", "m2"]);
  assert.equal(parsed.prompt, true);
  assert.equal(parsed.mockOpenai, true);
  assert.equal(parsed.realHome, undefined);
  assert.throws(() => parseArgs(["acp:x", "--nope"]));
});

test("桩日志：initialize 与 tools/list 各自到没到", () => {
  assert.deepEqual(stubArrivals(""), { initialize: false, toolsList: false });
  assert.deepEqual(stubArrivals('{"method":"initialize"}\n'), {
    initialize: true,
    toolsList: false,
  });
  assert.deepEqual(
    stubArrivals('{"method":"initialize"}\n{"method":"tools/list"}\n{"me'),
    { initialize: true, toolsList: true },
  );
});

test("回放对比：助手文本一致且回放里有用户块才算完整", () => {
  const note = (kind, text) => ({
    update: { sessionUpdate: kind, content: { text } },
  });
  const live = [
    note("agent_message_chunk", "o"),
    note("agent_message_chunk", "k"),
  ];
  const full = [
    note("user_message_chunk", "hi"),
    note("agent_message_chunk", "ok"),
  ];
  const result = compareReplay(live, full);
  assert.equal(result.complete, true);
  assert.deepEqual(result.live.agent_message_chunk, 2);
  assert.deepEqual(result.replay.agent_message_chunk, 1);
  assert.equal(compareReplay(live, [full[1]]).complete, false);
  assert.equal(
    compareReplay(live, [full[0], note("agent_message_chunk", "no")]).complete,
    false,
  );
  assert.equal(compareReplay([], full).complete, false);
});

test("隔离 HOME：不继承真实环境里的密钥，错误文本里的路径被抹掉", () => {
  process.env.CATALOG_E1_SECRET = "must-not-leak";
  const prepared = prepareHome({ env: { EXTRA: "1" } });
  try {
    assert.equal(prepared.env.CATALOG_E1_SECRET, undefined);
    assert.equal(prepared.env.HOME, prepared.home);
    assert.equal(prepared.env.EXTRA, "1");
    assert.equal(scrub(`at ${prepared.home}/x`, prepared.home), "at ~/x");
  } finally {
    prepared.cleanup();
    delete process.env.CATALOG_E1_SECRET;
  }
  assert.equal(prepareHome({ realHome: true }).env.HOME, process.env.HOME);
});

test("什么都做对的代理：模式、模型、MCP 桩、回放都核得到，登录与额度仍为假", async () => {
  const report = await run(spec(AGENT), { prompt: true });
  assert.equal(report.home, "isolated");
  assert.equal(report.version, "9.9.9");
  assert.equal(report.session.created, true);
  assert.deepEqual(report.modes.reported, ["default", "plan", "yolo"]);
  assert.deepEqual(
    report.modes.checked.map((c) => [c.permission, c.switched]),
    [
      ["default", true],
      ["full-auto", true],
      ["plan", true],
    ],
  );
  assert.equal(report.models.setModel.modelId, "m2");
  assert.equal(report.mcp.stubInitialize, true);
  assert.equal(report.mcp.stubToolsList, true);
  assert.equal(report.load.unknownSessionRejected, true);
  assert.equal(report.load.replay.complete, true);
  assert.deepEqual(report.bits, {
    load: true,
    mcp: true,
    modes: true,
    models: true,
    login: false,
    limits: false,
  });
});

test("收下 mcpServers 却不去连：mcp 为假，原因写明", async () => {
  const report = await run(spec(AGENT, "--drop-mcp"));
  assert.equal(report.mcp.accepted, true);
  assert.equal(report.mcp.stubToolsList, false);
  assert.equal(report.bits.mcp, false);
  assert.match(report.detail.mcp, /没有等到/);
});

test("回放缺了用户那一半、未知会话被当成功：load 为假", async () => {
  const short = await run(spec(AGENT, "--short-replay"), { prompt: true });
  assert.equal(short.load.replay.complete, false);
  assert.equal(short.bits.load, false);
  const lax = await run(spec(AGENT, "--accept-unknown"), { prompt: true });
  assert.equal(lax.load.unknownSessionRejected, false);
  assert.equal(lax.bits.load, false);
});

test("会话锁：先关第一个进程再在新进程回放，load 仍为真", async () => {
  const locked = await run(spec(AGENT, "--session-lock"), { prompt: true });
  assert.equal(locked.load.replay.complete, true);
  assert.equal(locked.load.unknownSessionRejected, true);
  assert.equal(locked.bits.load, true);
});

test("没有 --prompt：回放不核，load 为假但未知会话仍核", async () => {
  const report = await run(spec(AGENT));
  assert.equal(report.load.replay, null);
  assert.equal(report.load.unknownSessionRejected, true);
  assert.equal(report.bits.load, false);
  assert.match(report.detail.load, /--prompt/);
});

test("模式落点不在报的列表里、模型少于两个：对应位为假", async () => {
  const report = await run(
    spec(AGENT, "--modes=default,plan", "--models=only"),
  );
  const yolo = report.modes.checked.find((c) => c.permission === "full-auto");
  assert.equal(yolo.listed, false);
  assert.equal(report.bits.modes, false);
  assert.equal(report.bits.models, false);
  assert.match(report.detail.models, /少于两个/);
});

test("A2 的假代理：拒绝 mcpServers，会话改不带重试，mcp 为假", async () => {
  const report = await run(spec(A2_FIXTURE, "--reject-mcp"));
  assert.equal(report.mcp.accepted, false);
  assert.equal(report.mcp.error.code, -32602);
  assert.equal(report.session.created, true);
  assert.equal(report.bits.mcp, false);
});

test("A2 的假代理：只声明能力、不连桩，核不到的位全为假", async () => {
  const report = await run(spec(A2_FIXTURE, "--load"));
  assert.equal(report.initialize.loadSession, true);
  assert.equal(report.mcp.accepted, true);
  assert.equal(report.bits.mcp, false);
  assert.equal(report.bits.modes, false);
  assert.equal(report.bits.models, false);
  assert.equal(report.bits.load, false);
});

test("A2 的假代理：要求登录时报出方法，不替人登录，所有位为假", async () => {
  const report = await run(spec(A2_FIXTURE, "--auth-required"));
  assert.deepEqual(
    report.login.methods.map((m) => m.id),
    ["login"],
  );
  assert.deepEqual(report.login.authenticated, []);
  assert.equal(report.session.created, false);
  assert.equal(report.session.error.code, -32000);
  assert.equal(report.mcp.accepted, null);
  assert.deepEqual(Object.values(report.bits), [
    false,
    false,
    false,
    false,
    false,
    false,
  ]);
});

test("启动不起来：报告里留原因而不是抛错", async () => {
  const report = await run(
    {
      id: "acp:gone",
      launch: { program: "/nonexistent/agent", args: [] },
      modes: MODES,
    },
    { program: "/nonexistent/agent" },
  );
  assert.equal(report.initialize, null);
  assert.ok(report.detail.initialize);
});
