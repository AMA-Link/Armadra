import type { AgentInfo, TerminalNodeData, Workspace } from "@armadra/shared";

import { localRuntimeApi } from "@/api/client";
import type { Translate } from "@/app/preferences-store";
import { toast } from "@/ui/toast";
import { askCheckout } from "./checkout-store";
import type { Machine } from "./machines";

/** 新节点要落在哪台机器、哪个目录：并进节点数据（契约 §152.3）。 */
export type MachineLaunch = Pick<TerminalNodeData, "host" | "ssh" | "cwd">;

/** 菜单里一台机器的一项：终端，或一家 Agent。 */
export type MachineChoice = { machine: Machine; agent: AgentInfo | null };

/** 失败时提示的那句：core 的拒绝码已经按界面文案换过。 */
function failure(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * 选了一台机器之后：找到项目在那台机器上的目录。工作空间本身就在那台机器上时
 * 不需要登记；还没登记就弹对话框；登记了再做一次只读核对，拿到起点的分支与提交。
 * 用户放弃或核对被拒时返回 `null`（被拒的原因已经提示）。
 */
export async function resolveMachineLaunch(
  workspace: Pick<Workspace, "id" | "executionHostId">,
  machine: Machine,
  t: Translate,
): Promise<MachineLaunch | null> {
  if ((workspace.executionHostId ?? "") === machine.hostId) {
    return machine.kind === "paired"
      ? { host: { hostId: machine.hostId } }
      : { ssh: { hostId: machine.hostId } };
  }
  try {
    const existing = await localRuntimeApi.hostCheckout(
      machine.hostId,
      workspace.id,
    );
    const result =
      existing === null
        ? await askCheckout(machine, workspace.id)
        : {
            checkout: existing,
            ref: (
              await localRuntimeApi.hostReadiness(machine.hostId, workspace.id)
            ).ref,
          };
    if (result === null) return null;
    return {
      cwd: result.checkout.rootPath,
      ...(machine.kind === "paired"
        ? {
            host: {
              hostId: machine.hostId,
              ref: { branch: result.ref.branch, commit: result.ref.commit },
            },
          }
        : { ssh: { hostId: machine.hostId } }),
    };
  } catch (error) {
    toast.error(t("machines.launchFailed", { name: machine.name }), {
      description: failure(error),
    });
    return null;
  }
}
