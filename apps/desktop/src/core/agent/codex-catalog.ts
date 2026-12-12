/**
 * Codex 模型元数据补全（契约 §156）。
 *
 * Codex 对一个它目录里没有的模型打 `Model metadata for <slug> not found`，并
 * 退回缺省元数据（上下文窗口、推理档位都按保守值）。自定义服务商跑一个比 Codex
 * 自带目录更新的模型时必然如此。这里从 modelinfo.dev 取那个模型的事实，照同系列
 * 最近的一条已有条目补出一条，写成 Armadra 自己的目录文件，经 `-c
 * model_catalog_json=<文件>`（终端）或 `CODEX_CONFIG`（ACP）交给 Codex。
 *
 * ## `model_catalog_json` 是替换，不是合并
 *
 * 实测（Codex 0.177.3，`codex debug models`）：给它一个只有一条的目录，目录就只
 * 剩那一条。所以文件必须带上原目录的全部条目：Codex 自带的（`debug models
 * --bundled`，在一个空的临时 CODEX_HOME 下跑，不碰用户的 `~/.codex`）加上补出
 * 的那几条。用户的 `models_cache.json` 只读，不写。
 *
 * ## 什么时候不动
 *
 * 目录里已经有这个模型、设置关了、modelinfo.dev 没有它或连不上、取不到 Codex 自带
 * 目录——一律不写文件（已有的旧文件删掉），Codex 照原样启动。联网只在后台做，
 * 绝不阻塞启动：同步部分只拼缓存里已有的东西，后台抓到新结果再重写文件与启动器，
 * 所以补全从下一次启动起生效。
 */

import { execFile } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { OUTBOUND } from "../net/outbound";

/** `<data>/integration/codex/`：与注入产物同目录，随 `removeInjection` 一起清掉。 */
export function catalogDirectory(dataDir: string): string {
  return join(dataDir, "integration", "codex");
}

/** 交给 Codex 的目录文件。 */
export function catalogFile(dataDir: string): string {
  return join(catalogDirectory(dataDir), "model-catalog.json");
}

const CACHE_FILE = "modelinfo-cache.json";
const BASE_FILE = "base-catalog.json";

/** 命中缓存的有效期：一天一次。 */
export const INFO_TTL_MS = 24 * 60 * 60 * 1000;
/** 没查到（404）的缓存期：模型可能晚些上架，但不必每次启动都问。 */
export const MISSING_TTL_MS = 6 * 60 * 60 * 1000;
/** 连不上的缓存期：短一点，网络回来就补上。 */
export const FAILED_TTL_MS = 30 * 60 * 1000;
/** 取数的超时：只在后台，但也不能挂着。 */
export const FETCH_TIMEOUT_MS = 4_000;
/** 取 Codex 自带目录的超时。 */
export const BASE_TIMEOUT_MS = 15_000;
const MAX_BODY_BYTES = 256 * 1024;
const MAX_BASE_BYTES = 16 * 1024 * 1024;
/** 超过这么久没被问过的补全条目不再保留。 */
const KEEP_MS = 30 * 24 * 60 * 60 * 1000;

const SLUG = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/;

/* ------------------------------ modelinfo.dev ------------------------------ */

/** modelinfo.dev 的一条模型，只留要用的字段。 */
export interface ModelFacts {
  readonly id: string;
  /** 输入窗口（`limits.input`，缺则 `limits.context`）。 */
  readonly window: number;
  readonly output?: number;
  readonly inputModalities: readonly string[];
  readonly reasoning: boolean;
  readonly efforts: readonly string[];
}

function positive(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : undefined;
}

