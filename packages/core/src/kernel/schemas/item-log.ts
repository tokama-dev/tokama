// Stored item shapes: the events of an item's append-only log, and the item record folded from
// them. Every event carries a schema version, the item id, its position in the log, the host that
// wrote it and the UTC time (epoch ms). Records hold no absolute paths and no user names: repos
// are referenced by id, files by a path relative to the item's or the repo's folder.
import { z } from "zod";
import { AgentCallProblemSchema, AgentCallUsageSchema, MAX_SERVER_NAME, MAX_SKIPPED_SERVERS, SkippedRepoServerSchema } from "./usage.js";
import {
  ConnectionIdSchema,
  DecisionIdSchema,
  EpochMsSchema,
  HostIdSchema,
  ItemIdSchema,
  RepoIdSchema,
  StepIdSchema,
  WorkflowRefSchema,
} from "./ids.js";
import { InputValuesSchema } from "./workflow-inputs.js";
import {
  AgentLaunchSchema,
  AttemptConnectionGivenSchema,
  AttemptConnectionSchema,
  MAX_ATTEMPT_CONNECTIONS,
  AskedSchema,
  AttemptReplySchema,
  AttemptResultSchema,
  ChangeSummarySchema,
  DecisionKindSchema,
  AttemptDeltaSchema,
  AttemptWhySchema,
  FinishActionSchema,
  FinishRefusalSchema,
  GitChangeSchema,
  ItemOutcomeSchema,
  ItemStateSchema,
  MAX_READ_REPOS,
  MAX_USED_SERVERS,
  PassedEnvSchema,
  PullRequestStateSchema,
  PullRequestUrlSchema,
  PushUrlSchema,
  RanSchema,
  ReadRefsSchema,
  RunFailureSchema,
  SaidSchema,
  SetupFailedSchema,
  SetupWroteSchema,
  StepStateSchema,
  StoppedDuringSchema,
  StoppedNamesSchema,
  StoppedSchema,
} from "./item.js";

export const ITEM_EVENT_SCHEMA_VERSION = 1;
export const STORED_ITEM_SCHEMA_VERSION = 1;

/** The longest note an answer to a decision may carry. */
export const MAX_NOTE_CHARS = 2000;

export const StepResultSchema = z.enum(["passed", "failed", "stopped"]);

// One or more plain segments joined by "/": no leading "/", no "..", no "~", no backslash or
// drive letter, so the path can only point inside the folder it is relative to.
const SEGMENT = "(?!\\.{1,2}(?:/|$))[A-Za-z0-9._-]+";
const relativePath = z
  .string()
  .max(300)
  .regex(new RegExp(`^${SEGMENT}(?:/${SEGMENT})*$`), "must be a relative path inside the folder");

/** A file beside the item's event log, e.g. `checks/build-1.log`. */
export const ItemFileSchema = relativePath;
/** A folder inside a repo, e.g. `.tokama/wt/item-0b9f3c1e`. */
export const RepoDirSchema = relativePath;

const SHA256 = z.string().regex(/^[0-9a-f]{64}$/, "must be a lowercase hex SHA-256");
/** A git object id: SHA-1 or SHA-256, lowercase hex. */
const GIT_ID = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/, "must be a git object id");
const attempt = z.int().min(1);
const WORKFLOW_VERSION = z.string().regex(/^[0-9a-f]{8}$/, "must be 8 hex characters");

export const DecisionChoiceSchema = z.strictObject({ id: z.string().min(1).max(64), label: z.string().min(1).max(64) });

/** The workflow as the item started with it; later edits to the file do not change the item. */
export const WorkflowSnapshotSchema = z.strictObject({
  /** SHA-256 of the record's canonical JSON (keys sorted). */
  sha256: SHA256,
  /**
   * The validated workflow record. Kept as plain JSON, so an old log still reads after the
   * workflow schema changes; the record carries its own schema version.
   */
  record: z.record(z.string(), z.json()),
});

/** A repo the item reads besides its own, and the commit of its base branch fixed at Start. */
export const ReadRefSchema = z.strictObject({ repoId: RepoIdSchema, baseBranch: z.string().min(1).max(200), commit: GIT_ID });

