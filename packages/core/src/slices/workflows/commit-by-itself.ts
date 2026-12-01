// "Commit by itself when the checks pass": a switch at Start for a workflow that ends with a commit
// the engineer approves. Off, the last step asks before the commit. On, the item keeps a copy of
// the workflow whose last step is a `checks pass` step instead: the checks run, a failure goes back
// to the agent, and a pass commits without a question.
import type { WorkflowRecord } from "../../kernel/schemas/index.js";

/** Whether Start may offer the switch: the last step waits for you and the workflow commits. */
export function offersCommitByItself(workflow: Pick<WorkflowRecord, "steps" | "finish">): boolean {
  return workflow.steps.at(-1)?.doneWhen === "you approve" && workflow.finish.includes("commit");
}

/**
 * The workflow an item runs with the switch on: its last step waits for checks, the step's own
 * list or else the repo's, and a failed check runs the step again. The attempt limit stays.
 * A workflow that does not offer the switch is returned as it is.
 */
export function withCommitByItself(workflow: WorkflowRecord): WorkflowRecord {
  if (!offersCommitByItself(workflow)) return workflow;
  const steps = workflow.steps.map((step, index) =>
    index === workflow.steps.length - 1 ? { ...step, doneWhen: "checks pass" as const, checks: step.checks ?? { from: "repo" as const }, ifFailed: { action: "retry" as const } } : step,
  );
  return { ...workflow, steps };
}
