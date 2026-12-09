// The desktop app's main user flows, against the sample engine: `pnpm --filter @tokama/desktop e2e`
// (after `pnpm build`). The sample data is in apps/engine/src/sample/data.ts. The sample tick only
// moves "Checkout latency spike" and items started in the test, so the others keep their state.
import { expect } from "vitest";
import { drawer, openRow, flow, group, pressEscape, row, segment, sidebarRow, titles } from "./harness.js";

const NEEDS_YOU = "Orders API returns 500 after deploy";
const VERIFYING = "Fix rounding in invoice totals";
const DONE = "Slow query on order_items";
const FAILED = "Upgrade the Postgres driver in orders-api";
const QUICK_CHANGE = "Log the warehouse id on sync failures";
const PLAN_APPROVAL = "Reserve stock when an order is placed";
/** The plan whose agent wrote no choice, reach and risk lines: its card shows the plan as text. */
const PLAN_NO_LINES = "Show the cart count in the page title";
const REVIEW_LIMIT = "Keep the start card still while it fades";
const SETUP_FAILED = "Add order export endpoint";
const AGENT_QUESTION = "Rename the status export";
const STRUCTURED = "Show the weather on the lobby display";
const DOUBTS = "Rename the cache helper in inventory-service";
const NOTHING_CHANGED = "Make it better";
const FINDINGS_READY = "Card payments fail since the 14:02 deploy";

flow("connects to the sample engine and selects list rows with Enter and Space", async ({ page, connection, engine }) => {
  expect((await connection()).status).toBe("connected");
  expect(engine()).toBeDefined();
  // List rows are native buttons: Enter and Space select them and open the drawer. Done and
  // Failed items never move; the 30 days range keeps them in view at any time of day.
  for (const [key, status, title] of [
    ["Enter", "Done", DONE],
    ["Space", "Failed", FAILED],
  ] as const) {
    await segment(page, status).click();
    await page.locator(".range").selectOption("30d");
    await row(page, title).focus();
    await page.keyboard.press(key);
    await drawer(page).getByRole("heading", { name: title }).waitFor();
    await expect.poll(() => page.locator('.pl-row[aria-current="true"]').count(), { message: `${key} selects one row` }).toBe(1);
  }
});

flow("opens an item and approves its decision", async ({ page }) => {
  await segment(page, "Needs you").click();
  await openRow(page, NEEDS_YOU);
  const note = drawer(page).locator(".needs-you");
  await drawer(page).getByRole("heading", { name: NEEDS_YOU }).waitFor();
  await expect.poll(() => note.innerText(), { message: "the drawer shows the decision" }).toContain("Send this summary to Claude Code?");

  await note.getByRole("button", { name: "Approve and send" }).click();

  await note.waitFor({ state: "detached" });
  await expect.poll(() => segment(page, "Needs you").innerText(), { message: "the Needs you count" }).toMatch(/10$/);
  await row(page, NEEDS_YOU).waitFor({ state: "detached" });
  // The item runs on: it is in Running under Active.
  await segment(page, "Active").click();
  await group(page, "Running").locator(".pl-title", { hasText: NEEDS_YOU }).waitFor({ state: "visible" });
});

