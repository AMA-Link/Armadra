import { globsOverlap, validateOwnsGlob } from "@armadra/agent/workflow";
import { DomainError } from "../workspaces/support";
import { STEP_NOTE_RESERVE } from "./contract";
import { effectiveExpect, integratedSteps } from "./step-spec";
import {
  type CollectIntegrate,
  type PromptStep,
  type StepExpect,
  WORKFLOW_WORKTREE_AUTO,
  WORKFLOW_TIERS,
  type WorkflowContract,
  type WorkflowTier,
  type WorkflowVerify,
  WORKFLOW_ID_PATTERN,
  WORKFLOW_LIMITS,
  WORKFLOW_PARAM_PATTERN,
  WORKFLOW_PARAM_TYPES,
  type WorkflowDraft,
  type WorkflowLink,
  type WorkflowParam,
  type WorkflowRole,
  type WorkflowSource,
  type WorkflowStep,
} from "./types";

/**
 * 草案 JSON 的校验与参数代入（契约 §15.1）。
 *
 * 手写而不是 zod：core 不依赖 `@armadra/shared`。规则与共享层那份 schema 逐条
 * 对应——未知字段丢掉、缺省值补上、`agentId` 必须是注册表 id 或 `custom:`、
 * `after` 不能指向不存在的步骤也不能成环、`collect` 的来源必须在它自己的
 * `after` 里（汇总的东西得先存在）。
 *
 * 校验只回答「这份 JSON 是不是一份草案」；「这台机器能不能跑它」（权限模式、
 * 参数是否给齐、代入之后是否超长）是起跑时的问题，在 `engine.ts`。
 */

export function invalidDraft(message: string): DomainError {
  return new DomainError(400, "invalid_draft", message);
}

type Json = Record<string, unknown>;

function object(value: unknown, where: string): Json {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw invalidDraft(`${where} 必须是一个对象。`);
  }
  return value as Json;
}

function array(value: unknown, where: string, max: number, min = 0): unknown[] {
  if (value === undefined && min === 0) return [];
  if (!Array.isArray(value)) throw invalidDraft(`${where} 必须是数组。`);
  if (value.length < min) throw invalidDraft(`${where} 至少要 ${min} 项。`);
  if (value.length > max) throw invalidDraft(`${where} 最多 ${max} 项。`);
  return value;
}

function text(
  value: unknown,
  where: string,
  max: number,
  options: { readonly optional?: boolean } = {},
): string | null {
  if (value === undefined || value === null) {
    if (options.optional === true) return null;
    throw invalidDraft(`${where} 不能缺。`);
  }
  if (typeof value !== "string" || value.length === 0) {
    throw invalidDraft(`${where} 必须是非空字符串。`);
  }
  if ([...value].length > max) {
    throw invalidDraft(`${where} 最长 ${max} 个字符。`);
  }
  return value;
}

function identifier(value: unknown, where: string): string {
  if (typeof value !== "string" || !WORKFLOW_ID_PATTERN.test(value)) {
    throw invalidDraft(`${where} 必须是以字母开头、最多 32 个字符的标识。`);
  }
  return value;
}

function ids(value: unknown, where: string): string[] {
  return array(value, where, WORKFLOW_LIMITS.steps).map((entry, index) =>
    identifier(entry, `${where}[${index}]`),
  );
}

export interface DraftRules {
  /** 注册表 id 或 `custom:`（`agent/registry.ts::validAgentId`）。 */
  readonly validAgentId: (agentId: string) => boolean;
}

