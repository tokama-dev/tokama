import { parseQueryResult, ROUND_TRIPS as ENGINE_ROUND_TRIPS, type WorkflowStepView, type WorkflowView } from "@tokama/core";
import { describe, expect, it } from "vitest";
import { setup } from "../testing/sample.js";
import { builtinEntry, flakyDetail, flakyEntry, planAndBuild, planDetail } from "../testing/workflows.js";
import { accessNote, andList, commandsOf, budgetText, FINISH, placeOf, retryWords, startSentence, statusOf, stepFacts, titleOf, usesOf } from "./describe.js";
import { ROUND_TRIPS } from "./limits.js";

const agents = setup.agents;
const [plan, build, review] = planAndBuild.steps as [WorkflowStepView, WorkflowStepView, WorkflowStepView];
const rowOf = (fields: Partial<WorkflowStepView>) => stepFacts({ steps: [{ ...build, ...fields } as WorkflowStepView, plan, build] }, agents)[0]!;

describe("the test data", () => {
  it("is valid engine data", () => {
    expect(parseQueryResult("workflow_detail", planDetail)).toMatchObject({ ok: true });
    expect(parseQueryResult("workflow_detail", flakyDetail)).toMatchObject({ ok: true });
  });
});

describe("stepFacts", () => {
  it("gives each step of Plan and build a row of short facts", () => {
    expect(stepFacts(planAndBuild, agents).map((row) => [row.number, row.name, row.agent.name, row.agent.tool, row.done, row.sends, row.fail])).toEqual([
      [1, "Plan", "Architect", "Claude Code", "you approve", "repo + diff", "ask you"],
      [2, "Build", "Local builder", "Claude Code", "checks pass", "local", "retry, up to 3"],
      [3, "Review", "Reviewer", "Codex CLI", "it approves", "repo + diff", "back to Build, up to 3"],
    ]);
  });

  it("colours the first three agents by their place in the setup's list", () => {
    expect(stepFacts(planAndBuild, agents).map((row) => row.agent.hue)).toEqual([1, 2, 3]);
    expect(rowOf({ agentId: "elsewhere" as never }).agent.hue).toBe("neutral");
  });

  it("takes what the agent may do from the step, and leaves it out when the engine did not say", () => {
    const [first, second, third] = stepFacts(planAndBuild, agents);
    expect(first!.agent).toMatchObject({ access: { edit: false, commands: [], role: "You plan the change and name the files it touches.", owner: "builtin" }, model: "opus", runsOn: "cloud" });
    expect(second!.agent).toMatchObject({ access: { edit: true, commands: ["pnpm test"] }, runsOn: "local" });
    expect(third!.agent.access).toBeUndefined();
    expect(first!.agent.target).toEqual({ id: "architect", owner: "builtin", repoId: undefined });
  });

  it("lists the commands the agents may run once, and says nothing when no agent was resolved", () => {
    expect(commandsOf(stepFacts(planAndBuild, agents))).toEqual(["pnpm test"]);
    const twice = { steps: [build, { ...build, id: "again" }] } as unknown as WorkflowView;
    expect(commandsOf(stepFacts(twice, agents))).toEqual(["pnpm test"]);
    expect(commandsOf(stepFacts({ steps: [review] }, agents))).toBeUndefined();
    expect(commandsOf(stepFacts({ steps: [plan] }, agents))).toEqual([]);
  });

  it.each([
    [{ doneWhen: "agent finishes", ifFailed: { action: "stop" } }, "it finishes", "stop"],
    [{ ifFailed: { action: "back", stepId: "plan" }, maxAttempts: 2 }, "checks pass", "back to Plan, up to 3"],
    [{ ifFailed: { action: "back", stepId: "build" }, maxAttempts: 2 }, "checks pass", "retry, up to 2"],
    [{ ifFailed: { action: "retry" }, maxAttempts: 1 }, "checks pass", "retry, up to 1"],
    [{ doneWhen: "reviewer approves", ifChangesRequested: { action: "ask" } }, "it approves", "ask you"],
    [{ doneWhen: "reviewer approves", ifChangesRequested: { action: "back", stepId: "build" }, maxAttempts: 1 }, "it approves", "retry, up to 1"],
    [{ doneWhen: "reviewer approves", ifChangesRequested: { action: "back", stepId: "plan" } }, "it approves", "back to Plan, up to 3"],
  ] as const)("says %j as done %s, and %s when it fails", (fields, done, fail) => {
    const row = rowOf(fields as Partial<WorkflowStepView>);
    expect([row.done, row.fail]).toEqual([done, fail]);
  });

  it("says only the changes-requested rule of a reviewer step, never its failure rule", () => {
    expect(rowOf({ doneWhen: "reviewer approves", ifFailed: { action: "back", stepId: "plan" }, ifChangesRequested: { action: "ask" } } as Partial<WorkflowStepView>).fail).toBe("ask you");
    // A record with no changes rule at all still says what happens.
    expect(rowOf({ doneWhen: "reviewer approves", ifChangesRequested: undefined } as Partial<WorkflowStepView>).fail).toBe("ask you");
    expect(rowOf({ doneWhen: "reviewer approves", ifFailed: { action: "stop" }, ifChangesRequested: { action: "back", stepId: "plan" } } as Partial<WorkflowStepView>).fail).toBe("back to Plan, up to 3");
  });

  it("shares its words with the flow's loop lines", () => {
    expect(retryWords({ action: "back", stepId: plan.id }, build, planAndBuild.steps)).toBe("back to Plan, up to 3");
    expect(retryWords({ action: "back", stepId: "gone" as never }, build, planAndBuild.steps)).toBe("back to gone, up to 3");
  });

  it("does not tie the round trips to max_attempts", () => {
    const back = { ifFailed: { action: "back", stepId: plan.id } } as const;
    expect(rowOf({ ...back, maxAttempts: 1 }).fail).toBe(rowOf({ ...back, maxAttempts: 5 }).fail);
  });

  it("keeps the round-trip cap equal to the engine's", () => {
    expect(ROUND_TRIPS).toBe(ENGINE_ROUND_TRIPS);
  });

  it("says what a cloud step sends, and local for a step on this machine whatever its data rule", () => {
    expect(rowOf({ agentId: "architect", data: "summary-after-approval" } as Partial<WorkflowStepView>).sends).toBe("summary, after you approve");
    expect(rowOf({ agentId: "architect", data: "none" } as Partial<WorkflowStepView>).sends).toBe("nothing");
    expect(rowOf({ agentId: "architect", data: "repo-and-diff" } as Partial<WorkflowStepView>).sends).toBe("repo + diff");
    expect(rowOf({ data: "repo-and-diff" }).sends).toBe("local");
    expect(rowOf({ data: "none" }).sends).toBe("local");
  });

  it("marks an agent that is not set up, and names it by its id", () => {
    const row = stepFacts({ steps: [{ ...review, agentId: "reviewr", agentAccess: undefined } as WorkflowStepView] }, agents)[0]!;
    expect(row.agent).toMatchObject({ id: "reviewr", name: "reviewr", known: false, tool: undefined });
    expect(stepFacts(planAndBuild, agents).every((each) => each.agent.known)).toBe(true);
  });
});

