import { describe, expect, it } from "vitest";
import type { ConnectionId, StepId } from "./ids.js";
import { checksBeforeCommitStep, connectionDerivedSteps, laterChecks, type WorkflowRecord } from "./workflow.js";

type Shape = Pick<WorkflowRecord, "steps" | "uses" | "finish">;
const flow = (picked: "read" | "edit", ...steps: Array<[string, string, ({ commands: string[] } | { from: "repo" })?]>): Shape =>
  ({
    uses: { repos: { picked, named: [] }, connections: [] },
    finish: ["commit"],
    steps: steps.map(([id, doneWhen, checks]) => ({ id, doneWhen, ...(checks !== undefined && { checks }) })),
  }) as unknown as Shape;

describe("checksBeforeCommitStep", () => {
  it("is the last step that is not a reviewer, whatever it waits for", () => {
    expect(checksBeforeCommitStep(flow("edit", ["a", "agent finishes"], ["b", "you approve"]))?.id).toBe("b");
    expect(checksBeforeCommitStep(flow("edit", ["a", "you approve"], ["b", "agent finishes"], ["r", "reviewer approves"]))?.id).toBe("b");
    expect(checksBeforeCommitStep(flow("edit", ["a", "agent finishes"], ["c", "checks pass"]))?.id).toBe("c");
  });

  it("is none in a read-only workflow, or one made only of reviewers", () => {
    expect(checksBeforeCommitStep(flow("read", ["a", "agent finishes"]))).toBeUndefined();
    expect(checksBeforeCommitStep(flow("edit", ["r", "reviewer approves"]))).toBeUndefined();
  });

  it("is none when the workflow delivers no change to the repo, and is there for finish: pull-request", () => {
    const steps = flow("edit", ["a", "agent finishes"]);
    expect(checksBeforeCommitStep({ ...steps, finish: ["findings"] })).toBeUndefined();
    expect(checksBeforeCommitStep({ ...steps, finish: ["pull-request"] })?.id).toBe("a");
  });
});

describe("laterChecks", () => {
  it("is listed when a later step is a checks step or lists commands", () => {
    expect(laterChecks(flow("edit", ["a", "you approve"], ["c", "checks pass", { from: "repo" }]), "a" as StepId)).toBe("listed");
    expect(laterChecks(flow("edit", ["a", "you approve"], ["b", "agent finishes", { commands: ["make test"] }]), "a" as StepId)).toBe("listed");
  });

  it("is repo when the step before the commit takes the repo's checks", () => {
    expect(laterChecks(flow("edit", ["a", "you approve"], ["b", "agent finishes"], ["r", "reviewer approves"]), "a" as StepId)).toBe("repo");
  });

  it("is none for the step before the commit itself, a reviewer, an unknown step, or a read-only workflow", () => {
    const wf = flow("edit", ["a", "agent finishes"], ["b", "you approve"], ["r", "reviewer approves"]);
    expect(laterChecks(wf, "b" as StepId)).toBeUndefined();
    expect(laterChecks(wf, "r" as StepId)).toBeUndefined();
    expect(laterChecks(wf, "zzz" as StepId)).toBeUndefined();
    expect(laterChecks(flow("read", ["a", "you approve"], ["b", "agent finishes"]), "a" as StepId)).toBeUndefined();
  });
});

const step = (id: string, sees: string[] = [], connections = false) => ({
  id: id as StepId,
  sees: sees as StepId[],
  connections: connections ? [{ connectionId: "northwind-logs" as ConnectionId, access: "query" }] : [],
});

describe("connectionDerivedSteps", () => {
  it("has the steps with connections and every step that sees one, through chains", () => {
    const steps = [step("query", [], true), step("plan", ["query"]), step("build"), step("report", ["plan"]), step("review", ["build"])];
    expect([...connectionDerivedSteps(steps)].sort()).toEqual(["plan", "query", "report"]);
  });

  it("follows a sees that points forward", () => {
    const steps = [step("relay", ["query"]), step("review", ["relay"]), step("query", [], true)];
    expect([...connectionDerivedSteps(steps)].sort()).toEqual(["query", "relay", "review"]);
  });

  it("is empty without connections", () => {
    expect(connectionDerivedSteps([step("a"), step("b", ["a"])]).size).toBe(0);
  });
});
