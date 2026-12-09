// The expanded item view in the real app: ⤢ opens the drawer's item in the whole main area, ⤡ or
// Esc brings the drawer back on the same item. Window sizes match the design's frames.
import { expect } from "vitest";
import type { Locator } from "playwright-core";
import { drawer, flow, later, openFullRow, openRow, pressEscape, row, segment, sidebarRow } from "./harness.js";

// The plan whose agent wrote no choice, reach and risk lines: its card and its Output tab show the plan as text.
const PLAN_APPROVAL = "Show the cart count in the page title";
const QUICK_CHANGE = "Log the warehouse id on sync failures";
const SAMPLE_DONE = "Fix the null check in cart totals";

flow("expands an item from the drawer header, and Esc brings back the list with the drawer on the same item and tab", async ({ page, resize, screenshot }) => {
  await resize(1440, 900);
  await segment(page, "Needs you").click();
  await openRow(page, PLAN_APPROVAL);
  await drawer(page).getByRole("heading", { name: PLAN_APPROVAL }).waitFor();
  await drawer(page).getByRole("tab", { name: "Output" }).click();
  await screenshot("30-expanded-entry-drawer");

  await drawer(page).getByRole("button", { name: "Open full view" }).click();
  const full = page.locator(".expanded");
  await full.getByRole("heading", { name: PLAN_APPROVAL, level: 1 }).waitFor();
  await drawer(page).waitFor({ state: "detached" });
  // The sidebar stays; the list and its header are gone.
  expect(await page.getByRole("complementary", { name: "Sidebar" }).isVisible()).toBe(true);
  expect(await page.locator(".main-header").count()).toBe(0);
  expect(await full.getByRole("tab", { name: "Output" }).getAttribute("aria-selected")).toBe("true");
  expect(await full.locator(".ex-back").innerText()).toBe("← All work");
  expect(await page.evaluate(() => document.activeElement?.classList.contains("expanded"))).toBe(true);

  await pressEscape(page);
  await full.waitFor({ state: "detached" });
  await drawer(page).getByRole("heading", { name: PLAN_APPROVAL }).waitFor();
  expect(await drawer(page).getByRole("tab", { name: "Output" }).getAttribute("aria-selected")).toBe("true");
  expect(await page.evaluate(() => document.activeElement?.classList.contains("drawer"))).toBe(true);
  expect(await page.locator('.pl-row[aria-current="true"] .pl-title').innerText()).toBe(PLAN_APPROVAL);
  await screenshot("31-expanded-back-to-drawer");

  // ⤡ does the same as Esc.
  await drawer(page).getByRole("button", { name: "Open full view" }).click();
  await full.getByRole("button", { name: /^Close full view/ }).click();
  await drawer(page).getByRole("heading", { name: PLAN_APPROVAL }).waitFor();
});

