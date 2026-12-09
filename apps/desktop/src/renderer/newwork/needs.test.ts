import type { AgentSummary, RepoSummary, WorkflowSummary } from "@tokama/core";
import { describe, expect, it } from "vitest";
import { inputsReason, inputsToSend, MAX_READS, missingInputs, namedIn, noteOf, readChoices, readerOf, readFacts, readsAllowed, repoMode, runsCommands, stepSegments, toolProblems, wayOut } from "./needs.js";

const agents = [
  { id: "architect", name: "Architect", cliId: "claude-code", model: "opus", runsOn: "cloud" },
  { id: "local-builder", name: "Local builder", cliId: "claude-code", model: "qwen", runsOn: "local" },
  { id: "reviewer", name: "Reviewer", cliId: "codex-cli", model: "gpt-5-codex", runsOn: "cloud" },
] as unknown as AgentSummary[];
const askWith = (agentId: string) => ({ steps: [{ name: "Answer", stage: "working", agentId, data: "repo-and-diff" }] }) as never;
const repos = [
  { id: "orders-api", baseBranch: "main", checks: [] },
  { id: "payments-api", baseBranch: "main", checks: [] },
  { id: "inventory-service", baseBranch: "develop", checks: [] },
  { id: "ledger-core", baseBranch: "main", checks: [], localOnly: true },
  { id: "old-reports", baseBranch: "main", checks: [], path: "~/src/old-reports", folder: "missing" },
] as unknown as RepoSummary[];
const cloud = readerOf(askWith("architect"), agents);

describe("repoMode", () => {
  const start = (fields: Record<string, unknown>) => ({ start: { needs: ["text"], askBeforeCloud: false, ...fields } }) as never;
  it("is a picker for a workflow that works in a repo, and when the setup says nothing", () => {
    expect(repoMode(start({ needs: ["text", "repo"] }))).toBe("picker");
    expect(repoMode(start({ needs: ["text", "repos"], repoOptional: true }))).toBe("picker");
    expect(repoMode(start({}))).toBe("picker");
    expect(repoMode(undefined)).toBe("picker");
  });

  it("is none for a workflow that uses no repo, and optional for one that may read a repo", () => {
    expect(repoMode(start({ repoOptional: true }))).toBe("none");
    expect(repoMode(start({ repoOptional: true, readsRepos: true }))).toBe("optional");
  });
});

describe("the inputs of a workflow", () => {
  const declared = {
    inputs: [
      { id: "environment", label: "Environment", type: "choice", options: ["prod", "staging"], required: true },
      { id: "ticket", label: "Ticket id", type: "line", required: false },
      { id: "alert", label: "Alert", type: "text", required: true },
    ],
  } as never;

  it("finds the required inputs that are empty, counting spaces as empty, in the workflow's order", () => {
    expect(missingInputs(declared, {}).map((input) => input.id)).toEqual(["environment", "alert"]);
    expect(missingInputs(declared, { environment: "prod", alert: " \n " }).map((input) => input.id)).toEqual(["alert"]);
    expect(missingInputs(declared, { environment: "prod", alert: "5xx" })).toEqual([]);
    expect(missingInputs({} as never, {})).toEqual([]);
    expect(missingInputs(undefined, {})).toEqual([]);
  });

  it("says what is missing in one short phrase", () => {
    expect(inputsReason([])).toBeUndefined();
    expect(inputsReason([{ label: "Environment" }])).toBe("Environment is required");
    expect(inputsReason([{ label: "Environment" }, { label: "Alert" }])).toBe("Fill in Environment and Alert");
    expect(inputsReason([{ label: "A" }, { label: "B" }, { label: "C" }])).toBe("Fill in A, B, and C");
  });

  it("sends each given input as written, and none that is empty or that the workflow does not declare", () => {
    expect(inputsToSend(declared, { environment: "prod", ticket: "  ", alert: " x\ny ", other: "z" })).toEqual({ environment: "prod", alert: " x\ny " });
    expect(inputsToSend(declared, { ticket: " " })).toBeUndefined();
    expect(inputsToSend({} as never, { environment: "prod" })).toBeUndefined();
  });
});

