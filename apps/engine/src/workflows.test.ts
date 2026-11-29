import { API_VERSION, encodeLine, MAX_WORKFLOW_ENTRIES, parseQueryResult, type WorkflowLoad } from "@tokama/core";
import { describe, expect, it } from "vitest";
import { sampleAgentAccess } from "./sample/data.js";
import { sampleWorkflowLoads } from "./sample/workflows.js";
import { workflowDetail, workflowEntries, type WorkflowFiles } from "./workflows.js";

const FOLDER_PROBLEM: WorkflowLoad = { ok: false, origin: "inventory-service", file: ".tokama/workflows", problems: [{ line: 1, message: "The workflows folder cannot be read." }] };

async function files(repoPath: WorkflowFiles["repoPath"] = () => undefined): Promise<WorkflowFiles> {
  return { loads: [...(await sampleWorkflowLoads()), FOLDER_PROBLEM], repoPath };
}

describe("workflowEntries", () => {
  it("lists every file, loaded or not, by origin and repo-relative path", async () => {
    expect(workflowEntries(await files())).toEqual([
      { origin: "orders-api", file: ".tokama/workflows/plan-and-build.yaml", ref: "orders-api/plan-and-build", name: "Plan and build", icon: "hammer", color: "sky", problemCount: 0, openable: false },
      { origin: "checkout-web", file: ".tokama/workflows/flaky-test-fix.yaml", ref: "checkout-web/flaky-test-fix", problemCount: 2, openable: false },
      { origin: "inventory-service", file: ".tokama/workflows", problemCount: 1, openable: false },
    ]);
  });

  it("marks a file openable only when its repo is on this machine and the file was read", async () => {
    const entries = workflowEntries(await files((id) => `/work/${id}`));
    expect(entries.map((entry) => entry.openable)).toEqual([true, true, false]);
  });

  it("never marks a built-in openable", () => {
    const builtin: WorkflowLoad = { ok: false, ref: "builtin/quick-fix" as never, origin: "builtin", file: "builtin/quick-fix", problems: [{ line: 3, message: "x" }], text: "name: x\n" };
    expect(workflowEntries({ loads: [builtin], repoPath: () => "/work/builtin" })[0]?.openable).toBe(false);
  });
});

