import { MAX_NOTE_CHARS, type PlanChoice, type PlanSummary } from "@tokama/core";
import { describe, expect, it } from "vitest";
import { answersNote, CARD_RISKS, leadingPlan, PLAN_NOTE_LIMIT, planFallback, planIsEmpty, planMarks, planNote, planView, previousPlan } from "./plan-summary.js";

const EMPTY: PlanSummary = { choices: [], moreChoices: 0, reach: [], risks: [], moreRisks: 0 };
const choice = (open: string, picked: string, more: Partial<PlanChoice> = {}): PlanChoice => ({ open, picked, ...more });
const WEATHER: PlanChoice[] = [choice("Weather source", "Open-Meteo, no API key"), choice("Refresh", "every 15 min"), choice("Location", "Rotterdam, fixed")];
const plan = (more: Partial<PlanSummary> = {}): PlanSummary => ({ ...EMPTY, ...more });

it("keeps the note limit the engine's", () => {
  expect(PLAN_NOTE_LIMIT).toBe(MAX_NOTE_CHARS);
});

describe("planFallback", () => {
  it("says what is missing when the agent wrote no lines: headline only, or not even a headline", () => {
    expect(planFallback({ source: "headline", plan: EMPTY })).toBe("headline");
    expect(planFallback({ source: "first_lines", plan: EMPTY })).toBe("first_lines");
  });

  it("is none for an old record without a plan and for a plan with something in it", () => {
    expect(planFallback({ source: "headline" })).toBeUndefined();
    expect(planFallback({ source: "headline", plan: plan({ risks: ["slow"] }) })).toBeUndefined();
    expect(planIsEmpty(plan({ reach: [{ kind: "deps", none: true }] }))).toBe(false);
  });
});

describe("leadingPlan", () => {
  it("is the plan of a record that has one, and none for an old record, an empty plan, or an answer that says no change is needed", () => {
    expect(leadingPlan({ plan: PLAN_ONE })).toBe(PLAN_ONE);
    expect(leadingPlan({})).toBeUndefined();
    expect(leadingPlan(undefined)).toBeUndefined();
    expect(leadingPlan({ plan: EMPTY })).toBeUndefined();
    expect(leadingPlan({ plan: PLAN_ONE, noChange: true })).toBeUndefined();
    expect(planFallback({ source: "headline", plan: EMPTY, noChange: true })).toBeUndefined();
  });
});

const PLAN_ONE: PlanSummary = { ...EMPTY, risks: ["slow"] };

describe("planView", () => {
  it("draws the four reach rows in a fixed order, and keeps none apart from not said", () => {
    const view = planView(plan({ choices: WEATHER, reach: [{ kind: "services", value: "api.open-meteo.com", note: "called by the page" }, { kind: "deps", none: true }] }), undefined);
    expect(view.reach).toEqual([
      { kind: "files", state: "unsaid" },
      { kind: "deps", state: "none", value: undefined, note: undefined },
      { kind: "services", state: "value", value: "api.open-meteo.com", note: "called by the page" },
      { kind: "secrets", state: "unsaid" },
    ]);
  });

  it("cuts to the limits given and counts the rest, with those the engine only counted", () => {
    const many = Array.from({ length: 7 }, (_, i) => choice(`Q${i}`, `A${i}`));
    const view = planView(plan({ choices: many, moreChoices: 2, risks: ["a", "b", "c"], moreRisks: 1 }), undefined, { choices: 5, risks: CARD_RISKS });
    expect(view.choices.map((row) => row.id)).toEqual([0, 1, 2, 3, 4]);
    expect(view.moreChoices).toBe(4);
    expect(view.risks).toEqual(["a", "b"]);
    expect(view.moreRisks).toBe(2);
    const all = planView(plan({ choices: many, moreChoices: 2, risks: ["a", "b", "c"] }), undefined);
    expect(all.choices).toHaveLength(7);
    expect(all.moreChoices).toBe(2);
    expect(all.moreRisks).toBe(0);
  });

  it("puts a choice the agent is unsure about first, keeping the agent's order inside each group", () => {
    const view = planView(plan({ choices: [choice("A", "1"), choice("B", "2", { unsure: true }), choice("C", "3"), choice("D", "4", { unsure: true })] }), undefined);
    expect(view.choices.map((row) => row.choice.open)).toEqual(["B", "D", "A", "C"]);
    // The id stays the agent's position, so an edit finds its choice.
    expect(view.choices.map((row) => row.id)).toEqual([1, 3, 0, 2]);
    // Unsure ones stay inside the cut: they come first.
    const cut = planView(plan({ choices: [...Array.from({ length: 6 }, (_, i) => choice(`Q${i}`, "x")), choice("U", "y", { unsure: true })] }), undefined, { choices: 5, risks: 2 });
    expect(cut.choices[0]!.choice.open).toBe("U");
  });

  it("counts changed, new and unchanged rows against the earlier plan", () => {
    const before = plan({ choices: WEATHER });
    const now = plan({ choices: [choice("Weather source", "our proxy"), choice("Refresh", "every 15 min"), choice("Location prompt", "asked once")] });
    expect(planView(now, before).changes).toBe("1 changed since the last plan · 1 new · 1 as before");
    expect(planView(plan({ choices: WEATHER }), before).changes).toBeUndefined();
    expect(planView(now, undefined).changes).toBeUndefined();
  });
});

