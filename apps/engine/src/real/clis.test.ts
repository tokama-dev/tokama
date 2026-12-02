import { type Agent, type AgentId, type AgentRuntime, type AiCliAdapter, aiCliAdapters, type CliHealth, type ProcessRunner } from "@tokama/core";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { fakeAiCli } from "../testing/fake-ai-cli.js";
import { agentTool, cliName, cliReadiness, cliState, defaultCli, toolProblem } from "./clis.js";
import { defaultRuntime } from "./real.js";

const claude: CliHealth = { cliId: "claude-code", installed: true, loggedIn: true, version: "2.1.331" };
const codex: CliHealth = { cliId: "codex-cli", installed: true, loggedIn: true, version: "0.169.0" };
const both: readonly AiCliAdapter[] = [...aiCliAdapters.filter((adapter) => adapter.id === "claude-code"), fakeAiCli()];

describe("cliState", () => {
  it("maps a health check to how far the CLI can run agents", () => {
    expect([undefined, { ...claude, timedOut: true as const }, { ...claude, installed: false }, { ...claude, loggedIn: false }, claude].map(cliState)).toEqual([
      "not_checked",
      "no_answer",
      "not_installed",
      "not_logged_in",
      "ready",
    ]);
  });

  it("is needs_fix for a CLI that is installed and logged in but whose check has a message (too old, or a sandbox that does not run)", () => {
    expect(cliState({ ...codex, message: "Codex CLI 0.172.0 or newer is needed; this is Codex CLI 0.169.0." })).toBe("needs_fix");
  });

  it("is not needs_fix for a CLI that is not logged in, even with a message", () => {
    expect(cliState({ ...claude, loggedIn: false, message: "Claude Code is not logged in." })).toBe("not_logged_in");
  });
});

describe("toolProblem and agentTool", () => {
  const list = [...aiCliAdapters];
  const old: CliHealth = { ...codex, version: "0.169.0", message: "Codex CLI 0.172.0 or newer is needed; this is Codex CLI 0.169.0." };

  it("has no sentence for a ready CLI, for a CLI nobody checked, or for one whose check ran out of time", () => {
    expect(toolProblem("Builder", "claude-code", claude, list)).toBeUndefined();
    expect(toolProblem("Builder", "claude-code", undefined, list)).toBeUndefined();
    // A slow CLI is not a missing one: Start goes on, and the state still says it did not answer.
    expect(toolProblem("Builder", "claude-code", { ...claude, installed: false, loggedIn: false, timedOut: true }, list)).toBeUndefined();
    expect(agentTool({ name: "Builder", cliId: "claude-code" }, [{ ...claude, timedOut: true }], list)).toEqual({ cliId: "claude-code", state: "no_answer" });
  });

  it("names the agent and the tool for a CLI that is missing or logged out", () => {
    expect(toolProblem("Builder", "claude-code", { ...claude, installed: false }, list)).toBe("Builder runs on Claude Code, which is not installed.");
    expect(toolProblem("Builder", "claude-code", { ...claude, loggedIn: false }, list)).toBe("Builder runs on Claude Code, which is not logged in.");
  });

  it("says a CLI below the minimum is too old, with both versions", () => {
    expect(toolProblem("Reviewer", "codex-cli", old, list)).toBe("Reviewer runs on Codex CLI 0.169.0, which is too old. Tokama needs 0.172.0 or newer.");
    expect(toolProblem("Reviewer", "codex-cli", { ...old, version: "0.172.0-alpha.2" }, list)).toContain("too old");
  });

  it("gives the health check's own words for a CLI that needs a fix for another reason", () => {
    const sandbox: CliHealth = { ...codex, version: "0.172.0", message: "Codex CLI's sandbox cannot run here. Install bubblewrap." };
    expect(toolProblem("Builder", "codex-cli", sandbox, list)).toBe("Builder runs on Codex CLI, which needs a fix. Codex CLI's sandbox cannot run here. Install bubblewrap.");
  });

  it("stops every step of an agent on a CLI that needs a fix, whatever the agent may do", () => {
    const broken: CliHealth = { ...claude, message: "Claude Code could not start." };
    expect(agentTool({ name: "Reviewer", cliId: "claude-code" }, [broken], list)).toEqual({ cliId: "claude-code", state: "needs_fix", problem: "Reviewer runs on Claude Code, which needs a fix. Claude Code could not start." });
    expect(agentTool({ name: "Reviewer", cliId: "codex-cli" }, [old], list)?.problem).toContain("too old");
  });

  it("builds the tool of a step: the CLI, its state and the sentence when there is one", () => {
    expect(agentTool({ name: "Builder", cliId: "claude-code" }, [claude], list)).toEqual({ cliId: "claude-code", state: "ready" });
    expect(agentTool({ name: "Builder", cliId: "codex-cli" }, [old], list)).toEqual({ cliId: "codex-cli", state: "needs_fix", problem: expect.stringContaining("too old") });
  });

  it("names no tool for a CLI this build has no adapter for", () => {
    expect(agentTool({ name: "Builder", cliId: "codex-cli" }, [codex], [])).toBeUndefined();
    expect(agentTool({ name: "Local", cliId: "ollama" }, [], list)).toBeUndefined();
  });
});

