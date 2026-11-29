// The records the engine API serves for the Workflows page: every workflow file the engine found,
// loaded or not, and one file in full. A file is named by where it is (`origin` and `file`), not
// by its ref, because a file whose name is not a valid id has no ref.
import { z } from "zod";
import { WorkflowRefSchema } from "./ids.js";
import { AgentAccessSchema, AgentToolSchema } from "./setup.js";
import { IconNameSchema, TagColorSchema, WorkflowRecordSchema, WorkflowStepDefSchema } from "./workflow.js";

/** The longest workflow file the engine reads, in bytes; a file's text is never longer. */
export const MAX_WORKFLOW_FILE_BYTES = 256 * 1024;
/** The most workflow files one `workflows` reply lists. */
export const MAX_WORKFLOW_ENTRIES = 2000;
const message = z.string().min(1).max(1000);

/** Where a workflow file is: `builtin` and the built-in's ref, or a repo id and the repo-relative path. */
export const WorkflowFileKeySchema = z.strictObject({
  origin: z.string().min(1).max(64),
  /** e.g. `.tokama/workflows/quick-fix.yaml`, or `builtin/quick-fix` for a built-in. */
  file: z.string().min(1).max(300),
});

export const WorkflowProblemSchema = z.strictObject({
  /** 1-based; 1 for problems with the file as a whole. */
  line: z.int().min(1),
  message,
});

/** One workflow file in the list: enough for its row. */
export const WorkflowEntrySchema = WorkflowFileKeySchema.extend({
  /** Absent when the file name is not a valid workflow id. */
  ref: WorkflowRefSchema.optional(),
  /** Absent when the file does not load. */
  name: z.string().min(1).max(100).optional(),
  icon: IconNameSchema.optional(),
  color: TagColorSchema.optional(),
  /** 0 when the workflow loads. */
  problemCount: z.int().min(0),
  /** The file is on this machine, so the app can open it in an editor. False for built-ins and sample workflows. */
  openable: z.boolean(),
});

/** A step as the page shows it: everything but the instruction text, which can be long. */
export const WorkflowStepViewSchema = WorkflowStepDefSchema.omit({ instructions: true }).extend({
  /** The instruction file, relative to the workflow file; absent for inline text. */
  instructionsFile: z.string().min(1).max(200).optional(),
  /** The agent this step would run now: whose it is and what it may do. Absent when the agent cannot run or the engine did not resolve agents. */
  agentAccess: AgentAccessSchema.optional(),
  /** The AI tool this step's agent runs on and whether it can run now. Absent when the agent's file does not load or the engine did not resolve agents. */
  agentTool: AgentToolSchema.optional(),
});

export const WorkflowViewSchema = WorkflowRecordSchema.omit({ steps: true }).extend({
  steps: z.array(WorkflowStepViewSchema).min(1).max(20),
});

/** One workflow file in full. */
export const WorkflowDetailSchema = z.strictObject({
  entry: WorkflowEntrySchema,
  /** The workflow as the engine runs it; null when the file does not load. */
  workflow: WorkflowViewSchema.nullable(),
  problems: z.array(WorkflowProblemSchema).max(100),
  /** Things the workflow does that the engineer may not expect. */
  warnings: z.array(message).max(50),
  /** True when the agent of some step may run commands, which can change files; absent for a workflow that does not load or when the engine did not check. */
  agentsRunCommands: z.boolean().optional(),
  /** The file as read; null when it could not be read or is too large to send. */
  text: z.string().max(MAX_WORKFLOW_FILE_BYTES).nullable(),
  /** The file was read but left out: with it, the reply would be larger than a message may be. */
  textTooLarge: z.boolean(),
  /** The file's full path on the engine's machine, when `entry.openable`. */
  path: z.string().min(1).max(4096).nullable(),
});

export type WorkflowFileKey = z.output<typeof WorkflowFileKeySchema>;
export type WorkflowProblemRecord = z.output<typeof WorkflowProblemSchema>;
export type WorkflowEntry = z.output<typeof WorkflowEntrySchema>;
export type WorkflowStepView = z.output<typeof WorkflowStepViewSchema>;
export type WorkflowView = z.output<typeof WorkflowViewSchema>;
export type WorkflowDetail = z.output<typeof WorkflowDetailSchema>;