function strings(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

/** 解析 `GET /v1/models/{id}` 的答复；缺少窗口信息就不算一条可用的事实。 */
export function parseModelFacts(
  document: unknown,
  id: string,
): ModelFacts | undefined {
  if (typeof document !== "object" || document === null) return undefined;
  const body = document as Record<string, unknown>;
  if (body.id !== id) return undefined;
  const limits = (body.limits ?? {}) as Record<string, unknown>;
  const window = positive(limits.input) ?? positive(limits.context);
  if (window === undefined) return undefined;
  const modalities = (body.modalities ?? {}) as Record<string, unknown>;
  const reasoning = (body.reasoning ?? {}) as Record<string, unknown>;
  const output = positive(limits.output);
  return {
    id,
    window,
    ...(output === undefined ? {} : { output }),
    inputModalities: strings(modalities.input),
    reasoning: reasoning.supported === true,
    efforts: strings(reasoning.efforts),
  };
}

export type Fetcher = (url: string, init: RequestInit) => Promise<Response>;

export type FactsResult =
  | { readonly kind: "found"; readonly facts: ModelFacts }
  | { readonly kind: "missing" }
  | { readonly kind: "failed" };

/** 问 modelinfo.dev 一个模型；任何失败都是答案，不抛。 */
export async function fetchModelFacts(
  id: string,
  fetcher: Fetcher = (url, init) => globalThis.fetch(url, init),
): Promise<FactsResult> {
  if (!SLUG.test(id)) return { kind: "missing" };
  try {
    const answer = await fetcher(
      `${OUTBOUND.modelinfo.url}/v1/models/${encodeURIComponent(id)}`,
      {
        headers: { accept: "application/json" },
        redirect: "error",
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      },
    );
    if (answer.status === 404) return { kind: "missing" };
    if (!answer.ok) return { kind: "failed" };
    const length = Number(answer.headers.get("content-length") ?? "0");
    if (Number.isFinite(length) && length > MAX_BODY_BYTES) {
      return { kind: "failed" };
    }
    const text = await answer.text();
    if (text.length > MAX_BODY_BYTES) return { kind: "failed" };
    const facts = parseModelFacts(JSON.parse(text), id);
    return facts === undefined ? { kind: "missing" } : { kind: "found", facts };
  } catch {
    return { kind: "failed" };
  }
}

/* --------------------------------- 条目 --------------------------------- */

export type CatalogEntry = Record<string, unknown> & { slug: string };

function isEntry(value: unknown): value is CatalogEntry {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { slug?: unknown }).slug === "string"
  );
}

/** `gpt-6.3-astra` → `[[6,3], "astra"]`：版本数字与末尾的系列词。 */
function seriesOf(slug: string): { version: number[]; tier: string } {
  const parts = slug.split("-");
  const version: number[] = [];
  for (const part of parts) {
    if (/^\d+(\.\d+)*$/.test(part))
      version.push(...part.split(".").map(Number));
  }
  return { version, tier: parts.length > 1 ? (parts.at(-1) as string) : "" };
}

/** 版本数字压成一个可比的数：`[6,2]` → 6.002。 */
function versionValue(version: readonly number[]): number {
  return version.reduce((sum, part, i) => sum + part / 1000 ** i, 0);
}

function compareVersion(a: readonly number[], b: readonly number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const delta = (a[i] ?? 0) - (b[i] ?? 0);
    if (delta !== 0) return delta;
  }
  return 0;
}

/**
 * 同系列最近的一条：末尾系列词相同（`astra`）的里面，版本不高于目标的最高一
 * 条，没有就版本最接近的一条；系列词都对不上，取第一条能在选单里露面的，再不
 * 然第一条。
 */
