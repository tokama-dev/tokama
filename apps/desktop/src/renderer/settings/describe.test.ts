import type { AgentDetail, BrokenAgentDetail } from "@tokama/core";
import { describe, expect, it } from "vitest";
import { agentRows, isTarget, rowLine, codexShellOff, filterRows, limitRows, offChips, ownerLabel, rowName, runsOnName, summaryLine } from "./describe.js";

const agent = (over: Record<string, unknown> = {}): AgentDetail =>
  ({
    id: "builder",
    name: "Builder",
    cliId: "claude-code",
    model: "sonnet",
    runsOn: "cloud",
    limits: { edit: true, shell: true, web: true },
    role: "Build.",
    roleCut: false,
    replacesBuiltin: false,
    owner: { kind: "builtin" },
    source: "builtin/builder.md",
    ...over,
  }) as unknown as AgentDetail;

const brokenEntry = (over: Record<string, unknown> = {}): BrokenAgentDetail =>
  ({ id: "scribe", owner: { kind: "personal" }, source: "agents/scribe.md", replacesBuiltin: false, problems: ["agents/scribe.md line 4: runs_on 'x' isn't known."], ...over }) as unknown as BrokenAgentDetail;

describe("agent words", () => {
  it("sums an agent up in one line", () => {
    expect(summaryLine(agent())).toBe("sonnet · cloud");
    expect(summaryLine(agent({ cliId: "ollama", drivenBy: "claude-code", model: "qwen3-coder:30b", runsOn: "local" }))).toBe("qwen3-coder:30b · this machine · via Claude Code");
  });

  it("names what an agent runs on", () => {
    expect(runsOnName(agent({ cliId: "codex-cli" }))).toBe("Codex CLI");
    expect(runsOnName(agent({ cliId: "ollama", drivenBy: "codex-cli" }))).toBe("Ollama, driven by Codex CLI");
  });

  it("says Files, Shell and Web with the line of the file each comes from", () => {
    expect(limitRows(agent())).toEqual([
      { label: "Files", value: "May edit", help: "Changes files in the item's worktree.", source: "tools: edit" },
      { label: "Shell", value: "On", on: true, help: "Runs any command, with your access to files, tools and the network.", source: "shell: true" },
      { label: "Web", value: "On", on: true, help: "May search the web and open pages.", source: "web: true" },
    ]);
  });

  it("says Read-only, shell off and web off in words, with the flag the screen draws a symbol from", () => {
    expect(limitRows(agent({ limits: { edit: false, shell: false, web: false } }))).toEqual([
      { label: "Files", value: "Read-only", help: "No edit tool. Files a command writes are thrown away after the step.", source: "tools: read-only" },
      { label: "Shell", value: "Off", on: false, help: "Runs no commands.", source: "shell: false" },
      { label: "Web", value: "Off", on: false, help: "No web lookups.", source: "web: false" },
    ]);
  });

  it("says when an agent replaces a built-in, in the list row and the owner", () => {
    expect(ownerLabel({ kind: "personal" }, true)).toBe("Personal, replaces the built-in");
    expect(ownerLabel({ kind: "builtin" })).toBe("Built-in");
    const [, broken] = agentRows([agent({ replacesBuiltin: true })], [brokenEntry({ replacesBuiltin: true })]);
    expect(rowLine(broken as Extract<typeof broken, { broken: true }>)).toBe("agents/scribe.md · replaces built-in");
  });

  it("chips only what is off, and nothing when the shell and the web are on", () => {
    expect(offChips(agent())).toEqual([]);
    expect(offChips(agent({ limits: { edit: true, shell: false, web: true } }))).toEqual(["no shell"]);
    expect(offChips(agent({ limits: { edit: true, shell: true, web: false } }))).toEqual(["no web"]);
    expect(offChips(agent({ limits: { edit: false, shell: false, web: false } }))).toEqual(["no shell", "no web"]);
  });

  it("warns for a shell that is off only on Codex CLI", () => {
    expect(codexShellOff(agent({ cliId: "codex-cli", limits: { edit: true, shell: false, web: true } }))).toBe(true);
    expect(codexShellOff(agent({ cliId: "codex-cli" }))).toBe(false);
    expect(codexShellOff(agent({ limits: { edit: true, shell: false, web: true } }))).toBe(false);
  });

  it("says the same on every AI tool", () => {
    expect(limitRows(agent({ cliId: "codex-cli" }))).toEqual(limitRows(agent()));
  });

  it("names the owner", () => {
    expect([{ kind: "builtin" }, { kind: "personal" }, { kind: "repo", repoId: "orders-api" }].map((owner) => ownerLabel(owner as never))).toEqual(["Built-in", "Personal", "Shared in orders-api"]);
  });
});