describe("workflowDetail", () => {
  it("gives a loaded workflow without its instruction text, with the file text and no path for a sample repo", async () => {
    const detail = workflowDetail(await files(), { origin: "orders-api", file: ".tokama/workflows/plan-and-build.yaml" });
    expect(detail?.problems).toEqual([]);
    expect(detail?.path).toBeNull();
    expect(detail?.text).toContain("name: Plan and build");
    expect(detail?.workflow?.steps.map((step) => [step.id, step.doneWhen, step.instructionsFile])).toEqual([
      ["plan", "you approve", "instructions/plan.md"],
      ["build", "checks pass", "instructions/build.md"],
      ["review", "reviewer approves", "instructions/review.md"],
    ]);
    expect(JSON.stringify(detail)).not.toContain("Keep the diff small");
    expect(parseQueryResult("workflow_detail", detail).ok).toBe(true);
  });

  it("gives the problems with their lines and no workflow when the file does not load", async () => {
    const detail = workflowDetail(await files(), { origin: "checkout-web", file: ".tokama/workflows/flaky-test-fix.yaml" });
    expect(detail?.workflow).toBeNull();
    expect(detail?.problems).toEqual([
      { line: 20, message: 'Step "review" uses agent "reviewr", which is not set up. Did you mean "reviewer"?' },
      { line: 24, message: 'Step "review": "if_changes_requested" goes back to "buld", which is not a step in this workflow. Did you mean "build"?' },
    ]);
    expect(parseQueryResult("workflow_detail", detail).ok).toBe(true);
  });

  it("says whether a step's agent may run commands, only when the caller can tell", async () => {
    const key = { origin: "orders-api", file: ".tokama/workflows/plan-and-build.yaml" };
    expect(workflowDetail(await files(), key)).not.toHaveProperty("agentsRunCommands");
    for (const answer of [true, false]) {
      const detail = workflowDetail({ ...(await files()), agentsRunCommands: () => answer }, key);
      expect(detail?.agentsRunCommands).toBe(answer);
      expect(parseQueryResult("workflow_detail", detail).ok).toBe(true);
    }
    // A file that does not load has no workflow to ask about.
    const broken = workflowDetail({ ...(await files()), agentsRunCommands: () => true }, { origin: "checkout-web", file: ".tokama/workflows/flaky-test-fix.yaml" });
    expect(broken).not.toHaveProperty("agentsRunCommands");
  });

  it("gives each step what its agent may do, only when the caller can tell", async () => {
    const key = { origin: "orders-api", file: ".tokama/workflows/plan-and-build.yaml" };
    const plain = workflowDetail(await files(), key);
    expect(plain?.workflow?.steps.map((step) => step.agentAccess)).toEqual([undefined, undefined, undefined]);
    const detail = workflowDetail({ ...(await files()), agentAccess: (_workflow, agentId) => sampleAgentAccess(agentId) }, key);
    const steps = detail?.workflow?.steps ?? [];
    expect(steps.map((step) => step.agentAccess?.name)).toEqual(["Architect", "Local builder", "Reviewer"]);
    expect(steps[1]?.agentAccess).toMatchObject({ edit: true, commands: ["pnpm test"] });
    expect(parseQueryResult("workflow_detail", detail).ok).toBe(true);
    // An agent that cannot run has no access to show.
    const none = workflowDetail({ ...(await files()), agentAccess: () => undefined }, key);
    expect(none?.workflow?.steps.map((step) => step.agentAccess)).toEqual([undefined, undefined, undefined]);
  });

  it("gives the full path of a repo file on this machine", async () => {
    const detail = workflowDetail(await files((id) => `/work/${id}`), { origin: "orders-api", file: ".tokama/workflows/plan-and-build.yaml" });
    expect(detail?.path).toBe("/work/orders-api/.tokama/workflows/plan-and-build.yaml");
  });

  it("gives no text and no path for a folder it could not list", async () => {
    const detail = workflowDetail(await files((id) => `/work/${id}`), { origin: "inventory-service", file: ".tokama/workflows" });
    expect(detail).toMatchObject({ text: null, path: null, workflow: null, problems: [{ line: 1 }] });
  });

  it("finds nothing at an unknown place", async () => {
    expect(workflowDetail(await files(), { origin: "orders-api", file: ".tokama/workflows/gone.yaml" })).toBeUndefined();
  });

  it("drops the text, not the problems, when the file would make the reply too large to send", () => {
    // 200 000 control characters: within the read limit, but over a megabyte as JSON.
    const text = "\u0001".repeat(200_000);
    const load: WorkflowLoad = { ok: false, origin: "orders-api", file: ".tokama/workflows/odd.yaml", problems: [{ line: 1, message: "The file cannot be read as a workflow." }], text };
    const detail = workflowDetail({ loads: [load], repoPath: () => undefined }, { origin: "orders-api", file: ".tokama/workflows/odd.yaml" });
    expect(detail).toMatchObject({ text: null, textTooLarge: true, problems: [{ line: 1 }] });
    const reply = encodeLine({ apiVersion: API_VERSION, kind: "reply", requestId: "r".repeat(128), result: { ok: true, data: detail } });
    expect(reply.ok).toBe(true);
  });

  it("sends the text of an ordinary file", async () => {
    const detail = workflowDetail(await files(), { origin: "orders-api", file: ".tokama/workflows/plan-and-build.yaml" });
    expect(detail?.textTooLarge).toBe(false);
  });

  it("lists no more files than a reply may hold", () => {
    const loads: WorkflowLoad[] = Array.from({ length: MAX_WORKFLOW_ENTRIES + 5 }, (_, i) => ({ ok: false, origin: "orders-api", file: `.tokama/workflows/t${i}.yaml`, problems: [{ line: 1, message: "x" }] }));
    const entries = workflowEntries({ loads, repoPath: () => undefined });
    expect(entries).toHaveLength(MAX_WORKFLOW_ENTRIES);
    expect(parseQueryResult("workflows", { workflows: entries }).ok).toBe(true);
  });

  it("keeps a reply inside the schema's limits", () => {
    const many: WorkflowLoad = { ok: false, origin: "orders-api", file: ".tokama/workflows/big.yaml", problems: Array.from({ length: 150 }, (_, i) => ({ line: i + 1, message: "x".repeat(2000) })), text: "" };
    const detail = workflowDetail({ loads: [many], repoPath: () => undefined }, { origin: "orders-api", file: ".tokama/workflows/big.yaml" });
    expect(detail?.problems).toHaveLength(100);
    expect(detail?.entry.problemCount).toBe(150);
    expect(parseQueryResult("workflow_detail", detail).ok).toBe(true);
  });
});
