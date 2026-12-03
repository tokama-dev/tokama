import { describe, expect, it } from "vitest";
import { FindingsSaidSchema, ReviewSaidSchema } from "../../kernel/schemas/index.js";
import { parseHeadline, parseHeadlineOfTail } from "./summary.js";

const REVIEW = [
  "The fetch works, but a slow reply leaks a timer.",
  "",
  "HEADLINE: The fetch works, but a slow reply leaks a timer and the fallback has no test.",
  "MUST: src/weather.js:41 | the 5 s timeout is never cleared, so every slow reply leaves a timer running",
  "MUST: test/weather.test.js | no test for the fall back to a clear sky when the request fails",
  "VERDICT: changes",
].join("\n");
const FINDINGS = [
  "Long write-up.",
  "",
  "HEADLINE: The nightly export drops refunded orders: a filter was added to ExportQuery.build on 12 March.",
  "POINT: Unsure: whether finance relied on the old numbers since then",
  "EVIDENCE: src/export/query.ts:88 | the filter status != refunded, added in commit 4f1c2aa",
  "EVIDENCE: export log, 25 Nov 02:00 | 1,204 rows written; the orders table has 1,251 for that day",
  "EVIDENCE: test/export/ | no test has a refunded order",
  "NEXT: Remove the filter and add a test with one refunded order.",
].join("\n");
const review = (text: string) => parseHeadline(text, false, "review")!.review;
const findings = (text: string) => parseHeadline(text, false, "findings")!.findings;

describe("parseHeadline: a step that was not asked for these lines", () => {
  it("reads its reply as it always did: the lines stay in the body and nothing is stored", () => {
    for (const reply of ["Body text.\nHEADLINE: Fixed x.\nPOINT: y\nNext: deploy to staging", "Body text.\nHEADLINE: Fixed x.\nMUST: a.ts | b\nVERDICT: changes", "Body text.\nHEADLINE: Fixed x.\nEVIDENCE: a | b"]) {
      const parsed = parseHeadline(reply)!;
      expect(parsed.review).toEqual({ mustFix: [], moreMustFix: 0 });
      expect(parsed.findings).toEqual({ evidence: [], moreEvidence: 0 });
      expect(parsed.bodyBytes, reply).toBeGreaterThan("Body text.".length);
    }
  });

  it("a reviewer's run steps over VERDICT, and the findings step's run does not", () => {
    expect(parseHeadline("HEADLINE: H.\nMUST: a | b\nVERDICT: changes", false, "review")!.review.mustFix).toHaveLength(1);
    expect(parseHeadline("HEADLINE: H.\nMUST: a | b\nVERDICT: changes", false, "findings")!.review.mustFix).toHaveLength(0);
    expect(parseHeadline("HEADLINE: H.\nEVIDENCE: a | b", false, "review")!.findings.evidence).toHaveLength(0);
    expect(parseHeadline("HEADLINE: H.\nMUST: a | b", false, "findings")!.review.mustFix).toHaveLength(0);
  });
});

describe("parseHeadlineOfTail: a reply too long to read whole", () => {
  it("reads the lines of the kind that was asked from the tail, and not the others", () => {
    const found = "More text.\nHEADLINE: H.\nEVIDENCE: a.ts:1 | the filter\nNEXT: Remove it.";
    expect(parseHeadlineOfTail(found, 900_000, false, "findings")?.findings).toEqual({ evidence: [{ where: "a.ts:1", what: "the filter" }], moreEvidence: 0, next: "Remove it." });
    expect(parseHeadlineOfTail(found, 900_000)?.findings.evidence).toEqual([]);
    const reviewed = "More text.\nHEADLINE: H.\nMUST: x | y\nVERDICT: changes";
    expect(parseHeadlineOfTail(reviewed, 900_000, false, "review")?.review.mustFix).toEqual([{ where: "x", what: "y" }]);
    expect(parseHeadlineOfTail(reviewed, 900_000)?.review.mustFix).toEqual([]);
  });
});

