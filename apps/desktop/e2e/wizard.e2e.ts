// The question wizard of the full decision view, in the real app against the sample engine: it opens by itself with
// the view, one question per screen, keyboard first (1 to n, Enter, Esc), Later leaves "Answer N" on the bar, and the
// last screen starts what comes next with the answers. The sample plan "Reserve stock when an order is placed" has one
// choice the agent is unsure about (apps/engine/src/sample/data.ts).
import { expect } from "vitest";
import type { Page } from "playwright-core";
import { flow, later, noTooltip, pressEscape } from "./harness.js";

const PLAN = "Reserve stock when an order is placed";
const PLAN_ID = "item_1a2b3c4d-0012-4a1b-8c1d-000000000012";
const squash = (text: string) => text.replace(/\s+/g, " ").trim();

/** Opens the full view of the plan from its card on the Needs you page; the wizard opens by itself. */
async function openPlan(page: Page) {
  await page.getByRole("navigation", { name: "App" }).getByRole("button", { name: /^Needs you/ }).click();
  await page.locator(".nr-row", { hasText: PLAN }).locator(".nr-title").click();
  const full = page.locator(".expanded");
  await full.getByRole("heading", { name: PLAN, level: 1 }).waitFor();
  const wizard = full.locator(".wizard");
  await wizard.waitFor();
  await page.mouse.move(0, 0);
  await noTooltip(page);
  return { full, wizard };
}

const itemOf = (page: Page) =>
  page.evaluate(async (itemId) => {
    const reply = (await (globalThis as unknown as { tokama: { query(q: unknown): Promise<{ ok: boolean; data: { item: { state: string; notes?: { text: string; source: string }[]; steps: { detail?: string; changesNote?: string }[] } } }> } }).tokama.query({ type: "item", itemId })) as { data: { item: { state: string; notes?: { text: string; source: string }[]; steps: { detail?: string; changesNote?: string }[] } } };
    return reply.data.item;
  }, PLAN_ID);

flow("the wizard opens with the view: 2, a typed answer, Enter, Enter starts Build with the answer as a note", async ({ page, resize, screenshot }) => {
  await resize(1440, 900);
  const { full, wizard } = await openPlan(page);
  // No drawer step, and the bar and the tabs are not on the page: the wizard stands in for them.
  expect(await page.locator(".drawer").count()).toBe(0);
  expect(await full.locator(".ex-decision").count()).toBe(0);
  expect(await full.getByRole("tab").count()).toBe(0);
  expect(squash(await wizard.locator(".wz-count").innerText())).toBe("Question 1 of 1");
  expect(await wizard.locator(".wz-source").innerText()).toBe("Architect is unsure");
  expect(await wizard.locator(".wz-title").innerText()).toBe("Cancelled order");
  expect(await wizard.locator(".wz-fact").allTextContents()).toEqual(["Architect's pickrelease at once"]);
  // The agent's pick is selected, marked by a word and by the radio state; Something else is the second line.
  const options = wizard.getByRole("radio");
  expect((await options.evaluateAll((nodes) => nodes.map((node) => node.getAttribute("aria-checked"))))).toEqual(["true", "false"]);
  expect(squash(await options.first().innerText())).toBe("1 release at once Architect's pick");
  await screenshot("wizard-question");

  // 2 picks Something else and puts the cursor in its field; the digits are text from then on.
  await page.keyboard.press("2");
  await page.keyboard.type("release after 5 minutes, 12");
  expect(await wizard.getByRole("textbox", { name: "Something else" }).inputValue()).toBe("release after 5 minutes, 12");
  await page.keyboard.press("Enter");
  // The last screen: the answer, marked changed, the risks, and one filled button that says what it starts.
  expect(squash(await wizard.locator(".wz-count").innerText())).toBe("Your answers · 1");
  expect(squash(await wizard.locator(".wz-source").innerText())).toBe("1 changed");
  expect(squash(await wizard.locator(".wz-answer").innerText())).toBe("1 Cancelled order release after 5 minutes, 12 changed Change");
  expect(await wizard.locator(".risks-box-title").innerText()).toBe("By approving you accept · 2");
  expect(await wizard.locator(".btn-primary").allInnerTexts().then((texts) => texts.map(squash))).toEqual(["Build with these ↵"]);
  expect(squash(await wizard.locator(".wz-hint").first().innerText())).toBe("Orders builder gets the plan and these 1 answer. Nothing is planned again.");
  await screenshot("wizard-last-screen");

  await page.keyboard.press("Enter");
  await wizard.waitFor({ state: "detached" });
  // Build runs: the item no longer waits, and the engine kept the answer as a note.
  await expect.poll(async () => (await itemOf(page)).state, { message: "the item runs on" }).not.toBe("needs_you");
  const item = await itemOf(page);
  // The item already has a note from before (the first plan was sent back once); the answers are the newest.
  expect(item.notes?.at(-1)?.source).toBe("answer");
  expect(item.notes?.at(-1)?.text).toBe('My answers to the questions the plan left open. Build the plan with these answers:\n- Cancelled order: the plan picked "release at once". My answer: release after 5 minutes, 12');
  expect(item.steps.some((step) => step.changesNote !== undefined)).toBe(false);
});

