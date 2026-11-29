// What the Needs you page lists: every item that waits for the engineer, oldest first, with what
// its row says about the decision. Pure functions that take the clock as an argument.
import type { AiCliId, Decision, ItemRecord, Setup, StepRecord } from "@tokama/core";
import { stepAgent, type StepAgent, templateOf } from "../drawer/describe.js";
import { ago, formatDuration } from "../format/duration.js";
import { timeOf } from "../model.js";

export interface NeedsYouRow {
  readonly item: ItemRecord;
  /** Undefined while the engine has sent no question for the waiting item. */
  readonly decision: Decision | undefined;
  /** "step 4 of 4 · Propose a fix"; undefined when the item has no step that waits. */
  readonly stepLine: string | undefined;
  readonly agent: StepAgent | undefined;
  /** The AI CLI of the step's agent, when the setup lists the agent. */
  readonly cliId: AiCliId | undefined;
  readonly workflow: { readonly name: string; readonly icon: string | undefined; readonly color: string | undefined };
  /** How long ago the item started ("41 m ago"). The engine records no time for the question, so this is the best known lower bound of the wait. */
  readonly since: string;
  readonly sinceTitle: string;
  /** How long the question has waited ("41 m"), from the end of the step's latest attempt; undefined when the step records none. */
  readonly waits: string | undefined;}

/** When the step stopped to ask: the latest end among its attempts. */
const askedAt = (step: StepRecord | undefined): number | undefined => {
  const ends = step?.attempts?.flatMap((attempt) => (attempt.endedAt === undefined ? [] : [attempt.endedAt])) ?? [];
  return ends.length === 0 ? undefined : Math.max(...ends);
};

/** The step the decision is about: its own index, or the first step that waits when the index points nowhere. */
function waitingStep(item: ItemRecord, decision: Decision | undefined): { readonly step: StepRecord; readonly index: number } | undefined {
  const own = decision === undefined ? undefined : item.steps[decision.stepIndex];
  if (own !== undefined && decision !== undefined) return { step: own, index: decision.stepIndex };
  const index = item.steps.findIndex((step) => step.state === "needs_you");
  const step = item.steps[index];
  return step === undefined ? undefined : { step, index };
}

/**
 * Items waiting for the engineer, oldest first (ties by id, so the order never flips between
 * renders). The test is the rail badge's: state `needs_you`, with or without a decision.
 */
export function needsYouRows(items: readonly ItemRecord[], setup: Setup | undefined, now: number): NeedsYouRow[] {
  const agents = setup?.agents ?? [];
  return items
    .filter((item) => item.state === "needs_you")
    .sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((item) => {
      const decision = item.decision;
      const at = waitingStep(item, decision);
      const agent = at === undefined ? undefined : stepAgent(at.step, agents);
      const template = templateOf(item, setup);
      const time = timeOf(item, now);
      const asked = askedAt(at?.step);
      const cliId = at?.step.agentId === undefined ? undefined : agents.find((candidate) => candidate.id === at.step.agentId)?.cliId;
      return {
        item,
        decision,
        stepLine: at === undefined ? undefined : `step ${at.index + 1} of ${item.steps.length} · ${at.step.name}`,
        agent,
        cliId,
        workflow: { name: template?.name ?? item.templateId, icon: template?.icon, color: template?.color },
        since: ago(now - item.createdAt),
        sinceTitle: time.title,
        waits: asked === undefined ? undefined : formatDuration(now - asked, "minutes"),      };
    });
}