flow("answers a decision on the Needs you page and the row leaves the list", async ({ page, resize, screenshot }) => {
  const rail = page.getByRole("navigation", { name: "App" });
  await rail.getByRole("button", { name: /^Needs you/ }).click();
  await page.getByRole("heading", { name: "Needs you", level: 1 }).waitFor();
  const waiting = page.locator(".nr-row", { hasText: NEEDS_YOU });
  await waiting.waitFor();
  // The question names the thing; the oldest question holds the only filled button; no kind label.
  expect(await waiting.locator(".nr-question").innerText()).toBe("Send this summary to Claude Code?");
  expect(await page.locator(".nr-kind").count()).toBe(0);
  // "Answer N →" is the filled button of a card with open questions; every other card has Approve filled on the oldest one only.
  expect(await page.locator(".nr-row .btn-primary:not(.answer-btn)").count()).toBe(1);
  expect(await page.locator(".nr-row").first().locator(".btn-primary").count()).toBe(1);
  expect(await page.locator(".nr-list").innerText()).not.toContain("Approve this step's result?");
  await expect.poll(() => page.locator(".summary").innerText(), { message: "the page header" }).toMatch(/^11 waiting · oldest (waits|item started) /);
  await screenshot("6-needs-you");
  await screenshot("7-needs-you-questions");
  await resize(1024, 700);
  await screenshot("7-needs-you-questions-1024");
  await resize(1200, 700);

  // The title opens the full view of the item: no drawer comes before it, and Esc returns to the list.
  await waiting.locator(".nr-title").click();
  const full = page.locator(".expanded");
  await full.getByRole("heading", { name: NEEDS_YOU, level: 1 }).waitFor();
  expect(await drawer(page).count()).toBe(0);
  expect(await full.locator(".ex-back").innerText()).toBe("← Needs you");
  await pressEscape(page);
  await full.waitFor({ state: "detached" });
  expect(await drawer(page).count()).toBe(0);
  await waiting.waitFor();

  // The choice on the row sends the answer; the item runs on and the row goes.
  await waiting.getByRole("button", { name: /^Approve and send/ }).click();
  await waiting.waitFor({ state: "detached" });
  await expect.poll(() => page.locator(".summary").innerText(), { message: "the page header" }).toMatch(/^10 waiting/);
  await expect.poll(() => rail.getByRole("button", { name: /^Needs you/ }).getAttribute("aria-label"), { message: "the rail's Needs you count" }).toBe("Needs you · 10");
});

flow("a plan approval shows the plan: a preview on Needs you, the whole plan as text in the drawer above Approve", async ({ page, resize, screenshot }) => {
  const rail = page.getByRole("navigation", { name: "App" });
  await rail.getByRole("button", { name: /^Needs you/ }).click();
  const waiting = page.locator(".nr-row", { hasText: PLAN_NO_LINES });
  await expect.poll(() => waiting.locator(".nr-preview").innerText(), { message: "the row's plan preview" }).toContain("Plan: show the cart count in the page title");
  // The agent wrote no choice, reach and risk lines: the row says so in one grey line.
  expect(await waiting.locator(".plan-fallback").innerText()).toBe("Choices, reach and risks: not listed by Architect. Read the plan before you approve.");
  await screenshot("17-plan-row");

  // The Needs you page opens the full view; the drawer is for browsing the work list.
  await rail.getByRole("button", { name: "Board", exact: true }).click();
  await segment(page, "Needs you").click();
  await openRow(page, PLAN_NO_LINES);
  const card = drawer(page).locator(".needs-you");
  await drawer(page).getByRole("heading", { name: PLAN_NO_LINES }).waitFor();
  const plan = card.getByRole("region", { name: "Plan · what Architect wrote" });
  await expect.poll(() => plan.innerText(), { message: "the plan in the drawer" }).toContain("Reset the title to the shop name in CartBadge.reset");
  // Markdown structure as text: headings and list items are elements, code is mono, nothing is HTML.
  expect(await plan.locator(".st-heading").allInnerTexts()).toEqual(["Plan: show the cart count in the page title", "Changes", "Tests", "Risks"]);
  expect(await plan.locator("ol li").count()).toBe(4);
  expect(await plan.locator("pre").innerText()).toBe("document.title = SHOP;");
  expect(await plan.locator("a, script, img").count()).toBe(0);
  await screenshot("18-plan-drawer");

  // A plan changed no file: the card asks what the plan is for, names what Approve starts, and has no Diff tab.
  await expect.poll(() => card.locator(".needs-you-question").innerText(), { message: "the plan's question" }).toContain("Build it this way?");
  expect(await card.locator(".needs-you-kind").count()).toBe(0);
  expect(await card.innerText()).not.toContain("changed 0 files");
  expect(await drawer(page).getByRole("tab", { name: "Diff" }).count()).toBe(0);
  expect(await card.locator(".choices .btn").allInnerTexts()).toEqual(["Approve and start Build", "Change the plan…", "Stop"]);
  await screenshot("7-drawer-plan-question");
  await resize(1024, 700);
  await screenshot("7-drawer-plan-question-1024");

  // The card shows a faded preview with Show full plan; Approve stays on screen and reachable by Tab.
  await resize(1200, 700);
  expect(await plan.getAttribute("data-cut")).toBe("true");
  const more = card.getByRole("button", { name: "Show full plan" });
  await more.focus();
  await page.keyboard.press("Tab");
  expect(await page.evaluate(() => document.activeElement?.textContent)).toBe("Approve and start Build");
  const approve = card.getByRole("button", { name: "Approve and start Build", exact: true });
  const box = await approve.boundingBox();
  expect(box !== null && box.y + box.height <= 700, "Approve is inside the window").toBe(true);
  await screenshot("19-plan-drawer-700");

  // Show full plan opens the reader in the full view, with no tab to pick and Approve pinned on top.
  await more.click();
  const full = page.locator(".expanded");
  const reader = full.getByRole("region", { name: "Reader" });
  await expect.poll(() => reader.locator(".step-output-text").innerText(), { message: "the plan in the reader" }).toContain("Reset the title to the shop name in CartBadge.reset");
  expect(await full.getByRole("tab").count()).toBe(0);

  await full.locator(".ex-decision").getByRole("button", { name: "Approve and start Build", exact: true }).click();
  await full.locator(".ex-decision").waitFor({ state: "detached" });
});