/** 校验并规整一份草案；不成立就抛 `INVALID_DRAFT`。 */
export function parseDraft(raw: unknown, rules: DraftRules): WorkflowDraft {
  let input = raw;
  if (typeof input === "string") {
    try {
      input = JSON.parse(input) as unknown;
    } catch {
      throw invalidDraft("草案不是合法的 JSON。");
    }
  }
  const draft = object(input, "草案");
  const bytes = Buffer.byteLength(JSON.stringify(draft), "utf8");
  if (bytes > WORKFLOW_LIMITS.draftBytes) {
    throw invalidDraft(`草案超过 ${WORKFLOW_LIMITS.draftBytes} 字节。`);
  }
  const version = draft.version;
  if (
    typeof version !== "number" ||
    !Number.isInteger(version) ||
    version < 1
  ) {
    throw invalidDraft("version 是不小于 1 的整数。");
  }
  const title = text(draft.title, "title", WORKFLOW_LIMITS.title) as string;
  const description = text(
    draft.description,
    "description",
    WORKFLOW_LIMITS.description,
    { optional: true },
  );

  const params = array(draft.params, "params", WORKFLOW_LIMITS.params).map(
    (entry, index) => parseParam(entry, `params[${index}]`),
  );
  const roles = array(draft.roles, "roles", WORKFLOW_LIMITS.roles, 1).map(
    (entry, index) => parseRole(entry, `roles[${index}]`, rules),
  );
  const links = array(draft.links, "links", WORKFLOW_LIMITS.links).map(
    (entry, index) => parseLink(entry, `links[${index}]`),
  );
  const steps = array(draft.steps, "steps", WORKFLOW_LIMITS.steps, 1).map(
    (entry, index) => parseStep(entry, `steps[${index}]`),
  );

  unique(
    params.map((param) => param.name),
    "params",
  );
  const roleIds = unique(
    roles.map((role) => role.id),
    "roles",
  );
  const stepIds = unique(
    steps.map((step) => step.id),
    "steps",
  );
  links.forEach((link, index) => {
    if (!roleIds.has(link.from) || !roleIds.has(link.to)) {
      throw invalidDraft(`links[${index}] 连的不是草案里的角色。`);
    }
    if (link.from === link.to) {
      throw invalidDraft(`links[${index}] 两端是同一个角色。`);
    }
  });
  steps.forEach((step, index) => {
    if (step.kind !== "gate" && !roleIds.has(step.role)) {
      throw invalidDraft(`steps[${index}] 的 role \`${step.role}\` 不存在。`);
    }
    for (const id of step.after) {
      if (!stepIds.has(id) || id === step.id) {
        throw invalidDraft(
          `steps[${index}] 的 after 里 \`${id}\` 不是别的步骤。`,
        );
      }
    }
    if (step.kind === "collect") {
      for (const id of step.from) {
        if (!step.after.includes(id)) {
          throw invalidDraft(
            `steps[${index}] 汇总的 \`${id}\` 必须也写在它的 after 里。`,
          );
        }
      }
    }
  });
  const cycle = findCycle(steps);
  if (cycle !== undefined) {
    throw invalidDraft(`after 成环：${cycle.join(" → ")}。`);
  }
  const contract =
    draft.contract === undefined || draft.contract === null
      ? undefined
      : parseContract(draft.contract, roleIds);
  const source =
    draft.source === undefined || draft.source === null
      ? undefined
      : parseSource(draft.source);
  const parsed: WorkflowDraft = {
    version: 2,
    title,
    ...(description === null ? {} : { description }),
    params,
    roles,
    links,
    steps,
    ...(contract === undefined ? {} : { contract }),
    ...(source === undefined ? {} : { source }),
  };
  checkIntegrate(parsed);
  return {
    // 格式号：读 ≥ 1 的都认，写恒为 2（模板修订号只在 `workflow_templates.version` 列）。
    version: 2,
    title,
    ...(description === null ? {} : { description }),
    params,
    roles,
    links,
    steps,
    ...(contract === undefined ? {} : { contract }),
    ...(source === undefined ? {} : { source }),
  };
}

/** 一组字符串：条数与单条长度有上限，不允许空串；缺省返回 `undefined`。 */
function strings(
  value: unknown,
  where: string,
  maxCount: number,
  maxLength: number,
): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  return array(value, where, maxCount).map(
    (entry, index) => text(entry, `${where}[${index}]`, maxLength) as string,
  );
}

