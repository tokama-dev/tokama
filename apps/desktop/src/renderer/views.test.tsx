// @vitest-environment happy-dom
import type { ItemRecord } from "@tokama/core";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { App } from "./App.js";
import { CONNECTED, fakeBridge } from "./testing/bridge.js";
import { COUNTS_DELAY_MS } from "./useEngine.js";
import { ITEMS, NOW } from "./testing/sample.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLElement;
let root: Root;
beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const mount = async (fake = fakeBridge(CONNECTED)) => {
  await act(async () => root.render(<App bridge={fake.bridge} retryDelayMs={10} now={NOW} />));
  return fake;
};
const $ = (selector: string) => container.querySelector(selector);
const $$ = (selector: string) => [...container.querySelectorAll(selector)];
const text = (selector: string) => $(selector)?.textContent;
const click = (el: Element | null | undefined) => act(async () => (el as HTMLElement).click());
const byText = (selector: string, content: string) => $$(selector).find((el) => el.textContent?.includes(content));
const sidebarRow = (name: string) => $$(".sb-main").find((el) => el.querySelector(".ellipsis")?.textContent === name)!;
const segment = (label: string) => $$(".filter-bar .segmented-option").find((el) => el.querySelector(".segmented-label")?.textContent === label)!;
const row = (title: string) => $$(".pl-row").find((el) => el.querySelector(".pl-title")?.textContent === title)!;
/** The groups of the list, each with its row titles. */
const groups = () => $$(".pl-group").map((group) => [group.getAttribute("aria-label"), [...group.querySelectorAll(".pl-title")].map((el) => el.textContent)] as const);
const counts = () => $$(".filter-bar .segmented-option").map((el) => el.textContent?.replace("✓", ""));
const choose = (select: Element | null, value: string) =>
  act(async () => {
    const element = select as HTMLSelectElement;
    element.value = value;
    element.dispatchEvent(new Event("change", { bubbles: true }));
  });

