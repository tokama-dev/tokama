// @vitest-environment happy-dom
// The full view of a plan that waits for you decides in one place: no side column, the risks once (in the
// box beside Approve), "Change…" on the choices of the document, sent from the bar. An answered plan and
// the reader keep their record.
import type { Decision, ItemRecord, Said } from "@tokama/core";
import { act, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TokamaBridge } from "../../shared/bridge.js";
import { waitingPlan } from "./answer-view.js";
import { NeedsYou } from "./DecisionCard.js";
import { OutputDoc } from "./OutputTab.js";
import { PlanChangesContext, usePlanChanges } from "./plan-changes.js";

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

const $ = (selector: string) => container.querySelector(selector);
const $$ = (selector: string) => [...container.querySelectorAll(selector)];
const click = (el: Element | null | undefined) => act(async () => (el as HTMLElement).click());
const button = (name: string | RegExp) => $$("button").find((el) => (typeof name === "string" ? el.textContent === name : name.test(el.textContent ?? "")));

const DECISION = {
  id: "decision_aaaaaaaa-0000-4000-8000-000000000001",
  kind: "plan_approval",
  stepIndex: 0,
  question: "Build it this way?",
  choices: [
    { id: "approve", label: "Approve and start Build" },
    { id: "request_changes", label: "Change the plan…" },
    { id: "stop", label: "Stop" },
  ],
} as unknown as Decision;
const PLAN = {
  choices: [
    { open: "Source", picked: "Open-Meteo", unsure: true as const },
    { open: "Units", picked: "°C" },
  ],
  moreChoices: 0,
  reach: [{ kind: "files" as const, value: "2 files" }],
  risks: ["A stale forecast for ten minutes."],
  moreRisks: 0,
};
const SAID: Said = { source: "headline", headline: "Cache the forecast for ten minutes.", points: [], morePoints: 0, bodyBytes: 400, readMinutes: 1, plan: PLAN };
const record = (state: "needs_you" | "running"): ItemRecord =>
  ({
    id: "item_1a2b3c4d-0095-4a1b-8c1d-000000000095",
    title: "Forecast cache",
    state,
    steps: [{ name: "Plan", stage: "working", state: "passed", agentId: "architect", data: "none", attempts: [{ attempt: 1, result: "passed", checks: [], said: SAID }] }],
    ...(state === "needs_you" && { decision: DECISION }),
  }) as unknown as ItemRecord;
const OUTPUT = { kind: "loaded", output: { attempt: 1, text: "# Plan\nCache it.", truncated: false } } as const;
const bridge = {} as TokamaBridge;

/** The full view's two halves that share the changes: the bar and the Output tab's document. */
function Page({ item, onChoose, reader = false }: { readonly item: ItemRecord; readonly onChoose: () => void; readonly reader?: boolean }) {
  const page = useRef<HTMLElement>(null);
  const waiting = waitingPlan(item);
  const changes = usePlanChanges(waiting, false, item.title, item.decision?.id, page);
  return (
    <PlanChangesContext.Provider value={waiting === undefined ? undefined : changes}>
      <section ref={page}>
        <NeedsYou item={item} setup={undefined} decision={item.decision} busy={false} output={undefined} full changedFiles={false} onRead={undefined} onShowDiff={() => undefined} onShowChecksTab={() => undefined} onShowFlag={() => undefined} onChoose={onChoose} onAnswer={() => undefined} />
        <OutputDoc bridge={bridge} item={item} setup={undefined} index={0} attempt={1} full state={OUTPUT} {...(reader && { reader: true })} />
      </section>
    </PlanChangesContext.Provider>
  );
}
const show = (item: ItemRecord, onChoose = vi.fn(), reader = false) => act(() => root.render(<Page item={item} onChoose={onChoose} reader={reader} />));

describe("the full view of a plan that waits for you", () => {
  it("has no 'On this page' column, and shows the risks once: in the box beside Approve", () => {
    show(record("needs_you"));
    expect($(".ot-aside")).toBeNull();
    expect($(".plan-risks")).toBeNull();
    expect($$(".risks-box")).toHaveLength(1);
    expect(container.textContent).not.toContain("Risks you accept");
  });

  it("keeps the record of an answered plan: its risks and its outline", () => {
    show(record("running"));
    expect($(".ot-aside")).not.toBeNull();
    expect($$(".ot-link").map((el) => el.textContent)).toContain("Risks you accept");
    expect($$(".plan-risks")).toHaveLength(1);
    expect($(".risks-box")).toBeNull();
  });

  it("keeps the reader's column and risks part, for a plan that waits", () => {
    show(record("needs_you"), vi.fn(), true);
    expect($(".ot-aside")).not.toBeNull();
    expect($$(".plan-risks")).toHaveLength(1);
  });

  it("has 'Change…' on every choice of the document; a change is sent from the bar as one note", async () => {
    const onChoose = vi.fn();
    show(record("needs_you"), onChoose);
    expect($$(".plan-change").map((el) => el.getAttribute("aria-label"))).toEqual(expect.arrayContaining([expect.stringContaining("Source"), expect.stringContaining("Units")]));
    // Unsure rows lead; the confident row is behind its line.
    await click($$(".plan-change").find((el) => el.getAttribute("aria-label")?.startsWith("Change: Source")));
    expect($(".plan-edit")).not.toBeNull();
    // The bar's buttons give way to the form, with a row open.
    expect($(".plan-form")).not.toBeNull();
    expect(button("Approve and start Build")).toBeUndefined();
    const field = $("textarea.plan-edit") as HTMLTextAreaElement;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(field.constructor.prototype, "value")!.set!;
      setter.call(field, "Open-Meteo is rate limited");
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const send = button(/^Send 1 change/);
    expect(send).toBeDefined();
    await click(send);
    expect(onChoose).toHaveBeenCalledOnce();
    expect(String(onChoose.mock.calls[0]?.[2])).toContain("Open-Meteo is rate limited");
  });

  it("'Change the plan…' in the bar opens the same form, and Undo all brings the buttons back", async () => {
    show(record("needs_you"));
    await click(button("Change the plan…"));
    expect($(".plan-form")).not.toBeNull();
    await click(button("Undo all"));
    expect($(".plan-form")).toBeNull();
    expect(button("Approve and start Build")).toBeDefined();
  });
});
