/**
 * 配置的归一化与预览，对着 合并前的实现。
 *
 * 归一化必须**幂等**：存进去的配置会被再归一化一次来算摘要，做两遍要得到同一份
 * 字节。不然一个刚刚被批准的计划，在第一次 tick 时就会因为「摘要对不上」而作废。
 */

import { canonicalJson, planConfigToJson } from "./json";
import { describe, expect, it } from "vitest";

import { config } from "./fixture";
import {
  MAX_PREVIEW,
  ScheduleError,
  configHash,
  gateIdentity,
  generationPinned,
  normalize,
  num,
  preview,
  validId,
  validText,
  workflowParams,
} from "./plan";
import {
  AutomationColdStartPolicy,
  AutomationConcurrencyPolicy,
  AutomationMisfirePolicy,
  AutomationTargetKind,
  AutomationTargetSchema,
  create,
} from "./types";

const MINUTE = 60_000;

describe("归一化", () => {
  it("是幂等的——摘要靠这一条才算得准", () => {
    const once = normalize(config());
    const twice = normalize(once);
    expect(canonicalJson(planConfigToJson(twice))).toEqual(
      canonicalJson(planConfigToJson(once)),
    );
    expect(configHash(twice)).toEqual(configHash(once));
  });

  it("把未指定的策略与时限填成默认值", () => {
    const normalized = normalize(config());
    expect(num(normalized.misfireGraceMs)).toBe(60_000);
    expect(num(normalized.busyTtlMs)).toBe(300_000);
    expect(num(normalized.retryBackoffMs)).toBe(1_000);
    expect(normalized.misfirePolicy).toBe(AutomationMisfirePolicy.SKIP);
    expect(normalized.concurrencyPolicy).toBe(
      AutomationConcurrencyPolicy.FORBID,
    );
  });

  it("超出界限的时限被拒，而不是被夹回范围内", () => {
    expect(() => normalize(config({ busyTtlMs: 10 }))).toThrow(ScheduleError);
    expect(() => normalize(config({ misfireGraceMs: 999_999_999 }))).toThrow(
      ScheduleError,
    );
  });

  it("循环计划必须有终点", () => {
    const looping = config();
    looping.schedule = {
      kind: {
        case: "loopAfterCompletion",
        value: {
          delayMs: BigInt(MINUTE),
        },
      },
    };
    expect(() => normalize(looping)).toThrow(ScheduleError);
    looping.maxRuns = 3n;
    expect(() => normalize(looping)).not.toThrow();
  });

  it("坏时区与坏表达式在定义时就被拒", () => {
    const cron = config();
    cron.schedule = {
      kind: {
        case: "cron",
        value: {
          expression: "不是 cron",
          timezone: "UTC",
        },
      },
    };
    expect(() => normalize(cron)).toThrow(ScheduleError);
  });
});

describe("文本与标识", () => {
  it("控制字符一个都不许有", () => {
    expect(validText("ok", 10, false)).toBe(true);
    expect(validText("ab", 10, false)).toBe(false);
    expect(validText("", 10, false)).toBe(false);
    expect(validText("", 10, true)).toBe(true);
  });

  it("标识里不能有分隔符——游标靠它分段", () => {
    expect(validId("plan-1")).toBe(true);
    expect(validId("plan/1")).toBe(false);
    expect(validId("plan 1")).toBe(false);
  });
});

describe("预览", () => {
  it("只算不动，给出接下来的几个时刻", () => {
    const cron = config();
    cron.schedule = {
      kind: {
        case: "cron",
        value: {
          expression: "0 9 * * *",
          timezone: "UTC",
        },
      },
    };
    const values = preview(cron, Date.parse("2026-09-20T00:00:00Z"), 3);
    expect(values.map((value) => new Date(value).toISOString())).toEqual([
      "2026-09-20T09:00:00.000Z",
      "2026-09-21T09:00:00.000Z",
      "2026-09-22T09:00:00.000Z",
    ]);
  });

  it("间隔计划从锚点往后数", () => {
    const every = config();
    every.schedule = {
      kind: {
        case: "interval",
        value: {
          anchorUnixMs: BigInt(Date.parse("2026-09-20T00:00:00Z")),
          intervalMs: BigInt(MINUTE),
        },
      },
    };
    const values = preview(every, Date.parse("2026-09-20T00:00:30Z"), 2);
    expect(values.map((value) => new Date(value).toISOString())).toEqual([
      "2026-09-20T00:01:00.000Z",
      "2026-09-20T00:02:00.000Z",
    ]);
  });

  it("循环计划没有可预览的日程，老实说不支持", () => {
    const looping = config({ maxRuns: 3 });
    looping.schedule = {
      kind: {
        case: "loopAfterCompletion",
        value: {
          delayMs: BigInt(MINUTE),
        },
      },
    };
    expect(() => preview(looping, Date.now(), 3)).toThrowError(
      /循环计划没有可预览的日程/,
    );
  });

  it("数量有上下界", () => {
    expect(() => preview(config(), Date.now(), 0)).toThrow(ScheduleError);
    expect(() => preview(config(), Date.now(), MAX_PREVIEW + 1)).toThrow(
      ScheduleError,
    );
  });
});