const ItemCreatedSchema = z.strictObject({
  type: z.literal("item_created"),
  workflowRef: WorkflowRefSchema,
  workflow: WorkflowSnapshotSchema,
  /** For a workflow that ships with Tokama: the version of its file (8 hex) the item started with; absent for other workflows and in logs from before it was recorded. */
  workflowVersion: WORKFLOW_VERSION.optional(),
  title: z.string().min(1).max(200),
  /** What the engineer asked for: the description or the pasted alert. */
  text: z.string().max(4000),
  /** The values given for the workflow's inputs, by input id: only the inputs that were given. Stays on this machine like `text`. Absent when none was given. */
  inputs: InputValuesSchema.optional(),
  repoIds: z.array(RepoIdSchema).max(20),
  /** The repos the item reads besides its own (read-only), distinct and not the item's own; absent for an item of one repo. */
  reads: z.array(ReadRefSchema).min(1).max(MAX_READ_REPOS).optional(),
  /** Started with "Commit by itself when the checks pass" on: `workflow` is the copy that waits for checks, not for you. Absent when off. */
  commitByItself: z.literal(true).optional(),
  /** The item has no repo to edit: its work folder is a scratch folder of its own, not a worktree. Absent: a worktree (every log from before it was recorded). */
  workFolder: z.literal("scratch").optional(),
  /** The workflow's steps in order. */
  steps: z.array(z.strictObject({ id: StepIdSchema })).min(1).max(20),
});
/** A worktree the item works in. Items may have several; D0 uses one. */
const WorktreeAddedSchema = z.strictObject({
  type: z.literal("worktree_added"),
  repoId: RepoIdSchema,
  branch: z.string().min(1).max(200),
  dir: RepoDirSchema,
  /** The commit the branch started from; the item's commit has it as its parent. */
  baseCommit: GIT_ID.optional(),
  /** The branch the item branch started from; absent in logs from before it was recorded. */
  baseBranch: z.string().min(1).max(200).optional(),
  /**
   * Where `origin` pushed when the worktree was made, before any agent ran, without user info.
   * Open PR pushes only while origin still points there. Absent when the repo has no origin.
   */
  pushUrl: PushUrlSchema.optional(),
});
/**
 * A read-only copy of one of the item's `reads` was made: a detached worktree of the repo at the
 * commit fixed at Start, in `dir` (relative to the item's own repo).
 */
const ReadCopyAddedSchema = z.strictObject({ type: z.literal("read_copy_added"), repoId: RepoIdSchema, dir: RepoDirSchema });
/**
 * An ended item's read copy was kept: the agent changed it (`files` = changed files), or Tokama
 * could not look at it. Written once per repo and reason; it follows the item's end.
 */
export const KEPT_READ_REASONS = ["changed", "unreadable"] as const;
const ReadCopyKeptSchema = z.strictObject({ type: z.literal("read_copy_kept"), repoId: RepoIdSchema, reason: z.enum(KEPT_READ_REASONS), files: z.int().nonnegative().optional() });
/** A read copy that was kept (or left by Discard) is gone now: a later engine start removed it. */
const ReadCopyRemovedSchema = z.strictObject({ type: z.literal("read_copy_removed"), repoId: RepoIdSchema });
/** What an item that ended stopped or failed left in its worktree: commits ahead of the base commit, and files not committed. Follows the item's end. */
const WorktreeKeptSchema = z.strictObject({ type: z.literal("worktree_kept"), commits: z.int().nonnegative(), files: z.int().nonnegative() });
/**
 * The item's protected baseline, recorded once after setup passed at Start: SHA-256 over git's own
 * files (config entries, hooks, info files, HEAD) as they were before setup ran. Finish compares
 * the shared ones with it. `setup` says what setup wrote and changed on the way, when it did.
 * Recorded once per worktree; never replaced.
 */
const BaselineRecordedSchema = z.strictObject({ type: z.literal("baseline_recorded"), repoId: RepoIdSchema, protectedDigest: SHA256, setup: SetupWroteSchema.optional() });
/** The item enters a step: the next one, the same one again, or an earlier one (`back`). */
const StepStartedSchema = z.strictObject({ type: z.literal("step_started"), stepId: StepIdSchema });
/** `attempt` numbers every attempt of the step, counted or not, from 1. */
const AttemptStartedSchema = z.strictObject({ type: z.literal("attempt_started"), stepId: StepIdSchema, attempt, why: AttemptWhySchema.optional(), reply: AttemptReplySchema.optional() });
/**
 * A process of the attempt started: its agent or a check. The event's `at` is its start time and
 * `pid` the root of its tree. With the boot time, a restart tells the process from a later one
 * that reuses the pid.
 */