function parseContract(raw: unknown, roleIds: ReadonlySet<string>) {
  const entry = object(raw, "contract");
  const contractText = text(
    entry.text,
    "contract.text",
    WORKFLOW_LIMITS.contractText,
    {
      optional: true,
    },
  );
  let owns: Record<string, string[]> | undefined;
  if (entry.owns !== undefined && entry.owns !== null) {
    const map = object(entry.owns, "contract.owns");
    owns = {};
    for (const [roleId, globs] of Object.entries(map)) {
      if (!roleIds.has(roleId)) {
        throw invalidDraft(`contract.owns 的 \`${roleId}\` 不是草案里的角色。`);
      }
      owns[roleId] =
        strings(
          globs,
          `contract.owns.${roleId}`,
          WORKFLOW_LIMITS.ownsPerRole,
          WORKFLOW_LIMITS.ownsGlob,
        ) ?? [];
    }
    checkOwnsGlobs(owns);
  }
  const contract: WorkflowContract = {
    ...(contractText === null ? {} : { text: contractText }),
    ...(owns === undefined ? {} : { owns }),
  };
  return contract;
}

/**
 * glob 的语法与跨角色冲突，两个函数都来自 ama（`@armadra/agent/workflow`），Armadra
 * 不自写：同一份方言，ama 单独运行与画布上运行对同一份文件的结论一致。不改写 glob。
 * 同一角色自己的几条 glob 可以相交。
 */
function checkOwnsGlobs(owns: Readonly<Record<string, readonly string[]>>) {
  const entries = Object.entries(owns);
  for (const [roleId, globs] of entries) {
    for (const glob of globs) {
      const reason = validateOwnsGlob(glob);
      if (reason !== undefined) {
        throw invalidDraft(
          `contract.owns 里 \`${roleId}\` 的 \`${glob}\` 不是合法的 glob：${reason}。`,
        );
      }
    }
  }
  for (let left = 0; left < entries.length; left += 1) {
    const [roleA, globsA] = entries[left] as [string, readonly string[]];
    for (let right = left + 1; right < entries.length; right += 1) {
      const [roleB, globsB] = entries[right] as [string, readonly string[]];
      for (const a of globsA) {
        for (const b of globsB) {
          if (globsOverlap(a, b)) {
            throw invalidDraft(
              `contract.owns 里 \`${roleA}\` 的 \`${a}\` 与 \`${roleB}\` 的 \`${b}\` 可能指向同一个文件。`,
            );
          }
        }
      }
    }
  }
}

function parseVerify(raw: unknown, where: string): WorkflowVerify {
  const entry = object(raw, where);
  const commands = strings(
    entry.commands,
    `${where}.commands`,
    WORKFLOW_LIMITS.verifyCommands,
    WORKFLOW_LIMITS.verifyCommand,
  );
  const checklist = strings(
    entry.checklist,
    `${where}.checklist`,
    WORKFLOW_LIMITS.verifyChecklist,
    WORKFLOW_LIMITS.verifyItem,
  );
  if ((commands?.length ?? 0) === 0 && (checklist?.length ?? 0) === 0) {
    throw invalidDraft(`${where} 的 commands 与 checklist 至少要有一项。`);
  }
  return {
    ...(commands === undefined || commands.length === 0 ? {} : { commands }),
    ...(checklist === undefined || checklist.length === 0 ? {} : { checklist }),
  };
}

function unique(values: readonly string[], where: string): Set<string> {
  const seen = new Set<string>();
  for (const value of values) {
    if (seen.has(value)) throw invalidDraft(`${where} 里 \`${value}\` 重复。`);
    seen.add(value);
  }
  return seen;
}

function parseParam(raw: unknown, where: string): WorkflowParam {
  const entry = object(raw, where);
  const name = entry.name;
  if (typeof name !== "string" || !WORKFLOW_PARAM_PATTERN.test(name)) {
    throw invalidDraft(`${where}.name 必须是字母、数字、下划线组成的名字。`);
  }
  const type = entry.type ?? "string";
  if (!(WORKFLOW_PARAM_TYPES as readonly unknown[]).includes(type)) {
    throw invalidDraft(
      `${where}.type 只能是 ${WORKFLOW_PARAM_TYPES.join(" / ")}。`,
    );
  }
  const label = text(entry.label, `${where}.label`, 160, { optional: true });
  const fallback =
    entry.default === undefined || entry.default === null
      ? null
      : typeof entry.default === "string" &&
          [...entry.default].length <= WORKFLOW_LIMITS.paramValue
        ? entry.default
        : (() => {
            throw invalidDraft(`${where}.default 必须是字符串。`);
          })();
  return {
    name,
    type: type as WorkflowParam["type"],
    ...(label === null ? {} : { label }),
    ...(fallback === null ? {} : { default: fallback }),
  };
}