describe("pipeline list", () => {
  it("groups the active items under Needs you and Running", async () => {
    await mount();
    expect(groups()).toEqual([
      ["Needs you", ["Orders API returns 500 after deploy"]],
      ["Running", ["Checkout p95 latency spike", "Fix rounding in invoice totals", "Stock sync drops <b>items</b>", "Add retry with backoff"]],
    ]);
    expect($$(".pl-group-count").map((el) => el.textContent)).toEqual(["1", "4"]);
  });

  it("shows status, title, and on line two the workflow, repos, step and agent in words, then the time; no workflow icon", async () => {
    await mount();
    const needs = row("Orders API returns 500 after deploy");
    expect(needs.querySelector(".pl-mark")?.textContent).toBe("⏸needs you: ");
    expect(needs.querySelector(".pl-workflow")?.textContent).toBe("Emergency investigator");
    expect(needs.querySelector(".pl-repos")?.textContent).toBe("orders-api");
    expect(needs.querySelector(".pl-meta")?.textContent).toBe("Emergency investigator·orders-api·Propose a fix, step 3 of 3·Architect");
    expect(needs.querySelector(".pl-meta .agent-name")?.hasAttribute("data-agent")).toBe(false);
    expect(needs.parentElement?.querySelector(".pl-agent")).toBeNull();
    expect(needs.querySelector(".pl-time")?.textContent).toBe("41 m");
    expect(needs.querySelector(".pl-meta svg")).toBeNull();
    expect(needs.querySelector(".tpl-icon")).toBeNull();
  });

  it("gives a needs-you row one amber line with the question, and no other row", async () => {
    await mount();
    expect($$(".pl-ask").map((el) => el.textContent)).toEqual(["Send the redacted findings summary to Architect on Claude Code?"]);
    expect(row("Orders API returns 500 after deploy").contains($(".pl-ask"))).toBe(true);
  });

  it("says each open item's step in words on line two, with no dots or hollow circles", async () => {
    await mount();
    const line = (title: string) => row(title).querySelector(".pl-meta")?.textContent;
    expect(line("Checkout p95 latency spike")).toBe("Emergency investigator·checkout-web·Query logs, step 2 of 3·Local builder");
    expect(line("Fix rounding in invoice totals")).toContain("Run checks, step 2 of 2");
    expect(line("Add retry with backoff")).toContain("Plan, step 1 of 4");
    expect(container.querySelector(".pl-pipe, .pl-step, .pl-link, .pl-step-mark")).toBeNull();
  });

  it("gives done and failed rows their facts and no step line, and a stopped row nothing", async () => {
    await mount();
    await click(segment("All"));
    const facts = (title: string) => row(title).querySelector(".pl-facts")?.textContent;
    expect(facts("Try a cache for prices")).toBeUndefined();
    expect(facts("Flaky checkout test")).toBe("stopped at Fix, step 1 of 2");
    expect(facts("Bump the Postgres driver")).toBe("no checks");
    for (const title of ["Flaky checkout test", "Bump the Postgres driver", "Try a cache for prices"]) {
      expect(row(title).querySelector(".pl-where")).toBeNull();
      expect(row(title).querySelector(".pl-meta .agent-name")).toBeNull();
    }
    for (const title of ["Flaky checkout test", "Bump the Postgres driver"]) expect(row(title).querySelector(".pl-facts")?.classList.contains("mono")).toBe(true);
  });

  it("shows the working agent's badge as the one running mark of a running row, beside the row's button", async () => {
    await mount();
    const working = row("Checkout p95 latency spike");
    expect(working.querySelector(".pl-mark")?.textContent).toBe("running: ");
    const badge = working.parentElement!.querySelector<HTMLElement>(".pl-badge .ag-badge")!;
    expect(working.contains(badge)).toBe(false);
    expect(badge.getAttribute("aria-label")).toBe("Agent Local builder, running Query logs");
    expect(badge.getAttribute("data-breathe")).toBe("true");
    expect(badge.querySelector("svg")?.getAttribute("data-icon")).toBe("hammer");
    // Exactly one breathing thing per running row, and none on a row that waits or checks.
    expect(working.parentElement!.querySelectorAll("[data-breathe='true']")).toHaveLength(1);
    expect(row("Orders API returns 500 after deploy").parentElement!.querySelector(".ag-badge")).toBeNull();
    expect(row("Fix rounding in invoice totals").parentElement!.querySelector(".ag-badge")).toBeNull();
    // The two items whose agent works breathe; the one in its checks, the one that waits and the one queued do not.
    expect(container.querySelectorAll(".pl-row-wrap [data-breathe='true']")).toHaveLength(2);
  });

  it("shows a done row's whole facts line in the shared tooltip when its button has the focus, and with no title and no tab stop of its own", async () => {
    await mount();
    await click(segment("Done"));
    const done = row("Bump the Postgres driver");
    const facts = done.querySelector<HTMLElement>(".pl-facts")!;
    expect(facts.hasAttribute("title")).toBe(false);
    expect(facts.hasAttribute("tabindex")).toBe(false);
    expect($('[role="tooltip"]')).toBeNull();
    await act(async () => (done as HTMLElement).focus());
    expect($('[role="tooltip"]')?.textContent).toBe("no checks");
  });

  it("shows no dot anywhere: no agent dot, no step mark, no symbol before a group heading", async () => {
    await mount();
    expect(container.querySelector(".agent-dot, .pl-group-symbol")).toBeNull();
    // Agent names on list rows stay grey: only the screens that compare agents colour them.
    const rowNames = $$(".pl-row-wrap .agent-name");
    expect(rowNames.length).toBeGreaterThan(0);
    expect(rowNames.every((name) => !name.hasAttribute("data-agent") && !name.hasAttribute("data-coloured"))).toBe(true);
    expect($$(".pl-group-heading").map((el) => el.textContent)).toEqual(["Needs you1", "Running4"]);
  });

  it("keeps a done row's text free of a commit id, and of colour except the mark of its state", async () => {
    await mount();
    await click(segment("Done"));
    const done = row("Bump the Postgres driver");
    expect(done.textContent).not.toContain("3f2a9c1");
    expect(done.querySelector(".pl-mark")?.textContent).toBe("✓done: ");
    expect(done.querySelectorAll("[data-tone]")).toHaveLength(1);
  });

  it("renders engine text as text", async () => {
    await mount();
    expect(row("Stock sync drops <b>items</b>")).toBeDefined();
    expect($("b")).toBeNull();
  });

  it("marks an item in a checking step as checking, and gives every row its item id", async () => {
    await mount();
    expect(row("Fix rounding in invoice totals").querySelector(".pl-mark")?.textContent).toBe("◐checking: ");
    expect(row("Fix rounding in invoice totals").querySelector(".pl-mark")?.hasAttribute("data-breathe")).toBe(false);
    expect(row("Checkout p95 latency spike").getAttribute("data-item-id")).toBe(ITEMS.working.id);
  });

  it("shows live and done-today counts next to the view's name", async () => {
    await mount();
    expect(text(".main-header .summary")).toBe("5 live · 1 done today");
    await click(sidebarRow("Quick change"));
    expect(text(".main-header .summary")).toBe("2 live · 1 done today");
  });

  it("selects a row and marks it", async () => {
    await mount();
    await click(row("Checkout p95 latency spike"));
    expect(row("Checkout p95 latency spike").getAttribute("aria-current")).toBe("true");
    expect($$('.pl-row[aria-current="true"]')).toHaveLength(1);
  });
});

