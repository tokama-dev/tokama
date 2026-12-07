// How many questions wait for your answer on an item: the choices the planner marked Unsure, and
// the question an agent asks. "Answer N →" on the Needs you card, the work list row, the kanban
// card and the full view's bar carries this count. Pure functions over the item the engine sent.
import type { ItemRecord, PlanSummary } from "@tokama/core";
import { leadingPlan } from "../../shared/plan-summary.js";

/** The choices of a plan that the agent said it was unsure about. */
export const unsureCount = (plan: PlanSummary): number => plan.choices.filter((choice) => choice.unsure === true).length;

/** The plan a waiting plan approval asks about (the latest attempt's choices, reach and risks); undefined for any other item. */
export function waitingPlan(item: Pick<ItemRecord, "state" | "decision" | "steps">): PlanSummary | undefined {
  const decision = item.decision;
  if (item.state !== "needs_you" || decision?.kind !== "plan_approval" || decision.proposes === "no_change" || decision.hasDiff === true) return undefined;
  return leadingPlan(item.steps[decision.stepIndex]?.attempts?.at(-1)?.said);
}

/** Open questions of the item's waiting decision; 0 when nothing waits or the decision has no question to answer. */
export function openQuestions(item: Pick<ItemRecord, "state" | "decision" | "steps">): number {
  const decision = item.decision;
  if (item.state !== "needs_you" || decision === undefined) return 0;
  if (decision.kind === "agent_question") return decision.asks === undefined ? 0 : 1;
  const plan = waitingPlan(item);
  return plan === undefined ? 0 : unsureCount(plan);
}
