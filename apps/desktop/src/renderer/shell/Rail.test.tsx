// @vitest-environment happy-dom
import type { UsageReport } from "@tokama/core";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { updateChip } from "../../shared/update.js";
import { ITEMS, NOW, setup } from "../testing/sample.js";
import { atLimit, planReport } from "../testing/usage.js";
import { Rail, TIP_CLOSE_MS, TIP_OPEN_MS } from "./Rail.js";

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

const noop = () => undefined;
function render(props: Partial<Parameters<typeof Rail>[0]> = {}) {
  act(() =>
    root.render(
      <Rail panelOpen panelId="sidebar" onTogglePanel={noop} needsYou={0} issues={[]} usage={planReport} now={NOW} aboutOpen={false} needsYouOpen={false} onBoard={noop} onNeedsYou={noop} onAbout={noop} onSettings={noop} {...props} />,
    ),
  );
}

/** The plan report with Codex CLI's one window at `percent`. */
const codexAt = (percent: number): UsageReport => ({ ...planReport, clis: planReport.clis.map((cli) => (cli.cliId === "codex-cli" ? { ...cli, windows: [{ window: "seven_day", usedPercent: percent, resetsAt: NOW + 3_600_000 }] } : cli)) }) as UsageReport;
const health = { ...setup.health, clis: [{ cliId: "claude-code" as const, installed: true, loggedIn: true, version: "2.1.331" }, { cliId: "codex-cli" as const, installed: true, loggedIn: true, version: "0.142.0" }] };

