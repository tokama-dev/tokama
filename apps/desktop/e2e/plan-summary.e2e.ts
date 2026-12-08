// A plan's choices, reach and risks, in the real app against the sample engine: the card on Needs you
// and in the drawer, "Change…" on two rows with the exact note, the second plan marking what changed,
// the plan without lines, the Output tab and the reader. The sample data is in
// apps/engine/src/sample/data.ts: "Reserve stock when an order is placed" is a second plan that
// changed one row; "Show the cart count in the page title" has no lines.
import { expect } from "vitest";
import type { Locator, Page } from "playwright-core";
import { drawer, flow, later, openRow, segment } from "./harness.js";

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
  // The second plan changed one choice: it stays on screen under its own heading. The risks are not a part of the card: they are in a box beside Approve.
  const heads = await names(row);
  expect(heads.map((name, at) => (at === 1 ? "changed" : name))).toEqual(["Needs your answer", "changed", "Reach"]);
  expect(heads[1]).toBe("Changed after your note");
  expect(await row.locator(".nr-preview").count()).toBe(0);
  // The agent was unsure about one choice: it is the one line that needs you, with the word.
  const needs = row.locator(".plan-group").first();
  expect(await needs.locator(".plan-count").innerText()).toBe("· 1");
  expect(await needs.locator(".plan-row").count()).toBe(1);
  expect(await needs.locator(".plan-row").innerText()).toMatch(/^Cancelled order\s+Unsure\s+release at once/);
  // The hold time changed since the first plan: on screen with its old answer, no click needed.
  const hold = row.locator(".plan-row", { hasText: "Hold time" });
  expect(await hold.isVisible()).toBe(true);
  expect(await hold.locator(".plan-mark").innerText()).toBe("changed");
  // The other two choices are as before: one closed line, their rows are not on screen.
  const fold = row.getByRole("button", { name: /^2 more choices, as before, all confident/ });
  expect(await fold.getAttribute("aria-expanded")).toBe("false");
  const when = row.locator(".plan-row", { hasText: "When to reserve" });
  expect(await when.isVisible()).toBe(false);
  await fold.click();
  expect(await when.isVisible()).toBe(true);
  // A changed row keeps its grey line on the row: no "why" to open. The rows of the fold have one.
  expect(await hold.getByRole("button", { name: "Why: Hold time" }).count()).toBe(0);
  // The second plan holds the hold time at 30 minutes, the first said 60: marked with the old answer.
  expect((await hold.innerText()).replace(/\s+/g, " ")).toContain("30 minutes, then released · an abandoned cart blocks stock for half an hour · was: 60 minutes, then released changed");
  expect(await row.locator(".plan-mark").count()).toBe(1);
  // Reach is flags: the outside service has its arrow; none lines are not drawn; the file list is folded.
  expect((await row.locator(".plan-flag-list li").allInnerTexts()).map((text) => text.replace(/\s+/g, " "))).toEqual(["! calls an outside service inventory-service POST /reservations ↗ · called by orders-api when an order is placed"]);
  expect(await row.locator(".plan-files > span").innerText()).toBe("6 files");
  const files = row.locator(".plan-file-list");
  expect(await files.isVisible()).toBe(false);
  await row.getByRole("button", { name: "Files: show" }).click();
  expect(await files.innerText()).toBe("6 files: 4 in inventory-service, 2 in orders-api · Architect says · not measured yet");
  expect(await row.locator(".plan-reach .plan-label").textContent()).toBe("Reach");
  expect(await row.locator(".plan-risks").count()).toBe(0);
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
  expect((await names(card)).filter((name) => !name.startsWith("Changed"))).toEqual(["Needs your answer", "Reach"]);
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
  await row.getByRole("button", { name: /^2 more choices, as before, all confident/ }).click();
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

  // Again, and send: the item plans again with that note. The confident line stayed open.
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
  // The question wizard opens with the view of a plan that has an Unsure choice; Later puts the bar and the tabs back.
  await later(page);
  await doc.locator(".plan-parts").waitFor();
  expect((await names(doc)).filter((name) => !name.startsWith("Changed"))).toEqual(["Needs your answer", "Reach"]);
  // The plan waits for you: this is the decision view. No side column, and the risks are in the box beside Approve, not here.
  expect(await full.locator(".ot-aside").count()).toBe(0);
  expect(await doc.locator(".plan-risks").count()).toBe(0);
  expect(await full.locator(".risks-box").count()).toBe(1);
  // The full plan is one closed line: parts, size and read time.
  const fold = doc.locator(".plan-fold-line");
  expect(await fold.getAttribute("aria-expanded")).toBe("false");
  await expect.poll(async () => (await fold.innerText()).replace(/\s+/g, " ")).toMatch(/^Full plan 4 parts · [\d.]+ KB · about 2 min$/);
  expect(await doc.locator(".step-output-text").count()).toBe(0);
  await screenshot("44-output-summary");
  await fold.click();
  await expect.poll(() => doc.locator(".step-output-text").innerText()).toContain("Release the reservation in OrderService.cancel");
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
  // The reader keeps its "On this page" column: the summary parts first, then the plan's own headings, and the risks as a part.
  expect(await reader.locator(".ot-aside .ot-link").allInnerTexts()).toEqual(["Needs your answer", "Reach", "Risks you accept", "Full plan", "Plan: reserve stock when an order is placed", "Changes", "Tests", "Risks", "All of this item: Steps, Output, Log →"]);
  await screenshot("45-reader-summary");
  for (const width of [900, 760]) {
    await resize(width, 1100);
    expect(await fits(reader.locator(".ot-doc")), `the reader fits at ${width}`).toBe(true);
  }
});

