// A plan's choices, reach and risks, in the real app against the sample engine: the card on Needs you
// and in the drawer, "Change…" on two rows with the exact note, the second plan marking what changed,
// the plan without lines, the Output tab and the reader. The sample data is in
// apps/engine/src/sample/data.ts: "Reserve stock when an order is placed" is a second plan that
// changed one row; "Show the cart count in the page title" has no lines.
import { expect } from "vitest";
import type { Locator, Page } from "playwright-core";
import { drawer, flow, openRow, segment } from "./harness.js";

const PLAN = "Reserve stock when an order is placed";
const NO_LINES = "Show the cart count in the page title";

const planRow = (page: Page, title: string): Locator => page.locator(".nr-row", { hasText: title });
/** Nothing in the element scrolls sideways or passes its right edge. */
const fits = (el: Locator) => el.evaluate((node) => node.scrollWidth <= node.clientWidth + 1 && [...node.querySelectorAll("*")].every((child) => child.getBoundingClientRect().right <= node.getBoundingClientRect().right + 1));
// textContent: the labels are drawn in capitals by CSS, which innerText would return.
const squash = (text: string) => text.replace(/\s+/g, " ").trim();
const buttonTexts = async (card: Locator) => (await card.locator(".choices .btn").allInnerTexts()).map(squash);
const names = (card: Locator) => card.locator(".plan-part .plan-label > span:first-child").allTextContents();

flow("a plan's card leads with the choices made for you, the reach and the risks; the second plan marks the row that changed", async ({ page, resize, screenshot }) => {
  await resize(1200, 1100);
  await page.getByRole("navigation", { name: "App" }).getByRole("button", { name: /^Needs you/ }).click();
  const row = planRow(page, PLAN);
  await row.locator(".plan-card").waitFor();
  // Order: the one line, choices, reach, risks, then the buttons; no cut preview.
  expect(await row.locator(".plan-headline").innerText()).toBe("Reserve stock at checkout and release it when an order is cancelled: 6 files, one reversible migration.");
  // The risks are not a part of the card: they are in a box beside Approve.
  expect(await names(row)).toEqual(["Choices made for you", "Reach"]);
  expect(await row.locator(".nr-preview").count()).toBe(0);
  expect(await row.locator(".plan-choices .plan-count").innerText()).toBe("· 4");
  // The agent was unsure about one choice: it comes first, with the word.
  expect(await row.locator(".plan-row").first().innerText()).toMatch(/^Cancelled order\s+Unsure\s+release at once/);
  // The second plan holds the hold time at 30 minutes, the first said 60: marked with the old answer.
  const hold = row.locator(".plan-row", { hasText: "Hold time" });
  expect((await hold.innerText()).replace(/\s+/g, " ")).toContain("30 minutes, then released · an abandoned cart blocks stock for half an hour · was: 60 minutes, then released changed");
  expect(await row.locator(".plan-mark").count()).toBe(1);
  expect(await row.locator(".plan-choices .plan-note-line").innerText()).toBe("1 changed since the last plan · 3 as before");
  // Four reach rows in a fixed order; none and "not said" apart; the outside service has its arrow.
  expect(await row.locator(".plan-fact dt").allInnerTexts()).toEqual(["Files", "New dependencies", "Outside services", "Secrets"]);
  expect((await row.locator(".plan-fact dd").allInnerTexts()).map((text) => text.replace(/\s+/g, " "))).toEqual([
    "6 files: 4 in inventory-service, 2 in orders-api",
    "none",
    "inventory-service POST /reservations ↗ · called by orders-api when an order is placed",
    "none · the call uses the existing service token",
  ]);
  expect(await row.locator(".risks-box").getAttribute("aria-label")).toBe("By approving you accept");
  expect(await row.locator(".risks-box-title").innerText()).toBe("By approving you accept · 2");
  expect(await row.locator(".risks-box li").allInnerTexts()).toEqual(["!\nThe reserve call adds a network hop to checkout.", "!\nThe migration adds a table; DROP TABLE undoes it."]);
  // The agent was unsure about one choice: "Answer 1 →" leads and is the filled button; Approve ends the row beside the box.
  expect(await buttonTexts(row)).toEqual(["Answer 1 →", "Change the plan…", "Stop", "Approve and start Build", "Full plan →"]);
  expect((await row.locator(".choices .btn-primary").allInnerTexts()).map(squash)).toEqual(["Answer 1 →"]);
  expect(await row.locator(".choices-approve > *").evaluateAll((nodes) => nodes.map((node) => node.className.split(" ")[0]))).toEqual(["risks-box", "btn"]);
  await screenshot("40-plan-card-needs-you");

  // The same card in the drawer, which the work list opens (through the full view, for a row that waits for you).
  await page.getByRole("navigation", { name: "App" }).getByRole("button", { name: "Board", exact: true }).click();
  await segment(page, "Needs you").click();
  await openRow(page, PLAN);
  const card = drawer(page).locator(".plan-card");
  await card.waitFor();
  expect(await names(card)).toEqual(["Choices made for you", "Reach"]);
  await screenshot("41-plan-card-drawer");
  // 760 and 900 wide: nothing passes the card's edge.
  for (const width of [900, 760]) {
    await resize(width, 1100);
    expect(await fits(card), `the drawer card fits at ${width}`).toBe(true);
    await screenshot(`41-plan-card-drawer-${width}`);
  }
});

