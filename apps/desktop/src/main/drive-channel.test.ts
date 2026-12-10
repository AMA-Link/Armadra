import { describe, expect, it, vi } from "vitest";

import { bindDriveChannel } from "./drive-channel";

describe("bindDriveChannel", () => {
  it("returns the wiring when both steps succeed", async () => {
    const install = vi.fn(async (dir: string) => ({ dir }));
    const report = vi.fn();
    await expect(
      bindDriveChannel(install, () => "/dl", report),
    ).resolves.toEqual({ dir: "/dl" });
    expect(report).not.toHaveBeenCalled();
  });

  it("swallows a downloads path that throws synchronously", async () => {
    const install = vi.fn(async () => ({}));
    const report = vi.fn();
    await expect(
      bindDriveChannel(
        install,
        () => {
          throw new Error("Failed to get 'downloads' path");
        },
        report,
      ),
    ).resolves.toBeUndefined();
    expect(install).not.toHaveBeenCalled();
    expect(report).toHaveBeenCalledWith(expect.stringContaining("downloads"));
  });

  it("swallows a rejected bind", async () => {
    const report = vi.fn();
    await expect(
      bindDriveChannel(
        async () => {
          throw new Error("EADDRINUSE");
        },
        () => "/dl",
        report,
      ),
    ).resolves.toBeUndefined();
    expect(report).toHaveBeenCalledOnce();
  });
});
