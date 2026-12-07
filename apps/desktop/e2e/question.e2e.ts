// An agent that asks a question, in the real app on the sample engine: the card shows the question
// and its suggested answers; a suggestion fills the reply box and sends nothing; Send runs the step
// again with the answer, in the same session; ending without an answer stops the item, and its
// result card keeps the question and offers "Start work from this…".
import { expect } from "vitest";
import { drawer, flow, later, openRow, segment } from "./harness.js";

const WAITING = "Rename the status export";
const STOPPED = "Make the order list faster";
const ANSWERED = "Add the restock list to orders-api";

flow("a question the agent asked: the card, a suggestion that only fills the box, and Send runs the step again", async ({ page, resize, screenshot }) => {
  await resize(1440, 1000);
  await segment(page, "Needs you").click();
  await openRow(page, WAITING);
  const card = drawer(page).locator(".question-card");
  await card.waitFor();
  expect(await card.locator(".needs-you-question").innerText()).toContain("Local builder asks before it goes on");
  expect(await card.locator(".question-text").innerText()).toBe("Which export do you mean, OrderStatus or PaymentStatus?");
  expect(await card.locator(".question-options button").allInnerTexts()).toEqual(["OrderStatus", "PaymentStatus", "Both, keep their names in sync"]);
  expect(await card.innerText()).toContain("Change runs again with your answer, in the same session");
  // No Approve and no Run again: a question is not a result.
  expect(await card.getByRole("button", { name: /Approve|again/ }).count()).toBe(0);
  const send = card.getByRole("button", { name: "Send to Local builder" });
  expect(await send.isDisabled()).toBe(true);
  await screenshot("80-question-card-drawer");

  // A suggestion fills the box and runs nothing; the box can be changed and Send takes what it holds.
  await card.getByRole("button", { name: "OrderStatus", exact: true }).click();
  const box = card.getByRole("textbox");
  expect(await box.inputValue()).toBe("OrderStatus");
  expect(await send.isDisabled()).toBe(false);
  expect(await drawer(page).locator(".question-card").count()).toBe(1);
  await box.fill("OrderStatus only. Leave PaymentStatus alone.");
  await send.click();
  await expect.poll(() => drawer(page).locator(".after-text").innerText(), { message: "the answer the step runs with" }).toContain("OrderStatus only. Leave PaymentStatus alone.");
  expect(await drawer(page).locator(".question-card").count()).toBe(0);
});

flow("the card in the full view stays a bar: at 800 px high the tabs and the first content still show below it, and the box and Send stay reachable", async ({ page, resize, screenshot }) => {
  await resize(1440, 800);
  await segment(page, "Needs you").click();
  await openRow(page, WAITING);
  await drawer(page).locator(".question-card").waitFor();
  await drawer(page).getByRole("button", { name: "Open full view" }).click();
  const full = page.locator(".expanded");
  const bar = full.locator(".ex-decision");
  // The agent's question opens in the wizard first; Later puts the card back in the bar.
  await later(page);
  await bar.locator(".question-card").waitFor();
  await screenshot("82-question-card-full-view-800");
  const bounds = await bar.boundingBox();
  const tabs = await full.getByRole("tablist").boundingBox();
  expect(bounds, "the bar").not.toBeNull();
  expect(tabs, "the tabs").not.toBeNull();
  // The bar takes less than 60 % of the window; the tabs are in view under it.
  expect(bounds!.height).toBeLessThanOrEqual(800 * 0.6);
  expect(tabs!.y + tabs!.height).toBeLessThanOrEqual(800);
  // The reply box and Send are reachable without leaving the bar.
  await bar.getByRole("textbox").fill("OrderStatus only.");
  const send = await bar.getByRole("button", { name: "Send to Local builder" }).boundingBox();
  expect(send !== null && send.y + send.height <= 800).toBe(true);
  // Send is not clipped by a scroll inside the card: it lies within the card's own box.
  const card = await bar.locator(".question-card").boundingBox();
  expect(card !== null && send !== null && send.y >= card.y && send.y + send.height <= card.y + card.height, "Send inside the card").toBe(true);
  const end = await bar.getByRole("button", { name: "End without answering" }).boundingBox();
  expect(card !== null && end !== null && end.y >= card.y && end.y + end.height <= card.y + card.height, "End inside the card").toBe(true);
  // Also with the card scrolled to the top: the actions are pinned, not at the end of the scroll.
  await bar.locator(".question-card").evaluate((element) => {
    element.scrollTop = 0;
  });
  const pinned = await bar.getByRole("button", { name: "Send to Local builder" }).boundingBox();
  expect(card !== null && pinned !== null && pinned.y + pinned.height <= card.y + card.height, "Send still inside the card at the top of its scroll").toBe(true);

  // A window too low for the whole card: the card scrolls inside and Send and End stay pinned at its foot.
  await resize(1440, 560);
  const cardBox = bar.locator(".question-card");
  const scrolls = await cardBox.evaluate((element) => {
    element.scrollTop = 0;
    return element.scrollHeight > element.clientHeight;
  });
  expect(scrolls, "the card scrolls inside at 560 px").toBe(true);
  const low = await cardBox.boundingBox();
  for (const name of ["Send to Local builder", "End without answering"]) {
    const button = await bar.getByRole("button", { name }).boundingBox();
    expect(low !== null && button !== null && button.y >= low.y && button.y + button.height <= low.y + low.height, `${name} inside the card at 560 px, scrolled to the top`).toBe(true);
  }
});

