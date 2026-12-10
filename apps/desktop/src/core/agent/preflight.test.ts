import { describe, expect, it } from "vitest";

import {
  type AgentFacts,
  type PreflightOptions,
  preflightVerdict,
} from "./preflight";

/** 选前预检的判据表（设计 §7.2）：每一行一条。 */

function facts(extra: Partial<AgentFacts> = {}): AgentFacts {
  return {
    id: "claude",
    label: "Claude",
    kind: "builtin",
    installed: true,
    version: "2.1.0",
    outdated: null,
    nodeOutdated: false,
    unchecked: false,
    drivers: {
      terminal: { available: true, reasons: [], dispatch: true },
      acp: {
        available: true,
        reasons: [],
        dispatch: true,
        resume: true,
        modes: ["default"],
      },
    },
    login: "ok",
    limit: null,
    limits: [],
    suspect: null,
    ...extra,
  };
}

const TERMINAL: PreflightOptions = { driver: "terminal", dispatch: true };
const ACP: PreflightOptions = { driver: "acp", dispatch: true };

describe("preflightVerdict", () => {
  it("passes clean facts with no warnings", () => {
    expect(preflightVerdict(facts(), TERMINAL)).toEqual({ warnings: [] });
  });

  it("refuses a CLI that is not installed (terminal) with 409 not_installed", () => {
    const verdict = preflightVerdict(facts({ installed: false }), TERMINAL);
    expect(verdict.refusal).toMatchObject({
      status: 409,
      code: "agent_unavailable",
      reason: "not_installed",
    });
  });

  it("refuses a missing ACP adapter with not_installed", () => {
    const verdict = preflightVerdict(
      facts({
        drivers: {
          terminal: { available: true, reasons: [], dispatch: true },
          acp: { available: false, reasons: ["acp_missing"], dispatch: false },
        },
      }),
      ACP,
    );
    expect(verdict.refusal?.reason).toBe("not_installed");
  });

  it("refuses an outdated CLI on the ACP driver with the versions", () => {
    const verdict = preflightVerdict(
      facts({ outdated: { installed: "0.1.0", minimum: "0.2.0" } }),
      ACP,
    );
    expect(verdict.refusal).toMatchObject({
      status: 409,
      code: "agent_unavailable",
      reason: "cli_outdated",
      details: { installed: "0.1.0", minimum: "0.2.0" },
    });
    // 终端驱动不读 ACP 的下限。
    expect(
      preflightVerdict(
        facts({ outdated: { installed: "0.1.0", minimum: "0.2.0" } }),
        TERMINAL,
      ).refusal,
    ).toBeUndefined();
  });

  it("refuses when Node does not satisfy the entry (ACP only)", () => {
    expect(
      preflightVerdict(facts({ nodeOutdated: true }), ACP).refusal?.reason,
    ).toBe("node_outdated");
  });

  it("refuses a dispatch the driver cannot carry: 400 target_surface_unsupported with reasons", () => {
    const verdict = preflightVerdict(
      facts({
        drivers: {
          terminal: {
            available: true,
            reasons: ["no_injection"],
            dispatch: false,
          },
          acp: { available: true, reasons: [], dispatch: true },
        },
      }),
      TERMINAL,
    );
    expect(verdict.refusal).toMatchObject({
      status: 400,
      code: "target_surface_unsupported",
      details: { reasons: ["no_injection"] },
    });
    // 只开空节点（没有任务）不拦。
    expect(
      preflightVerdict(facts(), { driver: "terminal", dispatch: false })
        .refusal,
    ).toBeUndefined();
  });

  it("forces the ACP driver for catalog agents", () => {
    const verdict = preflightVerdict(
      facts({
        kind: "catalog",
        id: "acp:x",
        drivers: {
          terminal: {
            available: false,
            reasons: ["no_terminal_driver"],
            dispatch: false,
          },
          acp: {
            available: true,
            reasons: ["mcp_unverified"],
            dispatch: false,
          },
        },
      }),
      TERMINAL,
    );
    expect(verdict.refusal).toMatchObject({
      code: "target_surface_unsupported",
      details: { driver: "acp", reasons: ["mcp_unverified"] },
    });
  });

  it("refuses login_required", () => {
    expect(
      preflightVerdict(facts({ login: "required" }), TERMINAL).refusal,
    ).toMatchObject({ status: 409, reason: "login_required" });
  });

  describe("limits", () => {
    const quota = {
      reason: "quota" as const,
      resetsAt: "2099-01-01T00:00:00Z",
    };

    it("refuses quota with no model given, carrying resetsAt", () => {
      const verdict = preflightVerdict(
        facts({ limit: quota, limits: [quota] }),
        TERMINAL,
      );
      expect(verdict.refusal).toMatchObject({
        status: 409,
        code: "agent_unavailable",
        reason: "limited",
        details: { limit: "quota", resetsAt: "2099-01-01T00:00:00Z" },
      });
    });

    it("quota: only the limited model is refused when a model is given", () => {
      const limited = { reason: "quota" as const, model: "opus" };
      const base = facts({ limit: limited, limits: [limited] });
      expect(
        preflightVerdict(base, { ...TERMINAL, model: "opus" }).refusal?.reason,
      ).toBe("limited");
      expect(
        preflightVerdict(base, { ...TERMINAL, model: "haiku" }).refusal,
      ).toBeUndefined();
    });

    it("auth is not per model", () => {
      const auth = { reason: "auth" as const, model: "opus" };
      expect(
        preflightVerdict(facts({ limit: auth, limits: [auth] }), {
          ...TERMINAL,
          model: "haiku",
        }).refusal?.reason,
      ).toBe("limited");
    });

    it("rate_limited passes with a warning", () => {
      const rate = { reason: "rate_limited" as const };
      expect(
        preflightVerdict(facts({ limit: rate, limits: [rate] }), TERMINAL),
      ).toEqual({ warnings: ["rate_limited"] });
    });

    it("--ignore-limit skips only the limited row", () => {
      const limited = facts({ limit: quota, limits: [quota] });
      expect(
        preflightVerdict(limited, { ...TERMINAL, ignoreLimit: true }).refusal,
      ).toBeUndefined();
      expect(
        preflightVerdict(facts({ installed: false }), {
          ...TERMINAL,
          ignoreLimit: true,
        }).refusal?.reason,
      ).toBe("not_installed");
      expect(
        preflightVerdict(facts({ login: "required" }), {
          ...TERMINAL,
          ignoreLimit: true,
        }).refusal?.reason,
      ).toBe("login_required");
    });
  });

  it("an unknown login only warns for catalog agents (builtins have no signal)", () => {
    expect(preflightVerdict(facts({ login: "unknown" }), TERMINAL)).toEqual({
      warnings: [],
    });
  });

  it("display-tier facts only warn", () => {
    expect(
      preflightVerdict(
        facts({
          kind: "catalog",
          suspect: "quota",
          login: "unknown",
          unchecked: true,
        }),
        ACP,
      ),
    ).toEqual({
      warnings: ["suspect_limit", "login_unknown", "version_unchecked"],
    });
  });
});
