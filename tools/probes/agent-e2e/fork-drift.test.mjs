import assert from "node:assert/strict";
import { test } from "node:test";

import { missing, mentionsFork, REGISTERED } from "./fork-drift.mjs";

test("missing lists the fragments a help text lacks", () => {
  assert.deepEqual(
    missing("--resume x --fork-session", ["--fork-session"]),
    [],
  );
  assert.deepEqual(missing("--resume x", ["--fork-session", "--resume"]), [
    "--fork-session",
  ]);
});

test("mentionsFork spots a flag or a subcommand, not a prefix", () => {
  assert.equal(mentionsFork("  --fork <id>  Fork a session"), true);
  assert.equal(mentionsFork("  fork   Fork a previous session"), true);
  assert.equal(mentionsFork("  --forward-subagent-text"), false);
});

test("registers exactly the five families whose --help was checked", () => {
  assert.deepEqual(Object.keys(REGISTERED).sort(), [
    "ama",
    "claude",
    "codex",
    "grok",
    "pi",
  ]);
});