describe("parseHeadline: MUST lines", () => {
  it("reads the examples, with the VERDICT line stepped over", () => {
    const parsed = parseHeadline(REVIEW, false, "review")!;
    expect(parsed).toMatchObject({ source: "headline", headline: "The fetch works, but a slow reply leaks a timer and the fallback has no test." });
    expect(parsed.review).toEqual({
      mustFix: [
        { where: "src/weather.js:41", what: "the 5 s timeout is never cleared, so every slow reply leaves a timer running" },
        { where: "test/weather.test.js", what: "no test for the fall back to a clear sky when the request fails" },
      ],
      moreMustFix: 0,
    });
    expect(ReviewSaidSchema.safeParse(parsed.review).success).toBe(true);
  });

  it("reads MUST lines written below the VERDICT line, and the headline below it too", () => {
    expect(review("Notes.\nHEADLINE: Needs work.\nVERDICT: changes\nMUST: a.ts:3 | leak").mustFix).toEqual([{ where: "a.ts:3", what: "leak" }]);
    expect(review("Notes.\nVERDICT: changes\nHEADLINE: Needs work.\nMUST: a.ts:3 | leak\nPOINT: x").mustFix).toEqual([{ where: "a.ts:3", what: "leak" }]);
  });

  it("does not read lines above an empty line, or a second VERDICT line", () => {
    expect(review("MUST: a | b\n\nHEADLINE: H.\nVERDICT: changes").mustFix).toEqual([]);
    expect(review("HEADLINE: H.\nMUST: a | b\nVERDICT: changes\nVERDICT: changes").mustFix).toEqual([]);
  });

  it("reads any letter case, list marks, quote marks and bold marks", () => {
    expect(review("HEADLINE: H.\n- **must**: a.ts | one\n> Must: b.ts | two\n* __MUST__: c.ts | three\nVERDICT: changes").mustFix.map((n) => n.where)).toEqual(["a.ts", "b.ts", "c.ts"]);
  });

  it("takes a line without | as the what alone, and joins parts past the second into the what", () => {
    expect(review("HEADLINE: H.\nMUST: the timer leaks").mustFix).toEqual([{ what: "the timer leaks" }]);
    expect(review("HEADLINE: H.\nMUST: a.ts | a | b | c").mustFix).toEqual([{ where: "a.ts", what: "a | b | c" }]);
    expect(review("HEADLINE: H.\nMUST: | a.ts | leak |").mustFix).toEqual([{ where: "a.ts", what: "leak" }]);
  });

  it("cuts a part past 160 characters", () => {
    const [note] = review(`HEADLINE: H.\nMUST: ${"w".repeat(300)} | ${"x ".repeat(200)}`).mustFix;
    expect(note!.where!.length).toBeLessThanOrEqual(160);
    expect(note!.what.length).toBeLessThanOrEqual(160);
    expect(ReviewSaidSchema.safeParse(review(`HEADLINE: H.\nMUST: ${"w".repeat(300)} | ${"x ".repeat(200)}`)).success).toBe(true);
  });

  it("carries 5 lines and counts the rest", () => {
    const lines = Array.from({ length: 7 }, (_, i) => `MUST: f${i}.ts | n${i}`);
    const got = review(["HEADLINE: H.", ...lines, "VERDICT: changes"].join("\n"));
    expect(got.mustFix.map((n) => n.where)).toEqual(["f0.ts", "f1.ts", "f2.ts", "f3.ts", "f4.ts"]);
    expect(got.moreMustFix).toBe(2);
  });

  it("skips none, a dash and n/a, but keeps a finding that starts with No", () => {
    expect(review("HEADLINE: H.\nMUST: none\nMUST: -\nMUST: N/A.\nMUST: |\nVERDICT: approve")).toEqual({ mustFix: [], moreMustFix: 0 });
    expect(review("HEADLINE: H.\nMUST: a.ts | No timeout is cleared").mustFix).toEqual([{ where: "a.ts", what: "No timeout is cleared" }]);
  });

  it("reads a MUST or EVIDENCE line made of 300,000 bars or spaces quickly, and cuts it", () => {
    const started = performance.now();
    for (const filler of ["|", " | ", "\t"]) {
      const text = `HEADLINE: x\nMUST: a${filler.repeat(300_000)}x\nMUST: ${filler.repeat(300_000)}\nEVIDENCE: a${filler.repeat(300_000)}x\nEVIDENCE: |${filler.repeat(300_000)}\nNEXT: ${filler.repeat(300_000)}n`;
      const read = parseHeadline(text, false, "findings")!.findings;
      expect(read.evidence.length).toBeLessThanOrEqual(5);
      expect(parseHeadline(text, false, "review")!.review.mustFix.length).toBeLessThanOrEqual(5);
    }
    expect(performance.now() - started).toBeLessThan(1_500);
  });

  it("splits an EVIDENCE line at its last ` | `, so a command keeps its own pipe, with or without backticks", () => {
    const evidence = (line: string) => parseHeadline(`HEADLINE: H.\n${line}`, false, "findings")!.findings.evidence;
    expect(evidence("EVIDENCE: checked: node --test 2>&1 | tail -25 | one failure, test/round.test.ts:6:1")).toEqual([{ where: "node --test 2>&1 | tail -25", what: "one failure, test/round.test.ts:6:1", check: "checked" }]);
    expect(evidence("EVIDENCE: `node --test 2>&1 | tail -25` | one failure")).toEqual([{ where: "node --test 2>&1 | tail -25", what: "one failure" }]);
    // A pipe inside backticks is no separator, in the what or in a command where.
    expect(evidence("EVIDENCE: checked: src/a.ts:42 | the param is typed `string | undefined` and never checked")).toEqual([{ where: "src/a.ts:42", what: "the param is typed string | undefined and never checked", check: "checked" }]);
    expect(evidence("EVIDENCE: checked: `node --test 2>&1 | tail -25` | one failure | and `a | b`")).toEqual([{ where: "node --test 2>&1 | tail -25 | one failure", what: "and a | b", check: "checked" }]);
    // Pipes at the start and the end of the line are no separator.
    expect(evidence("EVIDENCE: checked: src/a.ts:42 | the filter |")).toEqual([{ where: "src/a.ts:42", what: "the filter", check: "checked" }]);
    expect(evidence("EVIDENCE: | src/a.ts:42 | the filter")).toEqual([{ where: "src/a.ts:42", what: "the filter" }]);
    // One pipe, or one with no spaces around it, reads as before.
    expect(evidence("EVIDENCE: a.ts:1 | the filter")).toEqual([{ where: "a.ts:1", what: "the filter" }]);
    expect(evidence("EVIDENCE: a.ts:1|the filter")).toEqual([{ where: "a.ts:1", what: "the filter" }]);
    // A MUST line keeps its first-pipe split.
    expect(review("HEADLINE: H.\nMUST: a.ts | b | c\nVERDICT: approve").mustFix).toEqual([{ where: "a.ts", what: "b | c" }]);
  });

  it("skips MUST: none | none, and a none after a place", () => {
    expect(review("HEADLINE: H.\nMUST: none | none\nMUST: a.ts | n/a\nMUST: - | -\nVERDICT: approve")).toEqual({ mustFix: [], moreMustFix: 0 });
    // The place alone does not make a line.
    expect(review("HEADLINE: H.\nMUST: none | a bug").mustFix).toEqual([{ where: "none", what: "a bug" }]);
  });

  it("reads MUST lines above the VERDICT line when the headline is written below it", () => {
    expect(review("Notes.\nMUST: a.ts | leak\nVERDICT: changes\nHEADLINE: Needs work.").mustFix).toEqual([{ where: "a.ts", what: "leak" }]);
    expect(review("Notes.\nMUST: a.ts | leak\nVERDICT: changes\nVERDICT: changes\nHEADLINE: Needs work.").mustFix).toEqual([]);
  });

  it("does not read a MUST line that is prose in the reply", () => {
    expect(review("- Must: do it\nMore prose.\nHEADLINE: H.\nVERDICT: changes").mustFix).toEqual([]);
    // The run counts only from the headline to the end: prose between them ends it.
    expect(review("HEADLINE: H.\nSome prose.\nMUST: a | b\nVERDICT: changes").mustFix).toEqual([]);
    expect(review("MUST: a | b\nprose after.\nHEADLINE: H.\nVERDICT: changes").mustFix).toEqual([]);
  });

  it("does not read lines in a reply without the headline", () => {
    expect(review("Prose.\nMUST: a | b\nVERDICT: changes")).toEqual({ mustFix: [], moreMustFix: 0 });
  });

  it("reads the block through a code fence", () => {
    expect(review(["Notes.", "```", "HEADLINE: H.", "MUST: a.ts:1 | bad", "VERDICT: changes", "```"].join("\n")).mustFix).toEqual([{ where: "a.ts:1", what: "bad" }]);
  });

  it("keeps the lines out of the reply's size", () => {
    const parsed = parseHeadline("Prose here.\nHEADLINE: H.\nMUST: a.ts | b\nVERDICT: changes", false, "review")!;
    expect(parsed.bodyBytes).toBe("Prose here.\nVERDICT: changes".length);
  });
});

