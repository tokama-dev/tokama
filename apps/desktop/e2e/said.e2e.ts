// What a step's agent said, in the real app against the sample engine: a done row's third line
// and its tag, and the headline on the Output tab's closed line. The sample data is in
// apps/engine/src/sample/data.ts: "Fix the null check in cart totals" has a headline with three
// points, "Slow query on order_items" a headline that is a must-read, the failed item none, and
// the plan question of "Show the cart count in the page title" a must-read plan (its agent wrote
// no choice, reach and risk lines; "Reserve stock when an order is placed" has them, see plan-summary.e2e.ts).
import { expect } from "vitest";
import { drawer, flow, openRow, row, segment } from "./harness.js";

const WITH_POINTS = "Fix the null check in cart totals";
const MUST_READ = "Slow query on order_items";
const FAILED = "Upgrade the Postgres driver in orders-api";
const PLAN_QUESTION = "Show the cart count in the page title";

flow("a done row's third line is its agent's headline, with +N points or the read time after it; a failed row has none", async ({ page, resize, screenshot }) => {
  await segment(page, "All").click();
  await page.locator(".range").selectOption("30d");
  await row(page, WITH_POINTS).waitFor();

  const said = (title: string) => row(page, title).locator(".pl-said");
  await expect.poll(() => said(WITH_POINTS).locator(".pl-said-text").innerText()).toBe("Fixed the null check in cart totals: a line without a price now counts as 0.");
  expect(await said(WITH_POINTS).locator(".pl-said-tag").innerText()).toBe("+3 points");
  expect(await said(MUST_READ).locator(".pl-said-text").innerText()).toContain("A missing index on order_items(order_id) is the cause");
  expect(await said(MUST_READ).locator(".pl-said-tag").innerText()).toBe("read · 4 min");
  expect(await said(FAILED).count()).toBe(0);
  // The facts stay in their column, and the line sits under the row's second line.
  expect(await row(page, WITH_POINTS).locator(".pl-facts").innerText()).toContain("checks 3/3");
  const lines = await row(page, WITH_POINTS).evaluate((el) => {
    const top = (selector: string) => el.querySelector(selector)!.getBoundingClientRect().top;
    return { meta: top(".pl-meta"), said: top(".pl-said"), rowBottom: el.getBoundingClientRect().bottom, saidBottom: el.querySelector(".pl-said")!.getBoundingClientRect().bottom };
  });
  expect(lines.said).toBeGreaterThan(lines.meta);
  expect(lines.saidBottom).toBeLessThanOrEqual(lines.rowBottom + 0.5);

  // The long headline is cut with an ellipsis inside its row, which never scrolls sideways (the
  // list's own scroller is another matter and is not asserted here).
  const truncates = async () => {
    const box = await row(page, MUST_READ).evaluate((el) => {
      const text = el.querySelector<HTMLElement>(".pl-said-text")!;
      return { textScroll: text.scrollWidth, textClient: text.clientWidth, rowScroll: el.scrollWidth, rowClient: el.clientWidth };
    });
    expect(box.textScroll, "the headline is cut").toBeGreaterThan(box.textClient);
    expect(box.rowScroll, "the row does not scroll sideways").toBeLessThanOrEqual(box.rowClient + 1);
  };
  await truncates();
  await row(page, MUST_READ).evaluate((el) => el.scrollIntoView({ block: "start" }));
  await screenshot("12-list-said");
  // The macOS CI screen: the list is narrower there.
  await resize(1024, 642);
  await row(page, MUST_READ).evaluate((el) => el.scrollIntoView({ block: "start" }));
  await truncates();
  await screenshot("12-list-said-1024");
  await resize(1200, 800);
});

flow("a question about a plan opens with what its agent says: the headline in full and its read time", async ({ page, screenshot }) => {
  await segment(page, "Needs you").click();
  await openRow(page, PLAN_QUESTION);
  const line = drawer(page).locator(".needs-you .said-line");
  await expect.poll(() => line.innerText()).toMatch(/^Architect says\s+Set document\.title from the cart count in one effect in src\/CartBadge\.tsx\.\s+read · 1 min$/);
  await screenshot("12-question-said");
});

flow("the Output tab's closed line for a step says its headline", async ({ page, screenshot }) => {
  await segment(page, "All").click();
  await page.locator(".range").selectOption("30d");
  await openRow(page, WITH_POINTS);
  const panel = drawer(page);
  await expect.poll(() => panel.getByRole("tab", { name: "Output" }).getAttribute("aria-selected")).toBe("true");
  await expect.poll(() => panel.locator(".ot .sec-sum").first().innerText()).toBe("Fixed the null check in cart totals: a line without a price now counts as 0.");
  await screenshot("12-output-said");
});
