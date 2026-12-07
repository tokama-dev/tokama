// @vitest-environment happy-dom
import type { ItemRecord } from "@tokama/core";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConnectionState, ToolsPathInfo, TokamaBridge } from "../shared/bridge.js";
import { DEFAULT_DESKTOP_STATE } from "../shared/desktop-state.js";
import { App } from "./App.js";
import { BACKEND_IDS, backendOf } from "./brand/backends/index.js";
import { brand } from "./brand/index.js";
import { TIP_OPEN_MS } from "./shell/Rail.js";
import { board, CONNECTED, fakeBridge } from "./testing/bridge.js";
import { ITEMS, items, NOW, setup } from "./testing/sample.js";
import { machineReport } from "./testing/machine.js";
import { planReport } from "./testing/usage.js";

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

const render = async (bridge: TokamaBridge, retryDelayMs = 10) => {
  await act(async () => root.render(<App bridge={bridge} retryDelayMs={retryDelayMs} now={NOW} />));
};
const wait = (ms: number) => act(async () => new Promise((resolve) => setTimeout(resolve, ms)));
const $ = (selector: string) => container.querySelector(selector);
const $$ = (selector: string) => [...container.querySelectorAll(selector)];
const text = (selector: string) => $(selector)?.textContent;
const rowTitles = () => $$(".pl-title").map((el) => el.textContent);
/** The sidebar rows: "All work", every workflow and every repo. */
const SIDEBAR_ROWS = 1 + 5 + 3;
const click = (el: Element) => act(async () => (el as HTMLElement).click());
/** A row that opens the drawer: one that waits for you opens the full view. */
const DRAWER_ROW = '.pl-row:not([data-state="needs_you"])';

