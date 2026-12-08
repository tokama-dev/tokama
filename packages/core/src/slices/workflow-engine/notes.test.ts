import { describe, expect, it } from "vitest";
import { MAX_YOUR_NOTES_TOTAL_CHARS, NOTE_LEFT_OUT, type NoteRecord, type StoredItem, type WorkflowRecord } from "../../kernel/schemas/index.js";
import { noteLinesFor, NOTES_RULE, REVIEWER_NOTES_RULE, saidOf } from "./headline.js";
import { approvesWithNote, givenNotes, noteFacts, noteRecords, notesBlock, stepGetsNotes } from "./notes.js";
import { parseHeadline } from "./summary.js";

const reply = (...lines: string[]) => ["Body of the reply.", "HEADLINE: Did the work.", "POINT: One more thing.", ...lines].join("\n");
const read = (...lines: string[]) => parseHeadline(reply(...lines), false, undefined, true)?.notes;

describe("approvesWithNote", () => {
  it("is true for a plan that changed no file, with no tree or a tree that changes nothing", () => {
    expect(approvesWithNote({ kind: "plan_approval" })).toBe(true);
    expect(approvesWithNote({ kind: "plan_approval", tree: "a".repeat(40), change: { files: 0 } })).toBe(true);
  });

  it("is false for a change to review, a no-change proposal, and every other question", () => {
    expect(approvesWithNote({ kind: "plan_approval", tree: "a".repeat(40), change: { files: 2 } })).toBe(false);
    expect(approvesWithNote({ kind: "plan_approval", tree: "a".repeat(40) })).toBe(false);
    expect(approvesWithNote({ kind: "plan_approval", proposes: "no_change" })).toBe(false);
    expect(approvesWithNote({ kind: "agent_question" })).toBe(false);
  });
});

describe("noteRecords sizes", () => {
  const approved = (text: string) => decision("plan_approval", "approve", text);
  const itemWith = (...decisions: ReturnType<typeof decision>[]) => ({ decisions, steps: [] }) as unknown as StoredItem;
  it("keeps the answers sent with Approve whole up to 2000 characters, and cuts other notes to 600", () => {
    const records = noteRecords(itemWith(approved("x".repeat(1900))), undefined);
    expect(records[0]?.text).toHaveLength(1900);
    const changes = noteRecords(itemWith(decision("plan_approval", "request_changes", "y".repeat(1900))), undefined);
    expect(changes[0]?.text).toHaveLength(600);
  });

  it("keeps all notes within one budget, the newest first; a note the budget has no room for is left out whole, marked, and never one stray character", () => {
    const records = noteRecords(itemWith(...Array.from({ length: 5 }, (_, i) => approved(String(i).repeat(2000)))), undefined);
    expect(records.map((record) => record.text)).toEqual([NOTE_LEFT_OUT, NOTE_LEFT_OUT, "2".repeat(2000), "3".repeat(2000), "4".repeat(2000)]);
    expect(records.map((record) => record.leftOut)).toEqual([true, true, undefined, undefined, undefined]);
    expect(records.filter((record) => record.leftOut === true).every((record) => record.answers.length === 0)).toBe(true);
    expect(records.reduce((sum, record) => sum + record.text.length, 0)).toBeLessThanOrEqual(MAX_YOUR_NOTES_TOTAL_CHARS + 2 * NOTE_LEFT_OUT.length);
  });

  it("leaves a note out when the budget gives it fewer than 200 characters, and cuts it at exactly 200", () => {
    // Three whole answers use 5800 of 6000: 200 are left for the older note.
    const at200 = noteRecords(itemWith(approved("o".repeat(600)), approved("a".repeat(2000)), approved("b".repeat(2000)), approved("c".repeat(1800))), undefined);
    expect(at200[0]?.text).toHaveLength(200);
    expect(at200[0]?.text.startsWith("o".repeat(199))).toBe(true);
    expect(at200[0]?.leftOut).toBeUndefined();
    // One more character used: 199 are left, so the note is left out whole.
    const at199 = noteRecords(itemWith(approved("o".repeat(600)), approved("a".repeat(2000)), approved("b".repeat(2000)), approved("c".repeat(1801))), undefined);
    expect(at199[0]).toMatchObject({ number: 1, text: NOTE_LEFT_OUT, leftOut: true, answers: [] });
    expect(at199[1]?.text).toHaveLength(2000);
  });

  it("keeps a note that fits whole even when little of the budget is left, and leaves out one that does not fit", () => {
    const tooLong = noteRecords(itemWith(approved("o".repeat(50)), approved("a".repeat(2000)), approved("b".repeat(2000)), approved("c".repeat(1990))), undefined);
    expect(tooLong[0]).toMatchObject({ text: NOTE_LEFT_OUT, leftOut: true });
    const fits = noteRecords(itemWith(approved("short"), approved("a".repeat(2000)), approved("b".repeat(2000)), approved("c".repeat(1990))), undefined);
    expect(fits[0]).toMatchObject({ text: "short" });
    expect(fits[0]?.leftOut).toBeUndefined();
  });

  it("asks nothing of a left-out note: no author line in the reviewer's block, and no unchecked fact", () => {
    const records = noteRecords(itemWith(...Array.from({ length: 4 }, (_, i) => approved(String(i).repeat(2000)))), undefined);
    expect(records[0]?.leftOut).toBe(true);
    expect(notesBlock(records, true)?.startsWith(`Note 1 (given at plan):\n${NOTE_LEFT_OUT}\n\nNote 2 (given at plan):\n`)).toBe(true);
    expect(notesBlock(records, true)).not.toContain("wrote no NOTE line for this note");
    const answered = records.map((entry) => (entry.leftOut === true ? entry : { ...entry, answers: [slot("author", answerOf()), slot("reviewer", answerOf())] }));
    expect(noteFacts(answered, withReviewer)).toEqual({ notKept: false, unchecked: false });
  });
});