/** The rail button whose name starts with `name`. */
const button = (name: string) => [...container.querySelectorAll<HTMLButtonElement>(".rail button")].find((el) => el.getAttribute("aria-label")?.startsWith(name))!;
const mark = (name: string) => button(name).querySelector(".badge")?.textContent ?? null;
const tools = () => [...container.querySelectorAll<HTMLButtonElement>(".rail-tool")];
const wrapOf = (name: string) => button(name).parentElement!;
const tipOf = () => container.querySelector<HTMLElement>('[role="tooltip"].tool-tip');
const meters = (parent: ParentNode) => [...parent.querySelectorAll('[role="meter"]')].map((meter) => [meter.getAttribute("aria-label"), meter.getAttribute("aria-valuetext")]);
const hover = (name: string) => act(() => void wrapOf(name).dispatchEvent(new MouseEvent("mouseover", { bubbles: true, relatedTarget: document.body })));
const leaveTo = (name: string, to: Element) => act(() => void wrapOf(name).dispatchEvent(new MouseEvent("mouseout", { bubbles: true, relatedTarget: to })));
const focus = (name: string) => act(() => void button(name).dispatchEvent(new FocusEvent("focusin", { bubbles: true })));
const blur = (name: string) => act(() => void button(name).dispatchEvent(new FocusEvent("focusout", { bubbles: true, relatedTarget: document.body })));
const escape = () => act(() => void document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
const wait = (ms: number) => act(() => void vi.advanceTimersByTime(ms));

describe("Rail: the AI tools", () => {
  it("shows one button per AI tool in the app's order, each named by its ring", () => {
    render();
    expect(container.querySelector('[role="group"]')?.getAttribute("aria-label")).toBe("AI tools");
    expect(tools().map((tool) => tool.getAttribute("aria-label"))).toEqual([
      "Claude Code · 82% of the weekly window used, near limit",
      "Codex CLI · 30% of the weekly window used",
      "Ollama · runs on this machine, no plan limit",
    ]);
    // They stand at the bottom of the rail, directly above the user button.
    const children = [...container.querySelector(".rail")!.children];
    expect(children.at(-1)?.classList.contains("rail-user")).toBe(true);
    expect(children.at(-2)?.classList.contains("rail-tools")).toBe(true);
  });

  it("keeps the Insights icon in the top group, after Needs you and before Settings, with zero, one and three tools", () => {
    const names = () => [...container.querySelectorAll<HTMLButtonElement>(".rail > button")].map((el) => el.getAttribute("aria-label")).slice(0, 5);
    const order = ["Sidebar", "Board", "Needs you", "Insights", "Settings"];
    render({ usage: undefined, setup: undefined });
    expect(tools()).toEqual([]);
    expect(names()).toEqual(order);
    render({ usage: undefined, setup: { ...setup, health: { ...setup.health, clis: health.clis.slice(0, 1) } } });
    expect([tools().length, names()]).toEqual([1, order]);
    render();
    expect([tools().length, names()]).toEqual([3, order]);
  });

  it("draws the Insights icon without a mark, as the current page while Insights is open, and opens the page with no tool on a click", () => {
    const onInsights = vi.fn();
    render({ onInsights });
    expect([button("Insights").getAttribute("aria-label"), mark("Insights"), button("Insights").hasAttribute("aria-current")]).toEqual(["Insights", null, false]);
    render({ onInsights, insightsOpen: true });
    expect(button("Insights").getAttribute("aria-current")).toBe("page");
    expect(button("Board").hasAttribute("aria-current")).toBe(false);
    act(() => button("Insights").click());
    expect(onInsights.mock.calls).toEqual([[]]);
  });

  it("puts nothing at the bottom, above the user button, while no AI tool is set up or the setup is not loaded", () => {
    render({ usage: undefined, setup: undefined });
    expect(container.querySelector(".rail-tools")).toBeNull();
    expect(container.querySelector(".rail-user")?.previousElementSibling?.classList.contains("rail-spacer")).toBe(true);
    render({ usage: undefined, setup });
    expect(container.querySelector(".rail-tools")).toBeNull();
    // The setup finds one tool: its icon appears at the bottom.
    render({ usage: undefined, setup: { ...setup, health: { ...setup.health, clis: health.clis.slice(0, 1) } } });
    expect(tools().map((tool) => tool.getAttribute("aria-label"))).toEqual(["Claude Code · usage not loaded yet"]);
  });

  describe("the ring", () => {
    const ring = (name: string) => button(name).querySelector<SVGElement>(".ring-meter")!;
    const pill = (name: string) => button(name).querySelector(".badge");

    it("fills grey below 60%, amber from 60%, and red from 80% with a ! and at 100% with a ✕", () => {
      const rows = [
        [36, "pass", null],
        [59.4, "pass", null],
        [68, "warn", null],
        [84, "fail", "!"],
        [99.6, "fail", "✕"],
        [100, "fail", "✕"],
      ] as const;
      for (const [percent, tone, symbol] of rows) {
        render({ usage: codexAt(percent) });
        expect([percent, ring("Codex CLI").getAttribute("data-tone"), pill("Codex CLI")?.textContent ?? null]).toEqual([percent, tone, symbol]);
        if (symbol !== null) expect(pill("Codex CLI")?.getAttribute("data-tone")).toBe("fail");
      }
    });

    it("draws the arc to the rounded percentage, never shorter than a dot, and none at 0%", () => {
      const arc = (percent: number) => {
        render({ usage: codexAt(percent) });
        return ring("Codex CLI").querySelector(".ring-arc")?.getAttribute("stroke-dasharray") ?? null;
      };
      expect([arc(36), arc(1), arc(100), arc(0)]).toEqual(["36 64", "3 97", "100 0", null]);
    });

    it("draws a dashed ring and no mark for a tool with no reading, whatever its last reading was", () => {
      render({ usage: atLimit, issues: [{ cliId: "claude-code", kind: "logged_out" }] });
      for (const name of ["Claude Code", "Ollama"]) {
        expect(ring(name).querySelector(".ring-none")).not.toBeNull();
        expect(ring(name).querySelector(".ring-arc")).toBeNull();
        expect(pill(name)).toBeNull();
      }
      expect(button("Claude Code").getAttribute("aria-label")).toBe("Claude Code · logged out");
      expect(ring("Codex CLI").querySelector(".ring-arc")).not.toBeNull();
    });

    it("hides the ring and the mark from screen readers: the button's name has them", () => {
      render({ usage: atLimit });
      expect(ring("Claude Code").getAttribute("aria-hidden")).toBe("true");
      expect(pill("Claude Code")?.getAttribute("aria-hidden")).toBe("true");
      expect(button("Claude Code").getAttribute("aria-label")).toBe("Claude Code · weekly limit reached. Its steps cannot run until Thu 09:00.");
    });

    it("marks a ring with a meter's red, never the amber of something you have to do", () => {
      // Claude Code at 82% is the only mark in the rail: no call to act, so no amber.
      render({ needsYou: 0 });
      expect([...container.querySelectorAll(".rail .badge")].map((badge) => [badge.textContent, badge.getAttribute("data-tone")])).toEqual([["!", "fail"]]);
    });
  });

  describe("an agent working on a tool", () => {
    const running = new Map([["claude-code" as const, ["Builder", "Reviewer"]]]);

    it("breathes the icon and shows a still dot only on the tool that works", () => {
      render({ running });
      const mark = (name: string) => button(name).querySelector(".rail-tool-mark");
      expect(mark("Claude Code")?.getAttribute("data-breathe")).toBe("true");
      expect(button("Claude Code").querySelector(".rail-tool-dot")).not.toBeNull();
      expect(button("Claude Code").querySelector(".rail-tool-dot")?.getAttribute("aria-hidden")).toBe("true");
      // The ring does not move: the breathing is on the icon alone.
      expect(button("Claude Code").querySelector(".ring-meter")?.closest("[data-breathe]")).toBeNull();
      for (const name of ["Codex CLI", "Ollama"]) {
        expect(mark(name)?.hasAttribute("data-breathe")).toBe(false);
        expect(button(name).querySelector(".rail-tool-dot")).toBeNull();
      }
      expect(button("Claude Code").getAttribute("aria-label")).toBe("Claude Code · 82% of the weekly window used, near limit · running: Builder, Reviewer");
    });

    it("stops with the last agent", () => {
      render({ running });
      render({ running: new Map() });
      expect(container.querySelector("[data-breathe]")).toBeNull();
      expect(container.querySelector(".rail-tool-dot")).toBeNull();
    });
  });

  describe("the tooltip", () => {
    afterEach(() => void vi.useRealTimers());

    it("opens on keyboard focus with the tool's login, version and one meter per window, and closes on Escape", () => {
      render({ setup: { ...setup, health } });
      focus("Claude Code");
      const tip = tipOf()!;
      // The button's own name already carries the limit sentence, so the tooltip is not read a second time.
      expect(button("Claude Code").hasAttribute("aria-describedby")).toBe(false);
      expect(tip.querySelector(".it-head")?.textContent).toBe("Claude Code");
      expect(tip.querySelector(".it-status-line")?.textContent).toBe("✓ logged in · version 2.1.331");
      expect(meters(tip)).toEqual([
        ["Session window", "36%, ok"],
        ["Weekly window", "82%, near limit"],
        ["Fable weekly window", "47%, ok"],
      ]);
      expect(tip.querySelector(".it-cause")).toBeNull();
      escape();
      expect(tipOf()).toBeNull();
      // Focus coming back opens it again.
      blur("Claude Code");
      focus("Claude Code");
      expect(tipOf()).not.toBeNull();
    });

    describe("the Today block", () => {
      const block = (name: string) => {
        focus(name);
        return tipOf()!.querySelector('[aria-label="Today"]');
      };
      const rows = (today: Element | null | undefined) => [...(today?.querySelectorAll(".it-item") ?? [])].map((row) => [...row.children].map((cell) => cell.textContent));
      /** The plan report with Codex CLI's today entry replaced by `patch`, or taken out when it is `undefined`. */
      const codexToday = (patch: Partial<UsageReport["today"][number]> | undefined): UsageReport => ({ ...planReport, today: planReport.today.flatMap((entry) => (entry.cliId !== "codex-cli" ? [entry] : patch === undefined ? [] : [{ ...entry, ...patch }])) });

      it("shows the tool's own items with agents, tokens and agent time, its total, and its helper calls", () => {
        render({ setup: { ...setup, health } });
        const today = block("Claude Code");
        expect(today?.querySelector(".it-section-head")?.textContent).toBe("Today2 items");
        expect(rows(today)).toEqual([
          [ITEMS.verifying.title, "Architect", "101k · 19 m"],
          [ITEMS.needsYou.title, "Local builder", "63k · 18 m"],
        ]);
        expect(today?.querySelector(".it-total")?.textContent).toBe("210k tokens · 37 m agent time");
        expect(today?.querySelector(".it-note")?.textContent).toBe("includes 2 AI suggestions");
        // Another tool shows only its own part of the same item, and no helper line without helper calls.
        escape();
        blur("Claude Code");
        const codex = block("Codex CLI");
        expect(codex?.querySelector(".it-section-head")?.textContent).toBe("Today1 item");
        expect(rows(codex)).toEqual([[ITEMS.verifying.title, "Reviewer", "30k · 7 m"]]);
        expect(codex?.querySelector(".it-total")?.textContent).toBe("32k tokens · 7 m agent time");
        expect(codex?.querySelector(".it-note")).toBeNull();
      });

      it("has no Today block for a tool without an entry, never '0 items'", () => {
        render({ usage: codexToday(undefined) });
        expect(block("Codex CLI")).toBeNull();
        expect(tipOf()?.textContent).not.toContain("0 items");
      });

      it("says 'top 3' when the tool had more items than it lists", () => {
        const item = planReport.today[1]!.items[0]!;
        const items = [0, 1, 2].map((n) => ({ ...item, itemId: `${item.itemId.slice(0, -1)}${n}` as typeof item.itemId, title: `Item ${n}` }));
        render({ usage: codexToday({ items, itemCount: 8 }), setup: { ...setup, health } });
        expect(block("Codex CLI")?.querySelector(".it-section-head")?.textContent).toBe("Today8 items · top 3");
      });

      it("tells a tool with only helper calls: no items, the totals and the reason", () => {
        render({ usage: codexToday({ items: [], itemCount: 0, helperCalls: 2 }) });
        const today = block("Codex CLI");
        expect(today?.querySelector(".it-section-head")?.textContent).toBe("Todayno items");
        expect(today?.querySelector(".it-items")).toBeNull();
        expect(today?.querySelector(".it-total")?.textContent).toBe("32k tokens · 7 m agent time");
        expect(today?.querySelector(".it-note")?.textContent).toBe("2 AI suggestions, in no item");
      });

      it("says '1 helper call' for one", () => {
        render({ usage: codexToday({ helperCalls: 1 }), setup: { ...setup, health } });
        expect(block("Codex CLI")?.querySelector(".it-note")?.textContent).toBe("includes 1 AI suggestion");
      });

      it("lists the items as text, with no button or link", () => {
        render({ setup: { ...setup, health } });
        expect(block("Claude Code")?.querySelectorAll("button, a")).toHaveLength(0);
      });
    });

    it("opens after the pointer rests and does not flicker on the events an edge sends", () => {
      vi.useFakeTimers();
      render();
      hover("Codex CLI");
      expect(tipOf()).toBeNull();
      wait(TIP_OPEN_MS);
      expect(tipOf()?.querySelector(".it-head")?.textContent).toBe("Codex CLI");
      const tip = tipOf();
      for (let i = 0; i < 10; i++) {
        act(() => void wrapOf("Codex CLI").dispatchEvent(new MouseEvent("mouseout", { bubbles: true, relatedTarget: document.body })));
        wait(TIP_CLOSE_MS / 4);
        hover("Codex CLI");
        wait(TIP_CLOSE_MS / 4);
      }
      expect(tipOf()).toBe(tip);
      act(() => void wrapOf("Codex CLI").dispatchEvent(new MouseEvent("mouseout", { bubbles: true, relatedTarget: document.body })));
      wait(TIP_CLOSE_MS);
      expect(tipOf()).toBeNull();
    });

    it("says the limit sentence first when a window is at its limit, and what runs on the tool", () => {
      render({ usage: atLimit, running: new Map([["claude-code" as const, ["Builder", "Architect", "Reviewer", "Tester"]]]) });
      focus("Claude Code");
      const tip = tipOf()!;
      expect(tip.firstElementChild?.firstElementChild?.className).toBe("it-cause");
      expect(tip.querySelector(".it-cause")?.textContent).toBe("✕ Claude Code weekly limit reached. Its steps cannot run until Thu 09:00.");
      expect(tip.querySelector(".it-running")?.textContent).toBe("● running · Builder, Architect, Reviewer and 1 more");
      expect(meters(tip).map(([, value]) => value)).toEqual(["36%, ok", "100%, at limit"]);
    });

    it("says why there is no meter: not loaded, no plan limit, windows unknown; and nothing more for logged out", () => {
      vi.useFakeTimers();
      /** Shows one tool's tooltip alone, then lets it go. */
      const shown = (name: string) => {
        focus(name);
        const tip = tipOf()!;
        const read = { status: tip.querySelector(".it-status-line")?.textContent, note: tip.querySelector(".it-note")?.textContent, plan: tip.querySelector('[aria-label="Plan"]') !== null };
        blur(name);
        wait(TIP_CLOSE_MS);
        expect(tipOf()).toBeNull();
        return read;
      };
      const withHealth = { setup: { ...setup, health } };
      render({ usage: undefined, ...withHealth });
      expect(shown("Claude Code").note).toBe("usage not loaded yet");
      render({ usage: planReport, ...withHealth });
      expect(shown("Ollama")).toMatchObject({ status: "runs on this machine", note: "no plan limit" });
      const empty = { ...planReport, clis: planReport.clis.map((cli) => (cli.cliId === "codex-cli" ? { ...cli, windows: [] } : cli)) } as UsageReport;
      render({ usage: empty, ...withHealth });
      expect(shown("Codex CLI").note).toBe("plan windows unknown");
      render({ usage: planReport, issues: [{ cliId: "codex-cli", kind: "logged_out" }], ...withHealth });
      expect(shown("Codex CLI")).toMatchObject({ status: "✕ logged out · version 0.142.0", plan: false });
    });

    it("is text only, with no system title on the button", () => {
      render({ running: new Map([["claude-code" as const, ["Builder"]]]) });
      focus("Claude Code");
      expect(tipOf()?.querySelector("button, a, input, [tabindex]")).toBeNull();
      for (const tool of tools()) expect(tool.hasAttribute("title")).toBe(false);
    });

    it("also shows while the Insights page is open", () => {
      render({ insightsOpen: true });
      focus("Codex CLI");
      expect(tipOf()).not.toBeNull();
    });

    it("names the status when the engine's check says not found, has not run yet or timed out, and for Ollama not found", () => {
      vi.useFakeTimers();
      const status = (name: string) => {
        focus(name);
        const text = tipOf()?.querySelector(".it-status-line")?.textContent;
        blur(name);
        wait(TIP_CLOSE_MS);
        return text;
      };
      const [claude, codex] = health.clis;
      const withClis = (clis: readonly unknown[]) => ({ setup: { ...setup, health: { ...setup.health, clis } } }) as Partial<Parameters<typeof Rail>[0]>;
      // Not installed, and no login issue: not found.
      render({ usage: planReport, ...withClis([{ ...claude, installed: false, loggedIn: false, version: undefined }, codex]) });
      expect(status("Claude Code")).toBe("✕ not found");
      // No check yet for this tool, or the check timed out: not checked.
      render({ usage: planReport, ...withClis([codex]) });
      expect(status("Claude Code")).toBe("login not checked yet");
      render({ usage: planReport, ...withClis([{ ...claude, timedOut: true }, codex]) });
      expect(status("Claude Code")).toBe("login not checked yet");
      // Ollama has no login; not installed is the only thing to report.
      render({ usage: planReport, ...withClis([claude, codex, { cliId: "ollama", installed: false, loggedIn: false }]) });
      expect(status("Ollama")).toBe("✕ not found");
    });

    it("asks for current numbers while any tool's tooltip shows, once per change, also when the pointer moves from one tool to the next", () => {
      vi.useFakeTimers();
      const onInsightsTip = vi.fn<(shown: boolean) => void>();
      render({ onInsightsTip });
      hover("Claude Code");
      wait(TIP_OPEN_MS);
      expect(onInsightsTip.mock.calls).toEqual([[true]]);
      // Moving on: the first closes as the next opens, so two never show together and the usage keeps loading.
      leaveTo("Claude Code", button("Codex CLI"));
      hover("Codex CLI");
      wait(TIP_OPEN_MS);
      expect(container.querySelectorAll('[role="tooltip"]')).toHaveLength(1);
      expect(tipOf()?.querySelector(".it-head")?.textContent).toBe("Codex CLI");
      expect(onInsightsTip.mock.calls).toEqual([[true]]);
      act(() => void wrapOf("Codex CLI").dispatchEvent(new MouseEvent("mouseout", { bubbles: true, relatedTarget: document.body })));
      wait(TIP_CLOSE_MS);
      expect(onInsightsTip.mock.calls).toEqual([[true], [false]]);
    });

    it("says the usage is no longer looked at when a tool with an open tooltip leaves the rail", () => {
      const onInsightsTip = vi.fn<(shown: boolean) => void>();
      render({ onInsightsTip });
      focus("Codex CLI");
      expect(onInsightsTip.mock.calls).toEqual([[true]]);
      render({ onInsightsTip, usage: { ...planReport, clis: planReport.clis.filter((cli) => cli.cliId !== "codex-cli"), week: { ...planReport.week!, steps: [], helpers: [] } } });
      expect(button("Codex CLI")).toBeUndefined();
      expect(onInsightsTip.mock.calls).toEqual([[true], [false]]);
    });
  });

  it("opens Insights at that tool on a click and closes the tooltip; the group is never marked as the current page", () => {
    const onInsights = vi.fn();
    render({ onInsights });
    const group = container.querySelector(".rail-tools")!;
    focus("Codex CLI");
    expect(tipOf()).not.toBeNull();
    act(() => button("Codex CLI").click());
    expect(onInsights.mock.calls).toEqual([["codex-cli"]]);
    expect(tipOf()).toBeNull();
    act(() => button("Claude Code").click());
    expect(onInsights.mock.calls.at(-1)).toEqual(["claude-code"]);
    render({ onInsights, insightsOpen: true });
    expect(group.hasAttribute("aria-current")).toBe(false);
    expect(tools().filter((tool) => tool.hasAttribute("aria-current"))).toEqual([]);
  });

  it("keeps the tooltip open while the pointer crosses from the icon into it, and closes it once the pointer is away", () => {
    vi.useFakeTimers();
    render();
    hover("Codex CLI");
    wait(TIP_OPEN_MS);
    const tip = tipOf()!;
    expect(tip).not.toBeNull();
    // The pointer leaves the icon for the tooltip: both sit inside the wrap, so the leave never reaches the wrap.
    expect(wrapOf("Codex CLI").contains(tip)).toBe(true);
    leaveTo("Codex CLI", tip);
    wait(TIP_CLOSE_MS * 2);
    expect(tipOf()).not.toBeNull();
    leaveTo("Codex CLI", document.body);
    wait(TIP_CLOSE_MS);
    expect(tipOf()).toBeNull();
    vi.useRealTimers();
  });
});

describe("Rail: update icon", () => {
  const icon = () => container.querySelector<HTMLButtonElement>(".up-rail-button");

  it("shows no update icon without a ready update", () => {
    render();
    expect(icon()).toBeNull();
  });

  it("shows the icon above the user button and calls back on a click", () => {
    const onActivate = vi.fn();
    render({ update: { view: updateChip({ status: "ready", version: "0.2.0" }, 0)!, onActivate, onOpenNotes: noop } });
    expect(icon()?.getAttribute("aria-label")).toBe("Update: Tokama 0.2.0 is ready. Click to update, then confirm the restart.");
    const children = [...container.querySelector(".rail")!.children];
    expect(children.at(-1)?.classList.contains("rail-user")).toBe(true);
    // The tools stay directly above the user button; the update icon sits above them.
    expect(children.at(-2)?.classList.contains("rail-tools")).toBe(true);
    expect(children.at(-3)?.classList.contains("up-rail")).toBe(true);
    act(() => icon()!.click());
    expect(onActivate).toHaveBeenCalledTimes(1);
  });

  it("marks an important update with the ! badge", () => {
    render({ update: { view: updateChip({ status: "ready", version: "0.2.2", critical: { reason: "This update fixes a security problem." } }, 0)!, onActivate: noop, onOpenNotes: noop } });
    expect(icon()?.getAttribute("aria-label")).toMatch(/^Important update: Tokama 0\.2\.2\./);
    expect(icon()?.querySelector(".badge")?.textContent).toBe("!");
  });
});

describe("Rail: a mark means something needs you", () => {
  it("shows no mark and plain names when nothing needs you, whatever exists", () => {
    render({ needsYou: 0, usage: undefined, setup: undefined });
    expect(container.querySelector(".rail .badge")).toBeNull();
    expect(["Needs you", "Insights", "Settings"].map((name) => button(name).getAttribute("aria-label"))).toEqual(["Needs you", "Insights", "Settings"]);
    expect(button("Attention")).toBeUndefined();
  });

  it("counts Needs you 1 to 9, then 9+, with the exact number in the name", () => {
    render({ needsYou: 3 });
    expect([button("Needs you").getAttribute("aria-label"), mark("Needs you")]).toEqual(["Needs you · 3", "3"]);
    render({ needsYou: 9 });
    expect(mark("Needs you")).toBe("9");
    render({ needsYou: 12 });
    expect([button("Needs you").getAttribute("aria-label"), mark("Needs you")]).toEqual(["Needs you · 12", "9+"]);
    // A count from a failed load is not shown.
    render({ needsYou: undefined });
    expect([button("Needs you").getAttribute("aria-label"), mark("Needs you")]).toEqual(["Needs you · out of date", null]);
  });

  it("marks Settings with a ! and the reason only while a crash report waits", () => {
    render({ crashWaiting: true });
    expect([button("Settings").getAttribute("aria-label"), mark("Settings"), button("Settings").querySelector(".badge")?.getAttribute("data-tone")]).toEqual(["Settings · Tokama stopped unexpectedly. Send the report?", "!", "warn"]);
    render({ crashWaiting: false });
    expect([button("Settings").getAttribute("aria-label"), mark("Settings")]).toEqual(["Settings", null]);
  });

  it("has no Attention button without an issue; with one it names the cause and has no count", () => {
    render({ issues: [{ cliId: "codex-cli", kind: "logged_out" }] });
    expect(button("Attention").getAttribute("aria-label")).toBe("Attention · Codex CLI is logged out");
    expect(button("Attention").querySelector(".badge")).toBeNull();
    render({ issues: [{ cliId: "codex-cli", kind: "not_installed" }] });
    expect(button("Attention").getAttribute("aria-label")).toBe("Attention · Codex CLI was not found");
    render({ problems: [{ title: "Your shell's PATH was not read", detail: "zsh did not answer." }] });
    expect(button("Attention").getAttribute("aria-label")).toBe("Attention · Your shell's PATH was not read");
    render({ issues: [{ cliId: "codex-cli", kind: "logged_out" }], problems: [{ title: "Your shell's PATH was not read", detail: "zsh did not answer." }] });
    expect(button("Attention").getAttribute("aria-label")).toBe("Attention · 2 things to fix");
    render();
    expect(button("Attention")).toBeUndefined();
  });

  it("closes the popup with the last issue and hands the focus to Board when it was on the Attention button", () => {
    render({ issues: [{ cliId: "codex-cli", kind: "logged_out" }] });
    act(() => button("Attention").click());
    expect(container.querySelector(".attention-popup")).not.toBeNull();
    button("Attention").focus();
    render();
    expect(container.querySelector(".attention-popup")).toBeNull();
    expect(document.activeElement).toBe(button("Board"));
    // Focus elsewhere stays where it is.
    render({ issues: [{ cliId: "codex-cli", kind: "logged_out" }] });
    button("Settings").focus();
    render();
    expect(document.activeElement).toBe(button("Settings"));
  });

  it("shows the name in the shared tooltip on hover and keyboard focus, never as a system title", () => {
    vi.useFakeTimers();
    render({ needsYou: 12, crashWaiting: true, issues: [{ cliId: "codex-cli", kind: "logged_out" }] });
    for (const name of ["Needs you", "Settings", "Attention"]) expect(button(name).hasAttribute("title")).toBe(false);
    const tip = () => container.querySelector('[role="tooltip"]');
    expect(tip()).toBeNull();
    act(() => void button("Needs you").dispatchEvent(new MouseEvent("mouseenter")));
    act(() => void vi.advanceTimersByTime(TIP_OPEN_MS));
    expect(tip()?.textContent).toBe("Needs you · 12");
    act(() => void button("Needs you").dispatchEvent(new MouseEvent("mouseleave")));
    act(() => void vi.advanceTimersByTime(TIP_CLOSE_MS));
    expect(tip()).toBeNull();
    act(() => void button("Settings").dispatchEvent(new FocusEvent("focusin", { bubbles: true })));
    expect(tip()?.textContent).toBe("Settings · Tokama stopped unexpectedly. Send the report?");
    act(() => void button("Settings").dispatchEvent(new FocusEvent("focusout", { bubbles: true })));
    act(() => void vi.advanceTimersByTime(TIP_CLOSE_MS));
    act(() => void button("Attention").dispatchEvent(new FocusEvent("focusin", { bubbles: true })));
    expect(tip()?.textContent).toBe("Attention · Codex CLI is logged out");
    // The popup replaces the tooltip while it is open.
    act(() => button("Attention").click());
    expect(tip()).toBeNull();
    vi.useRealTimers();
  });
});
