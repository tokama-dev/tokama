// The built-in workflows, agents and prompts fit together: every step of each built-in workflow
// has a built-in agent, passes validation, and builds a prompt with nothing dropped.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { loadAgents, type Agent } from "../config/index.js";
import { buildPrompt } from "../prompting/index.js";
import { loadBuiltins, workflowWarnings } from "../workflows/index.js";

const home = mkdtempSync(join(tmpdir(), "tokama-builtins-"));
afterAll(() => rmSync(home, { recursive: true, force: true }));

describe("built-in workflows with the built-in agents", async () => {
  const { agents, broken } = await loadAgents({ tokamaHome: home });
  const byId = new Map<string, Agent>(agents.map((agent) => [agent.id, agent]));
  const loads = await loadBuiltins(new Map(agents.map((agent) => [agent.id, { cloud: agent.cliId !== "ollama" }])));

  it("has the agents the workflows name and none broken", () => {
    expect(broken).toEqual([]);
    expect([...byId.keys()]).toEqual(["analyst", "architect", "builder", "helper", "investigator", "reviewer"]);
    expect(agents.filter((agent) => !agent.limits.edit).map((agent) => agent.id)).toEqual(["analyst", "architect", "helper", "investigator", "reviewer"]);
  });

  it("loads every built-in workflow with no problem and no warning", () => {
    expect(loads).toHaveLength(5);
    for (const load of loads) {
      if (!load.ok) throw new Error(JSON.stringify(load));
      expect(load.warnings).toEqual([]);
      expect(workflowWarnings(load.workflow)).toEqual([]);
    }
  });

  it("no step asks an agent that has no shell to run anything", () => {
    for (const load of loads) {
      if (!load.ok) throw new Error(JSON.stringify(load));
      for (const step of load.workflow.steps) {
        if (byId.get(step.agentId)?.limits.shell !== false) continue;
        expect(step.instructions.text.replace(/\s+/g, " "), `${load.workflow.id}/${step.id}`).not.toMatch(/\brun\b.*\b(tests?|checks?|commands?)\b/i);
      }
    }
  });

  it("both steps of Investigate incident run on the Investigator, which cannot edit", () => {
    const load = loads.find((candidate) => candidate.ok && candidate.workflow.id === "investigate-incident");
    if (!load?.ok) throw new Error("no investigate-incident");
    expect(load.workflow.steps.map((step) => byId.get(step.agentId)?.name)).toEqual(["Investigator", "Investigator"]);
    expect(byId.get("investigator")?.limits.edit).toBe(false);
  });

  it.each(["quick-change", "plan-and-build", "review-only", "ask", "investigate-incident"])("%s: each step builds a prompt that leaves nothing out", (id) => {
    const load = loads.find((candidate) => candidate.ok && candidate.workflow.id === id);
    if (!load?.ok) throw new Error(`no ${id}`);
    const { workflow } = load;
    // The run loop gives a seen step's reply as its `summary`.
    const results = Object.fromEntries(workflow.steps.map((step) => [step.id, { summary: `SUMMARY-OF-${step.id}` }]));
    for (const step of workflow.steps) {
      const agent = byId.get(step.agentId);
      if (agent === undefined) throw new Error(`no agent ${step.agentId}`);
      const prompt = buildPrompt({
        workflow,
        stepId: step.id,
        agent,
        results,
        itemText: "Round the invoice total to cents.",
        repoContext: { diff: "diff --git a/a.ts b/a.ts" },
        approvedSummary: "approved",
      });
      if (!prompt.ok) throw new Error(`${id}/${step.id}: ${prompt.error.message}`);
      expect(prompt.value.record.warnings, `${id}/${step.id}`).toEqual([]);
      for (const seen of step.sees) expect(prompt.value.user).toContain(`SUMMARY-OF-${seen}`);
      for (const other of workflow.steps.filter((candidate) => !step.sees.includes(candidate.id))) expect(prompt.value.user).not.toContain(`SUMMARY-OF-${other.id}`);
    }
  });
});
