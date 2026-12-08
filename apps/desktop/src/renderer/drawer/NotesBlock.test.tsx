// @vitest-environment happy-dom
// The "Your notes" block and the words around it: the model, the result card and the commit approval.
import type { Decision, ItemRecord, Setup } from "@tokama/core";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setup } from "../testing/drawer.js";
import { NeedsYou } from "./DecisionCard.js";
import { measuredRows } from "./measured-view.js";
import { ResultCard } from "./ResultCard.js";
import { MARKS, notesView, resultView } from "./result-view.js";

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
const squash = (el: Element | null | undefined) => (el?.textContent ?? "").replace(/\s+/g, " ").trim();
const click = (el: Element | null | undefined) => act(async () => (el as HTMLElement).click());

type NoteRecord = NonNullable<ItemRecord["notes"]>[number];
type Answer =NonNullable<NoteRecord["answers"][number]["answer"]>;
const answer = (over: Partial<Answer> = {}): Answer => ({ note: 1, kept: true, where: "src/export/orders-csv.ts:41", what: "only the CSV writer is changed", place: "in_change", ...over });
const slot = (by: "author" | "reviewer", given?: Answer) => ({ by, step: by === "author" ? "Build" : "Review", agentId: by === "author" ? "local-builder" : "reviewer", ...(given !== undefined && { answer: given }) }) as NoteRecord["answers"][number];
const note = (answers: NoteRecord["answers"], over: Partial<NoteRecord> = {}): NoteRecord => ({ number: 1, text: "Change only the receipt total. Leave the CSV export as it is.", givenAt: "Plan", source: "request_changes", answers, ...over }) as NoteRecord;

const attempt = (over: Record<string, unknown> = {}) => ({ attempt: 1, result: "passed", checks: [], ...over });
const steps = [
  { name: "Plan", stage: "working", state: "passed", agentId: "architect", data: "repo-and-diff", doneWhen: "you approve", attempts: [attempt()] },
  { name: "Build", stage: "working", state: "passed", agentId: "local-builder", data: "none", doneWhen: "agent finishes", attempts: [attempt({ said: { source: "headline", headline: "Receipt total now includes tax.", points: [], morePoints: 0, bodyBytes: 90 } })] },
  { name: "Run checks", stage: "working", state: "passed", data: "none", doneWhen: "checks pass", attempts: [attempt({ checks: [{ command: "pnpm test", passed: true, exitCode: 0 }] })] },
  { name: "Review", stage: "review", state: "passed", agentId: "reviewer", data: "repo-and-diff", doneWhen: "reviewer approves", attempts: [attempt()] },
];
const done = (over: Record<string, unknown> = {}): ItemRecord =>
  ({
    schemaVersion: 1,
    id: "item_1a2b3c4d-0031-4a1b-8c1d-000000000031",
    kind: "task",
    workflowId: "builtin/plan-and-build",
    title: "Include tax in the receipt total",
    text: "",
    repoIds: ["orders-api"],
    privacy: "local_and_cloud",
    state: "done",
    createdAt: 1_760_000_000_000,
    steps,
    outcome: { kind: "done" },
    change: { files: 4, added: 34, removed: 8 },
    ...over,
  }) as unknown as ItemRecord;

const bothKept = done({ notes: [note([slot("author", answer()), slot("reviewer", answer({ where: "src/export/orders-json.test.ts:58", what: "the JSON export test passes unchanged", place: "outside_change" }))])], risk: { level: "low", reasons: ["small_checked_reviewed"] } });
const builderNotKept = done({ notes: [note([slot("author", answer({ kept: false, where: "src/export/csv.ts:88", what: "the export reads the new total" })), slot("reviewer", answer())])], risk: { level: "high", reasons: ["note_not_kept"] } });
// Both agents were asked and wrote no NOTE line.
const unanswered = done({ notes: [note([slot("author"), slot("reviewer")])], risk: { level: "high", reasons: ["note_unchecked"] } });

