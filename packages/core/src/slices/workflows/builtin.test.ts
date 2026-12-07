import { describe, expect, it } from "vitest";
import { WorkflowRecordSchema } from "../../kernel/schemas/index.js";
import { BUILTIN_WORKFLOWS, loadBuiltins, workflowWarnings, validateWorkflow, type AgentLocation } from "./index.js";

const AGENT_IDS = ["analyst", "architect", "builder", "investigator", "reviewer"];
const agents = (cloud: boolean): ReadonlyMap<string, AgentLocation> => new Map(AGENT_IDS.map((id) => [id, { cloud }]));

async function load(id: string, cloud: boolean) {
  const loads = await loadBuiltins(agents(cloud));
  const found = loads.find((candidate) => (candidate.ok ? candidate.workflow.id : candidate.ref?.split("/")[1]) === id);
  if (!found?.ok) throw new Error(JSON.stringify(found));
  return found;
}

describe.each([true, false])("built-in workflows, every agent in the cloud: %s", (cloud) => {
  it("all load without problems or warnings and match the record schema", async () => {
    const loads = await loadBuiltins(agents(cloud));
    expect(loads.map((load) => (load.ok ? load.workflow.id : "failed"))).toEqual([...BUILTIN_WORKFLOWS.keys()]);
    for (const load of loads) {
      if (!load.ok) throw new Error(JSON.stringify(load));
      expect(WorkflowRecordSchema.parse(load.workflow)).toEqual(load.workflow);
      expect(load.warnings).toEqual([]);
      expect(workflowWarnings(load.workflow)).toEqual([]);
    }
  });

  it("Plan and build: Plan (you approve), Build (checks from the repo), Review by a different agent, then commit", async () => {
    const { workflow } = await load("plan-and-build", cloud);
    expect(workflow).toMatchObject({ ref: "builtin/plan-and-build", name: "Plan and build", icon: expect.any(String), color: expect.any(String), start: { needs: ["text", "repo"] }, uses: { repos: { picked: "edit", named: [] } }, finish: ["commit"] });
    expect(workflow.steps.map((step) => [step.id, step.agentId, step.doneWhen])).toEqual([
      ["plan", "architect", "you approve"],
      ["build", "builder", "checks pass"],
      ["review", "reviewer", "reviewer approves"],
    ]);
    const [plan, build, review] = workflow.steps;
    // A step you approve can run again on Request changes: it defaults to 3 attempts.
    expect(plan?.maxAttempts).toBe(3);
    expect(build).toMatchObject({ checks: { from: "repo" }, ifFailed: { action: "retry" }, sees: ["plan"] });
    expect(review).toMatchObject({ ifChangesRequested: { action: "back", stepId: "build" } });
  });

  it("Quick change: one builder step you approve, with no checks, up to 3 attempts, then commit", async () => {
    const { workflow } = await load("quick-change", cloud);
    expect(workflow).toMatchObject({ ref: "builtin/quick-change", name: "Quick change", icon: expect.any(String), color: expect.any(String), start: { needs: ["text", "repo"] }, uses: { repos: { picked: "edit", named: [] } }, finish: ["commit"] });
    expect(workflow.steps.map((step) => [step.id, step.agentId, step.doneWhen, step.checks, step.maxAttempts])).toEqual([["change", "builder", "you approve", undefined, 3]]);
  });

  it("Quick change: tells the builder that a repo without checks runs none, and promises no checks and no human review", async () => {
    const { workflow } = await load("quick-change", cloud);
    const text = workflow.steps[0]!.instructions.text.replace(/\s+/g, " ");
    expect(text).toContain("If the repo has none, no checks run: do not count on them.");
    expect(text).not.toContain("engineer reviews");
    expect(text).toContain("Do not promise that checks will run or will be the first run: say only what you ran yourself.");
  });

  it("Review code: one reviewer step that reads the repo and leaves findings", async () => {
    const { workflow } = await load("review-only", cloud);
    expect(workflow).toMatchObject({ ref: "builtin/review-only", name: "Review code", start: { needs: ["text", "repo"] }, uses: { repos: { picked: "read", named: [] } }, finish: ["findings"] });
    expect(workflow.steps.map((step) => [step.id, step.agentId, step.doneWhen])).toEqual([["review", "reviewer", "agent finishes"]]);
  });

  it("Ask: one Analyst step that reads the repo, never waits for you and leaves its answer", async () => {
    const { workflow } = await load("ask", cloud);
    expect(workflow).toMatchObject({ ref: "builtin/ask", name: "Ask", icon: "circle-question", color: "sand", start: { needs: ["text", "repo"] }, uses: { repos: { picked: "read", named: [] } }, finish: ["findings"] });
    expect(workflow.steps.map((step) => [step.id, step.agentId, step.doneWhen])).toEqual([["answer", "analyst", "agent finishes"]]);
  });

  it("Investigate incident: the Investigator finds the cause, then tries to prove it wrong; nothing is committed", async () => {
    const { workflow } = await load("investigate-incident", cloud);
    expect(workflow).toMatchObject({
      ref: "builtin/investigate-incident",
      name: "Investigate incident",
      icon: "magnifying-glass",
      // No repo word: a repo is optional, read-only when given.
      start: { needs: ["text"], notify: true },
      uses: { repos: { picked: "read", named: [] } },
      budget: { timeMinutes: 45 },
      finish: ["findings"],
    });
    expect(workflow.steps.map((step) => [step.id, step.agentId, step.doneWhen, step.sees, step.maxAttempts])).toEqual([
      ["investigate", "investigator", "agent finishes", [], 1],
      ["challenge", "investigator", "you approve", ["investigate"], 3],
    ]);
    const [investigate, challenge] = workflow.steps.map((step) => step.instructions.text.replace(/\s+/g, " "));
    expect(investigate).toContain("Find the cause.");
    expect(challenge).toContain("Try to prove the report below wrong.");
    expect(challenge).toContain("{{ investigate.summary }}");
    // The text names no cloud or tool: it works for any platform.
    expect(`${investigate} ${challenge}`).not.toMatch(/azure|aws|gcp|kql|\baz\b/i);
  });

  it("no built-in workflow names the starts of an evidence line: Tokama adds them to every findings workflow itself", async () => {
    for (const load of await loadBuiltins(agents(cloud))) {
      if (!load.ok) throw new Error(JSON.stringify(load));
      const text = load.workflow.steps.map((step) => step.instructions.text).join("\n");
      for (const start of ["checked:", "checked again:", "from earlier notes:", "not checked:"]) expect(text, `${load.workflow.id} names ${start}`).not.toContain(start);
    }
  });

  it("Investigate incident: both steps list skipped checks, resource ids and queries are written in full, and Challenge always checks the incident day's changes", async () => {
    const { workflow } = await load("investigate-incident", cloud);
    const [investigate, challenge] = workflow.steps.map((step) => step.instructions.text.replace(/\s+/g, " "));
    expect(investigate).toContain("list each check of your method that you skipped, and why you skipped it");
    expect(investigate).toContain("Write resource ids and queries in full");
    expect(challenge).toContain("Always check the deploys and the merged pull requests of the incident day");
    expect(challenge).toContain("list each check of the method that was skipped, and why");
    expect(challenge).toContain("write resource ids and queries in full");
  });

  it("Ask: says that evidence outside the repo is a complete answer", async () => {
    const { workflow } = await load("ask", cloud);
    const text = workflow.steps[0]!.instructions.text.replace(/\s+/g, " ");
    expect(text).toContain("If the cause is not in this repository, say where the evidence points");
    expect(text).toContain("That is a complete answer, not a failure.");
    expect(text).toContain("Do not edit the repo's files.");
    expect(text).not.toContain("Do not change any file.");
  });

  it("Plan: asks for a plan and bans edits to the repo's files, not what a command writes", async () => {
    const { workflow } = await load("plan-and-build", cloud);
    const text = workflow.steps[0]!.instructions.text.replace(/\s+/g, " ");
    expect(text).toContain("the tests to add and the risks.");
    expect(text).toContain("Do not edit the repo's files.");
    expect(text).not.toContain("Do not change any file.");
  });
});

describe("the reviewer rule on the built-in Plan and build", () => {
  const text = BUILTIN_WORKFLOWS.get("plan-and-build")!;
  const validate = (source: string) => validateWorkflow(source, { ref: "builtin/plan-and-build" as never, source: { kind: "builtin" }, agents: agents(true) });

  it("refuses a Review step that uses the agent of the step it reviews", async () => {
    const result = await validate(text.replace("agent: reviewer", "agent: builder"));
    if (result.ok) throw new Error("expected problems");
    expect(result.error.map((problem) => problem.message)).toEqual([expect.stringContaining("it needs a different agent; both use \"builder\"")]);
  });

  it("refuses a Review step that has no step to review", async () => {
    const [head, , , review] = text.split(/^ {2}- id: /m);
    const result = await validate(`${head}  - id: ${review}`.replace("    if_changes_requested:\n      back: build\n", "").replace("    sees: [plan]\n", "").replaceAll("{{ plan.summary }}", "the plan"));
    if (result.ok) throw new Error("expected problems");
    expect(result.error.map((problem) => problem.message)).toEqual([expect.stringContaining("no earlier step for it to review")]);
  });
});
