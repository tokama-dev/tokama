// @vitest-environment happy-dom
import type { ItemRecord } from "@tokama/core";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { App } from "../App.js";
import { CONNECTED, fakeBridge, type Reply } from "../testing/bridge.js";
import { ITEMS, items, NOW } from "../testing/sample.js";
import { SEARCH_DELAY_MS } from "./WorkArea.js";
import { REFRESH_DELAY_MS } from "./useWorkList.js";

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

/**
 * `count` done items, a few a day from today (20 Oct 2025, a Monday) back, newest first:
 * "History 1" is the newest. Every fifth is about the cache.
 */
function history(count: number): ItemRecord[] {
  return Array.from({ length: count }, (_, index) => {
    const at = new Date(NOW);
    const createdAt = new Date(at.getFullYear(), at.getMonth(), at.getDate() - Math.floor(index / 5), 14, 59 - (index % 5)).getTime();
    const n = String(index + 1).padStart(4, "0");
    return { ...ITEMS.done, id: `item_00000000-0000-4000-8000-00000000${n}`, title: `History ${index + 1}${index % 5 === 0 ? " cache" : ""}`, createdAt } as ItemRecord;
  });
}

const mount = async (fake: ReturnType<typeof fakeBridge>) => {
  await act(async () => root.render(<App bridge={fake.bridge} retryDelayMs={10} now={NOW} />));
  return fake;
};
const $ = (selector: string) => container.querySelector(selector);
const $$ = (selector: string) => [...container.querySelectorAll(selector)];
const click = (el: Element | null | undefined) => act(async () => (el as HTMLElement).click());
const button = (label: string) => $$("button").find((el) => el.textContent === label) as HTMLButtonElement | undefined;
const segment = (label: string) => $$(".filter-bar .segmented-option").find((el) => el.querySelector(".segmented-label")?.textContent === label)!;
const titles = () => $$(".pl-title").map((el) => el.textContent);
const groupNames = () => $$(".pl-group").map((el) => el.getAttribute("aria-label"));
const days = () => $$(".pl-day").map((el) => el.textContent);
const choose = (value: string) =>
  act(async () => {
    const element = $(".range") as HTMLSelectElement;
    element.value = value;
    element.dispatchEvent(new Event("change", { bubbles: true }));
  });
const wait = (ms: number) => act(() => new Promise((resolve) => setTimeout(resolve, ms)));
const type = async (text: string) => {
  const input = $(".search-input") as HTMLInputElement;
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    setter.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await wait(SEARCH_DELAY_MS + 50);
};

/** `count` done items from yesterday, so Today hides every one of them. */
function yesterday(count: number): ItemRecord[] {
  return Array.from({ length: count }, (_, index) => {
    const n = String(index + 1).padStart(4, "0");
    return { ...ITEMS.done, id: `item_00000000-0000-4000-8000-0000000a${n}`, title: `Yesterday ${index + 1}`, createdAt: NOW - 24 * 60 * 60_000 - index * 60_000 } as ItemRecord;
  });
}
const counted = () => $$(".filter-bar .segmented-option").map((el) => el.textContent?.replace("✓", ""));
const status = () => $(".pl-hidden")?.parentElement;

