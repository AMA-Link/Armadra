import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { diffSurface, main, measure, surfaceFile } from "./catalog-drift.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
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

const entry = (...args) => ({
  id: "acp:fixture",
  launch: { program: process.execPath, args: [A2_FIXTURE, ...args] },
});

const quiet = async (run) => {
  const original = console.log;
  const lines = [];
  console.log = (line) => lines.push(line);
  try {
    return { status: await run(), lines };
  } finally {
    console.log = original;
  }
};

test("快照文件名取条目名，不带 acp: 前缀", () => {
  assert.equal(
    surfaceFile("acp:gemini", "/x"),
    join("/x", "gemini-surface.json"),
  );
});

test("握手形状：能力键与登录方法", async () => {
  const shape = await measure(
    entry("--load", "--auth-required"),
    process.execPath,
  );
  assert.equal(shape.protocolVersion, 1);
  assert.equal(shape.loadSession, true);
  assert.deepEqual(shape.authMethods, [{ id: "login", type: "agent" }]);
  assert.equal(shape.agentVersion, "1.2.3");
});

test("差异：少了、多了、值变了都列出来；版本号不算", () => {
  const base = {
    protocolVersion: 1,
    loadSession: true,
    sessionCapabilities: ["close"],
    promptCapabilities: ["image"],
    mcpCapabilities: ["http"],
    authMethods: [{ id: "a", type: "agent" }],
  };
  assert.deepEqual(diffSurface(base, { ...base }), []);
  const lines = diffSurface(base, {
    ...base,
    protocolVersion: 2,
    loadSession: false,
    sessionCapabilities: ["list"],
    authMethods: [{ id: "a", type: "terminal", args: ["--x"] }],
  });
  assert.deepEqual(lines, [
    "protocolVersion：1 → 2",
    "loadSession：true → false",
    "sessionCapabilities：少了 close",
    "sessionCapabilities：多了 list",
    "authMethods：少了 a(agent)",
    "authMethods：多了 a(terminal --x)",
  ]);
});

test("main：写快照、一致返回 0、漂移返回 1、没装的跳过", async () => {
  const dir = mkdtempSync(join(tmpdir(), "armadra-drift-test-"));
  try {
    const catalog = [entry("--load")];
    const wrote = await quiet(() =>
      main(["--update", "--program", process.execPath], { catalog, dir }),
    );
    assert.equal(wrote.status, 0);
    const snapshot = JSON.parse(
      readFileSync(surfaceFile("acp:fixture", dir), "utf8"),
    );
    assert.equal(snapshot.measuredWith, "1.2.3");
    assert.equal(snapshot.loadSession, true);

    const same = await quiet(() =>
      main(["--program", process.execPath], { catalog, dir }),
    );
    assert.equal(same.status, 0);
    assert.match(same.lines.join("\n"), /一致/);

    const drifted = await quiet(() =>
      main(["--program", process.execPath], { catalog: [entry()], dir }),
    );
    assert.equal(drifted.status, 1);
    assert.match(drifted.lines.join("\n"), /loadSession：true → false/);

    const missing = await quiet(() =>
      main([], {
        catalog: [
          {
            id: "acp:none",
            launch: { program: "armadra-no-such-cli-xyz", args: [] },
          },
        ],
        dir,
      }),
    );
    assert.equal(missing.status, 0);
    assert.match(missing.lines.join("\n"), /skipped/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
