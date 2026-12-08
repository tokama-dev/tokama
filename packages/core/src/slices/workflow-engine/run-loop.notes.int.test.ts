import { describe, expect, it } from "vitest";
import { parseWorkflowRecord, type ItemId } from "../../kernel/schemas/index.js";
import type { Agent } from "../config/index.js";
import { itemRisk } from "./item-risk.js";
import { noteRecords } from "./notes.js";
import { VERDICT_RULE } from "./verdict.js";
import { agent, AGENTS, engine, FIXED, item, NORTHWIND_LOGS, northwindLogs, openDecision, QUIET_CHECKED, SLOW, start, useRunLoopFixture, withMcp, workflow } from "./testing/run-loop-fixture.js";
import { edits, fakeRuntime, says } from "./testing/fake-runtime.js";

// The engineer's notes: a note typed at plan approval reaches the step that builds and the one that
// reviews, word for word; each is asked for a NOTE line; Tokama checks the place it names; the risk
// follows the lines. The three replays are the shape of a real case where the change went against
// the note, the Reviewer said it was kept, and the card said Low.

useRunLoopFixture();

const NOTE = "Keep Quote status lines in their title (leave Quote items out of this change).";
const agents: Record<string, Agent> = { ...AGENTS, architect: agent("architect", false) };
const PLAN_BUILD_REVIEW = () => workflow([{ id: "plan", agentId: "architect", doneWhen: "you approve", maxAttempts: 3 }, QUIET_CHECKED, { id: "review", agentId: "reviewer", doneWhen: "reviewer approves" }]);

const BUILT = "Quote items are not touched.";
const kept = (where: string, what = BUILT) => `NOTE: 1 | kept | ${where} | ${what}`;
const approves = (...lines: string[]) => ["Looks fine.", "HEADLINE: Reads well.", ...lines, "VERDICT: approve"].join("\n");
const built = (...lines: string[]) => ["Done.", "HEADLINE: Fixed the app.", "POINT: Quote items show the new title.", ...lines].join("\n");

/** Plan, a Request changes note at the plan approval, Plan again, approve, Build, Review: the whole item with the fake agents. */
async function runWithNote(buildReply: string, reviewReply: string, planReply = "Plan.\nHEADLINE: Plan two.") {
  const lines: string[] = [];
  const architect = fakeRuntime([says("Plan.\nHEADLINE: Plan one."), says(planReply)]);
  const builder = fakeRuntime([edits(FIXED, buildReply)]);
  const reviewer = fakeRuntime([says(reviewReply)]);
  const loop = engine(builder, { agent: (_repo, id) => agents[id], runtime: (a) => (a.id === "architect" ? architect : a.id === "reviewer" ? reviewer : builder), log: (text) => lines.push(text) });
  const id = await start(loop, PLAN_BUILD_REVIEW());
  const resolved = await loop.resolveDecision(id, openDecision(id)!.id, "request_changes", NOTE);
  if (!resolved.ok) throw new Error(resolved.error.message);
  await loop.settled(id);
  const approved = await loop.resolveDecision(id, openDecision(id)!.id, "approve");
  if (!approved.ok) throw new Error(approved.error.message);
  await loop.settled(id);
  return { id, architect, builder, reviewer, lines };
}

const workflowOf = (id: ItemId) => {
  const record = parseWorkflowRecord(item(id).workflow.record);
  return record.ok ? record.value : undefined;
};
const riskOf = (id: ItemId) => itemRisk(item(id), workflowOf(id)).risk;
const said = (id: ItemId, step: string) => item(id).steps.find((s) => s.id === step)?.attempts.at(-1)?.said;