const PERMISSION_MODES = ["default", "auto-edit", "full-auto", "plan"];

function parseRole(
  raw: unknown,
  where: string,
  rules: DraftRules,
): WorkflowRole {
  const entry = object(raw, where);
  const id = identifier(entry.id, `${where}.id`);
  const agentId = entry.agentId;
  if (typeof agentId !== "string" || !rules.validAgentId(agentId)) {
    throw invalidDraft(
      `${where}.agentId \`${String(agentId)}\` 不是注册表里的 Agent，也不是 custom: 开头的自定义 Agent。`,
    );
  }
  const permissionMode = entry.permissionMode ?? null;
  if (
    permissionMode !== null &&
    (typeof permissionMode !== "string" ||
      !PERMISSION_MODES.includes(permissionMode))
  ) {
    throw invalidDraft(
      `${where}.permissionMode 只能是 ${PERMISSION_MODES.join(" / ")}。`,
    );
  }
  const title = text(entry.title, `${where}.title`, 160, { optional: true });
  const model = text(entry.model, `${where}.model`, WORKFLOW_LIMITS.model, {
    optional: true,
  });
  const worktree = text(entry.worktree, `${where}.worktree`, 200, {
    optional: true,
  });
  const tier = entry.tier ?? null;
  if (tier !== null && !(WORKFLOW_TIERS as readonly unknown[]).includes(tier)) {
    throw invalidDraft(`${where}.tier 只能是 ${WORKFLOW_TIERS.join(" / ")}。`);
  }
  return {
    id,
    agentId,
    title,
    permissionMode: permissionMode as string | null,
    model,
    worktree,
    ...(tier === null ? {} : { tier: tier as WorkflowTier }),
  };
}

function parseLink(raw: unknown, where: string): WorkflowLink {
  const entry = object(raw, where);
  const role = entry.role ?? "peer";
  if (role !== "peer" && role !== "supervises") {
    throw invalidDraft(`${where}.role 只能是 peer / supervises。`);
  }
  return {
    from: identifier(entry.from, `${where}.from`),
    to: identifier(entry.to, `${where}.to`),
    role,
  };
}

function parseStep(raw: unknown, where: string): WorkflowStep {
  const entry = object(raw, where);
  const id = identifier(entry.id, `${where}.id`);
  const after = ids(entry.after, `${where}.after`);
  switch (entry.kind) {
    case "prompt": {
      const expect = parseExpect(entry.expect, `${where}.expect`);
      return {
        id,
        kind: "prompt",
        role: identifier(entry.role, `${where}.role`),
        prompt: text(
          entry.prompt,
          `${where}.prompt`,
          WORKFLOW_LIMITS.prompt,
        ) as string,
        after,
        ...(expect === undefined ? {} : { expect }),
      };
    }
    case "collect": {
      const from = ids(entry.from, `${where}.from`);
      if (from.length === 0) throw invalidDraft(`${where}.from 至少要一项。`);
      const verify =
        entry.verify === undefined || entry.verify === null
          ? undefined
          : parseVerify(entry.verify, `${where}.verify`);
      let maxRetries: number | undefined;
      if (entry.maxRetries !== undefined && entry.maxRetries !== null) {
        if (verify === undefined) {
          throw invalidDraft(`${where}.maxRetries 只能和 verify 一起给。`);
        }
        const value = entry.maxRetries;
        if (
          typeof value !== "number" ||
          !Number.isInteger(value) ||
          value < 0 ||
          value > WORKFLOW_LIMITS.maxRetries
        ) {
          throw invalidDraft(
            `${where}.maxRetries 是 0 到 ${WORKFLOW_LIMITS.maxRetries} 的整数。`,
          );
        }
        maxRetries = value;
      }
      const integrate = parseIntegrate(entry.integrate, `${where}.integrate`);
      return {
        id,
        kind: "collect",
        role: identifier(entry.role, `${where}.role`),
        from,
        prompt: text(
          entry.prompt,
          `${where}.prompt`,
          WORKFLOW_LIMITS.prompt,
        ) as string,
        after,
        ...(verify === undefined ? {} : { verify }),
        ...(maxRetries === undefined ? {} : { maxRetries }),
        ...(integrate === undefined ? {} : { integrate }),
      };
    }
    case "gate":
      return {
        id,
        kind: "gate",
        label: text(entry.label, `${where}.label`, 160) as string,
        after,
      };
    default:
      throw invalidDraft(`${where}.kind 只能是 prompt / collect / gate。`);
  }
}

