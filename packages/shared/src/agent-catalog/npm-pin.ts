/**
 * 目录家的 npm 条目必须固定精确版本：`[@范围/]名@x.y.z`（可带预发布 / 构建后缀）。
 * 范围、tag、`latest`、地址、路径、旗标一律不收。纯函数，目录守卫测试与安装前都用它。
 */

export const NPM_PIN_REASONS = [
  "npm_package_invalid",
  "npm_version_missing",
  "npm_version_not_exact",
] as const;
export type NpmPinReason = (typeof NPM_PIN_REASONS)[number];

const NAME = /^(@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/;
const EXACT = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/;

/** 合格答 `null`，否则答 snake_case 原因码。 */
export function npmPinProblem(spec: string): NpmPinReason | null {
  // 版本段是最后一个 `@` 之后的部分（范围名的 `@` 在开头，不算）。
  const at = spec.lastIndexOf("@");
  if (at <= 0) {
    return NAME.test(spec) ? "npm_version_missing" : "npm_package_invalid";
  }
  const name = spec.slice(0, at);
  const version = spec.slice(at + 1);
  if (!NAME.test(name)) return "npm_package_invalid";
  if (version === "") return "npm_version_missing";
  return EXACT.test(version) ? null : "npm_version_not_exact";
}

/** 去掉版本段，答包名（已知合格的 spec 用）。 */
export function npmPackageName(spec: string): string {
  const at = spec.lastIndexOf("@");
  return at > 0 ? spec.slice(0, at) : spec;
}