describe("defaultCli", () => {
  it("is undefined when no CLI is ready", () => {
    expect(defaultCli([], both)).toBeUndefined();
    expect(defaultCli([{ ...claude, loggedIn: false }, { ...codex, installed: false }], both)).toBeUndefined();
  });

  it("counts a CLI that needs a fix: a helper runs no commands, so it needs none of what a newer version adds", () => {
    expect(defaultCli([{ ...claude, message: "Claude Code 2.1.294 is older than 2.1.315." }, codex], both)).toBe("claude-code");
  });

  it("is the first CLI of the list that is ready, so the second when only it is", () => {
    expect(defaultCli([claude, codex], both)).toBe("claude-code");
    expect(defaultCli([{ ...claude, loggedIn: false }, codex], both)).toBe("codex-cli");
  });

  it("skips a CLI whose check timed out and a CLI with no adapter", () => {
    expect(defaultCli([{ ...claude, timedOut: true }, codex], both)).toBe("codex-cli");
    expect(defaultCli([claude, codex], [fakeAiCli()])).toBe("codex-cli");
    expect(defaultCli([claude], [fakeAiCli()])).toBeUndefined();
  });
});

describe("cliName", () => {
  it("is the adapter's name, else the name Tokama knows, else the id", () => {
    expect(cliName("codex-cli", [fakeAiCli({ name: "Codex" })])).toBe("Codex");
    expect(cliName("claude-code", [])).toBe("Claude Code");
    expect(cliName("codex-cli", [])).toBe("Codex CLI");
    expect(cliName("ollama", [])).toBe("ollama");
  });
});

describe("cliReadiness", () => {
  it("is ready for an installed, logged-in CLI, whatever its version", () => {
    expect(cliReadiness("claude-code", [claude])).toEqual({ ready: true });
    expect(cliReadiness("claude-code", [{ ...claude, version: "1.0.0" }])).toEqual({ ready: true });
  });

  it("is ready for a CLI that needs a fix: the helper path keeps its own rule", () => {
    expect(cliReadiness("claude-code", [{ ...claude, version: "2.1.294", message: "Claude Code 2.1.294 is older than 2.1.315." }])).toEqual({ ready: true });
  });

  it("says why a CLI is not ready, with the health check's own message when it has one", () => {
    expect(cliReadiness("claude-code", [])).toEqual({ ready: false, problem: "Tokama has not checked Claude Code yet. Try again." });
    expect(cliReadiness("claude-code", [{ ...claude, installed: false }])).toEqual({ ready: false, problem: "Claude Code is not installed." });
    expect(cliReadiness("claude-code", [{ ...claude, loggedIn: false }])).toEqual({ ready: false, problem: "Claude Code is installed but not logged in." });
    expect(cliReadiness("claude-code", [{ ...claude, timedOut: true }])).toEqual({ ready: false, problem: "Tokama could not check Claude Code. Try again." });
    expect(cliReadiness("claude-code", [{ ...claude, loggedIn: false, message: "Run claude auth login." }])).toEqual({ ready: false, problem: "Run claude auth login." });
  });

  it("is not ready for a CLI this build has no adapter for, even when it is installed", () => {
    expect(cliReadiness("codex-cli", [codex], [fakeAiCli()])).toEqual({ ready: true });
    expect(cliReadiness("codex-cli", [codex], [])).toEqual({ ready: false, problem: "Tokama cannot run Codex CLI agents yet." });
  });
});

