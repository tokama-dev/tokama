// @vitest-environment happy-dom
import type { ItemRecord, PlanSummary } from "@tokama/core";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QuestionWizard } from "./QuestionWizard.js";
import { questionKey } from "./answer-view.js";
import { approveNote, dropAnswers, pruneAnswers, useWizard, wizardQuestions } from "./wizard.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLElement;
let root: Root;
beforeEach(() => {
  dropAnswers();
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
const button = (label: RegExp | string) => $$("button").find((el) => (typeof label === "string" ? el.textContent === label : label.test(el.textContent ?? "")))!;
const click = (el: Element | undefined | null) => act(async () => (el as HTMLElement).click());
const press = (key: string, init: KeyboardEventInit = {}, target: EventTarget = document.body) =>
  act(async () => {
    target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init }));
  });
const typeIn = (field: HTMLInputElement | HTMLTextAreaElement, value: string) =>
  act(async () => {
    const proto = field instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });

const PLAN: PlanSummary = {
  choices: [
    { open: "Weather source", picked: "Open-Meteo", means: "visitors' browsers call it", unsure: true },
    { open: "Day or night", picked: "the local clock", unsure: true },
    { open: "Refresh", picked: "every 15 min" },
  ],
  moreChoices: 0,
  reach: [],
  risks: ["Each visitor's browser sends its IP address to Open-Meteo.", "A free service with no uptime promise."],
  moreRisks: 0,
};
const planItem = (plan: PlanSummary = PLAN) =>
  ({
    state: "needs_you",
    decision: { id: "decision_00000000-0000-4000-8000-000000000001", kind: "plan_approval", stepIndex: 0, question: "Build it this way?", choices: [] },
    steps: [{ name: "Plan", attempts: [{ attempt: 1, said: { source: "headline", headline: "Plan.", points: [], morePoints: 0, bodyBytes: 1, plan } }] }, { name: "Build" }],
  }) as unknown as ItemRecord;
const askedItem = (options: string[]) =>
  ({
    state: "needs_you",
    decision: { id: "decision_00000000-0000-4000-8000-000000000002", kind: "agent_question", stepIndex: 0, question: "q", choices: [], asks: { question: "Where is the display?", options, moreOptions: 0, session: "same", round: 1 } },
    steps: [{ name: "Plan" }],
  }) as unknown as ItemRecord;

/** `plan` is the plan being decided; "none" is an agent's question, which has no plan. */
function setup(item: ItemRecord, decided: PlanSummary | "none" = PLAN, busy = false) {
  const plan = decided === "none" ? undefined : decided;
  let current: ReturnType<typeof useWizard> | undefined;
  const handlers = { onBuild: vi.fn(), onSendBack: vi.fn(), onReply: vi.fn(), later: vi.fn(), wizard: () => current! };
  const questions = wizardQuestions(item, "Architect");
  function Harness() {
    const wizard = useWizard(questionKey(item));
    current = wizard;
    // Open on first render, as the full view does.
    if (!wizard.open) wizard.show(0);
    return <QuestionWizard wizard={{ ...wizard, later: () => { handlers.later(); wizard.later(); } }} questions={questions} agent="Architect" then={{ step: "Build", agent: "Builder" }} plan={plan} busy={busy} onBuild={handlers.onBuild} onSendBack={handlers.onSendBack} onReply={handlers.onReply} />;
  }
  return { handlers, show: () => act(async () => root.render(<Harness />)) };
}