const ProcessStartedSchema = z.strictObject({
  type: z.literal("process_started"),
  stepId: StepIdSchema,
  attempt,
  role: z.enum(["agent", "check"]),
  pid: z.int().min(2),
  bootTime: EpochMsSchema,
  /** The process group the root leads, when the platform has groups. */
  pgid: z.int().min(2).optional(),
  /** For an agent: what it ran with, as its runtime said when the process started. */
  launch: AgentLaunchSchema.optional(),
});
const CheckResultSchema = z.strictObject({
  type: z.literal("check_result"),
  stepId: StepIdSchema,
  attempt,
  command: z.string().min(1).max(500),
  /** null when a signal ended the check. */
  exitCode: z.int().nullable(),
  passed: z.boolean(),
  outputFile: ItemFileSchema.optional(),
  /** How long it ran; absent in records written before durations were. */
  durationMs: z.int().min(0).optional(),
  /** The result is of the setup command that ran before the checks, not of a check. */
  setup: z.literal(true).optional(),
});
/**
 * Tokama stopped processes that a call left running: the agent's call, a setup command or a check.
 * `command` is given exactly for a setup or a check (the fold refuses the rest). The event's `at`
 * is when the sweep ended. A setup that ran at Start, before the first attempt, names attempt 1.
 */
const ProcessesStoppedSchema = z.strictObject({
  type: z.literal("processes_stopped"),
  stepId: StepIdSchema,
  attempt,
  during: StoppedDuringSchema,
  command: z.string().min(1).max(500).optional(),
  count: z.int().positive(),
  names: StoppedNamesSchema,
});
/**
 * The attempt's agent called a tool of an MCP server for the first time. Only the server's name, as
 * the AI CLI knows it: never its command, address or keys, and never what a call sent or got back.
 */
const ServerUsedSchema = z.strictObject({ type: z.literal("server_used"), stepId: StepIdSchema, attempt, server: z.string().min(1).max(MAX_SERVER_NAME) });
/**
 * The attempt's agent call left out MCP servers the repo's own files define, because the person did not start
 * them for the repo or they changed since. Names only. A second call of the attempt adds the names it left out.
 */
const RepoServersSkippedSchema = z.strictObject({ type: z.literal("repo_servers_skipped"), stepId: StepIdSchema, attempt, servers: z.array(SkippedRepoServerSchema).min(1).max(MAX_SKIPPED_SERVERS) });
/**
 * The attempt's agent call was given these connections, each with the AI service it sends them to
 * (absent for a local agent). Ids and a company word only: never a tool, an argument or a result.
 */
