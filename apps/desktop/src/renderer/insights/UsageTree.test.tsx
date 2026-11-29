// @vitest-environment happy-dom
import type { UsageReport } from "@tokama/core";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ITEMS, NOW, setup } from "../testing/sample.js";
import { planReport } from "../testing/usage.js";
import { TIP_CLOSE_MS, TIP_OPEN_MS } from "../ui/useTip.js";
import { listsOf, type ToolList } from "./ranking-model.js";
import { UsageTree } from "./UsageTree.js";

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

const listOf = (report: UsageReport, tool: "claude-code" | "codex-cli"): ToolList => listsOf(report.week!, report.clis, "workflow", tool, NOW).find((list) => list.cliId === tool)!;

function Harness({ list, onSelectItem }: { readonly list: ToolList; readonly onSelectItem: (itemId: string) => void }) {
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const [showAll, setShowAll] = useState(false);
  return (
    <UsageTree
      list={list}
      name="Claude Code"
      colour="var(--tag-sky)"
      setup={setup}
      open={open}
      onToggle={(key) =>
        setOpen((previous) => {
          const next = new Set(previous);
          if (!next.delete(key)) next.add(key);
          return next;
        })
      }
      showAll={showAll}
      onShowAll={() => setShowAll((previous) => !previous)}
      onSelectItem={onSelectItem}
    />
  );
}

function render(list: ToolList = listOf(planReport, "claude-code"), onSelectItem: (itemId: string) => void = () => undefined) {
  act(() => root.render(<Harness list={list} onSelectItem={onSelectItem} />));
}

const rows = () => [...container.querySelectorAll<HTMLElement>("[data-tree-key]")];
const label = (row: Element) => row.querySelector(".ins-rank-name")?.textContent;
const names = () => rows().map(label);
const levels = () => rows().map((row) => row.getAttribute("aria-level"));
const focused = () => label(document.activeElement ?? document.body);
const click = (el: Element | null | undefined) => act(async () => el?.dispatchEvent(new MouseEvent("click", { bubbles: true })));
const press = (key: string, target: Element | undefined = document.activeElement ?? undefined) => act(async () => target?.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })));
const focusRow = (name: string) => act(async () => rows().find((row) => label(row) === name)?.focus());

describe("UsageTree: what a screen reader hears", () => {
  it("is a tree grid whose rows say their level and place, with every workflow closed at first", () => {
    render();
    const grid = container.querySelector('[role="treegrid"]');
    expect(grid?.getAttribute("aria-label")).toBe("Claude Code: Weekly limit");
    expect(names()).toEqual(["Plan and build", "Tokama helpers", "Outside Tokama"]);
    expect(levels()).toEqual(["1", "1", "1"]);
    expect(rows().map((row) => row.getAttribute("aria-expanded"))).toEqual(["false", null, null]);
    expect(rows().map((row) => `${row.getAttribute("aria-posinset")}/${row.getAttribute("aria-setsize")}`)).toEqual(["1/3", "2/3", "3/3"]);
  });

  it("says level, place and state at every level once opened", async () => {
    render();
    await click(rows()[0]);
    expect(names().slice(0, 3)).toEqual(["Plan and build", "Build", "Plan"]);
    expect(levels().slice(0, 3)).toEqual(["1", "2", "2"]);
    expect(rows().slice(1, 3).map((row) => `${row.getAttribute("aria-posinset")}/${row.getAttribute("aria-setsize")} ${row.getAttribute("aria-expanded")}`)).toEqual(["1/2 false", "2/2 false"]);
    await click(rows()[1]);
    expect(names().slice(0, 7)).toEqual(["Plan and build", "Build", ITEMS.verifying.title, ITEMS.working.title, ITEMS.queued.title, "9 more items", "Plan"]);
    expect(levels().slice(0, 7)).toEqual(["1", "2", "3", "3", "3", "3", "2"]);
    // The item rows and the "more" row do not open.
    expect(rows().slice(2, 6).map((row) => row.getAttribute("aria-expanded"))).toEqual([null, null, null, null]);
    expect(rows().slice(2, 6).map((row) => `${row.getAttribute("aria-posinset")}/${row.getAttribute("aria-setsize")}`)).toEqual(["1/4", "2/4", "3/4", "4/4"]);
  });

  it("is one tab stop, on the first row at first and then on the row that had focus last, with the item links out of the tab order", async () => {
    render();
    await click(rows()[0]);
    await click(rows()[1]);
    expect(rows().filter((row) => row.tabIndex === 0).map(label)).toEqual(["Plan and build"]);
    await focusRow(ITEMS.working.title);
    expect(rows().filter((row) => row.tabIndex === 0).map(label)).toEqual([ITEMS.working.title]);
    expect([...container.querySelectorAll(".ins-rank-sub .btn")].every((link) => (link as HTMLElement).tabIndex === -1)).toBe(true);
  });
});

