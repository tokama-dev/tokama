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
    '- "Use the real sunrise and sunset?": the plan suggested "No". My answer: "Yes"',
    '- "What should the sky show?": the plan suggested "Sun or moon, Clouds, Rain". My answer: "Clouds", "Rain", "Snow"',
  ]);
});

const DOUBTS = "Rename the cache helper in inventory-service";
const DOUBTS_ID = "item_1a2b3c4d-0033-4a1b-8c1d-000000000033";

const doubtsItem = (page: Page) =>
  page.evaluate(async (itemId) => {
    const bridge = (globalThis as unknown as { tokama: { query(q: unknown): Promise<{ data: { item: unknown } }> } }).tokama;
    return (await bridge.query({ type: "item", itemId })).data.item as { state: string; notes?: unknown[]; steps: { changesNote?: string }[] };
  }, DOUBTS_ID);

/** Opens the full view of the change with the Builder's doubt from its card on the Needs you page. */
async function openDoubts(page: Page) {
  await page.getByRole("navigation", { name: "App" }).getByRole("button", { name: /^Needs you/ }).click();
  const row = page.locator(".nr-row", { hasText: DOUBTS });
  await row.waitFor();
  expect(squash(await row.locator(".answer-btn").innerText())).toBe("Answer 1 →");
  expect((await row.locator(".btn-primary:not(.answer-btn)").count())).toBe(0);
  await row.locator(".nr-title").click();
  const full = page.locator(".expanded");
  await full.getByRole("heading", { name: DOUBTS, level: 1 }).waitFor();
  await page.mouse.move(0, 0);
  await noTooltip(page);
  return full;
}

flow("a Builder's doubt on a commit: the bar keeps the flags and the diff, a changed answer holds Approve, and Send 1 change goes to the Builder as Request changes", async ({ page, resize, screenshot }) => {
  await resize(1440, 1000);
  const full = await openDoubts(page);
  // The wizard does not open by itself, and the flags of the change are in view; "Answer 1" is on the bar.
  expect(await full.locator(".wizard").count()).toBe(0);
  expect(await full.locator(".ex-decision .finish-flags").count()).toBe(1);
  expect(squash(await full.locator(".ex-decision .answer-btn").innerText())).toBe("Answer 1 →");
  await screenshot("doubts-bar");

  // Yes differs from the Builder's pick; Later keeps the answer, and Approve waits with the reason in a line.
  await full.locator(".ex-decision .answer-btn").click();
  const wizard = full.locator(".wizard");
  await wizard.waitFor();
  expect(await wizard.locator(".wz-title").innerText()).toBe("Keep the old name as an alias?");
  await page.keyboard.press("1");
  await page.keyboard.press("Enter");
  // The last screen has no "no risk listed" box: the flags are there, and Later brings the bar back.
  expect(await wizard.locator(".risks-box").count()).toBe(0);
  expect(await wizard.locator(".finish-flags").count()).toBe(1);
  expect(await wizard.getByRole("button", { name: "Send 1 change to Local builder" }).count()).toBe(1);
  await screenshot("doubts-last-screen");
  await wizard.getByRole("button", { name: "Later" }).click();
  await wizard.waitFor({ state: "detached" });
  const bar = full.locator(".ex-decision");
  expect(await bar.getByRole("button", { name: /^Approve and commit/ }).isDisabled()).toBe(true);
  expect(squash(await bar.locator('.needs-you-why[role="status"]').innerText())).toContain("Your 1 answer changes what Local builder did. Send it to Local builder before you commit.");
  expect((await doubtsItem(page)).state).toBe("needs_you");
  await screenshot("doubts-approve-waits");

  // Send 1 change resolves Request changes with the answer as the note.
  await bar.getByRole("button", { name: "Review answers" }).click();
  await wizard.waitFor();
  await wizard.getByRole("button", { name: "Send 1 change to Local builder" }).click();
  await expect.poll(async () => (await doubtsItem(page)).steps[0]?.changesNote, { message: "the note of Request changes" }).toBe(
    'My answers to your questions about this change. Change the work to match them:\n- "Keep the old name as an alias?": you suggested "No". My answer: "Yes"',
  );
});

flow("a Builder's doubt kept as it is: Commit as it is approves with no note", async ({ page, resize }) => {
  await resize(1440, 1000);
  const full = await openDoubts(page);
  await full.locator(".ex-decision .answer-btn").click();
  const wizard = full.locator(".wizard");
  await wizard.waitFor();
  await wizard.getByRole("button", { name: /^Skip/ }).click();
  await wizard.getByRole("button", { name: /^Commit as it is/ }).click();
  await expect.poll(async () => (await doubtsItem(page)).state, { message: "the item runs on" }).not.toBe("needs_you");
  expect((await doubtsItem(page)).notes ?? []).toEqual([]);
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
  expect(rows[0]).toBe("1 Weather source Our own proxy, 7 changed ! Written for Architect's pick, which you changed: Each visitor's browser sends its IP address to Open-Meteo. Change");
  expect(rows[3]).toBe("4 Where is the display? Delft changed Change");
  // Tokama cannot know that the typed answer removes the risk: the box keeps it beside the plan's own.
  expect(await wizard.locator(".risks-box li").allInnerTexts().then((texts) => texts.map(squash))).toEqual(["! Each visitor's browser sends its IP address to Open-Meteo.", "! A free service with no uptime promise."]);
});
