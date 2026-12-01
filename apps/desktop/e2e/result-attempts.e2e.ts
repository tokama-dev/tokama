// "How it got here" on the result card of an item that ran Build three times and Review twice, in
// the real app against the sample engine: the line under the card, the attempts closed in the
// drawer and open in the full view, and a cell of the checks grid that opens the Checks tab at
// that attempt. The sample item is "Keep the write-up button filled".
import type { Page } from "playwright-core";
import { expect } from "vitest";
import { drawer, flow, openRow, segment } from "./harness.js";

const WHOLE = "Keep the write-up button filled";

const showAll = async (page: Page) => {
  await segment(page, "All").click();
  await page.locator(".range").selectOption("30d");
};

flow("a card that ran Build three times says so in one line; the attempts open from it in the drawer and are open in the full view", async ({ page, resize, screenshot }) => {
  await resize(1440, 900);
  await showAll(page);
  await openRow(page, WHOLE);
  const card = drawer(page).getByRole("region", { name: "Result" });
  await card.waitFor();
  // The agent's side is about the whole change; the measured side says when the deciding checks ran.
  expect(await card.locator(".rc-main > .rc-who").first().innerText()).toBe("Orders builder says · the whole change");
  // The Reviewer approved with two follow-ups: they follow the Builder's words, and the skipped test keeps the risk High.
  const reviewer = card.locator(".rc-reviewer");
  expect(await reviewer.locator(".rc-who").innerText()).toBe("Reviewer says");
  expect(await reviewer.locator(".rc-headline").innerText()).toBe("The change is complete and approved, with two follow-ups.");
  expect(await reviewer.locator(".rc-points li").allInnerTexts()).toEqual(["The write-up button keeps its fill when an item has no commit.", "No test covers an item that has two commits."]);
  expect((await card.locator(".rc-row").filter({ hasText: /^Risk/ }).innerText()).replace(/\s+/g, " ").trim()).toBe("Risk ! warning: High · Reviewer approved; flags not cleared by review");
  // The sample's Plan attempt recorded that the agent ran without the person's own setup; the card says so.
  expect((await card.locator(".rc-row").filter({ hasText: /^Agent setup/ }).innerText()).replace(/\s+/g, " ").trim()).toBe("Agent setup Repo setup only: your own setup was off");
  await screenshot("result-card-reviewer-says");
  expect((await card.locator(".rc-row").first().innerText()).replace(/\s+/g, " ").trim()).toContain("run by Tokama after Build 3");
  const how = card.getByRole("region", { name: "How it got here" });
  expect(await how.locator(".how-line").innerText()).toContain("3 Build attempts · 2 reviews · checks failed on attempt 1, passed on 2 and 3");

  // Closed in the drawer, open from its button.
  expect(await how.locator(".how-body").isVisible()).toBe(false);
  await how.getByRole("button", { name: "Show attempts ▾" }).click();
  await how.locator(".att-row").first().waitFor();
  expect(await how.locator(".att-row .att-step").allInnerTexts()).toEqual(["Plan 1", "Build 1", "Build 2", "Review 1", "Build 3", "Review 2"]);
  expect(await how.locator(".att-row .att-why").allInnerTexts()).toEqual(["first run", "first run", "checks failed", "after Build 2", "Reviewer asked for changes", "after Build 3"]);
  await screenshot("60-attempts-drawer");

  // Open in the full view, with the checks grid; a cell opens the Checks tab at its attempt.
  await drawer(page).getByRole("button", { name: "Open full view" }).click();
  const full = page.locator(".expanded");
  const open = full.getByRole("region", { name: "How it got here" });
  await open.locator(".att-row").first().waitFor();
  expect(await open.locator(".how-body").isVisible()).toBe(true);
  expect(await open.locator(".att-grid thead th").allInnerTexts()).toEqual(["Check command", "Build 1", "Build 2", "Build 3"]);
  await screenshot("61-attempts-full");
  await open.getByRole("button", { name: "pnpm typecheck, Build 1: failed. Open the Checks tab at this attempt" }).click();
  expect(await full.getByRole("tab", { name: "Checks" }).getAttribute("aria-selected")).toBe("true");
  await expect.poll(() => full.locator(".sec-head[aria-expanded=true]").first().innerText()).toContain("Attempt 1");
});
