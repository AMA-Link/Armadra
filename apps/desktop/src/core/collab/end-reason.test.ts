import { describe, expect, it } from "vitest";
import { type EndFacts, classifyEnd, endNote } from "./end-reason";

const base: EndFacts = { status: "done", reported: false };

describe("classifyEnd", () => {
  it("有结果就是 reported，哪怕之后出了错", () => {
    expect(classifyEnd({ ...base, reported: true })).toBe("reported");
    expect(
      classifyEnd({
        status: "failed",
        reported: true,
        agent: { errored: true },
      }),
    ).toBe("reported");
  });

  it("干净地结束但没回报是 unreported", () => {
    expect(classifyEnd(base)).toBe("unreported");
    expect(
      classifyEnd({ ...base, agent: { state: "done", errored: false } }),
    ).toBe("unreported");
  });

  it("一张表钉住其余结局", () => {
    const table: [Partial<EndFacts>, string][] = [
      [{ status: "failed", reason: "launch_failed" }, "start_failed"],
      [{ status: "failed", reason: "TARGET_STARTING" }, "start_failed"],
      [{ status: "failed", reason: "deliveryExpired" }, "start_failed"],
      [{ agent: { endedBy: "stale" } }, "lost"],
      [
        { status: "failed", agent: { endedBy: "stale", errored: true } },
        "lost",
      ],
      [{ agent: { endedBy: "terminated" } }, "exited"],
      [{ agent: { endedBy: "modelError" } }, "error"],
      [
        { status: "failed", reason: "turnFailed", agent: { errored: true } },
        "error",
      ],
      [{ agent: { state: "error" } }, "error"],
      [
        {
          status: "failed",
          reason: "turnInterrupted",
          agent: { interrupted: true },
        },
        "stopped",
      ],
      [{ status: "failed", reason: "nodeDeleted" }, "stopped"],
      [{ status: "failed", reason: "stopped" }, "stopped"],
      [{ status: "failed", reason: "failed" }, "error"],
    ];
    for (const [facts, expected] of table) {
      expect(classifyEnd({ ...base, ...facts }), JSON.stringify(facts)).toBe(
        expected,
      );
    }
  });
});

describe("endNote", () => {
  it("error 与 exited 可以重试一次，lost 不能自动重试，其余没有说明", () => {
    expect(endNote("error")).toBe("You may retry once.");
    expect(endNote("exited")).toBe("You may retry once.");
    expect(endNote("lost")).toContain("do not retry automatically");
    for (const reason of [
      "reported",
      "unreported",
      "start_failed",
      "stopped",
    ] as const) {
      expect(endNote(reason)).toBeUndefined();
    }
  });
});