describe("status filter", () => {
  it("shows a count on every segment but All, and starts on Active", async () => {
    await mount();
    expect(counts()).toEqual(["Active5", "Needs you1", "Done1", "Failed1", "All"]);
    expect(segment("Active").getAttribute("aria-checked")).toBe("true");
    expect(($(".range") as HTMLSelectElement).value).toBe("today");
  });

  it("shows Done with a time range picker, and widens with the range", async () => {
    await mount();
    await click(segment("Done"));
    expect(groups()).toEqual([["Done today", ["Bump the Postgres driver"]]]);
    expect([...($(".range") as HTMLSelectElement).options].map((option) => option.textContent)).toEqual(["Today", "7 days", "30 days", "All time"]);
    await choose($(".range"), "7d");
    expect(groups()).toEqual([["Done last 7 days", ["Bump the Postgres driver", "Remove the old export flag"]]]);
    expect(counts()).toEqual(["Active5", "Needs you1", "Done2", "Failed1", "All"]);
  });

  it("shows Failed with the same picker", async () => {
    await mount();
    await click(segment("Failed"));
    expect(groups()).toEqual([["Failed today", ["Flaky checkout test"]]]);
    await choose($(".range"), "30d");
    expect(groups()).toEqual([["Failed last 30 days", ["Flaky checkout test", "Upgrade the build image"]]]);
  });

  it("shows Needs you alone, and every group under All", async () => {
    await mount();
    await click(segment("Needs you"));
    expect(groups()).toEqual([["Needs you", ["Orders API returns 500 after deploy"]]]);
    await click(segment("All"));
    expect(groups().map(([name]) => name)).toEqual(["Needs you", "Running", "Done today", "Failed today", "Stopped today"]);
    // All has the same picker; it limits finished work only.
    expect(($(".range") as HTMLSelectElement).value).toBe("today");
    await choose($(".range"), "30d");
    expect(groups().map(([name]) => name)).toEqual(["Needs you", "Running", "Done last 30 days", "Failed last 30 days", "Stopped last 30 days"]);
    expect(groups()[0]).toEqual(["Needs you", ["Orders API returns 500 after deploy"]]);
  });

  it("remembers the choice for each view", async () => {
    await mount();
    await click(segment("Done"));
    await choose($(".range"), "7d");
    await click(sidebarRow("Quick change"));
    expect(segment("Active").getAttribute("aria-checked")).toBe("true");
    await click(segment("Failed"));
    await click(sidebarRow("orders-api"));
    expect(segment("Active").getAttribute("aria-checked")).toBe("true");
    await click(sidebarRow("All work"));
    expect(segment("Done").getAttribute("aria-checked")).toBe("true");
    expect(($(".range") as HTMLSelectElement).value).toBe("7d");
    await click(sidebarRow("Quick change"));
    expect(segment("Failed").getAttribute("aria-checked")).toBe("true");
  });

  it("counts Done and Failed in the view's range, so each number matches the list it opens", async () => {
    await mount();
    await click(segment("Done"));
    await choose($(".range"), "7d");
    await click(segment("Active"));
    expect(counts()).toEqual(["Active5", "Needs you1", "Done2", "Failed1", "All"]);
    await click(segment("Done"));
    expect($$(".pl-row")).toHaveLength(2);
  });

  it("says so when a group is empty", async () => {
    await mount();
    await click(sidebarRow("checkout-web"));
    await click(segment("Needs you"));
    expect($(".pl-empty")?.textContent).toBe("Nothing waiting for checkout-web");
    await click(sidebarRow("All work"));
    await click(segment("Failed"));
    await click(segment("Needs you"));
    expect($(".pl-empty")).toBeNull();
  });
});