export function pickTemplate(
  catalog: readonly CatalogEntry[],
  slug: string,
): CatalogEntry | undefined {
  if (catalog.length === 0) return undefined;
  const target = seriesOf(slug);
  const same = catalog.filter(
    (entry) => target.tier !== "" && seriesOf(entry.slug).tier === target.tier,
  );
  if (same.length > 0) {
    const below = same
      .filter(
        (entry) =>
          compareVersion(seriesOf(entry.slug).version, target.version) <= 0,
      )
      .sort((a, b) =>
        compareVersion(seriesOf(b.slug).version, seriesOf(a.slug).version),
      );
    if (below[0] !== undefined) return below[0];
    return [...same].sort(
      (a, b) =>
        Math.abs(
          versionValue(seriesOf(a.slug).version) - versionValue(target.version),
        ) -
        Math.abs(
          versionValue(seriesOf(b.slug).version) - versionValue(target.version),
        ),
    )[0];
  }
  return catalog.find((entry) => entry.visibility === "list") ?? catalog[0];
}

function displayName(slug: string): string {
  return slug
    .split("-")
    .map((part) =>
      part.toLowerCase() === "gpt"
        ? "GPT"
        : part.charAt(0).toUpperCase() + part.slice(1),
    )
    .join("-");
}

function roundThousand(value: number): number {
  return Math.max(1000, Math.round(value / 1000) * 1000);
}

/**
 * 以 `template` 为底，用 modelinfo.dev 的事实补出 `slug` 的一条。
 *
 * 窗口：`max_context_window` 取 modelinfo 的输入窗口；`context_window`（缺省
 * 窗口）与 `auto_compact_token_limit` 按模板里两者的比例换算。推理档位按 modelinfo
 * 的 `efforts`，说明文字沿用目录里同名档位的；不支持推理的模型档位留空。
 */
export function buildEntry(
  template: CatalogEntry,
  facts: ModelFacts,
  catalog: readonly CatalogEntry[],
): CatalogEntry {
  const entry: CatalogEntry = JSON.parse(JSON.stringify(template));
  entry.slug = facts.id;
  entry.display_name = displayName(facts.id);
  entry.visibility = "list";
  entry.upgrade = null;

  const max = facts.window;
  const templateWindow = positive(template.context_window);
  const templateMax = positive(template.max_context_window) ?? templateWindow;
  const ratio =
    templateWindow !== undefined && templateMax !== undefined
      ? Math.min(1, templateWindow / templateMax)
      : 1;
  const window = Math.min(max, roundThousand(max * ratio));
  entry.context_window = window;
  entry.max_context_window = max;
  const compact = positive(template.auto_compact_token_limit);
  if (compact !== undefined && templateWindow !== undefined) {
    entry.auto_compact_token_limit = Math.min(
      window,
      roundThousand((compact / templateWindow) * window),
    );
  }

  const descriptions = new Map<string, string>();
  for (const item of [template, ...catalog]) {
    const levels = item.supported_reasoning_levels;
    if (!Array.isArray(levels)) continue;
    for (const level of levels) {
      const record = level as { effort?: unknown; description?: unknown };
      if (
        typeof record.effort === "string" &&
        typeof record.description === "string" &&
        !descriptions.has(record.effort)
      ) {
        descriptions.set(record.effort, record.description);
      }
    }
  }
  const efforts = facts.reasoning ? facts.efforts : [];
  entry.supported_reasoning_levels = efforts.map((effort) => ({
    effort,
    description: descriptions.get(effort) ?? `Reasoning effort: ${effort}`,
  }));
  const wanted = String(template.default_reasoning_level ?? "");
  entry.default_reasoning_level = efforts.includes(wanted)
    ? wanted
    : efforts.includes("medium")
      ? "medium"
      : (efforts[0] ?? null);

  if (facts.inputModalities.length > 0) {
    entry.input_modalities = [...facts.inputModalities];
  }
  return entry;
}

/* ------------------------------ 用户配置里的模型 ------------------------------ */

/** Codex 的配置目录：`CODEX_HOME`，缺省 `~/.codex`。 */
export function codexHome(env: NodeJS.ProcessEnv = process.env): string {
  const given = env.CODEX_HOME;
  return given !== undefined && given !== ""
    ? given
    : join(homedir(), ".codex");
}