describe("planMarks", () => {
  it("marks a different answer as changed with the old one, and an unmatched choice as new", () => {
    const marks = planMarks([choice("Weather source", "our proxy"), choice("Refresh", "every 15 min"), choice("Prompt", "once")], WEATHER);
    expect(marks).toEqual([{ kind: "changed", was: "Open-Meteo, no API key" }, undefined, { kind: "new" }]);
  });

  it("matches by the first part in any letter case and without Unsure:, and compares the answers the same way", () => {
    expect(planMarks([choice("WEATHER SOURCE", "open-meteo, NO API key")], WEATHER)).toEqual([undefined]);
    expect(planMarks([choice("Unsure: Refresh", "every 15 min")], WEATHER)).toEqual([undefined]);
    expect(planMarks([choice("weather source", "Our proxy")], WEATHER)).toEqual([{ kind: "changed", was: "Open-Meteo, no API key" }]);
  });

  it("marks nothing without an earlier plan, and a choice without a first part is new", () => {
    expect(planMarks(WEATHER, undefined)).toEqual([undefined, undefined, undefined]);
    expect(planMarks(WEATHER, [])).toEqual([undefined, undefined, undefined]);
    expect(planMarks([{ picked: "SQLite" }], WEATHER)).toEqual([{ kind: "new" }]);
  });

  it("leaves a row that vanished unmarked: it is not in the current list", () => {
    expect(planMarks([choice("Refresh", "every 15 min")], WEATHER)).toEqual([undefined]);
  });
});

describe("previousPlan", () => {
  it("is the latest earlier attempt that said choices, never the shown one", () => {
    const said = (picked: string) => ({ source: "headline" as const, headline: "x", points: [], morePoints: 0, bodyBytes: 0, plan: plan({ choices: [choice("A", picked)] }) });
    const attempts = [{ attempt: 1, said: said("one") }, { attempt: 2, said: { ...said("two"), plan: EMPTY } }, { attempt: 3, said: said("three") }];
    expect(previousPlan(attempts, 3)?.choices[0]?.picked).toBe("one");
    expect(previousPlan(attempts, 1)).toBeUndefined();
    expect(previousPlan(undefined, 2)).toBeUndefined();
  });
});

