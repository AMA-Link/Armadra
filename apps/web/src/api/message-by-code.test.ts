import { afterEach, describe, expect, it } from "vitest";

import { isRegisteredErrorCode } from "@armadra/shared";

import { usePreferencesStore } from "../app/preferences-store";
import { localizedFailure } from "./request";

/**
 * GitHub 面的错误码换成 snake_case（契约 §41.1）之后，页面在一个 minor 里两种
 * 拼法都认：大写拼法（还没升级的 core）与 snake_case（现在的码）取同一句话。
 */
const SPELLINGS: readonly (readonly [string, string])[] = [
  ["UNAUTHENTICATED", "unauthenticated"],
  ["PERMISSION_DENIED", "forbidden"],
  ["NOT_FOUND", "not_found"],
  ["CONFLICT", "conflict"],
  ["INVALID_ARGUMENT", "bad_request"],
  ["RESOURCE_EXHAUSTED", "rate_limited"],
  ["UNSUPPORTED", "unsupported"],
  ["UNKNOWN_OUTCOME", "unknown_outcome"],
];

describe("MESSAGE_BY_CODE：两种拼法互相映射", () => {
  for (const [upper, snake] of SPELLINGS) {
    it(`${upper} 与 ${snake} 是同一句话，且都认得`, () => {
      const fallback = "core 的原话";
      const fromUpper = localizedFailure(upper, fallback);
      const fromSnake = localizedFailure(snake, fallback);
      expect(fromUpper).not.toBe(fallback);
      expect(fromUpper).toBe(fromSnake);
      // 新拼法是注册表里的码。
      expect(isRegisteredErrorCode(snake)).toBe(true);
    });
  }

  it("认不出的码仍用 core 给的那句", () => {
    expect(localizedFailure("SOMETHING_ELSE", "原话")).toBe("原话");
    expect(localizedFailure(undefined, "原话")).toBe("原话");
  });
});

/** 目录 Agent（契约 §145）与安装来源校验的拒绝码：中英文案都要有。 */
const CATALOG_CODES = [
  "acp_node_outdated",
  "acp_protocol_unsupported",
  "driver_unsupported",
  "node_outdated",
  "target_surface_unsupported",
  "npm_package_invalid",
  "npm_version_missing",
  "npm_version_not_exact",
] as const;

describe("MESSAGE_BY_CODE：目录 Agent 的拒绝码", () => {
  afterEach(() => usePreferencesStore.setState({ locale: "zh-CN" }));
  for (const locale of ["zh-CN", "en"] as const) {
    for (const code of CATALOG_CODES) {
      it(`${code}（${locale}）有自己的那句话`, () => {
        usePreferencesStore.setState({ locale });
        const said = localizedFailure(code, "core 的原话");
        expect(said).not.toBe("core 的原话");
        expect(said).not.toMatch(/^error\./);
      });
    }
  }
});