const ConnectionsGivenSchema = z.strictObject({ type: z.literal("connections_given"), stepId: StepIdSchema, attempt, connections: z.array(AttemptConnectionGivenSchema).min(1).max(MAX_ATTEMPT_CONNECTIONS) });
/** The attempt's agent call ended and called these connections this many times. A connection it never called is not listed. */
const ConnectionCallsSchema = z.strictObject({
  type: z.literal("connection_calls"),
  stepId: StepIdSchema,
  attempt,
  calls: z.array(z.strictObject({ connectionId: ConnectionIdSchema, calls: z.int().positive() })).min(1).max(MAX_ATTEMPT_CONNECTIONS),
});
const OpenedSchema = z.array(z.strictObject({ repoId: RepoIdSchema, files: z.int().nonnegative() })).max(1 + MAX_READ_REPOS);
const AttemptEndedSchema = z.strictObject({
  type: z.literal("attempt_ended"),
  stepId: StepIdSchema,
  attempt,
  result: AttemptResultSchema,
  /** Present when result is `run_failed`. */
  failure: RunFailureSchema.optional(),
  /** What a `crash` was, when the runtime knew; only with failure `crash`. */
  problem: AgentCallProblemSchema.optional(),
  detail: z.string().min(1).max(500).optional(),
  /** On a passed `checks pass` attempt: the tree the checks ran on, the one the item commits. */
  tree: GIT_ID.optional(),
  /** On an attempt of a step that edits: the staged tree when its agent finished, and what it changed against the attempt before (the first: the base commit). Absent when staging or the diff could not be read. */
  endTree: GIT_ID.optional(),
  delta: AttemptDeltaSchema.optional(),
  /** The CLI's session id of the attempt's call, when the CLI reported one: a reply to a question resumes it. */
  sessionId: z.string().min(1).max(200).optional(),
  /** Set when a reply attempt could not resume the session and ran in a new one: it replaces the `reply` of the attempt's start. */
  reply: AttemptReplySchema.optional(),
  /** Whether the attempt's transcript file exists, and its size; absent in records written before they were. */
  transcriptSaved: z.boolean().optional(),
  transcriptBytes: z.int().nonnegative().optional(),
  /** What the step's agent said about its work; absent when the attempt had no agent reply to read and in records written before it existed. */
  said: SaidSchema.optional(),
  /** On an item that reads several repos: how many different files the agent opened in each (its Read, Grep and Glob calls). */
  opened: OpenedSchema.optional(),
  /** A line of the agent's output was too long to read and was skipped; set when it happened at least once in the attempt's call. */
  outputCut: z.literal(true).optional(),
  /** Names, never values, of the extra environment variables the attempt's agent call got; absent when none. */
  passedEnv: PassedEnvSchema.optional(),
  /** On a step that may not edit: how many files its commands wrote that Tokama put back as they were. */
  discarded: z.int().positive().optional(),
  /** On an item that reads several repos: the branches and tags that changed in a repo it only reads during the attempt. */
  readRefs: ReadRefsSchema.optional(),
  /** What the attempt ran, counted from its log lines; absent when no lines were kept. */
  ran: RanSchema.optional(),
});
const StepEndedSchema = z.strictObject({ type: z.literal("step_ended"), stepId: StepIdSchema, result: StepResultSchema });
/**
 * An item that finished with its findings runs its last step again: the engineer asked a
 * follow-up. The item is not ended any more and the step is running; the follow-up and the
 * attempt that answers it follow in the same write. Only for a done item.
 */
const ItemReopenedSchema = z.strictObject({ type: z.literal("item_reopened"), stepId: StepIdSchema });
/** The event's `at` is when the engine asked. */
const DecisionOpenedSchema = z.strictObject({
  type: z.literal("decision_opened"),
  decisionId: DecisionIdSchema,
  kind: DecisionKindSchema,
  stepId: StepIdSchema.optional(),
  choices: z.array(DecisionChoiceSchema).min(1).max(5),
  detail: z.string().min(1).max(500).optional(),
  /**
   * For a question about a whole tree (it changed after the checks, or was not reviewed), or a
   * step you approve: that tree.
   */
  tree: GIT_ID.optional(),
  /** For a step you approve: what the tree changes against the base commit. Older logs have only the file count. */
  change: ChangeSummarySchema.optional(),
  /** For a step you approve that said no change is needed: the answer the question proposes. Absent in older logs. */
  proposes: z.literal("no_change").optional(),
  /** For a setup command that did not pass: how it ended, for the card. */
  setupFailed: SetupFailedSchema.optional(),
  /** For an agent's question: the question, the suggested answers, whether the reply resumes the session, and how many questions the step has asked. */
  asks: AskedSchema.extend({ session: z.enum(["same", "new"]), round: z.int().positive() }).optional(),
  /** For "Done with these findings?": whether a follow-up continues the session. */
  session: z.enum(["same", "new"]).optional(),
});
/** The id of the approval key whose signature the engine checked before it took the command: the first 16 hex characters of the SHA-256 of the public key. */
const ApproverIdSchema = z.string().regex(/^[0-9a-f]{16}$/);
const DecisionResolvedSchema = z.strictObject({
  type: z.literal("decision_resolved"),
  decisionId: DecisionIdSchema,
  choice: z.string().min(1).max(64),
  /** The engineer's words with the answer: what to change, for Request changes. */
  note: z.string().min(1).max(MAX_NOTE_CHARS).optional(),
  /** Who signed the answer; absent in older logs. */
  approver: ApproverIdSchema.optional(),
});
/** A commit Tokama made on an item branch. */
const ItemCommitSchema = z.strictObject({ repoId: RepoIdSchema, commit: GIT_ID });
const ItemEndedSchema = z.strictObject({
  type: z.literal("item_ended"),
  outcome: ItemOutcomeSchema,
  detail: z.string().min(1).max(500).optional(),
  /** The commits the item made, as Tokama recorded them. */
  commits: z.array(ItemCommitSchema).max(20).optional(),
  /** What the commits changed against the base commit, and the tree they hold; absent in older logs and when nothing was committed. */
  change: ChangeSummarySchema.optional(),
  tree: GIT_ID.optional(),
});
/**
 * What one agent call of an attempt used. Written when the call ends, also after a stop: it may
 * follow the attempt's end and the item's end.
 */