flow("approves a plan from the expanded view: the plan reads as a document and Approve stays in view while it scrolls", async ({ page, resize, screenshot }) => {
  await resize(1440, 1240);
  await segment(page, "Needs you").click();
  await openRow(page, PLAN_APPROVAL);
  const plan = drawer(page).getByRole("region", { name: "Plan · what Architect wrote" });
  await expect.poll(() => plan.innerText(), { message: "the plan in the drawer" }).toContain("Reset the title to the shop name");
  // One expand button, in the drawer header; the card and the Output tab have none.
  expect(await drawer(page).getByRole("button", { name: "Open full view" }).count()).toBe(1);
  expect(await drawer(page).getByRole("button", { name: "Open output in full view" }).count()).toBe(0);
  await drawer(page).getByRole("tab", { name: "Output" }).click();
  await drawer(page).getByRole("button", { name: "Open full view" }).click();

  const full = page.locator(".expanded");
  const doc = full.locator('.ot-step[aria-label="Plan step · output"]');
  await expect.poll(() => doc.locator(".step-output-text").innerText(), { message: "the plan in the full view" }).toContain("Reset the title to the shop name in CartBadge.reset");
  expect(await full.getByRole("tab", { name: "Output" }).getAttribute("aria-selected")).toBe("true");
  expect(await doc.locator(".ot-link").allInnerTexts()).toEqual(["Plan: show the cart count in the page title", "Changes", "Tests", "Risks"]);
  // The agent chips carry the app's own tool icons, which are files of the app itself, never engine text.
  expect(await doc.locator("a, script, img:not(.backend-mark)").count()).toBe(0);
  for (const src of await doc.locator("img.backend-mark").evaluateAll((imgs) => imgs.map((img) => img.getAttribute("src") ?? ""))) expect(src).toMatch(/^file:\/\/\/.*\/renderer\/assets\/[\w.-]+\.svg$/);
  // About 75 characters a line.
  const width = await doc.locator(".ot-doc").evaluate((el) => el.getBoundingClientRect().width);
  expect(width).toBeLessThanOrEqual(820);
  await screenshot("32-expanded-plan");

  // On a short window the page scrolls under the decision bar, which stays at the top.
  await resize(1440, 640);
  await full.evaluate((el) => el.scrollTo(0, el.scrollHeight));
  const approve = full.locator(".ex-decision").getByRole("button", { name: "Approve and start Build", exact: true });
  const box = await approve.boundingBox();
  expect(box !== null && box.y >= 0 && box.y + box.height <= 640, "Approve is inside the window").toBe(true);
  await screenshot("33-expanded-plan-scrolled");

  await approve.click();
  await full.locator(".ex-decision").waitFor({ state: "detached" });
  // The item runs on, still in the full view.
  await expect.poll(() => full.locator(".drawer-state").innerText(), { message: "the item runs again" }).toContain("running");
});

flow("shows a change approval side by side in a wide window and unified at 1100 wide", async ({ page, resize, screenshot }) => {
  await resize(1440, 860);
  await segment(page, "Needs you").click();
  await openRow(page, QUICK_CHANGE);
  await drawer(page).getByRole("table", { name: "Unified diff of src/sync/worker.ts" }).waitFor();
  await drawer(page).getByRole("button", { name: "Open diff in full view" }).click();

  const full = page.locator(".expanded");
  const split = full.getByRole("table", { name: "Side-by-side diff of src/sync/worker.ts" });
  await split.waitFor();
  expect(await full.getByRole("tab", { name: "Diff" }).getAttribute("aria-selected")).toBe("true");
  expect(await split.getByRole("columnheader").allInnerTexts()).toEqual(["BEFORE · DEVELOP", "AFTER · WORKTREE"]);
  // The file list sits left of the file.
  const list = await full.getByRole("list", { name: "Changed files" }).boundingBox();
  const file = await split.boundingBox();
  expect(list !== null && file !== null && list.x + list.width <= file.x).toBe(true);
  await screenshot("34-expanded-diff-side-by-side");

  await resize(1100, 1080);
  const unified = full.getByRole("table", { name: "Unified diff of src/sync/worker.ts" });
  await unified.waitFor();
  expect(await full.locator(".dv-switch").innerText()).toBe("Unified · too narrow for side by side");
  const listBelow = await full.getByRole("list", { name: "Changed files" }).boundingBox();
  const fileBelow = await unified.boundingBox();
  expect(listBelow !== null && fileBelow !== null && listBelow.y + listBelow.height <= fileBelow.y, "the file list moves above the diff").toBe(true);
  await screenshot("35-expanded-diff-unified-1100");

  await resize(1440, 860);
  await split.waitFor();
});