// eslint-disable-next-line no-control-regex -- 有意匹配控制字符以拒绝它们
const CONTROL = /[\u0000-\u001f\u007f]/;

/** `expect.files` 的一条：工作区内的相对路径，不含 `..` 与控制字符。 */
function expectFile(raw: unknown, where: string): string {
  if (typeof raw !== "string") throw invalidDraft(`${where} 必须是字符串。`);
  const value = raw.trim().replace(/\\/g, "/");
  if (
    value === "" ||
    [...value].length > WORKFLOW_LIMITS.expectFile ||
    CONTROL.test(value) ||
    value.startsWith("/") ||
    /^[A-Za-z]:/.test(value) ||
    value.split("/").includes("..")
  ) {
    throw invalidDraft(
      `${where} 是工作区内的相对路径（不含 ..，不是绝对路径，最多 ${WORKFLOW_LIMITS.expectFile} 字）。`,
    );
  }
  return value;
}

/** `expect`：没写 → `undefined`；`null` 原样保留（关掉缺省）；三项全空拒绝。 */
function parseExpect(
  raw: unknown,
  where: string,
): StepExpect | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  const entry = object(raw, where);
  for (const key of ["commit", "note"] as const) {
    const value = entry[key];
    if (value !== undefined && value !== null && typeof value !== "boolean") {
      throw invalidDraft(`${where}.${key} 必须是布尔值。`);
    }
  }
  const files =
    entry.files === undefined || entry.files === null
      ? []
      : array(entry.files, `${where}.files`, WORKFLOW_LIMITS.expectFiles).map(
          (file, index) => expectFile(file, `${where}.files[${index}]`),
        );
  const unique = [...new Set(files)];
  const commit = entry.commit === true;
  const note = entry.note === true;
  if (!commit && !note && unique.length === 0) {
    throw invalidDraft(
      `${where} 三项（commit / files / note）都是空的；要关掉就写 null。`,
    );
  }
  return {
    ...(commit ? { commit: true } : {}),
    ...(unique.length === 0 ? {} : { files: unique }),
    ...(note ? { note: true } : {}),
  };
}

/** 集成分支名：不含空白、控制字符、`..`、`~^:?*[\`，不以 `/` `-` 开头。 */
function integrateInto(raw: unknown, where: string): string {
  if (typeof raw !== "string" || raw === "") {
    throw invalidDraft(`${where} 必须是非空字符串。`);
  }
  if (
    [...raw].length > WORKFLOW_LIMITS.integrateInto ||
    /\s/.test(raw) ||
    CONTROL.test(raw) ||
    raw.includes("..") ||
    /[~^:?*[\\]/.test(raw) ||
    raw.startsWith("/") ||
    raw.startsWith("-") ||
    raw.endsWith("/") ||
    raw.endsWith(".lock")
  ) {
    throw invalidDraft(`${where} 不是合法的分支名。`);
  }
  return raw;
}

function parseIntegrate(
  raw: unknown,
  where: string,
): CollectIntegrate | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  const entry = object(raw, where);
  const check = entry.check;
  if (check !== undefined && check !== null && typeof check !== "boolean") {
    throw invalidDraft(`${where}.check 必须是布尔值。`);
  }
  const into =
    entry.into === undefined || entry.into === null
      ? undefined
      : integrateInto(entry.into, `${where}.into`);
  return {
    ...(into === undefined ? {} : { into }),
    ...(check === true ? { check: true } : {}),
  };
}

