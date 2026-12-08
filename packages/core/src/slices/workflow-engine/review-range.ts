// Which steps a reviewer step reviews. The run loop reads it to build the reviewer's prompt, and the
// connection pairs read it to follow a reviewer's feedback back to the step it sends back.
import type { StepId, WorkflowStepDef } from "../../kernel/schemas/index.js";

type Reviewable = Pick<WorkflowStepDef, "id"> & Partial<Pick<WorkflowStepDef, "doneWhen" | "ifChangesRequested">>;

/** The steps a reviewer step reviews, as workflow validation draws them: from the back target, or after the previous reviewer. */
export function reviewedSteps<S extends Reviewable>(steps: readonly S[], index: number): S[] {
  const step = steps[index]!;
  const target = step.ifChangesRequested?.action === "back" ? steps.findIndex((s) => s.id === (step.ifChangesRequested as { stepId: StepId }).stepId) : -1;
  const previous = steps.slice(0, index).findLastIndex((s) => s.doneWhen === "reviewer approves");
  const start = target >= 0 && target < index ? target : previous + 1;
  return steps.slice(start, index);
}
