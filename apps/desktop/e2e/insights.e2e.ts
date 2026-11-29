// The Insights flows: a rail tool's tooltip and the Usage tab, against the sample engine's 90 days of
// usage (apps/engine/src/sample/usage.ts), plus the page on a real engine with no history. Each
// sample step saves a screenshot, at 1440 and at 1040 pixels wide.
import { expect } from "vitest";
import { flow } from "./harness.js";

flow("shows plan usage in a tool's tooltip, then the Usage tab: forecast, limits, what uses each limit, retries and models", async ({ page, screenshot, resize }) => {
  const [insights, codex] = [page.locator(".rail-tool").first(), page.locator(".rail-tool").nth(1)];
  // Claude Code is near its weekly limit in the sample: its ring is red with a "!", and its tooltip has the windows.
  await insights.waitFor();
  await insights.hover();
  const tip = page.locator(".tool-tip");
  await tip.waitFor({ state: "visible" });
  const meters = (parent: typeof tip) => parent.locator('[role="meter"]').evaluateAll((all) => all.map((meter) => `${meter.getAttribute("aria-label")} ${meter.getAttribute("aria-valuetext")}`));
  await expect.poll(() => meters(tip), { message: "Claude Code's meters" }).toEqual(["Session window 36%, ok", "Weekly window 82%, near limit", "Fable weekly window 47%, ok"]);
  expect(await tip.innerText(), "no list of today's items any more").not.toMatch(/Tokens today/i);
  await page.mouse.move(700, 400);
  await tip.waitFor({ state: "detached" });
  await codex.hover();
  await tip.waitFor({ state: "visible" });
  await expect.poll(() => meters(tip), { message: "Codex CLI's meters" }).toEqual(["Weekly window 41%, ok"]);
  await insights.hover();
  await expect.poll(() => tip.locator(".it-head").innerText(), { message: "back on Claude Code" }).toBe("Claude Code");
  // The pointer rests on the icon: the tooltip stays shown, with no flicker, while the data refreshes.
  const shown: boolean[] = [];
  for (let i = 0; i < 20; i++) {
    shown.push(await tip.isVisible());
    await page.waitForTimeout(50);
  }
  expect(shown.every(Boolean)).toBe(true);
  await screenshot("6-insights-tooltip");

  await resize(1440, 2600);
  // The Insights icon opens the page as it was left; a tool icon would also scroll to that tool's list.
  const open = page.locator('nav.rail button[aria-label="Insights"]');
  await open.click();
  await page.locator(".main-header h1", { hasText: "Insights" }).waitFor();
  // The sentence: the weekly limit runs out before it resets.
  await expect.poll(() => page.locator(".ins-forecast-line").innerText(), { message: "the first sentence" }).toMatch(/^!\s*At this pace your Claude Code weekly limit runs out \w{3} ~\d\d:\d\d$/);
  await expect.poll(() => page.locator('.ins-limits [role="meter"]').count(), { message: "a meter per window" }).toBe(4);
  await expect.poll(() => page.locator('.ins-limits [role="meter"]').evaluateAll((meters) => meters.map((meter) => meter.getAttribute("aria-valuetext")))).toContain("82%, near limit");
  await expect.poll(() => page.locator(".ins-list-head").first().innerText(), { message: "Tokama, outside Tokama and what is left" }).toMatch(/Claude Code[\s\S]*Tokama\s*~\d+%[\s\S]*Outside Tokama\s*~\d+%[\s\S]*Left\s*\d+%/);
  // The usage tree: every workflow closed at first, an icon in its tag colour before its name; a plan user sees shares of a limit, never dollars.
  const tree = page.locator('.ins-list [role="treegrid"]').first();
  await expect.poll(() => tree.locator('[role="row"][aria-level="1"]').count(), { message: "the tree's top rows" }).toBeGreaterThan(2);
  expect(await tree.locator('[aria-expanded="true"]').count(), "every workflow starts closed").toBe(0);
  const workflow = tree.locator('[role="row"][aria-level="1"]', { hasText: "Plan and build" });
  await expect.poll(() => workflow.locator(".ins-wf > svg").count(), { message: "an icon before the workflow's name" }).toBe(1);
  expect(await workflow.locator(".ins-wf > svg").getAttribute("data-tag"), "the tag colour").not.toBeNull();
  expect(await workflow.locator(".ins-wf").innerText()).toBe("Plan and build");
  expect(await page.locator(".ins-body").innerText()).not.toMatch(/\$\d/);
  await expect.poll(() => page.locator(".ins-sentence").first().innerText(), { message: "what retries took" }).toMatch(/^Retries took about \d+(\.\d)?% of the Claude Code weekly limit/);
  await expect.poll(() => page.locator(".ins-models").innerText(), { message: "the model table" }).toMatch(/Plan and build\s*· Build[\s\S]*sonnet 5\.5[\s\S]*opus 5\.5/);
  expect(await page.locator(".ins-models .ins-wf > svg").count(), "an icon before each workflow's name").toBeGreaterThan(0);
  await page.mouse.move(0, 0);
  await screenshot("7-insights-usage-1440");

  // A click opens a workflow to its steps, with their agent and model, and the keyboard walks the rows: down to a step, right to open it and right again to its first item.
  await workflow.click();
  await expect.poll(() => tree.locator('[role="row"][aria-level="2"]').count(), { message: "the workflow's steps" }).toBeGreaterThan(1);
  await expect.poll(() => tree.innerText()).toMatch(/Plan[\s\S]*Architect[\s\S]*opus 5\.5[\s\S]*Build[\s\S]*sonnet 5\.5/);
  await page.keyboard.press("ArrowDown");
  const focusedRow = () => page.evaluate(() => document.activeElement?.closest("[data-tree-key]")?.getAttribute("aria-level") ?? "none");
  await expect.poll(focusedRow, { message: "focus on the first step" }).toBe("2");
  await page.keyboard.press("ArrowRight");
  await expect.poll(() => tree.locator('[role="row"][aria-level="3"]').count(), { message: "the step's items" }).toBeGreaterThan(0);
  await page.mouse.move(0, 0);
  await screenshot("10-insights-usage-tree-open");
  await page.keyboard.press("ArrowRight");
  await expect.poll(focusedRow, { message: "focus on the first item" }).toBe("3");
  // Keyboard focus on an item shows its whole title in the shared tooltip.
  const itemTitle = (await tree.locator('[role="row"][aria-level="3"]:focus .ins-rank-name').innerText()).trim();
  await expect.poll(() => page.locator('[role="tooltip"].ins-title-tip').innerText(), { message: "the item's whole title" }).toBe(itemTitle);
  // Enter on an item opens it in its drawer.
  await page.keyboard.press("Enter");
  await page.locator(".drawer, .expanded").first().waitFor();
  await open.click();
  await page.locator(".main-header h1", { hasText: "Insights" }).waitFor();

  // The Item view: the workflow with its icon, each agent once as an icon in its ring and a name, the AI tool once per row, no "≈ $" for a plan user.
  await page.getByRole("radio", { name: "Item" }).click();
  await expect.poll(() => page.locator(".ins-rank-agents .ag-ring").count()).toBeGreaterThan(0);
  await expect.poll(() => page.locator('.ins-rank[data-group="item"] .ins-wf > svg').count(), { message: "an icon before each workflow's name" }).toBeGreaterThan(0);
  // One row per item, no Model column, one list per AI tool.
  expect(await page.locator(".ins-rank .ins-model").count()).toBe(0);
  expect(await page.locator(".ins-list").count()).toBeGreaterThan(1);
  expect(await page.locator(".ins-list").first().innerText()).not.toMatch(/≈|\$/);
  await page.mouse.move(0, 0);
  await screenshot("9-insights-usage-item-view");
  await page.getByRole("radio", { name: "Workflow" }).click();
  await page.getByRole("radio", { name: /Last week/ }).click();
  await expect.poll(() => page.locator("#ins-use-title + .muted").innerText()).toMatch(/^last week/);
  await page.getByRole("radio", { name: /This week/ }).click();
  await expect.poll(() => page.locator("#ins-use-title + .muted").innerText()).toMatch(/^this week/);

  // The AI tool filter: one tool's sentence, limits and rows; a tool without limits counts tokens.
  await page.getByRole("radio", { name: "Codex CLI" }).click();
  await expect.poll(() => page.locator(".ins-forecast-line").innerText()).toMatch(/Codex CLI/);
  await expect.poll(() => page.locator('.ins-limits [role="meter"]').count()).toBe(1);
  await page.getByRole("radio", { name: "Ollama" }).click();
  await expect.poll(() => page.locator(".ins-forecast-note").innerText()).toMatch(/Local models have no plan limits/);
  await page.getByRole("radio", { name: "All" }).click();

  await resize(1040, 2800);
  await page.mouse.move(0, 0);
  await screenshot("8-insights-usage-1040");
});

flow(
  "opens Insights on a real engine with no history: the page says what is missing and shows nothing it cannot know",
  async ({ page }) => {
    // A tool's icon when this machine has one, else the plain Insights icon.
    await page.locator('.rail-tool, .rail button[aria-label="Insights"]').first().click();
    await page.locator(".main-header h1", { hasText: "Insights" }).waitFor();
    // Nothing ran this week, and no limit was read: no forecast and no invented number.
    await page.locator(".ins-empty").waitFor();
    await expect.poll(() => page.locator(".ins-empty").innerText()).toContain("No Tokama runs this week.");
    await expect.poll(() => page.locator(".ins-forecast-line").count()).toBe(0);
    await expect.poll(() => page.locator(".ins-sentence, .ins-models").count()).toBe(0);
    expect(await page.locator(".ins-body").innerText()).not.toMatch(/\$\d|~\d/);
  },
  "real",
);
