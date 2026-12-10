import { afterEach, describe, expect, it } from "vitest";

import { clearLimitSuspect } from "../agent/limit-suspect";
import { type HookFixture, hookFixture } from "./fixture";

/**
 * 额度与限流（契约 §134）从 hook 到库再到帧：状态记 `blocked`、没有审批，
 * 原因只存枚举，新一轮清掉。
 */

let open: HookFixture[] = [];

function fixture(): HookFixture {
  const made = hookFixture([]);
  open.push(made);
  return made;
}

afterEach(() => {
  for (const one of open) one.close();
  open = [];
});

type Frame = { status: Record<string, unknown> };

describe("a provider refusal reaches the row and the frame", () => {
  it("claude: StopFailure rate_limit is blocked with a reason and no approval", async () => {
    const it_ = fixture();
    await it_.report({ hook_event_name: "UserPromptSubmit" });
    it_.published.length = 0;
    await it_.report({ hook_event_name: "StopFailure", error: "rate_limit" });

    const row = it_.status();
    expect(row).toMatchObject({
      state: "blocked",
      errored: true,
      blockReason: "rate_limited",
      blockSource: "hook",
    });
    expect(row?.pendingId).toBeUndefined();
    const frame = (it_.published[0] as Frame).status;
    expect(frame.state).toBe("blocked");
    expect(frame.blockReason).toBe("rate_limited");
    // No approval record: nobody can click Allow on a quota error.
    expect(it_.published.map((event) => event.type)).not.toContain(
      "agent.approval",
    );

    // The next turn clears it, and the frame says so by omission.
    it_.published.length = 0;
    await it_.report({ hook_event_name: "UserPromptSubmit" });
    expect(it_.status()?.blockReason).toBeUndefined();
    expect("blockReason" in (it_.published[0] as Frame).status).toBe(false);
  });

  it("stores only the enum, never the provider's text", async () => {
    const it_ = fixture();
    await it_.report({ hook_event_name: "UserPromptSubmit" });
    await it_.report({
      hook_event_name: "StopFailure",
      error: "billing_error",
      error_details: "sk-secret-looking-text account 12345",
    });
    const dump = JSON.stringify(
      it_.core.database
        .prepare("SELECT * FROM agent_status WHERE node_id = ?")
        .all(it_.nodeId),
    );
    expect(dump).toContain("quota");
    expect(dump).not.toContain("sk-secret");
  });

  it("an unverified text feature only marks the frame as suspected", async () => {
    const it_ = fixture();
    clearLimitSuspect(it_.nodeId);
    await it_.report({ hook_event_name: "UserPromptSubmit" });
    it_.published.length = 0;
    await it_.report({
      hook_event_name: "StopFailure",
      last_assistant_message: "Claude usage limit reached",
    });
    const row = it_.status();
    expect(row?.state).toBe("done");
    expect(row?.blockReason).toBeUndefined();
    expect((it_.published[0] as Frame).status.suspect).toBe("quota");

    it_.published.length = 0;
    await it_.report({ hook_event_name: "UserPromptSubmit" });
    expect("suspect" in (it_.published[0] as Frame).status).toBe(false);
  });
});