describe("App shell", () => {
  it("renders the rail, the sidebar and the main area with the brand mark", async () => {
    await render(fakeBridge(CONNECTED).bridge);
    expect($('nav[aria-label="App"]')).not.toBeNull();
    expect($('aside[aria-label="Sidebar"]')).not.toBeNull();
    expect($("main")).not.toBeNull();
    expect($("img")?.getAttribute("src")).toBe(brand.mark32Url);
    expect($('img[alt="Tokama"]')).not.toBeNull();
  });

  it("has every rail destination, one icon per AI tool above the user (who opens About)", async () => {
    await render(fakeBridge(CONNECTED, { reply: (q) => (q.type === "usage" ? { ok: true, data: planReport } : undefined) }).bridge);
    const labels = $$(".rail button").map((button) => button.getAttribute("aria-label"));
    expect(labels).toEqual([
      "Sidebar",
      "Board",
      "Needs you · 1",
      "Insights",
      "Settings",
      "Claude Code · 82% of the weekly window used, near limit · running: Local builder",
      "Codex CLI · 30% of the weekly window used",
      "Ollama · runs on this machine, no plan limit",
      "About Tokama",
    ]);
    expect($('.rail-tools[role="group"]')?.getAttribute("aria-label")).toBe("AI tools");
    expect($('.rail-user[aria-label="About Tokama"]')).not.toBeNull();
  });

  it("shows a tool's windows, reset times and data age in its tooltip, and marks near a limit with the meter's red, never amber", async () => {
    await render(fakeBridge(CONNECTED, { reply: (q) => (q.type === "usage" ? { ok: true, data: planReport } : undefined) }).bridge);
    expect($(".tool-tip")).toBeNull();
    await act(async () => $$(".rail-tool")[1]!.dispatchEvent(new FocusEvent("focusin", { bubbles: true })));
    const tip = $(".tool-tip")!;
    expect($$(".rail-tool")[1]!.hasAttribute("aria-describedby")).toBe(false);
    expect([...tip.querySelectorAll('[role="meter"]')].map((meter) => meter.getAttribute("aria-label"))).toEqual(["Weekly window"]);
    expect(tip.querySelector(".it-aside")?.textContent).toBe("data 34 m old");
    expect($$(".rail .badge").map((badge) => [badge.getAttribute("data-tone"), badge.textContent])).toEqual([
      ["warn", "1"],
      ["fail", "!"],
    ]);
  });

  it("loads the usage report again when a tool's tooltip opens", async () => {
    const fake = fakeBridge(CONNECTED, { reply: (q) => (q.type === "usage" ? { ok: true, data: planReport } : undefined) });
    await render(fake.bridge);
    const usageQueries = () => fake.query.mock.calls.filter(([q]) => q.type === "usage").length;
    expect(usageQueries()).toBe(1);
    await act(async () => $(".rail-tool-wrap")!.dispatchEvent(new MouseEvent("mouseover", { bubbles: true, relatedTarget: document.body })));
    await wait(TIP_OPEN_MS + 30);
    expect(usageQueries()).toBe(2);
  });

  it("opens the rail's Settings on its first page", async () => {
    await render(fakeBridge(CONNECTED, { reply: (q) => (q.type === "usage" ? { ok: true, data: planReport } : undefined) }).bridge);
    await click($('.rail button[aria-label="Settings"]')!);
    expect($(".settings-entry[aria-current='page']")?.textContent).toBe("Agents");
  });

  it("keeps the Insights icon, with no mark, in the top group even while no AI tool is set up", async () => {
    await render(fakeBridge(CONNECTED).bridge);
    expect($(".rail-tools")).toBeNull();
    expect($('.rail button[aria-label="Insights"]')).not.toBeNull();
    await click($('.rail button[aria-label="Insights"]')!);
    expect(text(".main-header h1")).toBe("Insights");
    expect($('.rail button[aria-label="Insights"]')?.getAttribute("aria-current")).toBe("page");
  });

  it("breathes the icon of the tool an agent works on, from the running items", async () => {
    await render(fakeBridge(CONNECTED, { reply: (q) => (q.type === "usage" ? { ok: true, data: planReport } : undefined) }).bridge);
    // The sample's running items work on Local builder, which runs on Claude Code; Run checks has no agent.
    const [claude, codex] = $$(".rail-tool");
    expect(claude!.getAttribute("aria-label")).toMatch(/ · running: Local builder$/);
    expect(claude!.querySelector('.rail-tool-mark[data-breathe="true"]')).not.toBeNull();
    expect(claude!.querySelector(".rail-tool-dot")).not.toBeNull();
    expect(codex!.querySelector("[data-breathe]")).toBeNull();
  });

  it("hides the item drawer on Insights, Settings and About, and reopens the same item on the board", async () => {
    await render(fakeBridge(CONNECTED, { reply: (q) => (q.type === "usage" ? { ok: true, data: planReport } : undefined) }).bridge);
    await click($(DRAWER_ROW)!);
    const title = text(".drawer h2");
    expect($(".drawer")).not.toBeNull();
    expect(title).toBeTruthy();
    for (const [label, leave] of [
      ["Insights", () => click($(".rail-tool")!)],
      ["About", () => click($('.rail-user[aria-label="About Tokama"]')!)],
      ["Settings", () => click($('.rail button[aria-label="Settings"]')!)],
    ] as const) {
      await leave();
      expect($(".drawer"), `no drawer on ${label}`).toBeNull();
      expect($('[aria-label="Resize drawer"]'), `no drawer edge on ${label}`).toBeNull();
      if (label === "Settings") await click($(".settings-back")!);
      else await click($('.rail button[aria-label="Board"]')!);
      expect(text(".drawer h2"), `same item after ${label}`).toBe(title);
    }
  });

  it("opens the drawer's item in the full view and back, keeps it across Insights, and ends it from the sidebar", async () => {
    const fake = fakeBridge(CONNECTED, { reply: (q) => (q.type === "usage" ? { ok: true, data: planReport } : undefined) });
    await render(fake.bridge);
    await click($(DRAWER_ROW)!);
    const title = text(".drawer h2");
    const expand = () => click($('.drawer button[aria-label="Open full view"]')!);
    await expand();
    expect(fake.bridge.countUsage).toHaveBeenCalledExactlyOnceWith("expand_view");
    expect($(".drawer")).toBeNull();
    expect($('[aria-label="Resize drawer"]')).toBeNull();
    expect($('aside[aria-label="Sidebar"]')).not.toBeNull();
    expect($(".main-header")).toBeNull();
    expect($$('main, [role="main"]').length).toBe(1);
    expect(text(".expanded h1")).toBe(title);
    expect(text(".ex-back")).toBe("← All work");

    await click($(".rail-tool")!);
    expect($(".expanded")).toBeNull();
    await click($('.rail button[aria-label="Board"]')!);
    expect(text(".expanded h1"), "back in the full view after Insights").toBe(title);

    await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
    expect($(".expanded")).toBeNull();
    expect(text(".main-header h1")).toBe("All work");
    expect(text(".drawer h2"), "the drawer on the same item").toBe(title);

    await expand();
    expect(fake.bridge.countUsage).toHaveBeenCalledTimes(2);
    await click($$(".sb-main").find((el) => el.textContent?.includes("Plan and build"))!);
    expect($(".expanded")).toBeNull();
    expect(text(".main-header h1")).toBe("Plan and build");
  });

  it("opens New work from Insights or the sidebar while an item is in the full view: the list comes back with the composer", async () => {
    await render(fakeBridge(CONNECTED, { reply: (q) => (q.type === "usage" ? { ok: true, data: planReport } : undefined) }).bridge);
    await click($(DRAWER_ROW)!);
    await click($('.drawer button[aria-label="Open full view"]')!);
    await click($(".rail-tool")!);
    await click($('.rail button[aria-label="Board"]')!);
    expect($(".expanded")).not.toBeNull();
    await click($(".new-work")!);
    expect($(".expanded")).toBeNull();
    expect($(".drawer")).not.toBeNull();
    expect($('form[aria-label="New work"]')?.getAttribute("data-expanded")).toBe("true");
  });

  it("keeps focus on the rail button that leaves the full view's page", async () => {
    await render(fakeBridge(CONNECTED).bridge);
    await click($(DRAWER_ROW)!);
    await click($('.drawer button[aria-label="Open full view"]')!);
    const needsYou = $('.rail button[aria-label^="Needs you"]') as HTMLElement;
    needsYou.focus();
    await click(needsYou);
    expect($(".drawer")).not.toBeNull();
    expect(document.activeElement).toBe(needsYou);
  });

  it("names the Needs you page in the full view's back link", async () => {
    await render(fakeBridge(CONNECTED).bridge);
    await click($('.rail button[aria-label^="Needs you"]')!);
    // The card opens the full view at once.
    await click($(".nr-title")!);
    expect($(".drawer")).toBeNull();
    expect(text(".ex-back")).toBe("← Needs you");
    // The full view stays with the page it was opened on: the board shows its list and the drawer.
    await click($('.rail button[aria-label="Board"]')!);
    expect($(".expanded")).toBeNull();
    expect($(".drawer")).not.toBeNull();
    await click($('.rail button[aria-label^="Needs you"]')!);
    expect(text(".ex-back")).toBe("← Needs you");
  });

  it("opens a work list row that waits for you in the full view with no drawer step; Esc returns to the list with focus on the row", async () => {
    const fake = fakeBridge(CONNECTED);
    await render(fake.bridge);
    const waiting = $('.pl-row[data-state="needs_you"]') as HTMLElement;
    const title = waiting.querySelector(".pl-title")!.textContent;
    waiting.focus();
    await click(waiting);
    expect($(".drawer")).toBeNull();
    expect(text(".expanded h1")).toBe(title);
    expect(text(".ex-back")).toBe("← All work");
    expect(fake.bridge.countUsage).toHaveBeenCalledExactlyOnceWith("expand_view");
    await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
    expect($(".expanded")).toBeNull();
    expect($(".drawer")).toBeNull();
    expect(text(".main-header h1")).toBe("All work");
    expect((document.activeElement as HTMLElement | null)?.dataset["itemId"]).toBe((waiting as HTMLElement).dataset["itemId"]);
  });

  it("keeps the drawer for the rows that do not wait for you", async () => {
    await render(fakeBridge(CONNECTED).bridge);
    for (const row of $$('.pl-row:not([data-state="needs_you"])')) {
      await click(row);
      expect($(".drawer"), row.textContent ?? "").not.toBeNull();
      expect($(".expanded")).toBeNull();
    }
  });

  it("leaves focus on the rail button that hid the drawer, also after a round trip", async () => {
    await render(fakeBridge(CONNECTED, { reply: (q) => (q.type === "usage" ? { ok: true, data: planReport } : undefined) }).bridge);
    await click($(DRAWER_ROW)!);
    // A tool icon would move the focus to that tool's list; the Insights icon leaves it where it was.
    const insights = $('.rail button[aria-label="Insights"]') as HTMLElement;
    for (let trip = 0; trip < 2; trip++) {
      insights.focus();
      await click(insights);
      expect($(".drawer")).toBeNull();
      expect(document.activeElement, `trip ${trip}`).toBe(insights);
      await click($('.rail button[aria-label="Board"]')!);
      expect($(".drawer")).not.toBeNull();
    }
  });

  it("opens the Insights page from the rail and goes back with Board", async () => {
    await render(fakeBridge(CONNECTED, { reply: (q) => (q.type === "usage" ? { ok: true, data: planReport } : undefined) }).bridge);
    await click($('.rail button[aria-label="Insights"]')!);
    expect(text(".main-header h1")).toBe("Insights");
    expect($('.rail button[aria-label="Insights"]')?.getAttribute("aria-current")).toBe("page");
    expect(document.activeElement?.tagName).not.toBe("H3");
    expect($(".rail-tools")?.hasAttribute("aria-current")).toBe(false);
    expect($('.rail button[aria-label="Board"]')?.hasAttribute("aria-current")).toBe(false);
    expect($$(".ins-limit-tool").map((tool) => tool.textContent)).toEqual(["Claude CodeMAX", "Codex CLIPLUS", "OLOllama"]);
    await click($('.rail button[aria-label="Board"]')!);
    expect(text(".main-header h1")).toBe("All work");
  });

  it("saves the AI tool picked on the Usage tab, and opens on the one the last run saved", async () => {
    const reply = (q: { type: string }) => (q.type === "usage" ? { ok: true as const, data: planReport } : undefined);
    const fake = fakeBridge(CONNECTED, { reply });
    await render(fake.bridge);
    await click($(".rail-tool")!);
    await click($$('[aria-label="AI tool"] [role="radio"]')[2]!);
    expect(fake.saveLayout).toHaveBeenLastCalledWith({ usageTool: "codex-cli" });
    await click($$('[aria-label="AI tool"] [role="radio"]')[0]!);
    expect(fake.saveLayout).toHaveBeenLastCalledWith({ usageTool: undefined });
    await act(async () => root.unmount());
    root = createRoot(container);
    const again = fakeBridge(CONNECTED, { reply });
    await act(async () => root.render(<App bridge={again.bridge} retryDelayMs={10} now={NOW} initial={{ ...DEFAULT_DESKTOP_STATE, usageTool: "ollama" }} />));
    await click($('.rail button[aria-label="Insights"]')!);
    expect($('[aria-label="AI tool"] [aria-checked="true"]')?.getAttribute("aria-label")).toBe("Ollama");
  });

  describe("a click on an AI tool icon", () => {
    const reply = (q: { type: string }) => (q.type === "usage" ? { ok: true as const, data: planReport } : undefined);
    const checked = () => {
      const radio = $('[aria-label="AI tool"] [aria-checked="true"]');
      return radio?.getAttribute("aria-label") ?? radio?.textContent;
    };
    /** The AI filter values saved so far, in order. */
    const savedTools = (fake: ReturnType<typeof fakeBridge>) => fake.saveLayout.mock.calls.flatMap(([layout]) => (layout !== undefined && "usageTool" in layout ? [layout.usageTool] : []));
    const toolHeading = () => document.activeElement?.textContent;

    it("moves the AI filter to All and saves it when the filter was on another tool, and focuses that tool's list", async () => {
      const fake = fakeBridge(CONNECTED, { reply });
      await act(async () => root.render(<App bridge={fake.bridge} retryDelayMs={10} now={NOW} initial={{ ...DEFAULT_DESKTOP_STATE, usageTool: "ollama" }} />));
      await click($$(".rail-tool")[1]!);
      expect(checked()).toContain("All");
      expect(savedTools(fake)).toEqual([undefined]);
      expect(toolHeading()).toBe("Codex CLI");
    });

    it("saves nothing when the filter is on that tool or on All, and goes back to this week", async () => {
      const fake = fakeBridge(CONNECTED, { reply });
      await act(async () => root.render(<App bridge={fake.bridge} retryDelayMs={10} now={NOW} initial={{ ...DEFAULT_DESKTOP_STATE, usageTool: "codex-cli" }} />));
      await click($$(".rail-tool")[1]!);
      expect(checked()).toBe("Codex CLI");
      await click($$(".rail-tool")[2]!);
      expect(checked()).toContain("All");
      expect(savedTools(fake)).toEqual([undefined]);
      await click($$(".rail-tool")[0]!);
      expect(savedTools(fake)).toEqual([undefined]);
      // Last week is chosen, then a tool click brings back this week.
      await click($$('[aria-label="Week"] [role="radio"]')[1]!);
      expect($('[aria-label="Week"] [aria-checked="true"]')?.textContent).toContain("Last week");
      await click($$(".rail-tool")[0]!);
      expect($('[aria-label="Week"] [aria-checked="true"]')?.textContent).toContain("This week");
    });

    it("opens the page as it was left on a click on the Insights icon, with no tool landed on, also after a landing", async () => {
      await render(fakeBridge(CONNECTED, { reply }).bridge);
      await click($('.rail button[aria-label="Insights"]')!);
      expect(text(".main-header h1")).toBe("Insights");
      expect(document.activeElement?.tagName).not.toBe("H3");
      await click($$(".rail-tool")[1]!);
      expect(toolHeading()).toBe("Codex CLI");
      await click($('.rail button[aria-label="Board"]')!);
      await click($('.rail button[aria-label="Insights"]')!);
      expect(document.activeElement?.tagName).not.toBe("H3");
    });

    it("drops a landing that still waits for its report when the week is picked by hand", async () => {
      let hang = false;
      const slow = (q: { type: string; window?: string }) => {
        if (q.type !== "usage") return undefined;
        if (q.window === "current" && hang) return new Promise<never>(() => undefined);
        return { ok: true as const, data: q.window === "previous" ? { ...planReport, week: { ...planReport.week!, window: "previous" as const } } : planReport };
      };
      await render(fakeBridge(CONNECTED, { reply: slow }).bridge);
      await click($('.rail button[aria-label="Insights"]')!);
      await click($$('[aria-label="Week"] [role="radio"]')[1]!);
      expect($$(".ins-list").length).toBeGreaterThan(0);
      hang = true;
      // This week's report never comes, so the click's landing waits.
      await click($$(".rail-tool")[1]!);
      expect($('[aria-label="Week"] [aria-checked="true"]')?.textContent).toContain("This week");
      expect(document.activeElement?.tagName).not.toBe("H3");
      await click($$('[aria-label="Week"] [role="radio"]')[1]!);
      expect($$(".ins-list").length).toBeGreaterThan(0);
      expect(document.activeElement?.tagName).not.toBe("H3");
    });
  });

  it("opens the board and its New work composer from the Machine tab's empty state", async () => {
    const reply = (q: { type: string }) => (q.type === "machine" ? { ok: true as const, data: { ...machineReport, items: [] } } : q.type === "usage" ? { ok: true as const, data: planReport } : undefined);
    await render(fakeBridge(CONNECTED, { reply }).bridge);
    await click($(".rail-tool")!);
    await click($$('[role="tab"]').find((tab) => tab.textContent === "Machine")!);
    expect(text(".mc-empty")).toContain("No items running.");
    await click($(".mc-new")!);
    expect(text(".main-header h1")).toBe("All work");
    expect($('form[aria-label="New work"]')?.getAttribute("data-expanded")).toBe("true");
  });

  it("closes a tool's tooltip on Escape and brings it back when the pointer or focus returns", async () => {
    await render(fakeBridge(CONNECTED, { reply: (q) => (q.type === "usage" ? { ok: true, data: planReport } : undefined) }).bridge);
    const tool = $(".rail-tool")!;
    expect($(".tool-tip")).toBeNull();
    await act(async () => tool.dispatchEvent(new FocusEvent("focusin", { bubbles: true })));
    expect($(".tool-tip")).not.toBeNull();
    await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    expect($(".tool-tip")).toBeNull();
    await act(async () => tool.parentElement!.dispatchEvent(new MouseEvent("mouseover", { bubbles: true, relatedTarget: document.body })));
    await wait(TIP_OPEN_MS + 30);
    expect($(".tool-tip")).not.toBeNull();
  });

  it("shows the needs-you count as an amber badge and no attention badge at zero", async () => {
    await render(fakeBridge(CONNECTED).bridge);
    expect($$(".badge").map((badge) => [badge.getAttribute("data-tone"), badge.textContent])).toEqual([["warn", "1"]]);
  });

  it("counts needs-you items across all workflows", async () => {
    const waiting = { ...ITEMS.stock, state: "needs_you" } as ItemRecord;
    await render(fakeBridge(CONNECTED, { boardItems: [...items.filter((item) => item !== ITEMS.stock), waiting] }).bridge);
    expect(text('.badge[data-tone="warn"]')).toBe("2");
  });

  it("queries the setup and the board", async () => {
    const { bridge, query } = fakeBridge(CONNECTED);
    await render(bridge);
    expect(query.mock.calls.map(([q]) => q)).toEqual([{ type: "setup" }, { type: "board" }, { type: "usage", window: "current" }, { type: "diagnostics_settings" }, { type: "diagnostics_settings" }, { type: "diagnostics_list", types: ["crash"], unsent: true, limit: 1 }, { type: "diagnostics_settings" }, { type: "item_list", group: "on_disk", limit: 50 }]);
  });

  it("shows the All work header and the list", async () => {
    await render(fakeBridge(CONNECTED).bridge);
    expect(text(".main-header h1")).toBe("All work");
    expect($('section[aria-label="Board"] .pipeline-list')).not.toBeNull();
    expect(text(".main-header")).not.toContain("connected");
  });

  it("hides and shows the sidebar from the rail, controlling it only while it exists", async () => {
    await render(fakeBridge(CONNECTED).bridge);
    const toggle = $('button[aria-label="Sidebar"]')!;
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    expect(toggle.getAttribute("aria-controls")).toBe($("aside")?.id);
    await click(toggle);
    expect($("aside")).toBeNull();
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    expect(toggle.hasAttribute("aria-controls")).toBe(false);
    await click(toggle);
    expect($("aside")).not.toBeNull();
  });

  it("marks the buttons that are not wired yet as aria-disabled", async () => {
    await render(fakeBridge(CONNECTED).bridge);
    const disabled = $$('[aria-disabled="true"]').map((el) => el.getAttribute("aria-label") ?? el.textContent);
    expect(disabled).toEqual([]);
    expect($('button[aria-label="Sidebar"]')?.hasAttribute("aria-disabled")).toBe(false);
  });

  it("opens Settings in place of the rail and the sidebar, switches to Workflows, and Back leads to the board", async () => {
    const fake = fakeBridge(CONNECTED, { reply: (query) => (query.type === "workflows" ? { ok: true, data: { workflows: [] } } : undefined) });
    await render(fake.bridge);
    await click($('button[aria-label="Settings"]')!);
    expect($("nav.rail")).toBeNull();
    expect($('nav[aria-label="Settings"] [aria-current="page"]')?.textContent).toBe("Agents");
    await click($$('nav[aria-label="Settings"] button').find((el) => el.textContent === "Workflows")!);
    expect($('nav[aria-label="Settings"] [aria-current="page"]')?.textContent).toBe("Workflows");
    expect(fake.query).toHaveBeenCalledWith({ type: "workflows" });
    await click($$("nav button").find((el) => el.textContent === "← Back")!);
    expect($("nav.rail")).not.toBeNull();
    expect(rowTitles().length).toBeGreaterThan(0);
  });
});