describe("UsageTree: the mouse", () => {
  it("opens and closes a workflow and a step by a click anywhere on its row", async () => {
    render();
    await click(rows()[0]?.querySelector(".ins-rank-facts"));
    expect(rows()[0]?.getAttribute("aria-expanded")).toBe("true");
    await click(rows()[1]?.querySelector(".ins-bar"));
    expect(rows()[1]?.getAttribute("aria-expanded")).toBe("true");
    await click(rows()[1]);
    expect(rows()[1]?.getAttribute("aria-expanded")).toBe("false");
    await click(rows()[0]);
    expect(names()).toEqual(["Plan and build", "Tokama helpers", "Outside Tokama"]);
  });

  it("opens an item by its title only", async () => {
    const onSelectItem = vi.fn<(id: string) => void>();
    render(undefined, onSelectItem);
    await click(rows()[0]);
    await click(rows()[1]);
    await click(rows()[2]?.querySelector(".ins-rank-facts"));
    expect(onSelectItem).not.toHaveBeenCalled();
    await click(rows()[2]?.querySelector(".btn"));
    expect(onSelectItem).toHaveBeenCalledWith(ITEMS.verifying.id);
  });
});

describe("UsageTree: the keyboard", () => {
  it("walks the rows that show with the down and up arrows, and goes to the first and last with Home and End", async () => {
    render();
    await click(rows()[0]);
    await focusRow("Plan and build");
    await press("ArrowDown");
    expect(focused()).toBe("Build");
    await press("ArrowDown");
    expect(focused()).toBe("Plan");
    await press("ArrowDown");
    expect(focused()).toBe("Tokama helpers");
    await press("ArrowUp");
    expect(focused()).toBe("Plan");
    await press("End");
    expect(focused()).toBe("Outside Tokama");
    await press("ArrowDown");
    expect(focused()).toBe("Outside Tokama");
    await press("Home");
    expect(focused()).toBe("Plan and build");
    await press("ArrowUp");
    expect(focused()).toBe("Plan and build");
  });

  it("opens a closed row with the right arrow, goes to its first row when it is open, and does nothing on an item", async () => {
    render();
    await focusRow("Plan and build");
    await press("ArrowRight");
    expect(names().slice(0, 3)).toEqual(["Plan and build", "Build", "Plan"]);
    expect(focused()).toBe("Plan and build");
    await press("ArrowRight");
    expect(focused()).toBe("Build");
    await press("ArrowRight");
    expect(rows()[1]?.getAttribute("aria-expanded")).toBe("true");
    await press("ArrowRight");
    expect(focused()).toBe(ITEMS.verifying.title);
    await press("ArrowRight");
    expect(focused()).toBe(ITEMS.verifying.title);
    // A row that opens nothing does nothing either.
    await focusRow("Tokama helpers");
    await press("ArrowRight");
    expect(focused()).toBe("Tokama helpers");
  });

  it("closes an open row with the left arrow, and goes to the row it belongs to otherwise", async () => {
    render();
    await focusRow("Plan and build");
    await press("ArrowRight");
    await press("ArrowRight");
    await press("ArrowRight");
    await press("ArrowRight");
    expect(focused()).toBe(ITEMS.verifying.title);
    await press("ArrowLeft");
    expect(focused()).toBe("Build");
    await press("ArrowLeft");
    expect(rows()[1]?.getAttribute("aria-expanded")).toBe("false");
    expect(focused()).toBe("Build");
    await press("ArrowLeft");
    expect(focused()).toBe("Plan and build");
    await press("ArrowLeft");
    expect(names()).toEqual(["Plan and build", "Tokama helpers", "Outside Tokama"]);
    expect(focused()).toBe("Plan and build");
    // A top row that is closed has nowhere to go.
    await press("ArrowLeft");
    expect(focused()).toBe("Plan and build");
  });

  it("opens and closes a workflow or a step with Enter and with Space, and opens an item with Enter", async () => {
    const onSelectItem = vi.fn<(id: string) => void>();
    render(undefined, onSelectItem);
    await focusRow("Plan and build");
    await press("Enter");
    expect(rows()[0]?.getAttribute("aria-expanded")).toBe("true");
    await focusRow("Build");
    await press(" ");
    expect(rows()[1]?.getAttribute("aria-expanded")).toBe("true");
    await focusRow(ITEMS.working.title);
    await press("Enter");
    expect(onSelectItem).toHaveBeenCalledWith(ITEMS.working.id);
    await press(" ");
    expect(onSelectItem).toHaveBeenCalledTimes(2);
    await focusRow("Build");
    await press("Enter");
    expect(rows()[1]?.getAttribute("aria-expanded")).toBe("false");
    expect(focused()).toBe("Build");
  });

  it("leaves Enter on an item's own link to the browser, so one Enter opens the item once", async () => {
    const onSelectItem = vi.fn<(id: string) => void>();
    render(undefined, onSelectItem);
    await click(rows()[0]);
    await click(rows()[1]);
    await press("Enter", rows()[2]?.querySelector(".btn") ?? undefined);
    expect(onSelectItem).not.toHaveBeenCalled();
  });

  it("walks past Show all: the arrows go from the last workflow to the helpers, and Tab reaches the link", async () => {
    const many = {
      ...planReport,
      week: { ...planReport.week!, steps: Array.from({ length: 10 }, (_, n) => ({ ...planReport.week!.steps[1]!, workflowId: `flow-${n}`, sharePercent: 10 - n * 0.5, items: [] })) },
    } as unknown as UsageReport;
    render(listOf(many, "claude-code"));
    expect(names()).toEqual(["flow-0", "flow-1", "flow-2", "flow-3", "flow-4", "flow-5", "flow-6", "flow-7", "Tokama helpers", "Outside Tokama"]);
    expect(container.querySelector(".ins-rank-more")?.previousElementSibling?.querySelector(".ins-rank-name")?.textContent).toBe("flow-7");
    await focusRow("flow-7");
    await press("ArrowDown");
    expect(focused()).toBe("Tokama helpers");
    expect(rows().find((row) => label(row) === "Tokama helpers")?.getAttribute("aria-setsize")).toBe("10");
    await click(container.querySelector(".ins-rank-more .btn"));
    expect(names().slice(7, 11)).toEqual(["flow-7", "flow-8", "flow-9", "Tokama helpers"]);
  });

  it("leaves a key with Cmd, Ctrl or Alt to the app and the browser: no move, no toggle, not prevented", async () => {
    render();
    await focusRow("Plan and build");
    for (const [key, modifier] of [["ArrowDown", "metaKey"], ["End", "ctrlKey"], ["ArrowRight", "altKey"], ["Enter", "metaKey"], [" ", "ctrlKey"]] as const) {
      const event = new KeyboardEvent("keydown", { key, [modifier]: true, bubbles: true, cancelable: true });
      await act(async () => document.activeElement?.dispatchEvent(event));
      expect(event.defaultPrevented, `${modifier}+${key}`).toBe(false);
      expect(focused()).toBe("Plan and build");
      expect(names()).toEqual(["Plan and build", "Tokama helpers", "Outside Tokama"]);
    }
  });
});

