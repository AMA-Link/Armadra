import { describe, expect, it } from "vitest";
import { declaredStatus, resultKeyTask } from "./checks";

describe("result key and declared status", () => {
  it("reads the task id out of a result key", () => {
    expect(resultKeyTask("task:a:b:result")).toBe("a:b");
    expect(resultKeyTask("task:a:result:2")).toBe("a");
    expect(resultKeyTask("task:a:note")).toBeUndefined();
    expect(resultKeyTask("handoff:x")).toBeUndefined();
  });

  it("recognises a trailing STATUS line only", () => {
    expect(declaredStatus("no\nSTATUS: failed")).toBe("failed");
    expect(declaredStatus("x\nstatus: Blocked\n")).toBe("blocked");
    expect(declaredStatus("STATUS: failed\nbut then done")).toBeUndefined();
    expect(declaredStatus("all fine")).toBeUndefined();
  });
});