describe("defaultRuntime", () => {
  const runner: ProcessRunner = { run: async () => ({ kind: "not-started", reason: "spawn-error", message: "none", code: "ENOENT" }) };
  const agent = (cliId: Agent["cliId"]): Agent => ({ id: "reviewer" as AgentId, name: "Reviewer", cliId, model: "m", limits: { edit: false, shell: false, web: false }, role: "", owner: { kind: "personal" } });

  it("gives an agent the runtime of the adapter for its CLI, made once", () => {
    const runtime: AgentRuntime = { launch: () => (async function* () {})() };
    let made = 0;
    const adapter: AiCliAdapter = { ...fakeAiCli(), createRuntime: () => (made++, runtime) };
    const pick = defaultRuntime(runner, "/tokama-home", undefined, [adapter]);
    expect(pick(agent("codex-cli"))).toBe(runtime);
    expect(pick(agent("codex-cli"))).toBe(runtime);
    expect(made).toBe(1);
  });

  it("gives no runtime to an agent whose CLI has no adapter", () => {
    const pick = defaultRuntime(runner, "/tokama-home", undefined, [fakeAiCli()]);
    expect(pick(agent("claude-code"))).toBeUndefined();
    expect(pick(agent("ollama"))).toBeUndefined();
    expect(defaultRuntime(runner, "/tokama-home", undefined, [])(agent("codex-cli"))).toBeUndefined();
  });

  it("hands the adapter a switch that reads the current value of its own CLI at each call", () => {
    const runtime: AgentRuntime = { launch: () => (async function* () {})() };
    let asked: (() => boolean) | undefined;
    const adapter: AiCliAdapter = { ...fakeAiCli(), createRuntime: (options) => ((asked = options.ownSetup), runtime) };
    const stored = new Map<string, boolean>([["codex-cli", true], ["claude-code", true]]);
    const pick = defaultRuntime(runner, "/tokama-home", undefined, [adapter], (cliId) => stored.get(cliId) ?? true);
    pick(agent("codex-cli"));
    expect(asked?.()).toBe(true);
    stored.set("claude-code", false);
    expect(asked?.()).toBe(true);
    stored.set("codex-cli", false);
    expect(asked?.()).toBe(false);
    stored.set("codex-cli", true);
    expect(asked?.()).toBe(true);
  });

  it("leaves the switch off when nothing says otherwise", () => {
    let asked: (() => boolean) | undefined;
    const adapter: AiCliAdapter = { ...fakeAiCli(), createRuntime: (options) => ((asked = options.ownSetup), { launch: () => (async function* () {})() }) };
    defaultRuntime(runner, "/tokama-home", undefined, [adapter])(agent("codex-cli"));
    expect(asked?.()).toBe(false);
  });

  it("gives the Claude Code agent a runtime from the built-in list", () => {
    expect(defaultRuntime(runner, "/tokama-home")(agent("claude-code"))).toBeDefined();
  });

  it("removes what an engine killed in the middle of a call left in the run folder when the engine starts, before any step", () => {
    const home = mkdtempSync(join(tmpdir(), "tokama-engine-start-"));
    try {
      mkdirSync(join(home, "run", "mcp-leftover"), { recursive: true });
      writeFileSync(join(home, "run", "mcp-leftover", "config.json"), "{}");
      mkdirSync(join(home, "run", "other"), { recursive: true });
      defaultRuntime(runner, home);
      expect(readdirSync(join(home, "run"))).toEqual(["other"]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
