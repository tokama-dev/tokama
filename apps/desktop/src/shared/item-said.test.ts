import type { ItemRecord, Said } from "@tokama/core";
import { describe, expect, it } from "vitest";
import { answeredNoChange, findingsDeliveredLine, findingsEndOf, findingsReadyLine, noChangeLine, nothingChangedLine, readTag, saidOf, saidTag } from "./item-said.js";

const said = (headline: string, more: Partial<Said> = {}): Said => ({ source: "headline", headline, points: [], morePoints: 0, bodyBytes: 100, ...more });
type Step = ItemRecord["steps"][number];
const step = (name: string, state: Step["state"], attempts: { said?: Said; result?: "passed" | "failed" }[], doneWhen?: Step["doneWhen"]): Step =>
  ({ name, stage: "working", state, data: "none", ...(doneWhen !== undefined && { doneWhen }), attempts: attempts.map(({ said: s, result }, index) => ({ attempt: index + 1, result: result ?? "passed", checks: [], ...(s !== undefined && { said: s }) })) }) as Step;

describe("saidOf", () => {
  it("is the words of the last passed step that is not a reviewer's", () => {
    const item = { steps: [step("Plan", "passed", [{ said: said("A plan.") }]), step("Build", "passed", [{ said: said("Built it.") }], "checks pass"), step("Review", "passed", [{ said: said("Looks fine.") }], "reviewer approves")] };
    expect(saidOf(item)).toEqual({ said: said("Built it."), stepIndex: 1, attempt: 1 });
  });

  it("takes the last attempt of that step, the one that passed", () => {
    const item = { steps: [step("Build", "passed", [{ said: said("First.") }, { said: said("Second.") }])] };
    expect(saidOf(item)).toEqual({ said: said("Second."), stepIndex: 0, attempt: 2 });
  });

  it("never shows an earlier attempt's words when the attempt that passed said nothing", () => {
    const item = { steps: [step("Build", "passed", [{ said: said("First try."), result: "failed" }, {}])] };
    expect(saidOf(item)).toBeUndefined();
    // A step before it that said something still stands for the item.
    expect(saidOf({ steps: [step("Plan", "passed", [{ said: said("A plan.") }]), ...item.steps] })?.said.headline).toBe("A plan.");
  });

  it("skips a passed step that said nothing, then falls back to any step that said something", () => {
    expect(saidOf({ steps: [step("Fix", "passed", [{ said: said("Fixed.") }]), step("Run checks", "passed", [{}])] })?.said.headline).toBe("Fixed.");
    const reviewOnly = { steps: [step("Review", "passed", [{ said: said("Approved.") }], "reviewer approves")] };
    expect(saidOf(reviewOnly)).toEqual({ said: said("Approved."), stepIndex: 0, attempt: 1 });
    expect(saidOf({ steps: [step("Build", "failed", [{ said: said("Tried."), result: "failed" }])] })?.said.headline).toBe("Tried.");
  });

  it("a stopped step whose latest attempt failed without words is not told by the question of the attempt before it", () => {
    const asked = { attempt: 1, result: "asked", checks: [], said: said("Nothing changed or tested.") };
    const stopped = (last: { result: string }) => ({ steps: [{ name: "Change", stage: "working", state: "stopped", data: "none", attempts: [asked, { attempt: 2, checks: [], ...last }] } as unknown as Step] });
    // The second attempt ran and the item was stopped after it (a script moved the branch): its words were not recorded, and the first attempt's do not stand for it.
    expect(saidOf(stopped({ result: "failed" }))).toBeUndefined();
    // A run that failed, or one the engineer stopped, produced nothing: the attempt before it still stands.
    expect(saidOf(stopped({ result: "run_failed" }))?.said.headline).toBe("Nothing changed or tested.");
    expect(saidOf(stopped({ result: "stopped" }))?.said.headline).toBe("Nothing changed or tested.");
  });

  it("is nothing for an item whose steps said nothing, or that has no attempts", () => {
    expect(saidOf({ steps: [step("Build", "passed", [{}])] })).toBeUndefined();
    expect(saidOf({ steps: [{ name: "Build", stage: "working", state: "passed", data: "none" } as Step] })).toBeUndefined();
    expect(saidOf({ steps: [] })).toBeUndefined();
  });
});