flow("shows a done item with Finish and its steps' outputs folded", async ({ page, resize, screenshot }) => {
  await resize(1440, 760);
  await segment(page, "Done").click();
  await page.locator(".range").selectOption("30d");
  await openRow(page, SAMPLE_DONE);
  await drawer(page).getByRole("button", { name: "Open full view" }).click();
  const full = page.locator(".expanded");
  await full.getByRole("region", { name: "Finish" }).waitFor();
  // The card in the full view has the Changed and Risk rows beside the facts.
  expect(await full.getByRole("region", { name: "Result" }).locator(".rc-row").allInnerTexts().then((rows) => rows.map((row) => row.replace(/\s+/g, " ").trim()).filter((row) => /^(Changed|Risk)/.test(row)))).toEqual([
    "Changed 2 files +14 −3 · 1 new test file",
    "Risk Low · 17 changed lines, checks passed, no review step",
  ]);
  // An item that has ended opens on its output; the Steps tab keeps each attempt's output folded.
  expect(await full.getByRole("tab", { name: "Output" }).getAttribute("aria-selected")).toBe("true");
  await full.getByRole("tab", { name: "Steps" }).click();
  const output = full.locator(".attempt-output");
  expect(await output.locator("[aria-expanded]").getAttribute("aria-expanded")).toBe("false");
  await screenshot("36-expanded-done");
  await output.locator("[aria-expanded]").click();
  await expect.poll(() => output.locator(".step-output-text").innerText(), { message: "the unfolded output" }).toContain("Fixed the null check");
});

flow("reads a plan in the reader from Read the plan and from Show full plan: Esc goes back to where it was, and Approve works from the bar", async ({ page, resize, screenshot }) => {
  const full = page.locator(".expanded");
  const reader = full.getByRole("region", { name: "Reader" });
  const readerText = () => reader.locator(".step-output-text").innerText();

  // From the Needs you page: the reader replaces the list; Esc brings the list back with focus on the button.
  await resize(1200, 900);
  await page.getByRole("navigation", { name: "App" }).getByRole("button", { name: /^Needs you/ }).click();
  const read = page.getByRole("button", { name: `Read the plan: ${PLAN_APPROVAL}` });
  await read.click();
  await expect.poll(readerText, { message: "the plan in the reader" }).toContain("Reset the title to the shop name in CartBadge.reset");
  expect(await full.locator(".ex-back").innerText()).toBe("← Needs you");
  expect(await full.getByRole("tab").count()).toBe(0);
  await screenshot("9-reader-from-needs-you");
  await pressEscape(page);
  await full.waitFor({ state: "detached" });
  expect(await drawer(page).count()).toBe(0);
  await expect.poll(() => page.evaluate(() => document.activeElement?.getAttribute("aria-label")), { message: "focus on the Read button" }).toBe(`Read the plan: ${PLAN_APPROVAL}`);

  // From the drawer: the card's link; the Output tab is not selected under it, and Esc returns to the same tab.
  await page.getByRole("navigation", { name: "App" }).getByRole("button", { name: "Board" }).click();
  await resize(1200, 700);
  await segment(page, "Needs you").click();
  await openRow(page, PLAN_APPROVAL);
  await drawer(page).getByRole("button", { name: "Show full plan" }).click();
  await expect.poll(readerText, { message: "the plan in the reader" }).toContain("Reset the title to the shop name in CartBadge.reset");
  expect(await full.getByRole("tab").count()).toBe(0);
  expect(await full.locator(".ex-back").innerText()).toBe("← All work");
  // About 72 characters a line at the reading size.
  const doc = reader.locator(".ot-doc");
  expect(await doc.evaluate((el) => getComputedStyle(el.querySelector(".step-text")!).fontSize)).toBe("15px");
  expect(await doc.evaluate((el) => el.getBoundingClientRect().width)).toBeLessThanOrEqual(820);
  await resize(1200, 1024);
  await screenshot("9-reader");
  await resize(1024, 800);
  expect(await doc.evaluate((el) => el.getBoundingClientRect().right <= window.innerWidth), "the document fits the window").toBe(true);
  await screenshot("9-reader-1024");

  await full.getByRole("button", { name: "All of this item: Steps, Output, Log →" }).click();
  await expect.poll(() => full.getByRole("tab", { name: "Output" }).getAttribute("aria-selected"), { message: "the Output tab after All of this item" }).toBe("true");
  await pressEscape(page);
  await drawer(page).getByRole("heading", { name: PLAN_APPROVAL }).waitFor();

  await drawer(page).getByRole("tab", { name: "Steps" }).click();
  await resize(1200, 700);
  await drawer(page).getByRole("button", { name: "Show full plan" }).click();
  await reader.waitFor();
  await pressEscape(page);
  await drawer(page).getByRole("heading", { name: PLAN_APPROVAL }).waitFor();
  expect(await drawer(page).getByRole("tab", { name: "Steps" }).getAttribute("aria-selected")).toBe("true");
  expect(await drawer(page).getByRole("tab", { name: "Output" }).getAttribute("aria-selected")).toBe("false");

  // Approve from the pinned bar; the document stays.
  await drawer(page).getByRole("button", { name: "Show full plan" }).click();
  await reader.waitFor();
  await full.locator(".ex-decision").getByRole("button", { name: "Approve and start Build", exact: true }).click();
  await full.locator(".ex-decision").waitFor({ state: "detached" });
  expect(await readerText()).toContain("Reset the title to the shop name in CartBadge.reset");
});