flow("Change… on two rows composes one note, shows it exactly, and sends it with Request changes; Undo all brings the buttons back", async ({ page, resize, screenshot }) => {
  await resize(1200, 1300);
  await page.getByRole("navigation", { name: "App" }).getByRole("button", { name: /^Needs you/ }).click();
  const row = planRow(page, PLAN);
  await row.locator(".plan-card").waitFor();
  await row.getByRole("button", { name: "Change: Hold time" }).click();
  await row.getByRole("button", { name: "Change: When to reserve" }).click();
  // Approve and the other choices are gone while a change is open; Stop stays.
  expect(await row.locator(".choices .btn").allInnerTexts()).toEqual(["Send and plan again", "Undo all", "Stop"]);
  await row.getByRole("textbox", { name: "What should “Hold time” be instead?" }).fill("45 minutes");
  await row.getByRole("textbox", { name: "What should “When to reserve” be instead?" }).fill("when the cart is paid");
  await row.getByRole("textbox", { name: "Anything else for Architect (optional)" }).fill("keep the migration reversible");
  const note = await row.locator(".plan-note-text").innerText();
  expect(note).toBe(
    [
      "Plan again with these changes. Keep the first part of every CHOICE line exactly as written below.",
      "Change:",
      '- Hold time: you picked "30 minutes, then released". Instead: 45 minutes',
      '- When to reserve: you picked "at checkout, before the payment step". Instead: when the cart is paid',
      "Keep:",
      "- Inventory service down: checkout fails with \"out of stock\"",
      "- Cancelled order: release at once",
      "Also: keep the migration reversible",
    ].join("\n"),
  );
  expect(await row.locator(".plan-note .plan-note-line").innerText()).toBe(`exactly this text · ${note.length} of 2000`);
  await screenshot("42-plan-change");

  // Undo all: the card is back with its buttons and nothing typed.
  await row.getByRole("button", { name: "Undo all" }).click();
  expect(await buttonTexts(row)).toEqual(["Answer 1 →", "Change the plan…", "Stop", "Approve and start Build", "Full plan →"]);
  expect(await row.locator(".plan-edit").count()).toBe(0);

  // Again, and send: the item plans again with that note.
  await row.getByRole("button", { name: "Change: Hold time" }).click();
  await row.getByRole("textbox", { name: "What should “Hold time” be instead?" }).fill("45 minutes");
  await row.getByRole("button", { name: "Send 1 change and plan again" }).click();
  await row.waitFor({ state: "detached" });
  await row.locator(".plan-card").waitFor({ state: "detached" });
  await segment(page, "Active").click().catch(() => undefined);
});

