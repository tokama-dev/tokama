// @vitest-environment happy-dom
import type { Decision, PlanSummary, Said } from "@tokama/core";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PLAN_NOTE_LIMIT, planView } from "../../shared/plan-summary.js";
import { FullPlan, PlanCard, PlanFallback, PlanParts } from "./PlanSummary.js";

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
const $$ = (selector: string) => [...container.querySelectorAll(selector)] as HTMLElement[];
const text = (selector: string) => $(selector)?.textContent;
const click = (el: Element | null | undefined) => act(async () => (el as HTMLElement).click());
const buttons = () => $$(".btn").map((el) => el.textContent);
const button = (label: string) => $$(".btn").find((el) => el.textContent === label)!;
/** React tracks the value it set; the native setter makes a typed change visible to it. */
const type = (el: Element, value: string) =>
  act(async () => {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });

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

const PLAN: PlanSummary = {
  choices: [
    { open: "Weather source", picked: "Open-Meteo, no API key", means: "the page calls api.open-meteo.com itself" },
    { open: "Day or night", picked: "the local clock, day is 6:00 to 18:00" },
    { open: "Refresh", picked: "every 15 min", unsure: true },
    { open: "Location", picked: "Rotterdam, fixed" },
    { open: "On error", picked: "a clear sky" },
    { open: "Units", picked: "metric" },
    { open: "Cache", picked: "none" },
  ],
  moreChoices: 1,
  reach: [
    { kind: "files", value: "src/main.js, src/weather.js (new)" },
    { kind: "deps", none: true },
    { kind: "services", value: "api.open-meteo.com", note: "called by the page when it runs" },
  ],
  risks: ["Each visitor's browser sends its IP address to Open-Meteo.", "A free service with no uptime promise.", "A third risk."],
  moreRisks: 0,
};
const SAID: Said = { source: "headline", headline: "Fetch the weather from Open-Meteo and draw it on the sky.", points: [], morePoints: 0, bodyBytes: 100, readMinutes: 4, plan: PLAN };

function card(more: { plan?: PlanSummary; previous?: PlanSummary; onChoose?: (choice: string, note?: string) => void; onRead?: (() => void) | undefined; busy?: boolean; onAnswer?: () => void } = {}) {
  const onChoose = more.onChoose ?? vi.fn();
  const element = (
    <PlanCard said={SAID} plan={more.plan ?? PLAN} previous={more.previous} agent="Architect" decision={DECISION} busy={more.busy ?? false} onRead={"onRead" in more ? more.onRead : () => undefined} onAnswer={more.onAnswer} onChoose={onChoose} />
  );
  return { element, onChoose };
}
const show = async (more?: Parameters<typeof card>[0]) => {
  const made = card(more);
  await act(async () => root.render(made.element));
  return made;
};

