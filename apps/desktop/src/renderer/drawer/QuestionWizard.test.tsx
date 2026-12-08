// @vitest-environment happy-dom
import type { ItemRecord, PlanSummary } from "@tokama/core";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QuestionWizard } from "./QuestionWizard.js";
import { leftOutQuestions, questionKey } from "./answer-view.js";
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
type AskedQuestion = { title: string; type: "pick" | "multi" | "text"; options: string[]; picks: number[]; why?: string; unread?: true };
const askedWith = (questions: AskedQuestion[]) =>
  ({
    state: "needs_you",
    decision: { id: "decision_00000000-0000-4000-8000-000000000002", kind: "agent_question", stepIndex: 0, question: "q", choices: [], asks: { questions, moreQuestions: 0, session: "same", round: 1 } },
    steps: [{ name: "Plan" }],
  }) as unknown as ItemRecord;
const askedItem = (options: string[]) => askedWith([{ title: "Where is the display?", type: options.length === 0 ? "text" : "pick", options, picks: [] }]);
/** A plan approval that carries the agent's own questions next to the Unsure choices; `diff` makes it a Builder's doubts at a change to review. */
const BARE: PlanSummary = { ...PLAN, choices: [] };
const planWith = (questions: AskedQuestion[], diff = false, plan: PlanSummary = BARE) => {
  const item = planItem(plan);
  (item.steps[0]!.attempts![0]!.said as unknown as { asks: unknown }).asks = { questions, moreQuestions: 0 };
  if (diff) (item.decision as unknown as { hasDiff: boolean }).hasDiff = true;
  return item;
};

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
    return <QuestionWizard wizard={{ ...wizard, later: () => { handlers.later(); wizard.later(); } }} questions={questions} agent="Architect" then={{ step: "Build", agent: "Builder" }} plan={plan} mode={item.decision!.kind === "agent_question" ? "reply" : item.decision!.hasDiff === true ? "doubts" : "plan"} busy={busy} leftOut={leftOutQuestions(item)} onBuild={handlers.onBuild} onSendBack={handlers.onSendBack} onReply={handlers.onReply} />;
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

  it.each([
    ["a plan approval", false],
    ["a commit approval", true],
  ])("the last screen of %s with seven ASK lines says one question was left out", async (_name, diff) => {
    const six = Array.from({ length: 6 }, (_, at) => ({ title: `Question ${at + 1}?`, type: "pick" as const, options: ["yes", "no"], picks: [0] }));
    const item = planWith(six, diff);
    (item.steps[0]!.attempts![0]!.said as unknown as { asks: { moreQuestions: number } }).asks.moreQuestions = 1;
    await setup(item).show();
    for (let at = 0; at < 6; at++) await click(button(/^Skip/));
    expect(text(".wz-count")).toBe("Your answers · 6");
    expect(text(".muted")).toBe("1 more question was left out");
  });

  it("the last screen says nothing about left-out questions when none were left out", async () => {
    await setup(planWith([{ title: "Which?", type: "pick", options: ["yes"], picks: [0] }])).show();
    await click(button(/^Skip/));
    expect($(".muted")).toBeNull();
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
    it("lists its suggestions with Something else, has no pick, and waits for an answer before Next; Skip leaves it to the agent", async () => {
      await setup(askedItem(["Rotterdam", "Delft"]), "none").show();
      expect(text(".wz-source")).toBe("Architect asks");
      expect($(".wz-fact")).toBeNull();
      expect(button(/^Skip/).textContent).toBe("Skip · Architect decides");
      expect((button(/^Review answers/) as HTMLButtonElement).disabled).toBe(true);
      await press("2");
      expect((button(/^Review answers/) as HTMLButtonElement).disabled).toBe(false);
    });

    it("sends every question with its answer, a skipped one as \"you decide\", in one reply", async () => {
      const view = setup(
        askedWith([
          { title: "Where is the display?", type: "pick", options: ["Rotterdam", "Delft"], picks: [0] },
          { title: "Keep the weather for an hour?", type: "text", options: [], picks: [], unread: true },
        ]),
        "none",
      );
      await view.show();
      await click(button(/^Skip/));
      await click(button(/^Skip/));
      expect(text(".wz-count")).toBe("Your answers · 2");
      await click(button(/^Send to Architect/));
      expect(view.handlers.onReply).toHaveBeenCalledWith(
        ['My answers to your questions. Go on with them:', '- "Where is the display?": keep your pick', '- "Keep the weather for an hour?": no pick was suggested. My answer: you decide'].join("\n"),
      );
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
      expect(view.handlers.onReply).toHaveBeenCalledWith('My answers to your questions. Go on with them:\n- "Where is the display?": no pick was suggested. My answer: Rotterdam');
    });
  });

  describe("the answer types of the agent's own questions", () => {
    const YESNO: AskedQuestion = { title: "Use the real sunrise?", type: "pick", options: ["Yes", "No"], picks: [1], why: "Winter mornings." };
    const MULTI: AskedQuestion = { title: "What should the sky show?", type: "multi", options: ["Sun", "Clouds", "Rain", "Snow"], picks: [0, 1, 2] };
    const TEXT: AskedQuestion = { title: "Where is the display?", type: "text", options: ["Rotterdam"], picks: [0] };
    const UNREAD: AskedQuestion = { title: "Keep the weather for an hour, maybe?", type: "text", options: [], picks: [], unread: true };

    it("pick with exactly two options is two buttons, with Something else below and the agent's pick selected", async () => {
      await setup(planWith([YESNO]), BARE).show();
      expect($(".wz-two")?.querySelectorAll('[role="radio"]')).toHaveLength(2);
      expect($$('[role="radio"]').map((el) => [el.textContent, el.getAttribute("aria-checked")])).toEqual([
        ["1Yes", "false"],
        ["2NoArchitect's pick", "true"],
        ["3Something else:", "false"],
      ]);
      await press("1");
      expect($$('[role="radio"]')[0]!.getAttribute("aria-checked")).toBe("true");
    });

    it("pick several: numbers switch lines on and off from the agent's picks, and Something else adds words", async () => {
      await setup(planWith([MULTI]), BARE).show();
      expect($$('[role="checkbox"]').map((el) => el.getAttribute("aria-checked"))).toEqual(["true", "true", "true", "false", "false"]);
      expect(text(".wz-fact strong")).toBe("Sun, Clouds, Rain");
      await press("3");
      await press("4");
      expect($$('[role="checkbox"]').map((el) => el.getAttribute("aria-checked"))).toEqual(["true", "true", "false", "true", "false"]);
      await press("5");
      expect(document.activeElement).toBe($(".wz-else-input"));
      await typeIn($(".wz-else-input") as HTMLInputElement, "Wind");
      await click(button(/^Review answers/));
      expect(text(".wz-answer-text strong")).toBe("Sun, Clouds, Snow, Wind");
      expect(text(".wz-answer-text .wz-tag")).toBe("changed");
    });

    it("free text with a suggestion keeps it on Skip and says so; typing changes the answer", async () => {
      await setup(planWith([TEXT]), BARE).show();
      expect(($("textarea") as HTMLTextAreaElement).placeholder).toBe("Type your answer, or skip to keep Rotterdam");
      await typeIn($("textarea") as HTMLTextAreaElement, "Delft");
      await click(button(/^Review answers/));
      expect(text(".wz-answer-text strong")).toBe("Delft");
    });

    it("a line Tokama could not read is free text with the raw line as its title, and Skip leaves it to the agent", async () => {
      await setup(planWith([UNREAD]), BARE).show();
      expect(text(".wz-title")).toBe("Keep the weather for an hour, maybe?");
      expect($(".wz-fact")).toBeNull();
      expect(button(/^Skip/).textContent).toBe("Skip · Architect decides");
      await click(button(/^Skip/));
      expect(text(".wz-answer-text strong")).toBe("Architect decides");
    });

    it("renders the agent's words as text, never as markup", async () => {
      await setup(planWith([{ title: "<img src=x onerror=alert(1)>", type: "pick", options: ["<b>x</b>", "<i>y</i>"], picks: [], why: "<script>alert(1)</script>" }]), BARE).show();
      expect($("img")).toBeNull();
      expect($("b, i, script")).toBeNull();
      expect(text(".wz-title")).toBe("<img src=x onerror=alert(1)>");
    });

    it("a risk sits on the option it belongs to, and on the last screen while the pick is kept", async () => {
      const linked = { ...PLAN, riskLinks: [{ risk: 0, choice: 0 }] };
      await setup(planItem(linked), linked).show();
      expect($$(".wz-option")[0]!.querySelector(".wz-risk")?.textContent).toBe("!Each visitor's browser sends its IP address to Open-Meteo.");
      await click(button(/^Skip/));
      await click(button(/^Skip/));
      expect($$(".wz-answer .wz-risk")).toHaveLength(1);
      // The box holds the kept risk and the plan's own.
      expect($$(".risks-box li").map((el) => el.textContent)).toEqual(["!Each visitor's browser sends its IP address to Open-Meteo.", "!A free service with no uptime promise."]);
      await click($$(".wz-answer button")[0]!);
      await click($$('[role="radio"]')[1]!);
      await typeIn($(".wz-else-input") as HTMLInputElement, "our proxy");
      await click(button(/^Review answers/));
      // Tokama cannot know that the typed answer removes the risk: it stays, with words that say it was written for the replaced pick.
      expect($$(".risks-box li").map((el) => el.textContent)).toEqual(["!Each visitor's browser sends its IP address to Open-Meteo.", "!A free service with no uptime promise."]);
      expect($(".wz-answer .wz-risk")?.textContent).toContain("Written for Architect's pick, which you changed:");
    });

    it("a Builder's doubts: with no changed answer the button commits; with one it sends the change to the Builder", async () => {
      const view = setup(planWith([YESNO], true), "none");
      await view.show();
      expect(text(".wz-source")).toBe("Architect asks");
      await click(button(/^Skip/));
      expect(button(/^Commit as it is/)).toBeDefined();
      // A commit never says "no risk listed": the flags are here and Later brings back the bar with the diff.
      expect($(".risks-box")).toBeNull();
      expect(text(".wz-hint")).toBe("Later brings back the bar with the diff and the checks.");
      await click(button(/^Commit as it is/));
      expect(view.handlers.onBuild).toHaveBeenCalledWith(undefined);
      await click(button("Back"));
      await press("1");
      await click(button(/^Review answers/));
      await click(button(/^Send 1 change to Architect/));
      expect(view.handlers.onSendBack).toHaveBeenCalledWith('My answers to your questions about this change. Change the work to match them:\n- "Use the real sunrise?": you suggested "No". My answer: "Yes"');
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
