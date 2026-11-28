// What the engine decides about AI CLIs from the adapter list and the health checks, in one place.
import { type Agent, type AgentTool, type AiCliAdapter, type AiCliId, aiCliAdapters, type AiCliState, type CliHealth, type CliStatus, compareVersions } from "@tokama/core";

/** The CLIs Tokama names even when this build has no adapter for them: the AI CLIs page lists them as not supported. */
export const KNOWN = {
  "claude-code": { name: "Claude Code", description: "Coding agent CLI from Anthropic. Reads code, edits files, runs commands." },
  "codex-cli": { name: "Codex CLI", description: "Coding agent CLI from OpenAI. Reads code, edits files, runs commands inside its own sandbox." },
} as const satisfies Partial<Record<AiCliId, { readonly name: string; readonly description: string }>>;

/**
 * How far a CLI can run agents, from its last health check. `ready` means it can run every step;
 * `needs_fix` is a CLI that is installed and logged in but whose health check has a message (too
 * old, or its sandbox does not work here).
 */
export function cliState(health: CliHealth | undefined): AiCliState {
  if (health === undefined) return "not_checked";
  if (health.timedOut === true) return "no_answer";
  if (!health.installed) return "not_installed";
  if (!health.loggedIn) return "not_logged_in";
  return health.message === undefined ? "ready" : "needs_fix";
}

/** Installed and logged in, whatever the version: enough for a helper, which runs no commands and so needs none of what a newer version adds. */
const answers = (state: AiCliState): state is "ready" | "needs_fix" => state === "ready" || state === "needs_fix";

/** The CLI to use when nothing says which: the first in the adapter list that is installed and logged in. */
export function defaultCli(clis: readonly CliHealth[], list: readonly AiCliAdapter[] = aiCliAdapters): AiCliId | undefined {
  return list.find((adapter) => answers(cliState(clis.find((health) => health.cliId === adapter.id))))?.id;
}

/**
 * Whether a CLI can run an agent now and, when it cannot, why in plain words: the health check's
 * own message when it has one. It counts an installed, logged-in CLI as ready whatever its
 * version (`needs_fix` too): a helper runs no commands, so it needs none of what a newer version
 * adds. A step that runs commands asks `toolProblem` instead.
 */
export function cliReadiness(cliId: AiCliId, clis: readonly CliHealth[], list: readonly AiCliAdapter[] = aiCliAdapters): CliStatus {
  const name = cliName(cliId, list);
  if (!list.some((adapter) => adapter.id === cliId)) return { ready: false, problem: `Tokama cannot run ${name} agents yet.` };
  const health = clis.find((entry) => entry.cliId === cliId);
  const state = cliState(health);
  if (answers(state)) return { ready: true };
  const words = { not_installed: `${name} is not installed.`, not_logged_in: `${name} is installed but not logged in.`, no_answer: `Tokama could not check ${name}. Try again.`, not_checked: `Tokama has not checked ${name} yet. Try again.` } as const;
  return { ready: false, problem: health?.message ?? words[state] };
}

/**
 * Why a step of the agent `agentName` cannot start on this CLI now, in one plain sentence; undefined
 * when the CLI is ready, or when nothing is known yet (not checked, or a check that ran out of
 * time: a slow CLI is not a missing one, so Start goes on and the step fails by itself if it must).
 * The sentence names the agent and the tool so a screen can show it as it is.
 */
export function toolProblem(agentName: string, cliId: AiCliId, health: CliHealth | undefined, list: readonly AiCliAdapter[] = aiCliAdapters, hasCommands = true): string | undefined {
  const adapter = list.find((candidate) => candidate.id === cliId);
  const name = cliName(cliId, list);
  const state = cliState(health);
  // A CLI whose health problem stops only calls with a command list (Claude Code) still runs the other steps.
  if (state === "needs_fix" && !hasCommands && adapter?.healthProblemStopsOnlyCommands === true) return undefined;
  switch (state) {
    case "ready":
    case "not_checked":
    case "no_answer":
      return undefined;
    case "not_installed":
      return `${agentName} runs on ${name}, which is not installed.`;
    case "not_logged_in":
      return `${agentName} runs on ${name}, which is not logged in.`;
    case "needs_fix": {
      const { version } = health ?? {};
      const minimum = adapter?.minimumVersion;
      if (version !== undefined && minimum !== undefined) {
        // A pre-release of the minimum comes before the minimum.
        const compared = compareVersions(version, minimum);
        if (compared < 0 || (compared === 0 && version.includes("-"))) return `${agentName} runs on ${name} ${version}, which is too old. Tokama needs ${minimum} or newer.`;
      }
      return `${agentName} runs on ${name}, which needs a fix. ${health?.message ?? ""}`.trim();
    }
  }
}

/** The tool of an agent's steps and how far it can run now; undefined for a CLI this build has no adapter for. */
export function agentTool(agent: Pick<Agent, "name" | "cliId"> & { readonly limits?: Pick<Agent["limits"], "commands"> }, clis: readonly CliHealth[], list: readonly AiCliAdapter[] = aiCliAdapters): AgentTool | undefined {
  if (!list.some((adapter) => adapter.id === agent.cliId)) return undefined;
  const health = clis.find((entry) => entry.cliId === agent.cliId);
  const problem = toolProblem(agent.name, agent.cliId, health, list, agent.limits === undefined || agent.limits.commands.length > 0);
  return { cliId: agent.cliId, state: cliState(health), ...(problem === undefined ? {} : { problem: problem.slice(0, 1000) }) };
}

/** The name people see for a CLI. */
export function cliName(cliId: AiCliId, list: readonly AiCliAdapter[] = aiCliAdapters): string {
  return list.find((adapter) => adapter.id === cliId)?.name ?? (cliId in KNOWN ? KNOWN[cliId as keyof typeof KNOWN].name : cliId);
}
