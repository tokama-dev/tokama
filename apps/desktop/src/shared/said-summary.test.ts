import { describe, expect, it } from "vitest";
import { approvedWithMustLine, checksWithAdded, evidenceChecksLine, findingsView, FOLLOW_UP_LIMIT, followUp, mergeEvidence, pointCount, reviewView, verdictOf } from "./said-summary.js";

const two = { mustFix: [{ where: "src/weather.js:41", what: "the timeout is never cleared" }, { where: "test/weather.test.js", what: "no test for the fallback" }], moreMustFix: 0 };
const none = { mustFix: [], moreMustFix: 0 };

describe("verdictOf", () => {
  it("reads the attempt's result as the verdict, and nothing for a run that gave none", () => {
    expect(verdictOf("passed")).toBe("approve");
    expect(verdictOf("failed")).toBe("changes");
    expect(verdictOf("run_failed")).toBeUndefined();
    expect(verdictOf("stopped")).toBeUndefined();
    expect(verdictOf(undefined)).toBeUndefined();
  });
});

describe("reviewView", () => {
  it("changes with must-fix lines: the count, the rows and the first place", () => {
    expect(reviewView(two, "changes")).toEqual({
      verdict: "changes",
      head: "Changes needed · 2 must-fix",
      tone: "changes",
      rows: two.mustFix,
      more: 0,
      approvedWithMust: false,
      notesOpen: false,
      firstWhere: "src/weather.js:41",
    });
  });

  it("counts the lines the engine only counted", () => {
    expect(reviewView({ mustFix: two.mustFix, moreMustFix: 3 }, "changes")).toMatchObject({ head: "Changes needed · 5 must-fix", more: 3 });
  });

  it("a clean approve says nothing to fix", () => {
    expect(reviewView(none, "approve")).toMatchObject({ head: "Approved · nothing to fix", tone: "approved", rows: [], approvedWithMust: false, notesOpen: false, firstWhere: undefined });
  });

  it("an approve with must-fix lines reads as changes needed, and says the loop went on", () => {
    expect(reviewView(two, "approve")).toMatchObject({ head: "Changes needed · 2 must-fix", tone: "changes", approvedWithMust: true, notesOpen: false });
    expect(approvedWithMustLine("Finish")).toBe("The verdict line said approve, so Finish went on.");
    expect(approvedWithMustLine("Build")).toBe("The verdict line said approve, so Build went on.");
  });

  it("an approve that carries points says how many; must-fix lines and changes ignore them", () => {
    expect(reviewView(none, "approve", 1)).toMatchObject({ head: "Approved · 1 point", tone: "approved" });
    expect(reviewView(none, "approve", 3)).toMatchObject({ head: "Approved · 3 points" });
    expect(reviewView(two, "approve", 3)).toMatchObject({ head: "Changes needed · 2 must-fix" });
    expect(reviewView(none, "changes", 3)).toMatchObject({ head: "Changes needed" });
  });

  it("counts points only under a headline", () => {    expect(pointCount({ source: "headline", points: ["a", "b"], morePoints: 1 })).toBe(3);
    expect(pointCount({ source: "first_lines", points: ["a", "b"], morePoints: 0 })).toBe(0);
    expect(pointCount(undefined)).toBe(0);
  });

  it("changes without must-fix lines: no count, and the notes start open", () => {
    expect(reviewView(none, "changes")).toMatchObject({ head: "Changes needed", tone: "changes", rows: [], notesOpen: true, approvedWithMust: false });
  });

  it("a place is not needed: a row can be a what alone", () => {
    expect(reviewView({ mustFix: [{ what: "the timer leaks" }], moreMustFix: 0 }, "changes")).toMatchObject({ rows: [{ what: "the timer leaks" }], firstWhere: undefined });
  });

  it("is nothing for an old record or an attempt with no verdict, which keep today's drawing", () => {
    expect(reviewView(undefined, "changes")).toBeUndefined();
    expect(reviewView(two, undefined)).toBeUndefined();
  });
});

describe("findingsView", () => {
  const evidence = [{ where: "src/export/query.ts:88", what: "the filter" }, { what: "no test" }];

  it("evidence and a next step", () => {
    expect(findingsView({ evidence, moreEvidence: 0, next: "Remove the filter." })).toEqual({ evidence, more: 0, next: "Remove the filter.", count: 2 });
  });

  it("evidence without a next step has none, and counts the lines past the ones carried", () => {
    expect(findingsView({ evidence, moreEvidence: 4 })).toEqual({ evidence, more: 4, next: undefined, count: 6 });
  });

  it("a next step without evidence still leads", () => {
    expect(findingsView({ evidence: [], moreEvidence: 0, next: "Ask finance." })).toMatchObject({ evidence: [], next: "Ask finance.", count: 0 });
  });

  it("is nothing for an old record or a reply that wrote neither line: today's card", () => {
    expect(findingsView(undefined)).toBeUndefined();
    expect(findingsView({ evidence: [], moreEvidence: 0 })).toBeUndefined();
  });
});

describe("evidenceChecksLine", () => {
  it("counts each kind that occurs, in the order of the marks", () => {
    expect(evidenceChecksLine({ checked: 2, again: 3, earlier: 1, not: 1 })).toBe("2 checked · 3 checked again · 1 from earlier notes · 1 not checked");
    expect(evidenceChecksLine({ checked: 0, again: 0, earlier: 0, not: 1 })).toBe("1 not checked");
  });

  it("says nothing when no line has a mark", () => {
    expect(evidenceChecksLine({ checked: 0, again: 0, earlier: 0, not: 0 })).toBeUndefined();
    expect(evidenceChecksLine(undefined)).toBeUndefined();
  });

  it("the view carries the counts of all lines, also those only counted", () => {
    const view = findingsView({ evidence: [{ what: "a", check: "again" }], moreEvidence: 3, checks: { checked: 0, again: 1, earlier: 0, not: 3 } })!;
    expect(evidenceChecksLine(view.checks)).toBe("1 checked again · 3 not checked");
  });
});

