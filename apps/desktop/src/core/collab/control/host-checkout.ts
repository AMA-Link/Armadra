import { HostCheckouts, registerCheckout } from "../../remote/host-checkouts";
import { getWorkspace } from "../../workspaces/table";
import type { Caller } from "../nodes";
import { type Args, Refusal } from "../refusals";
import type { CollabContext } from "../service";
import {
  approveCrossHost,
  chooseHost,
  crossRefusal,
  knownHost,
} from "./cross-host";
import { type Outcome, result } from "./outcome";

/**
 * `canvas host-checkout`（契约 §152）：项目在另一台电脑上的位置。
 *
 * - 不带选项：列出这个工作空间已登记的检出；
 * - `--host <机器> --path <绝对路径>`：登记（目标机上的仓库，remote 必须与工作空间同一个仓库）；
 * - `--host <机器> --remove`：删掉登记。
 *
 * 不克隆、不推送。派发者在配对主机上时，登记与删除都要人确认（与跨机派活同一道闸）。
 */
export async function hostCheckout(
  context: CollabContext,
  caller: Caller,
  args: Args,
): Promise<Outcome> {
  const workspaceId = caller.node.workspaceId;
  const store = new HostCheckouts(context.database);
  const wanted = args.text("host");
  const path = args.text("path");
  const remove = args.flag("remove");
  if (wanted === undefined) {
    if (path !== undefined || remove) {
      throw Refusal.badRequest("--path / --remove 要和 --host 一起给。");
    }
    const entries = store.list(workspaceId);
    const lines = entries.map((entry) => `${entry.hostId}  ${entry.rootPath}`);
    return result(
      entries.length === 0
        ? "这个项目还没有登记任何别的电脑上的检出。"
        : lines.join("\n"),
      { checkouts: entries },
    );
  }
  if (path !== undefined && remove) {
    throw Refusal.badRequest("--path 与 --remove 只能给一个。");
  }
  // 只有登记要连目标机核对仓库；查看与删除只认机器目录，主机不在线也能做。
  const host =
    path === undefined
      ? knownHost(wanted)
      : await chooseHost(wanted, "terminal").catch((failure) => {
          throw crossRefusal(failure);
        });
  if (host.kind === "local") {
    throw Refusal.badRequest("控制端本机不需要登记检出。");
  }
  const workspace = getWorkspace(context.database, workspaceId);
  const existing = store.get(workspaceId, host.hostId);
  if (path === undefined && !remove) {
    const root =
      (workspace.executionHostId ?? "") === host.hostId
        ? workspace.rootPath
        : existing?.rootPath;
    return result(
      root === undefined
        ? `项目在「${host.name}」上还没有登记检出。`
        : `项目在「${host.name}」上的检出：${root}`,
      { host: host.hostId, root: root ?? null },
    );
  }
  await approveCrossHost(
    context,
    caller,
    "host-checkout",
    [host],
    remove ? "删掉检出登记" : "登记检出",
  );
  if (remove) {
    const removed = store.remove(workspaceId, host.hostId);
    return result(removed ? "已删除登记。" : "本来就没有登记。", {
      host: host.hostId,
      removed,
    });
  }
  try {
    const entry = await registerCheckout(
      context.database,
      workspaceId,
      host.hostId,
      path as string,
    );
    return result(`已登记：「${host.name}」上的检出是 ${entry.rootPath}。`, {
      host: host.hostId,
      root: entry.rootPath,
      repoKey: entry.repoKey,
    });
  } catch (failure) {
    throw crossRefusal(failure);
  }
}
