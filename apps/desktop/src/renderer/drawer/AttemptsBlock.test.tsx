// @vitest-environment happy-dom
import type { ItemRecord } from "@tokama/core";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { retryUsage, wholeItem } from "../testing/attempts.js";
import { setup } from "../testing/drawer.js";
import { AttemptsBlock } from "./AttemptsBlock.js";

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

const $ = (selector: string) => container.querySelector<HTMLElement>(selector);
const $$ = (selector: string) => [...container.querySelectorAll<HTMLElement>(selector)];
const click = (el: Element | null | undefined) => act(async () => (el as HTMLElement).click());
const show = (full: boolean, item: ItemRecord = wholeItem, onShowChecksAt = vi.fn()) => {
  act(() => root.render(<AttemptsBlock item={item} setup={setup} usage={retryUsage} full={full} onShowChecksAt={onShowChecksAt} />));
  return onShowChecksAt;
};
const toggle = () => $(".how-toggle")!;
const bodyHidden = () => $(".how-body")!.hidden;

describe("the attempts block", () => {
  it("shows the measured line and nothing else for an item whose steps ran once", () => {
    show(true, { ...wholeItem, steps: wholeItem.steps.map((step) => ({ ...step, attempts: step.attempts!.slice(0, 1) })) } as unknown as ItemRecord);
    expect($(".how")).toBeNull();
  });

  it("is closed in the drawer: the line and the button, the rows behind it", async () => {
    show(false);
    expect($(".how-line")?.textContent).toBe("3 Build attempts · 2 reviews · checks failed on attempt 1, passed on 2 and 3 · 14 m · 42 % of the tokens went to retries");
    expect(toggle().textContent).toBe("Show attempts ▾");
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
    expect(bodyHidden()).toBe(true);
    await click(toggle());
    expect(toggle().textContent).toBe("Hide attempts ▴");
    expect(toggle().getAttribute("aria-expanded")).toBe("true");
    expect(bodyHidden()).toBe(false);
    expect(toggle().getAttribute("aria-controls")).toBe($(".how-body")!.id);
  });

  it("is open in the full view, and takes the default of the size it moves to", () => {
    show(true);
    expect(bodyHidden()).toBe(false);
    show(false);
    expect(bodyHidden()).toBe(true);
    show(true);
    expect(bodyHidden()).toBe(false);
  });

  it("lists one row per attempt, oldest first, with why it ran, what the agent says and what Tokama measured, all as text", () => {
    show(true);
    const rows = $$(".att-row").map((row) => [row.querySelector(".att-step")?.textContent, row.querySelector(".att-why")?.textContent]);
    expect(rows).toEqual([
      ["Plan 1", "first run"],
      ["Build 1", "first run"],
      ["Build 2", "checks failed"],
      ["Review 1", "after Build 2"],
      ["Build 3", "Reviewer asked for changes"],
      ["Review 2", "after Build 3"],
    ]);
    const second = $$(".att-row")[1]!;
    expect(second.querySelector(".att-who")?.textContent).toBe("Local builder says: ");
    expect(second.querySelector(".att-says")?.textContent).toBe("Local builder says: Added the state mark to the Finish line, with tests.");
    expect(second.querySelector(".att-checks")?.textContent).toBe("✕failed 1 of 2 check commands passed · pnpm typecheck failed · pnpm test not run");
    expect(second.querySelector(".att-changed")?.textContent).toBe("5 files +48 −10 · against main");
    expect($$(".att-row")[3]!.querySelector(".att-checks")?.textContent).toBe("a review runs no checks and changes no files");
  });

  it("renders the agent's words as text, never as markup", () => {
    const hostile = { ...wholeItem, steps: wholeItem.steps.map((step) => (step.name === "Build" ? { ...step, attempts: step.attempts!.map((attempt) => ({ ...attempt, said: { ...attempt.said!, since: undefined, headline: "<img src=x onerror=alert(1)> **bold**" } })) } : step)) } as unknown as ItemRecord;
    show(true, hostile);
    expect($(".att-says img")).toBeNull();
    expect($(".att-says b")).toBeNull();
    expect($$(".att-says strong").length).toBeGreaterThan(0);
    expect($$(".att-says")[1]!.textContent).toContain("<img src=x onerror=alert(1)> bold");
  });

  it("makes a run that failed a grey row that says so, with its mark and word", () => {
    const crashed = { ...wholeItem, steps: wholeItem.steps.map((step) => (step.name === "Build" ? { ...step, attempts: [{ ...step.attempts![0]!, result: "run_failed", failure: "crash", detail: "usage limit reached", checks: [], delta: undefined }, ...step.attempts!.slice(1)] } : step)) } as unknown as ItemRecord;
    show(true, crashed);
    const row = $$(".att-row")[1]!;
    expect(row.dataset.runFailed).toBe("true");
    expect(row.querySelector(".att-failed")?.textContent).toBe("!run failed run failed: usage limit reached · does not count as an attempt");
    expect($$(".att-row")[2]!.dataset.runFailed).toBeUndefined();
  });

  it("shows the first row, the last four and 'N more' with more than six, and the rest after a click", async () => {
    const build = wholeItem.steps[1]!;
    const many = { ...wholeItem, steps: wholeItem.steps.map((step) => (step === build ? { ...step, attempts: [1, 2, 3, 4, 5, 6, 7].map((n) => ({ ...build.attempts![1]!, attempt: n, startedAt: 2_000 + n })) } : step)) } as unknown as ItemRecord;
    show(true, many);
    expect($$(".att-row").map((row) => row.querySelector(".att-step")?.textContent)).toEqual(["Plan 1", "Build 6", "Build 7", "Review 1", "Review 2"]);
    expect($(".att-more .btn")?.textContent).toBe("5 more");
    await click($(".att-more .btn"));
    expect($$(".att-row")).toHaveLength(10);
    expect($(".att-more")).toBeNull();
  });
});

describe("the checks grid", () => {
  it("has a word for every mark, in a table with a caption and headings", () => {
    show(true);
    expect($(".att-grid caption")?.textContent).toBe("Checks over the attempts");
    expect($$(".att-grid thead th").map((th) => th.textContent)).toEqual(["Check command", "Build 1", "Build 2", "Build 3"]);
    expect($$(".att-grid tbody tr").map((tr) => [...tr.children].map((cell) => cell.textContent))).toEqual([
      ["pnpm typecheck", "✕ failed", "✓ passed", "✓ passed"],
      ["pnpm lint", "✓ passed", "✓ passed", "✓ passed"],
      ["pnpm test", "– not run", "✓ passed", "✓ passed"],
    ]);
  });

  it("opens the Checks tab at the attempt of a cell by keyboard or click; a command that did not run is no button", async () => {
    const onShowChecksAt = show(true);
    const cells = $$(".att-grid tbody tr")[0]!.querySelectorAll<HTMLButtonElement>("button");
    expect(cells).toHaveLength(3);
    expect(cells[0]!.getAttribute("aria-label")).toBe("pnpm typecheck, Build 1: failed. Open the Checks tab at this attempt");
    await click(cells[0]);
    expect(onShowChecksAt).toHaveBeenCalledWith({ stepIndex: 1, attempt: 1 });
    expect($$(".att-grid tbody tr")[2]!.querySelectorAll("button")).toHaveLength(2);
  });
});