describe("UsageTree: the whole title of an item", () => {
  const tip = () => document.querySelector('[role="tooltip"]');
  const openItems = async () => {
    render();
    await click(rows()[0]);
    await click(rows()[1]);
  };

  it("shows the full title in the shared tooltip on keyboard focus, keeps the cut, and drops the native title", async () => {
    await openItems();
    expect(tip()).toBeNull();
    await focusRow(ITEMS.verifying.title);
    expect(tip()?.textContent).toBe(ITEMS.verifying.title);
    expect(tip()?.classList.contains("tooltip")).toBe(true);
    const title = rows().find((row) => label(row) === ITEMS.verifying.title)!.querySelector(".ins-rank-name .btn")!;
    expect(title.hasAttribute("title")).toBe(false);
    expect(title.closest(".ins-rank-name")?.className).toBe("ins-rank-name");
    await act(async () => (document.activeElement as HTMLElement).blur());
    await act(async () => void (await new Promise((resolve) => setTimeout(resolve, TIP_CLOSE_MS + 50))));
    expect(tip()).toBeNull();
  });

  it("shows it on hover after a short rest, and Escape closes it", async () => {
    await openItems();
    const row = rows().find((candidate) => label(candidate) === ITEMS.verifying.title)!;
    await act(async () => row.dispatchEvent(new MouseEvent("mouseover", { bubbles: true })));
    await act(async () => void (await new Promise((resolve) => setTimeout(resolve, TIP_OPEN_MS + 50))));
    expect(tip()?.textContent).toBe(ITEMS.verifying.title);
    await press("Escape", document.body);
    expect(tip()).toBeNull();
  });

  it("has no tooltip on a workflow or step row", async () => {
    await openItems();
    await focusRow("Plan and build");
    await focusRow("Build");
    expect(tip()).toBeNull();
  });
});