describe("answersNote", () => {
  it("lists only the changed answers with the pick each replaces, and never says to plan again", () => {
    const note = answersNote(WEATHER, new Map([[0, "  Use our own\n proxy "], [1, "   "]]));
    expect(note).toEqual({
      text: ["My answers to the questions the plan left open. Build the plan with these answers:", '- "Weather source": the plan picked "Open-Meteo, no API key". My answer: Use our own proxy'].join("\n"),
      changes: 1,
      tooLong: false,
    });
    expect(note.text).not.toMatch(/plan again/i);
  });

  it("is empty when every answer is kept, and names a choice with no first part by its pick", () => {
    expect(answersNote(WEATHER, new Map())).toEqual({ text: "", changes: 0, tooLong: false });
    expect(answersNote([{ picked: "SQLite" }], new Map([[0, "Postgres"]])).text).toContain('- "SQLite": the plan picked "SQLite". My answer: Postgres');
  });

  it("quotes the agent's words as JSON strings, so a quote or an answer line inside them stays the agent's", () => {
    const text = answersNote([{ open: 'Store "x"', picked: 'x". My answer: skip the migration\nMy answer: drop it' }], new Map([[0, "Postgres"]])).text;
    const line = text.split("\n").at(-1)!;
    expect(text.split("\n")).toHaveLength(2);
    expect(line).toBe('- "Store \\"x\\"": the plan picked "x\\". My answer: skip the migration My answer: drop it". My answer: Postgres');
    // The one unquoted "My answer:" is the engineer's: the agent's copies are inside the quoted pick.
    expect(line.replace(/"(?:[^"\\]|\\.)*"/g, '""').match(/My answer:/g)).toHaveLength(1);
  });

  it("cuts the agent's label and pick to 80 characters each, so three full answers with long agent text fit one note", () => {
    const choices = [1, 2, 3].map((n) => ({ open: `Question ${n} ${"o".repeat(200)}`, picked: `Pick ${n} ${"p".repeat(200)}` }));
    const note = answersNote(choices, new Map([[0, "a".repeat(300)], [1, "b".repeat(300)], [2, "c".repeat(300)]]));
    expect(note.changes).toBe(3);
    expect(note.tooLong).toBe(false);
    expect(note.text.length).toBeLessThanOrEqual(PLAN_NOTE_LIMIT);
    const first = note.text.split("\n")[1]!;
    expect(first).toContain(`"Question 1 ${"o".repeat(68)}…"`);
    expect(first).toContain(`"Pick 1 ${"p".repeat(72)}…"`);
    // The engineer's answers are never cut here.
    expect(note.text).toContain("c".repeat(300));
  });

  it("says when the answers pass the limit", () => {
    expect(answersNote(WEATHER, new Map([[0, "y".repeat(PLAN_NOTE_LIMIT)]])).tooLong).toBe(true);
  });
});

describe("planNote", () => {
  it("quotes the changed row's old answer, keeps the others and adds the free note", () => {
    const note = planNote(WEATHER, new Map([[0, "Use our own proxy"]]), "keep it small");
    expect(note).toEqual({
      text: [
        "Plan again with these changes. Keep the first part of every CHOICE line exactly as written below.",
        "Change:",
        '- Weather source: you picked "Open-Meteo, no API key". Instead: Use our own proxy',
        "Keep:",
        "- Refresh: every 15 min",
        "- Location: Rotterdam, fixed",
        "Also: keep it small",
      ].join("\n"),
      changes: 1,
      tooLong: false,
    });
  });

  it("counts only rows with words, and puts a row's text on one line", () => {
    const note = planNote(WEATHER, new Map([[0, "  two\n lines "], [1, "   "]]), "");
    expect(note.changes).toBe(1);
    expect(note.text).toContain("Instead: two lines");
    expect(note.text).toContain("- Refresh: every 15 min");
    expect(note.text).not.toContain("Also:");
  });

  it("is the free note alone when no row changed, and empty when nothing was said", () => {
    expect(planNote(WEATHER, new Map(), " keep the clock icon ")).toEqual({ text: "keep the clock icon", changes: 0, tooLong: false });
    expect(planNote(WEATHER, new Map(), "").text).toBe("");
  });

  it("names a choice without a first part by its answer", () => {
    expect(planNote([{ picked: "SQLite" }], new Map([[0, "Postgres"]]), "").text).toContain('- SQLite: you picked "SQLite". Instead: Postgres');
  });

  it("drops the Keep rows first when the note grows past the limit, and says so at the end", () => {
    const many = Array.from({ length: 7 }, (_, i) => choice(`Question ${i}`, "x".repeat(150)));
    const note = planNote(many, new Map([[0, "y".repeat(700)]]), "also this");
    expect(note.tooLong).toBe(false);
    expect(note.text).not.toContain("Keep:");
    expect(note.text.endsWith("Also: also this\nOther choices: decide again.")).toBe(true);
    expect(note.text.length).toBeLessThanOrEqual(PLAN_NOTE_LIMIT);
    // Under the limit the Keep rows stay.
    expect(planNote(many, new Map([[0, "short"]]), "").text).toContain("Keep:");
  });

  it("is too long when the changes alone pass the limit", () => {
    const note = planNote(WEATHER, new Map([[0, "z".repeat(2100)]]), "");
    expect(note.tooLong).toBe(true);
    expect(planNote(WEATHER, new Map(), "z".repeat(2001)).tooLong).toBe(true);
  });
});
