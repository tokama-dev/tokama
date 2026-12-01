import { type Agent, type AgentId, type CliHealth, loadBuiltins } from "@tokama/core";
import { describe, expect, it } from "vitest";
import { agentAccessOf, resolveAgent, roleLine, shellOffWarning, workflowSummary, toolProblems } from "./config.js";

describe("resolveAgent", () => {
  const agent = (cliId: Agent["cliId"], shell: boolean): Agent => ({ id: "worker" as AgentId, name: "Worker", cliId, model: "m", limits: { edit: true, shell, web: false }, role: "", owner: { kind: "personal" } });
  const resolve = (found: Agent) => resolveAgent({ agents: [found], broken: [], problems: [] }, found.id);

  it("runs an agent with or without a shell on Codex CLI and on Claude Code", () => {
    for (const cliId of ["codex-cli", "claude-code"] as const) {
      for (const shell of [true, false]) {
        const found = agent(cliId, shell);
        expect(resolve(found)).toBe(found);
      }
    }
  });

  it("warns for an agent with the shell off on Codex CLI, which runs it with the shell on, and never for the others", () => {
    expect(shellOffWarning(agent("codex-cli", false))).toBe("Codex CLI can't turn its shell off. This agent will run with shell on.");
    expect(shellOffWarning(agent("codex-cli", true))).toBeUndefined();
    expect(shellOffWarning(agent("claude-code", false))).toBeUndefined();
  });

  it("tells the step's access that Codex CLI runs a shell-off agent with the shell on, so the screens warn", () => {
    const access = (cliId: Agent["cliId"], shell: boolean) => agentAccessOf({ agents: [agent(cliId, shell)], broken: [], problems: [] }, "worker" as AgentId);
    expect(access("codex-cli", false)).toMatchObject({ shell: true, shellForcedOn: true });
    expect(access("codex-cli", true)).toMatchObject({ shell: true });
    expect(access("codex-cli", true)).not.toHaveProperty("shellForcedOn");
    expect(access("claude-code", false)).toMatchObject({ shell: false });
    expect(access("claude-code", false)).not.toHaveProperty("shellForcedOn");
  });

  it("refuses a local model, whatever its limits", () => {
    expect(resolve(agent("ollama", false))).toEqual({ problem: expect.stringContaining("does not run local models yet") });
  });
});

describe("workflowSummary", () => {
  it("passes the warnings of the workflow's load on, after the problems found here", async () => {
    const load = (await loadBuiltins(new Map([["builder", { cloud: false }]]))).find((candidate) => candidate.ok);
    if (!load?.ok) throw new Error("no built-in workflow loaded");
    const note = 'Line 14: Step "review": "if_failed" has no effect on a reviewer step; use "if_changes_requested".';
    const summary = workflowSummary(load.workflow, { agents: [], broken: [], problems: [] }, [note], []);
    expect(summary.warnings.at(-1)).toBe(note);
  });
});