describe("parseHeadline: EVIDENCE and NEXT lines", () => {
  it("reads the example", () => {
    const parsed = parseHeadline(FINDINGS, false, "findings")!;
    expect(parsed.points).toEqual(["Unsure: whether finance relied on the old numbers since then"]);
    expect(parsed.findings).toEqual({
      evidence: [
        { where: "src/export/query.ts:88", what: "the filter status != refunded, added in commit 4f1c2aa" },
        { where: "export log, 25 Nov 02:00", what: "1,204 rows written; the orders table has 1,251 for that day" },
        { where: "test/export/", what: "no test has a refunded order" },
      ],
      moreEvidence: 0,
      next: "Remove the filter and add a test with one refunded order.",
    });
    expect(FindingsSaidSchema.safeParse(parsed.findings).success).toBe(true);
    expect(parsed.bodyBytes).toBe("Long write-up.".length);
  });

  it("has no next step when the agent wrote none, and the Ask example reads", () => {
    const got = findings("HEADLINE: About half a day.\nEVIDENCE: src/orders/query.ts:30 | the list query already returns a cursor\nEVIDENCE: src/orders/routes.ts | 4 routes, none writes a file yet");
    expect(got).toEqual({
      evidence: [
        { where: "src/orders/query.ts:30", what: "the list query already returns a cursor" },
        { where: "src/orders/routes.ts", what: "4 routes, none writes a file yet" },
      ],
      moreEvidence: 0,
    });
  });

  it("takes the first NEXT line that says something, and does not split it on |", () => {
    expect(findings("HEADLINE: H.\nNEXT: none\nNEXT:\nNEXT: Do a | then b\nNEXT: Other").next).toBe("Do a | then b");
    expect(findings("HEADLINE: H.\nNEXT: n/a").next).toBeUndefined();
    for (const none of ["None needed.", "No further action.", "no action needed", "No action", "Nothing."]) expect(findings(`HEADLINE: H.\nNEXT: ${none}`).next, none).toBeUndefined();
    // A next step that only starts with those words is one.
    expect(findings("HEADLINE: H.\nNEXT: No action on the cache, but fix the index.").next).toBe("No action on the cache, but fix the index.");
  });

  it("carries 5 lines and counts the rest", () => {
    const lines = Array.from({ length: 8 }, (_, i) => `EVIDENCE: f${i} | n${i}`);
    const got = findings(["HEADLINE: H.", ...lines].join("\n"));
    expect(got.evidence).toHaveLength(5);
    expect(got.moreEvidence).toBe(3);
  });

  it("reads checked:, checked again:, from earlier notes: and not checked: at the start of an evidence line, in any letter case, and takes the words out of the text", () => {
    const got = findings(
      [
        "HEADLINE: H.",
        "EVIDENCE: checked: src/first.ts:3 | the guard is missing",
        "EVIDENCE: checked again: src/tax.ts:41 | region.code is read with no null check",
        "EVIDENCE: From Earlier Notes: incident notes, 12 Nov | the same error, closed as a data fix",
        "EVIDENCE: NOT CHECKED:  the prod database | no access to it",
        "EVIDENCE: **checked again:** deploys list | one deploy at 14:05",
      ].join("\n"),
    ).evidence;
    expect(got).toEqual([
      { where: "src/first.ts:3", what: "the guard is missing", check: "checked" },
      { where: "src/tax.ts:41", what: "region.code is read with no null check", check: "again" },
      { where: "incident notes, 12 Nov", what: "the same error, closed as a data fix", check: "earlier" },
      { where: "the prod database", what: "no access to it", check: "not" },
      { where: "deploys list", what: "one deploy at 14:05", check: "again" },
    ]);
    expect(FindingsSaidSchema.safeParse({ evidence: got, moreEvidence: 0 }).success).toBe(true);
  });

  it("counts each marker over all the evidence lines, also those past the 5 carried", () => {
    const lines = [...Array.from({ length: 5 }, (_, i) => `EVIDENCE: checked again: f${i} | n${i}`), "EVIDENCE: not checked: g | no access", "EVIDENCE: From earlier notes: h | old", "EVIDENCE: checked: i | seen", "EVIDENCE: plain | none marked"];
    const got = findings(["HEADLINE: H.", ...lines].join("\n"));
    expect(got.evidence).toHaveLength(5);
    expect(got.moreEvidence).toBe(4);
    expect(got.checks).toEqual({ checked: 1, again: 5, earlier: 1, not: 1 });
    expect(FindingsSaidSchema.safeParse(got).success).toBe(true);
    // No marker on any line: no counts.
    expect(findings("HEADLINE: H.\nEVIDENCE: a | b").checks).toBeUndefined();
  });

  it("reads a marker only at the start of the line", () => {
    expect(findings("HEADLINE: H.\nEVIDENCE: the notes say checked again: x").evidence).toEqual([{ what: "the notes say checked again: x" }]);
    expect(findings("HEADLINE: H.\nEVIDENCE: a.ts:1 | not checked: by anyone").evidence).toEqual([{ where: "a.ts:1", what: "not checked: by anyone" }]);
  });

  it("reads a marker with a text and no place, and drops a marker with nothing after it", () => {
    expect(findings("HEADLINE: H.\nEVIDENCE: not checked: the region's logs, no access\nEVIDENCE: checked again:\nEVIDENCE: from earlier notes: none").evidence).toEqual([{ what: "the region's logs, no access", check: "not" }]);
  });

  it("reads a marker only on an evidence line, not on a must-fix line", () => {
    expect(parseHeadline("HEADLINE: H.\nMUST: checked again: a.ts:1 | b\nVERDICT: changes", false, "review")!.review.mustFix).toEqual([{ where: "checked again: a.ts:1", what: "b" }]);
  });

  it("reads a line without | as what alone, and skips none", () => {
    expect(findings("HEADLINE: H.\nEVIDENCE: it streams\nEVIDENCE: none").evidence).toEqual([{ what: "it streams" }]);
  });

  it("does not read prose, and gives empty records for a reply with no lines", () => {
    expect(findings("- Evidence: it is in the log\nMore prose.\nHEADLINE: H.")).toEqual({ evidence: [], moreEvidence: 0 });
    expect(findings("Next: run it.\n\nmore prose")).toEqual({ evidence: [], moreEvidence: 0 });
  });

  it("reads plan lines next to the findings lines in the same block", () => {
    const got = parseHeadline("HEADLINE: H.\nCHOICE: a | b\nEVIDENCE: p | q\nNEXT: n", true, "findings")!;
    expect(got.plan.choices).toHaveLength(1);
    expect(got.findings.evidence).toHaveLength(1);
    expect(got.findings.next).toBe("n");
  });

  it("never throws on junk", () => {
    for (const text of ["", "\n\n", "MUST:", "EVIDENCE: |||", "HEADLINE: H.\nMUST: ||| |\nEVIDENCE:\nNEXT:", "\u0000HEADLINE: H.\nMUST: ‮ | \u0007"]) for (const asked of [undefined, "review", "findings"] as const) expect(() => parseHeadline(text, true, asked)).not.toThrow();
  });

  it("renders an HTML payload as the text it is", () => {
    const got = findings("HEADLINE: H.\nEVIDENCE: <img src=x onerror=alert(1)> | <b>bold</b>");
    expect(got.evidence).toEqual([{ where: "<img src=x onerror=alert(1)>", what: "<b>bold</b>" }]);
  });
});