describe("readsAllowed", () => {
  it("is true for every workflow the engine marks as only reading, built-in or the repo's own", () => {
    const workflow = (readsRepos: boolean) => ({ start: { needs: ["text", "repo"], askBeforeCloud: false, ...(readsRepos && { readsRepos: true }) } }) as never;
    expect(readsAllowed(workflow(true))).toBe(true);
    expect(readsAllowed(workflow(false))).toBe(false);
    expect(readsAllowed(undefined)).toBe(false);
  });
});

describe("readerOf", () => {
  it("names the agent, its CLI, and whether it runs in the cloud", () => {
    expect(cloud).toEqual({ name: "Architect", backend: "Claude Code", cloud: true, claudeCode: true });
    expect(readerOf(askWith("local-builder"), agents)).toMatchObject({ cloud: false, claudeCode: true });
    expect(readerOf(askWith("reviewer"), agents)).toMatchObject({ cloud: true, claudeCode: false });
  });

  it("is undefined for a workflow with no agent step", () => {
    expect(readerOf({ steps: [{ name: "Run checks", stage: "verifying", data: "none" }] } as never, agents)).toBeUndefined();
    expect(readerOf(undefined, agents)).toBeUndefined();
  });
});

describe("readChoices", () => {
  it("lists every repo but the main one, in the setup's order", () => {
    expect(readChoices(repos, "orders-api", [], cloud).map((choice) => choice.id)).toEqual(["payments-api", "inventory-service", "ledger-core", "old-reports"]);
  });

  it("keeps a local-only repo with a cloud agent and a repo whose folder is gone, each with its reason", () => {
    const [, , ledger, old] = readChoices(repos, "orders-api", [], cloud);
    expect(ledger?.blocked).toMatchObject({ kind: "local_only", note: "Repo set to Local AI only. Architect runs on Claude Code, so its code cannot be sent." });
    expect(ledger?.blocked?.mark).toMatchObject({ symbol: "✕", word: "refused" });
    expect(old?.blocked).toMatchObject({ kind: "missing", note: "Folder not found: ~/src/old-reports.", settings: true });
    expect(old?.blocked?.mark.symbol).toBe("!");
  });

  it("lets a local-only repo be picked when the agent runs on this computer", () => {
    const local = readerOf(askWith("local-builder"), agents);
    expect(readChoices(repos, "orders-api", [], local).find((choice) => choice.id === "ledger-core")?.blocked).toBeUndefined();
  });

  it(`stops at ${MAX_READS} picks: the others say to remove one first, and a picked repo can always be removed`, () => {
    const choices = readChoices(repos, "orders-api", ["payments-api", "inventory-service"], cloud);
    expect(choices.map((choice) => [choice.id, choice.picked, choice.blocked?.note])).toEqual([
      ["payments-api", true, undefined],
      ["inventory-service", true, undefined],
      ["ledger-core", false, "Repo set to Local AI only. Architect runs on Claude Code, so its code cannot be sent."],
      ["old-reports", false, "Folder not found: ~/src/old-reports."],
    ]);
    const third = readChoices([...repos, { id: "billing-web", baseBranch: "main", checks: [] } as unknown as RepoSummary], "orders-api", ["payments-api", "inventory-service"], cloud).at(-1);
    expect(third?.blocked?.note).toBe("2 picked · remove one first");
  });
});

