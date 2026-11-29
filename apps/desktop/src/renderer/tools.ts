// What the screens say about the AI tool an agent runs on: its name, why it cannot run work now, how
// to fix that, and why an agent cannot move to a tool. Pure functions of the engine's data, so every
// screen says the same words. The engine's own sentences (`agentTool.problem`, `AiCli.message`) are
// carried as they come.
import type { AgentDetail, AiCli, AiCliId, AiCliState } from "@tokama/core";
import { backendOf } from "./brand/backends/index.js";

/** Pages on the product site that explain how to install each tool; the main process opens only the addresses it lists. */
export const INSTALL_LINKS: Readonly<Record<AiCliId, string | undefined>> = {
  "claude-code": "https://tokama.dev/docs/install-claude-code",
  "codex-cli": "https://tokama.dev/docs/install-codex-cli",
  ollama: undefined,
};

/** What to type in a terminal to sign in, for the tools Tokama runs agents on. */
export const LOGIN_COMMANDS: Readonly<Record<AiCliId, string | undefined>> = {
  "claude-code": "claude auth login",
  "codex-cli": "codex login",
  ollama: undefined,
};

export const toolName = (cliId: AiCliId): string => backendOf(cliId).name;

/** Whether work can start on a tool in this state. `not_checked` (an engine that runs no checks) lets the engine decide. */
export const canRun = (state: AiCliState): boolean => state === "ready" || state === "not_checked";

/** A tool's state as a few words for a list row: "2.1.332 · ready", "not installed", "logged out". */
export function stateDetail(cli: Extract<AiCli, { supported: true }>): string {
  switch (cli.state) {
    case "ready":
      return cli.version === undefined ? "ready" : `${cli.version} · ready`;
    case "needs_fix":
      return cli.version === undefined ? "needs a fix" : `${cli.version} · needs a fix`;
    case "not_installed":
      return "not installed";
    case "not_logged_in":
      return "logged out";
    case "no_answer":
      return "did not answer";
    case "not_checked":
      return cli.version ?? "not checked";
  }
}

/** The same state as one sentence about the tool: "Claude Code is not installed." Undefined when work can run. */
export function stateSentence(cliId: AiCliId, state: AiCliState): string | undefined {
  const name = toolName(cliId);
  switch (state) {
    case "not_installed":
      return `${name} is not installed.`;
    case "not_logged_in":
      return `${name} is logged out.`;
    case "needs_fix":
      return `${name} needs a fix.`;
    case "no_answer":
      return `${name} did not answer.`;
    case "ready":
    case "not_checked":
      return undefined;
  }
}

/** The refusal of the engine for an agent that cannot run on Codex CLI: why the list item is off. */
const CODEX_REFUSALS = { commands: "can’t limit commands to a list", helper: "can’t run helpers yet" } as const;

/**
 * Why an agent cannot be set to a tool, in a few words for the list item; undefined when it can. The
 * engine refuses the same cases when asked to write the file, so this only keeps the picker honest.
 */
export function refusalFor(agent: Pick<AgentDetail, "id" | "limits">, cliId: AiCliId): string | undefined {
  if (cliId !== "codex-cli") return undefined;
  if (agent.id === "helper") return CODEX_REFUSALS.helper;
  return agent.limits.commands.length > 0 ? CODEX_REFUSALS.commands : undefined;
}
