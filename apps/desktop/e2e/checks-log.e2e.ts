// The Checks and Log tabs in the real app, in the drawer and in the expanded view, on the sample
// failed item: each attempt's check commands with the end of their output, and the Log tab's
// step picker (its lines are in live-log.e2e.ts). Window sizes match the design's frames.
import { expect } from "vitest";
import { drawer, flow, openRow, segment } from "./harness.js";

const FAILED = "Upgrade the Postgres driver in orders-api";
const INVESTIGATION = "Slow query on order_items";

flow("shows the Checks and Log tabs in the drawer: commands per attempt, a failed one unfolded, and the Log's step picker",async ({ page, resize, screenshot }) => {
  await resize(1440, 900);
  await segment(page, "Failed").click();
  await page.locator(".range").selectOption("30d");
  await openRow(page, FAILED);
  const panel = drawer(page);
  await panel.getByRole("heading", { name: FAILED }).waitFor();
  // The failed item left its worktree: Diff shows what it changed.
  await expect.poll(() => panel.getByRole("tab").allInnerTexts(), { message: "the drawer's tabs" }).toEqual(["Steps", "Output", "Diff", "Checks", "Log"]);

  // The sample's agent got two extra variables: the Steps tab names them, never their values.
  await panel.getByRole("tab", { name: "Steps" }).click();
  expect(await panel.locator(".step-env").allInnerTexts()).toEqual(["Agent got these extra environment variables: AZURE_CONFIG_DIR, KUBECONFIG"]);

  await panel.getByRole("tab", { name: "Checks" }).click();
  const attempts = panel.locator(".ck > .sec-wrap > .sec-list > .sec");
  await expect.poll(() => attempts.count(), { message: "three attempts" }).toBe(3);
  const lines = attempts.locator(":scope > .sec-h > .sec-head");
  expect(await lines.locator(".sec-name").allInnerTexts()).toEqual(["Attempt 1", "Attempt 2 · fresh session", "Attempt 3 · fresh session"]);
  // The newest attempt that has results is open; the older ones are folded lines.
  expect(await lines.evaluateAll((all) => all.map((line) => line.getAttribute("aria-expanded")))).toEqual(["false", "false", "true"]);
  const first = attempts.first();
  await lines.first().click();
  await first.locator(".ck-lines").first().waitFor();
  // The failed check opens with its output; the passed one is folded.
  expect(await first.locator(".ck-check .sec-head").evaluateAll((all) => all.map((line) => line.getAttribute("aria-expanded")))).toEqual(["true", "false"]);
  expect(await first.locator(".ck-cap").innerText()).toMatch(/^Last 40 of \d+ lines · \d+ KB$/);
  const output = await first.locator(".ck-lines").first().innerText();
  expect(output).toContain('"<script>alert(1)</script>"');
  expect(output).not.toContain("\u001b");
  expect(await panel.locator("script").count()).toBe(0);
  // The sample has no files: Open the file says why, in place.
  await first.getByRole("button", { name: "Open the file" }).click();
  await expect.poll(() => first.locator(".open-file-problem").innerText()).toContain("no saved files");
  await screenshot("40-drawer-checks");

  // The Log tab picks one step at a time; this sample item saved no lines, and the tab says so.
  await panel.getByRole("tab", { name: "Log" }).click();
  await expect.poll(() => panel.locator(".lg-step").count(), { message: "a button per agent step" }).toBeGreaterThan(0);
  await expect.poll(() => panel.locator(".term-empty").innerText(), { message: "the empty log" }).toBe("No lines yet.");
  expect(await panel.locator("script").count()).toBe(0);
});

flow("opens a done item on its Output: one closed line per step with what it says, and no agent text until a line is opened", async ({ page, resize, screenshot }) => {
  await resize(1440, 900);
  await segment(page, "Done").click();
  await page.locator(".range").selectOption("30d");
  await openRow(page, "Fix the null check in cart totals");
  const panel = drawer(page);
  await panel.getByRole("heading", { name: "Fix the null check in cart totals" }).waitFor();
  await expect.poll(() => panel.getByRole("tab", { name: "Output" }).getAttribute("aria-selected")).toBe("true");
  const lines = panel.locator(".ot .sec-head");
  await expect.poll(() => lines.count()).toBeGreaterThan(0);
  expect(await panel.locator(".step-output-text").count()).toBe(0);
  await screenshot("8-output-done");
  await lines.first().click();
  await panel.locator(".step-output-text").first().waitFor();
});

flow("shows the Checks and Log tabs in the expanded view, and no Checks tab on an item that changes no repo", async ({ page, resize, screenshot }) => {
  await resize(1440, 1120);
  await segment(page, "Failed").click();
  await page.locator(".range").selectOption("30d");
  await openRow(page, FAILED);
  await drawer(page).getByRole("heading", { name: FAILED }).waitFor();
  await drawer(page).getByRole("button", { name: "Open full view" }).click();
  const full = page.locator(".expanded");
  await full.getByRole("heading", { name: FAILED, level: 1 }).waitFor();
  await expect.poll(() => full.getByRole("tab").allInnerTexts(), { message: "the full view's tabs" }).toEqual(["Steps", "Output", "Diff", "Checks", "Log"]);

  await full.getByRole("tab", { name: "Checks" }).click();
  const attempts = full.locator(".ck > .sec-wrap > .sec-list > .sec");
  await attempts.nth(1).locator(":scope > .sec-h > .sec-head").click();
  await attempts.nth(1).locator(".ck-check .sec-facts").first().waitFor();
  expect(await attempts.nth(1).locator(".ck-check .sec-facts").first().innerText()).toBe("exit 1 · 1 m 58 s");
  await full.locator(".ck-lines").first().waitFor();
  await screenshot("42-expanded-checks");

  await resize(1440, 1100);
  await full.getByRole("tab", { name: "Log" }).click();
  await full.locator(".lg .term").waitFor();
  expect(await full.locator(".lg-step").count()).toBeGreaterThan(0);
  await screenshot("43-expanded-log");

  // An investigation changes no repo: Steps, Output and Log only.
  await page.keyboard.press("Escape");
  await segment(page, "Done").click();
  await openRow(page, INVESTIGATION);
  await drawer(page).getByRole("heading", { name: INVESTIGATION }).waitFor();
  expect(await drawer(page).getByRole("tab").allInnerTexts()).toEqual(["Steps", "Output", "Log"]);
});
