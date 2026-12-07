// The records the engine API serves for what is set up on this machine: what the sidebar, the New
// work input and the per-workflow board view need. Workflows here are summaries; the full
// workflow file format comes with the workflows slice.
import { z } from "zod";
import { AiCliStateSchema } from "./ai-clis.js";
import { MAX_CONNECTION_TOOLS, ToolNameSchema } from "./connections.js";
import { AgentIdSchema, AiCliIdSchema, ConnectionIdSchema, RepoIdSchema, StepIdSchema, WorkflowRefSchema } from "./ids.js";
import { ConnectionUsesSchema, DataRuleSchema, ItemKindSchema, StageSchema } from "./item.js";
import { IconNameSchema, StartNeedSchema, TagColorSchema } from "./workflow.js";
import { InputDefsSchema } from "./workflow-inputs.js";

const label = z.string().min(1).max(100);

const command = z.string().min(1).max(500);

export const RepoSummarySchema = z.strictObject({
  id: RepoIdSchema,
  baseBranch: label,
  /** Set only on the fake engine's sample repos: they aren't in repos.yaml, so they can't be removed. */
  sample: z.literal(true).optional(),
  /** The repo's own check commands; a step with checks from the repo runs these. */
  checks: z.array(command).max(20),
  /** The command that runs in every new worktree of this repo before the checks; absent when none is set. */
  setup: command.optional(),
  /** The repo's folder on the engine's machine, for display, with the home folder as `~`. */
  path: z.string().min(1).max(4096).optional(),
  /** `missing` when the repo's folder is not there now: it cannot be read or started in. Absent otherwise. */
  folder: z.literal("missing").optional(),
  /** The repo's code stays on this machine: no cloud agent may read it, also as a repo an item only reads. Absent when it may go to a cloud agent. */
  localOnly: z.literal(true).optional(),
});

/** What `setup` carries of a connection: no secret state, so the polled query never asks the OS secret store. The `connections` query has the rest. */
export const ConnectionSummarySchema = z.strictObject({
  id: ConnectionIdSchema,
  name: label,
  /** The connector, e.g. "App Insights", "Postgres", "MCP server". */
  type: label,
  /** The person said the key or account behind this connection can only read. */
  account: z.literal("read-only").optional(),
  /** No result of this connection may reach a cloud AI service. Absent when it may. */
  localAiOnly: z.literal(true).optional(),
  /** The tool names an agent step may call. Absent for a connection that lists none. */
  ticked: z.array(ToolNameSchema).max(MAX_CONNECTION_TOOLS).optional(),
  /** The AI services (a company name, or `routed:<cli>`) this connection's results have gone to; what makes a line "first time". */
  sentTo: z.array(z.string().min(1).max(60)).max(20).optional(),
});

/**
 * One line "Results from <connection> go to <provider>" a workflow would produce: the facts, not the sentence.
 * A client writes "the AI service your <CLI> setup points to" when `routed` is set.
 */
export const ConnectionLineSchema = z.strictObject({
  connectionId: ConnectionIdSchema,
  cliId: AiCliIdSchema,
  /** The company, one word: Anthropic, OpenAI. */
  provider: z.string().min(1).max(60),
  /** The CLI's setup can send the call somewhere else, so `provider` is not a promise. */
  routed: z.literal(true).optional(),
  /** No item has sent this connection's results to this provider yet. */
  firstTime: z.boolean(),
  /** The cloud steps that carry the connection's results to this provider. */
  stepIds: z.array(StepIdSchema).min(1).max(20),
  /** Set when the connection is Local AI only: the workflow does not start, and this is the first step to change. */
  blocked: z.strictObject({ reason: z.literal("local_ai_only"), stepId: StepIdSchema }).optional(),
});

/** Listed in join order; clients colour the first agents' names by that order. */
export const AgentSummarySchema = z.strictObject({
  id: AgentIdSchema,
  name: label,
  /** The AI CLI that runs it. */
  cliId: AiCliIdSchema,
  model: label,
  /** Where the model runs: on this machine or at a cloud provider. */
  runsOn: z.enum(["local", "cloud"]),
  /** The icon name of the agent's file; clients draw a neutral icon when it is missing or unknown. */
  icon: IconNameSchema.optional(),
});

/** An agent as a step would run it now, by the file that defines it: whose it is and what it may do. */
export const AgentAccessSchema = z.strictObject({
  name: label,
  /** Built in, the engineer's own, or shared by the workflow's repo. */
  owner: z.enum(["builtin", "personal", "repo"]),
  /** For a repo agent: the repo that shares it. */
  repoId: RepoIdSchema.optional(),
  /** The AI CLI and model this agent runs on, as resolved for this step. */
  cliId: AiCliIdSchema.optional(),
  model: label.optional(),
  /** The first line of the agent's role text, cut to fit. */
  role: z.string().min(1).max(200).optional(),
  edit: z.boolean(),
  /** Runs shell commands with the person's own access. */
  shell: z.boolean(),
  /** The agent's file says shell off but its AI CLI cannot take the shell away: `shell` is true, and the screens warn. */
  shellForcedOn: z.boolean().optional(),
  web: z.boolean(),
});

/**
 * The AI tool a step's agent runs on and how far it can run now. Present for every step with an
 * agent whose file loads, also when `agentAccess` is left out because the agent cannot run.
 * `problem` is the engine's own sentence for a tool that is not `ready`; start_item refuses with it.
 */
export const AgentToolSchema = z.strictObject({
  cliId: AiCliIdSchema,
  state: AiCliStateSchema,
  problem: z.string().min(1).max(1000).optional(),
});

