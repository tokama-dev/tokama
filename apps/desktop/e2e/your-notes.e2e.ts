// The "Your notes" block and the Risk words of an item that carries a note of yours, in the real
// app against the sample engine: one item whose Builder and Reviewer both say the note was kept
// (Low, with the words of what was measured), one whose Builder says it was not kept (High), and a
// plan waiting for approval whose Architect says a note was not kept.
import type { Locator, Page } from "playwright-core";
import { expect } from "vitest";
import { drawer, flow, openRow, segment } from "./harness.js";

const KEPT = "Add a currency column to the orders CSV export";
const NOT_KEPT = "Include tax in the receipt total";
const PLAN = "Reserve stock when an order is placed";

const showAll = async (page: Page) => {
  await segment(page, "All").click();
  await page.locator(".range").selectOption("30d");
};
const squash = async (locator: Locator) => (await locator.innerText()).replace(/\s+/g, " ").trim();

flow("a note both agents say was kept shows the note, both lines with their places, and a Low risk that names what was measured", async ({ page, resize, screenshot }) => {
  await resize(1200, 900);
  await showAll(page);
  await openRow(page, KEPT);
  const card = drawer(page).getByRole("region", { name: "Result" });
  await card.waitFor();
  const notes = card.getByRole("region", { name: "Your notes" });
  await notes.waitFor();
  expect(await squash(notes.locator(".rc-note-given"))).toBe("You wrote · given at Plan");
  expect(await squash(notes.locator(".rc-note-text"))).toBe("“Change only the orders CSV export. Leave the JSON export as it is.”");
  expect(await notes.locator(".rc-note-claim").allInnerTexts().then((lines) => lines.map((line) => line.replace(/\s+/g, " ").trim()))).toEqual([
    "Orders builder says ✓ kept · src/export/orders-csv.ts:41 · only the CSV writer gets the new column",
    "Reviewer says ✓ kept · src/export/orders-json.test.ts:58 · the JSON export test passes unchanged",
  ]);
  expect(await notes.locator(".rc-note-place").allInnerTexts()).toEqual(["Tokama: place found, in the change", "Tokama: place found, outside the change"]);
  expect(await squash(card.locator(".rc-row").filter({ hasText: /^Reviewed/ }))).toContain("Reviewer approved · says your note was kept");
  expect(await squash(card.locator(".rc-row").filter({ hasText: /^Risk/ }))).toBe("Risk Low · 42 changed lines, checks passed, a second agent approved");
  expect(await card.innerText()).not.toMatch(/review passed/i);
  await screenshot("your-notes-kept");
});

flow("a plan that says your note was not kept shows ✕ under the plan, before Build runs", async ({ page, resize, screenshot }) => {
  await resize(1200, 1100);
  // The work list opens the drawer (through the full view, for a row that waits for you); the Needs you page opens the full view.
  await segment(page, "Needs you").click();
  await openRow(page, PLAN);
  const card = drawer(page).locator(".plan-card");
  await card.waitFor();
  const notes = card.getByRole("region", { name: "Your notes" });
  await notes.waitFor();
  expect(await squash(notes.locator(".rc-note-given"))).toBe("You wrote · given at Plan");
  expect(await squash(notes.locator(".rc-note-text"))).toBe("“Hold the stock for 30 minutes, not 60. Leave the response of the cancel endpoint as it is.”");
  expect(await notes.locator(".rc-note-claim").allInnerTexts().then((lines) => lines.map((line) => line.replace(/\s+/g, " ").trim()))).toEqual([
    "Architect says ✕ not kept · src/orders/cancel.ts:57 · the plan adds a reserved flag to the cancel response",
  ]);
  expect(await notes.locator(".rc-note-place").allInnerTexts()).toEqual(["Tokama: place found"]);
  // The ✕ is red and has its word beside it; a plan has no risk level, so nothing else on the card changes.
  expect(await notes.locator(".rc-mark[data-tone=fail]").count()).toBe(1);
  // Under the plan's parts and above the buttons.
  const order = await card.evaluate((node) => {
    const at = (selector: string) => [...node.children].findIndex((child) => child.matches(selector) || child.querySelector(selector) !== null);
    return [at(".plan-reach"), at(".rc-notes"), at(".choices")];
  });
  expect(order[0]).toBeLessThan(order[1]!);
  expect(order[1]).toBeLessThan(order[2]!);
  // The block sits below the plan's parts: scroll it into view so the picture shows it.
  await notes.scrollIntoViewIfNeeded();
  await screenshot("your-notes-plan-not-kept");
});

flow("a note the Builder says was not kept makes the risk High and names who said it", async ({ page, resize, screenshot }) => {
  await resize(1200, 900);
  await showAll(page);
  await openRow(page, NOT_KEPT);
  const card = drawer(page).getByRole("region", { name: "Result" });
  await card.waitFor();
  const notes = card.getByRole("region", { name: "Your notes" });
  await notes.waitFor();
  expect(await notes.locator(".rc-note-claim").allInnerTexts().then((lines) => lines.map((line) => line.replace(/\s+/g, " ").trim()))).toEqual([
    "Orders builder says ✕ not kept · src/export/csv.ts:88 · the export reads the new total",
    "Reviewer says ✓ kept · src/receipt/total.ts:41 · only the total is changed",
  ]);
  // The ✕ is red and has its word beside it; the other marks are grey.
  expect(await notes.locator(".rc-mark[data-tone=fail]").count()).toBe(1);
  expect(await squash(card.locator(".rc-row").filter({ hasText: /^Reviewed/ }))).not.toContain("your note");
  expect(await squash(card.locator(".rc-row").filter({ hasText: /^Risk/ }))).toBe("Risk ! warning: High · Orders builder says your note was not kept");
  // A click on the note shows all of it.
  const text = notes.locator(".rc-note-text");
  expect(await text.getAttribute("aria-expanded")).toBe("false");
  await text.click();
  expect(await text.getAttribute("aria-expanded")).toBe("true");
  await screenshot("your-notes-not-kept");
});
