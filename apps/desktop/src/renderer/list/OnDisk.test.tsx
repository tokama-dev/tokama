// @vitest-environment happy-dom
// The Active tab's group of stopped items that still have files on disk, and the header's words for it.
import type { ItemRecord } from "@tokama/core";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { App } from "../App.js";
import { DEFAULT_DESKTOP_STATE } from "../../shared/desktop-state.js";
import { CONNECTED, fakeBridge } from "../testing/bridge.js";
import { ITEMS, items, NOW } from "../testing/sample.js";
import { REFRESH_DELAY_MS } from "./useWorkList.js";
import { SEARCH_DELAY_MS } from "./WorkArea.js";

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

const DAY = 24 * 60 * 60_000;
/** A stopped item that still has files on disk: a worktree by default. */
const kept = (n: number, title: string, ageMs: number, onDisk: object = { worktree: { branch: `tokama/0000002${n}`, commits: 1, uncommittedFiles: 3 }, readCopies: [] }): ItemRecord =>
  ({
    ...ITEMS.stopped,
    id: `item_00000000-0000-4000-8000-0000000b000${n}`,
    title,
    createdAt: NOW - ageMs,
    outcome: { kind: "stopped", detail: "Stopped by you.", at: NOW - ageMs + 60_000 },
    onDisk,
  }) as unknown as ItemRecord;
const RECENT = kept(1, "Move invoice numbering to a database sequence", 30 * 60_000);
const OLD = kept(2, "Try the new CSV parser in the export job", 20 * DAY, { readCopies: [{ repoId: "payments-api", reason: "changed", files: 2 }] });

const mount = async (fake: ReturnType<typeof fakeBridge>, initial = DEFAULT_DESKTOP_STATE) => {
  await act(async () => root.render(<App bridge={fake.bridge} retryDelayMs={10} now={NOW} initial={initial} />));
  return fake;
};
const $ = (selector: string) => container.querySelector(selector);
const $$ = (selector: string) => [...container.querySelectorAll(selector)];
const click = (el: Element | null | undefined) => act(async () => (el as HTMLElement).click());
const segment = (label: string) => $$(".filter-bar .segmented-option").find((el) => el.querySelector(".segmented-label")?.textContent === label)!;
const groupNames = () => $$(".pl-group").map((el) => el.getAttribute("aria-label"));
const group = () => $('.pl-group[data-group="on_disk"]');
const rows = () => $$('.pl-group[data-group="on_disk"] .pl-row');
const summary = () => $(".summary")?.textContent;
const GROUP = "Stopped · still on disk";