flow("keeps list rows readable and apart with the drawer open", async ({ page, resize }) => {
  await openRow(page, VERIFYING);
  await drawer(page).getByRole("heading", { name: VERIFYING }).waitFor();
  // 1200 is the default window, 1024 the macOS CI screen; the others are narrower than any title needs.
  for (const [width, readable] of [[1200, true], [1024, true], [900, false], [720, false]] as const) {
    await resize(width, 700);
    const rows = await page.evaluate(() => {
      const PARTS = [".pl-title", ".pl-meta", ".pl-ask", ".pl-facts", ".ag-badge", ".pl-time"];
      // The agent badge is the row button's sibling in its wrapper, so the wrapper is the row.
      return [...document.querySelectorAll(".pl-row-wrap")].map((element) => {
        const outer = element.getBoundingClientRect();
        const parts = PARTS.flatMap((selector) => [...element.querySelectorAll(selector)].map((part) => ({ selector, box: part.getBoundingClientRect() })))
          .filter(({ box }) => box.width > 0 && box.height > 0)
          .map(({ selector, box }) => ({ selector, left: box.left, right: box.right, top: box.top, bottom: box.bottom }));
        const title = element.querySelector(".pl-title");
        // Line two is words: the step and the agent are never cut by something else; what does not fit is clipped at the row's edge.
        const meta = element.querySelector(".pl-meta");
        return { text: title?.textContent ?? "", titleWidth: title?.clientWidth ?? 0, left: outer.left, right: outer.right, parts, metaClipped: meta !== null && meta.scrollWidth > meta.clientWidth + 1 };
      });
    });
    expect(rows.length, `rows at ${width}`).toBeGreaterThan(0);
    for (const item of rows) {
      const where = `"${item.text}" at ${width}`;
      for (const [index, a] of item.parts.entries()) {
        expect(a.left >= item.left - 1 && a.right <= item.right + 1, `${a.selector} stays inside the row: ${where}`).toBe(true);
        for (const b of item.parts.slice(index + 1)) {
          const apart = a.right <= b.left + 0.5 || b.right <= a.left + 0.5 || a.bottom <= b.top + 0.5 || b.bottom <= a.top + 0.5;
          expect(apart, `${a.selector} and ${b.selector} overlap: ${where}`).toBe(true);
        }
      }
      if (readable) expect(item.titleWidth, `the title's width: ${where}`).toBeGreaterThanOrEqual(120);
    }
  }
});

