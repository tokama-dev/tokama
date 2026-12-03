// A step that may edit files and ends with no change, in the real app on the sample engine: the
// card says "changed nothing" with the agent's own words and has no Approve; a note runs the step
// again; ending without a change stops the item (never done), and its result card and list row say so.
import { expect } from "vitest";
import { drawer, flow, openRow, segment } from "./harness.js";

const WAITING = "Make it better";
const ENDED = "Fix the impossible rounding rule";

flow("an attempt that changed nothing: the card has the agent's words, a note box and End without a change, and no Approve", async ({ page, resize, screenshot }) => {
  await resize(1440, 1000);
  await segment(page, "Needs you").click();
  await openRow(page, WAITING);
  const card = drawer(page).locator(".question-card");
  await card.waitFor();
  expect(await card.locator(".needs-you-question").innerText()).toContain("Local builder changed nothing");
  expect(await card.locator(".nothing-changed-facts").innerText()).toBe("Changed: nothing · 0 files · checks not run, there is nothing to check");
  expect(await card.locator(".said-headline").innerText()).toContain("I did not change anything");
  expect(await card.locator(".said-points li").count()).toBe(2);
  // No Approve and no plain Run again: there is nothing to approve.
  expect(await card.getByRole("button", { name: /Approve|Run again|no action/ }).count()).toBe(0);
  expect(await card.getByRole("button").allInnerTexts()).toEqual(["Send to Local builder", "End without a change", "Read Local builder’s full reply →"]);
  const send = card.getByRole("button", { name: "Send to Local builder" });
  expect(await send.isDisabled()).toBe(true);
  await screenshot("83-nothing-changed-card-drawer");

  await card.getByRole("textbox").fill("Speed up the orders list: it loads in 4 s.");
  await send.click();
  await expect.poll(() => drawer(page).locator(".after-text").innerText(), { message: "the note the step runs with" }).toContain("Speed up the orders list");
  expect(await drawer(page).locator(".question-card").count()).toBe(0);
});

flow("ending without a change stops the item: grey ■, nothing changed, never done", async ({ page, resize, screenshot }) => {
  await resize(1440, 1000);
  await segment(page, "Needs you").click();
  await openRow(page, WAITING);
  await drawer(page).locator(".question-card").waitFor();
  await drawer(page).getByRole("button", { name: "End without a change" }).click();
  const result = drawer(page).locator(".result-card");
  await result.waitFor();
  expect(await result.locator(".rc-label").first().textContent()).toBe("Ended · nothing changed");
  expect(await result.innerText()).toContain("Nothing changed · ended at Change");
  expect(await result.innerText()).toContain("the worktree is removed");
  expect(await result.getByRole("button", { name: /Approve|Finish|Merge/ }).count()).toBe(0);
  await screenshot("84-nothing-changed-ended-result");

  await segment(page, "All").click();
  const row = page.locator(`.pl-row[data-state="stopped"]`, { hasText: WAITING });
  await row.waitFor();
  expect(await row.innerText()).toContain("nothing changed · ended at Change, step 1 of 1");
  expect(await row.locator(".pl-mark").innerText()).toContain("stopped");
});

flow("the item that ended after nothing changed keeps what the agent said and starts new work from it", async ({ page, resize }) => {
  await resize(1440, 1000);
  await segment(page, "All").click();
  // The sample's stopped item is under an hour old: just after midnight it ended yesterday, out of Today.
  await page.locator(".range").selectOption("30d");
  await openRow(page, ENDED);
  const result = drawer(page).locator(".result-card");
  await result.waitFor();
  expect(await result.locator(".rc-label").first().textContent()).toBe("Ended · nothing changed");
  expect(await result.innerText()).toContain("No rule can do this");
  expect(await result.locator(".rc-points li").allInnerTexts()).toEqual(["I left the code as it was."]);
  // No Checked or Risk row: no check ran and nothing was reviewed.
  expect(await result.innerText()).not.toContain("Checked");
  expect(await result.innerText()).not.toContain("Risk");
  await result.getByRole("button", { name: "Start work from this…" }).click();
  await expect.poll(() => page.locator("textarea.np-text").inputValue(), { message: "New work starts from the task and the agent's words" }).toContain("Local builder changed nothing and said: No rule can do this");
});
