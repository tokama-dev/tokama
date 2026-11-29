// What the Templates page says about a template, in plain words: Start, each step as a row of short
// facts (who runs it, when it is done, what it sends, what happens when it fails), Finish, and what
// the template can use. Pure functions, tested without React. Everything here comes from the
// template's fields; nothing is guessed from names or instruction text.
import type { AiCliId, AiCliState, ConnectionSummary, AgentSummary, Finish, StartNeed, TemplateEntry, TemplateStepView, TemplateView } from "@tokama/core";
import type { AgentAccess as StepAccess } from "../agent/agent-info.js";
import { formatDuration } from "../format/duration.js";
import { cliName } from "../model.js";
import type { AgentTarget } from "../settings/describe.js";
import { canRun, runsOnSentence } from "../tools.js";
import { type AgentHue, agentHue } from "../ui/agent.js";
import { type Mark, markOf } from "../ui/status.js";
import { ROUND_TRIPS } from "./limits.js";

const NEEDS: Record<StartNeed, string> = { text: "a task description", repo: "one repo", repos: "one or more repos" };

export const FINISH: Record<Finish, { readonly name: string; readonly text: string }> = {
  commit: { name: "Commit", text: "on the item’s branch" },
  "pull-request": { name: "Pull request", text: "opened from the item’s branch" },
  findings: { name: "Findings", text: "on the item" },
  document: { name: "Document", text: "on the item" },
  "outside-changes": { name: "Outside changes", text: "made outside the repo, such as tickets" },
};

/** "a, b and c". */
export function andList(parts: readonly string[]): string {
  if (parts.length <= 1) return parts.join("");
  return `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`;
}

/** "Needs a task description and one repo. Asks before each cloud step." */
export function startSentence(template: Pick<TemplateView, "start">): string {
  const { needs, askBeforeCloud, notify } = template.start;
  const parts = [needs.length === 0 ? "Needs nothing to start." : `Needs ${andList(needs.map((need) => NEEDS[need]))}.`];
  if (askBeforeCloud) parts.push("Asks before each cloud step.");
  if (notify) parts.push("Sends a notification when it needs you or ends.");
  return parts.join(" ");
}

const stepName = (steps: readonly Pick<TemplateStepView, "id" | "name">[], id: string): string => steps.find((step) => step.id === id)?.name ?? id;

/**
 * What happens when a step's work is not accepted, in the words the table and the flow's loop lines
 * share: "retry, up to 3", "back to Build, up to 3", "ask you", "stop". Back to its own step is a
 * retry, limited by attempts; back to an earlier step is limited by round trips.
 */
export function retryWords(rule: TemplateStepView["ifFailed"] | NonNullable<TemplateStepView["ifChangesRequested"]>, step: Pick<TemplateStepView, "id" | "maxAttempts">, steps: readonly Pick<TemplateStepView, "id" | "name">[]): string {
  switch (rule.action) {
    case "retry":
      return `retry, up to ${step.maxAttempts}`;
    case "back":
      return rule.stepId === step.id ? `retry, up to ${step.maxAttempts}` : `back to ${stepName(steps, rule.stepId)}, up to ${ROUND_TRIPS}`;
    case "ask":
      return "ask you";
    case "stop":
      return "stop";
  }
}

const DONE: Record<TemplateStepView["doneWhen"], string> = {
  "agent finishes": "it finishes",
  "checks pass": "checks pass",
  "reviewer approves": "it approves",
  "you approve": "you approve",
};

const SENDS: Record<TemplateStepView["data"], string> = {
  "repo-and-diff": "repo + diff",
  "summary-after-approval": "summary, after you approve",
  none: "nothing",
};

/** The step's agent, as the graph, the table and the tooltip show it. */
export interface StepAgentFacts {
  readonly id: string;
  readonly name: string;
  readonly hue: AgentHue;
  readonly cliId: AiCliId | undefined;
  /** The AI tool's name: "Claude Code". */
  readonly tool: string | undefined;
  readonly model: string | undefined;
  readonly icon: string | undefined;
  readonly runsOn: AgentSummary["runsOn"] | undefined;
  /** Whose it is and what it may do; absent when the engine did not resolve it. */
  readonly access: StepAccess | undefined;
  /** False for an agent the setup does not list and the engine could not resolve. */
  readonly known: boolean;
  /** Set when the agent's tool cannot run work now: its state and the sentence that says why. */
  readonly toolMissing: { readonly cliId: AiCliId; readonly state: AiCliState; readonly text: string } | undefined;
  /** To find the agent in Settings › Agents. */
  readonly target: AgentTarget;
}

export interface StepFacts {
  readonly id: string;
  readonly name: string;
  readonly number: number;
  readonly agent: StepAgentFacts;
  readonly done: string;
  readonly sends: string;
  readonly fail: string;
}

/** The "If it fails" cell: a reviewer step is decided only by its changes rule, never its failure rule. */
function failText(step: TemplateStepView, steps: readonly TemplateStepView[]): string {
  const rule = step.doneWhen === "reviewer approves" ? (step.ifChangesRequested ?? ({ action: "ask" } as const)) : step.ifFailed;
  return retryWords(rule, step, steps);
}