flow("stops an item after its confirmation", async ({ page }) => {
  await openRow(page, VERIFYING);
  const panel = drawer(page);
  await panel.getByRole("heading", { name: VERIFYING }).waitFor();

  // No card offers Stop for a running item, so the action row shows exactly one.
  expect(await panel.getByRole("button", { name: "Stop", exact: true }).count()).toBe(1);

  // Cancelling keeps the item running.
  await panel.getByRole("button", { name: "Stop", exact: true }).click();
  const confirm = panel.getByRole("group", { name: "Stop item" });
  await confirm.getByText("Stop this item?").waitFor();
  await confirm.getByRole("button", { name: "Cancel" }).click();
  await confirm.waitFor({ state: "detached" });
  expect(await row(page, VERIFYING).getAttribute("data-state")).toBe("running");

  // Confirming stops it.
  await panel.getByRole("button", { name: "Stop", exact: true }).click();
  await confirm.getByRole("button", { name: "Stop item" }).click();
  await expect.poll(() => panel.locator(".drawer-state").innerText(), { message: "the drawer's state line" }).toContain("stopped");
  await panel.getByRole("button", { name: "Stop", exact: true }).waitFor({ state: "detached" });
  // A stopped item is not done: it sits under Stopped, on All.
  await segment(page, "Done").click();
  await page.locator(".range").selectOption("30d");
  await row(page, VERIFYING).waitFor({ state: "detached" });
  await segment(page, "All").click();
  await expect.poll(() => row(page, VERIFYING).getAttribute("data-state"), { message: "the item under Stopped" }).toBe("stopped");
  await page.locator('section.pl-group[aria-label="Stopped last 30 days"]').waitFor();
});

flow("switches status filters, workflow and repo views, and List and Board", async ({ page }) => {
  // Status filters on All work.
  await segment(page, "Needs you").click();
  await expect.poll(() => titles(page)).toEqual([NEEDS_YOU, QUICK_CHANGE, DOUBTS, PLAN_APPROVAL, REVIEW_LIMIT, PLAN_NO_LINES, SETUP_FAILED, AGENT_QUESTION, STRUCTURED, NOTHING_CHANGED, FINDINGS_READY]);
  await segment(page, "Done").click();
  await page.locator(".range").selectOption("30d");
  await expect.poll(() => titles(page)).toContain(DONE);
  expect(await titles(page)).not.toContain(FAILED);
  await segment(page, "Failed").click();
  await expect.poll(() => titles(page)).toContain(FAILED);
  expect(await titles(page)).not.toContain(DONE);
  await segment(page, "All").click();
  await expect.poll(() => titles(page)).toEqual(expect.arrayContaining([NEEDS_YOU, DONE, FAILED, VERIFYING]));
  await segment(page, "Active").click();

  // A workflow view lists only that workflow, and offers List and Board.
  await sidebarRow(page, "Plan and build").click();
  await page.locator("h1", { hasText: "Plan and build" }).waitFor();
  await expect.poll(() => page.locator(".pl-row").count()).toBeGreaterThan(0);
  await expect.poll(() => page.locator(".pl-workflow").allTextContents()).toSatisfy((names: string[]) => names.every((name) => name === "Plan and build"));
  const layout = page.getByRole("radiogroup", { name: "Layout" });
  await layout.getByRole("radio", { name: "Board" }).click();
  await expect
    .poll(() => page.locator(".column-heading .column-name").allTextContents(), { message: "the workflow's columns" })
    .toEqual(["Queued", "Plan", "Build", "Run checks", "Review", "Done"]);
  expect(await page.locator(".pl-row").count()).toBe(0);
  await layout.getByRole("radio", { name: "List" }).click();
  await page.locator(".pipeline-list").waitFor();
  expect(await page.locator(".columns").count()).toBe(0);

  // A repo view lists that repo's items, has no List and Board switch, and a second click leaves it.
  await sidebarRow(page, "orders-api").click();
  await page.locator("h1", { hasText: "orders-api" }).waitFor();
  expect(await layout.count()).toBe(0);
  await expect.poll(() => page.locator(".pl-row .pl-meta").allTextContents()).toSatisfy((metas: string[]) => metas.length > 0 && metas.every((meta) => meta.includes("orders-api")));
  await sidebarRow(page, "orders-api").click();
  await page.locator("h1", { hasText: "All work" }).waitFor();
});

