import { describe, expect, it } from "vitest";
import { parseHeadline, summarizeOutput, withoutHeadlineBlock } from "./summary.js";
import { parseVerdict } from "./verdict.js";

// Agents answer tersely: no articles, fragments, lowercase, stray blank lines, a block in a code
// fence or with bullets, a short report from a sub-agent after the block. The closing block Tokama
// reads (headline, points, verdict) has to survive each of these.

describe("the headline block of a terse answer", () => {
  it("reads headline and points from fragments with no articles", () => {
    const reply = ["fix done. rounding wrong in total.ts. changed one line.", "", "HEADLINE: rounding fixed in total.ts", "POINT: no test for negative totals", "POINT: assumed euro only"].join("\n");
    expect(parseHeadline(reply)).toMatchObject({ source: "headline", headline: "rounding fixed in total.ts", points: ["no test for negative totals", "assumed euro only"], morePoints: 0 });
  });

  it("reads lowercase labels, labels with no space after the colon, and labels in other letter cases", () => {
    expect(parseHeadline("done.\nheadline:rounding fixed\npoint:no test\nread: no")).toMatchObject({ source: "headline", headline: "rounding fixed", points: ["no test"], readFlag: false });
    expect(parseHeadline("done.\nHeadline: rounding fixed\nPoint: no test\nRead: yes")).toMatchObject({ headline: "rounding fixed", points: ["no test"], readFlag: true });
  });

  it("reads a block with extra blank lines between its lines and around it", () => {
    const reply = "\n\ndone.\n\n\n\nHEADLINE: rounding fixed\n\n\nPOINT: no test\n\n\nPOINT: assumed euro\n\n\n";
    expect(parseHeadline(reply)).toMatchObject({ source: "headline", headline: "rounding fixed", points: ["no test", "assumed euro"] });
  });

  it("reads a block with bullets, quote marks, bold and underscores, in any mix", () => {
    const reply = ["done.", "- HEADLINE: rounding fixed", "* POINT: no test", "> POINT: assumed euro", "- **POINT:** third thing"].join("\n");
    expect(parseHeadline(reply)).toMatchObject({ headline: "rounding fixed", points: ["no test", "assumed euro", "third thing"] });
    expect(parseHeadline("done.\n**HEADLINE: rounding fixed**\n__POINT: no test__")).toMatchObject({ headline: "rounding fixed", points: ["no test"] });
    expect(parseHeadline("done.\n- __Headline__: rounding fixed")).toMatchObject({ headline: "rounding fixed" });
  });

  it("reads a block inside a code fence, with or without a language word", () => {
    for (const fence of ["```", "```text", "~~~"]) {
      const reply = ["done.", fence, "HEADLINE: rounding fixed", "POINT: no test", fence.startsWith("~") ? "~~~" : "```"].join("\n");
      expect(parseHeadline(reply), fence).toMatchObject({ source: "headline", headline: "rounding fixed", points: ["no test"] });
    }
  });

  it("reads a block that a short report from a sub-agent follows", () => {
    const reply = ["fix done.", "", "HEADLINE: rounding fixed in total.ts", "POINT: no test for negative totals", "", "sub-agent report: tests green. 12 pass. no warning.", "files checked: total.ts, tax.ts"].join("\n");
    expect(parseHeadline(reply)).toMatchObject({ source: "headline", headline: "rounding fixed in total.ts", points: ["no test for negative totals"] });
  });

  it("keeps a report from a sub-agent out of the headline, and a headline in the report does not replace the agent's own below it", () => {
    const reply = ["HEADLINE: first answer", "", "sub-agent report: all fine."].join("\n");
    expect(parseHeadline(reply)?.headline).toBe("first answer");
    // The last headline wins: the agent's closing block comes after anything a sub-agent quoted.
    expect(parseHeadline("sub-agent said:\nHEADLINE: quoted by the helper\n\nmore text\n\nHEADLINE: the real answer\nPOINT: x")).toMatchObject({ headline: "the real answer", points: ["x"] });
  });

  it("takes the first lines when a terse answer has no block, in plain words", () => {
    expect(parseHeadline("rounding fixed. no test added.\nchanged total.ts")).toMatchObject({ source: "first_lines", headline: "rounding fixed. no test added.", points: ["changed total.ts"] });
  });

  it("cuts a long terse headline to the cap, and counts points past the cap", () => {
    const reply = [`HEADLINE: ${"fix ".repeat(100)}`, "POINT: a", "POINT: b", "POINT: c", "POINT: d"].join("\n");
    const parsed = parseHeadline(reply);
    expect(parsed?.headline.length).toBeLessThanOrEqual(140);
    expect(parsed).toMatchObject({ points: ["a", "b", "c"], morePoints: 1 });
  });

  it("serves the reply without its block, also when the block is fenced or followed by a report", () => {
    expect(withoutHeadlineBlock("done.\nHEADLINE: fixed\nPOINT: no test")).toBe("done.");
    expect(withoutHeadlineBlock("done.\n\nHEADLINE: fixed\nPOINT: no test\n\nsub-agent: ok")).toBe("done.\n\n\nsub-agent: ok");
  });
});