describe("App live updates", () => {
  it("keeps an event that arrives while the first load is in flight", async () => {
    let releaseBoards: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => (releaseBoards = resolve));
    const fake = fakeBridge(CONNECTED);
    const answer = fake.query.getMockImplementation()!;
    fake.query.mockImplementation(async (q) => {
      if (q.type === "board") await gate;
      return answer(q);
    });
    await render(fake.bridge);
    await fake.pushItem({ ...ITEMS.working, state: "needs_you" } as ItemRecord);
    await act(async () => releaseBoards?.());
    const row = $$(".pl-row").find((el) => el.textContent?.includes("Checkout p95 latency spike"));
    expect(row?.closest("section")?.getAttribute("aria-label")).toBe("Needs you");
  });

  it("queries again on every return to connected", async () => {
    const fake = fakeBridge(CONNECTED);
    await render(fake.bridge);
    // The setup, the board, usage, the diagnostics badge (the sharing answer, then the crash entries), the crash flag, the sharing answer (read once per run: a return to connected does not ask the question again), and the stopped items still on disk.
    expect(fake.query).toHaveBeenCalledTimes(8);
    await fake.setConnection({ status: "reconnecting" });
    expect(fake.query).toHaveBeenCalledTimes(8);
    await fake.setConnection({ status: "connected", engineId: "e-1" });
    expect(fake.query).toHaveBeenCalledTimes(15);
  });

  it("replaces the board with the engine's current one after a reconnect, whatever the events said", async () => {
    // The engine restarted while the app was away: its seq started over, an item changed and
    // another is gone. The reload wins over what was shown before.
    const fake = fakeBridge(CONNECTED);
    await render(fake.bridge);
    expect(rowTitles()).toContain("Orders API returns 500 after deploy");
    const answer = fake.query.getMockImplementation()!;
    const current = items.filter((item) => item.id !== ITEMS.needsYou.id).map((item) => (item.id === ITEMS.working.id ? { ...item, state: "needs_you" } : item));
    fake.query.mockImplementation(async (q) => (q.type === "board" ? { ok: true, data: board(current as typeof items) } : answer(q)));
    await fake.setConnection({ status: "reconnecting" });
    expect(text('.health[data-status="reconnecting"]')).toContain("reconnecting");
    await fake.setConnection({ status: "connected", engineId: "e-2" });
    expect(rowTitles()).not.toContain("Orders API returns 500 after deploy");
    const row = $$(".pl-row").find((el) => el.textContent?.includes("Checkout p95 latency spike"));
    expect(row?.closest("section")?.getAttribute("aria-label")).toBe("Needs you");
  });

  it("does not query before the engine is connected", async () => {
    const fake = fakeBridge({ status: "starting" });
    await render(fake.bridge);
    expect(fake.query).not.toHaveBeenCalled();
    await fake.setConnection(CONNECTED);
    expect(fake.query).toHaveBeenCalledTimes(8);
  });

  it("shows a failed load as text", async () => {
    const fake = fakeBridge(CONNECTED, { reply: (q) => (q.type === "setup" ? { ok: false, error: { code: "timeout", message: "the engine did not answer" } } : undefined) });
    await render(fake.bridge);
    expect($(".board")?.textContent).toContain("the engine did not answer");
  });

  it("unsubscribes from the connection and the events on unmount", async () => {
    const fake = fakeBridge(CONNECTED);
    await render(fake.bridge);
    act(() => root.unmount());
    expect(fake.stops.connection).toHaveBeenCalledOnce();
    // The engine data, the work list, the usage report, the diagnostics badge and the crash prompt each listen.
    expect(fake.stops.event).toHaveBeenCalledTimes(5);
    root = createRoot(container);
  });
});