flow("a plan whose agent wrote no lines keeps today's card with one grey line, and Approve and Change the plan… work as before", async ({ page, screenshot }) => {
  await page.getByRole("navigation", { name: "App" }).getByRole("button", { name: /^Needs you/ }).click();
  const row = planRow(page, NO_LINES);
  await expect.poll(() => row.locator(".plan-fallback").innerText()).toBe("Choices, reach and risks: not listed by Architect. Read the plan before you approve.");
  expect(await row.locator(".plan-parts").count()).toBe(0);
  await expect.poll(() => row.locator(".nr-preview").count(), { message: "the plan preview" }).toBe(1);
  expect(await row.locator(".choices .btn").allInnerTexts()).toEqual(["Approve and start Build", "Change the plan…", "Stop"]);
  // The row is below the others: bring it into the picture.
  await row.evaluate((el) => el.scrollIntoView({ block: "center" }));
  await screenshot("43-plan-no-lines-row");
  await page.getByRole("navigation", { name: "App" }).getByRole("button", { name: "Board", exact: true }).click();
  await segment(page, "Needs you").click();
  await openRow(page, NO_LINES);
  const card = drawer(page).locator(".needs-you");
  await expect.poll(() => card.locator(".plan-fallback").innerText()).toContain("not listed by Architect");
  await screenshot("43-plan-no-lines-drawer");
});

flow("the full view opens the Output tab on the summary with the plan closed under it, and the reader shows the summary and the plan open", async ({ page, resize, screenshot }) => {
  await resize(1440, 1300);
  await segment(page, "Needs you").click();
  await openRow(page, PLAN);
  await drawer(page).getByRole("tab", { name: "Output" }).click();
  await drawer(page).getByRole("button", { name: "Open full view" }).click();
  const full = page.locator(".expanded");
  const doc = full.locator('.ot-step[aria-label="Plan step · output"]');
  await doc.locator(".plan-parts").waitFor();
  expect(await names(doc)).toEqual(["Choices made for you", "Reach", "Risks you accept"]);
  // The full plan is one closed line: parts, size and read time.
  const fold = doc.locator(".plan-fold-line");
  expect(await fold.getAttribute("aria-expanded")).toBe("false");
  expect((await fold.innerText()).replace(/\s+/g, " ")).toMatch(/^Full plan 4 parts · [\d.]+ KB · about 2 min$/);
  expect(await doc.locator(".step-output-text").count()).toBe(0);
  // The outline lists the summary parts first.
  expect(await doc.locator(".ot-aside .ot-link").allInnerTexts()).toEqual(["Choices made for you", "Reach", "Risks you accept", "Full plan"]);
  await screenshot("44-output-summary");
  await fold.click();
  await expect.poll(() => doc.locator(".step-output-text").innerText()).toContain("Release the reservation in OrderService.cancel");
  expect(await doc.locator(".ot-aside .ot-link").allInnerTexts()).toEqual(["Choices made for you", "Reach", "Risks you accept", "Full plan", "Plan: reserve stock when an order is placed", "Changes", "Tests", "Risks"]);
  expect(await doc.locator("a, script, img:not(.backend-mark)").count()).toBe(0);

  // The reader: the same summary, the plan open. "Full plan →" is on the card, so close the full view first.
  await page.keyboard.press("Escape");
  await full.waitFor({ state: "detached" });
  await drawer(page).getByRole("button", { name: "Full plan" }).click();
  const reader = full.getByRole("region", { name: "Reader" });
  await reader.locator(".plan-parts").waitFor();
  expect(await reader.locator(".said-short").count()).toBe(0);
  expect(await reader.locator(".plan-fold-line").getAttribute("aria-expanded")).toBe("true");
  await expect.poll(() => reader.locator(".step-output-text").innerText()).toContain("Release the reservation in OrderService.cancel");
  await screenshot("45-reader-summary");
  for (const width of [900, 760]) {
    await resize(width, 1100);
    expect(await fits(reader.locator(".ot-doc")), `the reader fits at ${width}`).toBe(true);
  }
});
