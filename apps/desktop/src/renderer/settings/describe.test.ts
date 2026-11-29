import type { AgentDetail, BrokenAgentDetail } from "@tokama/core";
import { describe, expect, it } from "vitest";
import { agentRows, isTarget, rowLine, filterRows, limitsNotes, limitsTitle, ownerLabel, rowName, runsOnName, summaryLine } from "./describe.js";

const agent = (over: Record<string, unknown> = {}): AgentDetail =>
  ({
    id: "builder",
    name: "Builder",
    cliId: "claude-code",
    model: "sonnet",
    runsOn: "cloud",
    limits: { edit: true, commands: [], web: false },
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

  it("says what the limits allow", () => {
    expect(limitsTitle(agent())).toBe("Edits in the worktree");
    expect(limitsTitle(agent({ limits: { edit: false, commands: [], web: false } }))).toBe("Read-only");
    expect(limitsNotes(agent({ limits: { edit: false, commands: ["pnpm test:*", "git diff"], web: true } }))).toEqual([
      "Reads files. Cannot edit or write anywhere.",
      "May run: pnpm test:*, git diff",
      "May search and fetch from the web.",
    ]);
  });

  it("says when an agent replaces a built-in, in the list row and the owner", () => {
    expect(ownerLabel({ kind: "personal" }, true)).toBe("Personal, replaces the built-in");
    expect(ownerLabel({ kind: "builtin" })).toBe("Built-in");
    const [loaded, broken] = agentRows([agent({ replacesBuiltin: true })], [brokenEntry({ replacesBuiltin: true })]);
    expect([rowLine(loaded!), rowLine(broken!)]).toEqual(["Claude Code · sonnet · replaces built-in", "agents/scribe.md · replaces built-in"]);
    expect(rowLine(agentRows([agent()], [])[0]!)).toBe("Claude Code · sonnet");
  });

  it("says in the limits that an agent that edits on Codex CLI runs any command, and keeps the command list on Claude Code", () => {
    expect(limitsNotes(agent({ cliId: "codex-cli", limits: { edit: true, commands: [], web: false } }))[1]).toBe("On Codex CLI: runs any command and can read files outside the worktree. Its commands have no network.");
    expect(limitsNotes(agent({ cliId: "codex-cli", limits: { edit: false, commands: [], web: false } }))[1]).toBe("On Codex CLI: runs any command and can read files outside the worktree. Its commands have no network.");
    expect(limitsNotes(agent({ limits: { edit: false, commands: [], web: false } }))[1]).toBe("Runs no shell commands of its own.");
    expect(limitsNotes(agent({ limits: { edit: true, commands: ["pnpm test"], web: false } }))[1]).toBe("May run: pnpm test");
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
