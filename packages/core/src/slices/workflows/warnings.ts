// Warnings: a workflow that loads and runs, but does something the engineer may not expect.
import { checksBeforeCommitStep, finishCommits, type WorkflowRecord } from "../../kernel/schemas/index.js";
import type { WorkflowProblem } from "./validate.js";

/** A warning with its line, as the screens show it: "Line 14: ...". */
export const lineWarning = (warning: WorkflowProblem): string => `Line ${warning.line}: ${warning.message}`;

/**
 * A step after the last `checks pass` step can change files nothing checks. The item commits only
 * the checked tree, so the run loop asks before committing when such a step changed it. Reviewer
 * steps never edit, so they are left out, and so is the step before the commit: it runs the repo's
 * checks itself.
 */
export function workflowWarnings(record: WorkflowRecord): string[] {
  // Nothing is committed, so no step has "only checked work" to be left out of.
  if (!finishCommits(record)) return [];
  const last = record.steps.findLastIndex((step) => step.doneWhen === "checks pass");
  if (last === -1) return [];
  const before = checksBeforeCommitStep(record);
  return record.steps
    .slice(last + 1)
    .filter((step) => step.doneWhen !== "reviewer approves" && step.id !== before?.id)
    .map((step) => `Step ${step.name} comes after the last checks and runs none of its own: if it changes files, Tokama asks before committing, as only checked work is committed.`);
}