describe("run loop: the engineer's notes", () => {
  it("a note typed at plan approval reaches the next plan attempt, Build and Review word for word, numbered, with the rule; the first plan attempt has no notes and gets no block", SLOW, async () => {
    const { id, architect, builder, reviewer } = await runWithNote(built(kept("app.txt:1")), approves(kept("app.txt:1", "The fixed line is the only change.")));
    expect(item(id).state).toBe("done");
    const build = builder.calls[0]!.request.prompt;
    expect(build).toContain('name="your notes"');
    expect(build).toContain(`Note 1 (given at plan):\n${NOTE}`);
    expect(build).toContain("NOTE: <number> | <kept or not kept> | <where: a file:line> | <what shows it there>");
    expect(build).not.toContain("wrote: NOTE:");
    expect(build).not.toContain("When your reply is a plan");
    // The plan step does not edit, yet it writes the plan the note is judged against: its first attempt has no notes and no block.
    expect(architect.calls[0]!.request.prompt).not.toContain('name="your notes"');
    expect(architect.calls[0]!.request.prompt).not.toContain("NOTE: <number>");
    // The next plan attempt gets the block, the rule and the plan sentence of it, and still the feedback of its own Request changes.
    const replan = architect.calls[1]!.request.prompt;
    expect(replan).toContain('name="your notes"');
    expect(replan).toContain(`Note 1 (given at plan):\n${NOTE}`);
    expect(replan).toContain("NOTE: <number> | <kept or not kept> | <where: a file:line> | <what shows it there>");
    expect(replan).toContain("When your reply is a plan and you change no file, judge each note against the plan as you wrote it: a note is kept only when a builder who follows the plan to the letter keeps it.");
    expect(replan).toContain("For code the plan adds, name the existing line the new code will be called from.");
    expect(replan).not.toContain("wrote: NOTE:");
    expect(replan).toContain(`You asked for changes:\n${NOTE}`);
    const review = reviewer.calls[0]!.request.prompt;
    expect(review).toContain(`Note 1 (given at plan):\n${NOTE}`);
    // The reviewer sees the author's NOTE line under the note, and of the rest only its headline and POINT lines, in the builder's points block.
    expect(review).toContain(`build wrote: NOTE: 1 | kept | app.txt:1 | ${BUILT}`);
    expect(review).toContain(`HEADLINE: Fixed the app.\nPOINT: Quote items show the new title.\n`);
    expect(review.match(new RegExp(`NOTE: 1 \\| kept \\| app.txt:1 \\| ${BUILT}`, "g"))).toHaveLength(1);
    // The verdict rule stays the last of the rules.
    expect(review.indexOf("NOTE: <number>")).toBeGreaterThan(-1);
    expect(review.indexOf("NOTE: <number>")).toBeLessThan(review.indexOf(VERDICT_RULE.trim()));
    expect(review).toContain("A note that is not kept is a MUST line");
  });

  it("replay (c): both agents say kept with real places, so the risk is Low and the record holds both lines with their places", SLOW, async () => {
    const { id } = await runWithNote(built(kept("app.txt:1")), approves(kept("app.txt:1", "The fixed line is the only change.")));
    expect(said(id, "build")?.notes).toEqual([{ note: 1, kept: true, where: "app.txt:1", what: BUILT, place: "in_change" }]);
    expect(said(id, "review")?.notes).toEqual([{ note: 1, kept: true, where: "app.txt:1", what: "The fixed line is the only change.", place: "in_change" }]);
    expect(riskOf(id)).toEqual({ level: "low", reasons: ["small_checked_reviewed"] });
    expect(noteRecords(item(id), workflowOf(id))).toEqual([
      {
        number: 1,
        text: NOTE,
        givenAt: "plan",
        source: "request_changes",
        answers: [
          // The plan wrote no NOTE line: shown as no answer, never rated.
          { by: "planner", step: "plan", agentId: "architect" },
          { by: "author", step: "build", agentId: "builder", answer: { note: 1, kept: true, where: "app.txt:1", what: BUILT, place: "in_change" } },
          { by: "reviewer", step: "review", agentId: "reviewer", answer: { note: 1, kept: true, where: "app.txt:1", what: "The fixed line is the only change.", place: "in_change" } },
        ],
      },
    ]);
  });

  it("replay (b): the Builder says not kept and the Reviewer approves with kept: High, and both lines are on the record", SLOW, async () => {
    const { id } = await runWithNote(built("NOTE: 1 | not kept | app.txt:1 | Quote items that end done get the new title too."), approves(kept("app.txt:1", "Quote items are left out.")));
    expect(riskOf(id)).toEqual({ level: "high", reasons: ["note_not_kept"] });
    const [record] = noteRecords(item(id), workflowOf(id));
    expect(record?.answers.map((slot) => [slot.by, slot.answer?.kept])).toEqual([["planner", undefined], ["author", false], ["reviewer", true]]);
  });

  it("replay (a): no NOTE lines at all: High, no second agent checked the note; both attempts record an empty list and the log counts the missing line per model", SLOW, async () => {
    const { id, lines } = await runWithNote(built(), approves());
    expect(said(id, "build")?.notes).toEqual([]);
    expect(said(id, "review")?.notes).toEqual([]);
    expect(riskOf(id)).toEqual({ level: "high", reasons: ["note_unchecked"] });
    expect(lines.filter((line) => line.includes("note lines of step"))).toEqual([expect.stringContaining("(qwen3-coder): 0 of 1 notes answered"), expect.stringContaining("(qwen3-coder): 0 of 1 notes answered"), expect.stringContaining("(qwen3-coder): 0 of 1 notes answered")]);
    const [record] = noteRecords(item(id), workflowOf(id));
    expect(record?.answers.map((slot) => [slot.by, slot.answer])).toEqual([["planner", undefined], ["author", undefined], ["reviewer", undefined]]);
  });

  it("the plan's NOTE line is recorded and its place checked as found; a plan that says not kept is shown and never rated", SLOW, async () => {
    const plan = "Plan.\nHEADLINE: Plan two.\nNOTE: 1 | not kept | app.txt:1 | The plan still lists Quote items.";
    const { id } = await runWithNote(built(kept("app.txt:1")), approves(kept("app.txt:1", "The fixed line is the only change.")), plan);
    expect(said(id, "plan")?.notes).toEqual([{ note: 1, kept: false, where: "app.txt:1", what: "The plan still lists Quote items.", place: "found" }]);
    const [record] = noteRecords(item(id), workflowOf(id));
    expect(record?.answers.map((slot) => [slot.by, slot.answer?.kept, slot.answer?.place])).toEqual([["planner", false, "found"], ["author", true, "in_change"], ["reviewer", true, "in_change"]]);
    expect(riskOf(id)).toEqual({ level: "low", reasons: ["small_checked_reviewed"] });
  });

  it("the place of a plan's line that is not in the code is not_found, and still not rated", SLOW, async () => {
    const plan = "Plan.\nHEADLINE: Plan two.\nNOTE: 1 | kept | src/quotes/nowhere.ts:9 | Nothing there changes.\n";
    const { id } = await runWithNote(built(kept("app.txt:1")), approves(kept("app.txt:1", "The fixed line is the only change.")), plan);
    expect(said(id, "plan")?.notes).toEqual([{ note: 1, kept: true, where: "src/quotes/nowhere.ts:9", what: "Nothing there changes.", place: "not_found" }]);
    expect(riskOf(id)).toEqual({ level: "low", reasons: ["small_checked_reviewed"] });
  });

  it("the shape of the dogfood case: a plan that says not kept is on the record at the plan approval, before Build runs", SLOW, async () => {
    const architect = fakeRuntime([says("Plan.\nHEADLINE: Plan one."), says("Plan.\nHEADLINE: Plan two.\nNOTE: 1 | not kept | app.txt:1 | The plan still lists Quote items.")]);
    const builder = fakeRuntime([]);
    const loop = engine(builder, { agent: (_repo, id) => agents[id], runtime: (a) => (a.id === "architect" ? architect : builder) });
    const id = await start(loop, PLAN_BUILD_REVIEW());
    const resolved = await loop.resolveDecision(id, openDecision(id)!.id, "request_changes", NOTE);
    if (!resolved.ok) throw new Error(resolved.error.message);
    await loop.settled(id);
    expect(openDecision(id)?.kind).toBe("plan_approval");
    expect(builder.calls).toHaveLength(0);
    const [record] = noteRecords(item(id), workflowOf(id));
    expect(record?.answers).toEqual([{ by: "planner", step: "plan", agentId: "architect", answer: { note: 1, kept: false, where: "app.txt:1", what: "The plan still lists Quote items.", place: "found" } }]);
  });

  it("a place that is not in the code is not a check: kept with a file the tree does not have is High", SLOW, async () => {
    const { id } = await runWithNote(built(kept("app.txt:1")), approves(kept("src/quotes/nowhere.ts:9", "Nothing there changed.")));
    expect(said(id, "review")?.notes).toEqual([{ note: 1, kept: true, where: "src/quotes/nowhere.ts:9", what: "Nothing there changed.", place: "not_found" }]);
    expect(riskOf(id)).toEqual({ level: "high", reasons: ["note_unchecked"] });
  });

  it("a reviewer that writes its NOTE line below the VERDICT line still gives its verdict", SLOW, async () => {
    const { id } = await runWithNote(built(kept("app.txt:1")), ["Looks fine.", "HEADLINE: Reads well.", "VERDICT: approve", kept("app.txt:1", "Only the fixed line changed.")].join("\n"));
    expect(item(id).state).toBe("done");
    expect(said(id, "review")?.notes).toEqual([{ note: 1, kept: true, where: "app.txt:1", what: "Only the fixed line changed.", place: "in_change" }]);
    expect(riskOf(id)).toEqual({ level: "low", reasons: ["small_checked_reviewed"] });
  });

  it("a cloud reviewer gets the note and the NOTE line of a step that has results from a connection while its Local AI only switch is off; with it on the item does not start", SLOW, async () => {
    const mcp = { builder: withMcp(AGENTS["builder"]!) };
    const cloud: Record<string, Agent> = { ...agents, ...mcp, reviewer: { ...agent("reviewer", false), cliId: "claude-code" } };
    const connected = { ...QUIET_CHECKED, name: "Build it", connections: [{ connectionId: "northwind-logs", access: "query" }] };
    const steps = [{ id: "plan", agentId: "architect", doneWhen: "you approve", maxAttempts: 3 }, connected, { id: "review", agentId: "reviewer", doneWhen: "reviewer approves", data: "repo-and-diff" }];
    const uses = { uses: { repos: { picked: "edit", named: [] }, connections: [{ connectionId: "northwind-logs", access: "query" }] } };
    const reviewPromptWith = async (roster: Record<string, Agent>, connections = NORTHWIND_LOGS) => {
      const architect = fakeRuntime([says("Plan.\nHEADLINE: Plan one."), says("Plan.\nHEADLINE: Plan two.")]);
      const builder = fakeRuntime([edits(FIXED, built(kept("app.txt:1", "Order 4411 is left out of the total.")))]);
      const reviewer = fakeRuntime([says(approves(kept("app.txt:1")))]);
      const loop = engine(builder, { connections, agent: (_repo, id) => roster[id], runtime: (a) => (a.id === "architect" ? architect : a.id === "reviewer" ? reviewer : builder) });
      const id = await start(loop, workflow(steps, uses));
      const resolved = await loop.resolveDecision(id, openDecision(id)!.id, "request_changes", NOTE);
      if (!resolved.ok) throw new Error(resolved.error.message);
      await loop.settled(id);
      const approved = await loop.resolveDecision(id, openDecision(id)!.id, "approve");
      if (!approved.ok) throw new Error(approved.error.message);
      await loop.settled(id);
      expect(item(id).state).toBe("done");
      return reviewer.calls[0]!.request.prompt;
    };
    const toCloud = await reviewPromptWith(cloud);
    expect(toCloud).toContain(`Note 1 (given at plan):\n${NOTE}`);
    expect(toCloud).toContain("Build it wrote: NOTE: 1 | kept | app.txt:1 | Order 4411 is left out of the total.");
    // With the switch on, the cloud reviewer gets the notes block, which can carry the step's words: the item is not started.
    await expect(reviewPromptWith(cloud, northwindLogs(true))).rejects.toThrow("'Northwind logs' is set to Local AI only, and the step 'review' runs on");
    const toLocal = await reviewPromptWith({ ...agents, ...mcp });
    expect(toLocal).toContain("Build it wrote: NOTE: 1 | kept | app.txt:1 | Order 4411 is left out of the total.");
  });

  it("Approve on a plan takes the answers as a note: Plan does not run again, Build gets the note numbered, and the record lists it as an answer given at the plan", SLOW, async () => {
    const architect = fakeRuntime([says("Plan.\nHEADLINE: A plan.")]);
    const builder = fakeRuntime([edits(FIXED, built(kept("app.txt:1")))]);
    const reviewer = fakeRuntime([says(approves(kept("app.txt:1", "The fixed line is the only change.")))]);
    const loop = engine(builder, { agent: (_repo, agentId) => agents[agentId], runtime: (a) => (a.id === "reviewer" ? reviewer : a.id === "architect" ? architect : builder) });
    const id = await start(loop, PLAN_BUILD_REVIEW());
    const asked = openDecision(id)!;
    const approved = await loop.resolveDecision(id, asked.id, "approve", `  ${NOTE}  `);
    if (!approved.ok) throw new Error(approved.error.message);
    await loop.settled(id);
    expect(item(id).state).toBe("done");
    expect(architect.calls).toHaveLength(1);
    expect(item(id).decisions[0]?.resolved).toMatchObject({ choice: "approve", note: NOTE });
    expect(builder.calls[0]!.request.prompt).toContain(`Note 1 (given at plan):\n${NOTE}`);
    expect(reviewer.calls[0]!.request.prompt).toContain(`Note 1 (given at plan):\n${NOTE}`);
    expect(noteRecords(item(id), workflowOf(id))).toMatchObject([{ number: 1, text: NOTE, givenAt: "plan", source: "answer" }]);
  });

  it("three changed answers with long agent text all reach Build and the reviewer: the note goes whole, not cut at 600", SLOW, async () => {
    const architect = fakeRuntime([says("Plan.\nHEADLINE: A plan.")]);
    const builder = fakeRuntime([edits(FIXED, built(kept("app.txt:1")))]);
    const reviewer = fakeRuntime([says(approves(kept("app.txt:1", "The fixed line is the only change.")))]);
    const loop = engine(builder, { agent: (_repo, agentId) => agents[agentId], runtime: (a) => (a.id === "reviewer" ? reviewer : a.id === "architect" ? architect : builder) });
    const id = await start(loop, PLAN_BUILD_REVIEW());
    const long = (n: number) => `- "${"Open question ".repeat(11)}${n}": the plan picked "${"a long pick ".repeat(12)}". My answer: ${"words ".repeat(20)}ANSWER-${n}`;
    const note = ["My answers to the questions the plan left open. Build the plan with these answers:", long(1), long(2), long(3)].join("\n");
    expect(note.length).toBeGreaterThan(900);
    expect(note.length).toBeLessThanOrEqual(2000);
    const approved = await loop.resolveDecision(id, openDecision(id)!.id, "approve", note);
    if (!approved.ok) throw new Error(approved.error.message);
    await loop.settled(id);
    for (const prompt of [builder.calls[0]!.request.prompt, reviewer.calls[0]!.request.prompt]) for (const n of [1, 2, 3]) expect(prompt).toContain(`ANSWER-${n}`);
    expect(noteRecords(item(id), workflowOf(id))[0]?.text).toBe(note);
  });

  it("a note the budget has no room for is left out whole: Build's prompt marks it and shows no stray character, and the record says so", SLOW, async () => {
    const ASKING = "I cannot tell which parser.\nHEADLINE: Need an answer.\nASK: Which parser? | pick | lib | tools";
    const architect = fakeRuntime([says("Plan.\nHEADLINE: Plan one."), says("Plan.\nHEADLINE: Plan two.")]);
    const builder = fakeRuntime([says(ASKING), says(ASKING), edits(FIXED, built(...[1, 2, 3, 4].map((n) => `NOTE: ${n} | kept | app.txt:1 | ${BUILT}`)))]);
    const reviewer = fakeRuntime([says(approves(...[1, 2, 3, 4].map((n) => `NOTE: ${n} | kept | app.txt:1 | The fixed line is the only change.`)))]);
    const loop = engine(builder, { agent: (_repo, agentId) => agents[agentId], runtime: (a) => (a.id === "reviewer" ? reviewer : a.id === "architect" ? architect : builder) });
    const id = await start(loop, PLAN_BUILD_REVIEW());
    const resolve = async (choice: string, note: string) => {
      const resolved = await loop.resolveDecision(id, openDecision(id)!.id, choice, note);
      if (!resolved.ok) throw new Error(resolved.error.message);
      await loop.settled(id);
    };
    // Note 1 is a short Request changes note; notes 2 to 4 are answers sent whole: together they use the 6000 characters.
    await resolve("request_changes", NOTE);
    await resolve("approve", `ANSWER-2 ${"b".repeat(1991)}`);
    await resolve("reply", `ANSWER-3 ${"c".repeat(1991)}`);
    await resolve("reply", `ANSWER-4 ${"d".repeat(1991)}`);
    expect(item(id).state).toBe("done");
    expect(builder.calls).toHaveLength(3);
    const prompt = builder.calls[2]!.request.prompt;
    expect(prompt).toMatch(/Note 1 \(given at plan\):\nleft out: over the notes limit\n\nNote 2 \(given at plan\):\nANSWER-2 b{1991}\n\nNote 3 /);
    expect(prompt).not.toContain(NOTE);
    expect(prompt).toContain("write no line for it");
    for (const n of [2, 3, 4]) expect(prompt).toContain(`ANSWER-${n} `);
    expect(reviewer.calls[0]!.request.prompt).toMatch(/Note 1 \(given at plan\):\nleft out: over the notes limit\n\nNote 2 \(given at plan\):\nANSWER-2/);
    expect(reviewer.calls[0]!.request.prompt).not.toContain("wrote no NOTE line for this note");
    const records = noteRecords(item(id), workflowOf(id));
    expect(records.map((record) => [record.number, record.leftOut, record.text.length])).toEqual([[1, true, "left out: over the notes limit".length], [2, undefined, 2000], [3, undefined, 2000], [4, undefined, 2000]]);
    expect(records[0]?.answers).toEqual([]);
    // Both agents wrote a NOTE line for the left-out note 1 anyway: it is read as no answer and stored on no attempt.
    expect(said(id, "build")?.notes?.map((line) => line.note)).toEqual([2, 3, 4]);
    expect(said(id, "review")?.notes?.map((line) => line.note)).toEqual([2, 3, 4]);
    expect(riskOf(id)?.reasons).not.toContain("note_unchecked");
  });

  it("Approve on a change that has a diff to review takes no note, and the question stays open", SLOW, async () => {
    const loop = engine(fakeRuntime([edits({ ...FIXED, "notes.txt": "new\n" })]));
    const id = await start(loop, workflow([{ id: "change", doneWhen: "you approve", maxAttempts: 3 }]));
    const asked = openDecision(id)!;
    const refused = await loop.resolveDecision(id, asked.id, "approve", NOTE);
    expect(refused).toMatchObject({ ok: false, error: { code: "invalid_request" } });
    expect(openDecision(id)?.id).toBe(asked.id);
  });

  it("Stop takes no note on a plan", SLOW, async () => {
    const architect = fakeRuntime([says("Plan.\nHEADLINE: A plan.")]);
    const loop = engine(fakeRuntime([]), { agent: (_repo, agentId) => agents[agentId], runtime: () => architect });
    const id = await start(loop, PLAN_BUILD_REVIEW());
    const refused = await loop.resolveDecision(id, openDecision(id)!.id, "stop", NOTE);
    expect(refused).toMatchObject({ ok: false, error: { code: "invalid_request" } });
  });

  it("an item without notes asks for no NOTE line and is rated as before", SLOW, async () => {
    const builder = fakeRuntime([edits(FIXED, "Done.\nHEADLINE: Fixed.")]);
    const reviewer = fakeRuntime([says("Fine.\nHEADLINE: Ok.\nVERDICT: approve")]);
    const architect = fakeRuntime([says("Plan.\nHEADLINE: A plan.")]);
    const loop = engine(builder, { agent: (_repo, agentId) => agents[agentId], runtime: (a) => (a.id === "reviewer" ? reviewer : a.id === "architect" ? architect : builder) });
    const id = await start(loop, PLAN_BUILD_REVIEW());
    const approved = await loop.resolveDecision(id, openDecision(id)!.id, "approve");
    if (!approved.ok) throw new Error(approved.error.message);
    await loop.settled(id);
    expect(architect.calls[0]!.request.prompt).not.toContain("your notes");
    expect(architect.calls[0]!.request.prompt).not.toContain("NOTE: <number>");
    expect(said(id, "plan")?.notes).toBeUndefined();
    expect(builder.calls[0]!.request.prompt).not.toContain("your notes");
    expect(reviewer.calls[0]!.request.prompt).not.toContain("your notes");
    expect(reviewer.calls[0]!.request.prompt).not.toContain("NOTE: <number>");
    expect(said(id, "build")?.notes).toBeUndefined();
    expect(noteRecords(item(id), workflowOf(id))).toEqual([]);
    expect(riskOf(id)).toEqual({ level: "low", reasons: ["small_checked_reviewed"] });
  });
});