describe("the plan, review and findings lines of a terse answer", () => {
  it("reads terse MUST lines in lowercase with bullets, above the verdict", () => {
    const reply = ["bug found. leak in a.ts line 3. no test.", "", "headline: needs fix. leak in a.ts", "point: no test", "- must: a.ts:3 | leak", "* must: a.test.ts | no test for leak", "VERDICT: changes"].join("\n");
    expect(parseHeadline(reply, false, "review")).toMatchObject({
      headline: "needs fix. leak in a.ts",
      points: ["no test"],
      review: { mustFix: [{ where: "a.ts:3", what: "leak" }, { where: "a.test.ts", what: "no test for leak" }], moreMustFix: 0 },
    });
  });

  it("reads terse EVIDENCE and NEXT lines inside a code fence", () => {
    const reply = ["cause found.", "```", "HEADLINE: stale cache is cause", "EVIDENCE: cache.ts:12 | ttl never set", "NEXT: set ttl", "```"].join("\n");
    expect(parseHeadline(reply, false, "findings")).toMatchObject({ headline: "stale cache is cause", findings: { evidence: [{ where: "cache.ts:12", what: "ttl never set" }], next: "set ttl" } });
  });

  it("reads terse plan lines with no articles", () => {
    const reply = ["plan.", "HEADLINE: add retry to client", "CHOICE: backoff kind | exponential | simple, no lib", "REACH: files | client.ts", "REACH: deps | none", "REACH: services | none", "REACH: secrets | none", "RISK: retry storm if no cap"].join("\n");
    const parsed = parseHeadline(reply, true);
    expect(parsed?.plan.choices).toEqual([{ open: "backoff kind", picked: "exponential", means: "simple, no lib" }]);
    expect(parsed?.plan.reach.map((reach) => reach.kind)).toEqual(["files", "deps", "services", "secrets"]);
    expect(parsed?.plan.risks).toEqual(["retry storm if no cap"]);
  });
});

describe("the verdict of a terse answer", () => {
  it.each([
    ["VERDICT: approve", "approve"],
    ["VERDICT: changes", "changes"],
    ["VERDICT: Changes", "changes"],
    ["VERDICT: Approve", "approve"],
    ["VERDICT:approve", "approve"],
    ["VERDICT: approve.", "approve"],
    ["VERDICT: changes!", "changes"],
    ["**VERDICT: approve**", "approve"],
    ["**VERDICT:** changes", "changes"],
    ["`VERDICT: approve`", "approve"],
    ["- VERDICT: approve", "approve"],
    ["verdict: approve", "approve"],
    ["Verdict: changes", "changes"],
    ["- **verdict:** approve.", "approve"],
  ] as const)("reads %j as %s on the last line", (line, verdict) => {
    expect(parseVerdict(`looks fine. no issue.\n\n${line}`)).toBe(verdict);
    expect(parseVerdict(`${line}\n\n\n`)).toBe(verdict);
  });

  it("reads a verdict with the block in a code fence, above or below it", () => {
    expect(parseVerdict("review done.\n```\nHEADLINE: ready\nPOINT: none\nVERDICT: approve\n```")).toBe("approve");
    expect(parseVerdict("review done.\nVERDICT: changes\n```\nHEADLINE: needs fix\nMUST: a.ts | leak\n```")).toBe("changes");
    expect(parseVerdict("review done.\n```text\nVERDICT: approve\n```\n")).toBe("approve");
  });

  it("reads a verdict with lowercase, bulleted block lines and extra blank lines around it", () => {
    expect(parseVerdict("bug. leak.\n\n\n- headline: needs fix\n\n- point: no test\n\n- must: a.ts:3 | leak\n\n\nVERDICT: changes\n\n\n")).toBe("changes");
  });

  it("still reads no verdict from prose, a different word, or text after the verdict", () => {
    for (const reply of ["i approve this change.", "VERDICT: APPROVE", "VERDICT: Approved", "verdict: Changes please", "VERDICT: CHANGES", "VERDICT: maybe", "VERDICT: approve this", "VERDICT: approved", "VERDICT approve", "verdicts: approve", "VERDICT: approve\nthanks.", "VERDICT: approve\n\nsub-agent report: tests green.", "VERDICT: changes\nHEADLINE: x\nand more words", ""]) {
      expect(parseVerdict(reply), reply).toBeUndefined();
    }
  });

  it("does not take a verdict quoted from a helper's report as the reviewer's own", () => {
    expect(parseVerdict("review done.\n> VERDICT: approve")).toBeUndefined();
    expect(parseVerdict("review done.\n> verdict: changes\n> more")).toBeUndefined();
    expect(parseVerdict("bug.\nVERDICT: changes\n> VERDICT: approve")).toBeUndefined();
  });

  it("reads the last verdict line, so a verdict a helper quoted earlier does not count", () => {
    expect(parseVerdict("sub-agent said:\nVERDICT: approve\n\nbut main review: bug.\nVERDICT: changes")).toBe("changes");
    expect(parseVerdict("VERDICT: approve\nsub-agent said: bug.")).toBeUndefined();
  });
});

describe("the output summary of a terse reviewer", () => {
  it("reads a lowercase, bolded or fenced verdict as a verdict card, and keeps the first lines out of it when a must-fix section is there", () => {
    const body = "bug in a.ts.\n\n**Must change**\n1. `a.ts:3` leak.\n2. no test.\n\n";
    for (const closing of ["VERDICT: changes", "- VERDICT: changes.", "**VERDICT: changes**", "```\nVERDICT: changes\n```"]) {
      const summary = summarizeOutput(`${body}${closing}`, true);
      expect(summary, closing).toMatchObject({ kind: "verdict", verdict: "changes", mustFix: [{ ref: "a.ts:3", text: "leak" }, { text: "no test" }], more: 0 });
    }
  });

  it("keeps a prose line that only starts with the word verdict among the first lines", () => {
    expect(summarizeOutput("verdict: not sure yet.\nneeds a look.", true)).toMatchObject({ kind: "lines", format: "no_verdict", lines: ["verdict: not sure yet.", "needs a look."] });
  });

  it("falls back to the first lines, not an error, for a reviewer that gave no verdict", () => {
    expect(summarizeOutput("looks fine to me.\nship it.", true)).toMatchObject({ kind: "lines", format: "no_verdict", lines: ["looks fine to me.", "ship it."] });
  });
});
