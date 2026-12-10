import { hasWildcard, normalizeGlob } from "./glob";

/**
 * 文件归属的重叠判定（设计稿 §3.4）。保守的前缀法：每条 glob 取第一个通配符
 * 之前的目录部分（不带通配符的取整条路径），一条是另一条的路径前缀或两条相同
 * 就算重叠。宁可多警告，不漏警告——警告本来就不拒绝派发。
 */

/** 一条 glob 管的最浅目录；`""` 是整个工作区。 */
export function ownsRoot(glob: string): string {
  const pattern = normalizeGlob(glob);
  if (!hasWildcard(pattern)) return pattern;
  const at = pattern.search(/[*?]/);
  const literal = pattern.slice(0, at);
  const cut = literal.lastIndexOf("/");
  return cut < 0 ? "" : literal.slice(0, cut);
}

function within(root: string, other: string): boolean {
  return root === other || other.startsWith(`${root}/`);
}

/** 两条归属 glob 是否可能管到同一个文件。 */
export function globsOverlap(left: string, right: string): boolean {
  const a = ownsRoot(left);
  const b = ownsRoot(right);
  if (a === "" || b === "") return true;
  return within(a, b) || within(b, a);
}

/** 两组归属里互相重叠的写法：`mine` 来自第一组，`theirs` 来自第二组。 */
export function overlapping(
  left: readonly string[],
  right: readonly string[],
): { mine: string[]; theirs: string[] } {
  const mine = new Set<string>();
  const theirs = new Set<string>();
  for (const a of left) {
    for (const b of right) {
      if (globsOverlap(a, b)) {
        mine.add(a);
        theirs.add(b);
      }
    }
  }
  return { mine: [...mine], theirs: [...theirs] };
}