const UsageRecordedSchema = z.strictObject({ type: z.literal("usage_recorded"), usage: AgentCallUsageSchema });
/**
 * Finish actions on a done item, each one a change outside the worktree that the engineer starts.
 * `finish_started` comes first; exactly one of the result events ends it.
 */
const FinishStartedSchema = z.strictObject({ type: z.literal("finish_started"), action: FinishActionSchema, approver: ApproverIdSchema.optional() });
/** The item's commit is in the base branch of the engineer's checkout. */
const MergedSchema = z.strictObject({
  type: z.literal("merged"),
  repoId: RepoIdSchema,
  baseBranch: z.string().min(1).max(200),
  /** The base branch's commit after the merge: the item's commit, or the merge commit. */
  commit: GIT_ID,
  /** Whether the worktree and branch were removed; a worktree with changes is kept. */
  worktreeRemoved: z.boolean(),
  detail: z.string().min(1).max(500).optional(),
});
/** Open PR's push succeeded: the item's branch is on the remote, whatever the pull request step does next. */
const BranchPushedSchema = z.strictObject({ type: z.literal("branch_pushed"), repoId: RepoIdSchema });
const PrOpenedSchema = z.strictObject({ type: z.literal("pr_opened"), repoId: RepoIdSchema, url: PullRequestUrlSchema });
/** The code host says the item's pull request is now closed or merged, or open again; written only when the state differs from the last one recorded. */
const PrStateChangedSchema = z.strictObject({ type: z.literal("pr_state_changed"), state: PullRequestStateSchema });
/** The worktree and the branch are gone; for an item with a scratch folder, that folder is gone (no repo). */
const DiscardedSchema = z.strictObject({
  type: z.literal("discarded"),
  repoId: RepoIdSchema.optional(),
  /** How many read copies Discard removed. */
  readCopiesRemoved: z.int().nonnegative(),
  /** The repos whose read copy is still there, because the repo is not set up or the removal failed. */
  readCopiesLeft: z.array(RepoIdSchema).min(1).max(20).optional(),
});
/** The action did not run to its end, or was refused; the detail says why in plain words. */
const FinishFailedSchema = z.strictObject({
  type: z.literal("finish_failed"),
  action: FinishActionSchema,
  detail: z.string().min(1).max(500),
  reason: FinishRefusalSchema.optional(),
  /** With `steering_changed`: what changed, and the digest of the shared git entries seen then. */
  changes: z.array(GitChangeSchema).max(30).optional(),
  gitDigest: SHA256.optional(),
});
/**
 * The engineer said they made the git config or hooks changes a Finish action was refused for:
 * the item's baseline becomes this one (kept beside the log under its digest).
 */
const GitChangesAcceptedSchema = z.strictObject({ type: z.literal("git_changes_accepted"), repoId: RepoIdSchema, protectedDigest: SHA256 });
/** Deletes the item. The log keeps its history; nothing may follow a tombstone. */
const TombstoneSchema = z.strictObject({ type: z.literal("tombstone"), reason: z.string().min(1).max(200).optional() });

/** An event as a writer gives it; the store adds the envelope. */
export const ItemEventBodySchema = z.discriminatedUnion("type", [
  ItemCreatedSchema,
  WorktreeAddedSchema,
  ReadCopyAddedSchema,
  ReadCopyKeptSchema,
  ReadCopyRemovedSchema,
  WorktreeKeptSchema,
  BaselineRecordedSchema,
  StepStartedSchema,
  AttemptStartedSchema,
  ProcessStartedSchema,
  CheckResultSchema,
  ProcessesStoppedSchema,
  ServerUsedSchema,
  RepoServersSkippedSchema,
  ConnectionsGivenSchema,
  ConnectionCallsSchema,
  AttemptEndedSchema,
  StepEndedSchema,
  ItemReopenedSchema,
  DecisionOpenedSchema,
  DecisionResolvedSchema,
  ItemEndedSchema,
  UsageRecordedSchema,
  FinishStartedSchema,
  MergedSchema,
  BranchPushedSchema,
  PrOpenedSchema,
  PrStateChangedSchema,
  DiscardedSchema,
  FinishFailedSchema,
  GitChangesAcceptedSchema,
  TombstoneSchema,
]);

