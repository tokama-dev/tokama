import { describe, expect, it } from "vitest";
import type { ConnectionId, StepId } from "./ids.js";
import { checksBefore, checksBeforeCommitStep, connectionDerivedSteps, finishCommits, laterChecks, type WorkflowRecord } from "./workflow.js";

type Shape = Pick<WorkflowRecord, "steps" | "uses" | "finish">;
const withFinish = (workflow: Shape, finish: string[]) => ({ ...workflow, finish }) as Shape;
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

  it("follows finish(): there is one only where finish: lists commit or pull-request", () => {
    const steps = flow("edit", ["a", "agent finishes"]);
    for (const finish of [["commit"], ["pull-request"], ["findings", "commit"]] as const) expect(checksBeforeCommitStep(withFinish(steps, [...finish]))?.id).toBe("a");
    for (const finish of [["findings"], ["document"], ["outside-changes"], ["findings", "document"]] as const) expect(checksBeforeCommitStep(withFinish(steps, [...finish]))).toBeUndefined();
  });

  it("laterChecks is undefined for a workflow that commits nothing, however many steps and checks it has", () => {
    for (const finish of ["findings", "document", "outside-changes"]) {
      const wf = withFinish(flow("edit", ["a", "you approve"], ["b", "agent finishes"], ["r", "reviewer approves"]), [finish]);
      expect(laterChecks(wf, "a" as StepId)).toBeUndefined();
      expect(laterChecks(wf, "b" as StepId)).toBeUndefined();
    }
  });
});

describe("checksBefore and finishCommits", () => {
  const repo = ["make lint", "make test"];
  it("gives the commands of every checks step before the step, each once: a step's own list or the repo's", () => {
    const wf = flow("edit", ["build", "checks pass", { commands: ["make test"] }], ["lint", "checks pass", { from: "repo" }], ["polish", "agent finishes"]);
    expect(checksBefore(wf, "polish" as StepId, repo)).toEqual(["make test", "make lint"]);
    const reverse = flow("edit", ["lint", "checks pass", { from: "repo" }], ["build", "checks pass", { commands: ["make other"] }], ["polish", "agent finishes"]);
    expect(checksBefore(reverse, "polish" as StepId, repo)).toEqual(["make lint", "make test", "make other"]);
  });

  it("is undefined when no checks step comes before the step", () => {
    const wf = flow("edit", ["build", "checks pass", { commands: ["make test"] }], ["polish", "agent finishes"]);
    expect(checksBefore(wf, "build" as StepId, repo)).toBeUndefined();
    expect(checksBefore(flow("edit", ["polish", "agent finishes"]), "polish" as StepId, repo)).toBeUndefined();
  });

  it("commits for commit and pull-request", () => {
    expect([["commit"], ["pull-request"], ["findings"], ["document"]].map((finish) => finishCommits({ finish } as never))).toEqual([true, true, false, false]);
  });
});

describe("laterChecks", () => {
  it("is listed for a step before the commit that inherits the commands of a checks step", () => {
    const wf = flow("edit", ["build", "checks pass", { commands: ["make test"] }], ["a", "you approve"], ["polish", "agent finishes"]);
    expect(laterChecks(wf, "a" as StepId)).toBe("listed");
  });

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