flow("starts work through the New work input", async ({ page }) => {
  const text = "Slow checkout query on orders-api";
  // The shortcut does nothing until the input is on the page, which waits for the setup to load: wait for the input, not for the connection.
  await page.locator("textarea.np-text").waitFor();
  // A fresh window may not have keyboard focus yet; a click gives it.
  await page.locator("main h1").click();
  await page.keyboard.press("ControlOrMeta+n");
  await page.locator("textarea.np-text:focus").waitFor();
  await page.locator("textarea.np-text").fill(text);
  await page.locator(".np-trigger", { hasText: "Workflow" }).click();
  await page.getByRole("option", { name: /DB slow query check/ }).click();
  await page.keyboard.press("ControlOrMeta+Enter");
  // The new item is selected, its drawer opens, and it is on the list.
  await row(page, text).waitFor();
  await page.locator('.pl-row[aria-current="true"]', { hasText: text }).waitFor();
  await drawer(page).getByRole("heading", { name: text }).waitFor();
});

flow("reconnects after the engine restarts and loads its state again", async ({ page, connection, engine, killEngine }) => {
  const before = engine();
  expect(before).toBeDefined();
  // Record every state the renderer is told about; "reconnecting" is too short to wait for.
  await page.evaluate(() => {
    const seen: string[] = [];
    (globalThis as unknown as { __seen: string[] }).__seen = seen;
    (globalThis as unknown as { tokama: { onConnection: (listener: (state: { status: string }) => void) => unknown } }).tokama.onConnection((state) => seen.push(state.status));
  });

  // Change something the restart undoes: the sample engine keeps nothing across runs.
  await segment(page, "Needs you").click();
  await openRow(page, NEEDS_YOU);
  await drawer(page).getByRole("button", { name: "Approve and send" }).click();
  await row(page, NEEDS_YOU).waitFor({ state: "detached" });

  killEngine();

  await expect
    .poll(async () => ((await connection()).status === "connected" ? engine()?.engineId : undefined), { timeout: 30_000, message: "a new engine, connected" })
    .toSatisfy((id: string | undefined) => id !== undefined && id !== before?.engineId);
  const seen = await page.evaluate(() => (globalThis as unknown as { __seen: string[] }).__seen);
  expect(seen, "the connection states the renderer saw").toContain("reconnecting");
  expect(seen.at(-1)).toBe("connected");
  // State reloaded from the new engine: the decision is waiting again.
  await expect.poll(() => titles(page), { message: "the Needs you list after the restart" }).toEqual([NEEDS_YOU, QUICK_CHANGE, DOUBTS, PLAN_APPROVAL, REVIEW_LIMIT, PLAN_NO_LINES, SETUP_FAILED, AGENT_QUESTION, STRUCTURED, NOTHING_CHANGED, FINDINGS_READY]);
  expect(await drawer(page).locator(".needs-you").count(), "the open drawer follows").toBe(1);
});