describe("workflow and repo views", () => {
  it("filters the list to a workflow, with a breadcrumb and its own counts", async () => {
    await mount();
    await click(sidebarRow("Emergency investigator"));
    expect(text(".breadcrumb")).toBe("All work›Emergency investigator");
    expect(text(".main-header h1")).toBe("Emergency investigator");
    expect(groups()).toEqual([
      ["Needs you", ["Orders API returns 500 after deploy"]],
      ["Running", ["Checkout p95 latency spike"]],
    ]);
    expect(counts()).toEqual(["Active2", "Needs you1", "Done0", "Failed0", "All"]);
    expect(sidebarRow("Emergency investigator").getAttribute("aria-current")).toBe("page");
    expect(sidebarRow("All work").hasAttribute("aria-current")).toBe(false);
  });

  it("filters the list to a repo, with a breadcrumb, and has no layout switch", async () => {
    await mount();
    await click(sidebarRow("orders-api"));
    expect(text(".breadcrumb")).toBe("All work›orders-api");
    expect(groups()).toEqual([
      ["Needs you", ["Orders API returns 500 after deploy"]],
      ["Running", ["Fix rounding in invoice totals", "Add retry with backoff"]],
    ]);
    expect($('[aria-label="Layout"]')).toBeNull();
  });

  it("clears the repo filter when the selected repo row is clicked again", async () => {
    await mount();
    await click(sidebarRow("orders-api"));
    expect(text(".main-header h1")).toBe("orders-api");
    await click(sidebarRow("orders-api"));
    expect(text(".main-header h1")).toBe("All work");
    expect(sidebarRow("All work").getAttribute("aria-current")).toBe("page");
  });

  it("goes back to All work from the breadcrumb", async () => {
    await mount();
    await click(sidebarRow("Quick change"));
    await click(byText(".crumb", "All work"));
    expect($(".breadcrumb")).toBeNull();
    expect(text(".main-header h1")).toBe("All work");
    expect($$(".pl-row").length).toBe(5);
  });

  it("falls back to All work when the selected workflow leaves the setup", async () => {
    const fake = fakeBridge(CONNECTED);
    await mount(fake);
    await click(sidebarRow("Quick change"));
    expect(text(".main-header h1")).toBe("Quick change");
    await fake.setConnection({ status: "failed", reason: "gone", logPath: "/tmp/engine.log", logTail: [] });
    expect(text(".main-header h1")).toBe("All work");
    await fake.setConnection(CONNECTED);
    expect(text(".main-header h1")).toBe("Quick change");
  });
});

