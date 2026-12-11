import { beforeEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({
  hostCheckout: vi.fn(),
  hostReadiness: vi.fn(),
}));
vi.mock("@/api/client", async (original) => ({
  ...(await original<typeof import("@/api/client")>()),
  localRuntimeApi: api,
}));
const toast = vi.hoisted(() => ({ error: vi.fn() }));
vi.mock("@/ui/toast", () => ({ toast }));
const ask = vi.hoisted(() => vi.fn());
vi.mock("./checkout-store", () => ({ askCheckout: ask }));

import { RuntimeRequestError } from "@/api/request";
import { resolveMachineLaunch } from "./launch";
import type { Machine } from "./machines";

const t = (key: string) => key;
const WS = { id: "w1", executionHostId: "" };
const paired: Machine = {
  hostId: `p-${"a".repeat(32)}`,
  name: "办公室 PC",
  kind: "paired",
  status: "online",
};
const ssh: Machine = {
  hostId: "build",
  name: "构建机",
  kind: "ssh",
  status: null,
};
const checkout = {
  workspaceId: "w1",
  hostId: paired.hostId,
  rootPath: "C:\\src\\proj",
  repoKey: "k",
  updatedAtMs: 1,
};
const ref = { branch: "main", commit: "abc", pushed: true };

beforeEach(() => {
  api.hostCheckout.mockReset();
  api.hostReadiness.mockReset();
  toast.error.mockReset();
  ask.mockReset();
});

describe("resolveMachineLaunch", () => {
  it("已登记：核对就绪，节点数据带 host 与目标机目录", async () => {
    api.hostCheckout.mockResolvedValue(checkout);
    api.hostReadiness.mockResolvedValue({ ok: true, ref, fetchNeeded: false });
    await expect(resolveMachineLaunch(WS, paired, t)).resolves.toEqual({
      cwd: "C:\\src\\proj",
      host: { hostId: paired.hostId, ref: { branch: "main", commit: "abc" } },
    });
    expect(ask).not.toHaveBeenCalled();
  });

  it("没登记：弹对话框，用它给的结果", async () => {
    api.hostCheckout.mockResolvedValue(null);
    ask.mockResolvedValue({ checkout, ref });
    const launch = await resolveMachineLaunch(WS, paired, t);
    expect(launch?.cwd).toBe("C:\\src\\proj");
    expect(api.hostReadiness).not.toHaveBeenCalled();
  });

  it("用户放弃：什么也不建", async () => {
    api.hostCheckout.mockResolvedValue(null);
    ask.mockResolvedValue(null);
    await expect(resolveMachineLaunch(WS, paired, t)).resolves.toBeNull();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("核对被拒：提示本地化的原因并不建", async () => {
    api.hostCheckout.mockResolvedValue(checkout);
    api.hostReadiness.mockRejectedValue(
      new RuntimeRequestError(409, "raw", "ref_not_pushed"),
    );
    await expect(resolveMachineLaunch(WS, paired, t)).resolves.toBeNull();
    expect(toast.error).toHaveBeenCalledWith("machines.launchFailed", {
      description: "当前提交还没有推送",
    });
  });

  it("SSH 主机写 ssh，不写 host", async () => {
    api.hostCheckout.mockResolvedValue({ ...checkout, hostId: "build" });
    api.hostReadiness.mockResolvedValue({ ok: true, ref, fetchNeeded: false });
    const launch = await resolveMachineLaunch(WS, ssh, t);
    expect(launch).toEqual({ cwd: "C:\\src\\proj", ssh: { hostId: "build" } });
  });

  it("工作空间本身就在那台机器上：不要登记也不要核对", async () => {
    await expect(
      resolveMachineLaunch(
        { id: "w1", executionHostId: paired.hostId },
        paired,
        t,
      ),
    ).resolves.toEqual({ host: { hostId: paired.hostId } });
    expect(api.hostCheckout).not.toHaveBeenCalled();
  });
});