describe("NOTE lines", () => {
  it("reads number, word, place and what from the four parts", () => {
    expect(read("NOTE: 2 | kept | src/quotes/title.ts:12 | the test at title.test.ts:30 covers it")).toEqual([{ note: 2, kept: true, where: "src/quotes/title.ts:12", what: "the test at title.test.ts:30 covers it" }]);
    expect(read("NOTE: 1 | not kept | src/a.ts:4 | only done items are left out")).toEqual([{ note: 1, kept: false, where: "src/a.ts:4", what: "only done items are left out" }]);
  });

  it("reads the forms agents write: bold, list marks, letter case, a hash or word before the number, a mark before the word", () => {
    for (const line of ["**NOTE:** 1 | kept | a.ts:1 | shown", "- note: #1 | Kept | a.ts:1 | shown", "> NOTE: Note 1 | ✓ kept | a.ts:1 | shown"]) {
      expect(read(line), line).toEqual([{ note: 1, kept: true, where: "a.ts:1", what: "shown" }]);
    }
    expect(read("NOTE: 1 | ✕ not kept | a.ts:1 | shown")?.[0]?.kept).toBe(false);
  });

  it("keeps a `|` inside the last part, and a line without a place has no where", () => {
    expect(read("NOTE: 1 | kept | a.ts:1 | uses a | b")?.[0]?.what).toBe("uses a | b");
    expect(read("NOTE: 1 | kept | the test covers it")).toEqual([{ note: 1, kept: true, what: "the test covers it" }]);
    expect(read("NOTE: 1 | kept | | the test covers it")).toEqual([{ note: 1, kept: true, what: "the test covers it" }]);
  });

  it("reads an escaped pipe with a space on each side as one pipe in its part, not as a separator", () => {
    expect(read("NOTE: 1 | kept | a.ts:1 | ran node --test 2>&1 \\| tail -25")).toEqual([{ note: 1, kept: true, where: "a.ts:1", what: "ran node --test 2>&1 | tail -25" }]);
    expect(read("NOTE: 1 | kept | a.ts:1 | grep 'a\\|b' finds it")?.[0]?.what).toBe("grep 'a\\|b' finds it");
  });

  it("ignores a line with no number, a number below 1, another word, or nothing shown", () => {
    expect(read("NOTE: one | kept | a.ts:1 | x", "NOTE: 0 | kept | a.ts:1 | x", "NOTE: 1 | maybe | a.ts:1 | x", "NOTE: 1 | kept", "NOTE: 1 | kept | a.ts:1 |")).toEqual([]);
  });

  it("takes the last line for a number", () => {
    expect(read("NOTE: 1 | not kept | a.ts:1 | first", "NOTE: 2 | kept | b.ts:2 | other", "NOTE: 1 | kept | a.ts:1 | second")).toEqual([
      { note: 2, kept: true, where: "b.ts:2", what: "other" },
      { note: 1, kept: true, where: "a.ts:1", what: "second" },
    ]);
  });

  it("is read only for a step that was asked for it; the lines are then reply text", () => {
    expect(parseHeadline(reply("NOTE: 1 | kept | a.ts:1 | shown"))?.notes).toEqual([]);
  });

  it("keeps the other block lines working beside it, and prose after the block ends it", () => {
    const parsed = parseHeadline(reply("NOTE: 1 | kept | a.ts:1 | shown", "READ: yes"), false, undefined, true);
    expect(parsed).toMatchObject({ headline: "Did the work.", points: ["One more thing."], readFlag: true, notes: [{ note: 1 }] });
    expect(read("NOTE: 1 | kept | a.ts:1 | shown", "", "And some prose after the block.")).toEqual([]);
  });

  it("noteLinesFor keeps the lines for the notes the step was given and counts the others", () => {
    const parsed = parseHeadline(reply("NOTE: 1 | kept | a.ts:1 | x", "NOTE: 7 | kept | a.ts:1 | y"), false, undefined, true);
    expect(noteLinesFor(parsed, [1, 2])).toEqual({ answers: [{ note: 1, kept: true, where: "a.ts:1", what: "x" }], ignored: 1 });
    expect(noteLinesFor(undefined, [1])).toEqual({ answers: [], ignored: 0 });
  });

  it("saidOf carries the lines exactly when the step was asked, empty when it wrote none", () => {
    const parsed = parseHeadline(reply(), false, undefined, true);
    const context = { approvesText: false, lastOfDocument: false };
    expect(saidOf(parsed, context)?.notes).toBeUndefined();
    expect(saidOf(parsed, { ...context, notes: [] })?.notes).toEqual([]);
  });

  it("the rules name the line and the reviewer's MUST and verdict", () => {
    expect(NOTES_RULE).toContain("NOTE: <number> | <kept or not kept> | <where: a file:line> | <what shows it there>");
    expect(NOTES_RULE).toContain("kept only when every part is");
    expect(REVIEWER_NOTES_RULE).toContain("is a MUST line and your verdict is VERDICT: changes");
    expect(NOTES_RULE).not.toContain("MUST");
    expect(NOTES_RULE).toContain(`"${NOTE_LEFT_OUT}" has no text to judge: write no line for it`);
  });
});