describe("List and Board", () => {
  const layout = () => $$('[aria-label="Layout"] [role="radio"]').map((el) => [el.textContent?.replace("✓", ""), el.getAttribute("aria-checked")]);

  it("offers List | Board in a workflow view only, on List first", async () => {
    await mount();
    expect($('[aria-label="Layout"]')).toBeNull();
    await click(sidebarRow("Quick change"));
    expect(layout()).toEqual([
      ["List", "true"],
      ["Board", "false"],
    ]);
  });

  it("shows the workflow's kanban: Queued, its steps and Done, with counts", async () => {
    await mount();
    await click(sidebarRow("Emergency investigator"));
    await click(byText('[aria-label="Layout"] button', "Board"));
    expect($(".pipeline-list")).toBeNull();
    expect($$(".column-heading").map((el) => el.textContent)).toEqual(["Queued0", "Triage0", "Query logs1", "Propose a fix1", "Done0"]);
    expect($$(".card .card-title").map((el) => el.textContent)).toEqual(["Checkout p95 latency spike", "Orders API returns 500 after deploy"]);
    await click(byText('[aria-label="Layout"] button', "List"));
    expect($(".columns")).toBeNull();
    expect($(".pipeline-list")).not.toBeNull();
  });

  it("shows a needs-you card with one flag line, an agent and the privacy label", async () => {
    await mount();
    await click(sidebarRow("Emergency investigator"));
    await click(byText('[aria-label="Layout"] button', "Board"));
    const card = $$(".card").find((el) => el.textContent?.includes("Orders API returns 500"))!;
    expect(card.querySelector(".card-flag")?.textContent).toContain("Send the redacted findings summary");
    expect(card.querySelector(".card-privacy")?.textContent).toBe("local + cloud");
    expect(card.querySelector(".card-agent")?.textContent).toBe("Architect");
    expect(card.querySelectorAll(".card-flag")).toHaveLength(1);
  });

  it("shows facts on a done and a failed card in place of the engine's line, and none on a stopped one", async () => {
    await mount();
    await click(sidebarRow("Quick change"));
    await click(byText('[aria-label="Layout"] button', "Board"));
    await click(segment("All"));
    const line = (title: string) => $$(".card").find((el) => el.querySelector(".card-title")?.textContent === title)?.querySelector(".card-line");
    expect(line("Bump the Postgres driver")?.textContent).toBe("no checks");
    expect(line("Bump the Postgres driver")?.classList.contains("facts")).toBe(true);
    expect(line("Flaky checkout test")?.textContent).toBe("stopped at Fix, step 1 of 2");
    expect(line("Try a cache for prices")).toBeNull();
  });

  it("puts queued items in Queued and applies the status filter to the board", async () => {
    await mount();
    await click(sidebarRow("Plan and build"));
    await click(byText('[aria-label="Layout"] button', "Board"));
    expect($$(".column-heading").map((el) => el.textContent)).toEqual(["Queued1", "Plan0", "Build0", "Run checks0", "Review0", "Done0"]);
    await click(segment("Done"));
    expect($$(".card")).toHaveLength(0);
    await click(sidebarRow("Quick change"));
    await click(byText('[aria-label="Layout"] button', "Board"));
    await click(segment("All"));
    expect($$(".column-heading").map((el) => el.textContent)).toEqual(["Queued0", "Fix1", "Run checks1", "Done3"]);
  });

  it("remembers the layout for each workflow", async () => {
    await mount();
    await click(sidebarRow("Quick change"));
    await click(byText('[aria-label="Layout"] button', "Board"));
    await click(sidebarRow("Review code"));
    expect(layout()[0]).toEqual(["List", "true"]);
    await click(sidebarRow("Quick change"));
    expect(layout()[1]).toEqual(["Board", "true"]);
    expect($(".columns")).not.toBeNull();
  });

  it("opens the drawer from a card", async () => {
    await mount();
    await click(sidebarRow("Emergency investigator"));
    await click(byText('[aria-label="Layout"] button', "Board"));
    await click($$(".card")[0]);
    expect(text(".drawer h2")).toBe("Checkout p95 latency spike");
    expect($('.card[aria-current="true"]')).not.toBeNull();
  });
});

