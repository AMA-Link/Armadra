/**
 * 文件归属用的小匹配器：`*`（不跨 `/`）、`**`（跨 `/`）、`?`。仓库里没有现成
 * 的，也不为它引依赖。
 *
 * 一条不带通配符的写法当目录前缀用：`src/auth` 同时管 `src/auth` 和它下面的
 * 一切；结尾的 `/` 等价。
 */

const WILDCARD = /[*?]/;

export function hasWildcard(glob: string): boolean {
  return WILDCARD.test(glob);
}

/** 统一成正斜杠、去掉开头的 `./` 与结尾的 `/`。 */
export function normalizeGlob(glob: string): string {
  return glob
    .trim()
    .replace(/\\/g, "/")
    .replace(/^(\.\/)+/, "")
    .replace(/\/+$/, "");
}

function escapeRegExp(text: string): string {
  return text.replace(/[\\^$.+()[\]{}|]/g, "\\$&");
}

/** glob → 整串匹配的正则。 */
export function globToRegExp(glob: string): RegExp {
  const pattern = normalizeGlob(glob);
  let out = "";
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index] as string;
    if (char === "*") {
      if (pattern[index + 1] === "*") {
        index += 1;
        // `**/` 可以匹配零层目录
        if (pattern[index + 1] === "/") {
          index += 1;
          out += "(?:.*/)?";
        } else {
          out += ".*";
        }
      } else {
        out += "[^/]*";
      }
    } else if (char === "?") {
      out += "[^/]";
    } else {
      out += escapeRegExp(char);
    }
  }
  return new RegExp(`^${out}$`);
}

/** `path`（相对工作区的路径）是否落在 `glob` 的范围里。 */
export function matchesGlob(glob: string, path: string): boolean {
  const target = path.replace(/\\/g, "/").replace(/^(\.\/)+/, "");
  const pattern = normalizeGlob(glob);
  if (pattern === "") return false;
  if (!hasWildcard(pattern)) {
    return target === pattern || target.startsWith(`${pattern}/`);
  }
  return globToRegExp(pattern).test(target);
}