function tomlString(raw: string): string | undefined {
  const match = /^\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)')/.exec(raw);
  if (match === null) return undefined;
  if (match[2] !== undefined) return match[2];
  try {
    return JSON.parse(`"${match[1]}"`) as string;
  } catch {
    return undefined;
  }
}

/**
 * 用户 `config.toml` 里会用到的模型：顶层 `model`，或顶层 `profile` 选中的
 * `[profiles.<名>]` 里的 `model`（profile 的覆盖顶层）。只认这两处，其它
 * 一概不读；读不出就是空。命令行 `--model` 由启动那一侧另行交进来。
 */
export function configuredModels(toml: string): string[] {
  let table = "";
  let model: string | undefined;
  let profile: string | undefined;
  const profileModels = new Map<string, string>();
  for (const line of toml.split(/\r?\n/)) {
    const header = /^\s*\[\s*([^\]]+?)\s*\]\s*(?:#.*)?$/.exec(line);
    if (header !== null) {
      table = (header[1] as string).replace(/\s+/g, "").replace(/"/g, "");
      continue;
    }
    const pair = /^\s*(model|profile)\s*=\s*(.*)$/.exec(line);
    if (pair === null) continue;
    const value = tomlString(pair[2] as string);
    if (value === undefined) continue;
    if (table === "") {
      if (pair[1] === "model") model = value;
      else profile = value;
    } else if (pair[1] === "model" && table.startsWith("profiles.")) {
      profileModels.set(table.slice("profiles.".length), value);
    }
  }
  const chosen = profile === undefined ? undefined : profileModels.get(profile);
  return [chosen ?? model].filter(
    (value): value is string => value !== undefined && value !== "",
  );
}

/** 读用户的 `config.toml` 的模型；文件缺失或读不出就是空。 */
export function configuredModelsOf(home: string): string[] {
  try {
    return configuredModels(readFileSync(join(home, "config.toml"), "utf8"));
  } catch {
    return [];
  }
}

/* --------------------------------- 缓存 --------------------------------- */

interface InfoRecord {
  /** 取到的时刻（毫秒）。 */
  readonly at: number;
  readonly status: "found" | "missing" | "failed";
  readonly facts?: ModelFacts;
  /** 最近一次被某次启动问到的时刻，用来清理久不用的条目。 */
  readonly wantedAt: number;
}

type InfoCache = Record<string, InfoRecord>;

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.armadra-tmp`;
  writeFileSync(temporary, JSON.stringify(value), "utf8");
  renameSync(temporary, path);
}

function readInfoCache(dir: string): InfoCache {
  const raw = readJson(join(dir, CACHE_FILE));
  if (typeof raw !== "object" || raw === null) return {};
  const cache: InfoCache = {};
  for (const [slug, value] of Object.entries(raw)) {
    const record = value as Partial<InfoRecord>;
    if (
      typeof record?.at === "number" &&
      (record.status === "found" ||
        record.status === "missing" ||
        record.status === "failed")
    ) {
      cache[slug] = {
        at: record.at,
        status: record.status,
        ...(record.facts === undefined ? {} : { facts: record.facts }),
        wantedAt:
          typeof record.wantedAt === "number" ? record.wantedAt : record.at,
      };
    }
  }
  return cache;
}

function fresh(record: InfoRecord, now: number): boolean {
  const ttl =
    record.status === "found"
      ? INFO_TTL_MS
      : record.status === "missing"
        ? MISSING_TTL_MS
        : FAILED_TTL_MS;
  return now - record.at < ttl;
}

/* ------------------------------ Codex 自带目录 ------------------------------ */

interface BaseRecord {
  readonly key: string;
  readonly models: CatalogEntry[];
}

function binaryKey(binary: string): string | undefined {
  try {
    const stat = statSync(binary);
    return `${binary}|${stat.size}|${Math.floor(stat.mtimeMs)}`;
  } catch {
    return undefined;
  }
}

/** 取 Codex 自带的目录：`<binary> debug models --bundled`，空的临时 CODEX_HOME。 */
export function runBundledCatalog(
  binary: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<CatalogEntry[] | undefined> {
  return new Promise((resolve) => {
    let home: string;
    try {
      home = mkdtempSync(join(tmpdir(), "armadra-codex-home-"));
    } catch {
      resolve(undefined);
      return;
    }
    const done = (value: CatalogEntry[] | undefined) => {
      rmSync(home, { recursive: true, force: true });
      resolve(value);
    };
    try {
      execFile(
        binary,
        ["debug", "models", "--bundled"],
        {
          env: { ...env, CODEX_HOME: home },
          timeout: BASE_TIMEOUT_MS,
          maxBuffer: MAX_BASE_BYTES,
          windowsHide: true,
        },
        (error, stdout) => {
          if (error !== null) return done(undefined);
          try {
            const parsed = JSON.parse(stdout) as { models?: unknown };
            const models = Array.isArray(parsed.models)
              ? parsed.models.filter(isEntry)
              : [];
            done(models.length === 0 ? undefined : models);
          } catch {
            done(undefined);
          }
        },
      ).stdin?.end();
    } catch {
      done(undefined);
    }
  });
}

/** 用户 `models_cache.json` 里的模型（只读）；读不出就是空。 */
function readUserCache(home: string): CatalogEntry[] {
  const raw = readJson(join(home, "models_cache.json")) as
    { models?: unknown } | undefined;
  return Array.isArray(raw?.models) ? raw.models.filter(isEntry) : [];
}

/* --------------------------------- 编排 --------------------------------- */

export interface CatalogOptions {
  readonly dataDir: string;
  /** 设置 `models.codexMetadata`；关了就不写文件、不联网。 */
  readonly enabled: boolean;
  /** 这次启动要用的模型（命令行 `--model` 之类）；配置里的由本模块自己读。 */
  readonly models?: readonly string[];
  /** 用来取 Codex 自带目录的程序（解析过的路径）；没有就什么都不做。 */
  readonly binary: string | undefined;
  readonly env?: NodeJS.ProcessEnv;
  /** 测试注入。 */
  readonly fetcher?: Fetcher;
  readonly now?: () => number;
  /** 取 Codex 自带目录；测试可替换。 */
  readonly loadBase?: (binary: string) => Promise<CatalogEntry[] | undefined>;
  /** 后台抓取使目录变了之后调用（重写启动器）。 */
  readonly onChanged?: () => void;
}

const inflight = new Map<string, Promise<void>>();
const requested = new Map<string, Set<string>>();

function wantedModels(options: CatalogOptions): string[] {
  const home = codexHome(options.env);
  const set = requested.get(options.dataDir) ?? new Set<string>();
  for (const model of options.models ?? []) {
    if (SLUG.test(model.trim())) set.add(model.trim());
  }
  requested.set(options.dataDir, set);
  const all = new Set<string>(set);
  for (const model of configuredModelsOf(home)) {
    if (SLUG.test(model)) all.add(model);
  }
  return [...all];
}

function readBase(dir: string, binary: string): CatalogEntry[] | undefined {
  const key = binaryKey(binary);
  if (key === undefined) return undefined;
  const raw = readJson(join(dir, BASE_FILE)) as BaseRecord | undefined;
  return raw?.key === key && Array.isArray(raw.models) ? raw.models : undefined;
}

/**
 * 只用缓存拼目录文件：同步、不联网。需要补的模型有可用事实就写文件，否则
 * 删掉旧文件。答 `true` = 文件在。
 */
export function writeCatalog(
  options: CatalogOptions,
  binary: string,
): { present: boolean; stale: string[]; needBase: boolean } {
  const dir = catalogDirectory(options.dataDir);
  const target = catalogFile(options.dataDir);
  const now = (options.now ?? Date.now)();
  const base = readBase(dir, binary);
  const remove = () => rmSync(target, { force: true });
  if (base === undefined) {
    remove();
    return { present: false, stale: [], needBase: true };
  }
  const home = codexHome(options.env);
  const known = new Map<string, CatalogEntry>();
  for (const entry of [...base, ...readUserCache(home)]) {
    known.set(entry.slug, entry);
  }
  const cache = readInfoCache(dir);
  const stale: string[] = [];
  const wanted = wantedModels(options);
  let touched = false;
  for (const slug of wanted) {
    if (known.has(slug)) continue;
    const record = cache[slug];
    if (record === undefined || !fresh(record, now)) stale.push(slug);
    if (record !== undefined && record.wantedAt !== now) {
      cache[slug] = { ...record, wantedAt: now };
      touched = true;
    }
  }
  // 此前补过、现在仍缺的条目一并保留：同一份目录文件服务所有节点。
  const added: CatalogEntry[] = [];
  const all = [...known.values()];
  for (const [slug, record] of Object.entries(cache)) {
    if (known.has(slug)) continue;
    if (record.status !== "found" || record.facts === undefined) continue;
    if (now - record.wantedAt > KEEP_MS) continue;
    const template = pickTemplate(all, slug);
    if (template === undefined) continue;
    added.push(buildEntry(template, record.facts, all));
  }
  if (touched) writeJson(join(dir, CACHE_FILE), cache);
  if (added.length === 0) {
    remove();
    return { present: false, stale, needBase: false };
  }
  const merged = new Map(known);
  for (const entry of added) merged.set(entry.slug, entry);
  writeJson(target, { models: [...merged.values()] });
  return { present: true, stale, needBase: false };
}

async function refresh(options: CatalogOptions, binary: string): Promise<void> {
  const dir = catalogDirectory(options.dataDir);
  const now = options.now ?? Date.now;
  let changed = false;
  if (readBase(dir, binary) === undefined) {
    const key = binaryKey(binary);
    const models = await (
      options.loadBase ?? ((b) => runBundledCatalog(b, options.env))
    )(binary);
    if (key !== undefined && models !== undefined) {
      writeJson(join(dir, BASE_FILE), { key, models } satisfies BaseRecord);
      changed = true;
    }
  }
  const first = writeCatalog(options, binary);
  if (first.stale.length > 0) {
    const cache = readInfoCache(dir);
    for (const slug of first.stale) {
      const result = await fetchModelFacts(slug, options.fetcher);
      cache[slug] = {
        at: now(),
        status: result.kind,
        ...(result.kind === "found" ? { facts: result.facts } : {}),
        wantedAt: now(),
      };
      if (result.kind === "found") changed = true;
    }
    writeJson(join(dir, CACHE_FILE), cache);
    writeCatalog(options, binary);
  }
  if (changed) options.onChanged?.();
}

/**
 * 启动 Codex 之前调用：同步地把缓存里已有的补全写成目录文件（或删掉），并在需要
 * 时于后台抓取。从不抛、从不等网络。答 `true` = 此刻目录文件在。
 */
export function prepareCodexCatalog(options: CatalogOptions): boolean {
  const target = catalogFile(options.dataDir);
  if (!options.enabled) {
    rmSync(target, { force: true });
    return false;
  }
  try {
    const binary = options.binary;
    if (binary === undefined) {
      rmSync(target, { force: true });
      return false;
    }
    const report = writeCatalog(options, binary);
    if (report.needBase || report.stale.length > 0) {
      const key = `${options.dataDir}|${binary}`;
      if (!inflight.has(key)) {
        const task = refresh(options, binary)
          .catch(() => undefined)
          .finally(() => inflight.delete(key));
        inflight.set(key, task);
      }
    }
    return report.present && existsSync(target);
  } catch {
    return false;
  }
}

/** 等后台那一趟结束（测试用）。 */
export async function settleCodexCatalog(): Promise<void> {
  await Promise.all([...inflight.values()]);
}