describe("sidebar", () => {
  it("has New work, All work, then Workflows and Repos, in that order, and no item rows", async () => {
    await mount();
    const aside = $("aside")!;
    expect($$("aside .new-work, aside .sb-main .ellipsis, aside .section-toggle span:last-child").map((el) => el.textContent)).toEqual([
      "+ New work",
      "All work",
      "Workflows",
      "Emergency investigator",
      "DB slow query check",
      "Plan and build",
      "Quick change",
      "Review code",
      "Repos",
      "orders-api",
      "checkout-web",
      "inventory-service",
    ]);
    expect($$("aside li, aside ul")).toHaveLength(0);
    for (const item of Object.values(ITEMS)) expect(aside.textContent).not.toContain(item.title);
  });

  it("shows needs you and failed badges as a symbol and a count, only above zero; running is no badge", async () => {
    await mount();
    const shown = (name: string) => [...sidebarRow(name).querySelectorAll(".status-count [aria-hidden]")].map((el) => el.textContent);
    expect(shown("All work")).toEqual(["⏸ 1", "✕ 1"]);
    expect(shown("Emergency investigator")).toEqual(["⏸ 1"]);
    expect(shown("Quick change")).toEqual(["✕ 1"]);
    expect(shown("orders-api")).toEqual(["⏸ 1"]);
    expect(shown("checkout-web")).toEqual(["✕ 1"]);
    expect($$(".status-count[data-kind='running']")).toHaveLength(0);
  });

  it("says how many run in words on All work only", async () => {
    await mount();
    expect(sidebarRow("All work").querySelector(".sb-running")?.textContent).toBe("3 running");
    expect($$(".sb-running")).toHaveLength(1);
  });

  it("leaves out zero counts and rows without any badge", async () => {
    await mount();
    expect(sidebarRow("Review code").querySelector(".status-counts")).toBeNull();
    // Only queued: counts nowhere.
    expect(sidebarRow("Plan and build").querySelector(".status-counts")).toBeNull();
    expect(sidebarRow("DB slow query check").querySelector(".status-counts")).toBeNull();
    expect(sidebarRow("Emergency investigator").querySelector('.status-count[data-kind="failed"]')).toBeNull();
    expect($$(".status-count").every((badge) => !/\b0\b/.test(badge.querySelector("[aria-hidden]")?.textContent ?? ""))).toBe(true);
  });

  it("gives every badge a word for assistive technology, so colour is not the only signal", async () => {
    await mount();
    expect([...sidebarRow("All work").querySelectorAll(".status-count .visually-hidden")].map((el) => el.textContent)).toEqual(["1 needs you", "1 failed"]);
  });

  it("does not count a failure from before today in the failed badge", async () => {
    await mount();
    expect(sidebarRow("All work").querySelector('.status-count[data-kind="failed"] [aria-hidden]')?.textContent).toBe("✕ 1");
  });

  it("shows an enabled + on every workflow and repo row, and highlights the selected row", async () => {
    await mount();
    const plus = $$(".sb-plus");
    expect(plus).toHaveLength(8);
    expect(plus.some((el) => el.hasAttribute("aria-disabled"))).toBe(false);
    expect(plus[0]?.getAttribute("aria-label")).toBe("Start Emergency investigator");
    await click(sidebarRow("inventory-service"));
    expect($$(".sb-row[data-selected]").map((el) => el.querySelector(".ellipsis")?.textContent)).toEqual(["inventory-service"]);
  });

  it("collapses the two sections, showing a summary of their badges while collapsed", async () => {
    await mount();
    const toggle = (label: string) => $(`button[aria-label="${label}"]`)!;
    expect(toggle("Collapse Workflows").getAttribute("aria-expanded")).toBe("true");
    expect($(".panel-heading .status-counts")).toBeNull();
    await click(toggle("Collapse Workflows"));
    expect($$(".sb-main").map((el) => el.querySelector(".ellipsis")?.textContent)).toEqual(["All work", "orders-api", "checkout-web", "inventory-service"]);
    expect(toggle("Expand Workflows").getAttribute("aria-expanded")).toBe("false");
    expect([...$$(".panel-heading")[0]!.querySelectorAll(".status-count [aria-hidden]")].map((el) => el.textContent)).toEqual(["⏸ 1", "✕ 1"]);
    await click(toggle("Collapse Repos"));
    expect($$(".sb-main")).toHaveLength(1);
    await click(toggle("Expand Workflows"));
    await click(toggle("Expand Repos"));
    expect($$(".sb-main")).toHaveLength(9);
  });
});

describe("keyboard", () => {
  it("makes every row a focusable native button, so Enter and Space select it", async () => {
    await mount();
    for (const el of $$(".pl-row")) {
      expect(el.tagName).toBe("BUTTON");
      expect((el as HTMLButtonElement).type).toBe("button");
      expect((el as HTMLButtonElement).tabIndex).toBe(0);
      expect((el as HTMLButtonElement).disabled).toBe(false);
    }
  });

  it("opens the drawer from a focused row, moves focus into it and gives it back on Escape", async () => {
    await mount();
    const target = row("Fix rounding in invoice totals") as HTMLButtonElement;
    target.focus();
    expect(document.activeElement).toBe(target);
    // happy-dom does not turn Enter or Space into a click as a browser does for a button; the
    // smoke test presses the keys in the real app.
    await click(target);
    expect(text(".drawer h2")).toBe("Fix rounding in invoice totals");
    expect(document.activeElement).toBe($(".drawer"));
    await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    expect($(".drawer")).toBeNull();
    expect(document.activeElement).toBe(target);
  });

  it("opens the drawer from a focused card the same way", async () => {
    await mount();
    await click(sidebarRow("Quick change"));
    await click(byText('[aria-label="Layout"] button', "Board"));
    const card = $$(".card").find((el) => el.textContent?.includes("Fix rounding"))! as HTMLButtonElement;
    expect(card.tagName).toBe("BUTTON");
    card.focus();
    await click(card);
    expect(document.activeElement).toBe($(".drawer"));
  });
});

