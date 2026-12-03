// What the agent label and its tooltip show about the agent of one step of an item: its names, who
// owns it and what it may do. The workflow step carries what the engine resolved for it (the same
// agent the step runs); the setup's agent list fills in what that lacks.
import type { AiCliId, ItemRecord, Setup } from "@tokama/core";
import { launchOf, type StepAgent, stepAgent } from "../drawer/describe.js";
import { currentStep, rowMark } from "../model.js";

export interface AgentInfo {
  readonly id: string;
  readonly name: string;
  readonly hue: StepAgent["hue"];
  /** The agent's icon name from the setup; the badge draws a neutral icon for none. */
  readonly icon: string | undefined;
  readonly model: string | undefined;
  /** The exact model the tool reported for the same attempt `model` comes from (`claude-opus-5-5` for `opus`); the tooltip shows it next to `model`. */
  readonly reportedModel?: string | undefined;
  readonly cliId: AiCliId | undefined;
  /** Absent when the engine could not resolve the agent for this step. */
  readonly access: AgentAccess | undefined;
}

export interface AgentAccess {
  readonly owner: "builtin" | "personal" | "repo";
  readonly repoId: string | undefined;
  readonly role: string | undefined;
  readonly edit: boolean;
  readonly shell: boolean;
  /** The file says shell off but the AI CLI runs the agent with it on. */
  readonly shellForcedOn?: boolean | undefined;
  readonly web: boolean;
}

/** What an agent may do in three fixed words, in a fixed order: "edits · runs commands · web", "reads · no commands · no web". */
export const mayWords = (access: { readonly edit: boolean; readonly shell: boolean; readonly web: boolean }): string =>
  [access.edit ? "edits" : "reads", access.shell ? "runs commands" : "no commands", access.web ? "web" : "no web"].join(" · ");

/**
 * Whether a diff is part of the item: some step's agent may edit, or a reviewer judges a change.
 * A step that reads only (an Ask) has none to see. An agent the engine could not resolve counts as one that may edit.
 */
export const itemHasDiff = (item: Pick<ItemRecord, "workflowId" | "steps">, setup: Setup | undefined): boolean =>
  item.steps.some((step, index) => step.agentId !== undefined && (step.doneWhen === "reviewer approves" || agentInfo(item, index, setup)?.access?.edit !== false));

/** The agent of the item's step at `index`; undefined for a step Tokama runs itself (checks). */
export function agentInfo(item: Pick<ItemRecord, "workflowId" | "steps">, index: number, setup: Setup | undefined): AgentInfo | undefined {
  const step = item.steps[index];
  if (step?.agentId === undefined) return undefined;
  const agents = setup?.agents ?? [];
  const listed = agents.find((agent) => agent.id === step.agentId);
  const workflowStep = setup?.workflows.find((workflow) => workflow.id === item.workflowId)?.steps[index];
  const resolved = workflowStep?.agentId === step.agentId ? workflowStep.agentAccess : undefined;
  // What the step's latest attempt ran with beats what the agent's file says now; only a step that never started follows the file.
  const ran = launchOf(step);
  // The model names come from one attempt, the latest that recorded a launch or a report, so the set name and the exact model never belong to different runs. An attempt with no launch gives the reported model alone.
  const last = step.attempts?.findLast((attempt) => attempt.launch !== undefined || attempt.reportedModel !== undefined);
  const model = last === undefined ? (resolved?.model ?? listed?.model) : (last.launch?.model ?? last.reportedModel);
  const reportedModel = last?.launch === undefined ? undefined : last.reportedModel;
  return {
    id: step.agentId,
    name: resolved?.name ?? stepAgent(step, agents).name,
    hue: stepAgent(step, agents).hue,
    icon: listed?.icon,
    model,
    reportedModel,
    cliId: ran?.cliId ?? resolved?.cliId ?? listed?.cliId,
    access:
      resolved === undefined
        ? undefined
        : {
            owner: resolved.owner,
            repoId: resolved.repoId,
            role: resolved.role,
            edit: resolved.edit,
            shell: ran?.shell ?? resolved.shell,
            shellForcedOn: ran === undefined ? resolved.shellForcedOn : ran.shellForcedOn,
            web: ran?.web ?? resolved.web,
          },
  };
}

/**
 * The agent that works the item now: its row's breathing badge and the rail's AI tool rings both
 * follow this. None while the item waits, ended, or runs a step Tokama checks itself.
 */
export function workingAgent(item: Pick<ItemRecord, "workflowId" | "state" | "steps">, setup: Setup | undefined): AgentInfo | undefined {
  return item.state === "running" && rowMark(item).word === "running" ? agentInfo(item, currentStep(item) ?? 0, setup) : undefined;
}

/** A repo's agent that may run commands or use the web: what the engineer did not pick, so it shows in amber. */
export const extraPower = (access: AgentAccess): { readonly shell: boolean; readonly web: boolean } => ({
  shell: access.owner === "repo" && access.shell,
  web: access.owner === "repo" && access.web,
});