describe("App engine health under New work", () => {
  const health = () => $(".engine-line .health");

  it.each([
    [{ status: "starting" }, "◌", "starting"],
    [{ status: "reconnecting" }, "◐", "reconnecting"],
  ] as const)("shows %j as a symbol and a word", async (state, symbol, word) => {
    await render(fakeBridge(state).bridge);
    expect(text(".engine-line")).toContain("This machine");
    expect(health()?.getAttribute("data-status")).toBe(state.status);
    expect(text(".health .symbol")).toBe(symbol);
    expect(text(".health .health-word")).toBe(word);
  });

  it("shows a healthy engine as nothing to see: no mark, a hidden word, and the status region kept", async () => {
    await render(fakeBridge({ status: "connected", engineId: "e-42" }).bridge);
    expect($(".health .symbol")).toBeNull();
    expect(text(".health .visually-hidden")).toBe("engine connected");
    expect($(".health .health-word")).toBeNull();
    expect(health()?.getAttribute("role")).toBe("status");
    expect(health()?.hasAttribute("title")).toBe(false);
  });

  it("follows pushed changes, in the same status region", async () => {
    const fake = fakeBridge(CONNECTED);
    await render(fake.bridge);
    const region = health();
    await fake.setConnection({ status: "reconnecting" });
    expect(text(".health .health-word")).toBe("reconnecting");
    expect(health()).toBe(region);
    await fake.setConnection({ status: "connected", engineId: "e-2" });
    expect($(".health .health-word")).toBeNull();
    expect(text(".health .visually-hidden")).toBe("engine connected");
  });
});

