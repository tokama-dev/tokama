// A workflow's name with its icon in its tag colour before it: one place, so the usage tree, the Item
// view, Retries and the model table agree. A workflow the setup no longer lists draws the default icon
// and the name its id gives. The icon is decorative; the name always follows it.
import type { Setup } from "@tokama/core";
import { WorkflowIcon } from "../shell/WorkflowIcon.js";
import { workflowFor, workflowName } from "./usage-model.js";

export interface WorkflowNameProps {
  readonly workflowId: string;
  readonly setup: Setup | undefined;
}

export function WorkflowName({ workflowId, setup }: WorkflowNameProps) {
  const workflow = workflowFor(workflowId, setup);
  return (
    <span className="ins-wf">
      <WorkflowIcon icon={workflow?.icon} color={workflow?.color} size={13} />
      <span className="ins-wf-name">{workflowName(workflowId, setup)}</span>
    </span>
  );
}
