// Two things happy-dom cannot show, checked in the real app:
// - a dialog puts the cursor in the field its screen marked, not on the ✕ that showModal() picks first;
// - a tab picked in the 420 px drawer brings its panel into view, also when the panel loads after the pick.
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect } from "vitest";
import { drawer, flow, openRow, segment, sidebarRow } from "./harness.js";

const TITLE = "Add order export endpoint";

flow(
  "Add repo starts in the id field and Edit repo in the base branch, not on the close button",
  async ({ app, page, tmp }) => {
    const folder = join(tmp, "billing-api");
    mkdirSync(folder);
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: folder });
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "-m", "first"], { cwd: folder });
    writeFileSync(join(folder, "package.json"), JSON.stringify({ scripts: { test: "vitest run" } }));
    writeFileSync(join(folder, "pnpm-lock.yaml"), "");
    await app.evaluate(({ dialog }, path) => {
      (dialog as { showOpenDialog: unknown }).showOpenDialog = async () => ({ canceled: false, filePaths: [path] });
    }, folder);
    const focused = () => page.evaluate(() => `${document.activeElement?.tagName}#${document.activeElement?.id}`);
    await page.getByRole("region", { name: "Get started" }).waitFor();
    await page.getByRole("button", { name: "+ Add repo" }).click();
    const add = page.getByRole("dialog", { name: "Add repo" });
    await add.waitFor();
    await expect.poll(focused, { message: "the id field has the cursor" }).toBe(`INPUT#${await add.getByLabel("Id", { exact: true }).getAttribute("id")}`);
    await add.getByRole("button", { name: "Add repo", exact: true }).click();
    await add.waitFor({ state: "detached" });
    await sidebarRow(page, "billing-api").waitFor();

    await page.getByRole("button", { name: "Actions for billing-api" }).click();
    await page.getByRole("menuitem", { name: /^Edit…/ }).click();
    const edit = page.getByRole("dialog", { name: "Edit repo" });
    await edit.waitFor();
    await expect.poll(() => page.evaluate(() => document.activeElement?.classList.contains("combobox-trigger")), { message: "the base branch has the cursor" }).toBe(true);
  },
  "real",
);

for (const height of [760, 600]) {
  flow(`a tab picked in the drawer brings its panel into view at 1280 x ${height}`, async ({ page, resize }) => {
    await resize(1280, height);
    await segment(page, "Needs you").click();
    await openRow(page, TITLE);
    const card = drawer(page).locator(".needs-you");
    await card.waitFor();
    // The tab strip sits in the top half of the drawer once the panel has loaded, or the drawer is scrolled to its
    // end (a short panel cannot lift the strip further), whichever way the tab was picked.
    const stripInTopHalf = () =>
      page.evaluate(() => {
        const box = document.querySelector(".drawer") as HTMLElement;
        const strip = document.querySelector(".drawer-tabs") as HTMLElement;
        const atEnd = box.scrollTop + box.clientHeight >= box.scrollHeight - 1;
        return atEnd || strip.getBoundingClientRect().top - box.getBoundingClientRect().top < box.clientHeight / 2;
      });
    await card.getByRole("button", { name: "See the whole output →" }).click();
    await expect.poll(() => drawer(page).locator(".ck-group").count(), { message: "the Checks panel loaded" }).toBeGreaterThan(0);
    await expect.poll(stripInTopHalf, { message: "after See the whole output" }).toBe(true);

    await drawer(page).getByRole("tab", { name: "Steps" }).click();
    await page.evaluate(() => ((document.querySelector(".drawer") as HTMLElement).scrollTop = 0));
    await drawer(page).getByRole("tab", { name: "Log" }).click();
    await expect.poll(stripInTopHalf, { message: "after the Log tab" }).toBe(true);
  });
}