const envelope = {
  schemaVersion: z.literal(ITEM_EVENT_SCHEMA_VERSION),
  itemId: ItemIdSchema,
  /** Position in the item's log, from 0, with no gaps. */
  seq: z.int().nonnegative(),
  hostId: HostIdSchema,
  at: EpochMsSchema,
};

/** One line of `items/<id>/events.jsonl`. */
export const ItemEventSchema = z.discriminatedUnion("type", [
  ItemCreatedSchema.extend(envelope),
  WorktreeAddedSchema.extend(envelope),
  ReadCopyAddedSchema.extend(envelope),
  ReadCopyKeptSchema.extend(envelope),
  ReadCopyRemovedSchema.extend(envelope),
  WorktreeKeptSchema.extend(envelope),
  BaselineRecordedSchema.extend(envelope),
  StepStartedSchema.extend(envelope),
  AttemptStartedSchema.extend(envelope),
  ProcessStartedSchema.extend(envelope),
  CheckResultSchema.extend(envelope),
  ProcessesStoppedSchema.extend(envelope),
  ServerUsedSchema.extend(envelope),
  RepoServersSkippedSchema.extend(envelope),
  ConnectionsGivenSchema.extend(envelope),
  ConnectionCallsSchema.extend(envelope),
  AttemptEndedSchema.extend(envelope),
  StepEndedSchema.extend(envelope),
  ItemReopenedSchema.extend(envelope),
  DecisionOpenedSchema.extend(envelope),
  DecisionResolvedSchema.extend(envelope),
  ItemEndedSchema.extend(envelope),
  UsageRecordedSchema.extend(envelope),
  FinishStartedSchema.extend(envelope),
  MergedSchema.extend(envelope),
  BranchPushedSchema.extend(envelope),
  PrOpenedSchema.extend(envelope),
  PrStateChangedSchema.extend(envelope),
  DiscardedSchema.extend(envelope),
  FinishFailedSchema.extend(envelope),
  GitChangesAcceptedSchema.extend(envelope),
  TombstoneSchema.extend(envelope),
]);

const ProcessRecordSchema = z.strictObject({
  role: z.enum(["agent", "check"]),
  pid: z.int().min(2),
  startedAt: EpochMsSchema,
  bootTime: EpochMsSchema,
  pgid: z.int().min(2).optional(),
  /** The host that started it; only that host may signal it. */
  hostId: HostIdSchema,
});

const CheckRecordSchema = z.strictObject({
  command: z.string().min(1).max(500),
  exitCode: z.int().nullable(),
  passed: z.boolean(),
  outputFile: ItemFileSchema.optional(),
  durationMs: z.int().min(0).optional(),
  at: EpochMsSchema,
});

export const AttemptRecordSchema = z.strictObject({
  attempt,
  startedAt: EpochMsSchema,
  /** Absent while the attempt runs. */
  endedAt: EpochMsSchema.optional(),
  result: AttemptResultSchema.optional(),
  failure: RunFailureSchema.optional(),
  problem: AgentCallProblemSchema.optional(),
  detail: z.string().optional(),
  tree: GIT_ID.optional(),
  why: AttemptWhySchema.optional(),
  reply: AttemptReplySchema.optional(),
  sessionId: z.string().optional(),
  endTree: GIT_ID.optional(),
  delta: AttemptDeltaSchema.optional(),
  transcriptSaved: z.boolean().optional(),
  transcriptBytes: z.int().nonnegative().optional(),
  said: SaidSchema.optional(),
  opened: OpenedSchema.optional(),
  outputCut: z.literal(true).optional(),
  passedEnv: PassedEnvSchema.optional(),
  /** What the agent ran with, from its latest process start. */
  launch: AgentLaunchSchema.optional(),
  discarded: z.int().positive().optional(),
  readRefs: ReadRefsSchema.optional(),
  ran: RanSchema.optional(),
  /** The MCP servers the agent called, by name, in the order of their first call; absent when none. */
  servers: z.array(z.string().min(1).max(MAX_SERVER_NAME)).max(MAX_USED_SERVERS).optional(),
  /** The MCP servers of the repo's own files that the agent's call left out, by name with the reason; absent when none. */
  repoServersSkipped: z.array(SkippedRepoServerSchema).max(MAX_SKIPPED_SERVERS).optional(),
  /** The connections the agent was given, with where their results go and the number of tool calls; absent when none. */
  connections: z.array(AttemptConnectionSchema).max(MAX_ATTEMPT_CONNECTIONS).optional(),
  processes: z.array(ProcessRecordSchema),
  checks: z.array(CheckRecordSchema),
  /** The latest setup run before the checks; kept apart so counts, risk and repeats read only real checks. */
  setup: CheckRecordSchema.optional(),
  /** The processes Tokama stopped that this attempt's calls left running, in the order it stopped them; absent when none. */
  stopped: z.array(StoppedSchema).optional(),
});