/** 带 `integrate` 的模板级校验：被汇合的角色各有独占的 worktree，分支名一致。 */
function checkIntegrate(draft: WorkflowDraft): void {
  const collects = draft.steps.flatMap((step, index) =>
    step.kind === "collect" && step.integrate != null ? [{ step, index }] : [],
  );
  if (collects.length === 0) return;
  const intos = new Set(collects.map(({ step }) => step.integrate?.into ?? ""));
  if (intos.size > 1) {
    throw invalidDraft(
      "同一份模板里所有 integrate.into 必须相同（一次运行只有一条集成分支）。",
    );
  }
  const roleOf = new Map(draft.roles.map((role) => [role.id, role]));
  const shared = new Map<string, string[]>();
  for (const role of draft.roles) {
    if (role.worktree == null || role.worktree === WORKFLOW_WORKTREE_AUTO) {
      continue;
    }
    shared.set(role.worktree, [...(shared.get(role.worktree) ?? []), role.id]);
  }
  for (const { step, index } of collects) {
    const where = `steps[${index}]`;
    // 显式要求提交、角色却没有独占检出的：先于「至少一个」报，带上改法。
    for (const id of step.from) {
      const source = draft.steps.find((entry) => entry.id === id);
      if (source?.kind !== "prompt" || source.expect?.commit !== true) continue;
      const role = roleOf.get(source.role);
      if (role?.worktree == null) {
        throw invalidDraft(
          `${where} 汇合的步骤 \`${id}\` 要求提交，但角色 \`${source.role}\` 没有写 worktree；写 "worktree": "auto" 让它有自己的检出。`,
        );
      }
    }
    const merged = integratedSteps(draft, step);
    if (merged.length === 0) {
      throw invalidDraft(
        `${where}.integrate 的 from 里至少要有一个要求提交（expect.commit）的 prompt 步骤，且它的角色要有自己的检出（"worktree": "auto"）。`,
      );
    }
    const seen = new Set<string>();
    for (const source of merged) {
      const role = roleOf.get(source.role) as WorkflowDraft["roles"][number];
      if (seen.has(role.id)) {
        throw invalidDraft(
          `${where} 汇合的步骤里角色 \`${role.id}\` 出现了不止一次；一个角色在一次汇合里只能有一个步骤。`,
        );
      }
      seen.add(role.id);
      if (role.permissionMode === "plan") {
        throw invalidDraft(
          `${where} 汇合的角色 \`${role.id}\` 是只读（plan），没有东西可合。`,
        );
      }
      if (role.worktree == null) {
        throw invalidDraft(
          `${where} 汇合的角色 \`${role.id}\` 没有写 worktree；写 "worktree": "auto" 让它有自己的检出。`,
        );
      }
      const holders = shared.get(role.worktree) ?? [];
      if (role.worktree !== WORKFLOW_WORKTREE_AUTO && holders.length > 1) {
        throw invalidDraft(
          `${where} 汇合的角色 \`${role.id}\` 的 worktree \`${role.worktree}\` 还被 ${holders.filter((id) => id !== role.id).join("、")} 用着；每个被汇合的角色要独占一条。`,
        );
      }
    }
  }
}

function parseSource(raw: unknown): WorkflowSource {
  const entry = object(raw, "source");
  const nodeIds =
    entry.nodeIds === undefined || entry.nodeIds === null
      ? null
      : array(entry.nodeIds, "source.nodeIds", 64).map((value) => {
          if (typeof value !== "string") {
            throw invalidDraft("source.nodeIds 必须是字符串数组。");
          }
          return value;
        });
  return {
    boardId: text(entry.boardId, "source.boardId", 200, { optional: true }),
    nodeIds,
    proposedBy: text(entry.proposedBy, "source.proposedBy", 64, {
      optional: true,
    }),
    sessionId: text(entry.sessionId, "source.sessionId", 200, {
      optional: true,
    }),
  };
}