describe("agent rows", () => {
  const shared = (repoId: string) => agent({ id: "triager", name: `Triager ${repoId}`, owner: { kind: "repo", repoId } as never });

  it("lists loaded agents, then broken files, and keys the same id in two places apart", () => {
    const rows = agentRows([agent(), shared("orders-api"), shared("billing-api")], [brokenEntry()]);
    expect(rows.map((row) => [row.key, row.broken, rowName(row)])).toEqual([
      ["home::builder", false, "Builder"],
      ["repo:orders-api:triager", false, "Triager orders-api"],
      ["repo:billing-api:triager", false, "Triager billing-api"],
      ["home::scribe", true, "scribe"],
    ]);
  });

  it("keeps one key for a built-in and the personal copy that replaces it, so the row stays selected after the first change", () => {
    const [builtin] = agentRows([agent()], []);
    const [copy] = agentRows([agent({ owner: { kind: "personal" }, replacesBuiltin: true })], []);
    expect(copy?.key).toBe(builtin?.key);
  });

  it("filters by every word, over name, id, model, source, tool name and monogram, ignoring case", () => {
    const rows = agentRows([agent(), agent({ id: "reviewer", name: "Reviewer", model: "opus", source: "builtin/reviewer.md", cliId: "codex-cli" })], [brokenEntry()]);
    const names = (query: string) => filterRows(rows, query).map(rowName);
    expect(names("")).toEqual(["Builder", "Reviewer", "scribe"]);
    expect(names("OPUS")).toEqual(["Reviewer"]);
    expect(names("cx opus")).toEqual(["Reviewer"]);
    expect(names("cx sonnet")).toEqual([]);
    expect(names("codex")).toEqual(["Reviewer"]);
    expect(names("agents/scribe")).toEqual(["scribe"]);
    expect(names("  builtin  ")).toEqual(["Builder", "Reviewer"]);
  });
});

describe("isTarget", () => {
  const rows = agentRows(
    [agent(), agent({ owner: { kind: "repo", repoId: "orders-api" } }), agent({ owner: { kind: "repo", repoId: "checkout-web" } })],
    [brokenEntry({ id: "builder", owner: { kind: "personal" } })],
  );
  const matching = (target: Parameters<typeof isTarget>[1]) => rows.map((row) => isTarget(row, target));

  it("matches the id alone when nothing else is known", () => {
    expect(matching({ id: "builder", owner: undefined, repoId: undefined })).toEqual([true, true, true, true]);
    expect(matching({ id: "other", owner: undefined, repoId: undefined })).toEqual([false, false, false, false]);
  });

  it("narrows by the owner, and by the repo of a repo agent", () => {
    expect(matching({ id: "builder", owner: "repo", repoId: "checkout-web" })).toEqual([false, false, true, false]);
    expect(matching({ id: "builder", owner: "repo", repoId: undefined })).toEqual([false, true, true, false]);
  });

  it("takes a built-in and the personal file that replaces it for one agent, and never a repo agent for either", () => {
    // The link of a label made while the built-in ran still finds the agent after its first change wrote the personal copy.
    expect(matching({ id: "builder", owner: "builtin", repoId: undefined })).toEqual([true, false, false, true]);
    expect(matching({ id: "builder", owner: "personal", repoId: undefined })).toEqual([true, false, false, true]);
  });
});
