import { describe, expect, it } from "vitest";
import { saidOf, stoppedLink, thenLine } from "./stopped-view.js";

const steps = [{ name: "Build" }, { name: "Review" }];
const loaded = (text: string, summary?: object) => ({ kind: "loaded", output: { attempt: 1, text, truncated: false, ...(summary !== undefined && { summary }) } }) as Parameters<typeof saidOf>[0];

describe("thenLine", () => {
  it("names the failed checks of the attempt itself", () => {
    expect(thenLine({ kind: "checks_failed", failed: ["pnpm test", "pnpm typecheck"], total: 5 }, steps, undefined)).toEqual({ mark: { symbol: "✕", word: "failed", tone: "fail" }, text: "Checks failed: 2 of 5 (pnpm test, pnpm typecheck)." });
  });

  it("says how the later attempt of another step ended, with a symbol for each", () => {
    const later = (result: "passed" | "failed" | "run_failed" | "stopped", checks?: { passed: number; total: number }) => thenLine({ kind: "later", stepIndex: 0, attempt: 2, result, ...(checks && { checks }) }, steps, undefined);
    expect(later("passed")).toEqual({ mark: { symbol: "✓", word: "passed", tone: "pass" }, text: "Build fixed it in attempt 2." });
    expect(later("failed", { passed: 3, total: 5 })).toEqual({ mark: { symbol: "✕", word: "failed", tone: "fail" }, text: "Build failed in attempt 2 (checks failed: 2 of 5)." });
    expect(later("run_failed").text).toBe("The run of Build failed in attempt 2.");
    expect(later("stopped").text).toBe("Build was stopped in attempt 2.");
  });

  it("says nothing ran after it", () => {
    expect(thenLine({ kind: "none" }, steps, undefined)).toEqual({ mark: { symbol: "–", word: "nothing", tone: "muted" }, text: "Nothing ran after it." });
  });
});

describe("saidOf", () => {
  it("shows the first 2 lines when the engine sent no summary", () => {
    expect(saidOf(loaded("one\n\ntwo\nthree"), "Builder", "Build")).toEqual({ kind: "lines", lines: ["one", "two"], note: "First lines of the output. Build has no verdict format." });
  });

  describe("with the must-fix lines the reviewer wrote", () => {
    const review = { mustFix: [{ where: "a.ts:3", what: "leaks" }, { what: "no test" }], moreMustFix: 2 };
    const summary = { kind: "verdict", verdict: "changes", mustFix: [{ ref: "z.ts:1", text: "from the text" }], more: 0, lines: [] };

    it("their rows win: the place is the ref, the count includes the lines past the ones carried", () => {
      expect(saidOf(loaded("text", summary), "Reviewer", "Review", review)).toEqual({
        kind: "verdict",
        head: "Asked for changes · 4 must fix",
        items: [{ ref: "a.ts:3", text: "leaks" }, { ref: undefined, text: "no test" }],
        more: "2 more in Reviewer’s notes",
        lines: [],
      });
    });

    it("a review that listed none, and a record without them, keep what the summary of the text found", () => {
      const found = { kind: "verdict", head: "Asked for changes · 1 must fix", items: [{ ref: "z.ts:1", text: "from the text" }], lines: [] };
      expect(saidOf(loaded("text", summary), "Reviewer", "Review", { mustFix: [], moreMustFix: 0 })).toEqual(found);
      expect(saidOf(loaded("text", summary), "Reviewer", "Review")).toEqual(found);
    });

    it("they show whether or not the text is loaded: the rows are in the item's record", () => {
      for (const state of [{ kind: "missing" }, { kind: "loading" }, { kind: "failed", message: "x" }] as const) {
        expect(saidOf(state, "Reviewer", "Review", review)).toMatchObject({ kind: "verdict", head: "Asked for changes · 4 must fix", items: [{ ref: "a.ts:3", text: "leaks" }, { text: "no test" }] });
      }
      // Without them, an output that is not loaded says so, as before.
      expect(saidOf({ kind: "missing" }, "Reviewer", "Review", { mustFix: [], moreMustFix: 0 })).toEqual({ kind: "note", text: "Nothing. The call ended before Reviewer wrote any output." });
    });

    it("the line of what ran after says them, not it, when the lines name several", () => {
      const then = { kind: "later", stepIndex: 0, attempt: 2, result: "passed", checks: { passed: 1, total: 1 } } as const;
      expect(thenLine(then, steps, undefined, review).text).toBe("Build fixed them in attempt 2 (checks passed).");
      expect(thenLine(then, steps, undefined, { mustFix: [{ what: "one" }], moreMustFix: 0 }).text).toBe("Build fixed it in attempt 2 (checks passed).");
    });
  });

  it("an attempt with no saved output reads as empty, and its link goes to the Log", () => {
    const missing = { kind: "missing" } as const;
    expect(saidOf(missing, "Architect", "Plan")).toEqual({ kind: "note", text: "Nothing. The call ended before Architect wrote any output." });
    expect(stoppedLink(missing, "Architect")).toEqual({ to: "Log", text: "See the log →" });
    expect(stoppedLink(loaded("Done."), "Architect")).toEqual({ to: "Output", text: "See Architect’s notes →" });
    expect(stoppedLink(loaded("Done."), undefined).to).toBe("Log");
  });
});
