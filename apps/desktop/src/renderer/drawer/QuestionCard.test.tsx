// @vitest-environment happy-dom
import type { AttemptSummary, Decision, StepRecord } from "@tokama/core";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NothingChangedWords } from "./NothingChangedWords.js";
import { QuestionCard } from "./QuestionCard.js";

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
const button = (name: string) => $$("button").find((candidate) => candidate.textContent === name) as HTMLButtonElement;
const click = (el: Element | undefined | null) =>
  act(() => {
    (el as HTMLElement).click();
  });
const box = () => $("textarea") as HTMLTextAreaElement;

/** Types into a controlled textarea the way a person does. */
function type(value: string) {
  act(() => {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
    setter.call(box(), value);
    box().dispatchEvent(new Event("input", { bubbles: true }));
  });
}

const decision = (asks: Partial<NonNullable<Decision["asks"]>> = {}): Decision =>
  ({
    id: "decision_aaaaaaaa-0000-4000-8000-000000000001",
    kind: "agent_question",
    stepIndex: 0,
    question: "Builder asks: Which parser?",
    askedAt: 1,
    asks: { questions: [{ title: "Which parser?", type: "pick", options: ["lib", "tools"], picks: [] }], moreQuestions: 0, session: "same", round: 1, ...asks },
    choices: [
      { id: "reply", label: "Send to Builder" },
      { id: "stop", label: "End without answering" },
    ],
  }) as Decision;
const step = { name: "Fix", state: "needs_you", runs: 0, maxAttempts: 3 } as unknown as StepRecord;

function show(over: Partial<Parameters<typeof QuestionCard>[0]> = {}) {
  const onChoose = vi.fn();
  const onRead = vi.fn();
  act(() => root.render(<QuestionCard decision={decision()} step={step} agent="Builder" busy={false} onRead={onRead} onChoose={onChoose} {...over} />));
  return { onChoose, onRead };
}

describe("QuestionCard for an attempt that changed nothing", () => {
  const empty = { id: "decision_aaaaaaaa-0000-4000-8000-000000000002", kind: "nothing_changed", stepIndex: 0, question: "Builder changed nothing.", askedAt: 1, choices: [{ id: "reply", label: "Send to Builder" }, { id: "stop", label: "End without a change" }] } as Decision;
  const attempt = { attempt: 1, result: "no_change", checks: [], said: { source: "headline", headline: "I did not change anything.", points: ["Name a file."], morePoints: 0, bodyBytes: 40 } } as unknown as AttemptSummary;

  function showEmpty() {
    const onChoose = vi.fn();
    act(() =>
      root.render(
        <QuestionCard decision={empty} step={step} agent="Builder" busy={false} onRead={undefined} onChoose={onChoose}>
          <NothingChangedWords attempt={attempt} agent="Builder" />
        </QuestionCard>,
      ),
    );
    return { onChoose };
  }

  it("says nothing changed with the agent's words, and offers a note and End without a change but no Approve", () => {
    showEmpty();
    expect($(".needs-you-question")?.textContent).toContain("Builder changed nothing");
    expect($(".nothing-changed-facts")?.textContent).toBe("Changed: nothing · 0 files · checks not run, there is nothing to check");
    expect($(".said-line")?.textContent).toBe("Builder saysI did not change anything.");
    expect($$(".said-points li").map((li) => li.textContent)).toEqual(["Name a file."]);
    expect($("label")?.textContent).toBe("Your note to Builder");
    expect($(".question-card")?.textContent).toContain("Fix runs again with your note.");
    expect($$("button").map((b) => b.textContent)).toEqual(["Send to Builder", "End without a change"]);
  });

  it("sends the note only when it is not blank, and ends without a change with no note", () => {
    const { onChoose } = showEmpty();
    expect(button("Send to Builder").disabled).toBe(true);
    type("Fix app.txt.");
    click(button("Send to Builder"));
    expect(onChoose).toHaveBeenCalledWith("reply", "Fix app.txt.");
    click(button("End without a change"));
    expect(onChoose).toHaveBeenLastCalledWith("stop");
  });
});