flow("Quick change: New work offers the Commit by itself switch, off, and says a repo has no checks; the drawer shows the diff; Request changes sends a note", async ({ page, screenshot }) => {
  // inventory-service lists no checks. A click opens New work:
  // the shortcut has its own flow, and a fresh window may not have keyboard focus yet.
  await page.locator("textarea.np-text").click();
  await page.locator("textarea.np-text").fill("Add the warehouse id to the sync log");
  await page.locator(".np-trigger", { hasText: "Workflow" }).click();
  await page.getByRole("option", { name: /^Quick change/ }).click();
  await page.locator(".np-trigger", { hasText: "Repos" }).click();
  await page.getByRole("option", { name: /inventory-service/ }).click();
  await page.keyboard.press("Escape");
  const commitSwitch = page.getByRole("switch", { name: "Commit by itself when the checks pass" });
  await commitSwitch.waitFor();
  expect(await commitSwitch.getAttribute("aria-checked"), "the switch is off by default").toBe("false");
  expect(await page.locator(".np-commit").innerText()).toContain("inventory-service has no checks");
  await page.locator(".np-start:not([disabled])").waitFor();
  await screenshot("11-new-work-commit-switch-off");
  await commitSwitch.click();
  expect(await commitSwitch.getAttribute("aria-checked")).toBe("true");
  await screenshot("11-new-work-commit-switch-on");
  await page.keyboard.press("Escape");

  // On Needs you, the row lists the changed files; Review the diff opens the drawer on its Diff tab.
  const rail = page.getByRole("navigation", { name: "App" });
  await rail.getByRole("button", { name: /^Needs you/ }).click();
  const waiting = page.locator(".nr-row", { hasText: QUICK_CHANGE });
  await expect.poll(() => waiting.locator(".dv-changed-list").innerText(), { message: "the row's changed files" }).toContain("src/sync/worker.ts");
  expect(await waiting.locator(".dv-changed-list").innerText()).toContain("binary · too large");
  await screenshot("12-quick-change-row");
  await waiting.getByRole("button", { name: /^Review the diff/ }).click();
  const tab = drawer(page).getByRole("tab", { name: "Diff" });
  await expect.poll(() => tab.getAttribute("aria-selected"), { message: "the drawer opens on Diff" }).toBe("true");
  const table = drawer(page).getByRole("table", { name: "Unified diff of src/sync/worker.ts" });
  await expect.poll(() => table.innerText(), { message: "the first file's lines" }).toContain("log.error(\"inventory sync failed\", { error, warehouseId: warehouse.id });");
  await screenshot("13-quick-change-diff");

  // A file over the line limit says why it is not drawn.
  await drawer(page).locator(".dv-file", { hasText: "fixtures/warehouses.json" }).click();
  await expect.poll(() => drawer(page).locator(".dv-note-head").innerText(), { message: "the too-large note" }).toBe("Too large to show here.");

  // Request changes: the note goes to the agent, and the step runs again with it.
  const note = drawer(page).locator(".needs-you");
  await note.getByRole("button", { name: "Request changes" }).click();
  await note.locator(".decision-note-text").fill("Leave the metrics line out.");
  expect(await note.locator(".decision-note-hint").innerText()).toBe("Goes into Local builder's next run with the current diff. Run 2 of 3.");
  // Esc in a typed note leaves the field; the drawer stays open and the note is kept.
  await note.locator(".decision-note-text").press("Escape");
  expect(await drawer(page).count(), "the drawer stays open on Esc in a typed note").toBe(1);
  expect(await note.locator(".decision-note-text").inputValue()).toBe("Leave the metrics line out.");
  await screenshot("14-quick-change-note");
  await note.getByRole("button", { name: "Send to Local builder" }).click();
  await note.waitFor({ state: "detached" });
  await expect.poll(() => drawer(page).locator(".after").innerText(), { message: "the step runs again with the note" }).toContain('Your note: "Leave the metrics line out."');
  expect(await drawer(page).locator(".after-head").innerText()).toContain("Local builder is making your changes · run 2 of 3");
});

flow("Quick change started with Commit by itself on: the item's drawer says it commits by itself, in the header and on its last step", async ({ page }) => {
  const TITLE = "Tidy the checkout badge";
  await page.locator("textarea.np-text").click();
  await page.locator("textarea.np-text").fill(TITLE);
  await page.locator(".np-trigger", { hasText: "Workflow" }).click();
  await page.getByRole("option", { name: /^Quick change/ }).click();
  await page.locator(".np-trigger", { hasText: "Repos" }).click();
  await page.getByRole("option", { name: /inventory-service/ }).click();
  await page.keyboard.press("Escape");
  const commitSwitch = page.getByRole("switch", { name: "Commit by itself when the checks pass" });
  await commitSwitch.click();
  expect(await commitSwitch.getAttribute("aria-checked")).toBe("true");
  await page.locator(".np-start:not([disabled])").click();
  await row(page, TITLE).waitFor();
  // The new item's drawer opens by itself.
  await drawer(page).getByRole("heading", { name: TITLE }).waitFor();
  await expect.poll(() => drawer(page).locator(".drawer-kind").innerText(), { message: "the drawer header" }).toContain("commits by itself");
  await drawer(page).getByRole("tab", { name: "Steps" }).click();
  await expect.poll(() => drawer(page).locator(".step").last().locator(".step-commit").innerText(), { message: "the last step's row" }).toContain("commits by itself");
});