const ownIcons = BACKEND_IDS.map((id) => backendOf(id).iconUrl);

describe("App engine failure", () => {
  const failed: ConnectionState = {
    status: "failed",
    reason: "the engine exited with code 1 <img src=x onerror=alert(1)>",
    logPath: "/home/a/.tokama/run/engine.log",
    logTail: ["Error: Cannot find module", "  at main.js:1"],
  };

  it("shows the reason, the log path and the log tail in the board area, as text", async () => {
    await render(fakeBridge(failed).bridge);
    expect(text(".engine-line .health-word")).toBe("not available");
    const board = $(".board")!;
    expect(board.querySelector(".failure-kicker")?.textContent).toBe("✕ Engine not running");
    expect(board.querySelector(".failure-title")?.textContent).toBe("The engine is not available");
    expect($$(".board button").map((button) => button.textContent)).toEqual(["Try again"]);
    expect(board.textContent).toContain(failed.reason);
    expect(board.textContent).toContain(failed.logPath);
    expect(board.querySelector("pre")?.textContent).toBe("Error: Cannot find module\n  at main.js:1");
    expect($$("img:not(.backend-mark)")).toHaveLength(1);
    // The rail's Insights button shows the Claude Code mark; it is not in the board area.
    for (const mark of $$("img.backend-mark")) expect(ownIcons).toContain(mark.getAttribute("src"));
  });

  it("leaves out the log block when the tail is empty", async () => {
    await render(fakeBridge({ ...failed, logTail: [] }).bridge);
    expect($("pre")).toBeNull();
  });

  it("clears the sidebar and the badge when the connection fails after a load", async () => {
    const fake = fakeBridge(CONNECTED);
    await render(fake.bridge);
    expect($$(".sb-row")).toHaveLength(SIDEBAR_ROWS);
    await fake.setConnection(failed);
    expect($$(".sb-row")).toHaveLength(1);
    expect($$(".pl-row")).toHaveLength(0);
    expect($(".badge")).toBeNull();
    expect(text(".main-header h1")).toBe("All work");
    expect(text(".board .failure-title")).toBe("The engine is not available");
  });
});

