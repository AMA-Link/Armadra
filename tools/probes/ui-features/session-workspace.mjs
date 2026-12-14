// 场景 9：会话页新建会话可选工作空间，并显示会话所属工作空间（Armadra#1198）。
//
// 两个工作空间（项目目录各一个）：在 A 的会话页里新建会话时把工作空间选成 B，
// 会话落在 B（B 的会话板上有它），页面切到 B、会话页保持打开并选中新会话；
// 列表顶部的工作空间选择器能回到 A；会话详情头部写着所属工作空间名。
import { mkdirSync } from "node:fs";
import { join } from "node:path";

import {
  SESSION_MODE_OFF_REASON,
  sessionModeEnabled,
} from "../session-mode.mjs";
import { sleep } from "./harness.mjs";

const buttonByLabel = (label) =>
  `return document.querySelector("button[aria-label='${label}']");`;
const comboboxByLabel = (scope, label) =>
  `return document.querySelector(${JSON.stringify(`${scope} [role=combobox][aria-label='${label}']`)});`;
const option = (text) =>
  `return [...document.querySelectorAll("[role=option]")].find((o) => o.textContent.trim() === ${JSON.stringify(text)});`;

async function pick(page, scope, label, text) {
  await page.clickOn(comboboxByLabel(scope, label), `选择器「${label}」`);
  await page.clickOn(option(text), `选项「${text}」`);
  await sleep(200);
}

export default async function sessionWorkspace({
  stack,
  output,
  report,
  scenario,
}) {
  const run = scenario(report, "会话页选择工作空间（#1198）", output);
  // 会话页不可达（会话模式总开关关着，Armadra#1208）：整场景记 skipped 并写原因。
  if (!sessionModeEnabled()) {
    run.entry.status = "skipped";
    run.entry.reason = SESSION_MODE_OFF_REASON;
    console.log(`  skip  ${SESSION_MODE_OFF_REASON}`);
    return;
  }
  const dirA = join(stack.scratch, "session-ws-alpha");
  const dirB = join(stack.scratch, "session-ws-beta");
  mkdirSync(dirA, { recursive: true });
  mkdirSync(dirB, { recursive: true });
  const a = await stack.workspace("alpha", dirA);
  const b = await stack.workspace("beta", dirB);

  const page = await stack.browser.page(await stack.browser.context());
  await page.viewport(1440, 900);
  await page.goto(stack.boardUrl(a.workspace.id, a.board.id));
  await page.settle();
  await page.clickOn(buttonByLabel("会话"), "工具簇「会话」");
  await page.until(
    `return document.querySelector('[data-slot="session-page"]') ? true : null;`,
    "会话页",
  );
  await run.shot(page, "session-workspace-1-page");

  await page.clickOn(
    `return [...document.querySelectorAll("button")].find((x) => x.textContent.trim() === "新建会话");`,
    "新建会话",
  );
  await page.until(
    `return document.querySelector('[role="dialog"]') ? true : null;`,
    "新建会话对话框",
  );
  await sleep(300);
  await run.shot(page, "session-workspace-2-dialog");
  const hasPicker = await page.evaluate(
    `return !!document.querySelector('[role="dialog"] [role=combobox][aria-label="工作空间"]');`,
  );
  run.check(hasPicker, "对话框里有工作空间选择");
  await pick(page, '[role="dialog"]', "工作空间", "beta");
  await run.shot(page, "session-workspace-3-picked");
  await page.clickOn(
    `return [...document.querySelectorAll('[role="dialog"] button')].find((x) => x.textContent.trim() === "创建");`,
    "创建",
  );

  await page.until(
    `return location.href.includes(${JSON.stringify(b.workspace.id)}) || document.querySelector('[data-slot="session-workspace"]')?.textContent === "beta" ? true : null;`,
    "切到 beta",
    { timeout: 30_000 },
  );
  await page.until(
    `return document.querySelector('[data-slot="session-pane"]') ? true : null;`,
    "新会话在 beta 里选中",
    { timeout: 30_000 },
  );
  const header = await page.evaluate(
    `return document.querySelector('[data-slot="session-workspace"]')?.textContent ?? null;`,
  );
  run.check(header === "beta", "详情头部写着所属工作空间", header);
  const rowsInBeta = await page.evaluate(
    `return document.querySelectorAll('[data-slot="session-list"] [data-node-id]').length;`,
  );
  run.check(rowsInBeta === 1, "beta 的列表里就是新会话这一条", rowsInBeta);
  await run.shot(page, "session-workspace-4-switched");

  await pick(page, '[data-slot="session-list"]', "工作空间", "alpha");
  await page.until(
    `return document.querySelector('[data-slot="session-list"] [role=combobox][aria-label="工作空间"]')?.textContent.includes("alpha") ? true : null;`,
    "列表选择器回到 alpha",
  );
  const rowsInAlpha = await page.evaluate(
    `return document.querySelectorAll('[data-slot="session-list"] [data-node-id]').length;`,
  );
  run.check(
    rowsInAlpha === 0,
    "alpha 里没有这条会话（没落在原来的工作空间）",
    rowsInAlpha,
  );
  const stillOpen = await page.evaluate(
    `return !!document.querySelector('[data-slot="session-page"]');`,
  );
  run.check(stillOpen, "用列表顶部的选择器换项目，会话页保持打开");
  await run.shot(page, "session-workspace-5-back");
  run.consoleClean(page);
  run.entry.status = "passed";
}
