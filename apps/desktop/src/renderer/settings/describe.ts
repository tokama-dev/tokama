// The words the Agents page uses for an agent: its one-line summary, its tool limits and its owner.
import type { AgentDetail, AgentOwner, BrokenAgentDetail } from "@tokama/core";
import { backendOf } from "../brand/backends/index.js";
import { cliName } from "../model.js";

/** "opus · cloud", or "qwen3-coder:30b · this machine · via Claude Code" for a local model. The screen puts the CLI's mark before it. */
export function summaryLine(agent: AgentDetail): string {
  const parts = [agent.model, agent.runsOn === "local" ? "this machine" : "cloud"];
  if (agent.drivenBy !== undefined) parts.push(`via ${cliName(agent.drivenBy)}`);
  return parts.join(" · ");
}

/** "Claude Code", or "Ollama, driven by Claude Code". */
export const runsOnName = (agent: AgentDetail): string => (agent.drivenBy === undefined ? cliName(agent.cliId) : `${cliName(agent.cliId)}, driven by ${cliName(agent.drivenBy)}`);

/**
 * Whether an agent's MCP servers are on as the switch shows them: the saved choice (on when the file says nothing),
 * and a shell. Codex CLI always has a shell, so its switch only ever shows the choice.
 */
export const mcpShownOn = (agent: Pick<AgentDetail, "cliId" | "limits">): boolean => (agent.cliId === "codex-cli" || agent.limits.shell) && agent.limits.mcp !== false;

/** The switch can be turned on and off only when the agent has a shell to call the servers from. */
export const mcpNeedsShell = (agent: Pick<AgentDetail, "cliId" | "limits">): boolean => agent.cliId !== "codex-cli" && !agent.limits.shell;

/** What an agent has switched off, for the list row: "no shell", "no web" and "no MCP"; nothing when all are on. "no MCP" is for a choice made: "no shell" already says it for an agent without one. */
export const offChips = (agent: Pick<AgentDetail, "cliId" | "limits">): string[] => [
  ...(agent.limits.shell ? [] : ["no shell"]),
  ...(agent.limits.web ? [] : ["no web"]),
  ...(agent.limits.mcp === false && !mcpNeedsShell(agent) ? ["no MCP"] : []),
];

/** Codex CLI cannot turn its shell off: an agent that asks for it runs with the shell on, and the row says so. */
export const CODEX_SHELL_WARNING = "Codex CLI can't turn its shell off. This agent will run with shell on.";
export const codexShellOff = (agent: Pick<AgentDetail, "cliId" | "limits">): boolean => agent.cliId === "codex-cli" && !agent.limits.shell;

/** The Files row of an agent: what the file says, what that means, and the line of the file it comes from. Shell and Web are switches. */
export function filesRow(agent: AgentDetail): { readonly label: string; readonly value: string; readonly help: string; readonly source: string } {
  const { edit } = agent.limits;
  return {
    label: "Files",
    value: edit ? "May edit" : "Read-only",
    help: edit ? "Changes files in the item's worktree." : "No edit tool. Files a command writes are thrown away after the step.",
    source: edit ? "tools: edit" : "tools: read-only",
  };
}

export const ownerLabel = (owner: AgentOwner, replacesBuiltin = false): string => {
  const label = owner.kind === "builtin" ? "Built-in" : owner.kind === "personal" ? "Personal" : `Shared in ${owner.repoId}`;
  return replacesBuiltin ? `${label}, replaces the built-in` : label;
};

/** The second line of a broken agent's list row: its file; a note when it hides a built-in. */
export function rowLine(row: Extract<AgentRow, { readonly broken: true }>): string {
  return row.entry.replacesBuiltin ? `${row.entry.source} · replaces built-in` : row.entry.source;
}

/** A row in the list: a loaded agent or a file that does not load. The key keeps the same id in two places apart. */
export type AgentRow = { readonly key: string; readonly broken: false; readonly agent: AgentDetail } | { readonly key: string; readonly broken: true; readonly entry: BrokenAgentDetail };

// A built-in and the personal file that replaces it are the same agent: one key, so a row stays selected when the first change to a built-in writes its personal copy.
const keyOf = (owner: AgentOwner, id: string): string => (owner.kind === "repo" ? `repo:${owner.repoId}:${id}` : `home::${id}`);

/** Loaded agents first, then the broken files, each group in the engine's order. */
export const agentRows = (agents: readonly AgentDetail[], broken: readonly BrokenAgentDetail[]): AgentRow[] => [
  ...agents.map((agent): AgentRow => ({ key: keyOf(agent.owner, agent.id), broken: false, agent })),
  ...broken.map((entry): AgentRow => ({ key: keyOf(entry.owner, entry.id), broken: true, entry })),
];

/** An agent to find in the list, as a label's tooltip names it: the owner and repo narrow the match when known. */
export interface AgentTarget {
  readonly id: string;
  readonly owner: AgentOwner["kind"] | undefined;
  readonly repoId: string | undefined;
}

export const isTarget = (row: AgentRow, target: AgentTarget): boolean => {
  const { id, owner } = row.broken ? row.entry : row.agent;
  // A built-in and the personal copy that replaces it are one agent (see `keyOf`): a link made before the first change still finds it after.
  return id === target.id && (target.owner === undefined || (owner.kind === "repo") === (target.owner === "repo")) && (target.repoId === undefined || (owner.kind === "repo" && owner.repoId === target.repoId));
};

export const rowName = (row: AgentRow): string => (row.broken ? row.entry.id : row.agent.name);

/** Rows whose name, id, model or source contain every word of `query`, ignoring case. */
export function filterRows(rows: readonly AgentRow[], query: string): AgentRow[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return [...rows];
  return rows.filter((row) => {
    const haystack = (row.broken ? [row.entry.id, row.entry.source] : [row.agent.name, row.agent.id, row.agent.model, row.agent.source, backendOf(row.agent.cliId).name, backendOf(row.agent.cliId).monogram]).join(" ").toLowerCase();
    return words.every((word) => haystack.includes(word));
  });
}
