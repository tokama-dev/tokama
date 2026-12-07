// @vitest-environment happy-dom
import type { ItemRecord, Said } from "@tokama/core";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ITEMS, NOW, setup } from "../testing/sample.js";
import { ItemList } from "./ItemList.js";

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

const said = (headline: string, more: Partial<Said> = {}): Said => ({ source: "headline", headline, points: [], morePoints: 0, bodyBytes: 100, ...more });
/** A copy of the sample's done item whose first step's attempt said `said`. */
const withSaid = (said: Said | undefined, base: ItemRecord = ITEMS.done): ItemRecord => ({
  ...base,
  steps: base.steps.map((step, index) => (index === 0 ? { ...step, attempts: [{ attempt: 1, result: "passed", checks: [], ...(said !== undefined && { said }) }] } : step)),
});

const render = (items: ItemRecord[], name = "Done") =>
  act(async () => root.render(<ItemList groups={[{ key: "done", name, items }]} setup={setup} now={NOW} selectedItemId={undefined} onSelect={() => undefined} />));
const third = (row = 0) => container.querySelectorAll(".pl-row")[row]?.querySelector(".pl-said");

describe("the repos on a row", () => {
  const reads = [
    { repoId: "orders-api", folder: "orders-api", role: "main" },
    { repoId: "payments-api", folder: "payments-api", role: "also" },
    { repoId: "inventory-service", folder: "inventory-service", role: "also" },
  ];
  const meta = () => container.querySelector(".pl-meta");

  it("names the main repo and counts the others, with their names for the screen reader and the tooltip", async () => {
    await render([{ ...ITEMS.done, repoIds: ["orders-api"], reads } as unknown as ItemRecord]);
    expect(container.querySelector(".pl-repos")?.textContent).toBe("orders-api");
    expect(container.querySelector(".pl-also")?.textContent).toBe("+ 2 more: Also reads payments-api and inventory-service");
    expect(container.querySelector(".pl-also .visually-hidden")).not.toBeNull();
    expect(container.querySelector(".tooltip")).toBeNull();
    const row = container.querySelector(".pl-row")!;
    await act(async () => void row.dispatchEvent(new FocusEvent("focusin", { bubbles: true })));
    expect(container.querySelector('.tooltip[role="tooltip"]')?.textContent).toBe("Also reads payments-api and inventory-service");
  });

  it("says nothing more for an item of one repo", async () => {
    await render([{ ...ITEMS.done, repoIds: ["orders-api"] } as unknown as ItemRecord]);
    expect(container.querySelector(".pl-also")).toBeNull();
    expect(meta()?.textContent).not.toContain("more");
  });
});

describe("a done row's third line", () => {
  it("is the headline the agent wrote, with no tag when it wrote no points", async () => {
    await render([withSaid(said("Fixed the null check in cart totals."))]);
    expect(third()?.querySelector(".pl-said-text")?.textContent).toBe("Fixed the null check in cart totals.");
    expect(third()?.querySelector(".pl-said-tag")).toBeNull();
  });

  it("says how many points follow, counting those only counted", async () => {
    await render([withSaid(said("Fixed it.", { points: ["a", "b", "c"], morePoints: 1 }))]);
    expect(third()?.querySelector(".pl-said-tag")?.textContent).toBe("+4 points");
  });

  it("tags a must-read with its read time, and never shortens its headline in the data", async () => {
    const long = "A design with three choices: " + "x".repeat(110);
    await render([withSaid(said(long, { readMinutes: 6, points: ["a"] }))]);
    expect(third()?.querySelector(".pl-said-tag")?.textContent).toBe("6 min read");
    expect(third()?.querySelector(".pl-said-text")?.textContent).toBe(long);
  });

  it("shows the first lines of a reply that had no headline, with no points tag", async () => {
    await render([withSaid(said("Added GET /orders/export.", { source: "first_lines", points: ["It streams CSV."] }))]);
    expect(third()?.querySelector(".pl-said-text")?.textContent).toBe("Added GET /orders/export.");
    expect(third()?.querySelector(".pl-said-tag")).toBeNull();
  });

  it("is absent when the agent said nothing, as for an item from before this existed; the facts stay", async () => {
    await render([withSaid(undefined)]);
    expect(third()).toBeNull();
    expect(container.querySelector(".pl-facts")?.textContent).toBe("no checks");
  });

  it("shows the agent's words as text, never as markup", async () => {
    await render([withSaid(said("<img src=x onerror=alert(1)> src/*.ts and lib/*.ts"))]);
    expect(container.querySelector(".pl-said img")).toBeNull();
    expect(container.querySelector(".pl-said em")).toBeNull();
    expect(third()?.querySelector(".pl-said-text")?.textContent).toBe("<img src=x onerror=alert(1)> src/*.ts and lib/*.ts");
  });

  it("is on a done row only: a failed row keeps its facts", async () => {
    await render([withSaid(said("Tried it."), { ...ITEMS.failed })], "Failed");
    expect(third()).toBeNull();
    expect(container.querySelector(".pl-facts")?.textContent).toBe("stopped at Fix, step 1 of 2");
  });
});

