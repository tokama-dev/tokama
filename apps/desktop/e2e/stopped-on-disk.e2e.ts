// A stopped item that still has files on disk, in the real app on the sample engine: it shows as the
// last group of the Active tab and in the header on every tab, whatever the range, until Discard
// removes the files. The sample's Ask item was stopped with a worktree and a changed read copy.
import { expect } from "vitest";
import { drawer, flow, group, row, segment } from "./harness.js";

const TITLE = "Why are customer names cut at 40 characters?";
const GROUP = "Stopped · still on disk";

flow("a stopped item with files on disk is a group on the Active tab and words in the header, until Discard removes the files", async ({ page, resize, screenshot }) => {
  await resize(1440, 1000);
  const kept = group(page, GROUP);
  await kept.waitFor();
  const link = page.locator(".summary-on-disk");
  expect(await kept.locator(".pl-group-count").innerText()).toBe("1");
  expect(await link.innerText()).toBe("■ 1 stopped, still on disk");
  const line = row(page, TITLE);
  expect(await line.locator(".pl-facts").innerText()).toBe("no changes · worktree kept · tokama/00000020 · 1 read copy kept");
  expect(await line.locator(".pl-meta").innerText()).toContain("stopped at Answer, step 1 of 1");
  await screenshot("stopped-on-disk-1-group");

  // The words are on every tab; a click goes to Active, opens the group and focuses its name.
  await segment(page, "Done").click();
  expect(await kept.count()).toBe(0);
  expect(await link.innerText()).toBe("■ 1 stopped, still on disk");
  await link.click();
  expect(await segment(page, "Active").getAttribute("aria-pressed")).toBe("true");
  await kept.waitFor();
  expect(await kept.locator(".pl-group-toggle").evaluate((toggle) => toggle === document.activeElement)).toBe(true);

  // The group closes to one line with its count, and opens again.
  await kept.locator(".pl-group-toggle").click();
  expect(await row(page, TITLE).count()).toBe(0);
  expect(await kept.locator(".pl-group-toggle").innerText()).toContain("1");
  await screenshot("stopped-on-disk-2-closed");
  await kept.locator(".pl-group-toggle").click();
  await row(page, TITLE).waitFor();

  // Discard… opens the item with its question; the list keeps the row until the files are gone.
  await line.hover();
  await line.locator("xpath=..").getByRole("button", { name: /^Discard…/ }).click();
  const question = drawer(page).getByRole("group", { name: "Discard this work?" });
  await question.waitFor();
  expect(await row(page, TITLE).count()).toBe(1);
  await screenshot("stopped-on-disk-3-discard-question");
  await question.getByRole("button", { name: "Discard", exact: true }).click();
  await expect.poll(() => group(page, GROUP).count(), { message: "the group is gone", timeout: 20_000 }).toBe(0);
  expect(await row(page, TITLE).count()).toBe(0);
  await expect.poll(() => link.count(), { message: "the header words are gone" }).toBe(0);
  await screenshot("stopped-on-disk-4-discarded");
});