describe("range hides finished runs", () => {
  it("shows the range picker on every tab", async () => {
    await mount(fakeBridge(CONNECTED));
    for (const label of ["Active", "Needs you", "Done", "Failed", "All"]) {
      await click(segment(label));
      expect($(".range"), label).not.toBeNull();
    }
  });

  it("makes the Done and Failed counts follow the range, also on Active", async () => {
    await mount(fakeBridge(CONNECTED, { boardItems: yesterday(8) }));
    expect(counted()).toEqual(["Active0", "Needs you0", "Done0", "Failed0", "All"]);
    await choose("7d");
    expect(counted()).toEqual(["Active0", "Needs you0", "Done8", "Failed0", "All"]);
  });

  it("names the hidden runs on an empty Active list, and Show all time moves to All with all time", async () => {
    const fake = await mount(fakeBridge(CONNECTED, { boardItems: yesterday(8) }));
    expect(status()?.getAttribute("role")).toBe("status");
    expect($(".pl-hidden .empty-state-title")?.textContent).toBe("No active runs.");
    expect($(".pl-hidden .empty-state-text")?.textContent).toBe("8 finished runs from earlier are hidden by the range ‘Today’.");
    expect($(".range-hidden")).toBeNull();
    expect($(".pl-empty")).toBeNull();
    await click(button("Show all time"));
    expect(segment("All").getAttribute("aria-checked")).toBe("true");
    expect(($(".range") as HTMLSelectElement).value).toBe("all");
    expect(fake.saveLayout).toHaveBeenLastCalledWith(expect.objectContaining({ lastFilter: { status: "all", range: "all" } }));
    expect(groupNames()).toEqual(["Needs you", "Running", "Done all time", "Failed all time", "Stopped all time"]);
  });

  it("counts one hidden run in the singular", async () => {
    await mount(fakeBridge(CONNECTED, { boardItems: yesterday(1) }));
    expect($(".pl-hidden .empty-state-text")?.textContent).toBe("1 finished run from earlier is hidden by the range ‘Today’.");
  });

  it("keeps the tab on Done and widens only the range", async () => {
    await mount(fakeBridge(CONNECTED, { boardItems: yesterday(8) }));
    await click(segment("Done"));
    expect($(".pl-hidden .empty-state-title")?.textContent).toBe("No done runs in this range.");
    expect($(".pl-hidden .empty-state-text")?.textContent).toBe("8 done runs from earlier are hidden by the range ‘Today’.");
    await click(button("Show all time"));
    expect(segment("Done").getAttribute("aria-checked")).toBe("true");
    expect(($(".range") as HTMLSelectElement).value).toBe("all");
    expect($$(".pl-row")).toHaveLength(8);
  });

  it("counts hidden runs in a hint next to the picker while rows show, and the hint does what Show all time does", async () => {
    await mount(fakeBridge(CONNECTED, { boardItems: [...items, ...yesterday(8)] }));
    expect($(".pl-hidden")).toBeNull();
    // The sample's own earlier runs (3 and 20 days ago) count with the 8 from yesterday.
    const hint = $(".range-hidden") as HTMLElement;
    expect(hint.textContent).toBe("10 hidden");
    expect(hint.getAttribute("title")).toBe("The range ‘Today’ hides 10 finished runs. Show all time.");
    expect(hint.getAttribute("aria-label")).toBe("10 hidden. The range ‘Today’ hides 10 finished runs. Show all time.");
    // Active lists no finished runs, so, as on the empty list, the tab moves to All.
    hint.focus();
    await click(hint);
    expect(($(".range") as HTMLSelectElement).value).toBe("all");
    expect(segment("All").getAttribute("aria-checked")).toBe("true");
    expect($(".range-hidden")).toBeNull();
    expect(document.activeElement).toBe($(".range"));
  });

  it("moves the focus to the picker when Show all time goes away with the empty list", async () => {
    await mount(fakeBridge(CONNECTED, { boardItems: yesterday(8) }));
    const show = button("Show all time")!;
    show.focus();
    expect(document.activeElement).toBe(show);
    await click(show);
    expect(document.activeElement).toBe($(".range"));
  });

  it("keeps the hint's click on the tab of Done, widening only the range", async () => {
    await mount(fakeBridge(CONNECTED, { boardItems: [...items, ...yesterday(8)] }));
    await click(segment("Done"));
    await click($(".range-hidden"));
    expect(segment("Done").getAttribute("aria-checked")).toBe("true");
    expect(($(".range") as HTMLSelectElement).value).toBe("all");
  });

  it("names the hidden runs on an empty All tab and an empty Failed tab", async () => {
    await mount(fakeBridge(CONNECTED, { boardItems: yesterday(8) }));
    await click(segment("All"));
    expect($(".pl-hidden .empty-state-title")?.textContent).toBe("No runs in this range.");
    expect($(".pl-hidden .empty-state-text")?.textContent).toBe("8 finished runs from earlier are hidden by the range ‘Today’.");
    await click(segment("Failed"));
    // The 8 runs are done ones, so none is hidden from Failed.
    expect($(".pl-hidden")).toBeNull();
  });

  it("counts only failed runs on the Failed tab", async () => {
    const failed = yesterday(3).map((item) => ({ ...item, id: item.id.replace("-8000-", "-8001-"), state: "failed" }) as ItemRecord);
    await mount(fakeBridge(CONNECTED, { boardItems: failed }));
    await click(segment("Failed"));
    expect($(".pl-hidden .empty-state-title")?.textContent).toBe("No failed runs in this range.");
    expect($(".pl-hidden .empty-state-text")?.textContent).toBe("3 failed runs from earlier are hidden by the range ‘Today’.");
  });

  it("does not blame the range on an empty Needs you tab", async () => {
    await mount(fakeBridge(CONNECTED, { boardItems: yesterday(8) }));
    await click(segment("Needs you"));
    expect($(".pl-hidden")).toBeNull();
    expect($$(".pl-empty").map((el) => el.textContent)).toEqual(["Nothing waiting"]);
  });

  it("shows no hint while a search is typed", async () => {
    await mount(fakeBridge(CONNECTED, { boardItems: [...items, ...yesterday(8)] }));
    expect($(".range-hidden")).not.toBeNull();
    await type("cache");
    expect($(".range-hidden")).toBeNull();
  });

  it("keeps the per-group lines and shows no message when nothing is hidden", async () => {
    await mount(fakeBridge(CONNECTED, { boardItems: [ITEMS.done as ItemRecord] }));
    expect($(".pl-hidden")).toBeNull();
    expect($(".range-hidden")).toBeNull();
    expect($$(".pl-empty").map((el) => el.textContent)).toEqual(["Nothing waiting", "Nothing running"]);
  });

  it("shows no message while the first page of a finished group is on its way", async () => {
    const fake = fakeBridge(CONNECTED, { boardItems: yesterday(8), reply: (query) => (query.type === "item_list" ? new Promise<Reply>(() => undefined) : undefined) });
    await mount(fake);
    await click(segment("Done"));
    expect($(".pl-hidden")).toBeNull();
    expect($(".range-hidden")).not.toBeNull();
  });
});

