import { describe, expect, it } from "vitest";
import { SaidSchema } from "../../kernel/schemas/index.js";
import { ASK_RULE, BUILDER_POINTS_RULE, EVIDENCE_MARKS, EVIDENCE_MARKS_RULE, extraLabelOf, FINDINGS_RULE, findingsCoverage, HEADLINE_RULE, labelOf, MUST_RULE, NO_CHANGE_RULE, NOTES_RULE, PLAN_NOTES_RULE, PLAN_RULE, planCoverage, readMinutesOf, REVIEWER_HEADLINE_RULE, REVIEWER_NOTES_RULE, saidOf, unmarkedEvidence, WHOLE_RULE } from "./headline.js";
import * as RULES from "./testing/rules-text.js";
import { parseHeadline } from "./summary.js";
import { VERDICT_RULE } from "./verdict.js";

const words = (count: number) => Array.from({ length: count }, (_, i) => `w${i}`).join(" ");
const none = { approvesText: false, lastOfDocument: false };

// The literal texts the agents are told. They are pinned here, not read from the constants, so a
// change to what every agent step is asked fails a test.
describe("the rules as written", () => {
  it.each([
    ["HEADLINE_RULE", HEADLINE_RULE, RULES.HEADLINE],
    ["WHOLE_RULE", WHOLE_RULE, RULES.WHOLE],
    ["NO_CHANGE_RULE", NO_CHANGE_RULE, RULES.NO_CHANGE],
    ["ASK_RULE", ASK_RULE, RULES.ASK],
    ["PLAN_RULE", PLAN_RULE, RULES.PLAN],
    ["REVIEWER_HEADLINE_RULE", REVIEWER_HEADLINE_RULE, RULES.REVIEWER_HEADLINE],
    ["VERDICT_RULE", VERDICT_RULE, RULES.VERDICT],
    ["MUST_RULE", MUST_RULE, RULES.MUST],
    ["NOTES_RULE", NOTES_RULE, RULES.NOTES],
    ["PLAN_NOTES_RULE", PLAN_NOTES_RULE, RULES.PLAN_NOTES],
    ["REVIEWER_NOTES_RULE", REVIEWER_NOTES_RULE, RULES.REVIEWER_NOTES],
    ["BUILDER_POINTS_RULE", BUILDER_POINTS_RULE, RULES.BUILDER_POINTS],
    ["FINDINGS_RULE", FINDINGS_RULE, RULES.FINDINGS],
    ["EVIDENCE_MARKS_RULE", EVIDENCE_MARKS_RULE, RULES.EVIDENCE_MARKS],
  ])("%s", (_name, rule, literal) => {
    expect(rule).toBe(literal);
  });
});

describe("HEADLINE_RULE", () => {
  it("asks for the block with the caps of the schema", () => {
    expect(HEADLINE_RULE).toContain("HEADLINE: <one line, at most 140 characters");
    expect(HEADLINE_RULE).toContain("up to 3 such lines, each at most 160 characters");
    expect(HEADLINE_RULE).toContain("READ: yes");
  });
});

describe("WHOLE_RULE and saidOf: the SINCE line", () => {
  const reply = "Text.\nHEADLINE: Adds the export route.\nSINCE: Fixed the date range.";
  const asked = { ...none, sinceAsked: true };

  it("keeps the points and the read flag of HEADLINE_RULE and asks for the whole change and the SINCE line", () => {
    expect(WHOLE_RULE).toContain("what the whole change does now");
    expect(WHOLE_RULE).toContain("SINCE: <one line, at most 160 characters");
    expect(WHOLE_RULE).toContain("POINT: <optional; up to 3");
    expect(WHOLE_RULE).toContain("READ: yes");
    expect(HEADLINE_RULE).not.toContain("SINCE");
  });

  it("records the line only when the attempt was asked for it", () => {
    expect(saidOf(parseHeadline(reply, false, "whole"), asked)).toMatchObject({ headline: "Adds the export route.", since: "Fixed the date range." });
    expect(saidOf(parseHeadline(reply, false, "whole"), none)).not.toHaveProperty("since");
    expect(saidOf(parseHeadline("Text.\nHEADLINE: Adds the export route."), asked)).not.toHaveProperty("since");
  });

  it("reads the label only for a step that edits, and cuts the line to 160 characters", () => {
    expect(saidOf(parseHeadline(reply), asked)).not.toHaveProperty("since");
    const long = saidOf(parseHeadline(`HEADLINE: A.\nSINCE: ${"x".repeat(300)}`, false, "whole"), asked);
    expect(long?.since).toHaveLength(160);
    expect(SaidSchema.safeParse(long).success).toBe(true);
  });

  it("stays prose when a SINCE line is not in the block", () => {
    const prose = "Since: the cache was cold, so I warmed it.\n\nMore text.\n\nHEADLINE: Warmed the cache.";
    expect(saidOf(parseHeadline(prose, false, "whole"), asked)).not.toHaveProperty("since");
  });
});

