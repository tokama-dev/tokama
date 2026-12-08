import type { ItemRecord } from "@tokama/core";
import { describe, expect, it } from "vitest";
import { type Answer, answerText, answeredCount, changedChoices, defaultAnswer, firstOpen, isChange, wizardQuestions } from "./wizard.js";

const said = (choices: unknown[]) => ({ source: "headline", headline: "Plan.", points: [], morePoints: 0, bodyBytes: 1, plan: { choices, moreChoices: 0, reach: [], risks: ["A risk."], moreRisks: 0 } });
const planItem = (choices: unknown[], over: Record<string, unknown> = {}) =>
  ({
    state: "needs_you",
    decision: { id: "decision_00000000-0000-4000-8000-000000000001", kind: "plan_approval", stepIndex: 0, question: "Build it this way?", choices: [{ id: "approve", label: "Approve" }], ...over },
    steps: [{ name: "Plan", attempts: [{ attempt: 1, said: said(choices) }] }],
  }) as unknown as ItemRecord;

const CHOICES = [
  { open: "Day or night", picked: "the local clock" },
  { open: "Weather source", picked: "Open-Meteo", means: "the page calls it itself", unsure: true },
  { picked: "SQLite", unsure: true },
];

describe("wizardQuestions", () => {
  it("lists the Unsure choices of a waiting plan, by their place in what the agent wrote, with the pick as the only option", () => {
    expect(wizardQuestions(planItem(CHOICES), "Architect")).toEqual([
      { key: "choice 1", choiceId: 1, source: "unsure", title: "Weather source", pick: "Open-Meteo", why: "the page calls it itself", options: ["Open-Meteo"] },
      { key: "choice 2", choiceId: 2, source: "unsure", title: "SQLite", pick: "SQLite", options: ["SQLite"] },
    ]);
  });

  it("is the question an agent asks, with its suggestions and no pick", () => {
    const asked = { state: "needs_you", decision: { id: "decision_00000000-0000-4000-8000-000000000002", kind: "agent_question", stepIndex: 0, question: "q", choices: [], asks: { question: "Where is the display?", options: ["Rotterdam", "Delft"], moreOptions: 0, session: "same", round: 1 } }, steps: [{ name: "Plan" }] } as unknown as ItemRecord;
    expect(wizardQuestions(asked, "Architect")).toEqual([{ key: "ask", source: "asks", title: "Where is the display?", options: ["Rotterdam", "Delft"] }]);
  });

  it("has none when nothing waits, when the plan is a change to review or proposes no change, or when no choice is Unsure", () => {
    expect(wizardQuestions({ ...planItem(CHOICES), state: "running" }, "Architect")).toEqual([]);
    expect(wizardQuestions(planItem(CHOICES, { hasDiff: true }), "Architect")).toEqual([]);
    expect(wizardQuestions(planItem(CHOICES, { proposes: "no_change" }), "Architect")).toEqual([]);
    expect(wizardQuestions(planItem([CHOICES[0]]), "Architect")).toEqual([]);
  });
});

describe("answers", () => {
  const [weather, sqlite] = wizardQuestions(planItem(CHOICES), "Architect");
  const other = (text: string): Answer => ({ kind: "other", text });

  it("a question with a pick starts on the pick; one without has no answer", () => {
    expect(defaultAnswer(weather!)).toEqual({ kind: "option", index: 0 });
    expect(defaultAnswer({ key: "ask", source: "asks", title: "q", options: ["a"] })).toBeUndefined();
  });

  it("an answer is its option or your trimmed words; empty words are no answer", () => {
    expect(answerText(weather!, { kind: "option", index: 0 })).toBe("Open-Meteo");
    expect(answerText(weather!, other("  our proxy "))).toBe("our proxy");
    expect(answerText(weather!, other("   "))).toBeUndefined();
    expect(answerText(weather!, undefined)).toBeUndefined();
  });

  it("only words of your own change the plan; keeping the pick does not", () => {
    expect(isChange(weather!, { kind: "option", index: 0 })).toBe(false);
    expect(isChange(weather!, other(""))).toBe(false);
    expect(isChange(weather!, other("our proxy"))).toBe(true);
  });

  it("counts the answers given, finds the first question without one, and maps changes by choice", () => {
    const answers = new Map<string, Answer>([[weather!.key, other("our proxy")]]);
    expect(answeredCount([weather!, sqlite!], answers)).toBe(1);
    expect(firstOpen([weather!, sqlite!], answers)).toBe(1);
    expect(firstOpen([weather!, sqlite!], new Map([...answers, [sqlite!.key, { kind: "option", index: 0 }]]))).toBe(2);
    expect(changedChoices([weather!, sqlite!], answers)).toEqual(new Map([[1, "our proxy"]]));
  });
});
