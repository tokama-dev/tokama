// Flags on a change, in the real app against the sample engine: the Quick change item waits for
// approval with four flags (two raise the risk), and the HTTP client upgrade is a done task with a
// commit whose dependency files carry the `deps` flag. The flags show on the Needs you row, the
// commit approval, the result card and above Finish, and a click cuts the Diff tab to the flag.
import { expect } from "vitest";
import { drawer, flow, openRow, segment } from "./harness.js";

const QUICK_CHANGE = "Log the warehouse id on sync failures";
const DEPENDENCIES = "Upgrade the HTTP client in orders-api";

flow("a commit approval shows what Tokama measured and its flags; a flag cuts the Diff tab to its files and lines, Escape ends the cut", async ({ page, resize, screenshot }) => {
  await resize(1200, 800);
  const rail = page.getByRole("navigation", { name: "App" });
  await rail.getByRole("button", { name: /^Needs you/ }).click();
  const waiting = page.locator(".nr-row", { hasText: QUICK_CHANGE });
  const marks = waiting.locator(".nr-flags");
  await expect.poll(() => marks.innerText(), { message: "the row's checks and flags" }).toContain("2 of 2 check commands passed");
  const line = (await marks.innerText()).replace(/\s+/g, " ");
  expect(line).toContain("raises the risk: Checks switched off 1");
  expect(line).toContain("raises the risk: Tests skipped 1");
  expect(line).not.toContain("Tests edited");
  expect(line).toContain("2 more flags");
  await screenshot("flags-needs-you-row");

  await waiting.getByRole("button", { name: /^Review the diff/ }).click();
  const panel = drawer(page);
  await expect.poll(() => panel.getByRole("tab", { name: "Diff" }).getAttribute("aria-selected")).toBe("true");
  // What Tokama measured is its own block, with the agent's words beside it.
  const measured = panel.locator(".measure-side", { hasText: "Tokama measured" });
  await measured.waitFor();
  const facts = (await measured.locator(".rc-row").allInnerTexts()).map((text) => text.replace(/\s+/g, " ").trim());
  expect(facts[0]).toContain("Checks ✓ passed: 2 of 2 check commands passed pnpm test, pnpm lint · run by Tokama on these files");
  expect(facts[1]).toContain("Changed 4 files +1,214 −311");
  expect(facts[2]).toContain("Risk ! warning: High");
  // The four flags, symbol and words and count, above the buttons.
  const flags = panel.locator(".flags-block");
  expect((await flags.locator(".flag-row").allInnerTexts()).map((text) => text.replace(/\s+/g, " ").trim())).toEqual([
    "! raises the risk: Checks switched off src/sync/worker.ts 1 line",
    "! raises the risk: Tests skipped src/sync/worker.test.ts 1 line",
    "flag: Tests edited src/sync/worker.test.ts 1 file",
    "flag: Files outside the approved plan docs/sync-dashboard.png, fixtures/warehouses.json 2 files",
  ]);
  await screenshot("flags-commit-approval");
  // Failed or not, Approve stays possible: it is the engineer's call.
  expect(await panel.getByRole("button", { name: "Approve and commit" }).isEnabled()).toBe(true);

  // A click cuts the Diff tab to that flag's lines; the chip says what is shown.
  await flags.getByRole("button", { name: /Checks switched off/ }).click();
  const chip = panel.locator(".dv-filter");
  await chip.waitFor();
  expect((await chip.innerText()).replace(/\s+/g, " ")).toContain("Checks switched off · 1 line in 1 file");
  await expect.poll(() => panel.locator(".dv-file").count(), { message: "only the flag's file" }).toBe(1);
  const flagged = panel.locator('.dv-row[data-flagged="true"]');
  await flagged.waitFor();
  expect((await flagged.innerText()).replace(/\s+/g, " ")).toContain("flagged line:");
  expect(await panel.locator(".dv-panel-head").innerText()).toContain("1 flagged line");
  await screenshot("flags-diff-cut");
  // Escape ends the cut and keeps the drawer.
  await page.keyboard.press("Escape");
  await chip.waitFor({ state: "detached" });
  expect(await panel.locator(".dv-file").count()).toBe(4);
  expect(await panel.count()).toBe(1);
  // "Show all 4 files" ends it as well.
  await flags.getByRole("button", { name: /Tests edited/ }).click();
  await chip.waitFor();
  await chip.getByRole("button", { name: "Show all 4 files" }).click();
  await chip.waitFor({ state: "detached" });
});

flow("a done item shows its flags on the result card and above Finish; a flag there opens the Diff tab cut to it", async ({ page, resize, screenshot }) => {
  await resize(1200, 800);
  await segment(page, "All").click();
  await page.locator(".range").selectOption("30d");
  await openRow(page, DEPENDENCIES);
  const card = drawer(page).getByRole("region", { name: "Result" });
  await card.waitFor();
  expect(await card.locator(".rc-side .rc-label").textContent()).toBe("Tokama measured");
  const flags = card.locator(".flags-block .flag-row");
  expect((await flags.allInnerTexts()).map((text) => text.replace(/\s+/g, " ").trim())).toEqual(["flag: Dependencies changed package.json, pnpm-lock.yaml 2 files"]);
  // "check commands" opens the Checks tab, where the commands Tokama ran are.
  await card.getByRole("button", { name: "check commands" }).click();
  expect(await drawer(page).getByRole("tab", { name: "Checks" }).getAttribute("aria-selected")).toBe("true");

  // The last look before the work leaves its branch.
  const above = drawer(page).locator(".finish-flags");
  await above.waitFor();
  expect((await above.innerText()).replace(/\s+/g, " ")).toContain("Before it leaves the branch");
  expect(await drawer(page).locator(".finish-split-main").isEnabled()).toBe(true);
  await screenshot("flags-finish");
  await above.getByRole("button", { name: /Dependencies changed/ }).click();
  expect(await drawer(page).getByRole("tab", { name: "Diff" }).getAttribute("aria-selected")).toBe("true");
  const chip = drawer(page).locator(".dv-filter");
  await chip.waitFor();
  expect((await chip.innerText()).replace(/\s+/g, " ")).toContain("Dependencies changed · 2 files");
  await expect.poll(() => drawer(page).locator(".dv-file").count(), { message: "the two dependency files" }).toBe(2);
  await page.keyboard.press("Escape");
  await chip.waitFor({ state: "detached" });
});