describe("the notes of an item, as the card says them", () => {
  it("gives a mark and a word to each answer, and Tokama's own words for each place", () => {
    const view = notesView(
      done({
        notes: [
          note([slot("author", answer({ place: "in_change" })), slot("reviewer", answer({ place: "outside_change" }))]),
          note([slot("author", answer({ kept: false, place: "not_found", where: "src/gone.ts:9" })), slot("reviewer")], { number: 2, text: "Keep the fixture." }),
        ],
      }),
      setup,
    )!;
    expect(view.map((one) => one.lines.map((line) => [line.agent, line.mark.symbol, line.word, line.place]))).toEqual([
      [["Local builder", "✓", "kept", "place found, in the change"], ["Reviewer", "✓", "kept", "place found, outside the change"]],
      [["Local builder", "✕", "not kept", "place not found in the code"], ["Reviewer", "○", "did not answer", undefined]],
    ]);
    expect(view[1]).toMatchObject({ number: 2, text: "Keep the fixture.", givenAt: "Plan" });
  });

  it("is absent for an item without a note", () => {
    expect(notesView(done(), setup)).toBeUndefined();
    expect(notesView(done({ notes: [] }), setup)).toBeUndefined();
    expect(resultView(done(), setup).notes).toBeUndefined();
  });

  it("adds to the Reviewed row what the Reviewer said of the note, and nothing for an item without one", () => {
    const reviewed = (record: ItemRecord) => resultView(record, setup).rows.find((row) => row.key === "reviewed")?.text;
    expect(reviewed(done())).toBe("Reviewer approved");
    expect(reviewed(bothKept)).toBe("Reviewer approved · says your note was kept");
    expect(reviewed(unanswered)).toBe("Reviewer approved · did not check your note");
    // A place Tokama could not find is no check.
    expect(reviewed(done({ notes: [note([slot("author", answer()), slot("reviewer", answer({ place: "not_found" }))])] }))).toBe("Reviewer approved · did not check your note");
    expect(reviewed(done({ notes: [note([slot("author", answer())])] }))).toBe("Reviewer approved · did not check your note");
    // The Risk row says it when any line says not kept, whoever wrote it.
    expect(reviewed(builderNotKept)).toBe("Reviewer approved");
    expect(reviewed(done({ notes: [note([slot("author"), slot("reviewer", answer({ kept: false }))])] }))).toBe("Reviewer approved");
  });

  it("has no notes view when no agent was asked about any note (a reply to an Ask item's question)", () => {
    expect(resultView(done({ notes: [note([])] }), setup).notes).toBeUndefined();
    expect(resultView(done({ notes: [note([slot("author")])] }), setup).notes).toHaveLength(1);
  });

  it("leaves the Reviewed row of a workflow with no review step as it was", () => {
    const quick = done({ steps: steps.slice(0, 3), notes: [note([slot("author", answer())])] });
    expect(resultView(quick, setup).rows.find((row) => row.key === "reviewed")?.text).toBe("Plan and build has no review step");
  });
});