flow("shows a running item's header in the full view: the agent's badge, the state line in words and the step track", async ({ page, resize, screenshot }) => {
  await resize(1440, 900);
  await openRow(page, "Paginate the orders list");
  await drawer(page).getByRole("button", { name: "Open full view" }).click();
  const full = page.locator(".expanded");
  await full.locator(".activity .ag-badge").waitFor();
  // The badge is the header's only running mark; the state line says it in words, with the time in one piece.
  expect(await full.locator("[data-breathe='true']").count()).toBe(1);
  await expect.poll(() => full.locator(".drawer-state").innerText()).toMatch(/^running · Build, step 2 of \d · \d+ m \d\d s( · ~[\d.]+% of weekly limit)?( · [\d.]+[kM]? tokens)?$/);
  expect(await full.locator(".drawer-state .mark").count()).toBe(0);
  expect(
    await full.locator(".drawer-state .drawer-time").evaluate((el) => {
      const range = document.createRange();
      range.selectNodeContents(el.lastChild!);
      return range.getClientRects().length;
    }),
  ).toBe(1);
  await screenshot("37-expanded-running-header");
});

// The plan with an Unsure choice and two risks (apps/engine/src/sample/data.ts).
const UNSURE_PLAN = "Reserve stock when an order is placed";
const squash = (text: string) => text.replace(/\s+/g, " ").trim();
const barButtons = async (bar: Locator) => (await bar.locator(".choices .btn").allInnerTexts()).map(squash);

flow("a Needs you card opens the full decision view at once: the steps said once, the bar asks once, Answer N leads, the risks sit beside Approve", async ({ page, resize, screenshot }) => {
  await resize(1440, 900);
  await page.getByRole("navigation", { name: "App" }).getByRole("button", { name: /^Needs you/ }).click();
  const card = page.locator(".nr-row", { hasText: UNSURE_PLAN });
  await card.locator(".nr-title").click();
  const full = page.locator(".expanded");
  await full.getByRole("heading", { name: UNSURE_PLAN, level: 1 }).waitFor();
  // No drawer step, and the page the card came from is named. The question wizard opens by itself; Later puts the bar in its place.
  expect(await drawer(page).count()).toBe(0);
  expect(await full.locator(".ex-back").innerText()).toBe("← Needs you");
  await later(page);
  // The header names the steps once: the step track says Plan needs you, and no second state line repeats it.
  expect(await full.locator(".ex-heading .track").count()).toBe(1);
  expect(await full.locator(".ex-heading .track").innerText()).toContain("needs you");
  expect(await full.locator(".ex-heading .drawer-state").count()).toBe(0);
  // The bar asks the question and never repeats the plan's headline or says "Architect says".
  const bar = full.locator(".ex-decision");
  await expect.poll(() => bar.locator(".needs-you-question").innerText(), { message: "the bar's question" }).toContain("Build it this way?");
  expect(await bar.locator(".said-line, .said-who").count()).toBe(0);
  expect(await bar.innerText()).not.toContain("Reserve stock at checkout and release it");
  // Answer 1 is the filled button; Approve stays, outlined, at the end, with the risks in a box beside it.
  expect(await barButtons(bar)).toEqual(["Answer 1 →", "Change the plan…", "Stop", "Approve and start Build"]);
  expect((await bar.locator(".btn-primary").allInnerTexts()).map(squash)).toEqual(["Answer 1 →"]);
  expect(await bar.locator(".risks-box-title").innerText()).toBe("By approving you accept · 2");
  expect(await bar.locator(".risks-box li").allInnerTexts()).toEqual(["!\nThe reserve call adds a network hop to checkout.", "!\nThe migration adds a table; DROP TABLE undoes it."]);
  expect(await bar.locator(".choices-approve > *").evaluateAll((nodes) => nodes.map((node) => node.className.split(" ")[0]))).toEqual(["risks-box", "btn"]);
  await screenshot("expanded-decide-bar");

  // Answer 1 opens the wizard on the question again; Later brings the bar back.
  await bar.getByRole("button", { name: /^Answer 1/ }).click();
  await full.locator(".wizard").waitFor();
  await later(page);

  // Esc returns to the list: the page has no drawer to return to.
  await pressEscape(page);
  await full.waitFor({ state: "detached" });
  expect(await drawer(page).count()).toBe(0);
  await card.waitFor();
});