describe("startSentence", () => {
  it("says what New work asks for", () => {
    expect(startSentence(planAndBuild)).toBe("Needs a task description and one repo.");
    expect(startSentence({ start: { needs: ["text", "repos"], askBeforeCloud: true, notify: true } })).toBe(
      "Needs a task description and one or more repos. Asks before each cloud step. Sends a notification when it needs you or ends.",
    );
    expect(startSentence({ start: { needs: [], askBeforeCloud: false, notify: false } })).toBe("Needs nothing to start.");
  });
});

describe("usesOf", () => {
  it("lists repos and connections with the steps that use them", () => {
    const workflow = {
      ...planAndBuild,
      uses: { repos: { picked: "read", named: [{ repoId: "orders-api", access: "edit" }] }, connections: [{ connectionId: "app-insights-prod", access: "query" }, { connectionId: "gone", access: "read" }], commands: [] as string[] },
      steps: [{ ...plan, connections: [{ connectionId: "app-insights-prod", access: "query" }] }, build],
    } as WorkflowView;
    expect(usesOf(workflow, setup.connections as never)).toEqual({
      repos: [
        { name: "the repo you pick", detail: "read · nothing committed" },
        { name: "orders-api", detail: "edit" },
      ],
      connections: [
        { name: "App Insights · prod", detail: "query · used by Plan" },
        { name: "gone", detail: "read" },
      ],
    });
  });
});

describe("accessNote", () => {
  const uses = (picked: "read" | "edit" | undefined, named: { repoId: string; access: "read" | "edit" }[] = [], commands: string[] = []) =>
    ({ uses: { repos: { picked, named }, connections: [], commands } }) as unknown as WorkflowView;
  it("follows the picked repo, as the engine does: read-only for read, changes code for edit", () => {
    expect(accessNote(uses("read"), false)).toBe("read-only");
    expect(accessNote(uses("edit"), false)).toBe("changes code");
    // The engine works only in the picked repo, so a named edit repo does not change the answer.
    expect(accessNote(uses("read", [{ repoId: "billing-api", access: "edit" }]), false)).toBe("read-only");
  });

  it("makes no read-only promise when a step's agent may run commands", () => {
    expect(accessNote(uses("read"), true)).toBeUndefined();
    expect(accessNote(uses("edit"), true)).toBe("changes code");
  });

  it("ignores the commands the workflow lists: its agents never get them", () => {
    expect(accessNote(uses("read", [], ["node"]), false)).toBe("read-only");
  });

  it("makes no promise when the engine does not say", () => {
    expect(accessNote(uses("read"), undefined)).toBeUndefined();
    expect(accessNote(uses("edit"), undefined)).toBe("changes code");
  });
});

describe("the list row", () => {
  it("has a symbol and a word for the state", () => {
    expect(statusOf(planDetail.entry)).toEqual({ symbol: "✓", word: "valid", tone: "pass" });
    expect(statusOf(flakyEntry)).toEqual({ symbol: "✕", word: "2 problems", tone: "fail" });
    expect(statusOf({ problemCount: 1 }).word).toBe("1 problem");
  });

  it("names the place and falls back to the file name", () => {
    expect(placeOf(flakyEntry)).toBe("checkout-web/.tokama/workflows/flaky-test-fix.yaml");
    expect(placeOf(builtinEntry)).toBe("built-in");
    expect(titleOf(flakyEntry)).toBe("flaky-test-fix.yaml");
    expect(titleOf(builtinEntry)).toBe("Quick fix");
  });
});

describe("the finish words", () => {
  it("names the outside-changes finish", () => {
    expect(FINISH["outside-changes"]).toEqual({ name: "Outside changes", text: "made outside the repo, such as tickets" });
  });
});

describe("small words", () => {
  it("joins lists and times", () => {
    expect(andList([])).toBe("");
    expect(andList(["a"])).toBe("a");
    expect(andList(["a", "b", "c"])).toBe("a, b and c");
    expect(budgetText(90)).toBe("1 h 30 m");
    expect(budgetText(45)).toBe("45 m");
    expect(budgetText(120)).toBe("2 h 00 m");
  });
});