const decision = (kind: string, choice: string, note: string | undefined, stepId = "plan") => ({ kind, stepId, resolved: { choice, at: 1, ...(note !== undefined && { note }) } });
// Only the fields the reader looks at.
const itemWith = (...decisions: ReturnType<typeof decision>[]) => ({ decisions }) as unknown as StoredItem;

describe("which notes an item has", () => {
  it("counts Request changes notes and answers to an agent's question, oldest first, from 1", () => {
    const item = itemWith(
      decision("plan_approval", "request_changes", "Keep the title."),
      decision("agent_question", "reply", "Use the second option."),
      decision("plan_approval", "approve", undefined),
      decision("findings_ready", "reply", "A follow-up question."),
      decision("nothing_changed", "reply", "Try again."),
      decision("plan_approval", "request_changes", "   "),
      decision("plan_approval", "request_changes", "Also the footer.", "build"),
    );
    expect(givenNotes(item)).toEqual([
      { number: 1, text: "Keep the title.", stepId: "plan", source: "request_changes" },
      { number: 2, text: "Use the second option.", stepId: "plan", source: "answer", whole: true },
      { number: 3, text: "Also the footer.", stepId: "build", source: "request_changes" },
    ]);
  });
});

describe("the records of the notes", () => {
  it("keeps the latest 5 notes, with their numbers counted over the whole item, and cuts each to 600 characters", () => {
    const item = itemWith(...Array.from({ length: 7 }, (_, index) => decision("plan_approval", "request_changes", index === 6 ? "x".repeat(1999) : `Note text ${index + 1}.`)));
    const records = noteRecords({ ...item, steps: [] }, undefined);
    expect(records.map((entry) => entry.number)).toEqual([3, 4, 5, 6, 7]);
    expect(records[0]?.text).toBe("Note text 3.");
    expect(records[4]?.text).toHaveLength(600);
    expect(noteRecords({ ...itemWith(), steps: [] }, undefined)).toEqual([]);
  });

  it("records where each note came from: a Request changes note or an answer to a question", () => {
    const item = itemWith(decision("plan_approval", "request_changes", "Keep the title."), decision("agent_question", "reply", "Use the second option.", "build"));
    expect(noteRecords({ ...item, steps: [] }, undefined).map((entry) => [entry.number, entry.source])).toEqual([[1, "request_changes"], [2, "answer"]]);
  });
});