/** One row of facts for each step of the template. */
export function stepFacts(template: Pick<TemplateView, "steps">, agents: readonly AgentSummary[]): StepFacts[] {
  return template.steps.map((step, index) => {
    const listed = agents.find((agent) => agent.id === step.agentId);
    const access = step.agentAccess;
    const cliId = access?.cliId ?? listed?.cliId;
    const name = access?.name ?? listed?.name ?? step.agentId;
    const tool = step.agentTool;
    const missing = tool === undefined || canRun(tool.state) ? undefined : { cliId: tool.cliId, state: tool.state, text: tool.problem ?? runsOnSentence([name], tool.cliId, tool.state) };
    const agent: StepAgentFacts = {
      id: step.agentId,
      name,
      hue: agentHue(step.agentId, agents),
      cliId,
      tool: cliId === undefined ? undefined : cliName(cliId),
      model: access?.model ?? listed?.model,
      icon: listed?.icon,
      runsOn: listed?.runsOn,
      access: access && { owner: access.owner, repoId: access.repoId, role: access.role, edit: access.edit, commands: access.commands, web: access.web },
      known: listed !== undefined || access !== undefined,
      toolMissing: missing,
      target: { id: step.agentId, owner: access?.owner, repoId: access?.repoId },
    };
    return {
      id: step.id,
      name: step.name,
      number: index + 1,
      agent,
      done: DONE[step.doneWhen],
      // A local agent keeps everything on this machine, whatever the step's data rule says.
      sends: agent.runsOn === "local" ? "nothing" : SENDS[step.data],
      fail: failText(step, template.steps),
    };
  });
}

/**
 * The commands the template's agents may run, each once, in step order; undefined when the engine
 * resolved no agent (it does not say, so the page says nothing). A template lists no commands of
 * its own: they come from its agents' command rules.
 */
export function commandsOf(facts: readonly StepFacts[]): string[] | undefined {
  const known = facts.filter((step) => step.agent.access !== undefined);
  if (known.length === 0) return undefined;
  return [...new Set(known.flatMap((step) => step.agent.access?.commands ?? []))];
}

/** What a template does to code, in two words: the same notes the New work list shows by item kind. */
export const READ_ONLY_NOTE = "read-only";
export const CHANGES_CODE_NOTE = "changes code";

/**
 * "changes code" when Start picks the repo to edit, "read-only" when it picks one to read; the
 * engine works only in the picked repo. An agent that may run commands can write files, so then no
 * promise is made (undefined), nor when the engine does not say. The engine says whether any step's agent may, from the agent files:
 * the same fact New work uses.
 */
export function accessNote(template: Pick<TemplateView, "uses">, agentsRunCommands: boolean | undefined): string | undefined {
  if (template.uses.repos.picked === "edit") return CHANGES_CODE_NOTE;
  return agentsRunCommands === false ? READ_ONLY_NOTE : undefined;
}

export interface UseLine {
  readonly name: string;
  readonly detail: string;
}

/** The repos and connections the template may use, each with its access. */
export function usesOf(template: Pick<TemplateView, "uses" | "steps">, connections: readonly ConnectionSummary[] = []): { readonly repos: UseLine[]; readonly connections: UseLine[] } {
  const { picked, named } = template.uses.repos;
  const repos: UseLine[] = [];
  if (picked !== undefined) repos.push({ name: "the repo you pick", detail: picked === "edit" ? "edit · gets a worktree" : "read · nothing committed" });
  for (const repo of named) repos.push({ name: repo.repoId, detail: repo.access });
  return {
    repos,
    connections: template.uses.connections.map((use) => {
      const usedBy = template.steps.filter((step) => step.connections.some((own) => own.connectionId === use.connectionId)).map((step) => step.name);
      const name = connections.find((connection) => connection.id === use.connectionId)?.name ?? use.connectionId;
      return { name, detail: usedBy.length > 0 ? `${use.access} · used by ${andList(usedBy)}` : use.access };
    }),
  };
}

/** "45 m", "2 h 00 m", "1 h 30 m". */
export const budgetText = (minutes: number): string => formatDuration(minutes * 60_000, "coarse");

export type Status = Mark;

/** ✓ valid, or ✕ and how many problems: a symbol and a word, never colour alone. */
export function statusOf(entry: Pick<TemplateEntry, "problemCount">): Status {
  if (entry.problemCount === 0) return markOf("passed", "valid");
  return markOf("failed", entry.problemCount === 1 ? "1 problem" : `${entry.problemCount} problems`);
}

/** The list row's second line: the repo and the file, or "built-in". */
export function placeOf(entry: Pick<TemplateEntry, "origin" | "file">): string {
  return entry.origin === "builtin" ? "built-in" : `${entry.origin}/${entry.file}`;
}

/** The row's name: the template's, or the file name when the file does not load. */
export function titleOf(entry: Pick<TemplateEntry, "name" | "file">): string {
  return entry.name ?? entry.file.split("/").at(-1) ?? entry.file;
}