flow("Later closes the wizard and leaves Answer N on the bar with the answers kept; Esc in a field only leaves the field", async ({ page, resize }) => {
  await resize(1440, 900);
  const { full, wizard } = await openPlan(page);
  // In the field Esc leaves the field; the wizard stays.
  await page.keyboard.press("2");
  await page.keyboard.type("keep it for a minute");
  await page.keyboard.press("Escape");
  expect(await wizard.isVisible()).toBe(true);
  expect(await page.evaluate(() => document.activeElement?.classList.contains("wizard"))).toBe(true);
  // The next Esc is Later: the view stays, the typed answer is kept, so no question is open and Approve carries it.
  await later(page);
  const bar = full.locator(".ex-decision");
  await bar.waitFor();
  expect(await bar.getByRole("button", { name: /^Answer/ }).count()).toBe(0);
  expect(await bar.locator(".needs-you-why").allInnerTexts()).toContain("1 answer you changed goes with Approve. Review answers");
  await bar.getByRole("button", { name: "Review answers" }).click();
  expect(squash(await wizard.locator(".wz-count").innerText())).toBe("Your answers · 1");
  expect(squash(await wizard.locator(".wz-answer").innerText())).toContain("keep it for a minute");

  // Esc once more is Later, and one more leaves the view: Esc belongs to the wizard only while it is open.
  await later(page);
  await pressEscape(page);
  await full.waitFor({ state: "detached" });
});

flow("Later with no answer leaves Answer 1 on the bar, still, with focus on it; Enter opens the wizard again", async ({ page, resize, screenshot }) => {
  await resize(1440, 900);
  const { full, wizard } = await openPlan(page);
  await later(page);
  const answer = full.locator(".ex-decision").getByRole("button", { name: /^Answer 1/ });
  expect(squash(await answer.innerText())).toBe("Answer 1 →");
  // No pulse: the wizard already showed the question.
  expect(await answer.getAttribute("data-ring")).toBeNull();
  expect(await page.evaluate(() => document.activeElement?.classList.contains("answer-btn"))).toBe(true);
  await screenshot("wizard-after-later");
  await page.keyboard.press("Enter");
  await wizard.waitFor();
  expect(squash(await wizard.locator(".wz-count").innerText())).toBe("Question 1 of 1");
});

flow("Approve after Later keeps the answers you gave: they go with it as a note", async ({ page, resize }) => {
  await resize(1440, 900);
  const { full, wizard } = await openPlan(page);
  await page.keyboard.press("2");
  await page.keyboard.type("release after 5 minutes");
  await page.keyboard.press("Enter");
  expect(squash(await wizard.locator(".wz-count").innerText())).toBe("Your answers · 1");
  await later(page);
  const bar = full.locator(".ex-decision");
  // The answer is given, so no question is open: Approve is the filled button and says where the answer goes.
  expect(await bar.getByRole("button", { name: /^Answer/ }).count()).toBe(0);
  expect(await bar.locator(".needs-you-why").allInnerTexts()).toContain("1 answer you changed goes with Approve. Review answers");
  await bar.getByRole("button", { name: "Approve and start Build" }).click();
  await expect.poll(async () => (await itemOf(page)).state, { message: "the item runs on" }).not.toBe("needs_you");
  expect((await itemOf(page)).notes?.at(-1)?.text).toContain("My answer: release after 5 minutes");
});

flow("Send back to Architect runs Plan again with the answers as a note; Change goes back to the question", async ({ page, resize }) => {
  await resize(1440, 900);
  const { wizard } = await openPlan(page);
  // Keep the pick with Skip, then change it from the last screen.
  await wizard.getByRole("button", { name: /^Skip · keep Architect's pick/ }).click();
  expect(squash(await wizard.locator(".wz-source").innerText())).toBe("1 kept as Architect picked");
  // Nothing changed: there is nothing to send back.
  expect(await wizard.getByRole("button", { name: "Send back to Architect" }).isDisabled()).toBe(true);
  await wizard.getByRole("button", { name: /^Change: Cancelled order/ }).click();
  expect(await wizard.locator(".wz-title").innerText()).toBe("Cancelled order");
  await page.keyboard.press("2");
  await page.keyboard.type("release after 5 minutes");
  await page.keyboard.press("Enter");
  expect(squash(await wizard.locator(".wz-count").innerText())).toBe("Your answers · 1");
  await wizard.getByRole("button", { name: "Send back to Architect" }).click();
  await wizard.waitFor({ state: "detached" });
  await expect.poll(async () => (await itemOf(page)).steps[0]?.changesNote ?? "", { message: "Plan runs again with the note" }).toContain('Instead: release after 5 minutes');
  expect((await itemOf(page)).steps[0]?.changesNote).toMatch(/^Plan again with these changes/);
});
