// Findings that end an item, in the real app on the sample engine: an investigation waits on
// "Done with these findings?" with the next step in a box under the cause; a follow-up runs the step
// again and the card comes back with the question, the answer and a "new" tag; Done ends the item as
// "findings delivered" and the finished investigation has no follow-up button. A finished Ask
// carries "Ask a follow-up…": the item runs again, finishes by itself again, and the button stays.
import { expect } from "vitest";
import { drawer, flow, openRow, row, segment } from "./harness.js";

const WAITING = "Card payments fail since the 14:02 deploy";
const ASKED = "How hard is it to add CSV export to orders?";
const FINISHED_INVESTIGATION = "Slow query on order_items";
/** The sample engine's tick (20 s by default) answers a follow-up; here it comes within a second or two. */
const FAST_TICK = { TOKAMA_SAMPLE_TICK_MS: "1000" };

flow(
  "an investigation's findings: Done, Ask a follow-up… with the answer on the card, then Done delivers them",
  async ({ page, resize, screenshot }) => {
    await resize(1440, 1000);
    await segment(page, "Needs you").click();
    // The row says the findings are ready and carries the next step.
    expect(await row(page, WAITING).innerText()).toContain("Findings are ready · Next: Put the retries back to 3");
    await openRow(page, WAITING);
    const card = drawer(page).locator(".findings-decision");
    await card.waitFor();
    expect(await card.locator(".needs-you-question").innerText()).toContain("Done with these findings?");
    expect(await card.locator(".said-line").innerText()).toContain("Card payments fail because the 14:02 deploy set the retries of the payments client to 0.");
    expect(await card.locator(".fe-next").innerText()).toContain("Put the retries back to 3 and watch the error rate for 15 minutes.");
    expect(await card.locator(".choices .btn").allInnerTexts()).toEqual(["Done", "Ask a follow-up…", "Stop", "Read the full report →"]);
    await screenshot("findings-1-card");

    await card.getByRole("button", { name: "Ask a follow-up…" }).click();
    expect(await card.locator(".question-then").innerText()).toBe("Challenge answers, in the same session · read-only");
    const send = card.getByRole("button", { name: /^Send to Investigator/ });
    expect(await send.isDisabled()).toBe(true);
    await card.getByRole("textbox").fill("Did any payment fail before the deploy?");
    await screenshot("findings-2-follow-up");
    await send.click();

    // The agent answers, and the same question comes back with the follow-up on the card.
    await expect.poll(() => drawer(page).locator(".findings-decision .fe-qa").count(), { message: "the card with the answer", timeout: 15_000 }).toBe(1);
    const again = drawer(page).locator(".findings-decision");
    expect(await again.locator(".fe-label").first().innerText()).toBe("Follow-ups · 1");
    expect(await again.locator(".fe-qa .fe-words").allInnerTexts()).toEqual(["Did any payment fail before the deploy?", "No: the same query for the day before the deploy shows no payment timeouts."]);
    expect(await again.locator(".fe-qa .fe-new").innerText()).toBe("new");
    // The cause and the next step are still those of the findings, not of the answer.
    expect(await again.locator(".said-line").innerText()).toContain("Card payments fail because the 14:02 deploy");
    expect(await again.locator(".fe-next-text").innerText()).toContain("Put the retries back to 3");
    expect(await again.locator(".sn-what").allInnerTexts()).toContain("no payment timeouts");
    await screenshot("findings-3-answered");

    await again.getByRole("button", { name: "Done", exact: true }).click();
    const result = drawer(page).locator(".result-card");
    await result.waitFor();
    expect(await result.locator(".rc-label").first().innerText()).toMatch(/^Done · findings delivered$/i);
    expect(await result.locator(".fe-next-text").innerText()).toContain("Put the retries back to 3");
    expect(await result.locator(".fe-label").first().innerText()).toBe("Follow-ups · 1");
    // The follow-up is told as a follow-up: not as a second attempt, not as a retry, and the approval is no check.
    const how = await result.getByRole("region", { name: "How it got here" }).locator(".how-line").innerText();
    expect(how).toContain("1 follow-up");
    expect(how).not.toMatch(/attempts|retries/);
    expect(await result.locator(".rc-row").filter({ hasText: /^Checked/ }).count()).toBe(0);
    // Its follow-ups were asked on the waiting card: no such button on the finished investigation.
    expect(await result.getByRole("button", { name: "Ask a follow-up…" }).count()).toBe(0);
    await screenshot("findings-4-delivered");
  },
  "sample",
  undefined,
  { env: FAST_TICK },
);

flow(
  "a finished Ask carries Ask a follow-up…: it answers, finishes by itself again, and the button stays",
  async ({ page, resize, screenshot }) => {
    await resize(1440, 1000);
    await segment(page, "Done").click();
    // The sample's finished items are hours old: just after midnight they ended yesterday, out of Today.
    await page.locator(".range").selectOption("30d");
    await openRow(page, ASKED);
    const card = drawer(page).locator(".result-card");
    await card.waitFor();
    expect(await card.locator(".rc-label").first().innerText()).toMatch(/^Done · findings delivered$/i);
    await card.getByRole("button", { name: "Ask a follow-up…" }).click();
    await card.getByRole("textbox").fill("Which release added the list cursor?");
    await screenshot("findings-5-ask-follow-up");
    await card.getByRole("button", { name: /^Send to / }).click();

    // The item runs while the agent answers, then it is done again with the follow-up on its card.
    await expect.poll(() => drawer(page).locator(".result-card .fe-qa").count(), { message: "the finished card with the answer", timeout: 15_000 }).toBe(1);
    const again = drawer(page).locator(".result-card");
    // The card is redrawn as the item runs and ends again: each read waits for what it expects.
    await expect.poll(() => again.locator(".fe-label").first().innerText(), { message: "the follow-up count", timeout: 15_000 }).toBe("Follow-ups · 1");
    await expect.poll(() => again.locator(".fe-qa .fe-words").first().innerText(), { message: "the question on the card", timeout: 15_000 }).toBe("Which release added the list cursor?");
    await expect.poll(() => again.locator(".rc-label").first().innerText(), { message: "the card done again", timeout: 15_000 }).toMatch(/^Done · findings delivered$/i);
    await expect.poll(() => again.getByRole("button", { name: "Ask a follow-up…" }).count(), { message: "the button stays", timeout: 15_000 }).toBe(1);
    // The row says how many follow-ups, and keeps the next step.
    await drawer(page).getByRole("button", { name: "Close" }).click();
    await expect.poll(() => row(page, ASKED).innerText(), { message: "the row with the follow-up count", timeout: 15_000 }).toContain("findings delivered · 1 follow-up");
    await screenshot("findings-6-ask-answered");
  },
  "sample",
  undefined,
  { env: FAST_TICK },
);

flow("a finished investigation that waited for you has no Ask a follow-up… button", async ({ page, resize }) => {
  await resize(1440, 1000);
  await segment(page, "Done").click();
  await page.locator(".range").selectOption("30d");
  await openRow(page, FINISHED_INVESTIGATION);
  const card = drawer(page).locator(".result-card");
  await card.waitFor();
  expect(await card.getByRole("button", { name: "Ask a follow-up…" }).count()).toBe(0);
});