export const StoredStepSchema = z.strictObject({
  id: StepIdSchema,
  state: StepStateSchema,
  attempts: z.array(AttemptRecordSchema),
  /**
   * How many of `attempts` came before the step's current round. A round starts each time the
   * step is entered again after a step sent the work back; absent in the first round.
   */
  roundStart: z.int().positive().optional(),
  /** How often the step sent the work back to an earlier step (or to itself); absent before the first time. */
  sentBack: z.int().positive().optional(),
  /** What the setup at Start stopped, before the step's first attempt exists; the attempt takes it when it starts. */
  stoppedAtStart: z.array(StoppedSchema).optional(),
});

export const StoredDecisionSchema = z.strictObject({
  id: DecisionIdSchema,
  kind: DecisionKindSchema,
  stepId: StepIdSchema.optional(),
  askedAt: EpochMsSchema,
  choices: z.array(DecisionChoiceSchema),
  detail: z.string().optional(),
  tree: GIT_ID.optional(),
  change: ChangeSummarySchema.optional(),
  proposes: z.literal("no_change").optional(),
  setupFailed: SetupFailedSchema.optional(),
  asks: AskedSchema.extend({ session: z.enum(["same", "new"]), round: z.int().positive() }).optional(),
  session: z.enum(["same", "new"]).optional(),
  resolved: z.strictObject({ choice: z.string(), note: z.string().optional(), at: EpochMsSchema }).optional(),
});

/** An item as its event log describes it. Derived, never edited: fold the log to get it. */
export const StoredFinishSchema = z.strictObject({
  /** The action running now. */
  running: FinishActionSchema.optional(),
  merged: z.strictObject({ baseBranch: z.string(), commit: GIT_ID, at: EpochMsSchema }).optional(),
  pullRequest: z.strictObject({ url: PullRequestUrlSchema, state: PullRequestStateSchema, at: EpochMsSchema }).optional(),
  /** The branch went to the remote (the last time), with or without a pull request after it. */
  pushed: z.strictObject({ at: EpochMsSchema }).optional(),
  /** The worktree and branch are gone: discarded, or removed after a merge. */
  worktreeRemoved: z.boolean(),
  /** What the last Discard did with the read copies: how many it removed, and the repos whose copy is still there. */
  readCopiesRemoved: z.int().nonnegative().optional(),
  readCopiesLeft: z.array(RepoIdSchema).min(1).max(20).optional(),
  /** The last action that did not succeed, until the next one starts. */
  failed: z
    .strictObject({
      action: FinishActionSchema,
      detail: z.string(),
      reason: FinishRefusalSchema.optional(),
      changes: z.array(GitChangeSchema).optional(),
      gitDigest: SHA256.optional(),
      at: EpochMsSchema,
    })
    .optional(),
  /** When the last action ended. */
  at: EpochMsSchema.optional(),
  /** A note on the last result, e.g. why a merged item's worktree was kept. */
  detail: z.string().optional(),
});