describe("the tool of each step", () => {
  const worker = (cliId: Agent["cliId"], shell = true): Agent => ({ id: "builder" as AgentId, name: "Builder", cliId, model: "m", limits: { edit: true, shell, web: false }, role: "Build it.", owner: { kind: "personal" } });
  const loaded = (agent: Agent) => ({ agents: [agent], broken: [], problems: [] });
  const claude: CliHealth = { cliId: "claude-code", installed: true, loggedIn: true, version: "2.1.331" };
  const codex: CliHealth = { cliId: "codex-cli", installed: true, loggedIn: true, version: "0.172.0" };

  const builtin = async () => {
    const load = (await loadBuiltins(new Map([["architect", { cloud: true }], ["builder", { cloud: true }], ["reviewer", { cloud: true }], ["helper", { cloud: true }]]))).find((candidate) => candidate.ok && candidate.workflow.steps.some((step) => step.agentId === "builder"));
    if (!load?.ok) throw new Error("no built-in workflow with the builder loaded");
    return load.workflow;
  };

  it("names the tool and its state on every step with an agent, and leaves the steps Tokama runs alone", async () => {
    const workflow = await builtin();
    const summary = workflowSummary(workflow, loaded(worker("claude-code")), [], [claude]);
    for (const step of summary.steps) {
      if (step.agentId === "builder") expect(step.agentTool).toEqual({ cliId: "claude-code", state: "ready" });
      else expect(step).not.toHaveProperty("agentTool");
    }
  });

  it("shows the shell switch of the agent in the step's access, on either CLI", async () => {
    const workflow = await builtin();
    for (const [cliId, health] of [["codex-cli", codex], ["claude-code", claude]] as const) {
      for (const shell of [true, false]) {
        const step = workflowSummary(workflow, loaded(worker(cliId, shell)), [], [health]).steps.find((entry) => entry.agentId === "builder");
        // Codex CLI cannot turn its shell off: the step line says what the step gets.
        expect(step?.agentAccess).toMatchObject({ edit: true, shell: shell || cliId === "codex-cli", web: false });
        expect(step?.agentAccess).not.toHaveProperty("commands");
      }
    }
  });

  it("leaves access and tool out for an agent on a local model", async () => {
    const workflow = await builtin();
    const step = workflowSummary(workflow, loaded(worker("ollama")), [], [claude]).steps.find((entry) => entry.agentId === "builder");
    expect(step).not.toHaveProperty("agentAccess");
    expect(step).not.toHaveProperty("agentTool");
  });

  it("carries the engine's sentence when the tool is not ready", async () => {
    const workflow = await builtin();
    const gone = workflowSummary(workflow, loaded(worker("codex-cli")), [], [{ cliId: "codex-cli", installed: false, loggedIn: false, message: "Codex CLI is not installed." }]);
    expect(gone.steps.find((entry) => entry.agentId === "builder")?.agentTool).toEqual({ cliId: "codex-cli", state: "not_installed", problem: "Builder runs on Codex CLI, which is not installed." });
    const old = workflowSummary(workflow, loaded(worker("codex-cli")), [], [{ ...codex, version: "0.169.0", message: "Codex CLI 0.172.0 or newer is needed." }]);
    expect(old.steps.find((entry) => entry.agentId === "builder")?.agentTool).toEqual({ cliId: "codex-cli", state: "needs_fix", problem: "Builder runs on Codex CLI 0.169.0, which is too old. Tokama needs 0.172.0 or newer." });
  });

  it("names no tool for an agent whose file is missing or does not load", async () => {
    const workflow = await builtin();
    const summary = workflowSummary(workflow, { agents: [], broken: [], problems: [] }, [], [claude]);
    expect(summary.steps.every((step) => step.agentTool === undefined)).toBe(true);
  });

  it("lists the sentence of each step whose tool is not ready, once", async () => {
    const workflow = await builtin();
    expect(toolProblems(workflow, loaded(worker("claude-code")), [claude])).toEqual([]);
    // A CLI the health check did not list is not checked (sample mode): nothing to refuse for.
    expect(toolProblems(workflow, loaded(worker("codex-cli")), [claude])).toEqual([]);
    expect(toolProblems(workflow, loaded(worker("codex-cli")), [claude, { cliId: "codex-cli", installed: true, loggedIn: false }])).toEqual(["Builder runs on Codex CLI, which is not logged in."]);
  });
});

describe("roleLine", () => {
  it("is the first line with text, trimmed", () => {
    expect(roleLine("\n  \n  You review a diff.  \nThen more.")).toBe("You review a diff.");
  });

  it("is undefined for a role with no text", () => {
    expect(roleLine(" \n\t\n")).toBeUndefined();
  });

  it("cuts a long line to the 200 characters the setup allows, ending in an ellipsis", () => {
    const line = roleLine("x".repeat(300));
    expect(line).toHaveLength(200);
    expect(line?.endsWith("…")).toBe(true);
  });
});