describe("the result card", () => {
  const show = (record: ItemRecord) => {
    const bridge = { query: vi.fn(() => Promise.resolve({ ok: false, error: { code: "not_found", message: "no output" } })), command: vi.fn() } as never;
    act(() => root.render(<ResultCard bridge={bridge} item={record} setup={setup} usage={undefined} full={false} columns={false} onReadMore={() => undefined} onRead={() => undefined} onShowChecks={() => undefined} onShowChecksAt={() => undefined} onShowFlag={() => undefined} onOpenLog={() => undefined} />));
  };
  const risk = () => squash($$(".rc-row").find((row) => row.querySelector("dt")?.textContent === "Risk"));

  it("shows the note, who said what with a mark and a word, and Tokama's grey line under each place", () => {
    show(bothKept);
    const block = $(".rc-notes")!;
    expect(squash(block.querySelector(".rc-who"))).toBe("Your notes1");
    expect(squash(block.querySelector(".rc-note-given"))).toBe("You wrote · given at Plan");
    expect(squash(block.querySelector(".rc-note-text"))).toBe("“Change only the receipt total. Leave the CSV export as it is.”");
    expect($$(".rc-note-claim").map(squash)).toEqual([
      "Local builder says ✓ kept · src/export/orders-csv.ts:41 · only the CSV writer is changed",
      "Reviewer says ✓ kept · src/export/orders-json.test.ts:58 · the JSON export test passes unchanged",
    ]);
    expect($$(".rc-note-place").map(squash)).toEqual(["Tokama: place found, in the change", "Tokama: place found, outside the change"]);
    expect(risk()).toBe("RiskLow · 42 changed lines, checks passed, a second agent approved");
    expect(squash($$(".rc-row").find((row) => row.querySelector("dt")?.textContent === "Reviewed"))).toContain("Reviewer approved · says your note was kept");
    // It follows the Reviewer's words and the Builder's: after them in the main column.
    expect(block.closest(".rc-main")).not.toBeNull();
  });

  it("labels an answer to an agent's question as an answer to that agent, and a Request changes note as a note", () => {
    show(done({ notes: [note([slot("author", answer())], { givenAt: "Build", source: "answer" })] }));
    expect(squash($(".rc-note-given"))).toBe("You answered the Local builder · at Build");
    // The step is gone from the item: the label does not guess the agent.
    show(done({ notes: [note([slot("author", answer())], { givenAt: "Earlier step", source: "answer" })] }));
    expect(squash($(".rc-note-given"))).toBe("You answered · at Earlier step");
    show(bothKept);
    expect(squash($(".rc-note-given"))).toBe("You wrote · given at Plan");
  });

  it("says ✕ not kept in red with its word, and High with the one who said it", () => {
    show(builderNotKept);
    expect($$(".rc-note-claim").map(squash)[0]).toBe("Local builder says ✕ not kept · src/export/csv.ts:88 · the export reads the new total");
    expect($(".rc-note-claim .rc-mark")?.getAttribute("data-tone")).toBe("fail");
    expect(risk()).toContain("High · Local builder says your note was not kept");
  });

  it("says ○ did not answer for an agent that wrote no line, and High, with no 'review passed' anywhere", () => {
    show(unanswered);
    expect($$(".rc-note-claim").map(squash)).toEqual(["Local builder ○ did not answer", "Reviewer ○ did not answer"]);
    expect($(".rc-note-place")).toBeNull();
    expect(risk()).toContain("High · no second agent checked your note");
    expect(squash($$(".rc-row").find((row) => row.querySelector("dt")?.textContent === "Reviewed"))).toContain("Reviewer approved · did not check your note");
    for (const text of [container.textContent ?? "", ...$$("[title]").map((el) => el.getAttribute("title") ?? "")]) expect(text).not.toMatch(/review passed|review's passed|agent's review/i);
  });

  it("cuts a long note to two lines and shows all of it on a click", async () => {
    const long = "Keep the CSV export as it is. ".repeat(20).trim();
    show(done({ notes: [note([slot("author", answer())], { text: long })] }));
    const text = $(".rc-note-text")!;
    expect(text.getAttribute("aria-expanded")).toBe("false");
    expect(text.textContent).toBe(`“${long}”`);
    await click(text);
    expect($(".rc-note-text")?.getAttribute("aria-expanded")).toBe("true");
    expect($(".rc-note-text")?.getAttribute("data-open")).toBe("true");
  });

  it("says in words that a note over the notes limit was left out, with no answer lines and no click-to-open text", () => {
    const leftOut = note([], { number: 1, text: "left out: over the notes limit", leftOut: true });
    const kept = note([slot("author", answer({ note: 2 })), slot("reviewer", answer({ note: 2 }))], { number: 2, text: "Keep the CSV export as it is." });
    const record = done({ notes: [leftOut, kept] });
    expect(notesView(record, setup)?.map((one) => [one.number, one.leftOut, one.lines.length])).toEqual([[1, true, 0], [2, false, 2]]);
    show(record);
    const items = $$(".rc-note");
    expect(items).toHaveLength(2);
    // The marker has the card's warning mark beside the words.
    expect(squash(items[0]!.querySelectorAll(".rc-note-given")[1])).toBe(`${MARKS.warn.symbol} left out: over the notes limit`);
    expect(items[0]!.querySelector(".rc-note-text")).toBeNull();
    expect(items[0]!.querySelector(".rc-note-claim")).toBeNull();
    expect(items[1]!.querySelectorAll(".rc-note-claim")).toHaveLength(2);
    // The Reviewed row judges only the notes that were sent, and says one was not.
    const reviewedRow = () => squash($$(".rc-row").find((row) => row.querySelector("dt")?.textContent === "Reviewed"));
    expect(reviewedRow()).toContain("Reviewer approved · says your note was kept · 1 note was not sent");
    show(done({ notes: [leftOut, { ...leftOut, number: 3 }, kept] }));
    expect(reviewedRow()).toContain("says your note was kept · 2 notes were not sent");
  });

  it("renders agent text as text, never as HTML", () => {
    show(done({ notes: [note([slot("author", answer({ what: "<img src=x onerror=alert(1)>" }))], { text: "<b>bold</b> note" })] }));
    expect($(".rc-notes img")).toBeNull();
    expect($(".rc-notes b")).toBeNull();
    expect($(".rc-note-claim")?.textContent).toContain("<img src=x onerror=alert(1)>");
  });

  it("has no block for an item without a note", () => {
    show(done({ risk: { level: "low", reasons: ["small_checked_reviewed"] } }));
    expect($(".rc-notes")).toBeNull();
    expect(risk()).toBe("RiskLow · 42 changed lines, checks passed, a second agent approved");
  });
});

