// A workflow as the engine runs it: every default filled in, every reference checked, instruction
// files read into text. Items keep a copy of it from their start, so it holds no absolute paths and
// carries its own schema version. The YAML file format that produces it belongs to the workflows
// slice.
import { z } from "zod";
import { AgentIdSchema, ConnectionIdSchema, RepoIdSchema, StepIdSchema, WorkflowIdSchema, WorkflowRefSchema, type StepId } from "./ids.js";
import { DataRuleSchema, DoneWhenSchema } from "./item.js";
import { InputDefsSchema } from "./workflow-inputs.js";

/** The 8 tag colours; a workflow or step colours its icon with one. */
export const TagColorSchema = z.enum(["slate", "sky", "teal", "moss", "sand", "clay", "rose", "plum"]);
/** An icon name such as `screwdriver-wrench`; clients map it to their icon set. */
export const IconNameSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/, "must be an icon name such as screwdriver-wrench");
export const RepoAccessSchema = z.enum(["read", "edit"]);
/** What the New work input asks for: the text, exactly one repo, or one or more repos. */
export const StartNeedSchema = z.enum(["text", "repo", "repos"]);
export const FinishSchema = z.enum(["commit", "pull-request", "findings", "document", "outside-changes"]);
/** What a workflow file may ask of a connection. */
export const ConnectionAccessSchema = z.enum(["read", "write"]);

/** Names that are roots in `{{ ... }}` (`inputs` is the workflow's inputs, `{{ inputs.ticket }}`); no step may take them. */
export const RESERVED_STEP_IDS: readonly string[] = ["inputs", "item", "repo", "steps"];
/** `{{ ... }}` with no braces inside: a nested `{{ {{ x }} }}` only ever matches its inner part. */
export const REFERENCE_PLACEHOLDER = /\{\{([^{}]*)\}\}/g;
/** What stands between the braces of a reference to an input: `inputs.<id>`, and the id. */
export const INPUT_REFERENCE = /^\s*inputs\.([a-z0-9][a-z0-9-]{0,63})\s*$/;

/** A connection a workflow or step may use, with the access it asks for. The file allows read or write; the record keeps text so older records still read. */
export const ConnectionUseSchema = z.strictObject({ connectionId: ConnectionIdSchema, access: z.string().min(1).max(100) });

const back = z.strictObject({ action: z.literal("back"), stepId: StepIdSchema });
export const IfFailedSchema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("retry") }),
  back,
  z.strictObject({ action: z.literal("ask") }),
  z.strictObject({ action: z.literal("stop") }),
]);
export const IfChangesRequestedSchema = z.discriminatedUnion("action", [back, z.strictObject({ action: z.literal("ask") })]);

export const WorkflowStepDefSchema = z.strictObject({
  id: StepIdSchema,
  name: z.string().min(1).max(100),
  agentId: AgentIdSchema,
  instructions: z.strictObject({
    /** The instruction file, relative to the workflow file; absent for inline text. */
    file: z.string().min(1).max(200).optional(),
    text: z.string().min(1).max(65_536),
  }),
  doneWhen: DoneWhenSchema,
  /**
   * On a `checks pass` step: the checks Tokama runs itself after the agent, either the ones
   * the repo's config lists or the workflow's own commands. The step that comes before the commit
   * (`checksBeforeCommitStep`) runs them too, the repo's when it lists none: before its question on
   * a `you approve` step, after its agent on an `agent finishes` step.
   */
  checks: z.union([z.strictObject({ from: z.literal("repo") }), z.strictObject({ commands: z.array(z.string().min(1).max(500)).min(1).max(20) })]).optional(),
  ifFailed: IfFailedSchema,
  /** Only on a `reviewer approves` step. */
  ifChangesRequested: IfChangesRequestedSchema.optional(),
  /** How often the step may run in one round (until a step sends the work back to it); at the limit the item asks the engineer. */
  maxAttempts: z.int().min(1).max(10),
  data: DataRuleSchema,
  /** The earlier steps whose results this step gets. */
  sees: z.array(StepIdSchema).max(20),
  /** The workflow connections this step may use. */
  connections: z.array(ConnectionUseSchema).max(20),
  icon: IconNameSchema.optional(),
  color: TagColorSchema.optional(),
});

/**
 * Version 4 added `inputs`. An older Tokama must not run a version 4 record: it would start the
 * item without asking for the inputs its steps refer to.
 */
export const WORKFLOW_SCHEMA_VERSION = 4;