/** `after` 的环：找到一条就回它（从环上的第一个回到它自己），没有回 `undefined`。 */
export function findCycle(
  steps: readonly { readonly id: string; readonly after: readonly string[] }[],
): string[] | undefined {
  const edges = new Map(steps.map((step) => [step.id, step.after]));
  const state = new Map<string, 1 | 2>();
  const path: string[] = [];
  const visit = (id: string): string[] | undefined => {
    const mark = state.get(id);
    if (mark === 2) return undefined;
    if (mark === 1) return [...path.slice(path.indexOf(id)), id];
    state.set(id, 1);
    path.push(id);
    for (const next of edges.get(id) ?? []) {
      if (!edges.has(next)) continue;
      const found = visit(next);
      if (found !== undefined) return found;
    }
    path.pop();
    state.set(id, 2);
    return undefined;
  };
  for (const step of steps) {
    const found = visit(step.id);
    if (found !== undefined) return found;
  }
  return undefined;
}

/* --------------------------------- 参数 ----------------------------------- */

/**
 * 起跑时给的参数，按草案的声明补缺省、拒未知、拒缺。值一律是字符串。
 */
export function resolveParams(
  draft: WorkflowDraft,
  given: unknown,
): Record<string, string> {
  const supplied = given === undefined || given === null ? {} : (given as Json);
  if (typeof supplied !== "object" || Array.isArray(supplied)) {
    throw new DomainError(400, "bad_request", "params 必须是一个对象。");
  }
  const declared = new Map(draft.params.map((param) => [param.name, param]));
  for (const name of Object.keys(supplied)) {
    if (!declared.has(name)) {
      throw new DomainError(400, "bad_request", `模板没有参数 \`${name}\`。`);
    }
  }
  const resolved: Record<string, string> = {};
  for (const param of draft.params) {
    const value = supplied[param.name] ?? param.default ?? undefined;
    if (value === undefined || value === null || value === "") {
      throw new DomainError(
        400,
        "missing_param",
        `参数 \`${param.name}\` 没有给值。`,
      );
    }
    if (typeof value !== "string") {
      throw new DomainError(
        400,
        "bad_request",
        `参数 \`${param.name}\` 必须是字符串。`,
      );
    }
    if ([...value].length > WORKFLOW_LIMITS.paramValue) {
      throw new DomainError(
        400,
        "bad_request",
        `参数 \`${param.name}\` 最长 ${WORKFLOW_LIMITS.paramValue} 个字符。`,
      );
    }
    resolved[param.name] = value;
  }
  return resolved;
}

/** `{{name}}` 换成参数值；没声明的名字原样留着（那是提示词里的字面量）。 */
export function renderPrompt(
  prompt: string,
  params: Readonly<Record<string, string>>,
): string {
  return prompt.replace(
    /\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g,
    (whole, name: string) => params[name] ?? whole,
  );
}

/** 每一步代入之后都不超长（按码点计）；超了在起跑前就拒绝，而不是跑到一半才发现。 */
export function checkRendered(
  draft: WorkflowDraft,
  params: Readonly<Record<string, string>>,
): void {
  const owns = draft.contract?.owns ?? {};
  const shared = (draft.contract?.text ?? "") !== "";
  for (const step of draft.steps) {
    if (step.kind === "gate") continue;
    const rendered = renderPrompt(step.prompt, params);
    // `collect` 与「有约定」的 prompt 步骤，正文末尾会多一句固定短语
    // （`contract.ts::stepSuffix`）；约定与验证说明在收件箱里，不计入。
    const reserved =
      step.kind === "collect" || shared || (owns[step.role]?.length ?? 0) > 0;
    const reserve = reserved ? STEP_NOTE_RESERVE : 0;
    if ([...rendered].length + reserve > WORKFLOW_LIMITS.prompt) {
      throw new DomainError(
        400,
        "prompt_too_long",
        `步骤 \`${step.id}\` 代入参数之后超过 ${WORKFLOW_LIMITS.prompt} 个字符。`,
      );
    }
  }
}