describe("which steps are given the notes", () => {
  const local = { cliId: "ollama" as const, limits: { edit: true } };
  const cloud = { cliId: "claude-code" as const, limits: { edit: true } };
  const reads = { cliId: "ollama" as const, limits: { edit: false } };
  it("gives them to a step that edits, to a step that writes a plan and to every reviewer, not to another step that may not edit", () => {
    expect(stepGetsNotes(local, { doneWhen: "agent finishes", data: "none" }, false, false)).toBe(true);
    expect(stepGetsNotes(reads, { doneWhen: "reviewer approves", data: "none" }, false, false)).toBe(true);
    expect(stepGetsNotes(reads, { doneWhen: "agent finishes", data: "none" }, false, false)).toBe(false);
    expect(stepGetsNotes(local, { doneWhen: "agent finishes", data: "none" }, true, false)).toBe(false);
    expect(stepGetsNotes(reads, { doneWhen: "you approve", data: "none" }, false, true)).toBe(true);
    expect(stepGetsNotes(reads, { doneWhen: "you approve", data: "none" }, true, true)).toBe(false);
  });

  it("gives none to a step whose prompt has no item text: a cloud agent that gets only an approved summary", () => {
    expect(stepGetsNotes(cloud, { doneWhen: "agent finishes", data: "summary-after-approval" }, false, false)).toBe(false);
    expect(stepGetsNotes(cloud, { doneWhen: "reviewer approves", data: "summary-after-approval" }, false, false)).toBe(false);
    expect(stepGetsNotes(cloud, { doneWhen: "you approve", data: "summary-after-approval" }, false, true)).toBe(false);
    expect(stepGetsNotes(cloud, { doneWhen: "agent finishes", data: "repo-and-diff" }, false, false)).toBe(true);
  });
});

const record = (number: number, text: string, answers: NoteRecord["answers"] = []): NoteRecord => ({ number, text, givenAt: "plan", source: "request_changes", answers });
const slot = (by: "planner" | "author" | "reviewer", answer?: NoteRecord["answers"][number]["answer"]): NoteRecord["answers"][number] => ({ by, step: by === "planner" ? "plan" : by === "author" ? "build" : "review", agentId: "builder" as never, ...(answer !== undefined && { answer }) });
const answerOf = (over: Partial<NonNullable<NoteRecord["answers"][number]["answer"]>> = {}) => ({ note: 1, kept: true, where: "a.ts:1", what: "shown", place: "in_change" as const, ...over });
const withReviewer = { steps: [{ doneWhen: "reviewer approves" }] } as unknown as WorkflowRecord;
const withoutReviewer = { steps: [{ doneWhen: "agent finishes" }] } as unknown as WorkflowRecord;