describe("readFacts", () => {
  it("is undefined while nothing is picked or there is no main repo", () => {
    expect(readFacts(repos, "orders-api", [], cloud, "Ask")).toBeUndefined();
    expect(readFacts(repos, undefined, ["payments-api"], cloud, "Ask")).toBeUndefined();
  });

  it("has a line per repo, the main repo first, with what is sent where, and says nothing changes", () => {
    const facts = readFacts(repos, "orders-api", ["payments-api", "inventory-service"], cloud, "Ask")!;
    expect(facts.lines.map((line) => [line.id, line.part, line.sent, line.problem])).toEqual([
      ["orders-api", "main repo", "code the agent reads → Claude Code", undefined],
      ["payments-api", "also read", "code the agent reads → Claude Code", undefined],
      ["inventory-service", "also read", "code the agent reads → Claude Code", undefined],
    ]);
    expect(facts.changes).toBe("nothing · Ask is read-only in all 3 repos");
    expect(facts.reason).toBeUndefined();
    expect(facts.removable).toEqual([]);
  });

  it("says a local agent keeps the code on this computer", () => {
    const facts = readFacts(repos, "orders-api", ["ledger-core"], readerOf(askWith("local-builder"), agents), "Ask")!;
    expect(facts.lines[1]?.sent).toBe("code the agent reads stays on this computer");
    expect(facts.reason).toBeUndefined();
  });

  it("refuses a repo whose folder is gone, and a local-only repo with a cloud agent, and offers to remove them", () => {
    const facts = readFacts(repos, "orders-api", ["old-reports", "ledger-core"], cloud, "Ask")!;
    expect(facts.lines[1]?.problem).toMatchObject({ kind: "missing", text: "Folder not found: ~/src/old-reports.", settings: true });
    expect(facts.lines[2]?.problem).toMatchObject({ kind: "local_only", text: "Local AI only: its code may not go to Claude Code" });
    expect(facts.removable).toEqual(["old-reports", "ledger-core"]);
    expect(facts.reason).toBe("Fix or remove old-reports and ledger-core to start.");
  });

  it("refuses a repo that left the setup", () => {
    const facts = readFacts(repos, "orders-api", ["gone-repo"], cloud, "Ask")!;
    expect(facts.lines[1]?.problem?.text).toBe("No longer set up.");
    expect(facts.removable).toEqual(["gone-repo"]);
  });

  it("refuses the main repo when it is local-only on a cloud agent, with no repo to remove", () => {
    const facts = readFacts(repos, "ledger-core", ["payments-api"], cloud, "Ask")!;
    expect(facts.removable).toEqual([]);
    expect(facts.reason).toBe("ledger-core: Local AI only: its code may not go to Claude Code");
  });

  it("refuses an agent that is not on Claude Code, whatever the repos", () => {
    const facts = readFacts(repos, "orders-api", ["payments-api"], readerOf(askWith("reviewer"), agents), "Ask")!;
    expect(facts.reason).toBe("Ask reads other repos only on Claude Code for now: Reviewer runs on Codex CLI.");
    expect(wayOut(facts, undefined, "Ask")).toBeUndefined();
  });
});

describe("wayOut", () => {
  it("offers Settings for a missing folder and counts the repos left", () => {
    const facts = readFacts(repos, "orders-api", ["old-reports"], cloud, "Ask")!;
    expect(wayOut(facts, cloud, "Ask")).toEqual({ text: "Remove old-reports, or set its new folder in", settings: true, remaining: 1 });
  });

  it("says why a cloud agent cannot read a local-only repo, and that a local agent can", () => {
    const facts = readFacts(repos, "orders-api", ["payments-api", "ledger-core"], cloud, "Ask")!;
    expect(wayOut(facts, cloud, "Ask")).toEqual({ text: "Architect runs on Claude Code, in the cloud. Remove ledger-core, or give Ask an agent that runs on this computer.", settings: false, remaining: 2 });
  });

  it("has nothing to remove when every repo can be read", () => {
    expect(wayOut(readFacts(repos, "orders-api", ["payments-api"], cloud, "Ask")!, cloud, "Ask")).toBeUndefined();
  });
});

describe("namedIn", () => {
  it("finds the repos a message names, as whole ids", () => {
    expect(namedIn("inventory-service cannot be read now: its folder is missing.", ["payments-api", "inventory-service"])).toEqual(["inventory-service"]);
    expect(namedIn("payments-api-v2 cannot be read", ["payments-api"])).toEqual([]);
    expect(namedIn("No repo payments-api.", ["payments-api"])).toEqual(["payments-api"]);
  });
});

const step = (agentId: string, access: { owner: string; repoId?: string; name: string; shell?: boolean }, state = "not_installed") => ({
  agentId,
  agentAccess: { cliId: "claude-code", edit: false, shell: true, web: false, ...access },
  agentTool: { cliId: "claude-code", state },
});
const workflowOf = (...steps: object[]) => ({ steps }) as unknown as Pick<WorkflowSummary, "steps">;

