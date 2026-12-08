// How many questions wait for your answer on an item: the choices the planner marked Unsure, and
// the question an agent asks. "Answer N →" on the Needs you card, the work list row, the kanban
// card and the full view's bar carries this count. Pure functions over the item the engine sent.
import type { ItemRecord, PlanSummary } from "@tokama/core";
import { leadingPlan } from "../../shared/plan-summary.js";
import { moreQuestionsLine } from "./question-view.js";

/** The choices of a plan that the agent said it was unsure about. */
export const unsureCount = (plan: PlanSummary): number => plan.choices.filter((choice) => choice.unsure === true).length;

/** The question an item asks now: its item and its decision. A new question of the same item is a new card. */
export const questionKey = (item: Pick<ItemRecord, "id" | "decision">): string => `${item.id} ${item.decision?.id ?? ""}`;

/**
 * The plan you decide on: a waiting plan approval with no diff to review, and the choices, reach and risks its latest
 * attempt wrote. The full view's bar, its Output tab and its changes all ask this one question.
 */
export function waitingPlan(item: Pick<ItemRecord, "state" | "decision" | "steps">): PlanSummary | undefined {
  const decision = item.decision;
  if (item.state !== "needs_you" || decision?.kind !== "plan_approval" || decision.proposes === "no_change" || decision.hasDiff === true) return undefined;
  return leadingPlan(item.steps[decision.stepIndex]?.attempts?.at(-1)?.said);
}

/** Open questions of the item's waiting decision; 0 when nothing waits or the decision has no question to answer. */
export function openQuestions(item: Pick<ItemRecord, "state" | "decision" | "steps">): number {
  const decision = item.decision;
  if (item.state !== "needs_you" || decision === undefined) return 0;
  if (decision.kind === "agent_question") return decision.asks?.questions.length ?? 0;
  if (decision.kind !== "plan_approval" || decision.proposes === "no_change") return 0;
  // The agent's own questions ride on the approval: with a plan, and as a Builder's doubts about a change.
  const asked = item.steps[decision.stepIndex]?.attempts?.at(-1)?.said?.asks?.questions.length ?? 0;
  const plan = waitingPlan(item);
  return asked + (plan === undefined ? 0 : unsureCount(plan));
}

/** "N more questions were left out" for a plan or commit approval whose agent wrote more ASK lines than were carried; undefined when none were left out. */
export function leftOutQuestions(item: Pick<ItemRecord, "state" | "decision" | "steps">): string | undefined {
  const decision = item.decision;
  if (item.state !== "needs_you" || decision?.kind !== "plan_approval" || decision.proposes === "no_change") return undefined;
  const left = item.steps[decision.stepIndex]?.attempts?.at(-1)?.said?.asks?.moreQuestions ?? 0;
  return left > 0 ? moreQuestionsLine(left) : undefined;
}