describe("工作流目标（契约 §15.6）", () => {
  const workflow = (overrides: Record<string, unknown> = {}) => {
    const base = config({ target: {} });
    base.target = create(AutomationTargetSchema, {
      executionHostId: base.target?.executionHostId ?? "",
      kind: AutomationTargetKind.WORKFLOW_RUN,
      workflowRun: { templateId: "tpl-1", templateVersion: 3, boardId: "b" },
      ...overrides,
    });
    return base;
  };

  it("归一化幂等，冷启动策略归成 SKIP", () => {
    const once = normalize(workflow());
    expect(once.target?.coldStartPolicy).toBe(AutomationColdStartPolicy.SKIP);
    expect(configHash(normalize(once))).toEqual(configHash(once));
  });

  it("不能带会话、节点或启动定义，必须指明模板与版本", () => {
    expect(() => normalize(workflow({ nodeId: "node-1" }))).toThrow(
      ScheduleError,
    );
    expect(() =>
      normalize(
        workflow({
          workflowRun: {
            templateId: "tpl-1",
            templateVersion: 0,
            boardId: "b",
          },
        }),
      ),
    ).toThrow(ScheduleError);
    expect(() => normalize(workflow({ workflowRun: undefined }))).toThrow(
      ScheduleError,
    );
  });

  it("别的目标不能夹带 workflowRun", () => {
    const agent = config();
    (agent.target as { workflowRun?: unknown }).workflowRun = {
      templateId: "tpl-1",
      templateVersion: 1,
      boardId: "b",
    };
    expect(() => normalize(agent)).toThrow(ScheduleError);
  });

  it("不钉代数，闸门按模板", () => {
    const target = normalize(workflow()).target!;
    expect(generationPinned(target)).toBe(false);
    expect(gateIdentity(target)).toEqual({
      sessionId: "",
      nodeId: "workflow:tpl-1",
    });
  });

  it("没有 workflowRun 的旧配置摘要不变", () => {
    const json = canonicalJson(planConfigToJson(normalize(config())));
    expect(json).not.toContain("workflowRun");
  });

  it("载荷是 {params}：只收字符串值与合法的名字", () => {
    const bytes = (value: unknown) => Buffer.from(JSON.stringify(value));
    expect(workflowParams(bytes({ params: { scope: "src" } }))).toEqual({
      scope: "src",
    });
    expect(workflowParams(bytes({}))).toEqual({});
    expect(() => workflowParams(Buffer.from("不是 JSON"))).toThrow(
      ScheduleError,
    );
    expect(() => workflowParams(bytes({ params: { scope: 1 } }))).toThrow(
      ScheduleError,
    );
    expect(() =>
      workflowParams(bytes({ params: { "bad name": "x" } })),
    ).toThrow(ScheduleError);
  });
});

describe("冻结的驱动（#1016）", () => {
  function withDriver(driver: string | undefined) {
    const input = config();
    if (input.target?.agentLaunch === undefined) throw new Error("no launch");
    if (driver !== undefined) input.target.agentLaunch.driver = driver;
    return input;
  }

  it("终端（缺省或 terminal）不进线上：摘要与没有这个字段时逐字节相同", () => {
    const plain = normalize(withDriver(undefined));
    const terminal = normalize(withDriver("terminal"));
    expect(JSON.stringify(planConfigToJson(terminal))).toEqual(
      JSON.stringify(planConfigToJson(plain)),
    );
    expect(JSON.stringify(planConfigToJson(plain))).not.toContain("driver");
    expect(configHash(terminal)).toEqual(configHash(plain));
  });

  it("acp 进线上、改变摘要，归一化幂等", () => {
    const acp = normalize(withDriver("acp"));
    expect(JSON.stringify(planConfigToJson(acp))).toContain('"driver":"acp"');
    expect(configHash(acp)).not.toEqual(
      configHash(normalize(withDriver(undefined))),
    );
    expect(configHash(normalize(acp))).toEqual(configHash(acp));
  });

  it("别的驱动名不合法", () => {
    expect(() => normalize(withDriver("pty"))).toThrow(ScheduleError);
  });
});
