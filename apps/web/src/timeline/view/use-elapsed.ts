import { useSecondClock } from "@/lib/second-clock";
import { formatDuration } from "./format";

/**
 * 进行中的条目从 `since` 起实时跳动的时长（每秒一跳）；不在进行中时不起计时器。
 * `fixed` 给了就用它当「现在」（测试用）。
 */
export function useElapsed(
  active: boolean,
  since: number,
  fixed?: number | undefined,
): string {
  const now = useSecondClock(active, fixed);
  return formatDuration(Math.max(0, now - since));
}
