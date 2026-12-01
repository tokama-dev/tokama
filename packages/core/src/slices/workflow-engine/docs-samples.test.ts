// The sample workflow files in docs/workflows/ pass the same validator as a repo's own workflows,
// with the built-in agents they name.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { loadAgents } from "../config/index.js";
import { validateWorkflow, workflowWarnings } from "../workflows/index.js";

const samples = fileURLToPath(new URL("../../../../../docs/workflows/", import.meta.url));

describe("docs/workflows samples", async () => {
  const { agents } = await loadAgents({ tokamaHome: join(samples, "no-such-home") });
  const names = readdirSync(samples).filter((name) => name.endsWith(".yaml"));

  it("has the Azure sample of Investigate incident", () => {
    expect(names).toContain("investigate-incident-azure.yaml");
  });

  it.each(names)("%s loads without problems or warnings", async (name) => {
    const result = await validateWorkflow(readFileSync(join(samples, name), "utf8"), {
      ref: "orders-api/sample" as never,
      source: { kind: "repo", repoId: "orders-api" as never, file: `.tokama/workflows/${name}` },
      agents: new Map(agents.map((agent) => [agent.id, { cloud: true }])),
    });
    if (!result.ok) throw new Error(result.error.map((problem) => `line ${problem.line}: ${problem.message}`).join("\n"));
    expect(workflowWarnings(result.value)).toEqual([]);
    expect(result.value.uses.repos.picked).toBe("read");
    expect(result.value.steps.map((step) => step.agentId)).toEqual(["investigator", "investigator"]);
  });
});