describe("answeredNoChange and noChangeLine", () => {
  const ended = (outcome: "no_action_needed" | "done", plan: Said) =>
    ({ outcome: { kind: outcome, at: 1 }, steps: [step("Plan", "stopped", [{ said: plan }], "you approve"), step("Build", "pending", [])] }) as unknown as Pick<ItemRecord, "outcome" | "steps">;

  it("is true only for an item that ended with no action needed on an answer that said no change", () => {
    expect(answeredNoChange(ended("no_action_needed", said("The answer.", { noChange: true })))).toBe(true);
    expect(answeredNoChange(ended("no_action_needed", said("The answer.")))).toBe(false);
    expect(answeredNoChange(ended("done", said("The answer.", { noChange: true })))).toBe(false);
    expect(answeredNoChange({ steps: [] })).toBe(false);
  });

  it("finds the answer when an earlier step passed, and makes it the words of the item", () => {
    const item = { outcome: { kind: "no_action_needed", at: 1 }, steps: [step("Scope", "passed", [{ said: said("Scoped.") }]), step("Plan", "stopped", [{ said: said("The answer.", { noChange: true }) }], "you approve"), step("Build", "pending", [])] } as unknown as Pick<ItemRecord, "outcome" | "steps">;
    expect(answeredNoChange(item)).toBe(true);
    expect(saidOf(item)).toMatchObject({ stepIndex: 1, said: { headline: "The answer." } });
    expect(noChangeLine(item)).toBe("no change needed · ended at Plan, step 2 of 3");
  });

  it("says why the row did not go on, and where it ended", () => {
    expect(noChangeLine(ended("no_action_needed", said("The answer.", { noChange: true })))).toBe("no change needed · ended at Plan, step 1 of 2");
    expect(noChangeLine(ended("no_action_needed", said("The answer.")))).toBeUndefined();
  });
});

describe("nothingChangedLine", () => {
  const stopped = (state: "stopped" | "done", result: string) =>
    ({ state, steps: [{ name: "Fix", stage: "working", state: "stopped", data: "none", attempts: [{ attempt: 1, startedAt: 1, result, checks: [], said: said("Cannot be done.") }] }] }) as unknown as Pick<ItemRecord, "state" | "steps">;

  it("is the row line of a stopped item whose last attempt changed nothing, with where it ended", () => {
    expect(nothingChangedLine(stopped("stopped", "no_change"))).toBe("nothing changed · ended at Fix, step 1 of 1");
  });

  it("is nothing for an item that did not stop, or stopped on another result", () => {
    expect(nothingChangedLine(stopped("done", "no_change"))).toBeUndefined();
    expect(nothingChangedLine(stopped("stopped", "failed"))).toBeUndefined();
  });
});

describe("saidTag", () => {
  it("is the read time of a must-read, whatever else it has", () => {
    expect(saidTag(said("A design.", { readMinutes: 6, points: ["a"] }))).toBe("6 min read");
    expect(readTag(said("x"))).toBeUndefined();
  });

  it("is the number of points the agent wrote, carried or only counted", () => {
    expect(saidTag(said("x"))).toBeUndefined();
    expect(saidTag(said("x", { points: ["a"] }))).toBe("+1 point");
    expect(saidTag(said("x", { points: ["a", "b", "c"], morePoints: 2 }))).toBe("+5 points");
  });

  it("has no points tag for first lines: they are lines of the reply, not points", () => {
    expect(saidTag(said("First line", { source: "first_lines", points: ["Second", "Third"] }))).toBeUndefined();
    expect(saidTag(said("First line", { source: "first_lines", readMinutes: 2 }))).toBe("2 min read");
  });
});