describe("App failed loads", () => {
  const failing = () => {
    let failures = 0;
    const control = { failNext: 0 };
    const fake = fakeBridge(CONNECTED, {
      reply: (q) => {
        if (q.type !== "setup" || control.failNext === 0) return undefined;
        control.failNext--;
        failures++;
        return { ok: false, error: { code: "timeout", message: `the engine did not answer (${failures})` } };
      },
    });
    const setupQueries = () => fake.query.mock.calls.filter(([q]) => q.type === "setup").length;
    return { fake, control, setupQueries };
  };

  it("retries a failed load once after a short delay", async () => {
    const { fake, control, setupQueries } = failing();
    control.failNext = 1;
    // The delay runs on a fake clock: on a slow machine a real 20 ms could pass before the failure is read.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await render(fake.bridge, 20);
      expect(text(".board .failure")).toContain("the engine did not answer (1)");
      expect(setupQueries()).toBe(1);
      await act(async () => vi.advanceTimersByTimeAsync(20));
      expect(setupQueries()).toBe(2);
      expect($(".board .failure")).toBeNull();
      expect($$(".sb-row")).toHaveLength(SIDEBAR_ROWS);
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows the failure and offers Retry when the setup loads but the board fails", async () => {
    let boardFails = true;
    const fake = fakeBridge(CONNECTED, {
      reply: (q) => (q.type === "board" && boardFails ? { ok: false, error: { code: "timeout", message: "the board did not answer" } } : undefined),
    });
    await render(fake.bridge, 1_000_000);
    expect(text(".board .failure")).toContain("the board did not answer");
    expect($(".board .failure-title")?.textContent).toBe("✕Could not load the setup and items");
    // Nothing is half-shown: no data until both queries succeed.
    expect($$(".sb-row")).toHaveLength(1);
    boardFails = false;
    await click($$(".board button").find((button) => button.textContent === "Retry")!);
    expect($(".board .failure")).toBeNull();
    expect($$(".sb-row")).toHaveLength(SIDEBAR_ROWS);
  });

  it("stops after one retry and offers a Retry action", async () => {
    const { fake, control, setupQueries } = failing();
    control.failNext = 2;
    await render(fake.bridge, 10);
    await wait(40);
    expect(setupQueries()).toBe(2);
    expect(text(".board .failure")).toContain("the engine did not answer (2)");
    const retry = $$(".board button").find((button) => button.textContent === "Retry")!;
    await click(retry);
    expect(setupQueries()).toBe(3);
    expect($(".board .failure")).toBeNull();
    expect($$(".sb-row")).toHaveLength(SIDEBAR_ROWS);
  });

  it("marks the sidebar and the badge stale when a reload fails, and clears the mark on success", async () => {
    const { fake, control } = failing();
    await render(fake.bridge, 10);
    expect(text('.badge[data-tone="warn"]')).toBe("1");
    control.failNext = 2;
    await fake.setConnection({ status: "reconnecting" });
    await fake.setConnection({ status: "connected", engineId: "e-1" });
    await wait(40);
    expect(text(".panel .stale")).toBe("!Out of date: the last update failed");
    expect($(".panel")?.hasAttribute("data-stale")).toBe(true);
    expect(rowTitles()).toContain("Orders API returns 500 after deploy");
    expect($(".badge")).toBeNull();
    expect($(".rail button[aria-label='Needs you · out of date']")).not.toBeNull();
    await click($$(".board button").find((button) => button.textContent === "Retry")!);
    expect($(".panel .stale")).toBeNull();
    expect(text('.badge[data-tone="warn"]')).toBe("1");
  });
});