describe("stepSegments", () => {
  const segmentsOf = (...accesses: object[]) =>
    stepSegments(
      { steps: accesses.map((access, index) => ({ name: `Step ${index + 1}`, stage: "working", agentId: "builder", data: "none", agentAccess: { name: "Builder", owner: "builtin", cliId: "claude-code", ...access } })) } as unknown as WorkflowSummary,
      [],
    ).map((segment) => segment.may);

  it("says what each step may do in three fixed words", () => {
    expect(segmentsOf({ edit: true, shell: true, web: true }, { edit: false, shell: true, web: true }, { edit: true, shell: true, web: false })).toEqual([
      "edits · runs commands · web",
      "reads · runs commands · web",
      "edits · runs commands · no web",
    ]);
  });

  it("says no commands and no web when the agent file turns them off", () => {
    expect(segmentsOf({ edit: false, shell: false, web: false })).toEqual(["reads · no commands · no web"]);
  });

  it("flags a step whose file says shell off but whose tool runs it with the shell on, still saying it runs commands", () => {
    const workflow = { steps: [{ name: "Fix", stage: "working", agentId: "builder", data: "none", agentAccess: { name: "Builder", owner: "builtin", cliId: "codex-cli", edit: true, shell: true, shellForcedOn: true, web: true } }, { name: "Review", stage: "working", agentId: "builder", data: "none", agentAccess: { name: "Builder", owner: "builtin", cliId: "codex-cli", edit: true, shell: true, web: true } }] } as unknown as WorkflowSummary;
    expect(stepSegments(workflow, []).map((segment) => [segment.may, segment.shellForcedOn])).toEqual([["edits · runs commands · web", true], ["edits · runs commands · web", false]]);
  });

  it("says nothing for a step Tokama runs itself or an agent the engine did not resolve", () => {
    const own = { steps: [{ name: "Run checks", stage: "verifying", data: "none" }, { name: "Fix", stage: "working", agentId: "gone", data: "none" }] } as unknown as WorkflowSummary;
    expect(stepSegments(own, []).map((segment) => segment.may)).toEqual([undefined, undefined]);
  });
});

describe("runsCommands and noteOf", () => {
  it("says Runs as you only when a step's agent has the shell", () => {
    expect(runsCommands(workflowOf(step("a", { owner: "builtin", name: "A", shell: true })))).toBe(true);
    expect(runsCommands(workflowOf(step("a", { owner: "builtin", name: "A", shell: false })))).toBe(false);
    expect(runsCommands(workflowOf({ name: "Run checks" }))).toBe(false);
  });

  it("calls a task 'changes code' and an investigation 'read-only', whatever its agents may run", () => {
    expect(noteOf({ kind: "task" })).toBe("changes code");
    expect(noteOf({ kind: "investigation" })).toBe("read-only");
  });
});

describe("toolProblems", () => {
  it("names each agent as Settings finds it, so a repo agent that shares an id with a built-in one is not mixed up", () => {
    const problems = toolProblems(workflowOf(step("builder", { owner: "repo", repoId: "orders-api", name: "Builder" }), step("builder", { owner: "builtin", name: "Builder" })));
    expect(problems).toHaveLength(1);
    expect(problems[0]?.names).toEqual(["Builder", "Builder"]);
    expect(problems[0]?.agents).toEqual([
      { id: "builder", owner: "repo", repoId: "orders-api" },
      { id: "builder", owner: "builtin", repoId: undefined },
    ]);
  });

  it("keeps the names in the order of the agents, so a link carries the name of the agent it opens", () => {
    const problems = toolProblems(workflowOf(step("architect", { owner: "builtin", name: "Architect" }), step("reviewer", { owner: "builtin", name: "Reviewer" })));
    expect(problems[0]?.agents.map((agent) => agent.id)).toEqual(["architect", "reviewer"]);
    expect(problems[0]?.names).toEqual(["Architect", "Reviewer"]);
  });

  it("lists an agent once when two steps run it", () => {
    const problems = toolProblems(workflowOf(step("builder", { owner: "builtin", name: "Builder" }), step("builder", { owner: "builtin", name: "Builder" })));
    expect(problems[0]?.agents).toEqual([{ id: "builder", owner: "builtin", repoId: undefined }]);
    expect(problems[0]?.text).toBe("Builder runs on Claude Code, which is not installed.");
  });

  it("says nothing for a tool that can run", () => {
    expect(toolProblems(workflowOf(step("builder", { owner: "builtin", name: "Builder" }, "ready")))).toEqual([]);
  });
});
