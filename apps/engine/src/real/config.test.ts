import { type Agent, aiCliAdapters, type AgentId, loadBuiltins } from "@tokama/core";
import { describe, expect, it } from "vitest";
import { resolveAgent, roleLine, templateSummary } from "./config.js";

describe("resolveAgent: limits the CLI cannot run", () => {
  const agent = (cliId: Agent["cliId"], commands: string[]): Agent => ({ id: "worker" as AgentId, name: "Worker", cliId, model: "m", limits: { edit: true, commands, web: false }, role: "", owner: { kind: "personal" } });
  const resolve = (found: Agent) => resolveAgent({ agents: [found], broken: [], problems: [] }, found.id, aiCliAdapters);

  it("refuses an agent with a list of commands on Codex CLI, with the reason, before any step starts", () => {
    expect(resolve(agent("codex-cli", ["npm test:*"]))).toEqual({ problem: expect.stringMatching(/^Codex CLI can't limit commands to a list/) });
  });

  it("runs the same agent without commands on Codex CLI, and one with commands on Claude Code", () => {
    const plain = agent("codex-cli", []);
    expect(resolve(plain)).toBe(plain);
    const claude = agent("claude-code", ["npm test:*"]);
    expect(resolve(claude)).toBe(claude);
  });
});

describe("templateSummary", () => {
  it("passes the warnings of the template's load on, after the problems found here", async () => {
    const load = (await loadBuiltins(new Map([["builder", { cloud: false }]]))).find((candidate) => candidate.ok);
    if (!load?.ok) throw new Error("no built-in template loaded");
    const note = 'Line 14: Step "review": "if_failed" has no effect on a reviewer step; use "if_changes_requested".';
    const summary = templateSummary(load.template, { agents: [], broken: [], problems: [] }, [note]);
    expect(summary.warnings.at(-1)).toBe(note);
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