export const WorkflowStepSchema = z.strictObject({
  name: label,
  stage: StageSchema,
  /** Absent for steps Tokama runs itself, such as checks. */
  agentId: AgentIdSchema.optional(),
  data: DataRuleSchema,
  /** The connections this step may use: a subset of the workflow's. */
  uses: ConnectionUsesSchema.optional(),
  /** The agent this step would run now. Absent when the agent cannot run (not set up, broken, or not supported yet). */
  agentAccess: AgentAccessSchema.optional(),
  agentTool: AgentToolSchema.optional(),
  /** The checks Tokama runs after the step's agent: the picked repo's, or the workflow's own commands. */
  checks: z.union([z.strictObject({ from: z.literal("repo") }), z.strictObject({ commands: z.array(command).min(1).max(20) })]).optional(),
});

export const WorkflowSummarySchema = z.strictObject({
  /** The workflow's ref: `<repo>/<id>` or `builtin/<id>`. */
  id: WorkflowRefSchema,
  name: label,
  kind: ItemKindSchema,
  /** An icon name such as `screwdriver-wrench`; clients map it to their icon set and draw a neutral icon for a name they do not know. */
  icon: IconNameSchema.optional(),
  /** The tag colour of the icon. */
  color: TagColorSchema.optional(),
  /** The connections the workflow may use, with the access it asks for ("query", "read-only"). */
  connections: ConnectionUsesSchema,
  /** Where connection results would go, one entry per connection and AI service; empty when no cloud step carries one. */
  connectionLines: z.array(ConnectionLineSchema).max(100).optional(),
  steps: z.array(WorkflowStepSchema).min(1),
  /**
   * What New work asks for, and whether the workflow waits for approval before cloud steps.
   * `commitByItself`: New work offers the switch "Commit by itself when the checks pass"; absent when it does not.
   * `readsRepos`: the workflow only reads, so New work offers "Also read" (`readRepoIds` of start_item); absent when it may change files.
   * `repoOptional`: the workflow may run with no repo, so New work offers to start without one (`repoIds` empty in start_item); absent when it needs a repo.
   */
  start: z.strictObject({ needs: z.array(StartNeedSchema).max(3), askBeforeCloud: z.boolean(), commitByItself: z.literal(true).optional(), readsRepos: z.literal(true).optional(), repoOptional: z.literal(true).optional() }),
  /** What New work asks for besides the text and the repos, in file order (`inputs` of start_item, by id); absent when the workflow asks for none. */
  inputs: InputDefsSchema.min(1).optional(),
  /** Runs in the item's new worktree before the first step, with the engineer's rights. */
  setup: command.optional(),
  /** Things the workflow does that the engineer may not expect, or why a step cannot run now. */
  warnings: z.array(z.string().min(1).max(1000)).max(50),
});

/** The state of one AI CLI on this machine, as the engine last checked it. */
export const CliHealthSchema = z.strictObject({
  cliId: AiCliIdSchema,
  installed: z.boolean(),
  loggedIn: z.boolean(),
  /** The check did not finish in time, so `installed` and `loggedIn` are not known. */
  timedOut: z.literal(true).optional(),
  version: label.optional(),
  /** What is wrong, in plain words: why the CLI cannot run agents, or which steps it cannot run. */
  message: z.string().min(1).max(1000).optional(),
});

/** What the engine found wrong with this machine: tools, AI CLIs and config files. */
export const HealthSchema = z.strictObject({
  git: z.strictObject({ ok: z.boolean(), version: label.optional(), message: z.string().min(1).max(1000).optional() }),
  clis: z.array(CliHealthSchema).max(10),
  /** The GitHub CLI, which opens pull requests; absent when the engine did not check it. */
  gh: z.strictObject({ installed: z.boolean(), loggedIn: z.boolean(), message: z.string().min(1).max(1000).optional() }).optional(),
  /** The OS secret store that keeps connection credentials; absent when the engine did not check it. `message` says why it cannot be used. */
  secrets: z.strictObject({ ok: z.boolean(), message: z.string().min(1).max(1000).optional() }).optional(),
  /** Config files that did not load (repos.yaml, agents, workflows), each with its problem. */
  config: z.array(z.strictObject({ file: z.string().min(1).max(300), message: z.string().min(1).max(1000) })).max(100),
  /** A crash was recorded that the user has not seen yet; absent when the engine keeps no diagnostics. */
  crashWaiting: z.boolean().optional(),
});

/** Everything set up on this machine: one set of repos, connections, agents and workflows. */
export const SetupSchema = z.strictObject({
  repos: z.array(RepoSummarySchema),
  connections: z.array(ConnectionSummarySchema),
  agents: z.array(AgentSummarySchema),
  workflows: z.array(WorkflowSummarySchema),
  health: HealthSchema,
});

export type AiCliId = z.output<typeof AiCliIdSchema>;
export type RepoSummary = z.output<typeof RepoSummarySchema>;
export type ConnectionSummary = z.output<typeof ConnectionSummarySchema>;
export type ConnectionLine = z.output<typeof ConnectionLineSchema>;
export type AgentSummary = z.output<typeof AgentSummarySchema>;
export type AgentAccess = z.output<typeof AgentAccessSchema>;
export type AgentTool = z.output<typeof AgentToolSchema>;
export type WorkflowStep = z.output<typeof WorkflowStepSchema>;
export type WorkflowSummary = z.output<typeof WorkflowSummarySchema>;
export type CliHealth = z.output<typeof CliHealthSchema>;
export type Health = z.output<typeof HealthSchema>;
export type Setup = z.output<typeof SetupSchema>;