describe("long work list", () => {
  it("puts Done under day headers with each day's full count, and pages with Load older", async () => {
    const fake = await mount(fakeBridge(CONNECTED, { boardItems: [...items, ...history(120)] }));
    await click(segment("Done"));
    await choose("30d");
    // The first page: 50 rows. Today has the sample's own done items too.
    expect($$(".pl-row")).toHaveLength(50);
    expect(days().slice(0, 4)).toEqual(["Today6", "Yesterday5", "Sat 18 Oct5", "Fri 17 Oct6"]);
    expect($(".pl-more")?.textContent).toBe("Load olderShowing 50 of 122");
    expect($(".pl-group-count")?.textContent).toBe("122");

    await click(button("Load older"));
    expect($$(".pl-row")).toHaveLength(100);
    // The day the first page ended in keeps one header.
    expect(new Set(days()).size).toBe(days().length);
    await click(button("Load older"));
    expect($$(".pl-row")).toHaveLength(122);
    // The range ends: the line says so and offers all time.
    expect($(".pl-more")?.textContent).toBe("That is everything in the last 30 days.Show all time");
    await click(button("Show all time"));
    expect(($(".range") as HTMLSelectElement).value).toBe("all");
    expect(groupNames()).toEqual(["Done all time"]);
    expect(fake.query).toHaveBeenLastCalledWith(expect.not.objectContaining({ since: expect.anything() }));
  });

  it("shows no day headers for today, nor in Needs you and Running", async () => {
    await mount(fakeBridge(CONNECTED, { boardItems: [...items, ...history(20)] }));
    await click(segment("All"));
    expect(days()).toEqual([]);
    await choose("7d");
    expect(groupNames()).toEqual(["Needs you", "Running", "Done last 7 days", "Failed last 7 days", "Stopped last 7 days"]);
    // Day headers only inside Done and Failed.
    expect($$(".pl-group")[0]!.querySelector(".pl-day")).toBeNull();
    expect($$(".pl-group")[2]!.querySelector(".pl-day")?.textContent).toBe("Today6");
  });

  it("keeps the rows while Load older is on its way, and says so when it fails", async () => {
    let answer: ((reply: Reply) => void) | undefined;
    const fake = fakeBridge(CONNECTED, {
      boardItems: [...items, ...history(80)],
      reply: (query) => ((query as { before?: string }).before !== undefined ? new Promise<Reply>((resolve) => (answer = resolve)) : undefined),
    });
    await mount(fake);
    await click(segment("Done"));
    await choose("30d");
    await click(button("Load older"));
    expect(button("◌ Loading older…")?.disabled).toBe(true);
    expect($$(".pl-row")).toHaveLength(50);
    await act(async () => answer?.({ ok: false, error: { code: "unavailable", message: "no answer" } }));
    expect($(".pl-more [role=alert]")?.textContent).toBe("✕ Could not load older work. The engine did not answer.");
    expect($$(".pl-row")).toHaveLength(50);
    expect(button("Try again")).toBeDefined();
  });

  it("says so when an engine cannot list, and tries again", async () => {
    let fail = true;
    const fake = fakeBridge(CONNECTED, { reply: (query) => (query.type === "item_list" && fail ? { ok: false, error: { code: "invalid_request", message: "unknown query" } } : undefined) });
    await mount(fake);
    await click(segment("Done"));
    expect($(".pl-more [role=alert]")?.textContent).toBe("✕ Could not load this work. The engine did not answer.");
    fail = false;
    await click(button("Try again"));
    expect(titles()).toEqual(["Bump the Postgres driver"]);
  });

  it("searches through the engine after a pause, counts the results, hides groups without one, and clears on Esc", async () => {
    const fake = await mount(fakeBridge(CONNECTED, { boardItems: [...items, ...history(60)] }));
    await click(segment("All"));
    await choose("30d");
    const before = fake.query.mock.calls.length;
    await type("cache");
    const searches = fake.query.mock.calls.slice(before).map(([query]) => query as { type: string; q?: string; group?: string });
    // One request per group, each with the search.
    expect(searches.filter((query) => query.type === "item_list").map((query) => [query.group, query.q])).toEqual([
      ["needs", "cache"],
      ["running", "cache"],
      ["done", "cache"],
      ["failed", "cache"],
      ["stopped", "cache"],
    ]);
    expect(groupNames()).toEqual(["Done last 30 days", "Stopped last 30 days"]);
    // The sample's "Try a cache for prices" and every fifth history item.
    expect($(".search-count")?.textContent).toBe("13 results");
    expect($(".search-input")?.getAttribute("data-active")).toBe("true");

    await act(async () => $(".search-input")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    expect(($(".search-input") as HTMLInputElement).value).toBe("");
    expect(groupNames()).toEqual(["Needs you", "Running", "Done last 30 days", "Failed last 30 days", "Stopped last 30 days"]);
    expect($(".search-count")).toBeNull();
  });

  it("replaces the groups with one message when nothing matches, and can search all time", async () => {
    await mount(fakeBridge(CONNECTED));
    await click(segment("Done"));
    await choose("30d");
    await type("birds");
    expect($(".pl-group")).toBeNull();
    expect($(".pl-no-match")?.textContent).toBe("No work matches ‘birds’Searched titles, repos, workflows and agents in Done · 30 days.Clear searchSearch all time");
    await click(button("Search all time"));
    expect(($(".range") as HTMLSelectElement).value).toBe("all");
    // The query stays; on all time there is no wider search to offer.
    expect(($(".search-input") as HTMLInputElement).value).toBe("birds");
    expect(button("Search all time")).toBeUndefined();
    await click(button("Clear search"));
    expect(groupNames()).toEqual(["Done all time"]);
  });

  it("shows the newest finished cards in a workflow's kanban, and the whole count in the Done column", async () => {
    // 120 done items, all from today (the default range), more than the two pages the kanban loads.
    const today = history(120).map((item, index) => ({ ...item, createdAt: NOW - (index + 1) * 60_000 }) as ItemRecord);
    await mount(fakeBridge(CONNECTED, { boardItems: [...items, ...today] }));
    await click($$(".sb-main").find((el) => el.querySelector(".ellipsis")?.textContent === "Quick change"));
    await click($$('[aria-label="Layout"] button').find((el) => el.textContent?.includes("Board")));
    await click(segment("Done"));
    const done = $$(".column").find((el) => el.querySelector(".column-name")?.textContent === "Done")!;
    // The first page of finished cards (50) is loaded; the number counts every finished item.
    expect(done.querySelectorAll(".card")).toHaveLength(50);
    expect(done.querySelector(".column-count")?.textContent).toBe("121"); // the 120 and the sample's own one: a stopped item is not done
  });

  it("adds an item that finished meanwhile at the top of Done", async () => {
    const fake = await mount(fakeBridge(CONNECTED));
    await click(segment("Done"));
    const running = ITEMS.working as ItemRecord;
    await fake.pushItem({ ...running, state: "done", createdAt: NOW - 60_000 });
    await wait(REFRESH_DELAY_MS + 50);
    expect(titles()[0]).toBe(running.title);
  });

  it("keeps a card that finishes in Done until the list brings it, with its focus", async () => {
    const fake = await mount(fakeBridge(CONNECTED));
    await click($$(".sb-main").find((el) => el.querySelector(".ellipsis")?.textContent === "Emergency investigator"));
    await click($$('[aria-label="Layout"] button').find((el) => el.textContent?.includes("Board")));
    await click(segment("All"));
    const card = () => $(`.card[data-item-id="${ITEMS.working.id}"]`) as HTMLElement | null;
    const column = () => card()?.closest(".column")?.querySelector(".column-name")?.textContent;
    expect(column()).not.toBe("Done");
    card()!.focus();
    await act(async () => card()!.dispatchEvent(new FocusEvent("focusin", { bubbles: true })));
    await fake.pushItem({ ...(ITEMS.working as ItemRecord), state: "done", createdAt: NOW - 60_000 });
    // The item_list page is not in yet: the card is already in Done, never absent, and has the focus.
    expect(column()).toBe("Done");
    expect(document.activeElement).toBe(card());
    await wait(REFRESH_DELAY_MS + 50);
    expect(column()).toBe("Done");
    expect($$(`.card[data-item-id="${ITEMS.working.id}"]`)).toHaveLength(1);
    expect(document.activeElement).toBe(card());
  });

  describe("a finished card on the board of one workflow", () => {
    const open = async (fake: ReturnType<typeof fakeBridge>) => {
      await click($$(".sb-main").find((el) => el.querySelector(".ellipsis")?.textContent === "Emergency investigator"));
      await click($$('[aria-label="Layout"] button').find((el) => el.textContent?.includes("Board")));
      await click(segment("All"));
      return fake;
    };
    const cardTitles = () => $$(".card .card-title").map((el) => el.textContent);
    const elsewhere = { ...ITEMS.done, id: "item_00000000-0000-4000-8000-00000000f001", title: "Elsewhere" } as ItemRecord;

    it("stays in Done when a refresh that was in flight comes back without it", async () => {
      let hold = false;
      let release: ((reply: Reply) => void) | undefined;
      const fake = fakeBridge(CONNECTED, {
        reply: (query) => {
          const q = query as { type: string; group?: string };
          if (!hold || q.type !== "item_list" || q.group !== "done") return undefined;
          hold = false;
          return new Promise<Reply>((resolve) => (release = resolve));
        },
      });
      await mount(fake);
      await open(fake);
      hold = true;
      await fake.pushItem({ ...ITEMS.done, state: "done" } as ItemRecord);
      await wait(REFRESH_DELAY_MS + 50);
      expect(release).toBeDefined();
      await fake.pushItem({ ...(ITEMS.working as ItemRecord), state: "done", createdAt: NOW - 60_000 });
      await act(async () => release?.({ ok: true, data: { items: [], nextCursor: null, total: 0, days: [] } }));
      expect(cardTitles()).toContain(ITEMS.working.title);
      await wait(REFRESH_DELAY_MS + 50);
      expect(cardTitles()).toContain(ITEMS.working.title);
    });

    it("does not show a finished item of another workflow", async () => {
      const fake = await open(await mount(fakeBridge(CONNECTED)));
      await fake.pushItem(elsewhere);
      expect(cardTitles()).not.toContain("Elsewhere");
    });

    it("does not show a finished item from before the range", async () => {
      const fake = await open(await mount(fakeBridge(CONNECTED)));
      await fake.pushItem({ ...ITEMS.done, id: elsewhere.id, workflowId: ITEMS.working.workflowId, title: "Last week", createdAt: NOW - 3 * 24 * 60 * 60_000 } as ItemRecord);
      expect(cardTitles()).not.toContain("Last week");
    });

    it("moves the focus of a card that left the board to its next card, else the previous, else the column heading", async () => {
      const second = { ...ITEMS.working, id: "item_00000000-0000-4000-8000-00000000f002", title: "Second", createdAt: NOW - 3 * 60_000 } as ItemRecord;
      const third = { ...ITEMS.working, id: "item_00000000-0000-4000-8000-00000000f003", title: "Third", createdAt: NOW - 4 * 60_000 } as ItemRecord;
      // A queued card keeps the board on screen when the working column empties.
      const queued = { ...ITEMS.queued, id: "item_00000000-0000-4000-8000-00000000f004", workflowId: ITEMS.working.workflowId } as ItemRecord;
      const fake = await open(await mount(fakeBridge(CONNECTED, { boardItems: [...items, second, third, queued] })));
      await click(segment("Active"));
      const card = (item: ItemRecord) => $(`.card[data-item-id="${item.id}"]`) as HTMLElement;
      const focus = async (item: ItemRecord) => {
        card(item).focus();
        await act(async () => card(item).dispatchEvent(new FocusEvent("focusin", { bubbles: true })));
      };
      const finish = (item: ItemRecord) => fake.pushItem({ ...item, state: "done" } as ItemRecord);
      const all = [ITEMS.working, second, third];
      const order = () => $$(".card[data-item-id]").flatMap((el) => all.filter((item) => item.id === (el as HTMLElement).dataset["itemId"]));
      const [first, middle, last] = order() as [ItemRecord, ItemRecord, ItemRecord];      // A card with cards on both sides finishes: the one below it takes the focus, not the one above.
      await focus(middle);
      await finish(middle);
      expect(document.activeElement).toBe(card(last));
      // The last card finishes: the one before it gets the focus.
      await focus(last);
      await finish(last);
      expect(document.activeElement).toBe(card(first));
      // The only card finishes: the column heading gets it.
      await finish(first);
      expect(document.activeElement?.classList.contains("column-heading")).toBe(true);
    });
  });

  it("moves no focus to a neighbour when the card whose drawer is open leaves the board", async () => {
    const second = { ...ITEMS.working, id: "item_00000000-0000-4000-8000-00000000f002", title: "Second", createdAt: NOW - 3 * 60_000 } as ItemRecord;
    const queued = { ...ITEMS.queued, id: "item_00000000-0000-4000-8000-00000000f004", workflowId: ITEMS.working.workflowId } as ItemRecord;
    const fake = await mount(fakeBridge(CONNECTED, { boardItems: [...items, second, queued] }));
    await click($$(".sb-main").find((el) => el.querySelector(".ellipsis")?.textContent === "Emergency investigator"));
    await click($$('[aria-label="Layout"] button').find((el) => el.textContent?.includes("Board")));
    const card = (item: ItemRecord) => $(`.card[data-item-id="${item.id}"]`) as HTMLElement;
    await click(card(ITEMS.working as ItemRecord));
    card(ITEMS.working as ItemRecord).focus();
    await act(async () => card(ITEMS.working as ItemRecord).dispatchEvent(new FocusEvent("focusin", { bubbles: true })));
    expect(document.activeElement).toBe(card(ITEMS.working as ItemRecord));
    await fake.pushItem({ ...(ITEMS.working as ItemRecord), state: "done" } as ItemRecord);
    expect($(`.card[data-item-id="${ITEMS.working.id}"]`)).toBeNull();
    expect(document.activeElement).not.toBe(card(second));
  });

  it("counts a finished item in its day header before the list answers", async () => {
    const fake = await mount(fakeBridge(CONNECTED, { boardItems: [...items, ...history(120)] }));
    await click(segment("Done"));
    await choose("30d");
    expect(days()[0]).toBe("Today6");
    await fake.pushItem({ ...(ITEMS.working as ItemRecord), state: "done", createdAt: NOW - 60_000 });
    expect(days()[0]).toBe("Today7");
  });

  it("shows a group as loading while its first page is on its way, never the board's rows", async () => {
    let hold = true;
    const fake = fakeBridge(CONNECTED, { boardItems: [...items, ...history(120)], reply: (query) => (query.type === "item_list" && hold ? new Promise<Reply>(() => undefined) : undefined) });
    await mount(fake);
    await click(segment("Done"));
    expect($$(".pl-row")).toHaveLength(0);
    expect($(".pl-group-count")).toBeNull();
    expect($(".pl-empty")).toBeNull();
    hold = false;
    await choose("30d");
    expect($$(".pl-row")).toHaveLength(50);
  });

  it("drops a search reply that comes after the search changed", async () => {
    let late: ((reply: Reply) => void) | undefined;
    const fake = fakeBridge(CONNECTED, {
      reply: (query) => {
        const q = query as { type: string; q?: string; group?: string };
        return q.type === "item_list" && q.q === "ca" && q.group === "needs" ? new Promise<Reply>((resolve) => (late = resolve)) : undefined;
      },
    });
    await mount(fake);
    await click(segment("All"));
    await type("ca");
    await act(async () => $(".search-input")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    await type("birds");
    expect($(".pl-no-match")).not.toBeNull();
    await act(async () => late?.({ ok: true, data: { items: [ITEMS.needsYou], nextCursor: null, total: 1, days: [] } }));
    expect($(".pl-no-match")).not.toBeNull();
    expect(titles()).toEqual([]);
  });

  it("keeps as many rows when an event loads the group again, the oldest moving to the next page, and loads again on reconnect", async () => {
    const fake = await mount(fakeBridge(CONNECTED, { boardItems: [...items, ...history(120)] }));
    await click(segment("Done"));
    await choose("30d");
    await click(button("Load older"));
    expect($$(".pl-row")).toHaveLength(100);
    await fake.pushItem({ ...(ITEMS.working as ItemRecord), state: "done", createdAt: NOW - 60_000 });
    await wait(REFRESH_DELAY_MS + 50);
    expect($$(".pl-row")).toHaveLength(100);
    expect(titles()[0]).toBe(ITEMS.working.title);
    expect($(".pl-more")?.textContent).toBe("Load olderShowing 100 of 123");

    const before = fake.query.mock.calls.length;
    await fake.setConnection({ status: "reconnecting" });
    await fake.setConnection(CONNECTED);
    const again = fake.query.mock.calls.slice(before).map(([query]) => query as { type: string; limit?: number });
    expect(again.filter((query) => query.type === "item_list").map((query) => query.limit)).toEqual([100]);
    expect($$(".pl-row")).toHaveLength(100);
  });
});