flow("a work list row that waits for you opens the full view, and Esc brings the drawer back; the other rows keep the drawer", async ({ page, resize, screenshot }) => {
  await resize(1440, 900);
  await segment(page, "Needs you").click();
  const waiting = row(page, UNSURE_PLAN);
  // "Answer 1 →" is on the row without hovering it.
  const answer = page.locator(".pl-row-wrap", { has: waiting }).locator(".answer-btn");
  expect(squash(await answer.innerText())).toBe("Answer 1 →");
  await screenshot("expanded-decide-row");
  await openFullRow(page, UNSURE_PLAN);
  const full = page.locator(".expanded");
  expect(await drawer(page).count()).toBe(0);
  expect(await full.locator(".ex-back").innerText()).toBe("← All work");
  await later(page);
  await pressEscape(page);
  await full.waitFor({ state: "detached" });
  await drawer(page).getByRole("heading", { name: UNSURE_PLAN }).waitFor();

  // The button opens the same view with the question wizard.
  await drawer(page).getByRole("button", { name: "Close" }).click();
  await answer.click();
  await full.getByRole("heading", { name: UNSURE_PLAN, level: 1 }).waitFor();
  await later(page);
  await pressEscape(page);
  await full.waitFor({ state: "detached" });

  // A row that runs opens the drawer, as before.
  await segment(page, "All").click();
  await openRow(page, "Paginate the orders list");
  expect(await page.locator(".expanded").count()).toBe(0);
});

flow("Answer N pulses once when it arrives and never with reduced motion; its words carry the meaning either way", async ({ page, resize }) => {
  await resize(1440, 900);
  await segment(page, "Needs you").click();
  const answer = page.locator(".pl-row-wrap", { has: row(page, UNSURE_PLAN) }).locator(".answer-btn");
  await answer.waitFor();
  const motion = () => answer.evaluate((el) => ({ name: getComputedStyle(el).animationName, count: getComputedStyle(el).animationIterationCount, ring: el.getAttribute("data-ring") }));
  // One pulse, not the three of a chip that rises in.
  expect(await motion()).toEqual({ name: "tk-ring", count: "1", ring: "once" });
  await page.emulateMedia({ reducedMotion: "reduce" });
  expect((await motion()).name).toBe("none");
  // Still the same words and count, and the same filled button.
  expect(squash(await answer.innerText())).toBe("Answer 1 →");
  expect(await answer.getAttribute("class")).toContain("btn-primary");
  await page.emulateMedia({ reducedMotion: "no-preference" });
});