describe("health from the engine", () => {
  const loggedOut = { ...setup, health: { git: { ok: true }, clis: [{ cliId: "claude-code", installed: true, loggedIn: false }], config: [] } };
  const loggedIn = { ...setup, health: { git: { ok: true }, clis: [{ cliId: "claude-code", installed: true, loggedIn: true }], config: [] } };

  it("shows a logged-out CLI from the setup, and checks again on window focus and when Attention opens", async () => {
    let current = loggedOut;
    const fake = fakeBridge(CONNECTED, { reply: (q) => (q.type === "setup" ? { ok: true, data: current } : undefined) });
    await render(fake.bridge);
    const attention = () => $$('nav[aria-label="App"] button').find((el) => el.getAttribute("aria-label")?.startsWith("Attention"))!;
    expect(attention().getAttribute("aria-label")).toBe("Attention · Claude Code is logged out");
    const setupQueries = () => fake.query.mock.calls.filter(([q]) => q.type === "setup").length;

    let before = setupQueries();
    await click(attention());
    await wait(0);
    expect(setupQueries()).toBe(before + 1);
    expect($(".attention-popup")).not.toBeNull();

    current = loggedIn;
    before = setupQueries();
    await act(async () => void window.dispatchEvent(new Event("focus")));
    await wait(0);
    expect(setupQueries()).toBe(before + 1);
    // Signed in: the button and its open popup are gone.
    expect(attention()).toBeUndefined();
    expect($(".attention-popup")).toBeNull();
  });

  describe("the login shell's PATH", () => {
    const healthy = { ...setup, health: { git: { ok: true }, clis: [], config: [] } };
    const attention = () => $$('nav[aria-label="App"] button').find((el) => el.getAttribute("aria-label")?.startsWith("Attention"))!;
    const open = async (toolsPath: ToolsPathInfo) => {
      const fake = fakeBridge(CONNECTED, { toolsPath, reply: (q) => (q.type === "setup" ? { ok: true, data: healthy } : undefined) });
      await render(fake.bridge);
      await wait(0);
      return fake;
    };

    it("lists a login shell that could not be read, in words, under Attention", async () => {
      const fake = await open({ source: "inherited", shell: "zsh", problem: "Your login shell (zsh) did not answer within 5 s." });
      expect(fake.bridge.getToolsPath).toHaveBeenCalledTimes(1);
      expect(attention().getAttribute("aria-label")).toBe("Attention · Your shell's PATH was not read");
      await click(attention());
      expect(text(".attention-what")).toBe("Your shell's PATH was not read");
      expect(text(".attention-item .mono")).toContain("Your login shell (zsh) did not answer within 5 s.");
    });

    it("shows nothing when the login shell was read", async () => {
      await open({ source: "login-shell", shell: "zsh" });
      expect(attention()).toBeUndefined();
    });
  });
});
