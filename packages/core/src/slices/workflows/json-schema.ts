// The JSON schema of the workflow file format, for editor autocomplete and inline errors. It
// covers the shape of the file; the rules that need the agents and the other steps (unknown
// agents, back targets, cloud data rules) are checked only by the engine.
// Draft 7, the draft that editors' YAML and JSON support handles best.
import { z } from "zod";
import { WORKFLOW_FORMAT, WorkflowFileSchema } from "./format.js";

/** The checked-in schema files: one per format, and `workflow.json` for the newest format. */
export const WORKFLOW_SCHEMA_FILES = [`workflow-${WORKFLOW_FORMAT}.json`, "workflow.json"] as const;

export function workflowJsonSchema(): Record<string, unknown> {
  return {
    ...z.toJSONSchema(WorkflowFileSchema, { io: "input", target: "draft-7" }),
    title: "Tokama workflow",
    description: "A Tokama workflow: `.tokama/workflows/<id>.yaml` in a repo.",
  };
}

/** The schema as the checked-in file holds it: two-space JSON with a final newline. */
export const workflowJsonSchemaText = (): string => `${JSON.stringify(workflowJsonSchema(), null, 2)}\n`;