flow("a kanban card that waits for you opens the full view and Esc brings the drawer back; a card that runs keeps the drawer", async ({ page, resize }) => {
  await resize(1440, 900);
  await sidebarRow(page, "Plan and build").click();
  await page.getByRole("radiogroup", { name: "Layout" }).getByRole("radio", { name: "Board" }).click();
  await page.locator(".columns").waitFor();
  const card = (title: string) => page.locator(".card", { has: page.locator(".card-title", { hasText: title }) });
  // The card's whole body opens the full view; no drawer comes first.
  await card(UNSURE_PLAN).click();
  const full = page.locator(".expanded");
  await full.getByRole("heading", { name: UNSURE_PLAN, level: 1 }).waitFor();
  expect(await drawer(page).count()).toBe(0);
  // Opened from a work list: Esc leads to the drawer on the item, the button's name says so.
  expect(await full.locator(".ex-collapse").getAttribute("aria-label")).toBe("Close full view, back to the list with the drawer open (Esc)");
  await later(page);
  await pressEscape(page);
  await full.waitFor({ state: "detached" });
  await drawer(page).getByRole("heading", { name: UNSURE_PLAN }).waitFor();
  await drawer(page).getByRole("button", { name: "Close" }).click();
  await drawer(page).waitFor({ state: "detached" });

  // "Answer N →" on the card leads to the same view, with the questions shown.
  await page.locator(".card-wrap", { has: card(UNSURE_PLAN) }).locator(".answer-btn").click();
  await full.getByRole("heading", { name: UNSURE_PLAN, level: 1 }).waitFor();
  await later(page);
  await pressEscape(page);
  await full.waitFor({ state: "detached" });
  await drawer(page).getByRole("button", { name: "Close" }).click();

  // A card that does not wait for you opens the drawer, as before.
  await card("Paginate the orders list").click();
  await drawer(page).getByRole("heading", { name: "Paginate the orders list" }).waitFor();
  expect(await page.locator(".expanded").count()).toBe(0);
});

flow("the decision view: no side column, the risks once, Change… on the choices sent from the bar; Esc returns to the card", async ({ page, resize }) => {
  await resize(1440, 900);
  await page.getByRole("navigation", { name: "App" }).getByRole("button", { name: /^Needs you/ }).click();
  const card = page.locator(".nr-row", { hasText: UNSURE_PLAN });
  await card.locator(".nr-title").click();
  const full = page.locator(".expanded");
  await full.getByRole("heading", { name: UNSURE_PLAN, level: 1 }).waitFor();
  await later(page);
  expect(await full.locator(".ot-aside").count()).toBe(0);
  const doc = full.locator('.ot-step[aria-label="Plan step · output"]');
  await doc.locator(".plan-choices").waitFor();
  expect(await doc.locator(".plan-risks").count()).toBe(0);
  expect(await full.locator(".risks-box").count()).toBe(1);
  // "Change…" on the choice the agent is unsure about opens its question in the wizard.
  const unsure = doc.locator("[data-needs-answer] .plan-row").first();
  await unsure.getByRole("button", { name: /^Change: / }).click();
  await full.locator(".wizard .wz-title").waitFor();
  expect(await full.locator(".wizard .wz-title").innerText()).toBe("Cancelled order");
  await later(page);
  // "Change…" on a choice that changed after your note is an edit in place; what you type goes out from the bar.
  const hold = doc.locator(".plan-row", { hasText: "Hold time" });
  await hold.getByRole("button", { name: /^Change: / }).click();
  await hold.locator("textarea").fill("Reserve at checkout, not at cart");
  const bar = full.locator(".ex-decision");
  await bar.getByRole("button", { name: "Send 1 change and plan again" }).waitFor();
  expect(await bar.getByRole("button", { name: "Approve and start Build" }).count()).toBe(0);
  await bar.getByRole("button", { name: "Undo all" }).click();
  await bar.getByRole("button", { name: "Approve and start Build" }).waitFor();

  // Opened from the Needs you page, Esc leads back to it, says so, and the card's title has the focus.
  expect(await full.locator(".ex-collapse").getAttribute("aria-label")).toBe("Close full view · back to Needs you");
  await pressEscape(page);
  await full.waitFor({ state: "detached" });
  await expect
    .poll(() => page.evaluate(() => document.activeElement?.classList.contains("nr-title") === true && document.activeElement?.textContent), { message: "the card's title has the focus" })
    .toBe(UNSURE_PLAN);
});