export const StoredItemSchema = z.strictObject({
  schemaVersion: z.literal(STORED_ITEM_SCHEMA_VERSION),
  id: ItemIdSchema,
  /** The host that created the item and owns its log. */
  hostId: HostIdSchema,
  workflowRef: WorkflowRefSchema,
  workflow: WorkflowSnapshotSchema,
  workflowVersion: WORKFLOW_VERSION.optional(),
  title: z.string(),
  text: z.string(),
  /** The values given for the workflow's inputs, by input id; absent when none was given. */
  inputs: InputValuesSchema.optional(),
  repoIds: z.array(RepoIdSchema),
  worktrees: z.array(
    z.strictObject({
      repoId: RepoIdSchema,
      branch: z.string(),
      dir: RepoDirSchema,
      baseCommit: GIT_ID.optional(),
      baseBranch: z.string().optional(),
      pushUrl: PushUrlSchema.optional(),
      protectedDigest: SHA256.optional(),
    }),
  ),
  /** The repos the item reads besides its own, with the commit fixed at Start; absent for an item of one repo. */
  reads: z.array(ReadRefSchema).optional(),
  /** Started with "Commit by itself when the checks pass" on. */
  commitByItself: z.literal(true).optional(),
  /** The item works in a scratch folder of its own, with no repo and no worktree; absent for an item that works in a worktree. */
  workFolder: z.literal("scratch").optional(),
  /** The read-only copies made so far, by repo; the folder is relative to the item's own repo. */
  readCopies: z.array(z.strictObject({ repoId: RepoIdSchema, dir: RepoDirSchema })).optional(),
  /** The read copies an ended item keeps, by repo, with why; Discard clears the ones it removes. */
  keptReads: z.array(z.strictObject({ repoId: RepoIdSchema, reason: z.enum(KEPT_READ_REASONS), files: z.int().nonnegative().optional() })).optional(),
  /** What an item that ended stopped or failed left in its worktree; cleared by Discard. */
  keptWorktree: z.strictObject({ commits: z.int().nonnegative(), files: z.int().nonnegative() }).optional(),
  state: ItemStateSchema,
  /** The step the item is in; absent before the first step and between steps. */
  currentStepId: StepIdSchema.optional(),
  steps: z.array(StoredStepSchema),
  decisions: z.array(StoredDecisionSchema),
  outcome: z
    .strictObject({ kind: ItemOutcomeSchema, detail: z.string().optional(), commits: z.array(ItemCommitSchema).optional(), change: ChangeSummarySchema.optional(), tree: GIT_ID.optional(), at: EpochMsSchema })
    .optional(),
  deleted: z.boolean(),
  /** What each agent call used, in log order; absent before the first call ends. */
  calls: z.array(AgentCallUsageSchema).optional(),
  /** What the repo's setup command wrote and changed at Start; absent when it did neither. */
  setupWrote: SetupWroteSchema.optional(),
  /** The finish actions on a done item; absent until the first one starts. */
  finish: StoredFinishSchema.optional(),
  createdAt: EpochMsSchema,
  updatedAt: EpochMsSchema,
  /** The seq of the last event folded in. */
  lastSeq: z.int().nonnegative(),
});

export type ReadRef = z.output<typeof ReadRefSchema>;
export type DecisionChoice = z.output<typeof DecisionChoiceSchema>;
export type WorkflowSnapshot = z.output<typeof WorkflowSnapshotSchema>;
export type ItemEventBody = z.output<typeof ItemEventBodySchema>;
export type ItemEvent = z.output<typeof ItemEventSchema>;
export type ItemEventType = ItemEventBody["type"];
export type AttemptRecord = z.output<typeof AttemptRecordSchema>;
export type StoredStep = z.output<typeof StoredStepSchema>;
export type StoredDecision = z.output<typeof StoredDecisionSchema>;
export type StoredItem = z.output<typeof StoredItemSchema>;
export type StoredFinish = z.output<typeof StoredFinishSchema>;

/**
 * The headline the worker wrote about the change: of the last passed step that changed files (a
 * plan, a read-only summary or a reviewer's verdict changes none), from its last attempt that is not
 * a follow-up answer. A reply with no headline block has none, and no earlier step stands in for it.
 * Undefined then; the commit and the pull request carry the item's title.
 */
export function workHeadline(item: { readonly steps: readonly Pick<StoredStep, "state" | "attempts">[] }): string | undefined {
  const edited = item.steps.findLast((step) => step.state === "passed" && step.attempts.some((attempt) => (attempt.delta?.files ?? 0) > 0));
  if (edited === undefined) return undefined;
  const said = edited.attempts.findLast((attempt) => attempt.reply?.followUp !== true && attempt.said !== undefined)?.said;
  return said !== undefined && said.review === undefined && said.source === "headline" ? said.headline : undefined;
}
