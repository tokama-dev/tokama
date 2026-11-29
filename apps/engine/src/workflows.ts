// The workflows and workflow_detail queries: every workflow file the engine loaded, as list
// entries, and one file in full. The caller loads the files; this only shapes the replies.
import { join } from "node:path";
import { type AgentAccess, type AgentId, type AgentTool, cutText, MAX_MESSAGE_BYTES, MAX_WORKFLOW_ENTRIES, type WorkflowDetail, type WorkflowEntry, type WorkflowFileKey, type WorkflowLoad, type WorkflowRecord, type WorkflowView } from "@tokama/core";

const MAX_PROBLEMS = 100;
const MAX_WARNINGS = 50;
const MAX_MESSAGE = 1000;
const BUILTIN = "builtin";
/** Room for the reply's envelope (version, request id, framing) around the detail. */
const ENVELOPE_BYTES = 4 * 1024;

export interface WorkflowFiles {
  /** Every workflow file, loaded or not. */
  readonly loads: readonly WorkflowLoad[];
  /** A repo's folder on this machine; undefined for a sample repo, which has none. */
  readonly repoPath: (repoId: string) => string | undefined;
  /** Whether the agent of some step of the workflow may run commands; absent when agents are not resolved (sample mode). */
  readonly agentsRunCommands?: (workflow: WorkflowRecord) => boolean;
  /** What the agent `agentId` may do in a step of the workflow; absent when agents are not resolved, undefined for an agent that cannot run. */
  readonly agentAccess?: (workflow: WorkflowRecord, agentId: AgentId) => AgentAccess | undefined;
  /** The AI tool the agent `agentId` runs on in a step of the workflow and whether it can run now; absent when agents are not resolved, undefined for an agent whose file does not load. */
  readonly agentTool?: (workflow: WorkflowRecord, agentId: AgentId) => AgentTool | undefined;
}

export function keyOf(load: WorkflowLoad): WorkflowFileKey {
  if (!load.ok) return { origin: load.origin, file: load.file };
  const { source, ref } = load.workflow;
  return source.kind === "repo" ? { origin: source.repoId, file: source.file } : { origin: BUILTIN, file: ref };
}

export function workflowEntries(files: WorkflowFiles): WorkflowEntry[] {
  return files.loads.slice(0, MAX_WORKFLOW_ENTRIES).map((load) => entryOf(load, files));
}

/** The file at `key`, or undefined when the engine found none there. */
export function workflowDetail(files: WorkflowFiles, key: WorkflowFileKey): WorkflowDetail | undefined {
  const load = files.loads.find((candidate) => sameKey(keyOf(candidate), key));
  if (load === undefined) return undefined;
  const entry = entryOf(load, files);
  const detail: WorkflowDetail = {
    entry,
    workflow: load.ok ? viewOf(load.workflow, files.agentAccess, files.agentTool) : null,
    problems: load.ok ? [] : load.problems.slice(0, MAX_PROBLEMS).map((problem) => ({ line: problem.line, message: cap(problem.message) })),
    warnings: load.ok ? load.warnings.slice(0, MAX_WARNINGS).map(cap) : [],
    ...(load.ok && files.agentsRunCommands !== undefined && { agentsRunCommands: files.agentsRunCommands(load.workflow) }),
    text: load.text ?? null,
    textTooLarge: false,
    path: entry.openable ? fullPath(files, entry) : null,
  };
  // JSON can make text up to six times longer (control characters), so a file within the read
  // limit can still overflow a message. The problems matter more than the text: drop the text.
  if (Buffer.byteLength(JSON.stringify(detail)) + ENVELOPE_BYTES > MAX_MESSAGE_BYTES) return { ...detail, text: null, textTooLarge: true };
  return detail;
}

function entryOf(load: WorkflowLoad, files: WorkflowFiles): WorkflowEntry {
  const key = keyOf(load);
  // Only a workflow file read from a repo folder on this machine can be opened; not the folder
  // itself when it could not be listed, and never a built-in or a sample repo's file.
  const openable = key.origin !== BUILTIN && key.file.endsWith(".yaml") && load.text !== undefined && files.repoPath(key.origin) !== undefined;
  if (!load.ok) return { ...key, ...(load.ref !== undefined && { ref: load.ref }), problemCount: load.problems.length, openable };
  const { ref, name, icon, color } = load.workflow;
  return { ...key, ref, name, ...(icon !== undefined && { icon }), ...(color !== undefined && { color }), problemCount: 0, openable };
}

function fullPath(files: WorkflowFiles, key: WorkflowFileKey): string | null {
  const root = files.repoPath(key.origin);
  return root === undefined ? null : join(root, ...key.file.split("/"));
}

/** The record without the instruction text, which the page does not show and can be long. */
function viewOf(workflow: Extract<WorkflowLoad, { ok: true }>["workflow"], agentAccess: WorkflowFiles["agentAccess"], agentTool: WorkflowFiles["agentTool"]): WorkflowView {
  return {
    ...workflow,
    steps: workflow.steps.map(({ instructions, ...step }) => {
      const access = agentAccess?.(workflow, step.agentId);
      const tool = agentTool?.(workflow, step.agentId);
      return { ...step, ...(instructions.file !== undefined && { instructionsFile: instructions.file }), ...(access !== undefined && { agentAccess: access }), ...(tool !== undefined && { agentTool: tool }) };
    }),
  };
}

const sameKey = (a: WorkflowFileKey, b: WorkflowFileKey): boolean => a.origin === b.origin && a.file === b.file;
const cap = (message: string): string => cutText(message, MAX_MESSAGE);