describe("PlanCard", () => {
  it("leads with the headline, then the choices, the reach and the risks, in that order", async () => {
    await show();
    expect(text(".plan-headline")).toBe(SAID.headline);
    expect(text(".plan-said")).toBe("Architect proposesfull plan · about 4 min");
    // The risks are boxed beside Approve, not listed as a part.
    expect($$(".plan-part").map((part) => part.querySelector(".plan-label span")?.textContent)).toEqual(["Choices made for you", "Reach"]);
    expect(buttons().slice(-4)).toEqual(["Change the plan…", "Stop", "Approve and start Build", "Full plan →"]);
  });

  it("shows 5 choices with the one the agent is unsure about first, and counts the rest", async () => {
    await show();
    const rows = $$(".plan-row");
    expect(rows).toHaveLength(5);
    expect(rows[0]!.textContent).toContain("RefreshUnsureevery 15 min");
    expect(rows.map((row) => row.querySelector(".plan-q")?.textContent)).toEqual(["Refresh", "Weather source", "Day or night", "Location", "On error"]);
    expect(text(".plan-choices .plan-count")).toBe("· 8");
    expect(text(".plan-choices .plan-more")).toBe("+3 more in the full plan");
  });

  it("boxes 2 risks with a ! beside Approve and counts the rest", async () => {
    await show();
    expect($$(".risks-box li").map((li) => li.textContent)).toEqual(["!Each visitor's browser sends its IP address to Open-Meteo.", "!A free service with no uptime promise."]);
    expect(text(".risks-box-title")).toBe("By approving you accept · 3");
    expect(text(".risks-box .plan-more")).toBe("+1 more in the full plan");
    expect($(".plan-risks")).toBeNull();
    expect($(".choices-approve")?.firstElementChild).toBe($(".risks-box"));
  });

  it("leads with Answer N for the Unsure choices when the card can open the full view, and Approve is outlined", async () => {
    const onAnswer = vi.fn();
    await show({ onAnswer });
    expect($$(".choices .btn").map((el) => el.textContent)).toEqual(["Answer 1→", "Change the plan…", "Stop", "Approve and start Build", "Full plan →"]);
    expect($(".answer-btn")?.className).toContain("btn-primary");
    expect($(".choices-approve .btn")?.className).toContain("btn-secondary");
    await click($(".answer-btn"));
    expect(onAnswer).toHaveBeenCalledOnce();
  });

  it("has no Answer button without the way to open the full view", async () => {
    await show();
    expect($(".answer-btn")).toBeNull();
    expect($(".choices-approve .btn")?.className).toContain("btn-primary");
  });

  it("draws four reach rows, keeps none apart from not said, and marks an outside service", async () => {
    await show();
    expect($$(".plan-fact").map((row) => [row.querySelector("dt")?.textContent, row.querySelector("dd")?.textContent])).toEqual([
      ["Files", "src/main.js, src/weather.js (new)"],
      ["New dependencies", "none"],
      ["Outside services", "api.open-meteo.com ↗ · called by the page when it runs"],
      ["Secrets", "– not said"],
    ]);
    expect($$(".plan-fact dd")[3]!.dataset["state"]).toBe("unsaid");
    expect($$(".plan-fact dd")[1]!.dataset["state"]).toBe("none");
  });

  it("says how many choices were listed when reach or risks are missing, and offers no Change… for a choice with no first part", async () => {
    await show({ plan: { choices: [{ open: "Cache", picked: "SQLite" }, { picked: "Use Redis" }], moreChoices: 0, reach: [], risks: [], moreRisks: 0 } });
    expect($$(".plan-choices .plan-more").map((el) => el.textContent)).toEqual(["Architect listed 2. The plan may hold more."]);
    expect($$(".plan-change")).toHaveLength(1);
    expect(text(".plan-change")).toBe("Change…");
  });

  it("does not say it for a complete plan", async () => {
    const full: PlanSummary = { choices: [{ open: "A", picked: "b" }], moreChoices: 0, reach: ["files", "deps", "services", "secrets"].map((kind) => ({ kind: kind as "files", none: true as const })), risks: ["r"], moreRisks: 0 };
    await show({ plan: full });
    expect($$(".plan-choices .plan-more")).toEqual([]);
  });

  it("says what is missing when only some lines were written", async () => {
    await show({ plan: { choices: [], moreChoices: 0, reach: [], risks: ["slow"], moreRisks: 0 } });
    expect(text(".plan-choices .plan-label")).toBe("Choices made for younone listed by Architect");
    expect($$(".plan-fact dd").map((dd) => dd.textContent)).toEqual(["– not said", "– not said", "– not said", "– not said"]);
    expect($(".plan-row")).toBeNull();
  });

  it("marks a changed answer with the old one and a new choice, against the earlier plan", async () => {
    const previous: PlanSummary = { ...PLAN, choices: [{ open: "Weather source", picked: "our proxy" }, { open: "Refresh", picked: "every 15 min" }] };
    await show({ previous });
    const first = $$(".plan-row").find((row) => row.querySelector(".plan-q")?.textContent === "Weather source")!;
    expect(first.querySelector(".plan-a")?.textContent).toContain("was: our proxy");
    expect(first.querySelector(".plan-mark")?.textContent).toBe("changed");
    expect($$(".plan-row").find((row) => row.querySelector(".plan-q")?.textContent === "Location")!.querySelector(".plan-mark")?.textContent).toBe("new");
    expect($$(".plan-row").find((row) => row.querySelector(".plan-q")?.textContent === "Refresh")!.querySelector(".plan-mark")).toBeNull();
    expect(text(".plan-choices .plan-note-line")).toBe("1 changed since the last plan · 5 new · 1 as before");
  });

  it("draws the agent's words as text, never as HTML", async () => {
    const hostile = "<img src=x onerror=alert(1)> <b>bold</b>";
    await show({ plan: { choices: [{ open: hostile, picked: hostile, means: hostile }], moreChoices: 0, reach: [{ kind: "files", value: hostile }], risks: [hostile], moreRisks: 0 } });
    expect($("img")).toBeNull();
    expect($("b")).toBeNull();
    expect(text(".plan-q")).toBe(hostile);
    expect(text(".plan-picked")).toBe(hostile);
    expect(text(".plan-risk-list li")).toBe(`!${hostile}`);
  });

  it("Approve sends the answer as it does without a plan", async () => {
    const { onChoose } = await show();
    await click(button("Approve and start Build"));
    expect(onChoose).toHaveBeenCalledWith("approve");
  });

  it("Full plan opens the plan's document; without that link none is drawn", async () => {
    const onRead = vi.fn();
    await show({ onRead });
    await click(button("Full plan →"));
    expect(onRead).toHaveBeenCalledOnce();
    await show({ onRead: undefined });
    expect(buttons()).not.toContain("Full plan →");
  });
});