describe("a row that waits for you", () => {
  /** A plan that waits for approval, with `unsure` choices the agent was unsure about. */
  const planWaiting = (unsure: number): ItemRecord => ({
    ...ITEMS.needsYou,
    title: "Add order export endpoint",
    decision: { id: "decision_aaaaaaaa-0000-4000-8000-000000000001", kind: "plan_approval", stepIndex: 0, question: "Build it this way?", choices: [{ id: "approve", label: "Approve and start Build" }] },
    steps: ITEMS.needsYou.steps.map((step, index) =>
      index === 0
        ? {
            ...step,
            state: "needs_you",
            attempts: [
              {
                attempt: 1,
                result: "passed",
                checks: [],
                said: { ...said("Stream the export."), plan: { choices: Array.from({ length: unsure + 1 }, (_, at) => ({ open: `Choice ${at}`, picked: "a pick", ...(at < unsure && { unsure: true as const }) })), moreChoices: 0, reach: [], risks: [], moreRisks: 0 } },
              },
            ],
          }
        : step,
    ),
  } as ItemRecord);
  const renderWaiting = (items: ItemRecord[], onSelect = vi.fn(), onOpenFull?: (id: string, answer?: boolean) => void) =>
    act(async () => root.render(<ItemList groups={[{ key: "needs", name: "Needs you", items }]} setup={setup} now={NOW} selectedItemId={undefined} onSelect={onSelect} {...(onOpenFull !== undefined && { onOpenFull })} />));

  it("opens the full view on a click, and a row that does not wait opens the drawer", async () => {
    const onSelect = vi.fn();
    const onOpenFull = vi.fn();
    await renderWaiting([planWaiting(0), ITEMS.working], onSelect, onOpenFull);
    const [waiting, running] = [...container.querySelectorAll<HTMLElement>(".pl-row")];
    await act(async () => waiting!.click());
    expect(onOpenFull).toHaveBeenCalledExactlyOnceWith(ITEMS.needsYou.id);
    expect(onSelect).not.toHaveBeenCalled();
    await act(async () => running!.click());
    expect(onSelect).toHaveBeenCalledExactlyOnceWith(ITEMS.working.id);
    expect(onOpenFull).toHaveBeenCalledOnce();
  });

  it("opens the drawer when the list has no way to open the full view", async () => {
    const onSelect = vi.fn();
    await renderWaiting([planWaiting(0)], onSelect, undefined);
    await act(async () => container.querySelector<HTMLElement>(".pl-row")!.click());
    expect(onSelect).toHaveBeenCalledOnce();
    expect(container.querySelector(".answer-btn")).toBeNull();
  });

  it("shows Answer N for the open questions, always, and it opens the full view with the questions", async () => {
    const onOpenFull = vi.fn();
    await renderWaiting([planWaiting(3)], vi.fn(), onOpenFull);
    const button = container.querySelector<HTMLElement>(".pl-row-wrap > .answer-btn")!;
    expect(button.textContent).toBe("Answer 3→");
    expect(button.getAttribute("aria-label")).toBe("Answer 3: Add order export endpoint");
    expect(button.getAttribute("data-ring")).toBe("once");
    await act(async () => button.click());
    expect(onOpenFull).toHaveBeenCalledExactlyOnceWith(ITEMS.needsYou.id, true);
  });

  it("shows no Answer button without an open question, or on a row that does not wait", async () => {
    await renderWaiting([planWaiting(0), ITEMS.working], vi.fn(), vi.fn());
    expect(container.querySelector(".answer-btn")).toBeNull();
  });
});
