import { describe, expect, it } from "vitest";
import { WorkflowRecordSchema, type WorkflowRecord } from "../../kernel/schemas/index.js";
import { blockKindOf, marksWanted } from "./run-loop.js";

type StepInput = { readonly id: string; readonly doneWhen?: string };

function workflow(steps: readonly StepInput[], finish: readonly string[], picked: "read" | "edit" = "read"): WorkflowRecord {
  return WorkflowRecordSchema.parse({
    schemaVersion: 4,
    ref: "orders-api/sample",
    id: "sample",
    source: { kind: "builtin" },
    name: "Sample",
    uses: { repos: { picked, named: [] }, connections: [] },
    start: { needs: ["text", "repo"], askBeforeCloud: false, notify: false },
    finish,
    steps: steps.map((step) => ({
      name: step.id,
      agentId: "builder",
      instructions: { text: `Do the ${step.id} step.` },
      doneWhen: "agent finishes",
      ifFailed: { action: "ask" },
      maxAttempts: 1,
      data: "none",
      sees: [],
      connections: [],
      ...step,
    })),
  });
}

const kinds = (flow: WorkflowRecord) => flow.steps.map((step) => [step.id, blockKindOf(flow, step), marksWanted(flow, step)]);

describe("blockKindOf and marksWanted: which closing-block rules a step gets", () => {
  it("a findings workflow: the last step has the findings rule, every earlier agent step has the marks rule", () => {
    expect(kinds(workflow([{ id: "look" }, { id: "dig" }, { id: "answer" }], ["findings"]))).toEqual([
      ["look", undefined, true],
      ["dig", undefined, true],
      ["answer", "findings", false],
    ]);
  });

  it("a one-step findings workflow has only the findings rule", () => {
    expect(kinds(workflow([{ id: "answer" }], ["findings"]))).toEqual([["answer", "findings", false]]);
  });

  it("a reviewer step has neither, and a step before it still has the marks", () => {
    expect(kinds(workflow([{ id: "look" }, { id: "review", doneWhen: "reviewer approves" }], ["findings"]))).toEqual([
      ["look", undefined, true],
      ["review", "review", false],
    ]);
  });

  it("a step you approve before the last step has the marks too", () => {
    expect(kinds(workflow([{ id: "plan", doneWhen: "you approve" }, { id: "answer" }], ["findings"]))).toEqual([
      ["plan", undefined, true],
      ["answer", "findings", false],
    ]);
  });

  it("a workflow that finishes with findings and a commit still gives the marks to its earlier steps", () => {
    expect(kinds(workflow([{ id: "build" }, { id: "answer" }], ["commit", "findings"], "edit"))).toEqual([
      ["build", "whole", true],
      ["answer", "findings", false],
    ]);
  });

  it("a commit workflow and a document workflow get no marks", () => {
    expect(kinds(workflow([{ id: "build" }, { id: "fix" }], ["commit"], "edit"))).toEqual([
      ["build", "whole", false],
      ["fix", "whole", false],
    ]);
    expect(kinds(workflow([{ id: "look" }, { id: "write" }], ["document"]))).toEqual([
      ["look", undefined, false],
      ["write", undefined, false],
    ]);
  });
});
