import { describe, expect, it } from "vitest";
import { WorkflowRecordSchema, type WorkflowRecord } from "../../kernel/schemas/index.js";
import { offersCommitByItself, withCommitByItself } from "./commit-by-itself.js";
import { loadBuiltins, type AgentLocation } from "./index.js";

const AGENTS: ReadonlyMap<string, AgentLocation> = new Map([
  ["analyst", { cloud: true }],
  ["architect", { cloud: true }],
  ["builder", { cloud: true }],
  ["investigator", { cloud: true }],
  ["reviewer", { cloud: true }],
]);

async function builtin(id: string): Promise<WorkflowRecord> {
  const found = (await loadBuiltins(AGENTS)).find((load) => load.ok && load.workflow.id === id);
  if (found === undefined || !found.ok) throw new Error(`no built-in ${id}`);
  return found.workflow;
}

describe("Commit by itself when the checks pass", () => {
  it("is offered by Quick change only: the built-ins that end with a question about the commit", async () => {
    expect(offersCommitByItself(await builtin("quick-change"))).toBe(true);
    for (const id of ["plan-and-build", "ask", "review-only", "investigate-incident"]) expect(offersCommitByItself(await builtin(id)), id).toBe(false);
  });

  it("turns the last step into a step that waits for the repo's checks and retries on a failure", async () => {
    const asks = await builtin("quick-change");
    expect(asks.steps[0]).toMatchObject({ doneWhen: "you approve", ifFailed: { action: "ask" }, maxAttempts: 3 });
    const by = withCommitByItself(asks);
    expect(WorkflowRecordSchema.parse(by)).toEqual(by);
    expect(by.steps).toEqual([{ ...asks.steps[0], doneWhen: "checks pass", checks: { from: "repo" }, ifFailed: { action: "retry" } }]);
    // The original record is not changed.
    expect(asks.steps[0]).toMatchObject({ doneWhen: "you approve" });
  });

  it("keeps the commands a step lists itself, and leaves the steps before the last one alone", async () => {
    const asks = await builtin("quick-change");
    const first = { ...asks.steps[0]!, id: "first" as never, doneWhen: "agent finishes" as const };
    const last = { ...asks.steps[0]!, checks: { commands: ["pnpm test"] } };
    const by = withCommitByItself({ ...asks, steps: [first, last] });
    expect(by.steps[0]).toEqual(first);
    expect(by.steps[1]).toMatchObject({ doneWhen: "checks pass", checks: { commands: ["pnpm test"] } });
  });

  it("returns a workflow that does not offer it as it is", async () => {
    const plan = await builtin("plan-and-build");
    expect(withCommitByItself(plan)).toBe(plan);
  });
});