describe("focus when items move", () => {
  it("puts focus on the item's row when the drawer closes and the row has moved to another group", async () => {
    const fake = await mount();
    // A row that waits for you opens the full view; closing it brings the drawer back on the item.
    const opener = row("Orders API returns 500 after deploy") as HTMLButtonElement;
    opener.focus();
    await click(opener);
    expect($(".drawer")).toBeNull();
    expect(document.activeElement).toBe($(".expanded"));
    await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    expect(document.activeElement).toBe($(".drawer"));
    // Approving moves the item from Needs you to Running: its row is rendered anew.
    await fake.pushItem({ ...ITEMS.needsYou, state: "running", steps: ITEMS.needsYou.steps.map((step, index) => (index === 2 ? { ...step, state: "running" } : step)) } as ItemRecord);
    expect(opener.isConnected).toBe(false);
    await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    expect($(".drawer")).toBeNull();
    const moved = row("Orders API returns 500 after deploy");
    expect(moved.closest("section")?.getAttribute("aria-label")).toBe("Running");
    expect(document.activeElement).toBe(moved);
  });

  it("puts focus on the item's card when the drawer closes and the card has moved to another column", async () => {
    const fake = await mount();
    await click(sidebarRow("Emergency investigator"));
    await click(byText('[aria-label="Layout"] button', "Board"));
    const opener = $$(".card").find((el) => el.textContent?.includes("Checkout p95"))! as HTMLButtonElement;
    opener.focus();
    await click(opener);
    const [triage, query, propose] = ITEMS.working.steps as [ItemRecord["steps"][number], ItemRecord["steps"][number], ItemRecord["steps"][number]];
    await fake.pushItem({ ...ITEMS.working, steps: [triage, { ...query, state: "passed" }, { ...propose, state: "running" }] } as ItemRecord);
    await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    expect(document.activeElement).toBe($$(".card").find((el) => el.getAttribute("data-item-id") === ITEMS.working.id));
    expect(document.activeElement?.closest(".column")?.querySelector(".column-name")?.textContent).toBe("Propose a fix");
  });

  it("keeps focus on a focused row that moves to another group, without a drawer", async () => {
    const fake = await mount();
    const target = row("Checkout p95 latency spike") as HTMLButtonElement;
    target.focus();
    await fake.pushItem({ ...ITEMS.working, state: "needs_you" } as ItemRecord);
    expect(target.isConnected).toBe(false);
    const moved = row("Checkout p95 latency spike");
    expect(moved.closest("section")?.getAttribute("aria-label")).toBe("Needs you");
    expect(document.activeElement).toBe(moved);
  });

  it("does not take focus back once the user moved it elsewhere", async () => {
    const fake = await mount();
    const target = row("Checkout p95 latency spike") as HTMLButtonElement;
    target.focus();
    (document.activeElement as HTMLElement).blur();
    await fake.pushItem({ ...ITEMS.working, state: "needs_you" } as ItemRecord);
    expect(document.activeElement).toBe(document.body);
  });
});

describe("live updates", () => {
  const titlesIn = (group: string) => groups().find(([name]) => name === group)?.[1];

  it("moves a row to Needs you and updates every count", async () => {
    const fake = await mount();
    await fake.pushItem({ ...ITEMS.working, state: "needs_you" } as ItemRecord);
    expect(titlesIn("Needs you")).toEqual(["Checkout p95 latency spike", "Orders API returns 500 after deploy"]);
    expect(counts()).toEqual(["Active5", "Needs you2", "Done1", "Failed1", "All"]);
    expect([...sidebarRow("All work").querySelectorAll(".status-count [aria-hidden]")].map((el) => el.textContent)).toEqual(["⏸ 2", "✕ 1"]);
    expect(sidebarRow("All work").querySelector(".sb-running")?.textContent).toBe("2 running");
    expect(text('.badge[data-tone="warn"]')).toBe("2");
  });

  it("moves an item that ends from the list's Active view to Done, and shows a new item", async () => {
    const fake = await mount();
    await fake.pushItem({ ...ITEMS.verifying, state: "done" } as ItemRecord);
    expect(titlesIn("Running")).not.toContain("Fix rounding in invoice totals");
    // The board loads again for its counts shortly after an item finishes.
    await act(async () => new Promise((resolve) => setTimeout(resolve, COUNTS_DELAY_MS + 20)));
    expect(counts()).toEqual(["Active4", "Needs you1", "Done2", "Failed1", "All"]);
    await fake.pushItem({ ...ITEMS.queued, id: "item_1a2b3c4d-0099-4a1b-8c1d-000000000099", title: "New investigation" } as ItemRecord);
    expect(titlesIn("Running")?.at(-1)).toBe("New investigation");
    await click(segment("Done"));
    expect(titlesIn("Done today")).toContain("Fix rounding in invoice totals");
  });

  it("updates the kanban and keeps the filter and layout", async () => {
    const fake = await mount();
    await click(sidebarRow("Quick change"));
    await click(byText('[aria-label="Layout"] button', "Board"));
    // The stock item moves on from Fix to Run checks.
    const [fix, checks] = ITEMS.stock.steps as [ItemRecord["steps"][number], ItemRecord["steps"][number]];
    await fake.pushItem({ ...ITEMS.stock, steps: [{ ...fix, state: "passed" }, { ...checks, state: "running" }] } as ItemRecord);
    expect($$(".column-heading").map((el) => el.textContent)).toEqual(["Queued0", "Fix0", "Run checks2", "Done0"]);
    expect(segment("Active").getAttribute("aria-checked")).toBe("true");
  });
});

