// Items with no repo: which workflows may start with none, and the copy of the workflow such an
// item keeps. A workflow that uses no repo has no `uses.repos`; one whose repos are optional reads
// them and has no repo word in `start.needs`.
import type { WorkflowRecord } from "../../kernel/schemas/index.js";

/** Whether an item of the workflow may start with no repo: the workflow uses none, or its repos are optional to read. A repo's own workflow runs only in that repo. */
export function mayRunWithoutRepo(workflow: Pick<WorkflowRecord, "uses" | "start" | "source">): boolean {
  if (workflow.source.kind === "repo") return false;
  const { picked, named } = workflow.uses.repos;
  const asksForRepo = workflow.start.needs.some((need) => need === "repo" || need === "repos");
  if (asksForRepo || named.length > 0) return false;
  return picked === undefined || picked === "read";
}

/**
 * The copy of the workflow an item with no repo keeps: a step that may send the repo and diff
 * sends only the inputs and earlier results, since the item has no repo content to send. Nothing
 * else changes, so the item's record says what was really allowed to leave.
 */
export function withoutRepoContent(workflow: WorkflowRecord): WorkflowRecord {
  return { ...workflow, steps: workflow.steps.map((step) => (step.data === "repo-and-diff" ? { ...step, data: "results" as const } : step)) };
}
