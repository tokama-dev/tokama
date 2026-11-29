// A workflow's name with its icon in its tag colour before it: one place, so the usage tree, the Item
// view, Retries and the model table agree. A workflow the setup no longer lists draws the default icon
// and the name its id gives. The icon is decorative; the name always follows it.
import type { Setup } from "@tokama/core";
import { TemplateIcon } from "../shell/TemplateIcon.js";
import { templateFor, workflowName } from "./usage-model.js";

export interface WorkflowNameProps {
  readonly templateId: string;
  readonly setup: Setup | undefined;
}

export function WorkflowName({ templateId, setup }: WorkflowNameProps) {
  const template = templateFor(templateId, setup);
  return (
    <span className="ins-wf">
      <TemplateIcon icon={template?.icon} color={template?.color} size={13} />
      <span className="ins-wf-name">{workflowName(templateId, setup)}</span>
    </span>
  );
}