describe("findings of an item that was asked a follow-up", () => {
  const findings = { evidence: [{ where: "src/total.ts:12", what: "the rounding" }], moreEvidence: 0, next: "Revert the deploy." };
  const withFollowUp = (state: Step["state"]) => {
    const built = step("Answer", state, [{ said: said("Rounding drops cents.", { findings }) }, { said: said("Not before 14:05.") }]);
    return { ...built, attempts: built.attempts!.map((attempt, index) => (index === 1 ? { ...attempt, reply: { toAttempt: 1, sameSession: true, followUp: true as const } } : attempt)) };
  };

  it("takes the cause and the next step from the findings attempt, never from the answer to a follow-up", () => {
    expect(saidOf({ steps: [withFollowUp("passed")] })).toMatchObject({ said: { headline: "Rounding drops cents." }, attempt: 1 });
    expect(saidOf({ steps: [withFollowUp("needs_you")] })).toMatchObject({ said: { headline: "Rounding drops cents." }, attempt: 1 });
  });

  it("words the row of an item that waits on its findings, and of one that answered a follow-up", () => {
    const waiting = { state: "needs_you" as const, decision: { kind: "findings_ready" } as ItemRecord["decision"], steps: [withFollowUp("needs_you")] };
    expect(findingsReadyLine(waiting)).toBe("Findings are ready · Next: Revert the deploy.");
    expect(findingsReadyLine({ ...waiting, followUps: [{ question: "Why?", answer: "Not before 14:05.", session: "same", newEvidence: [], at: 1 }] }, "Investigator")).toBe("Investigator answered your follow-up · Next: Revert the deploy.");
    expect(findingsReadyLine({ ...waiting, decision: { kind: "agent_question" } as ItemRecord["decision"] })).toBeUndefined();
    const bare = { ...waiting, steps: [step("Answer", "needs_you", [{ said: said("Done.", { findings: { evidence: [], moreEvidence: 0 } }) }])] };
    expect(findingsReadyLine(bare)).toBe("Findings are ready");
  });

  it("words the row of a delivered item with its follow-ups and next step, and of one stopped at the findings", () => {
    const delivered = { state: "done" as const, outcome: { kind: "done" as const, detail: "Findings delivered." }, steps: [withFollowUp("passed")] };
    expect(findingsDeliveredLine(delivered)).toBe("findings delivered · Next: Revert the deploy.");
    expect(findingsDeliveredLine({ ...delivered, followUps: [{ question: "Why?", session: "same", newEvidence: [], at: 1 }] })).toBe("findings delivered · 1 follow-up · Next: Revert the deploy.");
    expect(findingsDeliveredLine({ ...delivered, steps: [step("Answer", "passed", [{ said: said("Done.") }])] })).toBe("findings delivered · no next step given");
    const stopped = { state: "stopped" as const, outcome: { kind: "stopped" as const, detail: "Stopped at the findings." }, steps: delivered.steps };
    expect(findingsDeliveredLine(stopped)).toBe("stopped at the findings");
    expect(findingsEndOf(stopped)).toBe("stopped");
    expect(findingsEndOf(delivered)).toBe("delivered");
    expect(findingsEndOf({ state: "done", outcome: { kind: "done", detail: "Committed abc." } })).toBeUndefined();
    // Files the agent wrote stay in the worktree: the findings were still delivered.
    expect(findingsEndOf({ state: "done", outcome: { kind: "done", detail: "Findings delivered. 2 files changed in the worktree; this workflow commits nothing." } })).toBe("delivered");
    expect(findingsDeliveredLine({ ...delivered, outcome: { kind: "done" as const, detail: "Nothing changed: the output is the result." } })).toBeUndefined();
  });
});
