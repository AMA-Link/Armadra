import { getContextLinks } from "../../canvas/context-links";
import { AddressError, loadHandles, resolveLink } from "../addressing";
import type { Caller } from "../nodes";
import { type Args, Refused } from "../refusals";
import type { CollabContext } from "../service";
import { integrateMessage, integrateRun } from "../delivery/integrate";
import { type Outcome, result } from "./outcome";

/**
 * `canvas integrate`（契约 §137）：协调者把一次运行里各成员分支汇合进一条集成分支。
 * 冲突不是错误：动词答 200，`status: "conflicted"`，冲突已交回成员。
 */
export async function integrate(
  context: CollabContext,
  caller: Caller,
  args: Args,
): Promise<Outcome> {
  const run = args.text("run");
  if (run === undefined) {
    throw new Refused(400, "bad_request", "integrate 需要 --run <运行 id>。");
  }
  const items = args.list("items");
  const wanted = args.text("resolver");
  let resolver: string | undefined;
  if (wanted !== undefined) {
    // 链上更远的成员没有直接连线：认不出就当节点 id，由汇合自己核对是不是你派的。
    try {
      const links = getContextLinks(context.database, caller.node.id).links;
      resolver = resolveLink(
        links,
        loadHandles(context.database, links),
        wanted,
      ).id;
    } catch (error) {
      if (!(error instanceof AddressError)) throw error;
      resolver = wanted;
    }
  }
  const answer = await integrateRun(context, {
    coordinatorNodeId: caller.node.id,
    runId: run,
    into: args.text("into"),
    items: items.length === 0 ? undefined : items,
    resolver,
    dryRun: args.flag("dry-run"),
    check: args.flag("check"),
  });
  return result(integrateMessage(answer), answer);
}