describe("the question wizard", () => {
  it("shows one question: the count, who is unsure, the title, the pick and why it matters, with the pick selected", async () => {
    await setup(planItem()).show();
    expect(text(".wz-count")).toBe("Question 1 of 2");
    expect(text(".wz-source")).toBe("Architect is unsure");
    expect(text(".wz-title")).toBe("Weather source");
    expect($$(".wz-fact").map((el) => el.textContent)).toEqual(["Architect's pickOpen-Meteo", "Why it matters" + "visitors' browsers call it"]);
    const radios = $$('[role="radio"]');
    expect(radios.map((el) => [el.textContent, el.getAttribute("aria-checked")])).toEqual([
      ["1Open-MeteoArchitect's pick", "true"],
      ["2Something else:", "false"],
    ]);
    expect(button(/^Skip/).textContent).toBe("Skip · keep Architect's pick");
    expect(button(/^Next/).textContent).toBe("Next↵");
  });

  it("1 to n pick, a number past the options is Something else and puts the cursor in its field, Enter is Next", async () => {
    await setup(planItem()).show();
    await press("2");
    expect($$('[role="radio"]')[1]!.getAttribute("aria-checked")).toBe("true");
    expect(document.activeElement).toBe($(".wz-else-input"));
    await typeIn($(".wz-else-input") as HTMLInputElement, "our proxy");
    // Numbers are text in the field.
    await press("1", {}, $(".wz-else-input")!);
    expect($$('[role="radio"]')[1]!.getAttribute("aria-checked")).toBe("true");
    await press("Enter", {}, $(".wz-else-input")!);
    expect(text(".wz-count")).toBe("Question 2 of 2");
    expect(text(".wz-title")).toBe("Day or night");
  });

  it("Skip keeps the pick and goes on; the last question's button reads Review answers", async () => {
    await setup(planItem()).show();
    await click(button(/^Skip/));
    expect(text(".wz-count")).toBe("Question 2 of 2");
    expect(button(/^Review answers/)).toBeDefined();
    expect(button(/^Next/)).toBeUndefined();
    // Back keeps what was answered.
    await click(button("Back"));
    expect(text(".wz-title")).toBe("Weather source");
    expect($$('[role="radio"]')[0]!.getAttribute("aria-checked")).toBe("true");
  });

  it("Escape is Later; in a field it only leaves the field", async () => {
    const view = setup(planItem());
    await view.show();
    await press("2");
    const field = $(".wz-else-input") as HTMLInputElement;
    expect(document.activeElement).toBe(field);
    await press("Escape", {}, field);
    expect(view.handlers.later).not.toHaveBeenCalled();
    expect(document.activeElement).toBe($(".wizard"));
    await press("Escape");
    expect(view.handlers.later).toHaveBeenCalledTimes(1);
  });

  it("the wizard takes Escape before the page does", async () => {
    const page = vi.fn();
    document.addEventListener("keydown", page);
    try {
      await setup(planItem()).show();
      await press("Escape");
      expect(page).not.toHaveBeenCalled();
    } finally {
      document.removeEventListener("keydown", page);
    }
  });

  it("the last screen sums up every answer with the agent's pick or changed, the risks, and the two ways on", async () => {
    const { handlers, show } = setup(planItem());
    await show();
    await press("2");
    await typeIn($(".wz-else-input") as HTMLInputElement, "our proxy");
    await press("Enter", {}, $(".wz-else-input")!);
    await click(button(/^Skip/));
    expect(text(".wz-count")).toBe("Your answers · 2");
    expect(text(".wz-source")).toBe("1 changed · 1 kept as Architect picked");
    expect($$(".wz-answer").map((el) => el.textContent?.replace(/\s+/g, " "))).toEqual(["1Weather sourceour proxy changedChange", "2Day or nightthe local clock Architect's pickChange"]);
    expect(text(".risks-box-title")).toBe("By approving you accept · 2");
    expect(button(/^Build with these/)).toBeDefined();
    expect(text(".wz-hint")).toBe("Builder gets the plan and these 1 answer. Nothing is planned again.");
    expect(handlers.onBuild).not.toHaveBeenCalled();
  });

  it("keys from outside the wizard are not its keys: Enter in another field never approves, and Escape stays with that field", async () => {
    const view = setup(planItem());
    await view.show();
    await click(button(/^Skip/));
    await click(button(/^Skip/));
    expect(text(".wz-count")).toBe("Your answers · 2");
    const outside = document.createElement("input");
    document.body.append(outside);
    const enter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    await act(async () => void outside.dispatchEvent(enter));
    expect(view.handlers.onBuild).not.toHaveBeenCalled();
    expect(enter.defaultPrevented).toBe(false);
    const escape = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    await act(async () => void outside.dispatchEvent(escape));
    expect(view.handlers.later).not.toHaveBeenCalled();
    expect(escape.defaultPrevented).toBe(false);
    outside.remove();
  });

  it("while a modal dialog is open, an open tooltip has the Escape, or the key was handled, the wizard leaves the key alone", async () => {
    const view = setup(planItem());
    await view.show();
    const dialog = document.createElement("dialog");
    dialog.setAttribute("open", "");
    document.body.append(dialog);
    await press("Enter");
    expect(text(".wz-count")).toBe("Question 1 of 2");
    await press("Escape");
    expect(view.handlers.later).not.toHaveBeenCalled();
    await press("1");
    dialog.remove();
    const tip = document.createElement("div");
    tip.setAttribute("role", "tooltip");
    document.body.append(tip);
    await press("Escape");
    expect(view.handlers.later).not.toHaveBeenCalled();
    tip.remove();
    const handled = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    handled.preventDefault();
    await act(async () => void document.body.dispatchEvent(handled));
    expect(text(".wz-count")).toBe("Question 1 of 2");
    await press("Escape");
    expect(view.handlers.later).toHaveBeenCalledTimes(1);
  });

  it("Enter on the last screen does not build while a question has no answer, and the row names no pick next to no answer", async () => {
    const view = setup(planItem());
    await view.show();
    await press("2");
    await typeIn($(".wz-else-input") as HTMLInputElement, "our proxy");
    await press("Enter", {}, $(".wz-else-input")!);
    // Question 2: Something else, nothing typed. Later and "Review answers" lead to the last screen.
    await press("2");
    await act(async () => view.handlers.wizard().show(2));
    expect(text(".wz-count")).toBe("Your answers · 2");
    expect($$(".wz-answer").map((el) => el.textContent?.replace(/\s+/g, " "))).toEqual(["1Weather sourceour proxy changedChange", "2Day or nightno answer yet Change"]);
    expect((button(/^Build with these/) as HTMLButtonElement).disabled).toBe(true);
    await press("Enter");
    expect(view.handlers.onBuild).not.toHaveBeenCalled();
  });

  it("an update of the items that shows the decision gone drops the answers kept for it; a decision still waiting keeps them", async () => {
    const item = { ...planItem(), id: "item_00000000-0000-4000-8000-00000000000a" } as ItemRecord;
    await setup(item).show();
    await press("2");
    await typeIn($(".wz-else-input") as HTMLInputElement, "our proxy");
    expect(approveNote(item, "approve", undefined)).toContain("My answer: our proxy");
    pruneAnswers([item]);
    expect(approveNote(item, "approve", undefined)).toContain("My answer: our proxy");
    pruneAnswers([{ ...item, decision: undefined } as ItemRecord]);
    expect(approveNote(item, "approve", undefined)).toBeUndefined();
  });

  it("Build with these sends only the changed answers as a note that does not say plan again; Enter does the same", async () => {
    const view = setup(planItem());
    await view.show();
    await press("2");
    await typeIn($(".wz-else-input") as HTMLInputElement, "our proxy");
    await press("Enter", {}, $(".wz-else-input")!);
    await click(button(/^Skip/));
    await click(button(/^Build with these/));
    expect(view.handlers.onBuild).toHaveBeenCalledTimes(1);
    const note = view.handlers.onBuild.mock.calls[0]![0] as string;
    expect(note).toContain('- "Weather source": the plan picked "Open-Meteo". My answer: our proxy');
    expect(note).not.toMatch(/plan again/i);
    expect(note).not.toContain("Day or night");
    await press("Enter");
    expect(view.handlers.onBuild).toHaveBeenCalledTimes(2);
  });

  it("with every pick kept, Build with these sends no note, and Send back to Architect is not offered", async () => {
    const view = setup(planItem());
    await view.show();
    await click(button(/^Skip/));
    await click(button(/^Skip/));
    await click(button(/^Build with these/));
    expect(view.handlers.onBuild).toHaveBeenCalledWith(undefined);
    expect((button(/^Send back/) as HTMLButtonElement).disabled).toBe(true);
  });

  it("Send back to Architect sends the answers as a note that asks for a new plan", async () => {
    const view = setup(planItem());
    await view.show();
    await press("2");
    await typeIn($(".wz-else-input") as HTMLInputElement, "our proxy");
    await press("Enter", {}, $(".wz-else-input")!);
    await click(button(/^Skip/));
    await click(button("Send back to Architect"));
    expect(view.handlers.onBuild).not.toHaveBeenCalled();
    expect(view.handlers.onSendBack).toHaveBeenCalledTimes(1);
    expect(view.handlers.onSendBack.mock.calls[0]![0]).toContain('Instead: our proxy');
    expect(view.handlers.onSendBack.mock.calls[0]![0]).toMatch(/^Plan again with these changes/);
  });

  it("Change on the last screen goes back to that question and the next screen is the last one again", async () => {
    await setup(planItem()).show();
    await click(button(/^Skip/));
    await click(button(/^Skip/));
    await click($$(".wz-answer .btn")[0]);
    expect(text(".wz-title")).toBe("Weather source");
    await click(button(/^Review answers/));
    expect(text(".wz-count")).toBe("Your answers · 2");
  });

  it("shows the words an agent wrote as text, never as markup", async () => {
    const hostile: PlanSummary = { ...PLAN, choices: [{ open: "<img src=x onerror=alert(1)>", picked: "<b>bold</b>", means: "<script>alert(1)</script>", unsure: true }] };
    await setup(planItem(hostile), hostile).show();
    expect($(".wizard img, .wizard b, .wizard script")).toBeNull();
    expect(text(".wz-title")).toBe("<img src=x onerror=alert(1)>");
  });

  describe("an agent's question", () => {
    it("lists its suggestions with Something else, has no pick and no Skip, and waits for an answer before Next", async () => {
      await setup(askedItem(["Rotterdam", "Delft"]), "none").show();
      expect(text(".wz-source")).toBe("Architect asks");
      expect($(".wz-fact")).toBeNull();
      expect(button(/^Skip/)).toBeUndefined();
      expect((button(/^Review answers/) as HTMLButtonElement).disabled).toBe(true);
      await press("2");
      expect((button(/^Review answers/) as HTMLButtonElement).disabled).toBe(false);
    });

    it("with no suggestion it is a text box: Enter is Next and Shift+Enter is a new line; the last screen sends the reply", async () => {
      const view = setup(askedItem([]), "none");
      await view.show();
      expect(document.activeElement).toBe($("textarea"));
      await typeIn($("textarea") as HTMLTextAreaElement, "Rotterdam");
      const newLine = new KeyboardEvent("keydown", { key: "Enter", shiftKey: true, bubbles: true, cancelable: true });
      await act(async () => $("textarea")!.dispatchEvent(newLine));
      expect(newLine.defaultPrevented).toBe(false);
      await press("Enter", {}, $("textarea")!);
      expect(text(".wz-count")).toBe("Your answer");
      await click(button(/^Send to Architect/));
      expect(view.handlers.onReply).toHaveBeenCalledWith("Rotterdam");
    });
  });

  it("does nothing while busy", async () => {
    const view = setup(planItem(), PLAN, true);
    await view.show();
    await click(button(/^Skip/));
    await click(button(/^Skip/));
    expect((button(/^Build with these/) as HTMLButtonElement).disabled).toBe(true);
    await press("Enter");
    expect(view.handlers.onBuild).not.toHaveBeenCalled();
  });
});