describe("the group of stopped items still on disk", () => {
  it("does not hold a stopped item with nothing on disk until the list answers, and holds one with files", async () => {
    const fake = await mount(fakeBridge(CONNECTED, { boardItems: [...items, RECENT] }));
    const onDiskTitles = () => rows().map((row) => row.querySelector(".pl-title")?.textContent);
    await fake.pushItem({ ...ITEMS.working, state: "stopped" } as ItemRecord);
    expect(onDiskTitles()).toEqual([RECENT.title]);
    const another = { ...kept(3, "Rework the retry loop", 10 * 60_000) };
    await fake.pushItem({ ...another, state: "stopped" } as ItemRecord);
    expect(onDiskTitles()).toEqual([another.title, RECENT.title]);
  });

  it("is the last group of the Active tab: every such item whatever its age, newest first, and the range does not apply", async () => {
    await mount(fakeBridge(CONNECTED, { boardItems: [...items, RECENT, OLD] }));
    expect(segment("Active").getAttribute("aria-checked")).toBe("true");
    expect(groupNames()).toEqual(["Needs you", "Running", GROUP]);
    expect($(".range")).not.toBeNull();
    expect($('.pl-group[data-group="on_disk"] .pl-group-count')?.textContent).toBe("2");
    expect(rows().map((row) => row.querySelector(".pl-title")?.textContent)).toEqual([RECENT.title, OLD.title]);
    // The stopped item with nothing on disk is not listed.
    expect($$(".pl-title").map((el) => el.textContent)).not.toContain(ITEMS.stopped.title);
    expect(group()?.querySelector(".pl-group-note")?.textContent).toBe("Tokama removes nothing by itself.");
  });

  it("says where each stopped, what is left on disk, and when, with the word stopped beside the symbol", async () => {
    await mount(fakeBridge(CONNECTED, { boardItems: [...items, RECENT, OLD] }));
    const [recent, old] = rows();
    expect(recent?.querySelector(".pl-mark")?.textContent).toBe("■stopped: ");
    expect(recent?.querySelector(".pl-meta")?.textContent).toContain("stopped at Fix, step 1 of 2");
    expect(recent?.querySelector(".pl-facts")?.textContent).toBe("1 commit · 3 files not committed · worktree kept · tokama/00000021");
    expect(old?.querySelector(".pl-facts")?.textContent).toBe("1 read copy kept");
    // A clock time today, the date on an older day.
    expect(recent?.querySelector(".pl-time")?.textContent).toMatch(/^\d{2}:\d{2}$/);
    expect(old?.querySelector(".pl-time")?.textContent).not.toMatch(/:/);
  });

  it("has no group, no empty line and no header words when nothing stopped holds files", async () => {
    await mount(fakeBridge(CONNECTED, { boardItems: items }));
    expect(groupNames()).toEqual(["Needs you", "Running"]);
    expect($(".pl-empty")?.textContent ?? "").not.toContain("stopped");
    expect(summary()).not.toContain("stopped");
    expect($(".summary-on-disk")).toBeNull();
  });

  it("changes no count but its own: the Active count, and what the tabs and the header say about live and done work", async () => {
    await mount(fakeBridge(CONNECTED, { boardItems: items }));
    const tabs = $$(".filter-bar .segmented-option").map((el) => el.textContent);
    const words = summary();
    act(() => root.unmount());
    root = createRoot(container);
    await mount(fakeBridge(CONNECTED, { boardItems: [...items, RECENT, OLD] }));
    expect($$(".filter-bar .segmented-option").map((el) => el.textContent)).toEqual(tabs);
    expect(summary()).toBe(`${words} · ■ 2 stopped, still on disk`);
  });

  it("is not on the other tabs, and All keeps its own group of stopped items", async () => {
    await mount(fakeBridge(CONNECTED, { boardItems: [...items, RECENT, OLD] }));
    await click(segment("Needs you"));
    expect(group()).toBeNull();
    await click(segment("All"));
    expect(group()).toBeNull();
    expect(groupNames()).toContain("Stopped today");
  });
});

describe("closing the group", () => {
  it("shows one line with the count, remembers the choice, and opens again", async () => {
    const fake = await mount(fakeBridge(CONNECTED, { boardItems: [...items, RECENT, OLD] }));
    const toggle = () => $(".pl-group-toggle") as HTMLButtonElement;
    expect(toggle().getAttribute("aria-expanded")).toBe("true");
    await click(toggle());
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
    expect(rows()).toHaveLength(0);
    expect(toggle().textContent).toBe(`${GROUP}2`);
    expect(fake.saveLayout).toHaveBeenLastCalledWith({ stoppedClosed: true });
    await click(toggle());
    expect(rows()).toHaveLength(2);
    expect(fake.saveLayout).toHaveBeenLastCalledWith({ stoppedClosed: false });
  });

  it("starts closed when the app remembered it closed", async () => {
    await mount(fakeBridge(CONNECTED, { boardItems: [...items, RECENT, OLD] }), { ...DEFAULT_DESKTOP_STATE, stoppedClosed: true });
    expect($(".pl-group-toggle")?.getAttribute("aria-expanded")).toBe("false");
    expect(rows()).toHaveLength(0);
  });
});