describe("the prompt block and the facts", () => {
  it("numbers each note word for word with the step it was given at; the reviewer also gets the author's line, and only that line", () => {
    const records = [record(1, "Keep the title.", [slot("author", answerOf({ kept: false, what: "only done items" }))]), record(2, "Also the footer.", [slot("author")])];
    expect(notesBlock(records, false)).toBe("Note 1 (given at plan):\nKeep the title.\n\nNote 2 (given at plan):\nAlso the footer.");
    expect(notesBlock(records, true)).toBe(
      "Note 1 (given at plan):\nKeep the title.\nbuild wrote: NOTE: 1 | not kept | a.ts:1 | only done items\n\nNote 2 (given at plan):\nAlso the footer.\nbuild wrote no NOTE line for this note.",
    );
    expect(notesBlock([], true)).toBeUndefined();
  });

  it("leaves out the author's line, and the no-line sentence, for a step in skip; the note itself stays", () => {
    const records = [record(1, "Keep the title.", [slot("author", answerOf())]), record(2, "Also the footer.", [slot("author")])];
    expect(notesBlock(records, true, new Set(["build"]))).toBe("Note 1 (given at plan):\nKeep the title.\n\nNote 2 (given at plan):\nAlso the footer.");
    expect(notesBlock(records, true, new Set(["other"]))).toBe(notesBlock(records, true));
  });

  it("rates: not kept by either agent; unchecked when the second agent has no line, no place or no such place; no notes means no facts", () => {
    expect(noteFacts([], withReviewer)).toBeUndefined();
    const both = [record(1, "n", [slot("author", answerOf()), slot("reviewer", answerOf())])];
    expect(noteFacts(both, withReviewer)).toEqual({ notKept: false, unchecked: false });
    expect(noteFacts([record(1, "n", [slot("author", answerOf({ kept: false })), slot("reviewer", answerOf())])], withReviewer)).toEqual({ notKept: true, unchecked: false });
    expect(noteFacts([record(1, "n", [slot("author", answerOf()), slot("reviewer", answerOf({ kept: false }))])], withReviewer)).toEqual({ notKept: true, unchecked: false });
    expect(noteFacts([record(1, "n", [slot("author", answerOf()), slot("reviewer")])], withReviewer)).toEqual({ notKept: false, unchecked: true });
    expect(noteFacts([record(1, "n", [slot("author", answerOf())])], withReviewer)).toEqual({ notKept: false, unchecked: true });
    const noPlace = answerOf({ place: undefined, where: undefined });
    expect(noteFacts([record(1, "n", [slot("author", answerOf()), slot("reviewer", noPlace)])], withReviewer)?.unchecked).toBe(true);
    expect(noteFacts([record(1, "n", [slot("author", answerOf()), slot("reviewer", answerOf({ place: "not_found" }))])], withReviewer)?.unchecked).toBe(true);
    expect(noteFacts([record(1, "n", [slot("author", answerOf()), slot("reviewer", answerOf({ place: "outside_change" }))])], withReviewer)?.unchecked).toBe(false);
  });

  it("a planner's line is shown, never scored: not kept or no answer from the plan changes no fact, and the plan's line is not in the reviewer's block", () => {
    const planned = (plan: ReturnType<typeof slot>) => [record(1, "n", [plan, slot("author", answerOf()), slot("reviewer", answerOf())])];
    expect(noteFacts(planned(slot("planner", answerOf({ kept: false, place: "found" }))), withReviewer)).toEqual({ notKept: false, unchecked: false });
    expect(noteFacts(planned(slot("planner")), withReviewer)).toEqual({ notKept: false, unchecked: false });
    // With no author and no reviewer answer the plan's line does not stand in for them.
    expect(noteFacts([record(1, "n", [slot("planner", answerOf({ place: "found" }))])], withoutReviewer)?.unchecked).toBe(true);
    expect(notesBlock(planned(slot("planner", answerOf({ kept: false }))), true)).toBe("Note 1 (given at plan):\nn\nbuild wrote: NOTE: 1 | kept | a.ts:1 | shown");
  });

  it("with no reviewer step the author's own line counts as the second agent", () => {
    expect(noteFacts([record(1, "n", [slot("author", answerOf())])], withoutReviewer)).toEqual({ notKept: false, unchecked: false });
    expect(noteFacts([record(1, "n", [slot("author")])], withoutReviewer)).toEqual({ notKept: false, unchecked: true });
  });
});