export const WorkflowRecordSchema = z.strictObject({
  schemaVersion: z.literal(WORKFLOW_SCHEMA_VERSION),
  ref: WorkflowRefSchema,
  id: WorkflowIdSchema,
  /** Where the file lives: shipped with Tokama, in the user's own workflows folder, or a repo-relative path in a repo. */
  source: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("builtin") }),
    z.strictObject({ kind: z.literal("personal") }),
    z.strictObject({ kind: z.literal("repo"), repoId: RepoIdSchema, file: z.string().min(1).max(300) }),
  ]),
  name: z.string().min(1).max(100),
  icon: IconNameSchema.optional(),
  color: TagColorSchema.optional(),
  uses: z.strictObject({
    repos: z.strictObject({
      /** The access the repos picked at Start get; absent when Start picks none. */
      picked: RepoAccessSchema.optional(),
      /** Repos the workflow names itself. */
      named: z.array(z.strictObject({ repoId: RepoIdSchema, access: RepoAccessSchema })).max(20),
    }),
    connections: z.array(ConnectionUseSchema).max(20),
  }),
  start: z.strictObject({
    needs: z.array(StartNeedSchema).max(3),
    askBeforeCloud: z.boolean(),
    notify: z.boolean(),
  }),
  /** What Start asks for besides the text and the repos, in file order. Any step may reference any of them. */
  inputs: InputDefsSchema.default([]),
  /** Runs in a new worktree before the first step, e.g. `pnpm install`. */
  setup: z.string().min(1).max(500).optional(),
  steps: z.array(WorkflowStepDefSchema).min(1).max(20),
  finish: z.array(FinishSchema).min(1).max(5),
  budget: z.strictObject({ timeMinutes: z.int().min(1).max(1440) }).optional(),
});

export type TagColor = z.output<typeof TagColorSchema>;
export type RepoAccess = z.output<typeof RepoAccessSchema>;
export type DoneWhen = z.output<typeof DoneWhenSchema>;
export type StartNeed = z.output<typeof StartNeedSchema>;
export type Finish = z.output<typeof FinishSchema>;
export type ConnectionAccess = z.output<typeof ConnectionAccessSchema>;
export type ConnectionUse = z.output<typeof ConnectionUseSchema>;
export type IfFailed = z.output<typeof IfFailedSchema>;
export type IfChangesRequested = z.output<typeof IfChangesRequestedSchema>;
export type WorkflowStepDef = z.output<typeof WorkflowStepDefSchema>;
export type WorkflowRecord = z.output<typeof WorkflowRecordSchema>;

/**
 * The steps whose results come from connections: steps that use a connection, and steps that see
 * one of those, followed until nothing changes, so a `sees` that points forward cannot hide a chain.
 */
export function connectionDerivedSteps(steps: readonly Pick<WorkflowStepDef, "id" | "connections" | "sees">[]): Set<StepId> {
  const derived = new Set<StepId>(steps.filter((step) => step.connections.length > 0).map((step) => step.id));
  for (let grew = true; grew; ) {
    grew = false;
    for (const step of steps) {
      if (!derived.has(step.id) && step.sees.some((seen) => derived.has(seen))) {
        derived.add(step.id);
        grew = true;
      }
    }
  }
  return derived;
}

/**
 * The step that runs the repo's checks before the commit: the last step that is not a reviewer step,
 * in a workflow that commits (`finishCommits`) and is not read-only. A workflow that finishes with
 * `findings`, `document` or `outside-changes` commits nothing, so nothing is checked for a commit.
 * Reviewers never edit, so they come after it and read the checked tree.
 */
export function checksBeforeCommitStep(workflow: Pick<WorkflowRecord, "steps" | "uses" | "finish">): WorkflowStepDef | undefined {
  if (workflow.uses.repos.picked === "read" || !finishCommits(workflow)) return undefined;
  return workflow.steps.findLast((step) => step.doneWhen !== "reviewer approves");
}

/**
 * The commands of every `checks pass` step before this one, each command once: a step's own list, or the
 * repo's where the step takes them. The step before the commit runs these, so what it changes is checked by
 * everything the workflow chose to check; undefined when no `checks pass` step comes before it.
 */
export function checksBefore(workflow: Pick<WorkflowRecord, "steps">, stepId: StepId, repoChecks: readonly string[]): readonly string[] | undefined {
  const at = workflow.steps.findIndex((step) => step.id === stepId);
  const earlier = workflow.steps.slice(0, Math.max(at, 0)).filter((step) => step.doneWhen === "checks pass");
  if (earlier.length === 0) return undefined;
  return [...new Set(earlier.flatMap((step) => (step.checks !== undefined && "commands" in step.checks ? step.checks.commands : repoChecks)))];
}

/** Whether finishing the item commits: the workflow finishes with a commit or a pull request. */
export const finishCommits = (workflow: Pick<WorkflowRecord, "finish">): boolean => workflow.finish.some((finish) => finish === "commit" || finish === "pull-request");

/**
 * Whether a step after this one runs check commands: `listed` when a later step is a `checks pass`
 * step or lists commands of its own (the step before the commit counts when a `checks pass` step before
 * it lists some), `repo` when the step before the commit takes the repo's.
 */
export function laterChecks(workflow: Pick<WorkflowRecord, "steps" | "uses" | "finish">, stepId: StepId): "listed" | "repo" | undefined {
  const at = workflow.steps.findIndex((step) => step.id === stepId);
  if (at < 0) return undefined;
  const later = workflow.steps.slice(at + 1);
  if (later.some((step) => step.doneWhen === "checks pass" || (step.checks !== undefined && "commands" in step.checks))) return "listed";
  const before = checksBeforeCommitStep(workflow);
  if (before === undefined || !later.includes(before)) return undefined;
  const earlier = workflow.steps.slice(0, workflow.steps.indexOf(before)).filter((step) => step.doneWhen === "checks pass");
  return earlier.some((step) => step.checks !== undefined && "commands" in step.checks) ? "listed" : "repo";
}