describe("the header's words", () => {
  it("go to the Active tab, open the group and focus its name, from another tab", async () => {
    const fake = await mount(fakeBridge(CONNECTED, { boardItems: [...items, RECENT, OLD] }), { ...DEFAULT_DESKTOP_STATE, stoppedClosed: true });
    await click(segment("Done"));
    expect(group()).toBeNull();
    const link = $(".summary-on-disk") as HTMLButtonElement;
    expect(link.textContent).toBe("■ 2 stopped, still on disk");
    await click(link);
    expect(segment("Active").getAttribute("aria-checked")).toBe("true");
    expect(rows()).toHaveLength(2);
    expect(document.activeElement).toBe($(".pl-group-toggle"));
    expect(fake.saveLayout).toHaveBeenCalledWith({ stoppedClosed: false });
  });

  const search = async (text: string) => {
    const input = $(".search-input") as HTMLInputElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, text);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(() => new Promise((resolve) => setTimeout(resolve, SEARCH_DELAY_MS + 100)));
    return input;
  };

  it.each([
    ["hides the group", "zzz-no-hit"],
    ["matches a stopped item", "invoice numbering"],
  ])("end a search that %s, so the group shows and takes the focus", async (_name, text) => {
    await mount(fakeBridge(CONNECTED, { boardItems: [...items, RECENT] }));
    const input = await search(text);
    expect(group() === null).toBe(text === "zzz-no-hit");
    await click($(".summary-on-disk"));
    await act(() => new Promise((resolve) => setTimeout(resolve, REFRESH_DELAY_MS + 100)));
    expect(input.value).toBe("");
    expect(rows()).toHaveLength(1);
    expect(document.activeElement).toBe($(".pl-group-toggle"));
  });

  it("keeps the group when its first load failed, with its error line and Try again", async () => {
    let fail = true;
    const fake = fakeBridge(CONNECTED, {
      boardItems: [...items, RECENT],
      reply: (query) => ((query as { group?: string }).group === "on_disk" && fail ? { ok: false, error: { code: "unavailable", message: "no answer" } } : undefined),
    });
    await mount(fake);
    expect(groupNames()).toContain(GROUP);
    expect($(".pl-group[data-group=on_disk] [role=alert]")?.textContent).toContain("Could not load");
    fail = false;
    await click($$("button").find((el) => el.textContent === "Try again"));
    expect(rows()).toHaveLength(1);
    expect($(".pl-group[data-group=on_disk] [role=alert]")).toBeNull();
  });

  it("show on every tab and say 1 for one item", async () => {
    await mount(fakeBridge(CONNECTED, { boardItems: [...items, RECENT] }));
    for (const label of ["Active", "Needs you", "Done", "Failed", "All"]) {
      await click(segment(label));
      expect($(".summary-on-disk")?.textContent, label).toBe("■ 1 stopped, still on disk");
    }
  });

  it("are a button with a tooltip that says what is left on disk", async () => {
    await mount(fakeBridge(CONNECTED, { boardItems: [...items, RECENT, OLD] }));
    const link = $(".summary-on-disk") as HTMLButtonElement;
    await act(async () => void link.dispatchEvent(new FocusEvent("focusin", { bubbles: true })));
    expect($('.tooltip[role="tooltip"]')?.textContent).toBe("2 stopped items still have a worktree, a branch or a read copy on disk. Show them.");
  });
});

describe("a row's Discard…", () => {
  it("opens the item with its Discard question and sends nothing", async () => {
    const fake = await mount(fakeBridge(CONNECTED, { boardItems: [...items, RECENT, OLD] }));
    const discard = rows()[0]?.parentElement?.querySelector(".pl-discard") as HTMLButtonElement;
    expect(discard.textContent).toBe("Discard…");
    expect(discard.getAttribute("aria-label")).toBe(`Discard… ${RECENT.title}`);
    await click(discard);
    expect($(".finish-confirm-title")).not.toBeNull();
    expect(fake.command).not.toHaveBeenCalled();
    // The list itself keeps the row: nothing was removed.
    expect(rows()).toHaveLength(2);
  });
});

describe("when Discard has removed everything", () => {
  it("the row leaves and both counts go down; with no row left the group and the header words are gone", async () => {
    const fake = await mount(fakeBridge(CONNECTED, { boardItems: [...items, RECENT, OLD] }));
    await fake.pushItem({ ...RECENT, onDisk: undefined } as ItemRecord);
    await act(() => new Promise((resolve) => setTimeout(resolve, REFRESH_DELAY_MS + 400)));
    expect(rows().map((row) => row.querySelector(".pl-title")?.textContent)).toEqual([OLD.title]);
    expect($('.pl-group[data-group="on_disk"] .pl-group-count')?.textContent).toBe("1");
    expect($(".summary-on-disk")?.textContent).toBe("■ 1 stopped, still on disk");
    await fake.pushItem({ ...OLD, onDisk: undefined } as ItemRecord);
    await act(() => new Promise((resolve) => setTimeout(resolve, REFRESH_DELAY_MS + 400)));
    expect(group()).toBeNull();
    expect(summary()).not.toContain("stopped");
  });

  it("a stopped item with files that stops now appears in the group", async () => {
    const fake = await mount(fakeBridge(CONNECTED, { boardItems: [...items, OLD] }));
    expect(rows()).toHaveLength(1);
    await fake.pushItem(RECENT);
    await act(() => new Promise((resolve) => setTimeout(resolve, REFRESH_DELAY_MS + 400)));
    expect(rows()).toHaveLength(2);
  });
});
