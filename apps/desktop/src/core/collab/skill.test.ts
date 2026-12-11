import { afterEach, describe, expect, it } from "vitest";
import {
  BROWSER_NOTES_ZH,
  BROWSER_VERB_SPECS,
  VERBS as BROWSER_VERBS,
} from "../browser/args";
import {
  SKILLS_REVISION,
  registerSkillContent,
  skillContent,
} from "../hook/install/skills";
import {
  canvasInstructions,
  canvasRules,
  collaborationSkill,
  developerInstructions,
  installCollaborationSkill,
  SKILL_TOPICS,
  mcpInstructions,
  skillBody,
  skillReference,
  skillReferences,
} from "./skill";
import { VERBS } from "./control/index";

/**
 * The texts the canvas injection hands a CLI.
 *
 * What is asserted is what the model depends on: the rules are there, early,
 * in every text; the verbs they name exist; and the browser verb list is the
 * browser domain's own list, not a copy that drifts.
 */

let release: (() => void) | undefined;

afterEach(() => {
  release?.();
  release = undefined;
});

describe("the collaboration skill", () => {
  it("carries a revision the integration can read back", () => {
    const body = skillBody();
    expect(body).toContain(
      `<!-- armadra:skill-revision ${SKILLS_REVISION} -->`,
    );
    // The three things an agent cannot discover on its own.
    expect(body).toContain("armadra-hook context list");
    expect(body).toContain("armadra-hook canvas post");
    expect(body).toContain("ARMADRA_HOOK_BIN");
  });

  /**
   * The sentence is only true now that the skill is injected per launch — and
   * the rules come right after it, before any section a model might skim past.
   */
  it("opens with the node sentence and the canvas rules", () => {
    const body = skillBody();
    const node = body.indexOf("本终端跑在 Armadra 画布的一个节点里");
    const rules = body.indexOf("## 画布规则");
    const firstSection = body.indexOf("## 派发与共享上下文");
    expect(node).toBeGreaterThan(0);
    expect(rules).toBeGreaterThan(node);
    expect(rules).toBeLessThan(firstSection);
  });

  it("states the three rules in so many words", () => {
    const rules = canvasRules();
    expect(rules).toContain("画布上的一个节点");
    expect(rules).toContain("armadra-hook canvas open-agent");
    expect(rules).toContain("armadra-hook canvas team");
    expect(rules).toContain("子代理");
    expect(rules).toContain("armadra-hook browser <动词>");
    expect(rules).toContain("armadra-hook canvas open-browser --url");
    expect(rules).toContain("computer-use");
  });

  /** One source: a verb the browser domain adds shows up here by itself. */
  it("lists every browser verb the browser domain dispatches", () => {
    const rules = canvasRules();
    for (const verb of BROWSER_VERBS) {
      expect(rules, verb).toContain(`\`${verb}\``);
    }
    const examples = [...rules.matchAll(/armadra-hook browser ([a-z-]+)/g)].map(
      (match) => match[1] as string,
    );
    expect(examples.length).toBeGreaterThan(1);
    for (const verb of examples) expect(BROWSER_VERBS).toContain(verb);
  });

  /**
   * 技能里的浏览器用法表从动词清单生成：加了动词或参数，技能跟着变，不会出现
   * `--help` 那种和实现对不上的说明。
   */
  it("documents every browser verb with its flags and the notes", () => {
    const body = skillReference("browser");
    for (const spec of BROWSER_VERB_SPECS) {
      expect(body, spec.name).toContain(`| \`${spec.name}`);
      expect(body, spec.name).toContain(spec.helpZh);
    }
    for (const note of BROWSER_NOTES_ZH) expect(body).toContain(note);
    expect(body).not.toContain("--mode elements");
  });

  it("puts the rules and the skill path into both instruction forms", () => {
    const path = "/data/integration/codex/skills/armadra/SKILL.md";
    for (const text of [
      canvasInstructions(path),
      developerInstructions(path),
    ]) {
      expect(text).toContain(canvasRules());
      expect(text).toContain(path);
    }
  });

  /**
   * Codex's text outlives the canvas in its session record: the first line
   * names the revision, and the rules are conditional on a canvas node.
   */
  it("marks Codex's instructions with the revision and the node condition", () => {
    const text = developerInstructions("/x/SKILL.md");
    const [first, zh, en] = text.split("\n");
    expect(first).toBe(`[Armadra canvas rules r${SKILLS_REVISION}]`);
    expect(SKILLS_REVISION).toBe(41);
    expect(zh).toContain("ARMADRA_NODE_ID");
    expect(en).toContain("only when ARMADRA_NODE_ID is set");
    expect(text.indexOf(canvasRules())).toBeGreaterThan(first?.length ?? 0);
  });

  /**
   * 技能是写进数据目录的一份静态文件，所有会话共用：点名某一家会把用户关掉的
   * 也告诉模型。所以示例用 `<agent>`，名单让模型自己问 `canvas help`（契约 §97）。
   */
  it("does not name a concrete agent in the dispatch examples", () => {
    const dispatch = skillBody()
      .split("\n")
      .filter((line) => /^armadra-hook canvas (open-agent|team)\b/.test(line));
    expect(dispatch.length).toBeGreaterThan(0);
    for (const line of dispatch) {
      expect(line).not.toMatch(/\b(claude|codex|opencode|copilot|omp)\b/);
      expect(line).toContain("<agent>");
    }
    expect(skillBody()).toContain("AGENT_DISABLED");
  });

  it("lists the dispatchable agents in the MCP instructions only when given them", () => {
    expect(mcpInstructions()).not.toContain("现在可以派发的 Agent");
    const text = mcpInstructions(["claude", "custom:review"]);
    expect(text).toContain("`claude`");
    expect(text).toContain("`custom:review`");
    expect(text).not.toContain("codex");
    expect(text).toContain("现在可以派发的 Agent");
    expect(text).toContain("AGENT_DISABLED");
    // 空名单等于没问到：不写一行空话。
    expect(mcpInstructions([])).toBe(mcpInstructions());
  });

  it("registers itself as the content the injection writes", () => {
    registerSkillContent(undefined);
    expect(skillContent()).toBeUndefined();
    release = installCollaborationSkill();
    expect(skillContent()).toBe(collaborationSkill);
    expect(collaborationSkill.skill()).toBe(skillBody());
  });

  it("tells members when to report, with the question slot and handback", () => {
    const body = skillReference("worker");
    for (const text of [
      "canvas report --state ready",
      "--human-action",
      "--clear-action",
      "canvas handback --item",
      "canvas items",
    ]) {
      expect(body).toContain(text);
    }
  });

  it("tells a coordinator to read events and acknowledge each handled one", () => {
    const body = skillReference("coordinator");
    for (const text of ["canvas events", "canvas ack --event", "followup"]) {
      expect(body).toContain(text);
    }
  });

  it("teaches a worker to ask and a supervisor to reply or relay to a person", async () => {
    const body = skillReference("worker");
    for (const text of [
      "canvas ask --question",
      "canvas reply --ask",
      "原样",
      "verbatim",
    ]) {
      expect(body).toContain(text);
    }
    const { mcpInstructions } = await import("./skill");
    expect(mcpInstructions()).toContain("canvas_ask");
    expect(mcpInstructions()).toContain("canvas_reply");
  });

  it("names only verbs the control dispatcher answers, references included", () => {
    const body = [
      skillBody(),
      ...SKILL_TOPICS.map((topic) => skillReference(topic)),
    ].join("\n");
    const named = [...body.matchAll(/armadra-hook canvas ([a-z-]+)/g)].map(
      (match) => match[1] as string,
    );
    expect(named.length).toBeGreaterThan(4);
    expect(named).toContain("open-browser");
    for (const verb of new Set(named)) {
      expect(VERBS as readonly string[]).toContain(verb);
    }
  });
  /** Issue #1095: the main file is the common part; the rest is on demand. */
  it("keeps the reference sections out of the main file", () => {
    const body = skillBody();
    for (const heading of [
      "## 你的名字",
      "## 画布里的浏览器",
      "## 工作项与报告",
      "## 提问与回答",
      "## 成员怎么结束的",
      "## 协调者的事件",
      "## 长文本与特殊字符",
    ]) {
      expect(body, heading).not.toContain(heading);
    }
    for (const kept of [
      "## 画布规则",
      "## 派发与共享上下文",
      "## 读相连节点",
      "## 信箱",
      "## 改画布",
      "## 请对方现在就做一件事",
      "## 注意",
    ]) {
      expect(body, kept).toContain(kept);
    }
  });

  it("lists every reference with its path and the help fallback", () => {
    const body = skillBody();
    const section = body.slice(body.indexOf("## 参考 / References"));
    for (const topic of SKILL_TOPICS) {
      expect(section).toContain(`references/${topic}.md`);
      expect(section).toContain(`armadra-hook canvas help --topic ${topic}`);
    }
  });

  it("stays under 62% of the single file it replaces", () => {
    // 18255 characters before the split (revision 27). The cap was 60% until
    // revision 39 added the `canvas agents` line and its reference entry.
    expect(skillBody().length).toBeLessThanOrEqual(18255 * 0.62);
  });

  it("writes one file per topic, equal to the help topic text", () => {
    const files = skillReferences();
    expect(Object.keys(files).sort()).toEqual(
      SKILL_TOPICS.map((topic) => `references/${topic}.md`).sort(),
    );
    for (const topic of SKILL_TOPICS) {
      expect(files[`references/${topic}.md`]).toBe(skillReference(topic));
    }
    expect(collaborationSkill.references()).toEqual(files);
  });

  it("points the instruction forms and the MCP text at the topics", () => {
    for (const text of [
      canvasInstructions("/x/SKILL.md"),
      developerInstructions("/x/SKILL.md"),
    ]) {
      expect(text).toContain("canvas help --topic");
    }
    for (const topic of SKILL_TOPICS) {
      expect(mcpInstructions()).toContain(topic);
    }
  });
});