flow("the folds of a plan waiting for you work with the keyboard alone: the confident line, the grey line on focus and on Enter, the file list", async ({ page, resize }) => {
  await resize(1200, 1100);
  await page.getByRole("navigation", { name: "App" }).getByRole("button", { name: /^Needs you/ }).click();
  const row = planRow(page, PLAN);
  await row.locator(".plan-card").waitFor();
  const when = row.locator(".plan-row", { hasText: "When to reserve" });
  const focused = (el: Locator) => el.evaluate((node) => node === document.activeElement);

  // Enter opens the line of the choices as before, Space closes it.
  const fold = row.getByRole("button", { name: /^2 more choices, as before, all confident/ });
  await fold.focus();
  await page.keyboard.press("Enter");
  expect(await fold.getAttribute("aria-expanded")).toBe("true");
  expect(await when.isVisible()).toBe(true);
  await page.keyboard.press("Space");
  expect(await fold.getAttribute("aria-expanded")).toBe("false");
  expect(await when.isVisible()).toBe(false);
  await page.keyboard.press("Enter");

  // Tab goes into the first row of the line: focus alone shows its grey line, Enter keeps it, Tab leaves it shown.
  await page.keyboard.press("Tab");
  const why = when.getByRole("button", { name: "Why: When to reserve" });
  expect(await focused(why)).toBe(true);
  const line = when.locator(".plan-why-line");
  expect(await line.isVisible()).toBe(true);
  await page.keyboard.press("Enter");
  expect(await why.getAttribute("aria-expanded")).toBe("true");
  await page.keyboard.press("Tab");
  expect(await focused(when.getByRole("button", { name: "Change: When to reserve" }))).toBe(true);
  expect(await line.isVisible()).toBe(true);
  // Shift+Tab and Enter put it away again.
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Enter");
  expect(await why.getAttribute("aria-expanded")).toBe("false");

  // Change a row, then hide the line: it hides, says the change is not sent, and focus is on the line, not in the hidden list.
  await when.getByRole("button", { name: "Change: When to reserve" }).click();
  await when.getByRole("textbox").fill("when the cart is paid");
  await fold.focus();
  await page.keyboard.press("Enter");
  expect(await fold.getAttribute("aria-expanded")).toBe("false");
  expect(await when.isVisible()).toBe(false);
  expect(await fold.getAttribute("aria-label")).toBe("2 more choices, as before, all confident · 1 changed by you, not sent yet");
  expect(await focused(fold)).toBe(true);
  await page.keyboard.press("Enter");
  expect(await when.getByRole("textbox").inputValue()).toBe("when the cart is paid");
  await when.getByRole("button", { name: "Undo the change: When to reserve" }).click();
  expect(await when.isVisible()).toBe(true);

  // The file list opens with Enter on its own button and closes the same way.
  await row.getByRole("button", { name: "Files: show" }).focus();
  await page.keyboard.press("Enter");
  expect(await row.locator(".plan-file-list").isVisible()).toBe(true);
  expect(await row.getByRole("button", { name: "Files: hide" }).getAttribute("aria-expanded")).toBe("true");
  await page.keyboard.press("Enter");
  expect(await row.locator(".plan-file-list").isVisible()).toBe(false);
});
