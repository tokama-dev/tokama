import type { ChangeSummary, ItemRecord, Risk } from "@tokama/core";
import { describe, expect, it } from "vitest";
import { changeText, riskBanner, riskWords, touchesText } from "./risk-words.js";

const rated = (risk: Risk | undefined, change?: ChangeSummary) => ({ risk, change }) as Pick<ItemRecord, "risk" | "change">;
const DEPENDENCIES: ChangeSummary = { files: 5, added: 61, removed: 40, touches: [{ kind: "dependencies", files: 2 }] };

describe("changeText", () => {
  it("says the files and the lines, and only the files when the lines were not counted", () => {
    expect(changeText({ files: 6, added: 214, removed: 12 })).toBe("6 files +214 −12");
    expect(changeText({ files: 1, added: 3, removed: 0 })).toBe("1 file +3 −0");
    expect(changeText({ files: 38, added: 1204, removed: 310 })).toBe("38 files +1,204 −310");
    expect(changeText({ files: 212, unreadable: "binary_only" })).toBe("212 files");
  });
});

describe("touchesText", () => {
  it("counts the files of each kind in words", () => {
    const change: ChangeSummary = {
      files: 9,
      added: 1,
      removed: 1,
      touches: [
        { kind: "dependencies", files: 1 },
        { kind: "migrations", files: 2 },
        { kind: "ci", files: 1 },
        { kind: "infrastructure", files: 2 },
        { kind: "secrets", files: 1 },
        { kind: "sign_in", files: 2 },
        { kind: "tests_added", files: 2 },
        { kind: "tests_edited", files: 1 },
      ],
    };
    expect(touchesText(change)).toEqual([
      "1 dependency file",
      "2 migrations",
      "1 CI file",
      "2 infrastructure files",
      "1 settings or secrets file",
      "2 sign-in files",
      "2 new test files",
      "1 edited test file",
    ]);
    expect(touchesText({ files: 1, added: 1, removed: 0 })).toEqual([]);
  });
});