describe("workflow icons", () => {
  const WORKFLOWS = [
    ["Emergency investigator", "builtin/emergency-investigator", "fire", "rose"],
    ["DB slow query check", "builtin/db-slow-query", "database", "clay"],
    ["Plan and build", "builtin/plan-and-build", "hammer", "sky"],
    ["Quick change", "builtin/quick-change", "bolt", "rose"],
    ["Review code", "builtin/review-only", "eye", "slate"],
  ] as const;
  const iconOf = (el: Element | null | undefined) => [el?.querySelector(".tpl-icon")?.getAttribute("data-icon"), el?.querySelector(".tpl-icon")?.getAttribute("data-tag")];

  it.each(WORKFLOWS)("%s shows its icon in its colour in the sidebar, the board header and the drawer, and none on a list row or a card", async (name, workflowId, icon, color) => {
    const own = { ...ITEMS.queued, id: "item_1a2b3c4d-0098-4a1b-8c1d-000000000098", title: `Item of ${name}`, workflowId } as ItemRecord;
    await mount(fakeBridge(CONNECTED, { boardItems: [own] }));

    expect(iconOf(sidebarRow(name))).toEqual([icon, color]);

    await click(row(own.title));
    expect(iconOf($(".drawer-kind"))).toEqual([icon, color]);

    await click(sidebarRow(name));
    expect(iconOf($(".crumb-here"))).toEqual([icon, color]);
    expect(row(own.title).querySelector(".tpl-icon")).toBeNull();

    await click(byText('[aria-label="Layout"] button', "Board"));
    expect($(".card .tpl-icon")).toBeNull();
  });

  it("says in the drawer that an item started with Commit by itself commits by itself, and says nothing for one that asks", async () => {
    const base = { ...ITEMS.queued, workflowId: "builtin/quick-change" };
    const on = { ...base, id: "item_1a2b3c4d-0096-4a1b-8c1d-000000000096", title: "Commits alone", commitByItself: true } as ItemRecord;
    const off = { ...base, id: "item_1a2b3c4d-0095-4a1b-8c1d-000000000095", title: "Asks first" } as ItemRecord;
    await mount(fakeBridge(CONNECTED, { boardItems: [on, off] }));
    await click(row(on.title));
    expect($(".drawer-kind")?.textContent).toContain("Quick change · commits by itself ·");
    // The last step's row in the Steps tab says it too.
    await click(byText(".drawer-tabs [role=tab]", "Steps"));
    expect($(".step:last-child .step-commit")?.textContent).toContain("commits by itself");
    await click(row(off.title));
    expect($(".drawer-kind")?.textContent).not.toContain("commits by itself");
    await click(byText(".drawer-tabs [role=tab]", "Steps"));
    expect($(".step-commit")).toBeNull();
  });

  it("draws the neutral icon, with no tint, for a workflow the setup does not list, in the drawer", async () => {
    const orphan = { ...ITEMS.queued, id: "item_1a2b3c4d-0097-4a1b-8c1d-000000000097", title: "Orphan", workflowId: "builtin/retired-workflow" } as ItemRecord;
    await mount(fakeBridge(CONNECTED, { boardItems: [orphan] }));
    await click(row("Orphan"));
    expect(iconOf($(".drawer-kind"))).toEqual(["diagram-project", null]);
  });
});