describe("the plan approval", () => {
  const planDecision = { id: "decision_aaaaaaaa-0000-4000-8000-000000000003", kind: "plan_approval", stepIndex: 0, question: "Build it this way?", choices: [{ id: "approve", label: "Approve and start Build" }, { id: "request_changes", label: "Change the plan…" }, { id: "stop", label: "Stop" }] } as unknown as Decision;
  const planner = (given?: Answer) => ({ by: "planner", step: "Plan", agentId: "architect", ...(given !== undefined && { answer: given }) }) as NoteRecord["answers"][number];
  const planAnswer = (over: Partial<Answer> = {}): Answer => answer({ where: "src/orders/cancel.ts:57", what: "the plan adds a flag to the cancel response", place: "found", ...over });
  const planned = (over: Record<string, unknown>) =>
    ({
      id: "item_1a2b3c4d-0033-4a1b-8c1d-000000000033",
      state: "needs_you",
      repoIds: ["orders-api"],
      steps: [
        {
          name: "Plan",
          stage: "working",
          state: "needs_you",
          agentId: "architect",
          data: "none",
          doneWhen: "you approve",
          attempts: [
            { attempt: 1, result: "passed", checks: [], said: { source: "headline", headline: "Hold stock for 30 minutes.", points: [], morePoints: 0, bodyBytes: 40, readMinutes: 1, plan: { choices: [{ open: "Hold time", picked: "30 minutes" }], moreChoices: 0, reach: [{ kind: "files", value: "2 files" }], risks: ["A new flag."], moreRisks: 0 } } },
          ],
        },
      ],
      decision: planDecision,
      ...over,
    }) as unknown as ItemRecord;
  const show = (record: ItemRecord, full = false) =>
    act(() => root.render(<NeedsYou item={record} setup={setup} decision={planDecision} busy={false} output={undefined} full={full} changedFiles={false} onRead={undefined} onShowDiff={() => undefined} onShowChecksTab={() => undefined} onShowFlag={() => undefined} onChoose={() => undefined} />));

  it("shows the plan's line under the plan, before the buttons: the note, ✕ not kept with its word, and Tokama's words for the place", () => {
    show(planned({ notes: [note([planner(planAnswer({ kept: false }))])] }));
    const block = $(".plan-card .rc-notes")!;
    expect(block).not.toBeNull();
    expect(squash(block.querySelector(".rc-who"))).toBe("Your notes1");
    expect(squash(block.querySelector(".rc-note-text"))).toBe("“Change only the receipt total. Leave the CSV export as it is.”");
    expect($$(".rc-note-claim").map(squash)).toEqual(["Architect says ✕ not kept · src/orders/cancel.ts:57 · the plan adds a flag to the cancel response"]);
    expect($$(".rc-note-place").map(squash)).toEqual(["Tokama: place found"]);
    expect($(".rc-mark[data-tone=fail]")).not.toBeNull();
    // Under the plan, above the buttons.
    expect(block.compareDocumentPosition($(".plan-card .choices")!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(block.compareDocumentPosition($(".plan-reach")!) & Node.DOCUMENT_POSITION_PRECEDING).toBeTruthy();
  });

  it("says ✓ kept, and ○ did not answer for a plan that wrote no line", () => {
    show(planned({ notes: [note([planner(planAnswer())])] }));
    expect($$(".rc-note-claim").map(squash)).toEqual(["Architect says ✓ kept · src/orders/cancel.ts:57 · the plan adds a flag to the cancel response"]);
    expect($(".rc-mark[data-tone=fail]")).toBeNull();
    show(planned({ notes: [note([planner()])] }));
    expect($$(".rc-note-claim").map(squash)).toEqual(["Architect ○ did not answer"]);
    expect($$(".rc-note-place")).toHaveLength(0);
  });

  it("shows the block also for a plan whose agent wrote no plan lines", () => {
    const record = planned({ notes: [note([planner(planAnswer({ place: "not_found" }))])] });
    const attempt = record.steps[0]!.attempts![0]!;
    show({ ...record, steps: [{ ...record.steps[0]!, attempts: [{ ...attempt, said: { ...attempt.said!, plan: undefined } }] }] } as ItemRecord);
    expect($(".plan-card")).toBeNull();
    expect($$(".rc-note-place").map(squash)).toEqual(["Tokama: place not found in the code"]);
  });

  it("shows no block for a plan with no note, with a note nobody answered, or in the full view; the lines of the agents that edited and reviewed stay off it", () => {
    show(planned({}));
    expect($(".rc-notes")).toBeNull();
    show(planned({ notes: [note([])] }));
    expect($(".rc-notes")).toBeNull();
    show(planned({ notes: [note([planner(planAnswer())])] }), true);
    expect($(".rc-notes")).toBeNull();
    show(planned({ notes: [note([planner(planAnswer({ what: "from the plan" })), slot("author", answer({ what: "from the build" })), slot("reviewer", answer({ what: "from the review" }))])] }));
    expect($$(".rc-note-claim").map(squash)).toEqual(["Architect says ✓ kept · src/orders/cancel.ts:57 · from the plan"]);
  });

  it("shows only the planner's lines of the step the decision is about", () => {
    const earlier = { ...planner(planAnswer({ what: "from an earlier plan step" })), step: "Draft" } as NoteRecord["answers"][number];
    show(planned({ notes: [note([earlier])] }));
    expect($(".rc-notes")).toBeNull();
    show(planned({ notes: [note([earlier])] }), true);
    expect($(".rc-notes")).toBeNull();
    expect(squash($(".needs-you"))).not.toContain("Planner");
    expect(notesView(planned({ notes: [note([earlier])] }), setup, "plan")).toHaveLength(1);
    expect(notesView(planned({ notes: [note([earlier])] }), setup, "plan", "Plan")).toBeUndefined();
  });

  it("says in one line in the full view when the planner did not keep a note or did not answer, and never shows the block", () => {
    const warning = () => $$(".needs-you-why").map(squash);
    show(planned({ notes: [note([planner(planAnswer({ kept: false }))])] }), true);
    expect(warning()).toEqual(["! Planner: your note not kept"]);
    expect($(".rc-notes")).toBeNull();
    show(planned({ notes: [note([planner()])] }), true);
    expect(warning()).toEqual(["○ Planner did not answer your note"]);
    show(planned({ notes: [note([planner(planAnswer())])] }), true);
    expect(warning()).toEqual([]);
    show(planned({}), true);
    expect(warning()).toEqual([]);
  });

  it("keeps a plan's line out of the result card and of the Reviewed and Risk words", () => {
    const record = done({ notes: [note([planner(planAnswer({ kept: false })), slot("author", answer()), slot("reviewer", answer())])], risk: { level: "low", reasons: ["small_checked_reviewed"] } });
    expect(notesView(record, setup, "plan")?.[0]?.lines.map((line) => [line.agent, line.word, line.place])).toEqual([["Architect", "not kept", "place found"]]);
    expect(notesView(record, setup)?.[0]?.lines.map((line) => line.agent)).toEqual(["Local builder", "Reviewer"]);
    expect(resultView(record, setup).rows.find((row) => row.key === "reviewed")?.text).toBe("Reviewer approved · says your note was kept");
    expect(notesView(done({ notes: [note([slot("author", answer())])] }), setup, "plan")).toBeUndefined();
  });
});

describe("the commit approval", () => {
  const decision = { id: "decision_aaaaaaaa-0000-4000-8000-000000000002", kind: "plan_approval", stepIndex: 0, question: "Commit this change?", hasDiff: true, choices: [{ id: "approve", label: "Approve and commit" }] } as unknown as Decision;
  const waiting = (over: Record<string, unknown>) =>
    ({
      id: "item_1a2b3c4d-0032-4a1b-8c1d-000000000032",
      state: "needs_you",
      repoIds: ["orders-api"],
      steps: [{ name: "Change", stage: "working", state: "needs_you", agentId: "local-builder", data: "none", attempts: [{ attempt: 1, result: "passed", checks: [{ command: "pnpm test", passed: true, exitCode: 0 }], said: { source: "headline", headline: "Tax is added.", points: [], morePoints: 0, bodyBytes: 40 } }] }],
      change: { files: 4, added: 34, removed: 8 },
      decision,
      ...over,
    }) as unknown as ItemRecord;
  const show = (record: ItemRecord) => act(() => root.render(<NeedsYou item={record} setup={{ repos: [{ id: "orders-api", checks: [] }], agents: setup.agents } as unknown as Setup} decision={decision} busy={false} output={undefined} full={false} changedFiles onRead={undefined} onShowDiff={() => undefined} onShowChecksTab={() => undefined} onShowFlag={() => undefined} onChoose={() => undefined} />));

  it("shows the same block, and the Risk row with the new words", () => {
    const record = waiting({ notes: [note([slot("author", answer({ kept: false })), slot("reviewer")])], risk: { level: "high", reasons: ["note_not_kept"] } });
    show(record);
    expect($$(".rc-note-claim").map(squash)).toEqual(["Local builder says ✕ not kept · src/export/orders-csv.ts:41 · only the CSV writer is changed", "Reviewer ○ did not answer"]);
    expect(squash($$(".measure .rc-row").at(-1))).toContain("High · Local builder says your note was not kept");
    expect(measuredRows(record, { stepIndex: 0 }).at(-1)?.text).toBe("High · The agent that edited says your note was not kept");
  });

  it("adds the Reviewed row to the measured rows, with the note words, when the workflow has a review step", () => {
    const reviewer = { name: "Review", stage: "reviewing", state: "passed", agentId: "reviewer", data: "none", doneWhen: "reviewer approves" };
    const base = waiting({ notes: [note([slot("author", answer({ kept: true })), slot("reviewer")])], risk: { level: "high", reasons: ["note_unchecked"] } });
    const record = { ...base, steps: [...base.steps, reviewer] } as unknown as ItemRecord;
    const rows = measuredRows(record, { stepIndex: 0 });
    expect(rows.map((row) => row.label)).toEqual(["Checks", "Reviewed", "Changed", "Risk"]);
    expect(rows[1]?.text).toMatch(/approved · did not check your note$/);
    expect(measuredRows(base, { stepIndex: 0 }).map((row) => row.label)).toEqual(["Checks", "Changed", "Risk"]);
  });

  it("shows no block for an item without a note", () => {
    show(waiting({ risk: { level: "low", reasons: ["small_checked"] } }));
    expect($(".rc-notes")).toBeNull();
    expect(squash($$(".measure .rc-row").at(-1))).toBe("RiskLow · 42 changed lines, checks passed, no review step");
  });
});