describe("PlanCard: Change…", () => {
  const rowButton = (open: string) => $$(".plan-row").find((row) => row.querySelector(".plan-q")?.textContent === open)!.querySelector<HTMLElement>(".plan-change")!;

  it("a row opens a field with the old answer; Approve and the other choices are gone, and the filled button waits for words", async () => {
    await show();
    await click(rowButton("Weather source"));
    expect(text(".plan-row[data-open] .plan-was")).toBe("was: Open-Meteo, no API key");
    expect(rowButton("Weather source").textContent).toBe("Undo");
    expect(buttons()).not.toContain("Approve and start Build");
    expect(buttons().slice(-3)).toEqual(["Send and plan again", "Undo all", "Stop"]);
    expect((button("Send and plan again") as HTMLButtonElement).disabled).toBe(true);
    // Another row still offers Change….
    expect(rowButton("Refresh").textContent).toBe("Change…");
  });

  it("shows the exact note as you type, counts the changes, and sends that note", async () => {
    const { onChoose } = await show();
    await click(rowButton("Weather source"));
    await click(rowButton("Location"));
    const [first, second] = $$(".plan-edit") as HTMLTextAreaElement[];
    await type(first!, "Use our own proxy");
    await type(second!, "Ask the browser");
    await type($(".plan-form input")!, "keep it small");
    const note = text(".plan-note-text")!;
    expect(note).toBe(
      [
        "Plan again with these changes. Keep the first part of every CHOICE line exactly as written below.",
        "Change:",
        '- Weather source: you picked "Open-Meteo, no API key". Instead: Use our own proxy',
        '- Location: you picked "Rotterdam, fixed". Instead: Ask the browser',
        "Keep:",
        "- Day or night: the local clock, day is 6:00 to 18:00",
        "- Refresh: every 15 min",
        "- On error: a clear sky",
        "- Units: metric",
        "- Cache: none",
        "Also: keep it small",
      ].join("\n"),
    );
    expect(text(".plan-note .plan-note-line")).toBe(`exactly this text · ${note.length} of ${PLAN_NOTE_LIMIT}`);
    expect(buttons()).toContain("Send 2 changes and plan again");
    await click(button("Send 2 changes and plan again"));
    expect(onChoose).toHaveBeenCalledOnce();
    // What the agent gets is the text on the card.
    expect(onChoose).toHaveBeenCalledWith("request_changes", note);
  });

  it("Change the plan… opens the form with the free note only, which is the whole note", async () => {
    const { onChoose } = await show();
    await click(button("Change the plan…"));
    expect($(".plan-edit")).toBeNull();
    await type($(".plan-form input")!, "  keep the clock icon  ");
    expect(text(".plan-note-text")).toBe("keep the clock icon");
    await click(button("Send and plan again"));
    expect(onChoose).toHaveBeenCalledWith("request_changes", "keep the clock icon");
  });

  it("Undo on a row closes it, and Undo all brings the card back with the buttons and no words kept", async () => {
    await show();
    await click(rowButton("Weather source"));
    await type($(".plan-edit")!, "words");
    await click(rowButton("Weather source"));
    expect($(".plan-edit")).toBeNull();
    // The form stays open while a change was started with the form button.
    await click(button("Change the plan…").isConnected ? button("Change the plan…") : undefined);
    await click(rowButton("Refresh"));
    await type($(".plan-edit")!, "hourly");
    await click(button("Undo all"));
    expect(buttons().slice(-4)).toEqual(["Change the plan…", "Stop", "Approve and start Build", "Full plan →"]);
    await click(rowButton("Refresh"));
    expect(($(".plan-edit") as HTMLTextAreaElement).value).toBe("");
  });

  const escape = (from: Element) => act(async () => from.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));

  it("Escape on a button of the card undoes the change and puts focus on the card's first button", async () => {
    await show();
    await click(rowButton("Weather source"));
    await escape(button("Undo all"));
    expect($(".plan-edit")).toBeNull();
    expect(buttons()).toContain("Approve and start Build");
    expect(document.activeElement?.textContent).toBe("Approve and start Build");
  });

  it("Escape in a field of the card keeps what was typed, and only stops the drawer from closing on it", async () => {
    await show();
    await click(rowButton("Weather source"));
    await type($(".plan-edit")!, "words");
    const event = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    await act(async () => $(".plan-edit")!.dispatchEvent(event));
    expect(event.defaultPrevented).toBe(true);
    expect(($(".plan-edit") as HTMLTextAreaElement).value).toBe("words");
  });

  it("Escape in one card never undoes another card's change", async () => {
    const other = document.createElement("div");
    document.body.append(other);
    const otherRoot = createRoot(other);
    try {
      await show();
      await act(async () => otherRoot.render(card().element));
      await click(rowButton("Weather source"));
      const second = other.querySelector<HTMLElement>(".plan-change")!;
      await click(second);
      await type(other.querySelector(".plan-edit")!, "typed in the second");
      // Escape from a button of the first card: only the first card undoes.
      await escape(button("Undo all"));
      expect($(".plan-edit")).toBeNull();
      expect((other.querySelector(".plan-edit") as HTMLTextAreaElement).value).toBe("typed in the second");
    } finally {
      act(() => otherRoot.unmount());
      other.remove();
    }
  });

  it("Escape with focus outside every card changes nothing and is taken, so the drawer does not close on typed changes", async () => {
    await show();
    await click(rowButton("Weather source"));
    await type($(".plan-edit")!, "words");
    const plain = document.createElement("p");
    container.append(plain);
    const event = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    await act(async () => plain.dispatchEvent(event));
    expect(event.defaultPrevented).toBe(true);
    expect(($(".plan-edit") as HTMLTextAreaElement).value).toBe("words");
    const body = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    await act(async () => document.body.dispatchEvent(body));
    expect(body.defaultPrevented).toBe(true);
    expect($(".plan-edit")).not.toBeNull();
  });

  it("a typed free note keeps the form open when the last row is undone, and it stays on the card", async () => {
    await show();
    await click(button("Change the plan…"));
    await type($(".plan-form input")!, "keep it small");
    await click(rowButton("Weather source"));
    await click(rowButton("Weather source"));
    expect($(".plan-edit")).toBeNull();
    expect(($(".plan-form input") as HTMLInputElement).value).toBe("keep it small");
    expect(buttons()).not.toContain("Approve and start Build");
    expect(text(".plan-note-text")).toBe("keep it small");
  });

  it("puts focus in the free note when the form opens from Change the plan…", async () => {
    await show();
    await click(button("Change the plan…"));
    expect(document.activeElement).toBe($(".plan-form input"));
  });

  it("cannot send a note over the limit, and says by how much", async () => {
    const { onChoose } = await show();
    await click(rowButton("Weather source"));
    // The field itself stops at the limit; the long free note and the quoted rows add up past it.
    await type($(".plan-edit")!, "z".repeat(PLAN_NOTE_LIMIT));
    expect($(".plan-over")?.textContent).toMatch(/^! \d+ characters too long: shorten a change$/);
    expect((button("Send 1 change and plan again") as HTMLButtonElement).disabled).toBe(true);
    await act(async () => $(".plan-form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    expect(onChoose).not.toHaveBeenCalled();
  });

  it("Stop stays in the form and sends Stop", async () => {
    const { onChoose } = await show();
    await click(rowButton("Weather source"));
    await click(button("Stop"));
    expect(onChoose).toHaveBeenCalledWith("stop");
  });

  it("disables the buttons while an answer is on its way", async () => {
    await show({ busy: true });
    expect($$(".plan-change").every((el) => (el as HTMLButtonElement).disabled)).toBe(true);
  });
});

describe("PlanParts, PlanFallback and FullPlan", () => {
  it("draws no Change… buttons without an edit", async () => {
    await act(async () => root.render(<PlanParts view={planView(PLAN, undefined)} agent="Architect" />));
    expect($(".plan-change")).toBeNull();
    expect($$(".plan-row")).toHaveLength(7);
    expect(text(".plan-choices .plan-more")).toBe("+1 more in the full plan");
  });

  it("the fallback says what is missing, in grey", async () => {
    await act(async () => root.render(<PlanFallback kind="headline" agent="Architect" />));
    expect(text(".plan-fallback")).toBe("Choices, reach and risks: not listed by Architect. Read the plan before you approve.");
    await act(async () => root.render(<PlanFallback kind="first_lines" agent={undefined} />));
    expect(text(".plan-fallback")).toBe("No summary from the agent. Read the plan before you approve.");
  });

  it("the full plan is one closed line with its facts, and shows its text only when open", async () => {
    const toggle = vi.fn();
    await act(async () => root.render(<FullPlan open={false} onToggle={toggle} parts={5} size="4.9 KB" minutes={4}>text</FullPlan>));
    expect(text(".plan-fold-line")).toBe("Full plan5 parts · 4.9 KB · about 4 min");
    expect(text(".plan-fold-body")).toBe("");
    expect($(".plan-fold-line")!.getAttribute("aria-expanded")).toBe("false");
    await click($(".plan-fold-line"));
    expect(toggle).toHaveBeenCalledOnce();
    await act(async () => root.render(<FullPlan open onToggle={toggle} parts={1} size={undefined} minutes={undefined}>text</FullPlan>));
    expect(text(".plan-fold-line")).toBe("Full plan1 part");
    expect(text(".plan-fold-body")).toBe("text");
  });
});