flow("an item stopped in the run that followed the answer: the card tells the stop, not the question of the attempt before it, and the attempts tell the answer as why it ran", async ({ page, resize }) => {
  await resize(1440, 1000);
  await segment(page, "All").click();
  await page.locator(".range").selectOption("30d");
  await openRow(page, ANSWERED);
  const result = drawer(page).locator(".result-card");
  await result.waitFor();
  expect(await result.innerText()).toContain("Stopped at Change");
  // The words of attempt 1 ("Nothing changed or tested") are a question's, not the result of the run that was stopped.
  expect(await result.innerText()).not.toContain("Nothing changed or tested");
  // The run that was stopped keeps its own words, and Checked warns instead of ticking the check that moved the branch.
  expect(await result.innerText()).toContain("Local builder said: Added restockList and its test; a full node --test run commits on the item branch.");
  // The answer is labelled as an answer to the agent that asked, not as a note.
  expect(await result.locator(".rc-note-given").innerText()).toBe("You answered the Local builder · at Change");
  const checked = result.locator(".rc-row", { has: page.locator("dt", { hasText: /^Checked$/ }) });
  expect(await checked.innerText()).toContain("the item stopped during these checks");
  expect(await checked.innerText()).not.toContain("✓");
  const how = result.getByRole("region", { name: "How it got here" });
  await how.getByRole("button", { name: "Show attempts ▾" }).click();
  await how.locator(".att-row").first().waitFor();
  expect(await how.locator(".att-row .att-why").allInnerTexts()).toEqual(["first run", "answered", "your answer · same session"]);
});

flow("ending a question without an answer stops the item, and its card keeps the question and offers new work from it", async ({ page, resize, screenshot }) => {
  await resize(1440, 1000);
  await segment(page, "Needs you").click();
  await openRow(page, WAITING);
  const card = drawer(page).locator(".question-card");
  await card.waitFor();
  await card.getByRole("button", { name: "End without answering" }).click();
  await expect.poll(() => drawer(page).innerText(), { message: "the item stopped" }).toContain("Stopped at Change");
  expect(await drawer(page).locator(".question-card").count()).toBe(0);

  // The item that was stopped before: the question and the suggestions stay on its result card.
  await segment(page, "All").click();
  // The sample's stopped item is under an hour old: just after midnight it ended yesterday, out of Today.
  await page.locator(".range").selectOption("30d");
  await openRow(page, STOPPED);
  const result = drawer(page).locator(".result-card");
  await result.waitFor();
  expect(await result.innerText()).toContain("asked, and got no answer");
  expect(await result.innerText()).toContain("Which list is slow, and how slow is it now?");
  expect(await result.innerText()).toContain("The export to CSV");
  await screenshot("81-question-stopped-result");
  await result.getByRole("button", { name: "Start work from this…" }).click();
  await expect.poll(() => page.locator("textarea.np-text").inputValue(), { message: "New work starts from the question" }).toBe("Make the order list faster.\n\nLocal builder asked: Which list is slow, and how slow is it now?\n- The orders page\n- The export to CSV");
});