describe("riskWords", () => {
  it("is plain Low and says what was measured: the changed lines, the checks and whether a second agent approved", () => {
    const counted: ChangeSummary = { files: 3, added: 30, removed: 12 };
    expect(riskWords(rated({ level: "low", reasons: ["small_checked_reviewed"] }, counted))).toEqual({
      level: "low",
      word: "Low",
      shown: ["42 changed lines, checks passed, a second agent approved"],
      more: [],
      first: undefined,
    });
    expect(riskWords(rated({ level: "low", reasons: ["small_checked"] }, counted))?.shown).toEqual(["42 changed lines, checks passed, no review step"]);
    expect(riskWords(rated({ level: "low", reasons: ["small_checked"] }, { files: 1, added: 1, removed: 0 }))?.shown).toEqual(["1 changed line, checks passed, no review step"]);
  });

  it("says the files when the lines were not counted, and never that a review passed", () => {
    expect(riskWords(rated({ level: "low", reasons: ["small_checked_reviewed"] }, { files: 4 }))?.shown).toEqual(["4 files, checks passed, a second agent approved"]);
    const words = riskWords(rated({ level: "low", reasons: ["small_checked_reviewed"] }, { files: 3, added: 30, removed: 12 }))!;
    expect(JSON.stringify(words)).not.toMatch(/review passed|review's passed|agent's review/);
  });

  it("says whose line says the note was not kept, from the first answer that says so", () => {
    const answer = (kept: boolean) => ({ note: 1, kept, where: "src/a.ts:1", what: "x", place: "in_change" as const });
    const noted = (answers: NonNullable<ItemRecord["notes"]>[number]["answers"]) => ({ ...rated({ level: "high", reasons: ["note_not_kept"] }), notes: [{ number: 1, text: "Leave the export alone.", givenAt: "Plan", source: "request_changes" as const, answers }] });
    const slot = (by: "author" | "reviewer", kept: boolean | undefined) => ({ by, step: by === "author" ? "Build" : "Review", agentId: (by === "author" ? "builder" : "reviewer") as never, ...(kept !== undefined && { answer: answer(kept) }) });
    expect(riskWords(noted([slot("author", false), slot("reviewer", true)]))).toMatchObject({ shown: ["The agent that edited says your note was not kept"], first: "your note not kept" });
    expect(riskWords(noted([slot("author", true), slot("reviewer", false)]))?.shown).toEqual(["The reviewer says your note was not kept"]);
    expect(riskWords(noted([slot("author", false), slot("reviewer", false)]))?.shown).toEqual(["The agent that edited says your note was not kept"]);
    // With the setup's agents it is the name the Your notes block shows; an agent the setup lost shows its id.
    const names = [{ id: "builder", name: "Orders builder" }];
    expect(riskWords(noted([slot("author", false), slot("reviewer", true)]), names)?.shown).toEqual(["Orders builder says your note was not kept"]);
    expect(riskWords(noted([slot("author", true), slot("reviewer", false)]), names)?.shown).toEqual(["reviewer says your note was not kept"]);
    // The reason alone, without the notes, cannot say who.
    expect(riskWords(rated({ level: "high", reasons: ["note_not_kept"] }))?.shown).toEqual(["your note was not kept"]);
  });

  it("says a note that no second agent checked, in full and in a few words", () => {
    const words = riskWords(rated({ level: "high", reasons: ["note_unchecked"] }));
    expect(words).toMatchObject({ level: "high", shown: ["no second agent checked your note"], first: "your note not checked" });
    expect(riskBanner(rated({ level: "high", reasons: ["note_unchecked"] }))).toBe("risk high: your note not checked");
    expect(riskBanner(rated({ level: "high", reasons: ["note_not_kept"] }))).toBe("risk high: your note not kept");
  });

  it("names the sensitive kinds in a reason, and the first reason in a few words", () => {
    const words = riskWords(rated({ level: "high", reasons: ["no_review_sensitive"] }, DEPENDENCIES));
    expect(words).toMatchObject({ level: "high", word: "High", shown: ["changes dependencies and no second agent reviewed"], more: [], first: "changes dependencies, no review" });
    const several: ChangeSummary = { files: 3, added: 1, removed: 1, touches: [{ kind: "migrations", files: 1 }, { kind: "ci", files: 1 }, { kind: "tests_added", files: 1 }] };
    expect(riskWords(rated({ level: "high", reasons: ["no_review_sensitive"] }, several))?.first).toBe("changes database migrations and CI, no review");
  });

  it("shows two reasons in the order given, and the rest apart", () => {
    const words = riskWords(rated({ level: "high", reasons: ["no_checks", "no_review_sensitive", "very_large"] }, DEPENDENCIES))!;
    expect(words.shown).toEqual(["no checks ran on these changes", "changes dependencies and no second agent reviewed"]);
    expect(words.more).toEqual(["more than 30 files or 800 changed lines"]);
    expect(words.first).toBe("no checks ran");
  });

  it("says \"no second agent reviewed\" once when two reasons share it", () => {
    const words = riskWords(rated({ level: "high", reasons: ["no_checks", "no_review_sensitive", "no_review_large"] }, DEPENDENCIES))!;
    expect(words.shown).toEqual(["no checks ran on these changes", "changes dependencies, more than 150 changed lines, and no second agent reviewed"]);
    expect(words.more).toEqual([]);
  });

  it("says every reason in words", () => {
    const reasons = ["no_checks", "review_asked_changes", "no_review_sensitive", "no_review_large", "no_review_last_attempt", "flagged_no_review", "flagged_reviewed", "very_large"] as const;
    const words = riskWords(rated({ level: "high", reasons: [...reasons] }, DEPENDENCIES))!;
    // The reasons that end in "no second agent reviewed" are one, said once.
    expect([...words.shown, ...words.more]).toEqual([
      "no checks ran on these changes",
      "the last review asked for changes",
      "changes dependencies, more than 150 changed lines, the checks passed only on the last allowed attempt, flagged changes, and no second agent reviewed",
      "Reviewer approved; flags not cleared by review",
      "more than 30 files or 800 changed lines",
    ]);
    for (const reason of ["no_review_sensitive", "no_review_large", "no_review_last_attempt"] as const) {
      expect(riskWords(rated({ level: "high", reasons: [reason] }, DEPENDENCIES))!.shown[0]).toMatch(/ and no second agent reviewed$/);
    }
    expect(riskWords(rated({ level: "high", reasons: ["flagged_no_review"] }, DEPENDENCIES))!.shown).toEqual(["flagged changes, with no second agent's review"]);
    expect(reasons.map((reason) => riskWords(rated({ level: "high", reasons: [reason] }, DEPENDENCIES))?.first)).toEqual([
      "no checks ran",
      "review asked for changes",
      "changes dependencies, no review",
      "large change, no review",
      "checks passed on the last attempt, no review",
      "flagged changes, no review",
      "flagged changes, not cleared by review",
      "very large change",
    ]);
  });

  it("names the flags that raise the risk in the reason, and only those", () => {
    const flagged: ChangeSummary = {
      files: 6,
      flags: [
        { kind: "checks_off", count: 2, paths: ["src/receipt/format.js"], more: 0 },
        { kind: "new_packages", count: 1, paths: ["package.json"], more: 0, names: ["left-pad 1.3.0"] },
        { kind: "tests_edited", count: 1, paths: ["src/receipt/format.test.js"], more: 0 },
      ],
    };
    const words = riskWords(rated({ level: "high", reasons: ["flagged_no_review"] }, flagged))!;
    expect(words.shown).toEqual(["checks switched off and a new package, with no second agent's review"]);
    expect(words.first).toBe("checks switched off and a new package, no review");
  });

  it("says why a change was not rated, from the change itself", () => {
    const why = (change: ChangeSummary | undefined) => riskWords(rated({ level: "not_rated", reasons: ["unreadable_change"] }, change))?.shown[0];
    expect(why({ files: 212, unreadable: "binary_only" })).toBe("Tokama could not read the change: binary files only");
    expect(why({ files: 900, unreadable: "too_large" })).toBe("Tokama could not read the change: the change is too large to count");
    expect(why({ files: 0, unreadable: "unknown" })).toBe("Tokama could not read the change");
    expect(why(undefined)).toBe("Tokama could not read the change: this item is from before risk was rated");
    expect(riskWords(rated({ level: "not_rated", reasons: ["unreadable_change"] }))).toMatchObject({ word: "Not rated", first: undefined });
  });

  it("has no words for an item with no risk", () => {
    expect(riskWords(rated(undefined))).toBeUndefined();
  });
});

describe("riskBanner", () => {
  it("says a high risk with its first reason and a risk that was not rated, and nothing for low or none", () => {
    expect(riskBanner(rated({ level: "high", reasons: ["no_review_sensitive", "no_checks"] }, DEPENDENCIES))).toBe("risk high: changes dependencies, no review");
    expect(riskBanner(rated({ level: "not_rated", reasons: ["unreadable_change"] }))).toBe("risk not rated");
    expect(riskBanner(rated({ level: "low", reasons: ["small_checked"] }))).toBeUndefined();
    expect(riskBanner(rated(undefined))).toBeUndefined();
  });
});
