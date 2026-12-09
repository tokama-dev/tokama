// The range picker on every tab, and what the list says when the range hides finished runs: an
// empty Active list with "Show all time", and the quiet "N hidden" hint next to the picker.
import type { Page } from "playwright-core";
import { expect } from "vitest";
import type { TokamaBridge } from "../src/shared/bridge.js";
import { flow, group, HISTORY_ITEMS, segment } from "./harness.js";

const countOf = async (page: Page, label: string) => Number((await segment(page, label).locator(".segmented-count").textContent()) ?? "NaN");
const finishedCount = async (page: Page) => (await countOf(page, "Done")) + (await countOf(page, "Failed"));
/** The sample's stopped items, each ended 35, 45 and 55 minutes before the engine started: the Ask over three repos, the unanswered question, the change that changed nothing. */
const SAMPLE_STOPPED = ["item_1a2b3c4d-001b-4a1b-8c1d-00000000001b", "item_1a2b3c4d-001e-4a1b-8c1d-00000000001e", "item_1a2b3c4d-0020-4a1b-8c1d-000000000020"];
/** Stopped items of the history: every 11th of its 200 runs that is not every 7th, all created on earlier days. */
const HISTORY_STOPPED = 16;
/** How many of the sample's stopped items ended before local midnight (in the first hour of a day); from their raw end times, not from the engine's counts. */
const sampleStoppedBeforeToday = (page: Page): Promise<number> =>
  page.evaluate(async (itemIds) => {
    const midnight = new Date();
    midnight.setHours(0, 0, 0, 0);
    let before = 0;
    for (const itemId of itemIds) {
      const reply = await (globalThis as unknown as { tokama: TokamaBridge }).tokama.query({ type: "item", itemId });
      if (!reply.ok) throw new Error(reply.error.message);
      const { outcome, createdAt } = reply.data.item;
      if ((outcome?.at ?? createdAt) < midnight.getTime()) before += 1;
    }
    return before;
  }, SAMPLE_STOPPED);

flow(
  "an empty Active list names the finished runs the range hides, and Show all time lists them",
  async (session) => {
    const { page, screenshot } = session;
    await session.resize(1200, 900);
    // Nothing is open, and every finished run is from yesterday or earlier.
    const range = page.locator(".range");
    expect(await segment(page, "Active").getAttribute("aria-checked")).toBe("true");
    expect(await range.inputValue()).toBe("today");
    const status = page.getByRole("status").filter({ hasText: "No active runs." });
    await status.waitFor();
    expect(await status.textContent()).toContain(`${HISTORY_ITEMS} finished runs from earlier are hidden by the range ‘Today’.`);
    expect(await page.locator(".range-hidden").count()).toBe(0);
    await screenshot("range-hidden-empty");

    await status.getByRole("button", { name: "Show all time" }).click();
    expect(await segment(page, "All").getAttribute("aria-checked")).toBe("true");
    expect(await range.inputValue()).toBe("all");
    await group(page, "Done all time").locator(".pl-row").first().waitFor();

    // The choice is remembered across a restart.
    const next = await session.restart();
    await next.page.locator(".range").waitFor();
    expect(await next.page.locator(".range").inputValue()).toBe("all");
    expect(await segment(next.page, "All").getAttribute("aria-checked")).toBe("true");
  },
  "history-only",
);

flow(
  "with open runs, the range shows on every tab and a quiet hint counts the finished runs it hides",
  async ({ page, screenshot, resize }) => {
    await resize(1200, 900);
    const range = page.locator(".range");
    expect(await segment(page, "Active").getAttribute("aria-checked")).toBe("true");
    await range.waitFor();
    for (const label of ["Needs you", "Done", "Failed", "All", "Active"]) {
      await segment(page, label).click();
      expect(await range.count(), label).toBe(1);
    }
    await page.locator(".pl-row").first().waitFor();

    // The hint equals what the Done and Failed counts gain when the range widens.
    const today = await finishedCount(page);
    await range.selectOption("all");
    await expect.poll(() => finishedCount(page)).toBeGreaterThan(today);
    const all = await finishedCount(page);
    await range.selectOption("today");
    await expect.poll(() => finishedCount(page)).toBe(today);
    const hint = page.locator(".range-hidden");
    await hint.waitFor();
    expect(await hint.textContent()).toMatch(/^\d+ hidden$/);
    // Stopped runs have no tab count of their own, and the hint counts them too: what Done and Failed gain, plus the
    // stopped ones that ended before today: the history's 16, plus the sample's stopped items, which are under an hour
    // old and so fall before today in the first hour after local midnight.
    expect(Number.parseInt((await hint.textContent()) ?? "", 10)).toBe(all - today + HISTORY_STOPPED + (await sampleStoppedBeforeToday(page)));
    await screenshot("range-hidden-hint");

    await hint.click();
    expect(await range.inputValue()).toBe("all");
    // Like Show all time on the empty list, it moves to All, where the finished runs are listed.
    expect(await segment(page, "All").getAttribute("aria-checked")).toBe("true");
    expect(await hint.count()).toBe(0);
    expect(await range.evaluate((el) => el === document.activeElement)).toBe(true);
  },
  "history",
);
