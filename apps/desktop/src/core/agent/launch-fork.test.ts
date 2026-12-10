import { assembleLaunchArgv } from "@armadra/shared";
import { describe, expect, it } from "vitest";
import { canFork, planLaunch } from "./launch";
import type { AgentSettings } from "./registry";

const NO_CUSTOM = { customAgents: () => [] } as unknown as AgentSettings;

/** 分叉的启动行（契约 §141）：三种形状，次序与 resume 同一条规矩。 */
describe("fork launch lines", () => {
  it("adds the fork flag to the resume line for claude and grok", () => {
    expect(
      planLaunch(NO_CUSTOM, { agentId: "claude", fork: "s-1" }).args,
    ).toEqual(["--resume", "s-1", "--fork-session"]);
    expect(
      planLaunch(NO_CUSTOM, {
        agentId: "grok",
        fork: "s-1",
        permissionMode: "plan",
      }).args,
    ).toEqual([
      "--resume",
      "s-1",
      "--fork-session",
      "--permission-mode",
      "plan",
    ]);
  });

  it("puts codex's fork subcommand before every flag", () => {
    expect(
      planLaunch(NO_CUSTOM, {
        agentId: "codex",
        fork: "s-1",
        model: "gpt-x",
        permissionMode: "full-auto",
      }).args,
    ).toEqual([
      "fork",
      "s-1",
      "--dangerously-bypass-approvals-and-sandbox",
      "--model",
      "gpt-x",
    ]);
  });

  it("gives pi and ama a flag that takes the id", () => {
    expect(planLaunch(NO_CUSTOM, { agentId: "pi", fork: "s-1" }).args).toEqual([
      "--fork",
      "s-1",
    ]);
    expect(planLaunch(NO_CUSTOM, { agentId: "ama", fork: "s-1" }).args).toEqual(
      ["--fork", "s-1"],
    );
  });

  it("lets resume win over fork, and fork win over a pre-minted id", () => {
    expect(
      planLaunch(NO_CUSTOM, { agentId: "claude", resume: "a", fork: "b" }).args,
    ).toEqual(["--resume", "a"]);
    expect(
      planLaunch(NO_CUSTOM, { agentId: "claude", fork: "b", sessionId: "c" })
        .args,
    ).toEqual(["--resume", "b", "--fork-session"]);
  });

  it("registers a fork only where --help confirmed one", () => {
    for (const id of ["claude", "codex", "pi", "ama", "grok"]) {
      expect(canFork(NO_CUSTOM, id)).toBe(true);
    }
    for (const id of ["opencode", "omp", "copilot", "agy"]) {
      expect(canFork(NO_CUSTOM, id)).toBe(false);
      expect(() => planLaunch(NO_CUSTOM, { agentId: id, fork: "s" })).toThrow(
        /fork is not available/,
      );
    }
  });

  it("is refused for a custom entry that switched resume off", () => {
    const settings = {
      customAgents: () => [
        {
          id: "custom:narrow",
          label: "narrow",
          launchCmd: "narrow",
          baseAgent: "claude",
          disabledCapabilities: ["resume"],
        },
      ],
    } as unknown as AgentSettings;
    expect(canFork(settings, "custom:narrow")).toBe(false);
  });

  it("agrees with the shared assembler on every registered row", () => {
    for (const id of ["claude", "codex", "pi", "ama", "grok"] as const) {
      const core = planLaunch(NO_CUSTOM, { agentId: id, fork: "s-1" });
      const shared = assembleLaunchArgv({ agentId: id, fork: "s-1" });
      expect(shared.args).toEqual(core.args);
    }
  });
});