describe("NO_CHANGE_RULE", () => {
  it("asks for one line, only for an answer that changes nothing", () => {
    expect(NO_CHANGE_RULE).toContain("NO_CHANGE: yes");
    expect(NO_CHANGE_RULE).toContain("changed no files");
    expect(HEADLINE_RULE).not.toContain("NO_CHANGE");
  });
});

describe("saidOf: no change needed", () => {
  const reply = "The answer.\nHEADLINE: Half a day.\nNO_CHANGE: yes";
  it("records the line only when it was asked for", () => {
    expect(saidOf(parseHeadline(reply), { ...none, noChangeOffered: true })).toMatchObject({ headline: "Half a day.", noChange: true });
    expect(saidOf(parseHeadline(reply), none)).not.toHaveProperty("noChange");
    expect(saidOf(parseHeadline("Text.\nHEADLINE: Half a day."), { ...none, noChangeOffered: true })).not.toHaveProperty("noChange");
    expect(SaidSchema.safeParse(saidOf(parseHeadline(reply), { ...none, noChangeOffered: true })).success).toBe(true);
  });
});

describe("PLAN_RULE", () => {
  it("asks for the plan lines with the caps of the schema, and no Markdown", () => {
    expect(PLAN_RULE).toContain("CHOICE: <what was open> | <what you picked> | <what that means, optional>");
    expect(PLAN_RULE).toContain("up to 7 lines");
    expect(PLAN_RULE).toContain('start the second part with "Unsure: "');
    for (const kind of ["files", "deps", "services", "secrets"]) expect(PLAN_RULE).toContain(`REACH: ${kind} |`);
    expect(PLAN_RULE).toContain("up to 3 such lines");
    expect(PLAN_RULE).toContain("Each part at most 160 characters");
    expect(PLAN_RULE).not.toMatch(/[*`#]/);
    expect(HEADLINE_RULE).not.toContain("CHOICE");
  });
});

describe("ASK_RULE and saidOf: a question", () => {
  const asking = "I cannot tell which file.\nHEADLINE: Need an answer.\nASK: Which of the two parsers? | pick | The one in lib/* | The one in tools/ | why: They differ in how they treat tabs.";
  const asksOf = (...lines: string[]) => saidOf(parseHeadline(["x", "HEADLINE: Need an answer.", ...lines].join("\n")), { ...none, asked: true })?.asks;

  it("asks for the typed line with the caps of the schema, and no Markdown", () => {
    expect(ASK_RULE).toContain("ASK: <title, at most 160 characters> | pick, multi or text | <option> | <option> | … | why:");
    expect(ASK_RULE).toContain("up to 6 lines");
    expect(ASK_RULE).toContain("Give 2 to 6 options");
    expect(ASK_RULE).not.toContain("OPTION:");
    expect(ASK_RULE).not.toMatch(/`/);
  });

  it("carries the questions only when asked for them (no file changed, or the approval carries them)", () => {
    expect(saidOf(parseHeadline(asking), { ...none, asked: true })?.asks).toEqual({
      questions: [{ title: "Which of the two parsers?", type: "pick", options: ["The one in lib/", "The one in tools/"], picks: [0], why: "They differ in how they treat tabs." }],
      moreQuestions: 0,
    });
    expect(saidOf(parseHeadline(asking), none)).not.toHaveProperty("asks");
    expect(saidOf(parseHeadline("Done.\nHEADLINE: Fixed it."), { ...none, asked: true })).not.toHaveProperty("asks");
  });

  it("reads pick, multi and text, with the agent's marks", () => {
    expect(asksOf("ASK: Weather source | pick | Open-Meteo, called by the page* | Our own proxy | No live weather | why: Decides who talks to an outside service.")?.questions[0]).toEqual({
      title: "Weather source",
      type: "pick",
      options: ["Open-Meteo, called by the page", "Our own proxy", "No live weather"],
      picks: [0],
      why: "Decides who talks to an outside service.",
    });
    expect(asksOf("ASK: What should the sky show? | multi | Sun or moon* | Clouds* | Rain* | Snow | Wind | why: Each one is a drawing.")?.questions[0]).toMatchObject({ type: "multi", options: ["Sun or moon", "Clouds", "Rain", "Snow", "Wind"], picks: [0, 1, 2] });
    expect(asksOf("ASK: Where is the display? | text | Rotterdam* | why: The weather is fetched for this place.")?.questions[0]).toEqual({ title: "Where is the display?", type: "text", options: ["Rotterdam"], picks: [0], why: "The weather is fetched for this place." });
    expect(asksOf("ASK: Anything else to know? | text")?.questions[0]).toEqual({ title: "Anything else to know?", type: "text", options: [], picks: [] });
    // Two options of a pick stay two options: the screen draws them as two buttons.
    expect(asksOf("ASK: Use the real sunrise? | pick | Yes | No*")?.questions[0]).toMatchObject({ type: "pick", options: ["Yes", "No"], picks: [1] });
  });

  it("keeps the first mark of a pick, none when it has no mark, any case of the type, and a pipe the agent escaped", () => {
    expect(asksOf("ASK: Which? | pick | a* | b* | c")?.questions[0]?.picks).toEqual([0]);
    expect(asksOf("ASK: Which? | pick | a | b")?.questions[0]?.picks).toEqual([]);
    expect(asksOf("ASK: Which? | PICK | a | b")?.questions[0]?.type).toBe("pick");
    expect(asksOf("ASK: Use a \\| b? | pick | yes | no")?.questions[0]?.title).toBe("Use a | b?");
  });

  it("reads several lines in order, carries 6 and counts the rest", () => {
    const lines = [1, 2, 3, 4, 5, 6, 7, 8].map((n) => `ASK: Question ${n} | text`);
    const asks = asksOf(...lines);
    expect(asks?.questions.map((question) => question.title)).toEqual(["Question 1", "Question 2", "Question 3", "Question 4", "Question 5", "Question 6"]);
    expect(asks?.moreQuestions).toBe(2);
  });

  it("makes a malformed line a free-text question with the line as its title, and never fails", () => {
    const unread = (line: string) => asksOf(line)?.questions[0];
    // No type, a type that is not one, no title, a pick with no option, a pick with more than 6 options, a text with several options.
    expect(unread("ASK: Which parser?")).toEqual({ title: "Which parser?", type: "text", options: [], picks: [], unread: true });
    expect(unread("ASK: Which parser? | radio | a | b")).toMatchObject({ title: "Which parser? | radio | a | b", type: "text", options: [], unread: true });
    expect(unread("ASK: | pick | a | b")).toMatchObject({ type: "text", unread: true });
    expect(unread("ASK: Which? | pick")).toMatchObject({ title: "Which? | pick", unread: true });
    expect(unread("ASK: Which? | pick | why: because")).toMatchObject({ unread: true, options: [] });
    expect(unread("ASK: Which? | multi | 1 | 2 | 3 | 4 | 5 | 6 | 7")).toMatchObject({ unread: true, options: [] });
    expect(unread("ASK: Where? | text | a | b")).toMatchObject({ unread: true, options: [] });
    expect(asksOf("ASK: none")).toBeUndefined();
    expect(asksOf("ASK:")).toBeUndefined();
    for (const line of ["ASK: Which? | pick", "ASK: | | |", "ASK: a | pick | * | *"]) {
      const said = saidOf(parseHeadline(`x\nHEADLINE: h\n${line}`), { ...none, asked: true });
      expect(SaidSchema.safeParse(said).success).toBe(true);
    }
  });

  it("cuts every part to 160 characters and stays valid for the schema", () => {
    const long = "q".repeat(300);
    const said = saidOf(parseHeadline(`x\nHEADLINE: h\nASK: ${long} | multi | ${long}* | ${long} | why: ${long}`), { ...none, asked: true });
    const question = said?.asks?.questions[0];
    expect(question?.title).toHaveLength(160);
    expect(question?.options.map((option) => option.length)).toEqual([160, 160]);
    expect(question?.why).toHaveLength(160);
    expect(SaidSchema.safeParse(said).success).toBe(true);
    // A hostile line is read only as far as 2,000 characters.
    const huge = saidOf(parseHeadline(`x\nHEADLINE: h\nASK: ${"a | ".repeat(5000)}`), { ...none, asked: true });
    expect(SaidSchema.safeParse(huge).success).toBe(true);
  });

  it("no longer reads OPTION lines, but one under an ASK line does not drop the question", () => {
    expect(extraLabelOf("OPTION: c")).toBeUndefined();
    expect(asksOf("ASK: Which? | pick | a | b", "OPTION: c")?.questions).toEqual([{ title: "Which?", type: "pick", options: ["a", "b"], picks: [] }]);
    expect(asksOf("ASK: Which? | pick | a | b", "why: it matters")?.questions).toHaveLength(1);
    // Prose is not stepped over: it ends the block as before.
    expect(asksOf("ASK: Which? | pick | a | b", "Some prose.")).toBeUndefined();
  });

  it("a type word that is a property of Object is no type: the line is free text, never a crash", () => {
    for (const word of ["constructor", "toString", "__proto__", "hasOwnProperty"]) {
      const asks = asksOf(`ASK: t | ${word} | a | b`);
      expect(asks?.questions).toEqual([expect.objectContaining({ type: "text", options: [], picks: [], unread: true })]);
      expect(SaidSchema.safeParse(saidOf(parseHeadline(`x\nHEADLINE: h\nASK: t | ${word} | a | b`), { ...none, asked: true })).success).toBe(true);
    }
  });

  it("reads the lines of a reply that has no HEADLINE line, when they end the reply", () => {
    const reply = "The task is too vague to act on.\n\nASK: Which endpoint do you mean? | pick | /orders | /invoices\n";
    const said = saidOf(parseHeadline(reply), { ...none, asked: true });
    expect(said).toMatchObject({ source: "first_lines", headline: "The task is too vague to act on.", asks: { questions: [{ title: "Which endpoint do you mean?", type: "pick", options: ["/orders", "/invoices"] }] } });
    expect(SaidSchema.safeParse(said).success).toBe(true);
    // A reply that is only the lines has the question for its headline; a label in the middle of prose is prose.
    expect(saidOf(parseHeadline("ASK: Which endpoint?"), { ...none, asked: true })).toMatchObject({ headline: "Which endpoint?", asks: { questions: [{ title: "Which endpoint?", unread: true }] } });
    expect(parseHeadline("ASK: in prose\nand then more text")?.asks).toBeUndefined();
  });

  it("is not read for a reviewer step", () => {
    expect(parseHeadline("Fine.\nHEADLINE: ok\nASK: why?\nVERDICT: approve", false, "review")?.asks).toBeUndefined();
    expect(parseHeadline("Fine.\nASK: why?", false, "review")?.asks).toBeUndefined();
  });
});

describe("extraLabelOf", () => {
  it("reads the six labels in any case, after list, quote and bold marks", () => {
    expect(extraLabelOf("CHOICE: a | b")).toMatchObject({ label: "CHOICE", value: "a | b" });
    expect(extraLabelOf("- **reach**: files | a")).toMatchObject({ label: "REACH", value: "files | a" });
    expect(extraLabelOf("> Risk: slow")).toMatchObject({ label: "RISK", value: "slow" });
    expect(extraLabelOf("must: a.ts:3 | leak")).toMatchObject({ label: "MUST", value: "a.ts:3 | leak" });
    expect(extraLabelOf("* __Evidence__: log | 3 rows")).toMatchObject({ label: "EVIDENCE", value: "log | 3 rows" });
    expect(extraLabelOf("**NEXT:** fix it")).toMatchObject({ label: "NEXT", value: "fix it" });
    // The value as written keeps its backticks.
    expect(extraLabelOf("EVIDENCE: a `x | y` b")).toEqual({ label: "EVIDENCE", value: "a x | y b", raw: " a `x | y` b" });
  });

  it("does not read the block labels or prose", () => {
    for (const line of ["HEADLINE: x", "POINT: x", "The risk: x", "RISKS: x", "CHOICES: x", "Choice x", "MUSTS: x", "Next steps: x", "Evidence x"]) expect(extraLabelOf(line), line).toBeUndefined();
    expect(labelOf("CHOICE: a")).toBeUndefined();
    expect(labelOf("MUST: a")).toBeUndefined();
  });
});

describe("MUST_RULE and FINDINGS_RULE", () => {
  it("ask for the lines with the caps of the schema, and no Markdown", () => {
    expect(MUST_RULE).toContain("MUST: <where: a file:line or a file> | <what is wrong>");
    expect(MUST_RULE).toContain("up to 5 such lines");
    expect(MUST_RULE).toContain("Each part at most 160 characters. Write no MUST line with VERDICT: approve.");
    expect(FINDINGS_RULE).toContain("EVIDENCE: <one of the four starts below> <where: a file:line, a log, a commit or a command> | <what it shows there>");
    expect(FINDINGS_RULE).toContain("up to 5 such lines");
    expect(FINDINGS_RULE).toContain("NEXT: <optional; one line: the next step you recommend>");
    expect(FINDINGS_RULE).toContain("Each part at most 160 characters.");
    expect(MUST_RULE + FINDINGS_RULE).not.toMatch(/[*`#]/);
    for (const rule of [HEADLINE_RULE, NO_CHANGE_RULE, PLAN_RULE, REVIEWER_HEADLINE_RULE]) expect(rule).not.toMatch(/MUST:|EVIDENCE:|NEXT:/);
  });
});

// The drift guard: the words the agents are told and the words the parser reads come from one table.
describe("EVIDENCE_MARKS", () => {
  const evidenceOf = (line: string) => parseHeadline(`HEADLINE: H.\n${line}`, false, "findings")!.findings.evidence;

  it("has the four marks in the order of the card, each start ending in a colon", () => {
    expect(EVIDENCE_MARKS.map((mark) => [mark.check, mark.start])).toEqual([
      ["checked", "checked:"],
      ["again", "checked again:"],
      ["earlier", "from earlier notes:"],
      ["not", "not checked:"],
    ]);
  });

  it.each(EVIDENCE_MARKS)("an EVIDENCE line written the way FINDINGS_RULE shows it, with $start, is read as check $check", (mark) => {
    expect(evidenceOf(`EVIDENCE: ${mark.start} src/a.ts:1 | the filter`)).toEqual([{ where: "src/a.ts:1", what: "the filter", check: mark.check }]);
    expect(evidenceOf(`EVIDENCE: **${mark.start.toUpperCase()}**  src/a.ts:1 | the filter`)).toEqual([{ where: "src/a.ts:1", what: "the filter", check: mark.check }]);
  });

  it.each([["FINDINGS_RULE", FINDINGS_RULE], ["EVIDENCE_MARKS_RULE", EVIDENCE_MARKS_RULE]])("%s names every start with its meaning, and the keep-the-mark sentences", (_name, rule) => {
    for (const mark of EVIDENCE_MARKS) expect(rule).toContain(`"${mark.start}" means ${mark.meaning}`);
    expect(rule).toContain("keeps the mark it has there");
    expect(rule).toContain('If you cannot tell, write "not checked:"');
    expect(rule).not.toMatch(/[*`#]/);
  });

  // The legend shows each start in quotation marks, so an agent may copy them.
  it.each(EVIDENCE_MARKS.flatMap((mark) => [[mark, '"', '"'], [mark, "'", "'"], [mark, "<", ">"], [mark, "“", "”"]] as const))("the start $0.start wrapped in %s and %s is read as check $0.check", (mark, open, close) => {
    expect(evidenceOf(`EVIDENCE: ${open}${mark.start}${close} src/a.ts:1 | the filter`)).toEqual([{ where: "src/a.ts:1", what: "the filter", check: mark.check }]);
  });

  it("a wrapped checked: is not a checked again:, and an unwrapped word is not a start", () => {
    expect(evidenceOf('EVIDENCE: "checked again:" a | b\nEVIDENCE: <checked:> c | d\nEVIDENCE: "unchecked:" e | f\nEVIDENCE: "checked: a | g')).toEqual([
      { where: "a", what: "b", check: "again" },
      { where: "c", what: "d", check: "checked" },
      { where: '"unchecked:" e', what: "f" },
      { where: '"checked: a', what: "g" },
    ]);
  });

  it("unmarkedEvidence counts the lines with no mark over all lines, also those only counted", () => {
    const got = parseHeadline(["HEADLINE: H.", ...Array.from({ length: 6 }, (_, i) => `EVIDENCE: ${i < 2 ? "checked: " : ""}f${i} | n${i}`)].join("\n"), false, "findings")!.findings;
    expect(unmarkedEvidence(got)).toBe(4);
    expect(unmarkedEvidence({ evidence: [{ what: "a" }], moreEvidence: 0 })).toBe(1);
  });

  it("turns an escaped pipe with a space on each side back into a pipe, outside backticks only, and splits at the real separator", () => {
    // The r5 line: the agent escaped the pipe of its command out of Markdown habit.
    expect(evidenceOf("EVIDENCE: checked: node --test 2>&1 \\| tail -25 | one failure: round.test.ts:6")).toEqual([{ where: "node --test 2>&1 | tail -25", what: "one failure: round.test.ts:6", check: "checked" }]);
    expect(evidenceOf("EVIDENCE: checked: a.ts:1 | ran `x \\| y` and a \\| b")).toEqual([{ where: "a.ts:1", what: "ran x \\| y and a | b", check: "checked" }]);
    // No separator but the escaped one: it is no separator, and it is unescaped in the what.
    expect(evidenceOf("EVIDENCE: it ran a \\| b")).toEqual([{ what: "it ran a | b" }]);
    // A backslash without white space on both sides has a meaning of its own.
    expect(evidenceOf("EVIDENCE: grep 'a\\|b' src | two hits")).toEqual([{ where: "grep 'a\\|b' src", what: "two hits" }]);
  });

  it("reads MUST and POINT lines with an escaped pipe the same way", () => {
    const got = parseHeadline("HEADLINE: H.\nPOINT: ran a \\| b\nMUST: a.ts:3 | leaks when x \\| y", false, "review");
    expect(got?.points).toEqual(["ran a | b"]);
    expect(got?.review?.mustFix).toEqual([{ where: "a.ts:3", what: "leaks when x | y" }]);
  });

  it("a line starting with checked: is not read as checked again:, and the reverse", () => {
    expect(evidenceOf("EVIDENCE: checked: a | b\nEVIDENCE: checked again: c | d\nEVIDENCE: Checked  Again : e | f")).toEqual([
      { where: "a", what: "b", check: "checked" },
      { where: "c", what: "d", check: "again" },
      { where: "e", what: "f", check: "again" },
    ]);
  });
});

describe("saidOf: review and findings", () => {
  const reviewReply = "Notes.\nHEADLINE: Needs work.\nMUST: a.ts:3 | leak\nVERDICT: changes";
  const findingsReply = "Text.\nHEADLINE: The cause.\nEVIDENCE: b.ts:9 | the filter\nNEXT: Remove it.";
  // The run loop reads a reply for the kind of block its step was asked for.
  const said = (reply: string, context: Partial<Parameters<typeof saidOf>[1]>) =>
    saidOf(parseHeadline(reply, false, context.reviewAsked === true ? "review" : context.findingsAsked === true ? "findings" : undefined), { ...none, ...context });

  it("carries the lines only when asked for", () => {
    expect(said(reviewReply, { reviewAsked: true })).toMatchObject({ review: { mustFix: [{ where: "a.ts:3", what: "leak" }], moreMustFix: 0 } });
    expect(said(reviewReply, {})).not.toHaveProperty("review");
    expect(said(reviewReply, { findingsAsked: true })).not.toHaveProperty("review");
    expect(said(findingsReply, { findingsAsked: true })).toMatchObject({ findings: { evidence: [{ where: "b.ts:9", what: "the filter" }], moreEvidence: 0, next: "Remove it." } });
    expect(said(findingsReply, {})).not.toHaveProperty("findings");
    expect(said(findingsReply, { reviewAsked: true })).not.toHaveProperty("findings");
  });

  it("carries an empty record when the agent wrote none, in the stored shape", () => {
    const review = said("Text.\nHEADLINE: Fine.\nVERDICT: approve", { reviewAsked: true });
    expect(review?.review).toEqual({ mustFix: [], moreMustFix: 0 });
    const findings = said("Text.\nHEADLINE: Fine.", { findingsAsked: true });
    expect(findings?.findings).toEqual({ evidence: [], moreEvidence: 0 });
    expect(SaidSchema.safeParse(review).success).toBe(true);
    expect(SaidSchema.safeParse(findings).success).toBe(true);
  });
});

describe("findingsCoverage", () => {
  const coverage = (reply: string) => findingsCoverage(saidOf(parseHeadline(reply, false, "findings"), { ...none, findingsAsked: true }));

  it("tells full, partial, headline only and missing apart", () => {
    expect(coverage("HEADLINE: A.\nEVIDENCE: a | b\nNEXT: c")).toBe("full");
    expect(coverage("HEADLINE: A.\nEVIDENCE: a | b")).toBe("partial");
    expect(coverage("HEADLINE: A.\nNEXT: c")).toBe("partial");
    expect(coverage("Text.\nHEADLINE: A.")).toBe("headline_only");
    expect(coverage("Only text.")).toBe("missing");
    expect(coverage("")).toBe("missing");
  });
});

describe("saidOf: the plan", () => {
  const reply = "Text.\nHEADLINE: Plan.\nCHOICE: Port | 8080\nRISK: slow";
  const said = (context: Partial<Parameters<typeof saidOf>[1]>) => saidOf(parseHeadline(reply, true), { ...none, ...context });

  it("carries the plan only when it was asked for and the step changed nothing", () => {
    expect(said({ planAsked: true, approvesText: true })).toMatchObject({ plan: { choices: [{ open: "Port", picked: "8080" }], risks: ["slow"] } });
    expect(said({ planAsked: true, approvesText: false })).not.toHaveProperty("plan");
    expect(said({ planAsked: false, approvesText: true })).not.toHaveProperty("plan");
    expect(said({})).not.toHaveProperty("plan");
  });

  it("carries an empty plan when the agent wrote none, in the stored shape", () => {
    const written = saidOf(parseHeadline("Text.\nHEADLINE: Plan.", true), { ...none, planAsked: true, approvesText: true });
    expect(written?.plan).toEqual({ choices: [], moreChoices: 0, reach: [], risks: [], moreRisks: 0 });
    expect(SaidSchema.safeParse(written).success).toBe(true);
  });

  it("does not turn a plan into a must-read by itself", () => {
    expect(said({ planAsked: true })).not.toHaveProperty("readMinutes");
  });
});

describe("planCoverage", () => {
  const ask = { ...none, planAsked: true, approvesText: true };
  const coverage = (reply: string) => {
    const parsed = parseHeadline(reply, true);
    return planCoverage(saidOf(parsed, ask), parsed?.planUnread);
  };

  it("tells a table or a sign-off line (labels not read) from a reply that left the lines out, and a no-change answer from both", () => {
    expect(coverage("HEADLINE: P.\nRISK: slow\nLet me know if you want changes.")).toBe("unread");
    expect(coverage("Text.\nHEADLINE: P.\nNO_CHANGE: yes")).toBe("headline_only");
    const parsed = parseHeadline("Text.\nHEADLINE: P.\nNO_CHANGE: yes", true);
    expect(planCoverage(saidOf(parsed, { ...ask, noChangeOffered: true }))).toBe("no_change");
  });

  it("tells full, partial, headline only and missing apart", () => {
    const full = "HEADLINE: P.\nCHOICE: a | b\nREACH: files | x\nREACH: deps | none\nREACH: services | none\nREACH: secrets | none\nRISK: r";
    expect(coverage(full)).toBe("full");
    expect(coverage("HEADLINE: P.\nCHOICE: a | b")).toBe("partial");
    expect(coverage("HEADLINE: P.\nREACH: files | x\nREACH: deps | none\nREACH: services | none\nREACH: secrets | none\nRISK: r")).toBe("partial");
    expect(coverage("Text.\nHEADLINE: P.")).toBe("headline_only");
    expect(coverage("Only text.")).toBe("missing");
    expect(coverage("")).toBe("missing");
  });
});

describe("readMinutesOf", () => {
  it.each([
    [0, 1],
    [1, 1],
    [200, 1],
    [201, 2],
    [1_200, 6],
    [12_000, 60],
    [1_000_000, 60],
  ])("%i words read in %i min", (count, minutes) => {
    expect(readMinutesOf(count)).toBe(minutes);
  });
});

describe("saidOf", () => {
  it("is none for a reply that said nothing", () => {
    expect(saidOf(parseHeadline(""), none)).toBeUndefined();
  });

  it("has no read time for a small reply, with or without the agent's flag", () => {
    expect(saidOf(parseHeadline("Done.\nHEADLINE: Fixed it."), none)).toEqual({ source: "headline", headline: "Fixed it.", points: [], morePoints: 0, bodyBytes: 5 });
    expect(saidOf(parseHeadline(`${words(149)}\nHEADLINE: Fixed it.\nREAD: yes`), none)).not.toHaveProperty("readMinutes");
  });

  it("is a must-read when the agent flagged it and the reply has 150 words", () => {
    expect(saidOf(parseHeadline(`${words(150)}\nHEADLINE: A design.\nREAD: yes`), none)).toMatchObject({ readMinutes: 1 });
    expect(saidOf(parseHeadline(`${words(450)}\nHEADLINE: A design.\nREAD: yes`), none)).toMatchObject({ readMinutes: 3 });
    // The flag alone is not enough, and a long reply alone is not either.
    expect(saidOf(parseHeadline(`${words(450)}\nHEADLINE: A design.`), none)).not.toHaveProperty("readMinutes");
  });

  it("is a must-read when you approve text that changed nothing, or it is the document the workflow ends with and has 150 words", () => {
    expect(saidOf(parseHeadline(`${words(10)}\nHEADLINE: The plan.`), { approvesText: true, lastOfDocument: false })).toMatchObject({ readMinutes: 1 });
    expect(saidOf(parseHeadline(`${words(150)}\nHEADLINE: The findings.`), { approvesText: false, lastOfDocument: true })).toMatchObject({ readMinutes: 1 });
  });

  it("gives a short answer at the end of the workflow no read time: its headline and points are all there is to read", () => {
    expect(saidOf(parseHeadline(`${words(10)}\nHEADLINE: The findings.`), { approvesText: false, lastOfDocument: true })).not.toHaveProperty("readMinutes");
    expect(saidOf(parseHeadline(`${words(149)}\nHEADLINE: The findings.`), { approvesText: false, lastOfDocument: true })).not.toHaveProperty("readMinutes");
  });

  it("gives a record the schema accepts, also for first lines and the most the caps allow", () => {
    for (const reply of ["No block here.\nSecond.", `${words(20_000)}\nHEADLINE: ${"h".repeat(500)}\nPOINT: ${"p".repeat(500)}\nREAD: yes`]) {
      const said = saidOf(parseHeadline(reply), none);
      expect(SaidSchema.safeParse(said).success).toBe(true);
    }
    expect(saidOf(parseHeadline(`${words(20_000)}\nHEADLINE: x\nREAD: yes`), none)?.readMinutes).toBe(60);
  });
});