describe("QuestionCard", () => {
  it("shows the title, the question, the suggestions and what Send does", () => {
    show();
    expect($(".needs-you-question")?.textContent).toContain("Builder asks before it goes on");
    expect($(".question-text")?.textContent).toBe("Which parser?");
    expect($$(".question-options button").map((b) => b.textContent)).toEqual(["lib", "tools"]);
    expect($(".question-card")?.textContent).toContain("Fix runs again with your answer, in the same session");
    // No Approve and no Run again: a question is not a result.
    expect($$("button").map((b) => b.textContent)).toEqual(["lib", "tools", "Send to Builder", "End without answering", "Read Builder’s full reply →"]);
  });

  it("a suggestion fills the box and sends nothing; a second one replaces it until you type", () => {
    const { onChoose } = show();
    click(button("lib"));
    expect(box().value).toBe("lib");
    click(button("tools"));
    expect(box().value).toBe("tools");
    expect(onChoose).not.toHaveBeenCalled();
    type("Keep the tests.");
    click(button("lib"));
    expect(box().value).toBe("Keep the tests. lib");
    expect(onChoose).not.toHaveBeenCalled();
  });

  it("Send is disabled while the box is empty, and sends the trimmed reply", () => {
    const { onChoose } = show();
    expect(button("Send to Builder").disabled).toBe(true);
    type("   ");
    expect(button("Send to Builder").disabled).toBe(true);
    type("  Use lib.  ");
    expect(button("Send to Builder").disabled).toBe(false);
    click(button("Send to Builder"));
    expect(onChoose).toHaveBeenCalledWith("reply", "Use lib.");
  });

  it("Ctrl+Enter in the box sends, an empty box does not", () => {
    const { onChoose } = show();
    const press = () => act(() => box().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true, cancelable: true })));
    press();
    expect(onChoose).not.toHaveBeenCalled();
    type("Use lib.");
    press();
    expect(onChoose).toHaveBeenCalledWith("reply", "Use lib.");
  });

  it("End without answering chooses stop with no note, and Read opens the full reply", () => {
    const { onChoose, onRead } = show();
    click(button("End without answering"));
    expect(onChoose).toHaveBeenCalledWith("stop");
    click(button("Read Builder’s full reply →"));
    expect(onRead).toHaveBeenCalledOnce();
  });

  it("from the third question the card says how often the agent asked, above the same two choices", () => {
    show({ decision: decision({ round: 3 }) });
    expect($(".question-count")?.textContent).toContain("Builder has asked 3 times in this step");
    expect(button("Send to Builder")).toBeDefined();
    expect(button("End without answering")).toBeDefined();
    show({ decision: decision({ round: 2 }) });
    expect($(".question-count")).toBeNull();
  });

  it("while an answer is on its way every button is disabled", () => {
    show({ busy: true });
    expect($$("button").filter((b) => (b as HTMLButtonElement).disabled).map((b) => b.textContent)).toEqual(["lib", "tools", "Send to Builder", "End without answering"]);
  });

  it("the compact card on the Needs you page leaves out the title and the question the row already shows", () => {
    show({ compact: true, onRead: undefined });
    expect($(".needs-you-question")).toBeNull();
    expect($(".question-text")).toBeNull();
    expect($$("button").map((b) => b.textContent)).toEqual(["lib", "tools", "Send to Builder", "End without answering"]);
  });

  it("with onAnswer the card leads with Answer 1, and Send is outlined", () => {
    const onAnswer = vi.fn();
    show({ compact: true, onAnswer, context: { title: "Fix the parser", pulseKey: "item_q1 decision_1" } });
    const answer = $(".answer-btn") as HTMLButtonElement;
    expect(answer.textContent).toBe("Answer 1→");
    expect(answer.getAttribute("aria-label")).toBe("Answer 1: Fix the parser");
    expect(button("Send to Builder").className).not.toContain("btn-primary");
    click(answer);
    expect(onAnswer).toHaveBeenCalledOnce();
    show({ compact: true });
    expect($(".answer-btn")).toBeNull();
    expect(button("Send to Builder").className).toContain("btn-primary");
  });

  it("renders engine text as text, never as markup", () => {
    show({ decision: decision({ questions: [{ title: "<img src=x onerror=alert(1)>", type: "pick", options: ["<b>bold</b>"], picks: [] }] }) });
    expect($("img")).toBeNull();
    expect($("b")).toBeNull();
    expect($(".question-text")?.textContent).toBe("<img src=x onerror=alert(1)>");
  });

  it("a new question starts with an empty box", () => {
    show();
    type("Use lib.");
    show({ decision: { ...decision(), id: "decision_aaaaaaaa-0000-4000-8000-000000000002" } as Decision });
    expect(box().value).toBe("");
  });
});
