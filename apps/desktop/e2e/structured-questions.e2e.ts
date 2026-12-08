// The agent's own questions in the wizard, in the real app against the sample engine: one of each answer type (yes or no,
// pick several, free text with a suggestion) and a line Tokama could not read, next to the choice the agent is unsure about,
// whose risk sits on its option. The sample plan "Show the weather on the lobby display" carries them (apps/engine/src/sample/data.ts).
import { expect } from "vitest";
import type { Page } from "playwright-core";
import { flow, noTooltip } from "./harness.js";

const PLAN = "Show the weather on the lobby display";
const PLAN_ID = "item_1a2b3c4d-0032-4a1b-8c1d-000000000032";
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
    const reply = (await (globalThis as unknown as { tokama: { query(q: unknown): Promise<{ data: { item: { state: string; notes?: { text: string; source: string }[] } } }> } }).tokama.query({ type: "item", itemId })) as { data: { item: { state: string; notes?: { text: string; source: string }[] } } };
    return reply.data.item;
  }, PLAN_ID);

flow("each answer type: the risk on its option, yes or no as two buttons, several lines, free text, a line Tokama could not read, and the last screen sends only what changed", async ({ page, resize, screenshot }) => {
  await resize(1440, 900);
  const { wizard } = await openPlan(page);
  expect(squash(await wizard.locator(".wz-count").innerText())).toBe("Question 1 of 5");

  // 1 The choice the agent is unsure about, with its own risk on the pick.
  expect(await wizard.locator(".wz-source").innerText()).toBe("Architect is unsure");
  expect(await wizard.locator(".wz-title").innerText()).toBe("Weather source");
  expect(squash(await wizard.locator(".wz-option").first().innerText())).toContain("! Each visitor's browser sends its IP address to Open-Meteo.");
  await screenshot("structured-pick-risk");
  await page.keyboard.press("Enter");

  // 2 Yes or no: pick one with two options, drawn as two buttons, the agent's pick is No.
  expect(await wizard.locator(".wz-source").innerText()).toBe("Architect asks");
  expect(await wizard.locator(".wz-title").innerText()).toBe("Use the real sunrise and sunset?");
  expect(await wizard.locator(".wz-two").getByRole("radio").count()).toBe(2);
  expect(await wizard.getByRole("radio").evaluateAll((nodes) => nodes.map((node) => node.getAttribute("aria-checked")))).toEqual(["false", "true", "false"]);
  await screenshot("structured-yes-no");
  await page.keyboard.press("1");
  await page.keyboard.press("Enter");

  // 3 Pick several: a number switches a line, the agent's three are on.
  expect(await wizard.locator(".wz-title").innerText()).toBe("What should the sky show?");
  expect(await wizard.getByRole("checkbox").evaluateAll((nodes) => nodes.map((node) => node.getAttribute("aria-checked")))).toEqual(["true", "true", "true", "false", "false", "false"]);
  await page.keyboard.press("4");
  await page.keyboard.press("1");
  expect(await wizard.getByRole("checkbox").evaluateAll((nodes) => nodes.map((node) => node.getAttribute("aria-checked")))).toEqual(["false", "true", "true", "true", "false", "false"]);
  await screenshot("structured-multi");
  await page.keyboard.press("Enter");

  // 4 Free text with a suggestion: Skip keeps it.
  expect(await wizard.locator(".wz-title").innerText()).toBe("Where is the display?");
  expect(await wizard.getByRole("textbox").getAttribute("placeholder")).toBe("Type your answer, or skip to keep Rotterdam");
  await screenshot("structured-text");
  await wizard.getByRole("button", { name: "Skip · keep Architect's pick" }).click();

  // 5 A line Tokama could not read: free text with the raw line as its title, and Skip leaves it to the agent.
  expect(await wizard.locator(".wz-title").innerText()).toBe("Should the page keep the last weather when it reloads, maybe for an hour or so?");
  expect(await wizard.locator(".wz-fact").count()).toBe(0);
  await screenshot("structured-unread");
  await wizard.getByRole("button", { name: "Skip · Architect decides" }).click();

  // The last screen: what changed is marked, and the risk of the kept pick stays with it.
  expect(squash(await wizard.locator(".wz-count").innerText())).toBe("Your answers · 5");
  expect(squash(await wizard.locator(".wz-source").innerText())).toBe("2 changed · 3 kept as Architect picked");
  expect((await wizard.locator(".wz-answer").allInnerTexts()).map(squash)).toEqual([
    "1 Weather source Open-Meteo, called by the page Architect's pick ! Each visitor's browser sends its IP address to Open-Meteo. Change",
    "2 Use the real sunrise and sunset? Yes changed Change",
    "3 What should the sky show? Clouds, Rain, Snow changed Change",
    "4 Where is the display? Rotterdam Architect's pick Change",
    "5 Should the page keep the last weather when it reloads, maybe for an hour or so? Architect decides Change",
  ]);
  expect(await wizard.locator(".risks-box-title").innerText()).toBe("By approving you accept · 2");
  await screenshot("structured-last-screen");

  await page.keyboard.press("Enter");
  await wizard.waitFor({ state: "detached" });
  await expect.poll(async () => (await itemOf(page)).state, { message: "the item runs on" }).not.toBe("needs_you");
  // Only the answers that changed go to Build, the agent's words quoted.
  const note = (await itemOf(page)).notes?.at(-1);
  expect(note?.source).toBe("answer");
  expect(note?.text.split("\n")).toEqual([
    "My answers to the questions the plan left open. Build the plan with these answers:",
    '- "Use the real sunrise and sunset?": you suggested "No". My answer: Yes',
    '- "What should the sky show?": you suggested "Sun or moon, Clouds, Rain". My answer: Clouds, Rain, Snow',
  ]);
});

flow("free text and Something else: typed words change the answer, and a number inside a field is text", async ({ page, resize }) => {
  await resize(1440, 900);
  const { wizard } = await openPlan(page);
  await page.keyboard.press("2");
  await page.keyboard.type("Our own proxy, 7");
  expect(await wizard.getByRole("textbox", { name: "Something else" }).inputValue()).toBe("Our own proxy, 7");
  await page.keyboard.press("Enter");
  await wizard.getByRole("button", { name: "Skip · keep Architect's pick" }).click();
  await wizard.getByRole("button", { name: "Skip · keep Architect's pick" }).click();
  // The free-text question: words typed in place of the suggestion.
  await wizard.getByRole("textbox").fill("Delft");
  await wizard.getByRole("button", { name: "Next" }).click();
  await wizard.getByRole("button", { name: "Skip · Architect decides" }).click();
  const rows = (await wizard.locator(".wz-answer").allInnerTexts()).map(squash);
  expect(rows[0]).toBe("1 Weather source Our own proxy, 7 changed Change");
  expect(rows[3]).toBe("4 Where is the display? Delft changed Change");
  // The risk belongs to the pick that was dropped: the box holds only the plan's own.
  expect(await wizard.locator(".risks-box li").allInnerTexts().then((texts) => texts.map(squash))).toEqual(["! A free service with no uptime promise."]);
});