describe("followUp", () => {
  const findings = findingsView({ evidence: [{ where: "a.ts:3", what: "the filter" }, { what: "no test" }], moreEvidence: 0, next: "Remove the filter." });

  it("without findings it is the question, the answer and the points as before", () => {
    expect(followUp("Why?", "Because.", ["one", "two"], undefined)).toBe("Why?\n\nThe answer: Because.\n- one\n- two");
  });

  it("adds the evidence and the next step", () => {
    expect(followUp(" Why?\n", "Because.", [], findings)).toBe("Why?\n\nThe answer: Because.\n\nEvidence:\n- a.ts:3: the filter\n- no test\n\nNext step: Remove the filter.");
  });

  it("keeps how a line was gathered, in its words", () => {
    const marked = findingsView({ evidence: [{ where: "a.ts:3", what: "the filter", check: "again" }, { what: "the logs", check: "not" }, { where: "notes", what: "same error", check: "earlier" }, { where: "b.ts:1", what: "the call", check: "checked" }], moreEvidence: 0 });
    expect(followUp("Why?", "B.", [], marked)).toContain("Evidence:\n- checked again: a.ts:3: the filter\n- not checked: the logs\n- from earlier notes: notes: same error\n- checked: b.ts:1: the call");
  });

  it("keeps the words of a line a follow-up added, and counts its mark with the findings'", () => {
    const view = findingsView({ evidence: [{ where: "a.ts:3", what: "the filter", check: "checked" }], moreEvidence: 0, checks: { checked: 1, again: 0, earlier: 0, not: 0 } });
    const added = [{ where: "log", what: "no errors", check: "again" as const }];
    expect(followUp("Why?", "B.", [], view, [{ question: "And?", answer: "Fine.", newEvidence: added }])).toContain("Evidence:\n- checked: a.ts:3: the filter\n- checked again: log: no errors");
    expect(evidenceChecksLine(checksWithAdded(view?.checks, added))).toBe("1 checked · 1 checked again");
    expect(checksWithAdded(undefined, [{ what: "x" }])).toBeUndefined();
  });

  it("writes a line a follow-up ran again once, with its new mark, and takes the old mark out of the count", () => {
    const view = findingsView({ evidence: [{ where: "a.ts:3", what: "the filter", check: "checked" }, { what: "no test", check: "checked" }], moreEvidence: 0, checks: { checked: 2, again: 0, earlier: 0, not: 0 } })!;
    const again = [{ where: "a.ts:3", what: "the filter", check: "again" as const }];
    const text = followUp("Why?", "B.", [], view, [{ question: "And?", newEvidence: again }]);
    expect(text).toContain("Evidence:\n- checked: no test\n- checked again: a.ts:3: the filter");
    expect(text.match(/a\.ts:3/g)).toHaveLength(1);
    const { added, replaced } = mergeEvidence(view.evidence, again);
    expect(added).toEqual(again);
    expect([...replaced]).toEqual([0]);
    expect(evidenceChecksLine(checksWithAdded(view.checks, added, view.evidence.filter((_, index) => replaced.has(index))))).toBe("1 checked · 1 checked again");
  });

  it("keeps the later of two follow-up lines with the same place and words", () => {
    const first = { where: "log", what: "no errors", check: "checked" as const };
    const second = { ...first, check: "again" as const };
    expect(mergeEvidence([], [first, { what: "other" }, second]).added).toEqual([second, { what: "other" }]);
  });

  it("folds line breaks inside a part into spaces", () => {
    const text = followUp("Why?", "B.", [], findingsView({ evidence: [{ where: "a\nb", what: "c\n\nd" }], moreEvidence: 0, next: "x\ny" }));
    expect(text).toContain("- a b: c d");
    expect(text).toContain("Next step: x y");
  });

  it("over the limit the last evidence rows go first, then the next step, then the end of the text", () => {
    const rows = Array.from({ length: 5 }, (_, i) => ({ where: `f${i}.ts`, what: "w".repeat(150) }));
    const big = findingsView({ evidence: rows, moreEvidence: 0, next: "Do it." });
    const text = followUp("q".repeat(FOLLOW_UP_LIMIT - 480), "A.", [], big);
    expect(text.length).toBeLessThanOrEqual(FOLLOW_UP_LIMIT);
    // The next step stays while there is any room for it; the last rows are the ones that go.
    expect(text).toContain("Next step: Do it.");
    expect(text).toContain("f0.ts");
    expect(text).not.toContain("f4.ts");
    // No room for any row: the next step is still there.
    const tight = followUp("q".repeat(FOLLOW_UP_LIMIT - 80), "A.", [], big);
    expect(tight).not.toContain("Evidence");
    expect(tight).toContain("Next step: Do it.");
    // Not even for that: the end of the text goes.
    const huge = followUp("q".repeat(FOLLOW_UP_LIMIT + 50), "A.", [], big);
    expect(huge).toHaveLength(FOLLOW_UP_LIMIT);
    expect(huge).not.toContain("Next step");
  });

  it("does not cut an emoji in two", () => {
    const text = followUp(`${"q".repeat(FOLLOW_UP_LIMIT - 1)}😀`, "A.", [], undefined);
    expect(text.length).toBeLessThanOrEqual(FOLLOW_UP_LIMIT);
    expect(text.endsWith("q")).toBe(true);
  });
});
