import { describe, expect, it } from "vitest";
import { WorkflowRecordSchema, type WorkflowRecord } from "../../kernel/schemas/index.js";
import { workflowWarnings } from "./warnings.js";

const step = (id: string, doneWhen: string) => ({
  id,
  name: id,
  agentId: doneWhen === "reviewer approves" ? "reviewer" : "builder",
  instructions: { text: `Do ${id}.` },
  doneWhen,
  ...(doneWhen === "checks pass" && { checks: { from: "repo" } }),
  ifFailed: { action: "ask" },
  maxAttempts: 1,
  data: "none",
  sees: [],
  connections: [],
});
const workflow = (...steps: Array<[string, string]>): WorkflowRecord =>
  WorkflowRecordSchema.parse({
    schemaVersion: 4,
    ref: "builtin/t",
    id: "t",
    source: { kind: "builtin" },
    name: "T",
    uses: { repos: { picked: "edit", named: [] }, connections: [] },
    start: { needs: ["text", "repo"], askBeforeCloud: false, notify: false },
    finish: ["commit"],
    steps: steps.map(([id, doneWhen]) => step(id, doneWhen)),
  });

describe("workflowWarnings", () => {
  it("warns about a non-reviewer step after the last checks step, except the one before the commit, which runs the repo's checks", () => {
    expect(workflowWarnings(workflow(["build", "checks pass"], ["polish", "agent finishes"], ["docs", "agent finishes"]))).toEqual([expect.stringContaining("Step polish comes after the last checks")]);
    expect(workflowWarnings(workflow(["build", "checks pass"], ["polish", "agent finishes"]))).toEqual([]);
    expect(workflowWarnings(workflow(["build", "checks pass"], ["polish", "you approve"], ["review", "reviewer approves"]))).toEqual([]);
  });

  it("says nothing for a workflow that commits nothing, whatever follows its checks", () => {
    const flow = workflow(["build", "checks pass"], ["polish", "agent finishes"], ["docs", "agent finishes"]);
    for (const finish of [["findings"], ["document"], ["outside-changes"]]) expect(workflowWarnings({ ...flow, finish } as WorkflowRecord)).toEqual([]);
    expect(workflowWarnings({ ...flow, finish: ["findings", "commit"] } as WorkflowRecord)).toHaveLength(1);
  });

  it("has nothing to say about a reviewer after the checks, a plan before them, or a workflow without checks", () => {
    expect(workflowWarnings(workflow(["plan", "you approve"], ["build", "checks pass"], ["review", "reviewer approves"]))).toEqual([]);
    expect(workflowWarnings(workflow(["build", "agent finishes"]))).toEqual([]);
  });
});
