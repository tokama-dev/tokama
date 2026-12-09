// The run loop: drives an item through its workflow, one step and one attempt at a time, and
// writes every state change to the item's log before it acts on it.
//
// The log is the state. Each step of the loop reads the folded item and returns what to do next;
// a decision stops the loop until the engineer answers it, and the answer starts it again from the
// log. After a restart, recovery turns a step that was running into a run_failure decision; items
// that were starting or finishing pick up where they were.
//
// Protection (protect.ts): the shared git config and hooks are hashed once, before setup runs at
// Start, for the Finish check; what setup changes in them is said on the item and listed at Finish.
// The files setup writes at Start are kept out of the item's tree while they stay as setup left them. During the item only two things stop it, checked after every agent
// call, setup and check run, at each attempt start and before the commit: the worktree's `.git`
// file no longer points to this repo, or the item branch moved off its base commit. Every tree
// Tokama stages is compared with the base commit and the protected paths it changes are listed in
// the item's files; nothing asks. One tree flows through: the checks pass on it, the reviewer sees
// its diff, Finish commits it. For `checks pass`: remove ignored files, run setup again, stage,
// record, then check.
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, posix } from "node:path";
import type { Clock } from "../../kernel/clock/index.js";
import { appendTextSync, isThere, readTextFile, readTextHead, readTextTail, replaceTextSync } from "../../kernel/fs-safe/index.js";
import { IDENTITY_FIX, IDENTITY_UNKNOWN, isIdentityMessage, type DiffEntry, type ForgedObject, type Git, type GitView, type TreeChange } from "../../kernel/git/index.js";
import type { AgentRuntime, ToolLimits } from "../../kernel/ports/index.js";
import type { ProcessRunner } from "../../kernel/process/index.js";
import type { ProcessTable } from "../../kernel/process/leftover.js";
import { parseJsonLine } from "../../kernel/json-line/index.js";
import { err, ok, type Result } from "../../kernel/result/index.js";
import {
  CallIdSchema,
  checkStartInputs,
  checksBeforeCommitStep,
  connectionDerivedSteps,
  checksBefore,
  finishCommits,
  DecisionIdSchema,
  DIFF_LIMITS,
  MAX_NOTE_CHARS,
  MAX_STEP_OUTPUT_BYTES,
  newId,
  newerWorkflowRecordMessage,
  REPLY_ID,
  type DecisionId,
  replyAttemptOf,
  followUpWorkflowOk,
  REQUEST_CHANGES_ID,
  type NoteAnswer,
  parseWorkflowRecord,
  type AttemptChecksResult,
  type AttemptDelta,
  type AttemptFile,
  type Asked,
  type AttemptReply,
  type AttemptWhy,
  type AttemptLinesResult,
  type AttemptLogResult,
  MAX_LINES_PAGE,
  type AttemptRecord,
  type ChangeSummary,
  type CommandErrorCode,
  type AgentCallProblem,
  type Decision,
  type DecisionChoice,
  type DecisionKind,
  type FinishAction,
  type FlagKind,
  type GitChange,
  type InputValues,
  type ItemActivity,
  type ItemEventBody,
  type ItemChange,
  type ItemDiff,
  type ItemId,
  type ItemOutcome,
  MAX_USED_SERVERS,
  type ReadRef,
  type RepoId,
  type Said,
  type StepOutputResult,
  type StepId,
  type StoredDecision,
  type StoredItem,
  type StoredStep,
  type WorkflowRecord,
  type WorkflowStepDef,
  type RunFailure,
  type SetupFailed,
  type SetupWrote,
  terminalText,
  type TreeDiff,
  workHeadline,
} from "../../kernel/schemas/index.js";
import { cutText, scrubPaths, scrubTokens } from "../../kernel/text/index.js";
import type { Agent, RemovedRepo, Repo } from "../config/index.js";
import { type ActivityState, callUsage, agentCliGuardDefaults, type GuardedCallResult, labelText, redactPaths, runGuardedCall, type LoopGuardSettings } from "../execution/index.js";
import { approvedPlanFiles, filterByFlag, protectedSet, readChange, readFlagText, sharedGitHashes, sharedGitSettings, summarizeChange } from "../integrity/index.js";
import { countedAttempts, countsAsRun, openAttempt, openDecisions, recoverItems, RUN_FAILURE_CHOICES, type ItemStore, type RecoveredItem } from "../items/index.js";
import { buildPrompt, CHECK_OUTPUT_MAX_BYTES, itemTextSent, runsInCloud, scrubPromptText, type StepResults } from "../prompting/index.js";
import { builtinWorkflowVersion, mayRunWithoutRepo, offersCommitByItself, withCommitByItself, withoutRepoContent } from "../workflows/index.js";
import { checkRunOptions, checksPass, runCommand, SETUP_LIMIT_MINUTES, type CheckResult } from "../verification/index.js";
import {
  changedFileCount,
  checkReadCopy,
  commitItem,
  createReadCopy,
  createScratchFolder,
  createWorktree,
  discardWorktree,
  restoreWorktree,
  scratchPath,
  findItemWorktree,
  itemBranch,
  originPushUrl,
  pointsHome,
  readCopyPath,
  restoreReadCopy,
  resetWorktreeIndex,
  removeItemFolder,
  removeReadCopy,
  buildDiff,
  stageItem,
  SUBMODULE_CHANGED_MARK,
  treeDiff,
  worktreePath,
  worktreeSnapshot,
  type CommitError,
  type ItemWorktree,
  type ReadCopy,
  type SetupFile,
} from "../worktrees/index.js";
import { countOpened, MAX_OPENED_LINES, OPENED_FILE, openedEntry, readFolders } from "./reads.js";
import { attemptChecks, attemptLog, toolLine } from "./attempt-files.js";
import { createAgentLines, createLineLog, type LineLog, linesForEvent, readLines } from "./attempt-lines.js";
import { minutes } from "./explain.js";
import { createFinisher, describeGitChanges, GIT_SETTINGS_FILE, scrubGitChanges, type GitSettings } from "./finish.js";
import { branchRef, createRefLedger, movedRefsText, type RefWatch } from "./moved-refs.js";
import { attemptLimit, budgetAllowedMs, budgetUsedMs, CONTINUE_ID, ONE_MORE_ID, ONE_MORE_ROUND_ID, roundTripLimit, sameFailureTwice } from "./counters.js";
import { readSetupFiles, SETUP_FILES_FILE } from "./setup-files.js";
import { readSubmoduleFolders, SUBMODULE_FOLDERS_FILE, submoduleFoldersText } from "./submodule-folders.js";
import { describeFindings, digestOf, protectedInTree, sharedEntries, steeringChanges, steeringEntries, type SteeringEntry } from "./protect.js";
import { ASK_RULE, BUILDER_POINTS_RULE, EVIDENCE_MARKS_RULE, FINDINGS_RULE, FLAGS_RULE, HEADLINE_RULE, MUST_RULE, NO_CHANGE_RULE, NOTES_RULE, noteLinesFor, PLAN_NOTES_RULE, PLAN_RULE, REVIEWER_HEADLINE_RULE, REVIEWER_NOTES_RULE, WHOLE_RULE, type BlockKind, type ReadContext, findingsCoverage, planCoverage, saidOf, unmarkedEvidence } from "./headline.js";
import { builderPointsBlock } from "./builder-points.js";
import { APPROVE_ID, approvesWithNote, noteRecords, notesBlock, stepGetsNotes } from "./notes.js";
import { placeNotes } from "./note-place.js";
import { deltaOf } from "./attempt-delta.js";
import { askLineOf, parseHeadline, parseHeadlineOfTail, withoutHeadlineBlock, type ParsedHeadline } from "./summary.js";
import { parseVerdict, VERDICT_RULE } from "./verdict.js";

/** An agent call that ended, as the run loop saw it. */
export interface AgentCallFact {
  readonly itemId: ItemId;
  /** The item's own copy of the workflow. */
  readonly workflow: WorkflowRecord;
  /** The built-in workflow's version the item started with; absent for other workflows and for items logged before it was recorded. */
  readonly workflowVersion?: string | undefined;
  readonly stepId: StepId;
  /** Numbers every attempt of the step, from 1. */
  readonly attempt: number;
  readonly agent: Agent;
  readonly call: GuardedCallResult;
  /** Who stopped a call whose signal fired: the engineer (`user`) or the engine shutting down. Absent when nobody did. */
  readonly abortedBy?: "user" | "engine_restart";
}

export interface RunLoopDeps {
  readonly store: ItemStore;
  readonly git: Git;
  /** Runs setup and check commands. */
  readonly runner: ProcessRunner;
  readonly clock: Clock;
  /** The boot time for process records, and the leftover kills of restart recovery. */
  readonly processes: ProcessTable;
  readonly repo: (id: RepoId) => Repo | undefined;
  /** A repo removed from Tokama, as it was then: Discard still removes its items' worktrees. */
  readonly removedRepo?: (id: RepoId) => RemovedRepo | undefined;
  /**
   * Where the work folders of items with no repo are made: the Tokama home folder with `-scratch`
   * added, beside it, because agents may not read or edit inside the home folder. Absent: an item
   * with no repo cannot start.
   */
  readonly scratchRoot?: string;
  /**
   * The agent a step of the workflow names, for that repo (none for an item with no repo);
   * `problem` when its id is claimed by a file that cannot be used. The workflow says where it
   * comes from, so a built-in workflow never gets a repo's own agent of the same id.
   */
  readonly agent: (repo: Repo | undefined, id: Agent["id"], workflow: WorkflowRecord) => Agent | { readonly problem: string } | undefined;
  readonly runtime: (agent: Agent) => AgentRuntime | undefined;
  /** Loop guards of every agent call; its timeout is also the call's. Default: `agentCliGuardDefaults`. */
  readonly guard?: LoopGuardSettings;
  /** Per setup or check command. Default: 20 minutes. */
  readonly commandTimeoutMs?: number;
  /** Refuse every cloud agent. */
  readonly localOnly?: boolean;
  /** A repo whose code stays on this machine: a cloud agent never reads it, also as a repo an item only reads. Default: none does. */
  readonly repoLocalOnly?: (id: RepoId) => boolean;
  /** Time between SIGTERM and SIGKILL for a leftover tree at start. */
  readonly recoveryGraceMs?: number;
  /** Problems that do not stop an item, such as usage that could not be recorded. */
  readonly log?: (message: string) => void;
  /** argv that starts gh for Open PR. Default: `["gh"]`. */
  readonly ghCommand?: readonly [string, ...string[]];
  /** The SSH agent socket, for a push to an SSH remote only; agents and checks never get it. */
  readonly sshAuthSock?: string;
  /**
   * What a running item does now, for live display: after each event of its agent and as each
   * setup or check command starts; `undefined` once the agent call or the checks ended. In memory
   * only: none of it goes to the item's log.
   */
  readonly onActivity?: (itemId: ItemId, activity: ItemActivity | undefined) => void;
  /** Told after each log line an attempt saved, with the line's `seq`: for the engine to tell clients that the attempt's log grew. */
  readonly onLines?: (itemId: ItemId, stepIndex: number, attempt: number, last: number) => void;
  /**
   * Told once about each agent call that ended, a stopped one too, right after its usage is
   * recorded. Never called for a step that failed before its agent started. A throw is logged.
   */
  readonly onAgentCall?: (fact: AgentCallFact) => void;
}

export interface StartItemInput {
  readonly workflow: WorkflowRecord;
  /** The item's repo. Absent: the item has no repo and works in a scratch folder of its own (a workflow that can run with no repo only). */
  readonly repoId?: RepoId;
  readonly text: string;
  /** The values for the workflow's inputs, by input id, as the client sent them; checked against the workflow's inputs before the item is made. */
  readonly inputs?: Readonly<Record<string, string>>;
  /** Default: the first line of the text. */
  readonly title?: string;
  /** The repos the item reads besides its own, each with the commit of its base branch fixed now. Only for a workflow that reads. */
  readonly reads?: readonly ReadRef[];
  /** Commit when the checks pass, without asking. Only for a workflow that offers it; the item keeps the copy that waits for checks. */
  readonly commitByItself?: boolean;
}

/** A step's output as the loop reads it: the reply's head, and the end of a cut one. */
export type StepOutput = StepOutputResult & {
  /** The last whole lines of an output cut at the cap, for reading its verdict; absent when it was not cut. */
  readonly tail?: string;
};

export interface CommandError {
  readonly code: CommandErrorCode;
  readonly message: string;
}

/** The engine commands an item takes. Each waits until restart recovery is done. */
export interface RunLoop {
  /** Settles once restart recovery is done and the items it left are picked up again. */
  readonly ready: Promise<readonly RecoveredItem[]>;
  startItem(input: StartItemInput): Promise<Result<ItemId, CommandError>>;
  /** `note` goes only with Request changes: the words the step's next attempt gets. `approver`: the id of the key that signed the answer, for the record. */
  resolveDecision(itemId: ItemId, decisionId: string, choice: string, note?: string, approver?: string): Promise<Result<null, CommandError>>;
  /**
   * A follow-up question about the findings of an item that finished by itself (Ask, Review code):
   * the item runs its last step again, as a reply, and finishes again with the question and the
   * answer added to its findings. It never waits on Needs you, and uses no attempt.
   */
  askFollowUp(itemId: ItemId, question: string, approver?: string): Promise<Result<null, CommandError>>;
  /** The change an open decision about a step you approve shows: the base commit to the tree it would commit. With `flag`: only the files that flag counts. */
  decisionDiff(itemId: ItemId, decisionId: string, flag?: FlagKind): Promise<Result<ItemDiff, CommandError>>;
  /**
   * What an ended item changed: the commit it was merged as against the base branch before it, or
   * its worktree as it is now (uncommitted changes included) against its base commit. With `flag`: only the files that flag counts.
   */
  itemDiff(itemId: ItemId, flag?: FlagKind): Promise<Result<ItemChange, CommandError>>;
  /** The final message of the agent of a step's attempt (by index, as the item record lists steps); default the latest attempt. */
  stepOutput(itemId: ItemId, stepIndex: number, attempt?: number): Promise<Result<StepOutput, CommandError>>;
  /** Each check of a step's attempt with the end of its saved output; while it runs, the planned ones too. */
  attemptChecks(itemId: ItemId, stepIndex: number, attempt: number): Promise<Result<AttemptChecksResult, CommandError>>;
  /** The end of a step attempt's transcript and the agent's final message. */
  attemptLog(itemId: ItemId, stepIndex: number, attempt: number): Promise<Result<AttemptLogResult, CommandError>>;
  /** The log lines of a step's attempt with a `seq` above `after` (default 0): the newest `limit` of them, oldest first. */
  attemptLines(itemId: ItemId, stepIndex: number, attempt: number, after?: number, limit?: number): Promise<Result<AttemptLinesResult, CommandError>>;
  /** The full path of a saved file of a step's attempt, when it exists: for the desktop's Open the file only. */
  attemptFile(itemId: ItemId, stepIndex: number, attempt: number, file: AttemptFile): Promise<Result<{ path: string }, CommandError>>;
  /** The full path of a read copy kept for an ended item, for the desktop's Open the folder only. */
  readCopyPath(itemId: ItemId, repoId: RepoId): Promise<Result<{ path: string }, CommandError>>;
  /**
   * The folder that holds the files of an item's change, for the desktop's Open in your editor
   * only: the repo's own checkout once the item is merged, else the item's worktree while it is on disk.
   */
  itemTreePath(itemId: ItemId): Promise<Result<{ path: string; where: "worktree" | "checkout" }, CommandError>>;
  /** Kills the running agent or check, keeps the worktree, and ends the item as stopped. */
  stopItem(itemId: ItemId): Promise<Result<null, CommandError>>;
  /**
   * A finish action on a done item (merge, open a pull request, discard), on the engineer's
   * command. Replies once the start is recorded; the result comes as item events. `approver`: the
   * id of the key that signed the command, for the record.
   */
  finishItem(itemId: ItemId, action: FinishAction, approver?: string): Promise<Result<null, CommandError>>;
  /** After a Finish action was refused for changed git config or hooks: the engineer made them. */
  acceptGitChanges(itemId: ItemId): Promise<Result<null, CommandError>>;
  /** Reads the state of the item's pull request from the code host and records a change; silent when gh cannot answer. */
  refreshPullRequest(itemId: ItemId): Promise<Result<null, CommandError>>;
  /** Settles when the item's loop waits for the engineer or has ended, and its finish action has ended. */
  settled(itemId: ItemId): Promise<void>;
  /**
   * For engine shutdown, before it drains other work: aborts restart recovery and refuses the
   * commands (a start included). Runs that are going keep going, and the read-only queries keep
   * answering, until close(). Safe to call twice.
   */
  stopStarting(): void;
  /**
   * For engine shutdown: stops every running agent and check and waits for the loops, recording
   * nothing more than a stopped call's usage, so the next start's recovery asks Retry step / Stop.
   * Commands are refused after.
   */
  close(): Promise<void>;
}

const choice = (id: string, label: string): DecisionChoice => ({ id, label });
const STOP = choice("stop", "Stop");
const RETRY = choice(RUN_FAILURE_CHOICES[0].id, RUN_FAILURE_CHOICES[0].label);
/** After a setup that failed before a step's checks: run it, and the checks, again; or hand its output to the step's agent. */
const RERUN_SETUP = choice("rerun_setup", "Run setup and checks again");
const SEND_SETUP_OUTPUT_ID = "send_to_agent";
const ONE_MORE = choice(ONE_MORE_ID, "Retry once more");
const ONE_MORE_ROUND = choice(ONE_MORE_ROUND_ID, "Run one more round");
const NO_ACTION = choice("no_action_needed", "End: no action needed");
/** The answers to "Done with these findings?"; a follow-up is a reply with a note, like an answer to an agent's question. */
const FINDINGS_DONE = choice("findings_done", "Done");
const ASK_FOLLOW_UP = choice(REPLY_ID, "Ask a follow-up…");
/** The detail of an item that ended with its findings. */
const FINDINGS_DELIVERED = "Findings delivered.";
/** Added to the instructions of a step that answers a follow-up question about its own findings. */
const FOLLOW_UP_RULE =
  "\nThe engineer asked a follow-up question about your findings. Answer that question only: do not repeat the whole work, and do not edit the repo's files.\n" +
  "Then write the headline block again for the findings as they stand now: keep every evidence line that still holds and add the ones you found for this answer.\n" +
  "A line you keep without running it again keeps the mark it had. A line you ran again to answer this question starts with \"checked again:\". A line you ran for the first time starts with \"checked:\".\n";
/** The detail of an item that ended on an answer that needs no change. */
const NO_CHANGE_DETAIL = "No change needed: the answer is the result.";
const APPROVE = choice(APPROVE_ID, "Approve");
const APPROVE_AND_COMMIT = choice(APPROVE_ID, "Approve and commit");
const REQUEST_CHANGES = choice(REQUEST_CHANGES_ID, "Request changes");
const CONTINUE = choice(CONTINUE_ID, "Continue");
/** The other answer to an agent's question: the item stops, since nobody answered. */
const END_UNANSWERED = choice(STOP.id, "End without answering");
/** The other answer to an attempt that changed nothing: the item stops, since there is no work to keep. */
const END_NO_CHANGE = choice(STOP.id, "End without a change");
// Answers to questions about a whole tree; each covers only the tree it was asked about.
const USE_RECORDED = choice("use_recorded_tree", "Review the checked tree");
const COMMIT_CHECKED = choice("commit_checked_tree", "Commit the checked tree");
const COMMIT_ANYWAY = choice("commit_anyway", "Commit anyway");
/** An item with no change of its own, though setup wrote files: they stay out of the commit unless the engineer says so. */
const INCLUDE_SETUP = choice("include_setup_files", "Include setup's files in the commit");
/** The answer to a failed commit: the same tree is committed again, and no agent runs. */
const COMMIT_AGAIN = choice("commit_again", "Commit again");
/** The answer to objects that do not match their ids: the same check again, and no agent runs. It marks no tree as accepted. */
const CHECK_AGAIN = choice("check_again", "Check again");
/** How many objects the question about forged objects lists. */
const FORGED_LISTED = 20;
const LEAVE_SETUP = choice("leave_setup_files", "Finish with no change");

/**
 * Check output reaches an agent only through the next prompt: a local agent always gets it; a
 * cloud agent only where the step's data rule sends the repo, and never in local-only mode.
 */
export const mayHandOverCheckOutput = (cloud: boolean, data: WorkflowStepDef["data"], localOnly: boolean): boolean => !cloud || (data === "repo-and-diff" && !localOnly);

/** What a work failure of the step leads to: `if_changes_requested` for a reviewer, else `if_failed`. */
const failureRule = (step: WorkflowStepDef) => (step.doneWhen === "reviewer approves" ? (step.ifChangesRequested ?? { action: "ask" as const }) : step.ifFailed);

/** Setup and every check get the same limit unless a test shortens it. */
const DEFAULT_COMMAND_TIMEOUT_MS = SETUP_LIMIT_MINUTES * 60_000;
const DETAIL_MAX = 500;
const FEEDBACK_MAX_BYTES = 64 * 1024;
/** The most of an item file the loop reads whole: a longer reply is read from its end for the headline block. */
const ITEM_FILE_MAX_BYTES = FEEDBACK_MAX_BYTES * 4;
/** How much of the reply that held a question goes to a new session as "your reply". */
const ASKED_REPLY_CHARS = 6000;
/** How much of the end of a setup's log is read to send it: a log can be far larger. */
const SETUP_FEEDBACK_READ_BYTES = 128 * 1024;
/** The checks block of a reviewer's prompt keeps this much of the prompt's own size cap free, and a check's output is shown only when at least this much of it fits. */
const CHECK_BLOCK_MARGIN_BYTES = 1024;
const MIN_CHECK_TAIL_BYTES = 256;
/** How much of the end of a cut step output the loop reads for its verdict. */
const OUTPUT_TAIL_BYTES = 16 * 1024;
const TITLE_MAX = 200;
const BASELINE_FILE = "baseline.json";
const BASELINE_MAX_BYTES = 4 * 1024 * 1024;
const INDEX_BITS_FILE = "index-bits.json";
/** How many of the files setup wrote the item's record names; the rest are counted. */
const SETUP_FILES_LISTED = 30;
const INDEX_BITS_MAX_BYTES = 256 * 1024 * 1024;

/** What the loop does next. */
type Next =
  | { readonly kind: "begin" }
  | { readonly kind: "attempt"; readonly stepId: StepId }
  /** Run setup and the checks of the open attempt of a step again, with no agent call. */
  | { readonly kind: "after_agent"; readonly stepId: StepId; readonly attempt: number }
  | { readonly kind: "pass"; readonly stepId: StepId }
  /** The step sends the work back to the step its rule names: a new round there. */
  | { readonly kind: "back"; readonly stepId: StepId }
  | { readonly kind: "finish" }
  /** `removeUnused`: the item ended on an answer with no change, so its worktree goes when it still holds none. */
  /** `said`: the words of the open attempt, kept on it when the item ends. */
  | { readonly kind: "end"; readonly outcome: ItemOutcome; readonly detail: string; readonly removeUnused?: true; readonly said?: Said }
  | { readonly kind: "wait" };

const WAIT: Next = { kind: "wait" };

/** A stop returned by the checks keeps the words of the attempt that ran them; any other next step is unchanged. */
function withWords(next: Next, said: Said | undefined): Next {
  return next.kind === "end" && said !== undefined ? { ...next, said } : next;
}

/** What a stop after the checks says about when it happened: one of these commands did it. Empty when none ran. */
function whileChecks(commands: readonly string[]): string {
  return commands.length === 0 ? "" : ` while Tokama ran its checks (${commands.join(", ")})`;
}

/** A run failure's text with the checks it happened during, when it did. */
function duringChecks(text: string, commands: readonly string[]): string {
  return commands.length === 0 ? text : `${text} It happened${whileChecks(commands)}.`;
}

interface Live {
  chain: Promise<void>;
  /** Fires once, on stop; stop is final. */
  readonly controller: AbortController;
}

/** Text cut to fit an event's `detail`. */
function cut(text: string): string {
  const oneLine = text.trim() === "" ? "(no detail)" : text.trim();
  return cutText(oneLine, DETAIL_MAX);
}

/** The first line of the text, on one line, as the item's title. */
export function titleFrom(text: string): string {
  const line = text.split(/\r?\n/).find((l) => l.trim() !== "")?.replace(/[\s\p{Cc}]+/gu, " ").trim() ?? "Untitled";
  return cutText(line, TITLE_MAX, { words: true });
}

/** What git has no author for, in words for the engineer: the first line is the question, the rest says what to do. */
function commitFailureText(message: string): string {
  if (isIdentityMessage(message)) return `Couldn't commit: ${IDENTITY_UNKNOWN}.\nRun ${IDENTITY_FIX}, then choose Commit again.`;
  const first = message.split("\n").find((line) => line.trim() !== "")?.replace(/^fatal:\s*/, "").trim() ?? "git failed";
  return `Couldn't commit: ${cutText(first, 200)}\nFix that, then choose Commit again, or stop.`;
}

/** A workflow whose picked repo is read-only: its agents get no edit tools, whatever their agent file says, and nothing is committed. The loop works only in the picked repo. */
const readsOnly = (workflow: WorkflowRecord): boolean => workflow.uses.repos.picked === "read";

/** The attempt's folder lists here the files a step that may not edit wrote, which Tokama put back. */
const DISCARDED_FILE = "discarded.txt";
/** The files of the read-only copies that a command wrote and the loop put back, one `<repo>/<path>` per line. */
const RESTORED_COPIES_FILE = "copies-restored.txt";

/**
 * The attempt's folder keeps here the tree a step that may not edit started from: the first line is its id,
 * and a second line `done` is added once the worktree has been put back to it. A file without that line
 * means the attempt ended (a stop, a failure, a killed engine) before the step's writes were discarded.
 */
const BEFORE_TREE_FILE = "before-tree.txt";
const BEFORE_TREE_DONE = "done";

/** Approving this step ends the item with a commit: it is the last step and the workflow commits. */
const commitsAfter = (workflow: WorkflowRecord, stepId: StepId): boolean => workflow.steps.at(-1)?.id === stepId && finishCommits(workflow);

/**
 * The commands Tokama runs itself for a step: a `checks pass` step lists them (or takes the
 * repo's), and the step that comes before the commit (the last one that is not a reviewer) runs the
 * repo's, or, when `checks pass` steps come before it, the commands of all of them, each once. No commands: nothing runs.
 */
const checkCommandsOf = (workflow: WorkflowRecord, step: WorkflowStepDef, repoChecks: readonly string[]): readonly string[] => {
  if (step.checks !== undefined) return "from" in step.checks ? repoChecks : step.checks.commands;
  return checksBeforeCommitStep(workflow)?.id === step.id ? (checksBefore(workflow, step.id, repoChecks) ?? repoChecks) : [];
};

/** Whether a passed attempt ran every one of these commands on exactly this tree, and every check it ran passed. */
const checkedOn = (item: StoredItem, tree: string, commands: readonly string[]): boolean =>
  item.steps.some((step) =>
    step.attempts.some((a) => a.result === "passed" && a.tree === tree && a.checks.every((check) => check.passed) && commands.every((command) => a.checks.some((check) => check.command === command))),
  );

/** What running a step's checks came to: stopped (the caller returns `next`), a setup that failed, or the tree they ran on and the checks that failed. */
type CheckRun = { readonly next: Next } | { readonly setupFailed: CheckResult } | { readonly tree: string; readonly failures: readonly CheckResult[] };

/** The failed checks as feedback: the command, how it ended and its output, secrets scrubbed. */
const failureText = (failures: readonly CheckResult[]): string => scrubTokens(failures.map((f) => `$ ${f.command} (${f.outcome === "failed" ? `exit ${f.exitCode}` : f.outcome})\n${f.output}`).join("\n\n"));

/** Whether a step's agent is asked for the plan block: a step you approve with a step after it. It writes the block whatever it changes; the reply is read as a plan only when it changed nothing. */
export const plansWanted = (workflow: WorkflowRecord, step: WorkflowStepDef): boolean => {
  const at = workflow.steps.findIndex((s) => s.id === step.id);
  return step.doneWhen === "you approve" && at >= 0 && at < workflow.steps.length - 1;
};

/**
 * Which lines after the headline a step's agent is asked for besides the plan: MUST lines on a
 * reviewer step, EVIDENCE and NEXT lines on the last step of a workflow that finishes with
 * findings, a SINCE line (from its second attempt on) on a step that builds. A document finish
 * and every other step get none; a step that asks you to approve a plan writes a plan, not a change.
 */
export const blockKindOf = (workflow: WorkflowRecord, step: WorkflowStepDef): BlockKind =>
  step.doneWhen === "reviewer approves"
    ? "review"
    : workflow.steps.at(-1)?.id === step.id && workflow.finish.includes("findings")
      ? "findings"
      : readsOnly(workflow) || plansWanted(workflow, step)
        ? undefined
        : "whole";

/** Whether a step's agent is asked to mark the evidence in its reply text (`EVIDENCE_MARKS_RULE`): a step of a workflow that finishes with findings that is neither a reviewer step nor the last step, which has `FINDINGS_RULE`. */
export const marksWanted = (workflow: WorkflowRecord, step: WorkflowStepDef): boolean =>
  workflow.finish.includes("findings") && step.doneWhen !== "reviewer approves" && workflow.steps.at(-1)?.id !== step.id;

/**
 * Whether a step's agent may say that no change is needed: a step you approve with a step after
 * it, until the engineer has chosen "Build anyway" on it. After that the step asks as before, so
 * the answer cannot send the item round in a circle.
 */
function mayProposeNoChange(item: StoredItem, workflow: WorkflowRecord, step: WorkflowStepDef): boolean {
  if (!plansWanted(workflow, step)) return false;
  return !item.decisions.some((d) => d.stepId === step.id && d.proposes === "no_change" && d.resolved?.choice === REQUEST_CHANGES_ID);
}

/** The steps a reviewer step reviews, as workflow validation draws them: from the back target, or after the previous reviewer. */
function reviewedSteps(workflow: WorkflowRecord, index: number): WorkflowStepDef[] {
  const step = workflow.steps[index]!;
  const target = step.ifChangesRequested?.action === "back" ? workflow.steps.findIndex((s) => s.id === (step.ifChangesRequested as { stepId: StepId }).stepId) : -1;
  const previous = workflow.steps.slice(0, index).findLastIndex((s) => s.doneWhen === "reviewer approves");
  const start = target >= 0 && target < index ? target : previous + 1;
  return workflow.steps.slice(start, index);
}

type Worktree = ItemWorktree & { readonly path: string; readonly protectedDigest?: string };

export function createRunLoop(deps: RunLoopDeps): RunLoop {
  const { store, git, clock } = deps;
  const guard = deps.guard ?? agentCliGuardDefaults;
  const commandTimeoutMs = deps.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
  const live = new Map<ItemId, Live>();
  const refLedger = createRefLedger(git);
  /** The branches and tags an item's latest attempt started from, in its own repo and in each repo it reads (`repoId`); only that attempt is judged by it. */
  const refWatches = new Map<ItemId, { readonly stepId: StepId; readonly attempt: number; readonly watches: ReadonlyArray<{ readonly repoId?: RepoId; readonly watch: RefWatch }> }>();
  const finisher = createFinisher({
    store,
    git,
    aroundRefs: refLedger.around,
    clock,
    ...(deps.localOnly === true && { localOnly: true }),
    ...(deps.repoLocalOnly !== undefined && { repoLocalOnly: deps.repoLocalOnly }),
    runner: deps.runner,
    repo: deps.repo,
    ...(deps.removedRepo !== undefined && { removedRepo: deps.removedRepo }),
    ...(deps.scratchRoot !== undefined && { scratchRoot: deps.scratchRoot }),
    ...(deps.log !== undefined && { log: deps.log }),
    ...(deps.ghCommand !== undefined && { ghCommand: deps.ghCommand }),
    ...(deps.sshAuthSock !== undefined && { sshAuthSock: deps.sshAuthSock }),
  });

  // Events may sync later: their words never hold this machine's paths. Error messages from git,
  // the file system or a CLI can, so every detail is written with those folders replaced.
  const roots = new Map<ItemId, Map<string, string>>();
  const rootsOf = (itemId: ItemId) => {
    let map = roots.get(itemId);
    if (map === undefined) roots.set(itemId, (map = new Map([[store.itemDir(itemId), "<item folder>"], [dirname(store.itemDir(itemId)), "<items folder>"]])));
    return map;
  };
  const scrub = (text: string) => scrubPaths(text, { roots: [[homedir(), "~"], ...[...roots.values()].flatMap((map) => [...map])] });
  const detail = (text: string) => cut(scrub(text));

  const reportActivity = (item: StoredItem, stepId: StepId, attempt: number, by: ItemActivity["by"], state: ActivityState | undefined) => {
    if (deps.onActivity === undefined) return;
    const stepIndex = item.steps.findIndex((step) => step.id === stepId);
    deps.onActivity(item.id, state === undefined || stepIndex < 0 ? undefined : { itemId: item.id, stepIndex, attempt, by, ...state });
  };
  /** Tokama runs a setup or check command: it runs from now, so the item is not quiet. */
  const commandActivity = (command: string): ActivityState => {
    const label = labelText(`running ${redactPaths(scrub(command))}`);
    const now = clock.now();
    return { lastAction: { kind: "run", label }, lastEventAt: now, toolRunning: { label, startedAt: now } };
  };

  const liveOf = (itemId: ItemId): Live => {
    let entry = live.get(itemId);
    if (entry === undefined) {
      rootsOf(itemId);
      entry = { chain: Promise.resolve(), controller: new AbortController() };
      live.set(itemId, entry);
    }
    return entry;
  };

  const closeWatches = (itemId: ItemId) => {
    for (const { watch } of refWatches.get(itemId)?.watches ?? []) watch.close();
    refWatches.delete(itemId);
  };

  /** An ended item keeps nothing in memory. */
  const forget = (itemId: ItemId) => {
    live.delete(itemId);
    for (const key of [...lineLogs.keys()]) if (key.startsWith(`${itemId}/`)) lineLogs.delete(key);
    roots.delete(itemId);
    closeWatches(itemId);
    void releaseReads(itemId);
    void noteLeftovers(itemId);
  };

  // ---- writing ----------------------------------------------------------------------------

  /** Appends events; a refused or failed write throws, and the loop's catch records it. */
  /** An ended attempt records whether its transcript was saved and how large it is, so the Log tab can say so without reading it. */
  const withTranscript = (itemId: ItemId, event: ItemEventBody): ItemEventBody => {
    if (event.type !== "attempt_ended") return event;
    let bytes: number | undefined;
    try {
      const stat = lstatSync(itemPath(itemId, `${attemptDir(event.stepId, event.attempt)}/transcript.txt`));
      if (stat.isFile()) bytes = stat.size;
    } catch {
      // No such file: the attempt saved no transcript.
    }
    return { ...event, transcriptSaved: bytes !== undefined, ...(bytes !== undefined && { transcriptBytes: bytes }) };
  };

  /** An ended attempt of an item that reads several repos records how many files the agent opened in each; none is recorded when the list was not saved. */
  const withOpened = (itemId: ItemId, event: ItemEventBody): ItemEventBody => {
    if (event.type !== "attempt_ended") return event;
    const reads = store.get(itemId)?.reads;
    if (reads === undefined) return event;
    try {
      const text = readFileSync(itemPath(itemId, `${attemptDir(event.stepId, event.attempt)}/${OPENED_FILE}`), "utf8");
      return { ...event, opened: countOpened(text, [store.get(itemId)!.repoIds[0]!, ...reads.map((read) => read.repoId)]) };
    } catch {
      return event;
    }
  };

  /** Attempts whose agent call skipped a line of output, until their end is recorded. */
  const cutAttempts = new Set<string>();
  const cutKey = (itemId: ItemId, stepId: StepId, attempt: number) => `${itemId}/${stepId}/${attempt}`;

  /** An ended attempt whose call skipped a line of output says so. */
  const withOutputCut = (itemId: ItemId, event: ItemEventBody): ItemEventBody => {
    if (event.type !== "attempt_ended") return event;
    return cutAttempts.delete(cutKey(itemId, event.stepId, event.attempt)) ? { ...event, outputCut: true } : event;
  };

  /** The names of the extra environment variables each attempt's agent call got, until its end is recorded. */
  const passedEnvAttempts = new Map<string, readonly string[]>();

  /** An ended attempt says which extra environment variables its agent got, by name. */
  const withPassedEnv = (itemId: ItemId, event: ItemEventBody): ItemEventBody => {
    if (event.type !== "attempt_ended") return event;
    const key = cutKey(itemId, event.stepId, event.attempt);
    const names = passedEnvAttempts.get(key);
    passedEnvAttempts.delete(key);
    return names === undefined ? event : { ...event, passedEnv: [...names] };
  };

  /** What an attempt of a step that edits changed, measured when its agent finished, until its end is recorded. */
  const endings = new Map<string, { endTree: string; delta?: AttemptDelta }>();

  /** An ended attempt records the tree its agent left and what that changed since the attempt before. A run that failed does not count, so the next attempt measures against the one before it. */
  const withEnding = (itemId: ItemId, event: ItemEventBody): ItemEventBody => {
    if (event.type !== "attempt_ended") return event;
    const key = cutKey(itemId, event.stepId, event.attempt);
    const found = endings.get(key);
    endings.delete(key);
    return found === undefined || event.result === "run_failed" ? event : { ...event, ...found };
  };

  /** Attempts of a step that may not edit, whose written files were put back, with how many, until their end is recorded. */
  const discardedAttempts = new Map<string, number>();

  /** An ended attempt says how many files its commands wrote that Tokama put back. */
  const withDiscarded = (itemId: ItemId, event: ItemEventBody): ItemEventBody => {
    if (event.type !== "attempt_ended") return event;
    const key = cutKey(itemId, event.stepId, event.attempt);
    const count = discardedAttempts.get(key);
    discardedAttempts.delete(key);
    return count === undefined ? event : { ...event, discarded: count };
  };

  /** Per attempt, the branches and tags that changed in each repo the item only reads (in words, in the order seen), until its end is recorded. */
  const readRefAttempts = new Map<string, Map<RepoId, string[]>>();

  /** An ended attempt says which branches and tags changed in the repos its item only reads. */
  const withReadRefs = (itemId: ItemId, event: ItemEventBody): ItemEventBody => {
    if (event.type !== "attempt_ended") return event;
    const key = cutKey(itemId, event.stepId, event.attempt);
    const found = readRefAttempts.get(key);
    readRefAttempts.delete(key);
    if (found === undefined) return event;
    return {
      ...event,
      readRefs: [...found].map(([repoId, changes]) => ({ repoId, changes: changes.slice(0, 20).map((change) => change.slice(0, 200)), ...(changes.length > 20 && { more: changes.length - 20 }) })),
    };
  };

  /** The open log of each attempt that writes lines, until its end is recorded or its item is forgotten. */
  const lineLogs = new Map<string, LineLog>();

  /** The log of an attempt, started on first use; lines already saved in its file stay. */
  const lineLogOf = (itemId: ItemId, stepId: StepId, attempt: number): LineLog => {
    const key = cutKey(itemId, stepId, attempt);
    let log = lineLogs.get(key);
    if (log === undefined) {
      const dir = attemptDir(stepId, attempt);
      makeItemSubdir(itemId, dir);
      log = createLineLog({
        path: itemPath(itemId, `${dir}/lines.jsonl`),
        now: () => clock.now(),
        onSaved: (seq) => {
          const stepIndex = store.get(itemId)?.steps.findIndex((step) => step.id === stepId) ?? -1;
          if (stepIndex >= 0) deps.onLines?.(itemId, stepIndex, attempt, seq);
        },
        ...(deps.log !== undefined && { log: (message: string) => deps.log?.(`item ${itemId}: ${message}`) }),
      });
      lineLogs.set(key, log);
    }
    return log;
  };

  /** Writes the lines Tokama has for events it records, from the item as it stands (`item` is before the events for an attempt's end, after them for the rest). */
  const writeEventLines = (item: StoredItem, event: ItemEventBody) => {
    try {
      const stepOf = (stepId: string) => item.steps.find((step) => step.id === stepId);
      const lines = linesForEvent(event, {
        attemptOf: (stepId) => stepOf(stepId)?.attempts.at(-1)?.attempt,
        stepOfDecision: (decisionId) => item.decisions.find((decision) => decision.id === decisionId)?.stepId,
        isFollowUp: (decisionId) => item.decisions.find((decision) => decision.id === decisionId)?.kind === "findings_ready",
        checkCount: (stepId, attempt) => stepOf(stepId)?.attempts.find((a) => a.attempt === attempt)?.checks.length ?? 0,
      });
      for (const { stepId, attempt, line } of lines) lineLogOf(item.id, stepId, attempt).add(line);
    } catch (error) {
      // The log is a view of the run: a line that cannot be saved never stops it.
      deps.log?.(`item ${item.id}: a log line was not saved: ${String(error)}`);
    }
  };

  /** An ended attempt records what its log lines ran. */
  const withRan = (itemId: ItemId, event: ItemEventBody): ItemEventBody => {
    if (event.type !== "attempt_ended") return event;
    const key = cutKey(itemId, event.stepId, event.attempt);
    const log = lineLogs.get(key);
    lineLogs.delete(key);
    return log === undefined ? event : { ...event, ran: log.ran() };
  };

  /** What the CLI called a finished call's session and whether a reply attempt ran in a new session instead, until the attempt's end is recorded. */
  const sessions = new Map<string, { sessionId?: string; reply?: AttemptReply }>();

  /** An ended attempt records the session of its call, so a reply to its question can continue it. */
  const withSession = (itemId: ItemId, event: ItemEventBody): ItemEventBody => {
    if (event.type !== "attempt_ended") return event;
    const key = cutKey(itemId, event.stepId, event.attempt);
    const found = sessions.get(key);
    sessions.delete(key);
    return found === undefined ? event : { ...event, ...found };
  };

  const append = (itemId: ItemId, events: readonly ItemEventBody[]): StoredItem => {
    // An attempt's end is counted from its lines, its own line included, so that line is written before it.
    const before = store.get(itemId);
    if (before !== undefined) for (const event of events) if (event.type === "attempt_ended") writeEventLines(before, event);
    const appended = store.append(
      itemId,
      events.map((event) => withRan(itemId, withSession(itemId, withReadRefs(itemId, withDiscarded(itemId, withEnding(itemId, withPassedEnv(itemId, withOutputCut(itemId, withOpened(itemId, withTranscript(itemId, event)))))))))),
    );
    if (!appended.ok) throw new Error(`cannot record ${events.map((e) => e.type).join(", ")}: ${appended.error.message}`);
    for (const event of events) if (event.type !== "attempt_ended") writeEventLines(appended.value, event);
    return appended.value;
  };

  const decision = (
    kind: DecisionKind,
    stepId: StepId | undefined,
    choices: readonly DecisionChoice[],
    text: string,
    extra: { tree?: string; change?: ChangeSummary; proposes?: "no_change"; setupFailed?: SetupFailed; asks?: Decision["asks"]; session?: "same" | "new" } = {},
  ): ItemEventBody => ({
    type: "decision_opened",
    decisionId: DecisionIdSchema.parse(newId("decision", clock.now())),
    kind,
    ...(stepId !== undefined && { stepId }),
    choices: [...choices],
    detail: detail(text),
    ...(extra.tree !== undefined && { tree: extra.tree }),
    ...(extra.change !== undefined && { change: extra.change }),
    ...(extra.proposes !== undefined && { proposes: extra.proposes }),
    ...(extra.setupFailed !== undefined && { setupFailed: extra.setupFailed }),
    ...(extra.asks !== undefined && { asks: extra.asks }),
    ...(extra.session !== undefined && { session: extra.session }),
  });

  const attemptEnded = (
    stepId: StepId,
    attempt: number,
    result: "passed" | "failed" | "run_failed" | "stopped" | "asked" | "no_change",
    extra: { failure?: RunFailure; problem?: AgentCallProblem | undefined; detail?: string; tree?: string; said?: Said | undefined } = {},
  ): ItemEventBody => ({
    type: "attempt_ended",
    stepId,
    attempt,
    result,
    ...(extra.failure !== undefined && { failure: extra.failure }),
    ...(extra.problem !== undefined && { problem: extra.problem }),
    ...(extra.detail !== undefined && { detail: detail(extra.detail) }),
    ...(extra.tree !== undefined && { tree: extra.tree }),
    ...(extra.said !== undefined && { said: extra.said }),
  });

  /** The attempt's run failed: it does not count, and the engineer chooses Retry step / Stop. */
  const runFailed = (item: StoredItem, stepId: StepId, attempt: number, failure: Exclude<RunFailure, "engine_restart">, text: string, problem?: AgentCallProblem, said?: Said): Next => {
    // A follow-up on a finished item that did not run: the item was delivered before, so it ends delivered again, with the question unanswered. It never comes to Needs you.
    const workflow = parseWorkflowRecord(item.workflow.record);
    const step = workflow.ok ? workflow.value.steps.find((s) => s.id === stepId) : undefined;
    if (step !== undefined && answersOnFinished(item, step, attempt)) {
      append(item.id, [attemptEnded(stepId, attempt, "run_failed", { failure, problem: failure === "crash" ? problem : undefined, detail: text }), { type: "step_ended", stepId, result: "passed" }]);
      return { kind: "finish" };
    }
    append(item.id, [attemptEnded(stepId, attempt, "run_failed", { failure, problem: failure === "crash" ? problem : undefined, detail: text, said }), decision("run_failure", stepId, [RETRY, STOP], text)]);
    return WAIT;
  };

  /** A problem outside any attempt (start, setup, before a review, finish). */
  const askRunFailure = (item: StoredItem, text: string, retryLabel = RETRY.label): Next => {
    append(item.id, [decision("run_failure", undefined, [choice(RETRY.id, retryLabel), STOP], text)]);
    return WAIT;
  };

  /** The commit failed: the tree stays as it is (the Diff tab keeps showing it), and Commit again tries once more with no agent run. */
  const askCommitFailure = (item: StoredItem, tree: string, message: string): Next => {
    append(item.id, [decision("commit_failure", undefined, [COMMIT_AGAIN, STOP], commitFailureText(message), { tree })]);
    return WAIT;
  };

  /** The command that gets a new worktree ready: the workflow's own replaces the repo's, which is read as it is now. */
  const setupOf = (ctx: { readonly workflow: WorkflowRecord; readonly repo: Repo | undefined }): string | undefined => ctx.workflow.setup ?? ctx.repo?.setup;

  /**
   * What the sweep of a call's leftover processes says. Returns the run failure's sentence when a
   * process is still running or the sweep could not tell (fail closed), else undefined. Processes
   * it stopped are written to the engine log and to the item's log (`processes_stopped`, where
   * `at` says which call left them), so the screens can say it and a check that fails beside it
   * can be explained.
   */
  const sweepProblem = (
    itemId: ItemId,
    result: { readonly leftRunning?: readonly number[] | undefined; readonly sweepUnread?: string | undefined; readonly stoppedRunning?: number | undefined; readonly stoppedNames?: readonly string[] | undefined },
    at: { readonly stepId: StepId; readonly attempt: number; readonly during: "agent" | "setup" | "check"; readonly command?: string },
  ): string | undefined => {
    if (result.stoppedRunning !== undefined) {
      deps.log?.(`item ${itemId}: Stopped ${result.stoppedRunning} ${result.stoppedRunning === 1 ? "process" : "processes"} this step left running`);
      append(itemId, [
        {
          type: "processes_stopped",
          stepId: at.stepId,
          attempt: at.attempt,
          during: at.during,
          ...(at.command !== undefined && { command: at.command }),
          count: result.stoppedRunning,
          names: [...(result.stoppedNames ?? [])],
        },
      ]);
    }
    const pids = result.leftRunning;
    if (pids !== undefined) return `A process this step started is still running (pid ${pids.slice(0, 3).join(", ")}${pids.length > 3 ? ", ..." : ""}) and could change the files.`;
    if (result.sweepUnread !== undefined) return `Tokama could not check whether this step left a process running (${cutText(result.sweepUnread, 200)}).`;
    return undefined;
  };

  /** How a setup ended, for the card: exit code, time, and the last line it printed as text. */
  const setupFailureOf = (result: CheckResult, when: "start" | "checks", checksNotRun: number): SetupFailed => {
    const lastLine = terminalText(result.output)
      .split("\n")
      .map((line) => line.trim())
      .findLast((line) => line !== "");
    const couldNotStart = result.outcome === "refused" || result.outcome === "not-started" || result.exitCode === 127 || result.exitCode === 126;
    return {
      when,
      command: result.command,
      ended: result.outcome === "timed-out" ? "timed_out" : couldNotStart ? "could_not_start" : "failed",
      ...(result.exitCode !== null && { exitCode: result.exitCode }),
      durationMs: Math.max(0, Math.round(result.durationMs)),
      lastLine: cutText(scrubTokens(scrub(lastLine ?? "")), 300),
      checksNotRun,
    };
  };

  /** `said`: the words of the attempt that ends with the item, so its card still shows them. */
  const endItem = (itemId: ItemId, outcome: ItemOutcome, text: string, said?: Said): void => {
    const item = store.get(itemId);
    if (item === undefined || item.outcome !== undefined) return;
    const open = openAttempt(item);
    append(itemId, [
      ...(open === undefined ? [] : [attemptEnded(open.step.id, open.attempt.attempt, outcome === "stopped" ? "stopped" : "failed", { detail: text, said })]),
      { type: "item_ended", outcome, detail: detail(text) },
    ]);
  };

  // ---- files beside the log ---------------------------------------------------------------

  const attemptDir = (stepId: StepId, attempt: number) => `attempts/${stepId}-${attempt}`;
  const itemPath = (itemId: ItemId, rel: string) => join(store.itemDir(itemId), ...rel.split("/"));

  /**
   * The log for the next setup run in `dir` (an attempt's folder; empty for the item's own, before the first step):
   * `setup.log`, then `setup-2.log` and so on, so a rerun leaves the output of the run before it.
   */
  const nextSetupLog = (itemId: ItemId, dir: string): string => {
    const named = (run: number) => `${dir === "" ? "" : `${dir}/`}${run === 1 ? "setup" : `setup-${run}`}.log`;
    let run = 1;
    while (existsSync(itemPath(itemId, named(run)))) run++;
    return named(run);
  };

  /** Makes the folder `rel` below the item's folder. Never the item's folder or anything above it: when the home was removed, nothing makes it again. */
  const makeItemSubdir = (itemId: ItemId, rel: string): void => {
    if (existsSync(store.itemDir(itemId))) mkdirSync(itemPath(itemId, rel), { recursive: true, mode: 0o700 });
  };

  const writeItemFile = (itemId: ItemId, rel: string, text: string): void => {
    const path = itemPath(itemId, rel);
    makeItemSubdir(itemId, dirname(rel));
    const written = replaceTextSync(path, text, 0o600);
    if (!written.ok) throw new Error(written.error.message);
  };

  const readItemFile = async (itemId: ItemId, rel: string): Promise<string | undefined> => {
    const read = await readTextFile(itemPath(itemId, rel), { maxBytes: ITEM_FILE_MAX_BYTES });
    return read.ok ? read.value : undefined;
  };

  /**
   * The tree a step that may not edit started from in its newest attempt before `attempt` that wrote a start tree, and the attempt it was
   * written in, when that attempt never put the worktree back to it; undefined when it did or no attempt wrote one. An attempt that failed
   * before it could write one is passed over, so two failures in a row do not hide the first one's leftovers.
   */
  const pendingBeforeTree = async (itemId: ItemId, stepId: StepId, attempt: number): Promise<{ readonly attempt: number; readonly tree: string } | undefined> => {
    for (let earlier = attempt - 1; earlier >= 1; earlier--) {
      const lines = ((await readItemFile(itemId, `${attemptDir(stepId, earlier)}/${BEFORE_TREE_FILE}`)) ?? "").split("\n");
      if (!/^[0-9a-f]{40,64}$/.test(lines[0] ?? "")) continue;
      return lines[1] === BEFORE_TREE_DONE ? undefined : { attempt: earlier, tree: lines[0]! };
    }
    return undefined;
  };

  /** The headline of a reply too long for `readItemFile`, read from its end; undefined for any other unreadable file. */
  const headlineOfLongReply = async (itemId: ItemId, rel: string, planAsked: boolean, kind: BlockKind, notesAsked: boolean): Promise<ParsedHeadline | undefined> => {
    const read = await readTextTail(itemPath(itemId, rel), { maxBytes: FEEDBACK_MAX_BYTES, maxLines: Number.MAX_SAFE_INTEGER, countLinesUpTo: 0 });
    return read.ok && read.value.totalBytes > ITEM_FILE_MAX_BYTES ? parseHeadlineOfTail(read.value.text, read.value.totalBytes, planAsked, kind, notesAsked) : undefined;
  };

  /**
   * The engineer's notes the step is given and asked to judge: all the latest ones, to a reviewer
   * and to a step whose agent may edit or that writes a plan (not a workflow that only reads),
   * unless its data rule keeps the item text from it. Empty when it gets none.
   */
  const notesFor = (ctx: Context, item: StoredItem, step: WorkflowStepDef): ReturnType<typeof noteRecords> => {
    const agent = deps.agent(ctx.repo, step.agentId, ctx.workflow);
    if (agent === undefined || "problem" in agent) return [];
    return stepGetsNotes(agent, step, readsOnly(ctx.workflow), plansWanted(ctx.workflow, step)) ? noteRecords(item, ctx.workflow) : [];
  };

  // ---- item context -----------------------------------------------------------------------

  interface Context {
    readonly item: StoredItem;
    readonly workflow: WorkflowRecord;
    /** The item's repo; absent for an item that works in a scratch folder. */
    readonly repo: Repo | undefined;
    /** The item's scratch folder, an absolute path; set exactly when the item has no repo. */
    readonly scratch: string | undefined;
  }

  /** The item's workflow (from its snapshot) and repo; a decision when either is missing. */
  const contextOf = (item: StoredItem): Context | Next => {
    const workflow = parseWorkflowRecord(item.workflow.record);
    if (!workflow.ok) {
      // A newer Tokama's item is not ended: after an update the engineer can retry it.
      const { newerVersion } = workflow.error;
      if (newerVersion !== undefined) return askRunFailure(item, newerWorkflowRecordMessage(newerVersion));
      return { kind: "end", outcome: "failed", detail: "The item's workflow snapshot is not a valid workflow." };
    }
    // An item with no repo works in a scratch folder of its own: no repo, worktree or git.
    if (item.workFolder === "scratch") {
      if (deps.scratchRoot === undefined) return askRunFailure(item, "Items with no repo cannot run: this engine has no scratch folder set up.");
      const scratch = scratchPath(deps.scratchRoot, item.id);
      rootsOf(item.id).set(scratch, "<scratch folder>");
      return { item, workflow: workflow.value, repo: undefined, scratch };
    }
    const repoId = item.repoIds[0];
    const repo = repoId === undefined ? undefined : deps.repo(repoId);
    if (repo === undefined) return askRunFailure(item, `Repo ${repoId ?? "(none)"} is not set up on this machine. Add it, then retry.`);
    rootsOf(item.id).set(repo.path, `<repo ${repo.id}>`);
    // A repo listed through a link: git and the folder check name its real path.
    try {
      rootsOf(item.id).set(realpathSync(repo.path), `<repo ${repo.id}>`);
    } catch {
      // A repo folder that cannot be read has no real path to hide.
    }
    return { item, workflow: workflow.value, repo, scratch: undefined };
  };
  const isNext = (value: object): value is Next => "kind" in value;

  const stepDef = (workflow: WorkflowRecord, stepId: StepId): WorkflowStepDef => {
    const step = workflow.steps.find((s) => s.id === stepId);
    if (step === undefined) throw new Error(`the workflow has no step ${stepId}`);
    return step;
  };
  const storedStep = (item: StoredItem, stepId: StepId): StoredStep => {
    const step = item.steps.find((s) => s.id === stepId);
    if (step === undefined) throw new Error(`the item has no step ${stepId}`);
    return step;
  };

  const located = (itemId: ItemId, repo: Repo, worktree: ItemWorktree & { protectedDigest?: string }): Worktree => {
    const path = worktreePath(repo.path, worktree);
    rootsOf(itemId).set(path, "<worktree>");
    return { ...worktree, path };
  };

  const worktreeOf = (ctx: Pick<Context, "item" | "repo">): Worktree | undefined => {
    const w = ctx.item.worktrees[0];
    // An item with no repo has no worktree: its folder is a scratch folder, which is no git work tree.
    if (w === undefined || w.baseCommit === undefined || ctx.repo === undefined) return undefined;
    return located(ctx.item.id, ctx.repo, {
      branch: w.branch,
      folder: w.dir,
      baseCommit: w.baseCommit,
      ...(w.protectedDigest !== undefined && { protectedDigest: w.protectedDigest }),
    });
  };

  // ---- an item that reads several repos ---------------------------------------------------

  /** The read-only copies of the item, each with the repo it is of and the commit it shows. */
  const copiesOf = (item: StoredItem, worktree: Worktree): Result<Array<ReadCopy & { readonly repoId: RepoId }>, string> => {
    const folder = dirname(worktree.path);
    const copies: Array<ReadCopy & { readonly repoId: RepoId }> = [];
    for (const read of item.reads ?? []) {
      const other = deps.repo(read.repoId);
      if (other === undefined) return err(`Repo ${read.repoId} is not set up on this machine. Add it, then retry.`);
      rootsOf(item.id).set(other.path, `<repo ${other.id}>`);
      copies.push({ repoId: read.repoId, repoPath: other.path, path: readCopyPath(folder, read.repoId), commit: read.commit });
    }
    return ok(copies);
  };

  /**
   * Makes sure every read-only copy is there and as it was made. A copy that is gone is made again
   * from its commit when `remake` (before work); one that changed stops the item and is kept, except
   * with `restore` (before and after a call): the files a command wrote (a test run, a build) are put
   * back, listed in the attempt's folder and counted in the attempt's discarded files, and the item
   * goes on; a copy that cannot be put back still stops it. A problem that is not a change (the
   * repo lost the commit) goes to `problem`.
   */
  const copiesGate = async (
    ctx: Context,
    worktree: Worktree,
    options: { readonly remake: boolean; readonly problem: (text: string) => Next; readonly restore?: { readonly stepId: StepId; readonly attempt: number } },
  ): Promise<Next | undefined> => {
    if (ctx.item.reads === undefined) return undefined;
    const copies = copiesOf(ctx.item, worktree);
    if (!copies.ok) return options.problem(copies.error);
    const stop = (repoId: string, what: string): Next => ({ kind: "end", outcome: "failed", detail: `Stopped: ${what} the read-only copy of ${repoId}. The copy is kept in the item's folder.` });
    const restoredLines: string[] = [];
    for (const copy of copies.value) {
      const recorded = ctx.item.readCopies?.some((c) => c.repoId === copy.repoId) === true;
      // Made now (nothing of it was recorded: no agent has seen the path), or made again after it was deleted.
      const make = async (): Promise<Next | undefined> => {
        const made = await createReadCopy(git, copy, { fresh: true });
        return made.ok ? undefined : options.problem(`Cannot make the read-only copy of ${copy.repoId}: ${detail(made.error.message)}`);
      };
      if (!recorded) {
        const problem = await make();
        if (problem !== undefined) return problem;
        const dir = posix.join(posix.dirname(ctx.item.worktrees[0]!.dir), copy.repoId);
        ctx = { ...ctx, item: append(ctx.item.id, [{ type: "read_copy_added", repoId: copy.repoId, dir }]) };
        continue;
      }
      // One look at each recorded copy: the whole tree is hashed, so it is not done twice.
      const state = await checkReadCopy(git, copy);
      if (!state.ok) return options.problem(`Cannot check the read-only copy of ${copy.repoId}: ${detail(state.error)}`);
      if (state.value === "changed") {
        const putBack = options.restore === undefined ? undefined : await restoreReadCopy(git, copy);
        if (putBack === undefined || !putBack.ok) {
          if (putBack !== undefined) deps.log?.(`item ${ctx.item.id}: the read-only copy of ${copy.repoId} could not be put back: ${detail(putBack.error)}`);
          return stop(copy.repoId, "something changed");
        }
        for (const path of putBack.value) restoredLines.push(`${copy.repoId}/${path}\n`);
      }
      if (state.value === "missing") {
        if (!options.remake) return stop(copy.repoId, "something removed");
        const problem = await make();
        if (problem !== undefined) return problem;
      }
    }
    if (options.restore !== undefined && restoredLines.length > 0) {
      const { stepId, attempt } = options.restore;
      const list = `${attemptDir(stepId, attempt)}/${RESTORED_COPIES_FILE}`;
      // A gate before the call and one after it write to the same attempt: the list grows.
      writeItemFile(ctx.item.id, list, `${(await readItemFile(ctx.item.id, list)) ?? ""}${restoredLines.join("")}`);
      const key = cutKey(ctx.item.id, stepId, attempt);
      discardedAttempts.set(key, (discardedAttempts.get(key) ?? 0) + restoredLines.length);
    }
    return undefined;
  };

  const releasing = new Map<ItemId, Promise<void>>();

  /** Whether anything is at the path, a link included. */
  /**
   * After an item ended: removes its read-only copies, then its folder once the item's own
   * worktree is gone too. A copy that changed is evidence: it stays, and so does the folder,
   * until the engineer discards the item (the finish record says the worktree is gone). Safe to
   * run again: a copy or folder that is gone is done.
   */
  const releaseReads = (itemId: ItemId): Promise<void> => {
    const known = releasing.get(itemId);
    if (known !== undefined) return known;
    const run = (async () => {
      const item = store.get(itemId);
      const main = item?.worktrees[0];
      const repo = item === undefined ? undefined : deps.repo(item.repoIds[0]!);
      if (item === undefined || item.reads === undefined || item.outcome === undefined || main === undefined || repo === undefined) return;
      const folder = join(repo.path, ...posix.dirname(main.dir).split("/"));
      // Nothing to do (and no git to run) once the item's folder is gone: each start looks at every old item.
      if (!existsSync(folder)) return;
      let kept = false;
      for (const read of item.reads) {
        const other = deps.repo(read.repoId);
        if (other === undefined) {
          kept = true;
          continue;
        }
        const copy = { repoPath: other.path, path: readCopyPath(folder, read.repoId), commit: read.commit };
        const state = await checkReadCopy(git, copy);
        if (!state.ok || (state.value === "changed" && item.finish?.worktreeRemoved !== true)) {
          kept = true;
          deps.log?.(`item ${itemId}: the read-only copy of ${read.repoId} was kept: ${state.ok ? "it changed" : detail(state.error)}`);
          // Said once, so the screen can say it: not again at the next engine start, nor after Discard.
          if (item.finish?.worktreeRemoved !== true) {
            const files = state.ok ? await changedFileCount(git, copy) : undefined;
            const reason = state.ok ? "changed" : "unreadable";
            const known = store.get(itemId)?.keptReads?.find((entry) => entry.repoId === read.repoId);
            // Discard may have run while the copy was being looked at.
            if (store.get(itemId)?.finish?.worktreeRemoved !== true && (known?.reason !== reason || known.files !== files)) append(itemId, [{ type: "read_copy_kept", repoId: read.repoId, reason, ...(files !== undefined && { files }) }]);
          }
          continue;
        }
        const removed = await removeReadCopy(git, copy);
        if (!removed.ok) {
          kept = true;
          // A removal that raced with Discard's own may fail on a copy that is gone: nothing was kept then.
          if (isThere(copy.path)) deps.log?.(`item ${itemId}: the read-only copy of ${read.repoId} was not removed: ${detail(removed.error.message)}`);
        } else if (!isThere(copy.path)) {
          // A copy the screen said was still there (kept, or left by Discard) is gone: say so once.
          const now = store.get(itemId);
          if (now?.keptReads?.some((entry) => entry.repoId === read.repoId) === true || now?.finish?.readCopiesLeft?.includes(read.repoId) === true) append(itemId, [{ type: "read_copy_removed", repoId: read.repoId }]);
        }
      }
      await finisher.settled(itemId);
      if (!kept) {
        const removed = await removeItemFolder(folder);
        if (!removed.removed) deps.log?.(`item ${itemId}: the item folder was kept: ${detail(removed.left.join(", "))} is still in it`);
      }
    })()
      .catch((error: unknown) => deps.log?.(`item ${itemId}: the read-only copies were not removed: ${String(error)}`))
      .finally(() => releasing.delete(itemId));
    releasing.set(itemId, run);
    return run;
  };

  /**
   * After an item ended stopped or failed: records once what its worktree still holds (commits
   * and files not committed), for the question Discard asks. Git runs in the worktree only while
   * its `.git` file points to this repo, as in `itemDiff`; otherwise nothing is recorded.
   */
  const noteLeftovers = async (itemId: ItemId): Promise<void> => {
    try {
      const item = store.get(itemId);
      const kind = item?.outcome?.kind;
      if (item === undefined || (kind !== "failed" && kind !== "stopped") || item.keptWorktree !== undefined || item.finish?.worktreeRemoved === true || item.finish?.running !== undefined || item.hostId !== store.hostId) return;
      // An item with no repo has no worktree to count: its scratch folder is told apart by its folder alone.
      if (item.workFolder === "scratch") return;
      const repo = deps.repo(item.repoIds[0]!);
      const worktree = repo === undefined ? undefined : worktreeOf({ item, repo });
      if (repo === undefined || worktree === undefined || !existsSync(worktree.path)) return;
      // Git runs in the worktree only when `.git` is still the pointer git wrote. An agent may
      // have redirected it to a repo whose config runs commands (a filter). Nothing is recorded
      // then, and the next start looks at the file again, which costs no git.
      if (!(await pointsHome(git, repo.path, worktree.path))) {
        deps.log?.(`item ${itemId}: what the worktree holds was not read: its .git file does not point to this repo`);
        return;
      }
      const tip = await git.revParse(repo.path, `refs/heads/${worktree.branch}`);
      const commits = tip.ok ? await git.revListCount(repo.path, worktree.baseCommit, tip.value) : undefined;
      const status = await git.status(worktree.path);
      if (commits === undefined || !commits.ok || !status.ok) return;
      append(itemId, [{ type: "worktree_kept", commits: commits.value, files: status.value.length }]);
    } catch (error) {
      deps.log?.(`item ${itemId}: what the worktree holds was not read: ${String(error)}`);
    }
  };

  const checkCommands = (ctx: Context, step: WorkflowStepDef): readonly string[] => checkCommandsOf(ctx.workflow, step, ctx.repo?.checks ?? []);

  /** A runner that records each process it starts on the attempt, for restart recovery. */
  const recording = (itemId: ItemId, stepId: StepId, attempt: number): ProcessRunner => ({
    run: (request) =>
      deps.runner.run({
        ...request,
        onSpawn: (pid) => {
          if (pid >= 2) append(itemId, [{ type: "process_started", stepId, attempt, role: "check", pid, bootTime: deps.processes.bootTime(), pgid: pid }]);
          request.onSpawn?.(pid);
        },
      }),
  });

  const firstWord = (command: string) => command.trim().split(/\s+/)[0] ?? "";

  const runOne = (runner: ProcessRunner, command: string, cwd: string, signal: AbortSignal, outputFile?: string): Promise<CheckResult> =>
    // Tokama runs these itself, as the workflow or the repo config gives them.
    runCommand(runner, command, checkRunOptions(command, { cwd, timeoutMs: commandTimeoutMs, signal, ...(outputFile !== undefined && { outputFile }) }));

  /** In Tokama's words only: the output stays in the item's files. */
  const commandFailure = (result: CheckResult) =>
    `\`${result.command}\` ${result.outcome === "failed" ? `exited ${result.exitCode}` : result.outcome === "refused" ? "was refused by the command policy" : result.outcome}.`;

  // ---- protection -------------------------------------------------------------------------

  /**
   * Git's config and hooks before setup runs at Start: the item's baseline for Finish, kept beside
   * the log, so what setup changes in them is listed there. Taken once: a setup that failed and
   * runs again finds the first one, which the failed run had not touched.
   */
  const baselineBeforeSetup = async (itemId: ItemId, repo: Repo, worktree: Worktree): Promise<Result<{ entries: SteeringEntry[]; settings: GitSettings | undefined }, string>> => {
    const kept = await readTextFile(itemPath(itemId, BASELINE_FILE), { maxBytes: BASELINE_MAX_BYTES });
    if (kept.ok) {
      const entries = parseJsonLine(kept.value.trim());
      const settingsText = await readTextFile(itemPath(itemId, GIT_SETTINGS_FILE), { maxBytes: BASELINE_MAX_BYTES });
      const settings = settingsText.ok ? parseJsonLine(settingsText.value.trim()) : undefined;
      if (entries.ok && Array.isArray(entries.value)) return ok({ entries: entries.value as SteeringEntry[], settings: settings?.ok === true ? (settings.value as GitSettings) : undefined });
    }
    const set = await protectedSet(git, { worktreePath: worktree.path, branch: worktree.branch });
    if (!set.ok) return err(set.error.message);
    const hashes = await set.value.hash();
    if (!hashes.ok) return err(hashes.error.message);
    const entries = steeringEntries(hashes.value, worktree.branch);
    // The settings and hook texts behind the git entries, so a later change can be shown by name. Written first: the baseline file is what says both are there.
    const settings = await sharedGitSettings(git, repo.path);
    if (settings.ok) writeItemFile(itemId, GIT_SETTINGS_FILE, `${JSON.stringify(settings.value)}\n`);
    writeItemFile(itemId, BASELINE_FILE, `${JSON.stringify(entries)}\n`);
    return ok({ entries, settings: settings.ok ? settings.value : undefined });
  };

  /**
   * After setup passed at Start: records the index flags, and what setup did that is not the
   * agent's work. Nothing but setup has run in the worktree, so every file it differs from the base
   * commit by is setup's; each is kept with the blob setup left, so `stage` takes it out of the
   * item's tree for as long as it is still that. The shared git config and hooks setup changed are
   * listed as Finish lists them. Undefined when setup did neither.
   */
  const setupWork = async (itemId: ItemId, repo: Repo, worktree: Worktree, before: { entries: SteeringEntry[]; settings: GitSettings | undefined }): Promise<Result<SetupWrote | undefined, string>> => {
    // The paths git's index flags hide from `add` at Start (a sparse checkout, say): staging keeps those as the base commit has them while no file is there.
    const flagged = await git.indexBits(worktree.path);
    if (!flagged.ok) return err(flagged.error.message);
    writeItemFile(itemId, INDEX_BITS_FILE, `${JSON.stringify(flagged.value.paths)}\n`);
    // What each submodule folder holds now (nothing is spawned when there is none): `stage` fails the step when a folder differs later, as no change inside it can be committed.
    const folders = await git.submoduleStates(worktree.path, flagged.value.gitlinks);
    if (!folders.ok) return err(folders.error.message);
    writeItemFile(itemId, SUBMODULE_FOLDERS_FILE, submoduleFoldersText(folders.value));
    const hashes = await sharedGitHashes(git, repo.path);
    if (!hashes.ok) return err(hashes.error.message);
    const changed = steeringChanges(sharedEntries(before.entries), sharedEntries(steeringEntries(hashes.value, worktree.branch)));
    let gitChanges: GitChange[] = [];
    if (changed.length > 0) {
      const after = await sharedGitSettings(git, repo.path);
      gitChanges = scrubGitChanges(describeGitChanges(changed, before.settings, after.ok ? after.value : undefined), repo);
    }
    // A tree that cannot be staged or read here is not an error of its own: the item stages again before it uses a tree, and says why then.
    let written: TreeChange[] = [];
    const staged = await stage(itemId, worktree, { setupFiles: false });
    if (!staged.ok) deps.log?.(`item ${itemId}: cannot tell what setup wrote: ${staged.error.message}`);
    else {
      const changes = await git.diffTreeRaw(worktree.path, worktree.baseCommit, staged.value);
      if (changes.ok) written = changes.value;
      else deps.log?.(`item ${itemId}: cannot tell what setup wrote: ${changes.error.message}`);
    }
    writeItemFile(itemId, SETUP_FILES_FILE, `${JSON.stringify(written.map((w) => [w.path, w.newMode, w.newBlob]))}\n`);
    if (written.length === 0 && gitChanges.length === 0) return ok(undefined);
    const files = written.slice(0, SETUP_FILES_LISTED).map((w) => cutText(w.path, 300));
    return ok({ files, ...(written.length > files.length && { moreFiles: written.length - files.length }), git: gitChanges.slice(0, 30) });
  };

  /** The files setup wrote at Start, by path; none when the item has no record of them. */
  const setupFilesOf = (itemId: ItemId): Promise<Map<string, SetupFile>> => readSetupFiles(itemPath(itemId, SETUP_FILES_FILE), (text) => deps.log?.(`item ${itemId}: ${text}`));

  /**
   * `stageItem` with the paths that were flagged at Start and the files setup wrote; the item's own
   * record of them, never the worktree's.
   */
  const stage = async (itemId: ItemId, worktree: Worktree, options: { setupFiles?: boolean } = {}): Promise<Result<string, CommitError>> => {
    // A repo that was sparse at Start can list a very large number of paths: no small cap here.
    const read = await readTextFile(itemPath(itemId, INDEX_BITS_FILE), { maxBytes: INDEX_BITS_MAX_BYTES });
    const parsed = read.ok ? parseJsonLine(read.value.trim()) : undefined;
    const flagged = parsed?.ok === true ? parsed.value : undefined;
    if (!Array.isArray(flagged) || !flagged.every((path) => typeof path === "string")) {
      return err({ reason: "index-bits", message: "the item has no readable record of the index flags it started with, and a retry cannot make one: stop this item and start it again" });
    }
    // No readable record fails staging when the repo has a submodule, as a missing index record does.
    const atStart = await readSubmoduleFolders(itemPath(itemId, SUBMODULE_FOLDERS_FILE));
    return stageItem(git, worktree.path, worktree.baseCommit, new Set(flagged as string[]), options.setupFiles === false ? undefined : await setupFilesOf(itemId), { atStart, under: worktree.folder });
  };

  /**
   * Takes the state of the submodule folders again (`only` those paths when given), after commands
   * that Tokama ran itself (setup, the checks): what they wrote there is no agent's change. After
   * the checks, the stage before them has already compared the folders with the record, so an
   * agent's change never gets into the new one; before the stage, the caller passes the folders it
   * found unchanged (`unchangedFolders`) and the agent's changes stay in the old record.
   */
  const retakeSubmodules = async (itemId: ItemId, worktree: Worktree, only?: ReadonlySet<string>): Promise<Result<void, string>> => {
    const known = await readSubmoduleFolders(itemPath(itemId, SUBMODULE_FOLDERS_FILE));
    if (known === undefined || known.size === 0) return ok(undefined);
    const paths = [...known.keys()].filter((path) => only === undefined || only.has(path));
    if (paths.length === 0) return ok(undefined);
    const states = await git.submoduleStates(worktree.path, paths);
    if (!states.ok) return err(states.error.message);
    for (const { path, state } of states.value) known.set(path, state);
    writeItemFile(itemId, SUBMODULE_FOLDERS_FILE, submoduleFoldersText([...known].map(([path, state]) => ({ path, state }))));
    return ok(undefined);
  };

  /** The submodule folders that are as the record has them, so before a setup run nothing in them is an agent's change that setup could hide. */
  const unchangedFolders = async (itemId: ItemId, worktree: Worktree): Promise<Result<Set<string>, string>> => {
    const known = await readSubmoduleFolders(itemPath(itemId, SUBMODULE_FOLDERS_FILE));
    if (known === undefined || known.size === 0) return ok(new Set());
    const states = await git.submoduleStates(worktree.path, [...known.keys()]);
    if (!states.ok) return err(states.error.message);
    return ok(new Set(states.value.filter(({ path, state }) => known.get(path) === state).map(({ path }) => path)));
  };

  /**
   * When the worktree differs from `tree` only by files that setup wrote and that are still as setup
   * left them: the full tree (setup's files in) and their paths. Undefined when nothing differs,
   * when anything else does, or when a tree cannot be read.
   */
  const onlySetupFilesDiffer = async (itemId: ItemId, worktree: Worktree, tree: string): Promise<{ tree: string; paths: string[] } | undefined> => {
    const full = await stage(itemId, worktree, { setupFiles: false });
    if (!full.ok || full.value === tree) return undefined;
    const changes = await git.diffTreeRaw(worktree.path, tree, full.value);
    if (!changes.ok || changes.value.length === 0) return undefined;
    const setupFiles = await setupFilesOf(itemId);
    if (!changes.value.every((c) => setupFiles.get(c.path)?.blob === c.newBlob && setupFiles.get(c.path)?.mode === c.newMode)) return undefined;
    return { tree: full.value, paths: changes.value.map((c) => c.path) };
  };

  /**
   * Puts the worktree back to the tree it had before a step that may not edit, when the step's
   * commands changed it: the files are restored and listed in the attempt's folder. Ignored files
   * (caches, `node_modules`) are not touched. Replies with how many files differed; a restore that
   * does not give back exactly the tree before is an error, never a silent pass.
   */
  const discardWrites = async (itemId: ItemId, worktree: Worktree, before: string, listFile: string): Promise<Result<number, string>> => {
    const after = await stage(itemId, worktree);
    if (!after.ok) return err(after.error.message);
    if (after.value === before) return ok(0);
    const changes = await git.diffTreeRaw(worktree.path, before, after.value);
    if (!changes.ok) return err(changes.error.message);
    const restored = await git.restoreTree(worktree.path, after.value, before);
    if (!restored.ok) return err(restored.error.message);
    const again = await stage(itemId, worktree);
    if (!again.ok) return err(again.error.message);
    if (again.value !== before) return err("the files still differ after they were put back");
    writeItemFile(itemId, listFile, changes.value.map((change) => `${change.path}\n`).join(""));
    return ok(changes.value.length);
  };

  /**
   * Stops the item when the worktree's `.git` file no longer points to this repo, or the item
   * branch moved off its base commit. Git config and hooks may change during the item: Finish
   * lists those changes. The pointer is read before the loop stages, reads or commits in the worktree.
   */
  const intact = async (ctx: Context, worktree: Worktree, options: { branchMayMove?: boolean; afterChecks?: readonly string[] } = {}): Promise<Next | undefined> => {
    const stop = (text: string): Next => ({ kind: "end", outcome: "failed", detail: `Stopped: ${text}` });
    // An item with no repo has no worktree to move.
    if (ctx.repo === undefined) return undefined;
    // After the checks the stop names them: one of those commands did it.
    const during = whileChecks(options.afterChecks ?? []);
    if (!(await pointsHome(git, ctx.repo.path, worktree.path))) return stop(`the worktree's .git file no longer points to this repo${during}.`);
    if (options.branchMayMove !== true) {
      const tip = await git.revParse(worktree.path, `refs/heads/${worktree.branch}`);
      if (!tip.ok || tip.value !== worktree.baseCommit) return stop(during === "" ? `the item branch ${worktree.branch} moved off its base commit.` : `the item branch ${worktree.branch} moved${during}.`);
    }
    return undefined;
  };

  /**
   * Starts (or restarts) the attempt's list of the repo's branches and tags: before the agent's
   * call, and again before the checks, so the time the engineer took to answer a question does not
   * count against the step. An item that reads other repos lists each of those repos too: an agent
   * command in a read-only copy can write that repo's refs.
   */
  const watchRefs = async (item: StoredItem, stepId: StepId, attempt: number, repoPath: string, ownBranch: string): Promise<Next | undefined> => {
    closeWatches(item.id);
    const targets: Array<{ readonly repoId?: RepoId; readonly path: string; readonly ownBranch?: string }> = [{ path: repoPath, ownBranch }];
    for (const read of item.reads ?? []) {
      const other = deps.repo(read.repoId);
      if (other === undefined) return runFailed(item, stepId, attempt, "crash", `Repo ${read.repoId} is not set up on this machine. Add it, then retry.`);
      targets.push({ repoId: read.repoId, path: other.path });
    }
    const watches: Array<{ readonly repoId?: RepoId; readonly watch: RefWatch }> = [];
    for (const target of targets) {
      const watch = await refLedger.watch(target.path, target.ownBranch);
      if (!watch.ok) {
        for (const { watch: opened } of watches) opened.close();
        return runFailed(item, stepId, attempt, "crash", `Cannot read the branches and tags of ${target.repoId === undefined ? "the repo" : `repo ${target.repoId}`}: ${watch.error}`);
      }
      watches.push({ ...(target.repoId !== undefined && { repoId: target.repoId }), watch: watch.value });
    }
    refWatches.set(item.id, { stepId, attempt, watches });
    return undefined;
  };

  /**
   * Stops the attempt when a branch or tag of other work changed in the item's own repo since its
   * list was taken (the agent's call, or setup and checks it wrote code for); nothing is undone.
   * Retry step is offered. A change in a repo the item only reads does not stop it: the attempt
   * records it, and the result card shows it.
   */
  const refsMoved = async (item: StoredItem, stepId: StepId, attempt: number, said?: Said, commands: readonly string[] = []): Promise<Next | undefined> => {
    const watched = refWatches.get(item.id);
    if (watched === undefined || watched.stepId !== stepId || watched.attempt !== attempt) return undefined;
    // The item's own repo goes last: its stop ends the attempt, which takes what was recorded for it until then.
    for (const { repoId, watch } of [...watched.watches].sort((a, b) => Number(a.repoId === undefined) - Number(b.repoId === undefined))) {
      const moved = await watch.moved();
      if (repoId === undefined) {
        if (!moved.ok) return runFailed(item, stepId, attempt, "crash", `Cannot read the branches and tags of the repo: ${moved.error}`, undefined, said);
        if (moved.value.length > 0) return runFailed(item, stepId, attempt, "crash", duringChecks(movedRefsText(moved.value), commands), undefined, said);
      } else if (!moved.ok) {
        deps.log?.(`item ${item.id}: the branches and tags of repo ${repoId} could not be read: ${moved.error}`);
      } else if (moved.value.length > 0) {
        const key = cutKey(item.id, stepId, attempt);
        const seen = readRefAttempts.get(key) ?? new Map<RepoId, string[]>();
        // The same change is seen again at each look of the attempt: it is kept once.
        seen.set(repoId, [...new Set([...(seen.get(repoId) ?? []), ...moved.value])]);
        readRefAttempts.set(key, seen);
      }
    }
    return undefined;
  };

  /**
   * Asks about objects whose content does not hash to their id: an agent can write other content
   * at the path of an object, and git does not notice, so the diff shown would not be the change
   * committed. No tree is on the question, so no diff is shown. Check again reads them again and
   * runs no agent (see `nextAfter`); nothing is repaired here.
   */
  const askForged = (ctx: Context, forged: readonly ForgedObject[]): Next => {
    // The sentence that says what to do comes before the list: a question holds DETAIL_MAX characters, and the list is what gives way.
    const head = "The objects behind the change do not match their ids, so the diff may not be the change committed. Run git fsck in the repo to list them; Tokama does not repair them.";
    const listed: string[] = [];
    let room = DETAIL_MAX - head.length - "\nand 99999 more".length;
    for (const object of forged.slice(0, FORGED_LISTED)) {
      const line = `${object.kind} ${object.id.slice(0, 12)} ${cutText(object.path, 100)}${object.why === "missing" ? " (missing)" : ""}`;
      if (line.length + 1 > room) break;
      listed.push(line);
      room -= line.length + 1;
    }
    const text = [head, ...listed, ...(forged.length > listed.length ? [`and ${forged.length - listed.length} more`] : [])].join("\n");
    // An attempt still open (the agent has run) keeps its place: Check again continues it, with no new agent call.
    append(ctx.item.id, [decision("tamper", openAttempt(store.get(ctx.item.id)!)?.step.id, [CHECK_AGAIN, STOP], text)]);
    return WAIT;
  };

  /**
   * Staging failed. When git says an object failed its hash (`read-tree` of a base commit or tree that was forged),
   * that is the question about objects, not a fault to retry; any other failure goes on as `otherwise` says.
   */
  const stageFailed = (ctx: Context, message: string, otherwise: () => Next): Next => (/hash mismatch/.test(message) ? askForged(ctx, []) : otherwise());

  /**
   * Compares a staged tree with the base commit, checks that every object the comparison reads
   * hashes to its id, and writes the protected paths the tree changes to the item's files. A diff
   * that cannot be read fails; objects that do not match ask (see `askForged`).
   */
  const recordTree = async (ctx: Context, worktree: Worktree, tree: string, fail: (text: string) => Next): Promise<Next | undefined> => {
    const checked = await checkTree(ctx, worktree, tree, fail);
    return "next" in checked ? checked.next : undefined;
  };

  /**
   * `recordTree` that also reads what is shown about the tree (the file list and its summary, a
   * diff) with `read`, on a view that holds only the objects that were hashed: what the engineer or
   * a reviewing agent is shown is then computed from the bytes that were checked, not from whichever
   * copy of an object git finds first. `next` is what the loop does instead of showing it.
   */
  const checkTree = async <T>(ctx: Context, worktree: Worktree, tree: string, fail: (text: string) => Next, read?: (view: GitView) => Promise<T>): Promise<{ next: Next } | { value: T | undefined }> => {
    const changes = await git.diffTreeChecked(worktree.path, worktree.baseCommit, tree, read);
    if (!changes.ok) return { next: fail(`Cannot compare the changes with the base commit: ${changes.error.message}`) };
    if (changes.value.forged.length > 0) return { next: askForged(ctx, changes.value.forged) };
    const findings = protectedInTree(changes.value.changes);
    if (findings.length > 0) writeItemFile(ctx.item.id, `protected-${tree.slice(0, 12)}.txt`, `${describeFindings(findings)}\n`);
    return { value: changes.value.read };
  };

  /** The engineer answered a question about exactly this tree with this choice. */
  const treeAnswered = (item: StoredItem, tree: string, choiceId: string) =>
    item.decisions.some((d) => d.kind === "tamper" && d.tree === tree && d.resolved?.choice === choiceId);

  const changedPaths = async (worktree: Worktree, from: string, to: string) => {
    const changes = await git.diffTreeRaw(worktree.path, from, to);
    return changes.ok ? changes.value.map((c) => c.path).join("\n") : "(cannot list them)";
  };

  /** The latest attempt that recorded a tree: the one the checks passed on, or a reviewer approved. */
  const lastTree = (item: StoredItem): AttemptRecord | undefined => {
    let found: AttemptRecord | undefined;
    for (const attempt of item.steps.flatMap((s) => s.attempts)) {
      if (attempt.tree !== undefined && attempt.endedAt !== undefined && (found === undefined || attempt.endedAt >= found.endedAt!)) found = attempt;
    }
    return found;
  };

  // ---- start ------------------------------------------------------------------------------

  const begin = async (item: StoredItem, signal: AbortSignal): Promise<Next> => {
    const ctx = contextOf(item);
    if (isNext(ctx)) return ctx;
    const { workflow, repo } = ctx;
    if (repo === undefined) {
      // An item with no repo: its own empty folder is made (once: a start that crashed after making it reuses it), and the first step starts. No worktree, branch, baseline or setup.
      if (deps.scratchRoot === undefined) return askRunFailure(item, "Items with no repo cannot run: this engine has no scratch folder set up.");
      const made = await createScratchFolder(deps.scratchRoot, item.id);
      if (!made.ok) return askRunFailure(item, `Cannot make the item's scratch folder: ${detail(made.error.message)}`);
      const first = workflow.steps[0]!.id;
      append(item.id, [{ type: "step_started", stepId: first }]);
      return { kind: "attempt", stepId: first };
    }
    // With "Commit by itself" on, the last step waits for the repo's checks; a repo that lists none is allowed there, and the step passes after the agent.
    const bareLast = item.commitByItself === true ? workflow.steps.at(-1)?.id : undefined;
    const unchecked = workflow.steps.find((step) => step.doneWhen === "checks pass" && step.id !== bareLast && checkCommands(ctx, step).length === 0);
    if (unchecked !== undefined) {
      return askRunFailure(item, `Step ${unchecked.name} runs the repo's checks, and repo ${repo.id} lists none. Add checks to the repo's settings, then check again.`, "Check again");
    }
    let current = ctx;
    if (item.worktrees.length === 0) {
      // An item that reads several repos works in its own folder: its worktree and the copies sit side by side in it.
      const place = item.reads === undefined ? {} : { subfolder: repo.id };
      const make = () => refLedger.around(repo.path, [branchRef(itemBranch(item.id))], () => createWorktree(git, repo, item.id, place));
      let created = await make();
      // A start that crashed after making the worktree: nothing has run in it yet, so it is reused.
      // One that stopped before its checkout is removed by the finder, and made again here.
      if (!created.ok && created.error.reason === "exists") {
        // The finder may delete the half-made branch, so it runs inside the ledger as `make` does.
        const found = await refLedger.around(repo.path, [branchRef(itemBranch(item.id))], () => findItemWorktree(git, repo, item.id, place));
        if (found.ok && found.value !== undefined) created = ok(found.value);
        else if (found.ok) created = await make();
        else created = found;
      }
      if (!created.ok) return askRunFailure(item, `Cannot create the worktree: ${created.error.message}`);
      const { branch, folder, baseCommit } = created.value;
      // Where origin pushes now, before any agent runs: Open PR pushes only there.
      const pushUrl = await originPushUrl(git, repo.path);
      const recordedUrl = pushUrl.ok ? pushUrl.value : undefined;
      current = {
        ...ctx,
        item: append(item.id, [
          { type: "worktree_added", repoId: repo.id, branch, dir: folder, baseCommit, ...(item.reads !== undefined && { baseBranch: repo.baseBranch }), ...(recordedUrl !== undefined && { pushUrl: recordedUrl }) },
        ]),
      };
    }
    let worktree = worktreeOf(current);
    if (worktree === undefined) return { kind: "end", outcome: "failed", detail: "The item's worktree has no recorded base commit." };
    // The read-only copies, at the commits fixed at Start, before anything runs.
    const copies = await copiesGate(current, worktree, { remake: true, problem: (text) => askRunFailure(item, text) });
    if (copies !== undefined) return copies;
    current = { ...current, item: store.get(item.id)! };
    // Once recorded, the baseline is never taken again.
    const recorded = worktree.protectedDigest !== undefined;
    if (recorded) {
      const before = await intact(current, worktree);
      if (before !== undefined) return before;
    }
    // Before setup, so what setup writes in git's config (husky's core.hooksPath) is told apart from what the agent does later.
    let before: { entries: SteeringEntry[]; settings: GitSettings | undefined } | undefined;
    if (!recorded) {
      const taken = await baselineBeforeSetup(item.id, repo, worktree);
      if (!taken.ok) return askRunFailure(current.item, `Cannot read the repo's git config and hooks: ${taken.error}`);
      before = taken.value;
    }
    const setupCommand = setupOf(current);
    if (setupCommand !== undefined) {
      const setupLog = nextSetupLog(item.id, "");
      const setup = await runOne(deps.runner, setupCommand, worktree.path, signal, itemPath(item.id, setupLog));
      if (signal.aborted) return WAIT;
      if (recorded) {
        const after = await intact(current, worktree);
        if (after !== undefined) return after;
      }
      // No attempt exists yet: what setup stopped is kept for the first step's attempt 1.
      const setupSweep = sweepProblem(item.id, setup, { stepId: workflow.steps[0]!.id, attempt: 1, during: "setup", command: setupCommand });
      if (setupSweep !== undefined) return askRunFailure(item, setupSweep);
      if (setup.outcome !== "passed") {
        // Before any step ran: no attempt exists, so only Run setup again (which begins again) and Stop are offered.
        const text = `Setup failed before ${workflow.steps[0]!.name} started. ${commandFailure(setup)} Its output is in the item's ${setupLog}.`;
        append(item.id, [decision("run_failure", undefined, [choice(RETRY.id, "Run setup again"), STOP], text, { setupFailed: setupFailureOf(setup, "start", 0) })]);
        return WAIT;
      }
    }
    if (before !== undefined) {
      // After setup, so what it wrote (an install's lockfile) and changed (husky's core.hooksPath) is told apart from the agent's work, and said once.
      const wrote = await setupWork(item.id, repo, worktree, before);
      if (!wrote.ok) return askRunFailure(current.item, `Cannot read the repo's git config and hooks: ${wrote.error}`);
      const digest = digestOf(before.entries);
      current = { ...current, item: append(item.id, [{ type: "baseline_recorded", repoId: repo.id, protectedDigest: digest, ...(wrote.value !== undefined && { setup: wrote.value }) }]) };
      worktree = { ...worktree, protectedDigest: digest };
      // Setup may not move the item branch.
      const settled = await intact(current, worktree);
      if (settled !== undefined) return settled;
    }
    const first = workflow.steps[0]!.id;
    append(item.id, [{ type: "step_started", stepId: first }]);
    return { kind: "attempt", stepId: first };
  };

  // ---- before an attempt: budget, limit; a reviewer's tree ---------------------------------

  /** "End: no action needed" for the questions that offer it. An item with no repo gets none: its end must be followed by Discard, which the end path does not leave room for. */
  const noAction = (ctx: Context): readonly DecisionChoice[] => (ctx.scratch === undefined ? [NO_ACTION] : []);

  const beforeAttempt = (ctx: Context, stepId: StepId): Next | undefined => {
    const { item, workflow } = ctx;
    const step = stepDef(workflow, stepId);
    // A follow-up about findings uses no attempt. On a finished item it uses no time budget either: the item never comes back to Needs you for it. On the waiting card of an investigation the budget still holds.
    const followUp = replyTo(item, stepId)?.attempt.result === "passed";
    if (followUp && step.doneWhen !== "you approve") return undefined;
    if (workflow.budget !== undefined) {
      const budgetMs = workflow.budget.timeMinutes * 60_000;
      if (budgetUsedMs(item, clock.now()) >= budgetAllowedMs(item, budgetMs)) {
        append(item.id, [decision("budget", stepId, [CONTINUE, STOP], `The item used its time budget. Continue for another ${workflow.budget.timeMinutes} min, or stop.`)]);
        return WAIT;
      }
    }
    if (followUp) return undefined;
    const limit = attemptLimit(item, storedStep(item, stepId), step.maxAttempts);
    if (countedAttempts(storedStep(item, stepId)) >= limit) {
      append(item.id, [decision("after_failure", stepId, [ONE_MORE, ...noAction(ctx), STOP], `Step ${step.name} reached its limit of ${limit} attempts.`)]);
      return WAIT;
    }
    return undefined;
  };

  /**
   * The tree a reviewer reviews: the last recorded one, or the worktree staged now when none is.
   * When the worktree no longer matches the recorded tree (a check rewrote files after the tree was
   * fixed), the engineer decides first.
   */
  const reviewTree = async (ctx: Context, stepId: StepId): Promise<Next | string> => {
    const worktree = worktreeOf(ctx)!;
    const gate = await intact(ctx, worktree);
    if (gate !== undefined) return gate;
    const staged = await stage(ctx.item.id, worktree);
    if (!staged.ok) return stageFailed(ctx, staged.error.message, () => askRunFailure(ctx.item, `Cannot stage the changes for the review: ${staged.error.message}`));
    const recorded = lastTree(ctx.item)?.tree;
    if (recorded === undefined) {
      return (await recordTree(ctx, worktree, staged.value, (text) => askRunFailure(ctx.item, text))) ?? staged.value;
    }
    if (staged.value !== recorded && !treeAnswered(ctx.item, staged.value, USE_RECORDED.id)) {
      const text = `The worktree changed after the checks; the reviewer reviews only the checked tree. Changed:\n${await changedPaths(worktree, recorded, staged.value)}`;
      append(ctx.item.id, [decision("tamper", stepId, [USE_RECORDED, STOP], text, { tree: staged.value })]);
      return WAIT;
    }
    // The tree was checked when it was recorded; the reviewer is about to read it, so its objects are hashed again before the attempt starts.
    return (await recordTree(ctx, worktree, recorded, (text) => askRunFailure(ctx.item, text))) ?? recorded;
  };

  // ---- one attempt --------------------------------------------------------------------------

  /** The latest attempt of the item that ended and whose run did not fail: its result is what the next attempt starts from. */
  const latestJudged = (item: StoredItem): { step: StoredStep; attempt: AttemptRecord } | undefined => {
    let latest: { step: StoredStep; attempt: AttemptRecord } | undefined;
    for (const step of item.steps) {
      for (const attempt of step.attempts) {
        if (attempt.endedAt === undefined || !countsAsRun(attempt)) continue;
        if (latest === undefined || attempt.endedAt >= latest.attempt.endedAt!) latest = { step, attempt };
      }
    }
    return latest;
  };

  /**
   * Why the step's next attempt runs, from what feedback it is given: its first counted run, failed
   * checks, a reviewer's changes or the engineer's Request changes note. Absent when none of them
   * explains it (a retry the engineer asked for).
   */
  const whyOf = (ctx: Context, stepId: StepId): AttemptWhy | undefined => {
    if (!storedStep(ctx.item, stepId).attempts.some(countsAsRun)) return "first";
    const latest = latestJudged(ctx.item);
    if (latest === undefined) return undefined;
    if (latest.attempt.result === "passed") return changesAsked(ctx.item, latest.step.id, latest.attempt) === undefined ? undefined : "your_note";
    if (latest.attempt.result !== "failed") return undefined;
    if (latest.attempt.setup?.passed === false) return "setup_failed";
    return stepDef(ctx.workflow, latest.step.id).doneWhen === "reviewer approves" ? "changes_requested" : "checks_failed";
  };

  /** Whether an attempt of the step before this one counted as a run: from then on the agent is asked for the whole change. */
  const ranBefore = (item: StoredItem, stepId: StepId, attempt: number): boolean => storedStep(item, stepId).attempts.some((a) => a.attempt < attempt && countsAsRun(a));

  /**
   * The tree the agent of an attempt left, and what it changed since the latest attempt before it
   * that recorded a tree (the base commit when there is none). This is accounting: a tree or a
   * diff that cannot be read leaves the figure out and never fails the attempt. Returns the tree
   * it staged, or undefined when there is none.
   */
  const measureEnd = async (ctx: Context, stepId: StepId, attempt: number): Promise<string | undefined> => {
    const worktree = worktreeOf(ctx);
    if (worktree === undefined) return undefined;
    const staged = await stage(ctx.item.id, worktree);
    if (!staged.ok) {
      deps.log?.(`item ${ctx.item.id}: the tree of step ${stepId} attempt ${attempt} was not read: ${staged.error.message}`);
      return undefined;
    }
    let before: AttemptRecord | undefined;
    for (const attemptRecord of ctx.item.steps.flatMap((s) => s.attempts)) {
      if (attemptRecord.endTree !== undefined && attemptRecord.result !== "run_failed" && attemptRecord.endedAt !== undefined && (before === undefined || attemptRecord.endedAt >= before.endedAt!)) before = attemptRecord;
    }
    const changes = await git.diffFiles(worktree.path, before?.endTree ?? worktree.baseCommit, staged.value);
    if (!changes.ok) deps.log?.(`item ${ctx.item.id}: the change of step ${stepId} attempt ${attempt} was not counted: ${changes.error.message}`);
    // A file list that is empty says "nothing changed" only when the two trees are the same one.
    let counted = changes.ok;
    if (changes.ok && changes.value.length === 0) {
      const from = before?.endTree !== undefined ? { ok: true as const, value: before.endTree } : await git.revParse(worktree.path, `${worktree.baseCommit}^{tree}`);
      counted = from.ok && from.value === staged.value;
    }
    endings.set(cutKey(ctx.item.id, stepId, attempt), { endTree: staged.value, ...(changes.ok && counted && { delta: deltaOf(changes.value) }) });
    return staged.value;
  };

  /** The work feedback for the next attempt: what the latest finished attempt of the item said, if it failed its work. */
  /**
   * The reply the engineer read, as the drawer shows it: the first `MAX_STEP_OUTPUT_BYTES` of the
   * saved reply, without its headline block (a NO_CHANGE line there would tell a "Build anyway"
   * run to say it again). A longer reply says how long it is. Absent when it cannot be read.
   */
  const previousReplyOf = async (itemId: ItemId, stepId: StepId, attempt: number, planAsked: boolean, asked: BlockKind): Promise<{ text: string; cutFromBytes?: number } | undefined> => {
    const path = itemPath(itemId, `${attemptDir(stepId, attempt)}/agent.txt`);
    const read = await readTextHead(path, { maxBytes: MAX_STEP_OUTPUT_BYTES, replaceInvalid: true });
    if (!read.ok) return undefined;
    const text = withoutHeadlineBlock(read.value.text, planAsked, asked).trim();
    if (text === "") return undefined;
    if (!read.value.truncated) return { text };
    const size = await readTextTail(path, { maxBytes: 1, maxLines: 1, countLinesUpTo: 0 });
    return size.ok ? { text, cutFromBytes: size.value.totalBytes } : { text };
  };

  /**
   * What the next attempt is told when the latest ended attempt of the item stopped because a
   * submodule folder changed: the folder as the agent sees it (relative to the worktree) and what
   * to do about it. Undefined when any attempt ended after it (an undone edit makes the text stale),
   * or when its step is a reviewer step, which cannot act on it.
   */
  const stageFailureText = (ctx: Context): string | undefined => {
    let latest: { stepId: StepId; endedAt: number; detail: string | undefined } | undefined;
    for (const step of ctx.item.steps) {
      for (const attempt of step.attempts) {
        if (attempt.endedAt === undefined) continue;
        if (latest === undefined || attempt.endedAt >= latest.endedAt) latest = { stepId: step.id, endedAt: attempt.endedAt, detail: attempt.result === "run_failed" ? attempt.detail : undefined };
      }
    }
    const detail = latest?.detail;
    if (latest === undefined || detail === undefined || !detail.includes(SUBMODULE_CHANGED_MARK)) return undefined;
    if (stepDef(ctx.workflow, latest.stepId).doneWhen === "reviewer approves") return undefined;
    const folder = worktreeOf(ctx)?.folder;
    const text = detail.replace(/^Cannot (?:stage|discard)[^:]*: /, "").replace(/, or Stop$/, ".");
    return `Cannot stage the changes: ${folder === undefined ? text : text.replaceAll(`${folder}/`, "")}`;
  };

  const feedbackFor = async (ctx: Context): Promise<{ lastCheckOutput?: string; previousReply?: { text: string; cutFromBytes?: number }; feedback?: { fromStepId: StepId; text: string } } | undefined> => {
    const latest = latestJudged(ctx.item);
    // A step that could not be staged for a change in a submodule folder tells its next attempt why, as a failed check does: the engineer's Retry does not say it.
    const stageFailure = stageFailureText(ctx);
    if (stageFailure !== undefined) return { lastCheckOutput: stageFailure };
    if (latest === undefined) return undefined;
    if (latest.attempt.result === "passed") {
      const note = changesAsked(ctx.item, latest.step.id, latest.attempt);
      // A step you approve runs the checks before it asks and does not stop on a failure: the engineer's note goes with the failed output.
      const output = latest.attempt.checks.some((check) => !check.passed) ? await readItemFile(ctx.item.id, `${attemptDir(latest.step.id, latest.attempt.attempt)}/feedback.txt`) : undefined;
      if (note === undefined && output === undefined) return undefined;
      // The note is about the reply the engineer just read: the new session gets that reply too.
      // As the engineer read it, without the headline block: its NO_CHANGE line would tell a "Build anyway" run to say it again.
      const step = stepDef(ctx.workflow, latest.step.id);
      const previous = note === undefined ? undefined : await previousReplyOf(ctx.item.id, latest.step.id, latest.attempt.attempt, plansWanted(ctx.workflow, step), blockKindOf(ctx.workflow, step));
      return { ...(previous !== undefined && { previousReply: previous }), ...(note !== undefined && { feedback: { fromStepId: latest.step.id, text: `You asked for changes:\n${note}` } }), ...(output !== undefined && { lastCheckOutput: output }) };
    }
    if (latest.attempt.result !== "failed") return undefined;
    const text = await readItemFile(ctx.item.id, `${attemptDir(latest.step.id, latest.attempt.attempt)}/feedback.txt`);
    if (text === undefined) return undefined;
    return stepDef(ctx.workflow, latest.step.id).doneWhen === "reviewer approves" ? { feedback: { fromStepId: latest.step.id, text } } : { lastCheckOutput: text };
  };

  /** The note of a Request changes answer to the approval asked after this attempt. */
  const changesAsked = (item: StoredItem, stepId: StepId, attempt: AttemptRecord): string | undefined =>
    item.decisions.findLast((d) => d.kind === "plan_approval" && d.stepId === stepId && d.askedAt >= attempt.endedAt! && d.resolved?.choice === REQUEST_CHANGES.id)?.resolved?.note;

  /** `{{ <step>.summary }}`: the final reply of the step's latest passed attempt, for each step this one sees. */
  const resultsFor = async (ctx: Context, step: WorkflowStepDef): Promise<StepResults> => {
    const results: Record<string, Record<string, string>> = {};
    for (const seen of step.sees) {
      const passed = storedStep(ctx.item, seen).attempts.findLast((a) => a.result === "passed");
      const reply = passed === undefined ? undefined : await readItemFile(ctx.item.id, `${attemptDir(seen, passed.attempt)}/agent.txt`);
      if (reply !== undefined) results[seen] = { summary: reply };
    }
    return results;
  };

  /**
   * The end of a check's saved output, as text for a prompt: read, terminal codes out, our folders
   * hidden and secrets scrubbed, and only then cut to its last whole lines, so a cut inside a
   * secret cannot leave the rest of it.
   */
  const outputTail = async (itemId: ItemId, file: string, maxBytes: number): Promise<string> => {
    if (maxBytes < MIN_CHECK_TAIL_BYTES) return "";
    const read = await readTextTail(itemPath(itemId, file), { maxBytes: SETUP_FEEDBACK_READ_BYTES, maxLines: 5000, countLinesUpTo: 0 });
    if (!read.ok) return "(the output could not be read)";
    const kept: string[] = [];
    let bytes = 0;
    const all = scrubTokens(scrub(terminalText(read.value.text))).trimEnd().split("\n");
    for (const line of all.reverse()) {
      bytes += Buffer.byteLength(line, "utf8") + 1;
      if (bytes > maxBytes) break;
      kept.unshift(line);
    }
    // Cut by the read (size or line limit) or by the share of this check: either way the output is not whole.
    return read.value.truncated || kept.length < all.length ? ["(earlier output cut)", ...kept].join("\n") : kept.join("\n");
  };

  /**
   * For a reviewer: each command of the last passed check run of the step it reviews, with its
   * outcome and the end of its output. The prompt builder sends it under the step's data rule,
   * like the diff. The commands are kept whole: the output of each check gets an equal part of
   * what is left of the block's size, so the prompt's own cut never takes a command line. Left out
   * unless the checked tree is the tree reviewed, so a step that changed files after the checks
   * never gets them claimed for its tree.
   */
  const checkSummaryFor = async (ctx: Context, step: WorkflowStepDef, reviewed: string | undefined): Promise<string | undefined> => {
    const beforeCommit = checksBeforeCommitStep(ctx.workflow);
    // The step before the commit counts only when it ran checks of its own (a repo with none runs nothing there).
    const ranChecks = (s: WorkflowStepDef) => (storedStep(ctx.item, s.id).attempts.findLast((a) => a.result === "passed")?.checks.length ?? 0) > 0;
    const checked = reviewedSteps(ctx.workflow, ctx.workflow.steps.indexOf(step)).findLast((s) => s.doneWhen === "checks pass" || (s.id === beforeCommit?.id && ranChecks(s)));
    const attempt = checked === undefined ? undefined : storedStep(ctx.item, checked.id).attempts.findLast((a) => a.result === "passed");
    if (checked === undefined || attempt === undefined || attempt.checks.length === 0 || attempt.tree === undefined || attempt.tree !== reviewed) return undefined;
    const header = `Checks of step ${checked.name} on the tree you review:`;
    const heads = attempt.checks.map((c) => `$ ${c.command} (${c.passed ? "passed" : c.exitCode === null ? "stopped" : `exit ${c.exitCode}`})`);
    const spare = CHECK_OUTPUT_MAX_BYTES - CHECK_BLOCK_MARGIN_BYTES - Buffer.byteLength([header, ...heads].join("\n"), "utf8");
    const each = Math.floor(spare / attempt.checks.length) - 1;
    const parts = await Promise.all(
      attempt.checks.map(async (c, at) => {
        const output = c.outputFile === undefined ? "" : await outputTail(ctx.item.id, c.outputFile, each);
        return output === "" ? heads[at]! : `${heads[at]}\n${output}`;
      }),
    );
    return `${header}\n${parts.join("\n")}`;
  };

  /**
   * The engineer's answer to the question the step's latest attempt asked, or the note sent after
   * it changed nothing, while no attempt has started since: that attempt and the words. The next
   * attempt of the step carries on from it.
   */
  const replyTo = (item: StoredItem, stepId: StepId): { readonly attempt: AttemptRecord; readonly note: string; readonly decisionId: DecisionId } | undefined => {
    // A reply attempt that did not finish (a run failure, a restart) leaves the answer unused: the retry carries it on. A follow-up that was stopped is over: the next question is answered, with the findings.
    const last = replyAttemptOf(storedStep(item, stepId).attempts);
    // A passed attempt is answered only with a follow-up about its findings.
    const kind = last?.result === "asked" ? "agent_question" : last?.result === "no_change" ? "nothing_changed" : last?.result === "passed" ? "findings_ready" : undefined;
    if (last === undefined || kind === undefined) return undefined;
    const found = item.decisions.findLast((d) => d.kind === kind && d.stepId === stepId && d.askedAt >= last.endedAt! && d.resolved?.choice === REPLY_ID);
    const note = found?.resolved?.note;
    return found === undefined || note === undefined ? undefined : { attempt: last, note, decisionId: found.id };
  };

  /** Whether the step's agent runs on a CLI that can continue an earlier session. */
  const canResume = (ctx: Pick<Context, "repo" | "workflow">, step: WorkflowStepDef): boolean => {
    const agent = deps.agent(ctx.repo, step.agentId, ctx.workflow);
    return agent !== undefined && !("problem" in agent) && deps.runtime(agent)?.resumes === true;
  };

  /**
   * Whether the agent left the worktree's staged tree as it found it (`startTree`, staged before
   * the call): the one fact that tells an attempt changed nothing. Shared by every rule that
   * treats such an attempt differently: its question counts, it runs no checks and gets no retry.
   * False when the tree cannot be read.
   */
  const changedNothing = async (ctx: Context, startTree: string | undefined): Promise<boolean> => {
    // An item with no repo has no tree to compare: nothing is committed from its folder, so its question always counts.
    if (ctx.scratch !== undefined) return true;
    const worktree = worktreeOf(ctx);
    if (worktree === undefined || startTree === undefined) return false;
    const staged = await stage(ctx.item.id, worktree);
    return staged.ok && staged.value === startTree;
  };

  const runAttempt = async (ctx: Context, stepId: StepId, signal: AbortSignal, reviewed?: string): Promise<Next> => {
    const step = stepDef(ctx.workflow, stepId);
    const attempt = storedStep(ctx.item, stepId).attempts.length + 1;
    const answered = replyTo(ctx.item, stepId);
    // An answer to the agent's question (or the note after "nothing changed") is why the attempt runs, unless failed checks or a review sent the step back before it.
    const feedbackWhy = whyOf(ctx, stepId);
    const why = answered !== undefined && answered.attempt.result !== "passed" && (feedbackWhy === "first" || feedbackWhy === undefined) ? "your_answer" : feedbackWhy;
    // A session that cannot be continued (no id, or a CLI that keeps none) starts a new one that is told the question and the answer.
    const sameSession = answered !== undefined && answered.attempt.sessionId !== undefined && canResume(ctx, step);
    const item = append(ctx.item.id, [
      { type: "attempt_started", stepId, attempt, ...(why !== undefined && { why }), ...(answered !== undefined && { reply: { toAttempt: answered.attempt.attempt, sameSession, ...(answered.attempt.result === "passed" && { followUp: true as const, decisionId: answered.decisionId }) } }) },
    ]);
    // An item with no repo has no worktree: every git step below is skipped for it, and its calls run in its scratch folder.
    const worktree = worktreeOf(ctx);
    if (worktree === undefined && ctx.repo !== undefined) return runFailed(item, stepId, attempt, "crash", "The item has no worktree with a recorded base commit.");
    const agent = deps.agent(ctx.repo, step.agentId, ctx.workflow);
    if (agent === undefined) return runFailed(item, stepId, attempt, "crash", ctx.repo === undefined ? `Agent ${step.agentId} is not set up.` : `Agent ${step.agentId} is not set up for repo ${ctx.repo.id}.`);
    if ("problem" in agent) return runFailed(item, stepId, attempt, "crash", `Agent ${step.agentId} cannot run: ${agent.problem}`);
    const runtime = deps.runtime(agent);
    if (runtime === undefined) return runFailed(item, stepId, attempt, "crash", `No runtime for ${agent.cliId}, which agent ${agent.id} runs on.`);
    const reviewer = step.doneWhen === "reviewer approves";
    if (reviewer) {
      // Workflow validation refuses this; a forged or damaged record is refused here too.
      const own = reviewedSteps(ctx.workflow, ctx.workflow.steps.indexOf(step)).find((s) => s.agentId === step.agentId);
      if (own !== undefined) return runFailed(item, stepId, attempt, "crash", `Step ${step.name} reviews step ${own.name} with the same agent, ${step.agentId}; a reviewer must be another agent.`);
    }
    if (worktree !== undefined) {
      const gate = await intact({ ...ctx, item }, worktree);
      if (gate !== undefined) return gate;
      // Copies are checked before each attempt: one deleted is made again, files written in one (by a call that was stopped, or before a restart) are put back, one that cannot be put back stops the item.
      const copyGate = await copiesGate({ ...ctx, item }, worktree, { remake: true, problem: (text) => runFailed(item, stepId, attempt, "crash", text), restore: { stepId, attempt } });
      if (copyGate !== undefined) return copyGate;
      const watching = await watchRefs(item, stepId, attempt, ctx.repo!.path, worktree.branch);
      if (watching !== undefined) return watching;
    } else {
      // The scratch folder is made again when it was deleted since the last attempt, and a link or a file in its place is refused.
      const made = await createScratchFolder(deps.scratchRoot!, item.id);
      if (!made.ok) return runFailed(item, stepId, attempt, "crash", `Cannot make the item's scratch folder: ${detail(made.error.message)}`);
    }

    // An item that reads several repos: the call runs in the item's folder, which holds its own
    // worktree and the copies, and none of them is writable. An item with no repo runs in its scratch folder.
    const several = item.reads !== undefined;
    const callFolder = worktree === undefined ? ctx.scratch! : several ? dirname(worktree.path) : worktree.path;
    const copies = worktree === undefined ? ok([]) : copiesOf(item, worktree);
    // No read-only roots is never the fallback: a call that cannot name its copies does not run.
    if (!copies.ok) return runFailed(item, stepId, attempt, "crash", copies.error);
    const workspace =
      item.reads === undefined || ctx.repo === undefined
        ? undefined
        : [
            { id: ctx.repo.id, role: "main" as const },
            ...item.reads.map((read) => ({ id: read.repoId, role: "also" as const, ...(deps.repoLocalOnly?.(read.repoId) === true && { localOnly: true as const }) })),
          ];
    const openedIds = workspace?.map((repo) => repo.id as string) ?? [];
    const openedLines: string[] = [];

    let diff: string | undefined;
    // What Tokama measured on the reviewed tree goes where the diff goes. A read that fails leaves it out and says why: the reviewer still has the diff.
    let flags: string | undefined;
    if (reviewer) {
      // Workflow validation refuses a reviewer in a workflow that can run with no repo; a forged record is refused here.
      if (worktree === undefined) return runFailed(item, stepId, attempt, "crash", `Step ${step.name} waits for a reviewer, who judges a change in a repo, and this item has no repo.`);
      // The diff and the flags the reviewer is given are read from the objects that are hashed now (a second look: `reviewTree` checked them before the attempt).
      const shown =
        reviewed === undefined
          ? undefined
          : await git.diffTreeChecked(worktree.path, worktree.baseCommit, reviewed, async (view) => ({
              text: await view.diffTrees(worktree.path, worktree.baseCommit, reviewed),
              flags: await readFlagText(view, worktree.path, worktree.baseCommit, reviewed, { planFiles: approvedPlanFiles(item.steps), log: (text) => deps.log?.(`item ${item.id}: ${text}`) }),
            }));
      if (shown !== undefined && shown.ok && shown.value.forged.length > 0) {
        return runFailed(item, stepId, attempt, "crash", "The objects behind the change do not match their ids, so the diff may not be the change committed. Run git fsck in the repo to list them; Tokama does not repair them.");
      }
      if (shown === undefined || !shown.ok || shown.value.read === undefined || !shown.value.read.text.ok) return runFailed(item, stepId, attempt, "crash", "Cannot read the diff for the reviewer.");
      diff = shown.value.read.text.value;
      if (shown.value.read.flags.ok) flags = shown.value.read.flags.value;
      else deps.log?.(`item ${item.id}: the flags for the reviewer of step ${stepId} were not read: ${shown.value.read.flags.error.message}`);
    }
    const feedback = await feedbackFor({ ...ctx, item });
    const checks = reviewer ? await checkSummaryFor({ ...ctx, item }, step, reviewed) : undefined;
    // The step's agent also writes its headline: the rule is part of the instructions every prompt is built from, so a cloud agent's recorded prompt holds it too. A reviewer's verdict line stays the last.
    const kind = blockKindOf(ctx.workflow, step);
    // The engineer's notes, word for word, and the rule for the line each one gets: only where the step is given the item text.
    const given = notesFor(ctx, item, step);
    // A cloud step gets nothing a step with results from connections wrote: not its NOTE lines (named by step name in the records), not its points.
    const derivedSteps = runsInCloud(agent.cliId) ? connectionDerivedSteps(ctx.workflow.steps) : undefined;
    const notesText = notesBlock(given, reviewer, derivedSteps === undefined ? undefined : new Set(ctx.workflow.steps.filter((candidate) => derivedSteps.has(candidate.id)).map((candidate) => candidate.name)));
    // The reviewed steps' own headlines and points go to the reviewer as data, under the data rule of the item text; the rule is sent only with the block.
    const builderPoints = reviewer && itemTextSent(agent.cliId, step.data) ? builderPointsBlock(item, reviewedSteps(ctx.workflow, ctx.workflow.steps.indexOf(step)), derivedSteps) : undefined;
    const rules = reviewer
      ? REVIEWER_HEADLINE_RULE + MUST_RULE + FLAGS_RULE + (given.length > 0 ? REVIEWER_NOTES_RULE : "") + (builderPoints !== undefined ? BUILDER_POINTS_RULE : "") + VERDICT_RULE
      : (kind === "whole" && ranBefore(item, stepId, attempt) ? WHOLE_RULE : HEADLINE_RULE) + (plansWanted(ctx.workflow, step) ? PLAN_RULE : "") + (kind === "findings" ? FINDINGS_RULE : marksWanted(ctx.workflow, step) ? EVIDENCE_MARKS_RULE : "") + (mayProposeNoChange(item, ctx.workflow, step) ? NO_CHANGE_RULE : "") + (given.length > 0 ? NOTES_RULE + (plansWanted(ctx.workflow, step) ? PLAN_NOTES_RULE : "") : "") + (answered?.attempt.result === "passed" ? FOLLOW_UP_RULE : "") + ASK_RULE;
    const workflow = { ...ctx.workflow, steps: ctx.workflow.steps.map((s) => (s.id === stepId ? { ...s, instructions: { ...s.instructions, text: s.instructions.text + rules } } : s)) };
    const results = await resultsFor({ ...ctx, item }, step);
    // Every new session of the step (a reply that starts one, a retry after failed checks) is given every question the agent asked in the step and the engineer's answer to each, as data.
    const exchanges: { question: string; answer: string }[] = [];
    for (const asking of storedStep(ctx.item, stepId).attempts) {
      const asks = asking.said?.asks;
      // An attempt that changed nothing is carried on like a question: what the agent wrote, and the note the engineer sent after it.
      const decisionKind = asking.result === "asked" && asks !== undefined ? "agent_question" : asking.result === "no_change" ? "nothing_changed" : asking.result === "passed" ? "findings_ready" : undefined;
      if (decisionKind === undefined) continue;
      // A findings attempt is carried on with the follow-up that was answered on it; a follow-up that did not run is not given.
      const reply =
        decisionKind === "findings_ready"
          ? ctx.item.decisions.find((d) => d.id === storedStep(ctx.item, stepId).attempts.findLast((a) => a.reply?.followUp === true && a.reply.toAttempt === asking.attempt && a.result === "passed")?.reply?.decisionId) ??
            (answered?.attempt.attempt === asking.attempt ? ctx.item.decisions.find((d) => d.id === answered.decisionId) : undefined)
          : ctx.item.decisions.find((d) => d.kind === decisionKind && d.stepId === stepId && d.askedAt >= asking.endedAt!);
      if (reply?.resolved?.choice !== REPLY_ID || reply.resolved.note === undefined) continue;
      const askedReply = await readItemFile(item.id, `${attemptDir(stepId, asking.attempt)}/agent.txt`);
      const opening = decisionKind === "findings_ready" ? ["You delivered these findings."] : asks === undefined ? ["You changed no file."] : asks.questions.map(askLineOf);
      exchanges.push({
        question: [...opening, ...(askedReply === undefined ? [] : ["", "Your reply:", cutText(withoutHeadlineBlock(askedReply, plansWanted(ctx.workflow, step), kind).trim(), ASKED_REPLY_CHARS)])].join("\n"),
        answer: decisionKind === "findings_ready" ? `Follow-up question: ${reply.resolved.note}` : reply.resolved.note,
      });
    }
    const promptFor = (withExchange: boolean) =>
      buildPrompt({
        workflow,
        stepId,
        agent,
        shell: agent.limits.shell || runtime.shellAlwaysOn === true,
        results,
        itemText: item.text,
        ...(item.inputs !== undefined && { inputs: item.inputs }),
        ...(notesText !== undefined && { notes: notesText }),
        ...(builderPoints !== undefined && { builderPoints }),
        ...feedback,
        ...(checks !== undefined && { checksRun: checks }),
        ...(diff !== undefined && { repoContext: { diff } }),
        ...(flags !== undefined && { flags }),
        ...(withExchange && exchanges.length > 0 && { exchanges }),
        worktreeRoot: callFolder,
        ...(workspace !== undefined && { workspace }),
        ...(deps.localOnly === true && { localOnly: true }),
      });
    // Built whole even when the session is continued: its refusals (local-only mode, the data rule) apply to the answer too.
    const first = promptFor(!sameSession);
    if (!first.ok) return runFailed(item, stepId, attempt, "crash", `The prompt was refused: ${first.error.message}`);
    let sent = first.value;
    // The session already holds the step's prompt: it gets the engineer's answer and the block rules.
    const resumeMessage = answered === undefined ? undefined : `${answered.attempt.result === "no_change" ? "You changed no file. The engineer says:" : answered.attempt.result === "passed" ? "The engineer asks a follow-up question about your findings:" : "The engineer answered your question:"}\n${scrubPromptText(answered.note, callFolder)}\n${notesText === undefined ? "" : `The engineer's notes on this item, numbered:\n${scrubTokens(scrubPromptText(notesText, callFolder))}\n`}${rules}\n`;

    const commands = step.doneWhen === "checks pass" ? checkCommands(ctx, step) : [];
    const limits: ToolLimits = reviewer || readsOnly(ctx.workflow) ? { ...agent.limits, edit: false } : agent.limits;
    // A step that may not edit still has a shell, so what it writes is put back after the call. The tree
    // before is the one later steps build on.
    let before: string | undefined;
    // Nothing is put back in a scratch folder: nothing is ever committed from it, so what a step writes there stays until Discard.
    if (!limits.edit && worktree !== undefined) {
      // An earlier attempt of the same step may have ended with its writes still in the worktree (a killed engine, or a stop before the discard): they go first.
      const earlier = await pendingBeforeTree(item.id, stepId, attempt);
      if (earlier !== undefined) {
        const putBack = await discardWrites(item.id, worktree, earlier.tree, `${attemptDir(stepId, earlier.attempt)}/${DISCARDED_FILE}`);
        if (!putBack.ok) return runFailed(item, stepId, attempt, "crash", `Cannot put back what the step wrote in its last attempt: ${putBack.error}`);
        writeItemFile(item.id, `${attemptDir(stepId, earlier.attempt)}/${BEFORE_TREE_FILE}`, `${earlier.tree}\n${BEFORE_TREE_DONE}\n`);
      }
      const staged = await stage(item.id, worktree);
      if (!staged.ok) return runFailed(item, stepId, attempt, "crash", `Cannot read the worktree before the step: ${staged.error.message}`);
      before = staged.value;
    }
    // The tree the call starts from, for the one fact that tells an attempt changed nothing. A tree that cannot be read here only leaves a question uncounted.
    let startTree = before;
    if (startTree === undefined && !reviewer && worktree !== undefined) {
      const staged = await stage(item.id, worktree);
      if (staged.ok) startTree = staged.value;
      else deps.log?.(`item ${item.id}: the tree before step ${stepId} attempt ${attempt} was not read: ${staged.error.message}`);
    }
    let lastText = "";
    // Whether the call used a tool: a call that did has side effects, so it is never run a second time.
    let calledTools = false;
    // The MCP servers the attempt's agent called, by name: each is written to the item's log at its first call, so a running step shows it.
    const calledServers = new Set<string>();
    // The transcript is written as the agent works, so a running attempt can be read: its
    // messages as written, and one line per tool call.
    const dir = attemptDir(stepId, attempt);
    const transcriptPath = itemPath(item.id, `${dir}/transcript.txt`);
    makeItemSubdir(item.id, dir);
    // Written before the call: a killed engine leaves this attempt's start in its folder, for the next attempt to go back to.
    if (before !== undefined) writeItemFile(item.id, `${dir}/${BEFORE_TREE_FILE}`, `${before}\n`);
    const created = replaceTextSync(transcriptPath, "");
    let transcriptOk = created.ok;
    if (!created.ok) deps.log?.(`item ${item.id}: the transcript of step ${stepId} attempt ${attempt} was not saved: ${created.error.message}`);
    let lastEntry: "text" | "tool" | undefined;
    const record = (entry: string, kind: "text" | "tool") => {
      if (!transcriptOk) return;
      const separator = lastEntry === undefined ? "" : kind === "tool" && lastEntry === "tool" ? "\n" : "\n\n";
      const appended = appendTextSync(transcriptPath, separator + entry);
      if (!appended.ok) {
        transcriptOk = false;
        deps.log?.(`item ${item.id}: the transcript of step ${stepId} attempt ${attempt} stopped: ${appended.error.message}`);
      }
      lastEntry = kind;
    };
    const agentLines = createAgentLines(lineLogOf(item.id, stepId, attempt), () => clock.now());
    const callWith = async (text: string, resume: { readonly sessionId: string } | undefined): Promise<GuardedCallResult> => {
    // What the runtime says it used for this call: it reads the person's switch itself when the call starts.
    let ownSetup: boolean | undefined;
    const call = await runGuardedCall(
      runtime,
      {
        model: agent.model,
        prompt: text,
        role: sent.system,
        cwd: callFolder,
        // An item with no repo has no repo whose own CLI settings or MCP servers could apply.
        ...(ctx.repo !== undefined && { repoPath: ctx.repo.path }),
        ...(ctx.repo?.mcpServers !== undefined && { repoMcp: ctx.repo.mcpServers }),
        limits,
        timeoutMs: guard.timeoutMs,
        ...(resume !== undefined && { resume }),
      },
      signal,
      {
        clock,
        settings: guard,
        // A scratch folder is no git work tree and has no checks: its idle stop never fires, and the other guards (silence, turns, time) stay on.
        files:
          worktree === undefined
            ? { snapshot: async () => undefined, checksPass: async () => false }
            : {
                snapshot: () => worktreeSnapshot(git, worktree.path),
                checksPass: commands.length > 0 ? checksPass(deps.runner, commands, { rules: commands.map(firstWord), cwd: worktree.path, env: { CI: "1" } }) : async () => false,
              },
        onEvent: (event) => {
          try {
            agentLines.event(event);
          } catch (error) {
            deps.log?.(`item ${item.id}: a log line of step ${stepId} attempt ${attempt} was not saved: ${String(error)}`);
          }
          // Written at once: a restart matches the process by this start time.
          if (event.type === "started") ownSetup = event.ownSetup;
          if (event.type === "started" && event.envNames !== undefined) passedEnvAttempts.set(cutKey(item.id, stepId, attempt), event.envNames);
          // Names of the repo's own MCP servers this call was not given: kept on the attempt, so the item says what it ran without.
          if (event.type === "started" && event.repoServersSkipped !== undefined) append(item.id, [{ type: "repo_servers_skipped", stepId, attempt, servers: event.repoServersSkipped }]);
          if (event.type === "started" && event.pid >= 2) {
            // What the agent ran with is kept here, at the start, so a running step shows it too; the agent's file may change before the call ends.
            const launch = event.access === undefined ? undefined : { cliId: agent.cliId, model: agent.model, ...event.access, ...(runtime.resumes === true && { resumes: true as const }) };
            append(item.id, [{ type: "process_started", stepId, attempt, role: "agent", pid: event.pid, bootTime: deps.processes.bootTime(), pgid: event.pid, ...(launch !== undefined && { launch }) }]);
          }
          if (event.type === "text") {
            lastText = event.text;
            record(event.text, "text");
          }
          if (event.type === "tool_call") {
            calledTools = true;
            if (event.server !== undefined && !calledServers.has(event.server) && calledServers.size < MAX_USED_SERVERS) {
              calledServers.add(event.server);
              append(item.id, [{ type: "server_used", stepId, attempt, server: event.server }]);
            }
            record(toolLine(event, callFolder), "tool");
            const opened = several && openedLines.length < MAX_OPENED_LINES ? openedEntry(event, openedIds) : undefined;
            if (opened !== undefined) openedLines.push(`${opened.repoId}\t${opened.path}`);
          }
        },
        onActivity: (state) => reportActivity(item, stepId, attempt, "agent", state),
      },
    ).finally(() => reportActivity(item, stepId, attempt, "agent", undefined));
    // Recorded first and whatever happened, a stop included: the tokens were spent. Usage is
    // accounting, so a refused write is logged, not a run failure.
    const recorded = store.append(item.id, [
      {
        type: "usage_recorded",
        usage: callUsage({ callId: CallIdSchema.parse(newId("call", call.startedAt)), stepId, attempt, agentId: agent.id, cliId: agent.cliId, model: agent.model, call, ...(ownSetup !== undefined && { ownSetup }) }),
      },
    ]);
    if (!recorded.ok) deps.log?.(`item ${item.id}: the usage of step ${stepId} attempt ${attempt} was not recorded: ${recorded.error.message}`);
    return call;
    };
    let call = await callWith(sameSession ? resumeMessage! : sent.user, sameSession ? { sessionId: answered!.attempt.sessionId! } : undefined);
    // Whether the call that ended continued the session: what it was sent is the message, not the first prompt.
    let resumed = sameSession;
    // A CLI that refuses the session (it is gone, or was never kept) said nothing: the step goes on in a new session that is told the question and the answer, once.
    if (sameSession && call.end.outcome === "failed" && call.guard.stop === null && lastText === "" && !calledTools && call.end.errorKind === "crash" && !signal.aborted) {
      deps.log?.(`item ${item.id}: step ${stepId} attempt ${attempt}: the session of attempt ${answered!.attempt.attempt} was not continued (${call.end.error ?? "no reason given"}); a new session starts`);
      const fresh = promptFor(true);
      if (!fresh.ok) return runFailed(item, stepId, attempt, "crash", `The prompt was refused: ${fresh.error.message}`);
      sent = fresh.value;
      resumed = false;
      call = await callWith(sent.user, undefined);
      sessions.set(cutKey(item.id, stepId, attempt), { reply: { toAttempt: answered!.attempt.attempt, sameSession: false, ...(answered!.attempt.result === "passed" && { followUp: true as const, decisionId: answered!.decisionId }) } });
    }
    if (call.end.sessionId !== undefined) sessions.set(cutKey(item.id, stepId, attempt), { ...sessions.get(cutKey(item.id, stepId, attempt)), sessionId: call.end.sessionId });
    // Before the abort return below: a stopped call is told too, with who stopped it.
    try {
      deps.onAgentCall?.({ itemId: item.id, workflow: ctx.workflow, workflowVersion: item.workflowVersion, stepId, attempt, agent, call, ...(signal.aborted && { abortedBy: closing ? ("engine_restart" as const) : ("user" as const) }) });
    } catch (error) {
      deps.log?.(`item ${item.id}: the agent call of step ${stepId} attempt ${attempt} was not reported: ${String(error)}`);
    }
    // Whatever way the attempt ends from here (a stop included), its record says that a line was skipped.
    if (call.end.outputCut === true) {
      cutAttempts.add(cutKey(item.id, stepId, attempt));
      lineLogOf(item.id, stepId, attempt).add({ by: "tokama", kind: "event", text: "A line of the agent's output was longer than Tokama reads (8 Mi characters) and was skipped. A tool result or a message may be missing above." });
    }
    writeItemFile(item.id, `${dir}/agent.txt`, lastText);
    // What the agent opened in each repo: the Log tab lists it, and the attempt's end counts it.
    if (several) writeItemFile(item.id, `${dir}/${OPENED_FILE}`, openedLines.map((line) => `${line}\n`).join(""));
    // What was sent (for a cloud agent, the exact prompt), how the call ended, and its guard report.
    writeItemFile(item.id, `${dir}/call.json`, `${JSON.stringify({ ...(resumed ? { resumed: { sessionId: answered!.attempt.sessionId, message: resumeMessage } } : { prompt: sent.record }), end: call.end, guard: call.guard }, null, 2)}\n`);
    // Puts the worktree back to the tree the attempt started from and marks that in the attempt's folder.
    const dropWrites = async (startTree: string): Promise<Result<number, string>> => {
      // `before` is only set with a worktree.
      if (worktree === undefined) return ok(0);
      const dropped = await discardWrites(item.id, worktree, startTree, `${dir}/${DISCARDED_FILE}`);
      if (dropped.ok) {
        writeItemFile(item.id, `${dir}/${BEFORE_TREE_FILE}`, `${startTree}\n${BEFORE_TREE_DONE}\n`);
        if (dropped.value > 0) discardedAttempts.set(cutKey(item.id, stepId, attempt), dropped.value);
      }
      return dropped;
    };
    if (signal.aborted) {
      // A stop puts back what a step that may not edit wrote too, so the attempt after it does not start from those files.
      if (before !== undefined) {
        const dropped = await dropWrites(before);
        if (!dropped.ok) deps.log?.(`item ${item.id}: what step ${stepId} wrote before it was stopped was not put back: ${dropped.error}`);
      }
      // The copies too: a file a command wrote in one is not evidence of a change, and the next attempt must not stop on it.
      // Only while the item's own worktree is still where the engine made it: a link on the item's folder would lead the put-back elsewhere.
      const whole = worktree === undefined ? undefined : await intact({ ...ctx, item: store.get(item.id)! }, worktree);
      const stopped = worktree === undefined ? undefined : whole !== undefined ? whole : await copiesGate({ ...ctx, item: store.get(item.id)! }, worktree, { remake: false, problem: (text) => ({ kind: "end", outcome: "failed", detail: text }), restore: { stepId, attempt } });
      if (stopped !== undefined) deps.log?.(`item ${item.id}: a read-only copy was not put back after step ${stepId} was stopped`);
      return WAIT;
    }

    // Whatever the call's end, a moved `.git` pointer or item branch stops the item first.
    const current = store.get(item.id)!;
    const after = worktree === undefined ? undefined : await intact({ ...ctx, item: current }, worktree);
    if (after !== undefined) return stopWithWords({ ...ctx, item: current }, stepId, attempt, after);
    // Before the gates below, which can stop the attempt and offer Retry step: what a step that may not edit wrote is put back, whatever way its call ended, so a retry never starts from those files.
    if (before !== undefined) {
      const dropped = await dropWrites(before);
      if (!dropped.ok) return runFailed(item, stepId, attempt, "crash", `Cannot discard what the step wrote: ${dropped.error}`);
    }
    // No copy may have gone while the agent worked: a stop. Files a command wrote in a copy are put back, as for the worktree; a copy that cannot be put back stops the item and is kept.
    const copiesAfter = worktree === undefined ? undefined : await copiesGate({ ...ctx, item: current }, worktree, { remake: false, problem: (text) => runFailed(item, stepId, attempt, "crash", text), restore: { stepId, attempt } });
    if (copiesAfter !== undefined) return stopWithWords({ ...ctx, item: current }, stepId, attempt, copiesAfter);
    const refs = await refsMoved(item, stepId, attempt);
    if (refs !== undefined) return refs;

    // Run failures: the run failed, not the work. Other guard stops end the call, and the step's
    // done_when decides.
    const { end } = call;
    // Before staging: a process the call left could still change the files.
    const callSweep = sweepProblem(item.id, end, { stepId, attempt, during: "agent" });
    if (callSweep !== undefined) return runFailed(item, stepId, attempt, "crash", callSweep);
    if (call.guard.stop === "silent") return runFailed(item, stepId, attempt, "silent", `${agent.name} was silent for ${minutes(guard.silentMs)}.`);
    if (call.guard.stop === "tool_silent") return runFailed(item, stepId, attempt, "tool_silent", `${agent.name}'s command ran for ${minutes(guard.toolSilentMs)} with no output.`);
    if (call.guard.stop === "timeout" || end.errorKind === "timeout") return runFailed(item, stepId, attempt, "timeout", `The agent call ran for ${minutes(guard.timeoutMs)} (the limit).`);
    const guardStopped = call.guard.stop !== null;
    if (end.outcome === "failed" && !guardStopped) return runFailed(item, stepId, attempt, end.errorKind ?? "crash", end.error ?? "The agent call failed.", end.problem);
    if (end.outcome === "aborted" && !guardStopped) return runFailed(item, stepId, attempt, "crash", "The agent call ended without finishing.");
    return afterAgent({ ...ctx, item: current }, stepId, attempt, signal, reviewed, startTree);
  };

  /**
   * The attempt changed no file and its agent asked a question: the attempt ends as `asked`, no
   * check runs, no retry follows and the attempt does not count toward `max_attempts`. The engineer
   * answers, or ends the item.
   */
  const askQuestion = (ctx: Context, step: WorkflowStepDef, attempt: number, said: Said & { readonly asks: Asked }): Next => {
    const { item } = ctx;
    const found = deps.agent(ctx.repo, step.agentId, ctx.workflow);
    const name = found !== undefined && "name" in found ? found.name : step.agentId;
    const round = item.decisions.filter((d) => d.kind === "agent_question" && d.stepId === step.id).length + 1;
    const session = sessions.get(cutKey(item.id, step.id, attempt))?.sessionId !== undefined && canResume(ctx, step) ? "same" : "new";
    append(item.id, [
      attemptEnded(step.id, attempt, "asked", { said }),
      decision("agent_question", step.id, [choice(REPLY_ID, cutText(`Send to ${name}`, 64)), END_UNANSWERED], `${name} asks: ${said.asks.questions[0]!.title}`, { asks: { ...said.asks, session, round } }),
    ]);
    return WAIT;
  };

  /**
   * Whether the step's agent may edit files here: not in a workflow that only reads, not a reviewer,
   * not a step that writes a plan (an empty change is what a plan is), and not a step that ends on
   * its agent's word with a step after it (an explore or reproduce step: its output is its words,
   * and the later step's checks or approval catch an item that stays empty). Only such a step can
   * end an attempt as "changed nothing".
   */
  const mayEditFiles = (ctx: Context, step: WorkflowStepDef): boolean => {
    if (readsOnly(ctx.workflow) || step.doneWhen === "reviewer approves" || plansWanted(ctx.workflow, step)) return false;
    if (step.doneWhen === "agent finishes" && ctx.workflow.steps.at(-1)?.id !== step.id) return false;
    // A workflow that changes no repo (findings, a document) finishes on its agent's words: an empty change is its result.
    if (!ctx.workflow.finish.some((finish) => finish === "commit" || finish === "pull-request")) return false;
    const agent = deps.agent(ctx.repo, step.agentId, ctx.workflow);
    return agent !== undefined && !("problem" in agent) && agent.limits.edit;
  };

  /**
   * An attempt of a step that may edit files left the item as it was at its base commit: the
   * attempt ends as `no_change` (no check runs, no retry follows, it does not count toward
   * `max_attempts`) and the engineer decides: reply to the agent, or end the item.
   */
  const nothingChanged = (ctx: Context, step: WorkflowStepDef, attempt: number, said: Said | undefined): Next => {
    const found = deps.agent(ctx.repo, step.agentId, ctx.workflow);
    const name = found !== undefined && "name" in found ? found.name : step.agentId;
    append(ctx.item.id, [
      attemptEnded(step.id, attempt, "no_change", { said }),
      decision("nothing_changed", step.id, [choice(REPLY_ID, cutText(`Send to ${name}`, 64)), END_NO_CHANGE], said?.headline === undefined || said.headline === "" ? `${name} changed nothing.` : `${name} changed nothing: ${said.headline}`),
    ]);
    return WAIT;
  };

  /** The last step of a workflow that delivers findings and waits for you: Done with these findings, a follow-up, or Stop. */
  const endsWithFindings = (workflow: WorkflowRecord, step: WorkflowStepDef): boolean =>
    step.doneWhen === "you approve" && workflow.steps.at(-1)?.id === step.id && workflow.finish.includes("findings");

  /** Whether the attempt answers a follow-up that was asked on a finished item (Ask, Review code): nobody waits for it, and it never comes to Needs you. */
  const answersOnFinished = (item: StoredItem, step: WorkflowStepDef, attempt: number): boolean =>
    step.doneWhen !== "you approve" && storedStep(item, step.id).attempts.find((a) => a.attempt === attempt)?.reply?.followUp === true;

  /** Whether the findings of the step end the item by themselves (the workflow delivers findings and its step does not wait for you). */
  const findingsEndItemByThemselves = (item: StoredItem, stepId: StepId): boolean => {
    const workflow = parseWorkflowRecord(item.workflow.record);
    const step = workflow.ok ? workflow.value.steps.find((s) => s.id === stepId) : undefined;
    return step !== undefined && step.doneWhen !== "you approve" && workflow.ok && workflow.value.steps.at(-1)?.id === stepId && workflow.value.finish.includes("findings");
  };

  /**
   * The findings are written: the attempt passed, and the engineer is asked whether they are done
   * with them. A follow-up runs the step again, as a reply; only Done or Stop ends the item.
   */
  const askFindings = (ctx: Context, step: WorkflowStepDef, attempt: number, said: Said | undefined): Next => {
    const session = sessions.get(cutKey(ctx.item.id, step.id, attempt))?.sessionId !== undefined && canResume(ctx, step) ? "same" : "new";
    append(ctx.item.id, [attemptEnded(step.id, attempt, "passed", { said }), decision("findings_ready", step.id, [FINDINGS_DONE, ASK_FOLLOW_UP, STOP], "Done with these findings?", { session })]);
    return WAIT;
  };

  /**
   * The NOTE lines of the reply that name one of the notes the step was given, each with Tokama's
   * check of the place it names, in the tree the agent judged: the reviewed tree for a reviewer,
   * the tree the step left for any other. A tree that cannot be read leaves every named place
   * `not_found`. A plan (a step that writes one and left the tree at its base) has no change to be in
   * or outside of: its place is only `found` or `not_found`. The log counts the notes that got no
   * line, per model, so the rule text can be tuned.
   */
  const answeredNotes = async (ctx: Context, item: StoredItem, step: WorkflowStepDef, parsed: ParsedHeadline | undefined, given: ReturnType<typeof noteRecords>, reviewed: string | undefined): Promise<NoteAnswer[]> => {
    // A note that was left out has no line to answer; a line that names one counts as ignored.
    const asked = given.filter((note) => note.leftOut !== true);
    const { answers, ignored } = noteLinesFor(parsed, asked.map((note) => note.number));
    const worktree = worktreeOf(ctx);
    let tree = reviewed;
    let plan = false;
    if (step.doneWhen !== "reviewer approves" && worktree !== undefined) {
      const staged = await stage(item.id, worktree);
      tree = staged.ok ? staged.value : undefined;
      if (tree !== undefined && plansWanted(ctx.workflow, step)) {
        const baseTree = await git.revParse(worktree.path, `${worktree.baseCommit}^{tree}`);
        plan = baseTree.ok && baseTree.value === tree;
      }
    }
    const agent = deps.agent(ctx.repo, step.agentId, ctx.workflow);
    const model = agent !== undefined && "model" in agent ? agent.model : "unknown";
    deps.log?.(`item ${item.id}: note lines of step ${step.id} (${model}): ${answers.length} of ${asked.length} notes answered${ignored > 0 ? `, ${ignored} lines named no note` : ""}`);
    if (worktree === undefined || tree === undefined) return answers.map((answer) => (answer.where === undefined ? answer : { ...answer, place: "not_found" as const }));
    return placeNotes(git, worktree.path, worktree.baseCommit, tree, answers, plan);
  };

  /**
   * The reply of an attempt's agent call, read from its folder, not kept from the call, so an attempt that resumes after a restart has it too.
   * `spoken` is the attempt's words for a given reading of the step; the stops after the call use it with no notes.
   */
  const readReply = async (ctx: Context, stepId: StepId, attempt: number) => {
    const { item } = ctx;
    const step = stepDef(ctx.workflow, stepId);
    const replyFile = `${attemptDir(stepId, attempt)}/agent.txt`;
    const whole = await readItemFile(item.id, replyFile);
    const asked = plansWanted(ctx.workflow, step);
    const kind = blockKindOf(ctx.workflow, step);
    // The attempt's own record says whether it was asked for the whole change; it survives a restart.
    const sinceAsked = kind === "whole" && ranBefore(item, stepId, attempt);
    // The engineer's notes this attempt was asked to judge: recomputed from the log, so an attempt that resumes after a restart has them too.
    const given = notesFor(ctx, item, step);
    const parsed = whole === undefined ? await headlineOfLongReply(item.id, replyFile, asked, kind, given.length > 0) : parseHeadline(whole, asked, kind, given.length > 0);
    const document = ctx.workflow.steps.at(-1)?.id === stepId && ctx.workflow.finish.some((finish) => finish === "findings" || finish === "document");
    const spoken = (extra: Partial<ReadContext> = {}): Said | undefined => saidOf(parsed, { approvesText: false, lastOfDocument: document, planAsked: asked, findingsAsked: kind === "findings", sinceAsked, ...extra });
    return { reply: whole ?? "", parsed, given, kind, spoken };
  };

  /** The words of the attempt whose call just ended, for a stop that ends the item before the step's done_when reads the reply. */
  const stopWithWords = async (ctx: Context, stepId: StepId, attempt: number, next: Next): Promise<Next> => {
    if (next.kind !== "end") return next;
    const read = await readReply(ctx, stepId, attempt);
    return withWords(next, read.spoken({ reviewAsked: read.kind === "review" }));
  };

  /** The step's done_when, after the agent call of an open attempt. `startTree` is the tree staged before the call, when it was read. */
  const afterAgent = async (ctx: Context, stepId: StepId, attempt: number, signal: AbortSignal, reviewed?: string, startTree?: string): Promise<Next> => {
    const { item } = ctx;
    const step = stepDef(ctx.workflow, stepId);
    const { reply, parsed, given, kind, spoken } =await readReply(ctx, stepId, attempt);
    const endTree = kind === "whole" ? await measureEnd(ctx, stepId, attempt) : undefined;
    const notes = given.length === 0 ? undefined : await answeredNotes(ctx, item, step, parsed, given, reviewed);
    // The questions of a step the engineer approves ride on its approval: with the plan, or with the change (a Builder's doubts).
    const said = (approvesText = false, noChangeOffered = false): Said | undefined => spoken({ approvesText, noChangeOffered, reviewAsked: kind === "review", ...(step.doneWhen === "you approve" && { asked: true }), ...(notes !== undefined && { notes }) });
    // How often agents leave the findings lines out is read from the log, whatever ends the step; nothing is asked again.
    if (kind === "findings") {
      const findings = said()?.findings;
      deps.log?.(`item ${item.id}: findings block of step ${step.id}: ${findingsCoverage(said())}${findings === undefined ? "" : `, evidence lines without a mark: ${unmarkedEvidence(findings)}`}`);
    }
    // ASK lines stop the step only when the agent changed no file and wrote no plan. A plan carries them on its approval, and so does
    // a change the engineer approves (a Builder's doubts); in any other step they are ignored and the step goes on as usual.
    // The answer to a follow-up about a finished item's findings asks nothing: a question would put the delivered item on Needs you.
    const wrotePlan = parsed !== undefined && parsed.plan.choices.length + parsed.plan.reach.filter((line) => line.none !== true).length + parsed.plan.risks.length > 0;
    if (step.doneWhen !== "reviewer approves" && !answersOnFinished(item, step, attempt) && parsed?.asks !== undefined && !wrotePlan && (await changedNothing(ctx, startTree))) {
      const asking = spoken({ asked: true });
      if (asking?.asks !== undefined) return askQuestion(ctx, step, attempt, { ...asking, asks: asking.asks });
    }
    // A step that may edit files and leaves the item with no change at all is not a pass, whatever its done_when says.
    // That includes an attempt that put an earlier attempt's change back (after Request changes): the item is at its base again.
    if (mayEditFiles(ctx, step) && startTree !== undefined) {
      const worktree = worktreeOf(ctx);
      // The tree measureEnd staged is this tree: from that call to here Tokama ran no command in the worktree. The only code between is
      // `answeredNotes`, `changedNothing` and the log line, which read (they stage into a scratch index, or read the object store), and
      // `askQuestion`, which leaves the function. A step that runs commands (the checks, setup, the agent) is a later call of `runAttempt`.
      // A process the agent left behind, or the engineer, can still write a file in this window; that is safe here, unlike for the other stage pairs:
      // the reused tree only decides "nothing changed", it is never committed, and it is the `endTree` that measureEnd recorded for the attempt.
      const [baseTree, staged] = worktree === undefined ? [undefined, undefined] : await Promise.all([git.revParse(worktree.path, `${worktree.baseCommit}^{tree}`), endTree !== undefined ? ok(endTree) : stage(item.id, worktree)]);
      // An attempt that started at the base and ends there with only setup's files left in the worktree is not "nothing changed":
      // Finish asks whether to include them. One that started with a change and put it back is, whatever setup wrote.
      if (worktree !== undefined && baseTree?.ok === true && staged?.ok === true && staged.value === baseTree.value && (startTree !== baseTree.value || (await onlySetupFilesDiffer(item.id, worktree, baseTree.value)) === undefined)) return nothingChanged(ctx, step, attempt, said());
    }
    switch (step.doneWhen) {
      case "agent finishes": {
        // The step before the commit runs the checks like a `checks pass` step; any other step ends on its agent's word.
        const commands = checkCommands(ctx, step);
        const worktree = commands.length > 0 ? worktreeOf(ctx) : undefined;
        if (worktree !== undefined) {
          // A tree equal to the base has nothing to commit, and a tree these commands already passed on needs no second run. A tree that cannot be read is checked.
          const [baseTree, staged] = await Promise.all([git.revParse(worktree.path, `${worktree.baseCommit}^{tree}`), endTree !== undefined ? ok(endTree) : stage(item.id, worktree)]);
          if (baseTree.ok && staged.ok && staged.value === baseTree.value) return passStep(item, stepId, [attemptEnded(stepId, attempt, "passed", { said: said() })]);
          if (baseTree.ok && staged.ok && checkedOn(item, staged.value, commands)) return passStep(item, stepId, [attemptEnded(stepId, attempt, "passed", { tree: staged.value, said: said() })]);
          return runChecksOf(ctx, stepId, attempt, signal, said());
        }
        if (commands.length > 0) return runChecksOf(ctx, stepId, attempt, signal, said());
        return passStep(item, stepId, [attemptEnded(stepId, attempt, "passed", { said: said() })]);
      }
      case "you approve":
        // The last step of a workflow that delivers findings: they are delivered, not approved.
        if (endsWithFindings(ctx.workflow, step)) return askFindings(ctx, step, attempt, said());
        if (ctx.scratch !== undefined) return askApprovalWithoutChange(ctx, step, attempt, said);
        return askApproval(ctx, step, attempt, signal, said, parsed?.planUnread === true);
      case "reviewer approves": {
        const verdict = parseVerdict(reply);
        if (verdict === undefined) return runFailed(item, stepId, attempt, "crash", "The reviewer's reply did not end with VERDICT: approve or VERDICT: changes.");
        const spoken = said();
        // The verdict line decides, whatever the MUST lines say; an approve with must-fix lines is counted here.
        deps.log?.(`item ${item.id}: review block of step ${step.id}: ${(spoken?.review?.mustFix.length ?? 0) + (spoken?.review?.moreMustFix ?? 0)} must-fix, verdict ${verdict}`);
        // The reviewed tree is recorded: Finish commits only the tree a reviewer approved.
        if (verdict === "approve") return passStep(item, stepId, [attemptEnded(stepId, attempt, "passed", { ...(reviewed !== undefined && { tree: reviewed }), said: spoken })]);
        return workFailed(ctx, stepId, attempt, `The reviewer asked for changes:\n${reply}`, "The reviewer asked for changes.", spoken);
      }
      case "checks pass":
        return runChecksOf(ctx, stepId, attempt, signal, said());
    }
  };

  /** The change between two trees, cut to the files of one flag when `flag` is given. */
  const diffOf = async (item: StoredItem, dir: string, from: string, to: string, flag: FlagKind | undefined, reader: GitView = git) => {
    if (flag === undefined) return treeDiff(reader, dir, from, to);
    // The patch is asked for the flagged files only, so a large change does not use the size limits up before them.
    const build = async (entries: readonly DiffEntry[]): Promise<Result<TreeDiff, { message: string }>> => {
      if (entries.length === 0) return ok({ files: [], moreFiles: 0, cut: false });
      const paths = entries.flatMap((entry) => (entry.oldPath === undefined ? [entry.path] : [entry.oldPath, entry.path]));
      const patch = await reader.diffPatch(dir, from, to, DIFF_LIMITS.patchBytes, paths);
      return patch.ok ? ok(buildDiff(entries, patch.value)) : err({ message: patch.error.message });
    };
    return filterByFlag(reader, dir, from, to, flag, build, { planFiles: approvedPlanFiles(item.steps) });
  };

  /**
   * The step of an item with no repo is done and waits for you: there is no tree, diff or check to
   * show, so the question carries only the agent's words. Approve goes on; Request changes sends your note back.
   */
  const askApprovalWithoutChange = (ctx: Context, step: WorkflowStepDef, attempt: number, said: (approvesText: boolean, noChangeOffered: boolean) => Said | undefined): Next => {
    const found = deps.agent(undefined, step.agentId, ctx.workflow);
    const agent = found !== undefined && "name" in found ? found.name : step.agentId;
    const next = ctx.workflow.steps[ctx.workflow.steps.findIndex((s) => s.id === step.id) + 1];
    const text = `${agent} finished step ${step.name}. ${next === undefined ? "The item ends" : `${next.name} starts`} after you approve. Request changes sends your note to ${agent} for another run.`;
    append(ctx.item.id, [attemptEnded(step.id, attempt, "passed", { said: said(true, false) }), decision("plan_approval", step.id, [APPROVE, REQUEST_CHANGES, STOP], text)]);
    return WAIT;
  };

  /**
   * The engineer approves one tree, and Finish commits that tree: it is staged and judged before
   * the question, and the question carries it, so the diff shown is the change committed.
   */
  const askApproval = async (ctx: Context, step: WorkflowStepDef, attempt: number, signal: AbortSignal, said: (approvesText: boolean, noChangeOffered: boolean) => Said | undefined, planUnread: boolean): Promise<Next> => {
    const { item } = ctx;
    const fail = (text: string) => runFailed(item, step.id, attempt, "crash", text);
    const worktree = worktreeOf(ctx);
    if (worktree === undefined) return fail("The item has no worktree with a recorded base commit.");
    let staged = await stage(item.id, worktree);
    if (!staged.ok) {
      const why = staged.error.message;
      return stageFailed(ctx, why, () => fail(`Cannot stage the changes: ${why}`));
    }
    // The tree decides whether anything changed; the file list only says how much it can show.
    const baseTree = await git.revParse(worktree.path, `${worktree.baseCommit}^{tree}`);
    if (!baseTree.ok) return fail(`Cannot read the base commit's tree: ${baseTree.error.message}`);
    // The checks run before the question, on the tree it is about. Their result does not stop the
    // question: the engineer sees what failed beside the diff and decides. A tree the checks already
    // passed on, or an attempt that ran them (this one, asked again), runs nothing.
    const commands = checkCommands(ctx, step);
    const own = storedStep(item, step.id).attempts.find((a) => a.attempt === attempt);
    let checkedTree: string | undefined;
    if (commands.length > 0 && staged.value !== baseTree.value && own?.checks.length === 0 && !checkedOn(item, staged.value, commands)) {
      const words = said(false, false);
      const ran = await runChecks(ctx, step.id, attempt, signal, commands, true, words);
      if ("next" in ran) return withWords(ran.next, words);
      // A failed setup runs no check; the question still comes, and says so.
      if (!("setupFailed" in ran)) {
        if (ran.failures.length > 0) writeItemFile(item.id, `${attemptDir(step.id, attempt)}/feedback.txt`, failureText(ran.failures).slice(-FEEDBACK_MAX_BYTES));
        else checkedTree = ran.tree;
      }
      // The checks may have changed files: the question covers the tree as it is now.
      staged = await stage(item.id, worktree);
      if (!staged.ok) {
        const why = staged.error.message;
        return stageFailed(ctx, why, () => fail(`Cannot stage the changes: ${why}`));
      }
    }
    const ranNow = storedStep(store.get(item.id)!, step.id).attempts.find((a) => a.attempt === attempt);
    const failedChecks = ranNow?.checks.filter((check) => !check.passed).length ?? 0;
    // A step with no check commands, on an item where no attempt ran a check, says so: the engineer does not count on the agent's words about checks.
    const noChecks = commands.length === 0 && !store.get(item.id)!.steps.some((s) => s.attempts.some((a) => a.checks.length > 0));
    const checkNote = ranNow?.setup?.passed === false ? " Setup failed, so the checks did not run." : failedChecks > 0 ? ` ${failedChecks} of ${ranNow!.checks.length} ${ranNow!.checks.length === 1 ? "check command" : "check commands"} failed.` : noChecks ? " No checks ran: you review the diff." : "";
    const tree = staged.value;
    const unchanged = tree === baseTree.value;
    // The file list and the summary are read from the objects that were hashed, so the card shows the change that is committed.
    const checked = await checkTree(ctx, worktree, tree, fail, async (view) => {
      const listed = await view.diffFiles(worktree.path, worktree.baseCommit, tree);
      if (!listed.ok || unchanged) return { listed };
      return { listed, summary: await summarizeChange(view, worktree.path, worktree.baseCommit, listed.value, tree, { planFiles: approvedPlanFiles(item.steps), log: (text) => deps.log?.(`item ${item.id}: ${text}`) }) };
    });
    if ("next" in checked) return checked.next;
    const read = checked.value;
    if (read === undefined) return fail("Cannot compare the changes with the base commit: the objects were not read.");
    if (!read.listed.ok) return fail(`Cannot compare the changes with the base commit: ${read.listed.error.message}`);
    const files = read.listed;
    const found = deps.agent(ctx.repo, step.agentId, ctx.workflow);
    const agent = found !== undefined && "name" in found ? found.name : step.agentId;
    // The failed output goes to the agent only where the step's data rule lets check output leave.
    const handsOver = found !== undefined && "name" in found && mayHandOverCheckOutput(runsInCloud(found.cliId), step.data, deps.localOnly === true);
    const shown = unchanged ? 0 : Math.max(1, files.value.length);
    const change = unchanged || read.summary === undefined ? { files: 0 } : { ...read.summary, files: shown };
    const changed = files.value.length === 0 ? "files the file list cannot show" : `${files.value.length} file${files.value.length === 1 ? "" : "s"}`;
    // Approve ends the item with a commit when this is the last step and the workflow commits.
    const commits = commitsAfter(ctx.workflow, step.id);
    const stepAt = ctx.workflow.steps.findIndex((s) => s.id === step.id);
    const next = ctx.workflow.steps[stepAt + 1];
    // A step that changed nothing asks for a plan approval: nothing to review, only whether to go on.
    const text = unchanged
      ? `${agent} finished step ${step.name}. ${next === undefined ? "The item ends" : `${next.name} starts`} after you approve.`
      : commits
      ? `${agent} changed ${changed} in a worktree of ${ctx.repo!.id}.${checkNote} Nothing is committed until you approve. Request changes sends your note${failedChecks > 0 && handsOver ? " and the failed check's output" : ""} to ${agent} for another run.`
      : next === undefined && !finishCommits(ctx.workflow)
      ? `${agent} finished step ${step.name} and changed ${changed}. This workflow commits nothing: the files stay in the worktree until you discard it. Approve ends the item. Request changes sends your note to ${agent} for another run.`
      : `${agent} finished step ${step.name} and changed ${changed}. Approve to go on. Request changes sends your note to ${agent} for another run.`;
    // The agent's "no change needed" counts only when it was asked for, the tree equals the base
    // tree and a step follows; otherwise the line is ignored and the usual question comes.
    const spoken = said(unchanged, unchanged && next !== undefined && mayProposeNoChange(item, ctx.workflow, step));
    // How often agents leave the plan block out is read from the log; nothing is asked again.
    if (unchanged && plansWanted(ctx.workflow, step)) deps.log?.(`item ${item.id}: plan block of step ${step.id}: ${planCoverage(spoken, planUnread)}`);
    if (spoken?.noChange === true) {
      append(item.id, [
        attemptEnded(step.id, attempt, "passed", { said: spoken }),
        decision("plan_approval", step.id, [NO_ACTION, REQUEST_CHANGES, STOP], `${agent} says no change is needed. Finish keeps its answer and ends the item; Build anyway sends your note to ${agent} for another run.`, {
          tree: staged.value,
          change: { files: 0 },
          proposes: "no_change",
        }),
      ]);
      return WAIT;
    }
    // Only the question carries the tree: Finish commits it when nothing ran after the approval,
    // and a later step's work is committed as before.
    append(item.id, [
      // A step that changed nothing asks you to approve its text: that text is a must-read.
      // `tree` only when every check passed on exactly the tree the question covers.
      attemptEnded(step.id, attempt, "passed", { said: said(unchanged, false), ...(checkedTree === staged.value && { tree: checkedTree }) }),
      decision("plan_approval", step.id, [commits ? APPROVE_AND_COMMIT : APPROVE, REQUEST_CHANGES, NO_ACTION, STOP], text, { tree: staged.value, change }),
    ]);
    return WAIT;
  };

  /**
   * A setup that did not pass before a step's checks: the checks are not started and the attempt
   * stays open while the engineer decides. Tokama cannot tell a wrong command from a change that
   * broke it, so it asks: run it again, hand the output to the step's agent (only where the step's
   * data rule lets check output go there), or stop.
   */
  const askAfterSetupFailed = (ctx: Context, stepId: StepId, setup: CheckResult): Next => {
    const step = stepDef(ctx.workflow, stepId);
    const notRun = checkCommands(ctx, step).length;
    const agent = deps.agent(ctx.repo, step.agentId, ctx.workflow);
    const who = agent === undefined || "problem" in agent ? undefined : agent;
    const cloud = who !== undefined && runsInCloud(who.cliId);
    const allowed = who !== undefined && mayHandOverCheckOutput(cloud, step.data, deps.localOnly === true);
    const label = who === undefined ? undefined : cutText(`Send the output to ${who.name}`, 64);
    const choices = [RERUN_SETUP, ...(allowed && label !== undefined ? [choice(SEND_SETUP_OUTPUT_ID, label)] : []), STOP];
    // The sentence names the cause: local-only mode, or the step's data rule. Both say "cloud agent", which the card keys on.
    const why =
      who === undefined || allowed
        ? ""
        : deps.localOnly === true
          ? ` Local-only mode is on, so check output does not go to ${who.name}, a cloud agent.`
          : ` ${who.name} runs on a cloud agent whose data rule doesn't send check output.`;
    const text = `Setup failed, so the checks did not run. Run them again? ${commandFailure(setup)}${why}`;
    append(ctx.item.id, [decision("run_failure", stepId, choices, text, { setupFailed: setupFailureOf(setup, "checks", notRun) })]);
    return WAIT;
  };

  /**
   * Ignored files go first, then setup installs them again from the protected lockfile; the tree
   * is staged and judged, then each command runs on it. Every result is recorded on the open
   * attempt. A `checks pass` step and the approval that ends a workflow that commits both run it.
   */
  const runChecks = async (ctx: Context, stepId: StepId, attempt: number, signal: AbortSignal, commands: readonly string[], advisory = false, said?: Said): Promise<CheckRun> => {
    const { item } = ctx;
    const worktree = worktreeOf(ctx)!;
    const dir = attemptDir(stepId, attempt);
    const runner = recording(item.id, stepId, attempt);
    const stop = (next: Next): CheckRun => ({ next });
    // A run failure keeps the agent's words on its attempt, as a stop does; one raised while the checks ran also names them.
    const fail = (text: string, during?: readonly string[]) => runFailed(item, stepId, attempt, "crash", during === undefined ? text : duringChecks(text, during), undefined, said);
    const watching = await watchRefs(item, stepId, attempt, ctx.repo!.path, worktree.branch);
    if (watching !== undefined) return stop(watching);
    const cleaned = await git.cleanIgnored(worktree.path);
    if (!cleaned.ok) return stop(fail(`Cannot remove ignored files before the checks: ${cleaned.error.message}`));
    makeItemSubdir(item.id, dir);
    const setupCommand = setupOf(ctx);
    if (setupCommand !== undefined) {
      // Only the `.git` pointer and the item branch are checked here. A change to the lockfile, package.json or the setup script is listed after setup, when the tree is staged.
      const before = await intact(ctx, worktree);
      if (before !== undefined) return stop(before);
      // What setup writes in a submodule folder is no agent's change, even when it differs on each run: the folders the agent left alone are recorded again after it.
      const untouched = await unchangedFolders(item.id, worktree);
      if (!untouched.ok) return stop(fail(`Cannot read the submodule folders before setup: ${untouched.error}`));
      let afterSetup: Result<void, string> | undefined;
      let setupFailed: CheckResult | undefined;
      try {
        reportActivity(item, stepId, attempt, "tokama", commandActivity(setupCommand));
        const setupLog = nextSetupLog(item.id, dir);
        const setup = await runOne(runner, setupCommand, worktree.path, signal, itemPath(item.id, setupLog)).finally(() => reportActivity(item, stepId, attempt, "tokama", undefined));
        if (signal.aborted) return stop(WAIT);
        // Kept apart from the checks: it shows as the setup line of the attempt and counts as no check.
        append(item.id, [{ type: "check_result", stepId, attempt, command: setupCommand, exitCode: setup.exitCode, passed: setup.outcome === "passed", outputFile: setupLog, durationMs: Math.max(0, Math.round(setup.durationMs)), setup: true }]);
        const gate = await intact(ctx, worktree);
        if (gate !== undefined) return stop(gate);
        const setupRefs = await refsMoved(item, stepId, attempt, said);
        if (setupRefs !== undefined) return stop(setupRefs);
        // Before staging: a process setup left could still change the files.
        const setupSweep = sweepProblem(item.id, setup, { stepId, attempt, during: "setup", command: setupCommand });
        if (setupSweep !== undefined) return stop(fail(setupSweep));
        if (setup.outcome !== "passed") setupFailed = setup;
      } finally {
        // On every exit, an early one too (Stop, an engine stop): what setup wrote in a folder the agent left alone is no agent's change, and would stop the next stage.
        afterSetup = await retakeSubmodules(item.id, worktree, untouched.value);
        if (!afterSetup.ok) deps.log?.(`item ${item.id}: cannot read the submodule folders after setup: ${afterSetup.error}`);
      }
      if (!afterSetup.ok) return stop(fail(`Cannot read the submodule folders after setup: ${afterSetup.error}`));
      if (setupFailed !== undefined) return { setupFailed };
    }
    const tree = await stage(ctx.item.id, worktree);
    if (!tree.ok) return stop(stageFailed(ctx, tree.error.message, () => fail(`Cannot stage the changes: ${tree.error.message}`)));
    const unread = await recordTree(ctx, worktree, tree.value, fail);
    if (unread !== undefined) return stop(unread);

    const failures: CheckResult[] = [];
    if (commands.length > 0) lineLogOf(item.id, stepId, attempt).add({ by: "tokama", kind: "event", text: `Checks started · ${commands.length} command${commands.length === 1 ? "" : "s"}, run by Tokama`, ref: { tab: "checks", attempt, n: 1 } });
    let afterChecks: Result<void, string> | undefined;
    try {
      for (const [index, command] of commands.entries()) {
        const outputFile = `${dir}/check-${index + 1}.log`;
        reportActivity(item, stepId, attempt, "tokama", commandActivity(command));
        const result = await runOne(runner, command, worktree.path, signal, itemPath(item.id, outputFile)).finally(() => reportActivity(item, stepId, attempt, "tokama", undefined));
        if (signal.aborted) return stop(WAIT);
        // The commands that ran so far: the later ones did not start.
        const ran = commands.slice(0, index + 1);
        const record = (passed: boolean) => append(item.id, [{ type: "check_result", stepId, attempt, command, exitCode: result.exitCode, passed, outputFile, durationMs: Math.max(0, Math.round(result.durationMs)) }]);
        // The next check and the commit must not run beside a process this one left. The attempt records this check as failed, so the card does not tick it.
        const checkSweep = sweepProblem(item.id, result, { stepId, attempt, during: "check", command });
        if (checkSweep !== undefined) {
          record(false);
          return stop(fail(checkSweep, ran));
        }
        if (result.outcome === "refused" || result.outcome === "not-started") {
          // An earlier check may have moved a ref before this one could not start.
          const earlier = await refsMoved(item, stepId, attempt, said, ran);
          if (earlier !== undefined) return stop(earlier);
        }
        if (result.outcome === "refused" || result.outcome === "not-started") {
          // Its log says why; before the commit question it is a failed check and the engineer still decides, otherwise the run fails with the failed check on the attempt.
          writeItemFile(item.id, outputFile, result.output);
          if (!advisory) {
            record(false);
            return stop(fail(`The check could not run. ${commandFailure(result)}`, ran));
          }
        }
        const passed = result.outcome === "passed";
        record(passed);
        if (!passed) failures.push(result);
      }
    } finally {
      // On every exit, an early one too (a check refused, Stop, an engine restart): a file an earlier check wrote in a submodule is no agent's change, and would stop the next stage.
      if (commands.length > 0) {
        afterChecks = await retakeSubmodules(item.id, worktree);
        if (!afterChecks.ok) deps.log?.(`item ${item.id}: cannot read the submodule folders after the checks: ${afterChecks.error}`);
      }
    }
    if (afterChecks !== undefined && !afterChecks.ok) return stop(fail(`Cannot read the submodule folders after the checks: ${afterChecks.error}`, commands));
    // A check that moved the `.git` pointer or the item branch stops the item, pass or fail.
    const gate = await intact(ctx, worktree, { afterChecks: commands });
    if (gate !== undefined) return stop(gate);
    const checkRefs = await refsMoved(item, stepId, attempt, said, commands);
    if (checkRefs !== undefined) return stop(checkRefs);
    return { tree: tree.value, failures };
  };

  const runChecksOf = async (ctx: Context, stepId: StepId, attempt: number, signal: AbortSignal, said: Said | undefined): Promise<Next> => {
    const { item } = ctx;
    // Workflow validation refuses checks in a workflow that can run with no repo; a forged record is refused here.
    if (ctx.repo === undefined) return runFailed(item, stepId, attempt, "crash", "The step waits for checks, which run in a repo, and this item has no repo.", undefined, said);
    const ran = await runChecks(ctx, stepId, attempt, signal, checkCommands(ctx, stepDef(ctx.workflow, stepId)), false, said);
    if ("next" in ran) return withWords(ran.next, said);
    if ("setupFailed" in ran) return askAfterSetupFailed(ctx, stepId, ran.setupFailed);
    if (ran.failures.length === 0) return passStep(item, stepId, [attemptEnded(stepId, attempt, "passed", { tree: ran.tree, said })]);
    // Scrubbed before the feedback is cut to its last part, so a cut inside a secret cannot leave the rest of it.
    return workFailed({ ...ctx, item: store.get(item.id)! }, stepId, attempt, failureText(ran.failures), ran.failures.map(commandFailure).join(" "), said);
  };

  /** The work failed: counts as an attempt; the same failure twice asks, else if_failed (or if_changes_requested) decides. */
  const workFailed = (ctx: Context, stepId: StepId, attempt: number, feedback: string, summary: string, said: Said | undefined): Next => {
    const step = stepDef(ctx.workflow, stepId);
    writeItemFile(ctx.item.id, `${attemptDir(stepId, attempt)}/feedback.txt`, feedback.slice(-FEEDBACK_MAX_BYTES));
    const rule = failureRule(step);
    const item = append(ctx.item.id, [attemptEnded(stepId, attempt, "failed", { detail: summary, said })]);
    if (rule.action === "stop") return { kind: "end", outcome: "failed", detail: `Step ${step.name} failed.` };
    const stored = storedStep(item, stepId);
    const same = sameFailureTwice(stored);
    // Back to itself is a retry: it stays in the round, so max_attempts limits it.
    const sendsBack = rule.action === "back" && rule.stepId !== stepId;
    // Below the limit, or before a send-back: otherwise the limit question comes next anyway.
    if (same !== undefined && (sendsBack || countedAttempts(stored) < attemptLimit(item, stored, step.maxAttempts))) {
      append(item.id, [decision("after_failure", stepId, [RETRY, ...noAction(ctx), STOP], `Step ${step.name} stopped early: ${same}`)]);
      return WAIT;
    }
    switch (rule.action) {
      case "retry":
        return { kind: "attempt", stepId };
      case "back": {
        if (!sendsBack) return { kind: "attempt", stepId };
        const trips = stored.sentBack ?? 0;
        if (trips >= roundTripLimit(item, stored)) {
          const text = `${step.name} sent the work back to ${stepDef(ctx.workflow, rule.stepId).name} ${trips} ${trips === 1 ? "time" : "times"}. Run one more round, or end the item.`;
          append(item.id, [decision("after_failure", stepId, [ONE_MORE_ROUND, ...noAction(ctx), STOP], text)]);
          return WAIT;
        }
        return { kind: "back", stepId };
      }
      case "ask":
        append(item.id, [decision("after_failure", stepId, [RETRY, ...noAction(ctx), STOP], `Step ${step.name} failed. Retry it, or end the item.`)]);
        return WAIT;
    }
  };

  /** Ends the step as failed and enters the step its rule goes back to, which starts a new round there. */
  const sendBack = (ctx: Context, stepId: StepId): Next => {
    const rule = failureRule(stepDef(ctx.workflow, stepId));
    if (rule.action !== "back") throw new Error(`step ${stepId} has no back rule`);
    append(ctx.item.id, [{ type: "step_ended", stepId, result: "failed" }, { type: "step_started", stepId: rule.stepId }]);
    return { kind: "attempt", stepId: rule.stepId };
  };

  /** Ends the step as passed and enters the next one, in the workflow's order. */
  const passStep = (item: StoredItem, stepId: StepId, first: readonly ItemEventBody[]): Next => {
    const steps = item.steps.map((s) => s.id);
    const next = steps[steps.indexOf(stepId) + 1];
    append(item.id, [...first, { type: "step_ended", stepId, result: "passed" }, ...(next === undefined ? [] : [{ type: "step_started" as const, stepId: next }])]);
    return next === undefined ? { kind: "finish" } : { kind: "attempt", stepId: next };
  };

  // ---- finish -----------------------------------------------------------------------------

  /** A commit on the base with exactly this tree and one parent: the commit a crash kept Tokama from recording. */
  const isOurCommit = async (worktree: Worktree, tip: string, tree: string) => {
    const [tipTree, parent, second] = await Promise.all([
      git.revParse(worktree.path, `${tip}^{tree}`),
      git.revParse(worktree.path, `${tip}^1`),
      git.revParse(worktree.path, `${tip}^2`),
    ]);
    return tipTree.ok && tipTree.value === tree && parent.ok && parent.value === worktree.baseCommit && !second.ok;
  };

  /**
   * Whether an automatic removal of the worktree must wait for the engineer: the workflow may edit, commits
   * nothing, and its worktree holds a file that git ignores (a report in an ignored folder), or git cannot say.
   * The staged tree never shows such a file, and nothing else keeps it. A read-only workflow's worktree holds
   * none of the agent's: what its steps wrote was put back. A workflow that commits keeps the rule it had,
   * where the setup command's own ignored files (installed dependencies) are not worth a kept worktree.
   */
  const keepsIgnored = async (workflow: WorkflowRecord, worktree: Worktree): Promise<boolean> => {
    if (readsOnly(workflow) || finishCommits(workflow)) return false;
    const ignored = await git.hasIgnored(worktree.path);
    return !ignored.ok || ignored.value;
  };

  /**
   * A workflow that commits nothing ends done with the answer. When the tree still equals the base
   * the worktree is of no use and the finisher's own discard removes it; files the agent changed
   * anyway are never committed, and the worktree stays for the engineer to look at.
   */
  const finishWithoutCommit = async (ctx: Context, worktree: Worktree, fail: (text: string) => Next): Promise<Next> => {
    const { item } = ctx;
    const staged = await stage(item.id, worktree);
    if (!staged.ok) return stageFailed(ctx, staged.error.message, () => fail(`Cannot stage the changes: ${staged.error.message}`));
    const staging = staged.value;
    const checked = await checkTree(ctx, worktree, staging, fail, (view) => view.diffFiles(worktree.path, worktree.baseCommit, staging));
    if ("next" in checked) return checked.next;
    const files = checked.value;
    if (files === undefined) return fail("Cannot compare the changes with the base commit: the objects were not read.");
    if (!files.ok) return fail(`Cannot compare the changes with the base commit: ${files.error.message}`);
    // A commit the agent made itself stops the item, as on a workflow that commits.
    const [tip, baseTree] = await Promise.all([git.revParse(worktree.path, `refs/heads/${worktree.branch}`), git.revParse(worktree.path, `${worktree.baseCommit}^{tree}`)]);
    if (!tip.ok || tip.value !== worktree.baseCommit) return { kind: "end", outcome: "failed", detail: `Stopped: the item branch ${worktree.branch} moved off its base commit.` };
    if (files.value.length > 0) {
      const count = files.value.length;
      const said = ctx.workflow.finish.includes("findings") ? FINDINGS_DELIVERED : "Finished: the output is the result.";
      append(item.id, [{ type: "item_ended", outcome: "done", detail: detail(`${said} ${count} ${count === 1 ? "file" : "files"} changed in the worktree; this workflow commits nothing.`) }]);
      return WAIT;
    }
    // The worktree is removed only while the tree is still the base: nothing is lost.
    if (!baseTree.ok || baseTree.value !== staged.value) return fail("Cannot confirm that the worktree holds no change.");
    // A tree equal to the base does not show a file that git ignores. A workflow that may edit keeps its worktree while one is there.
    if (await keepsIgnored(ctx.workflow, worktree)) {
      append(item.id, [{ type: "item_ended", outcome: "done", detail: detail(`${ctx.workflow.finish.includes("findings") ? FINDINGS_DELIVERED : "Finished: the output is the result."} Files that git ignores stay in the worktree; this workflow commits nothing.`) }]);
      return WAIT;
    }
    append(item.id, [{ type: "item_ended", outcome: "done", detail: ctx.workflow.finish.includes("findings") ? FINDINGS_DELIVERED : "Nothing changed: the output is the result." }]);
    const removed = finisher.start(item.id, "discard");
    if (!removed.ok) deps.log?.(`item ${item.id}: the unused worktree was not removed: ${removed.error.message}`);
    return WAIT;
  };

  /**
   * After an item ended on an answer with no change: the worktree goes only while its branch is
   * still at the base commit and its tree still equals the base tree, so nothing is lost. Files
   * the engineer added meanwhile keep it; the engineer decides what to do with them.
   */
  const removeUnusedWorktree = async (itemId: ItemId): Promise<void> => {
    const item = store.get(itemId);
    if (item === undefined) return;
    const ctx = contextOf(item);
    if (isNext(ctx)) return;
    const worktree = worktreeOf(ctx);
    if (worktree === undefined) return;
    const [tip, baseTree, staged] = await Promise.all([
      git.revParse(worktree.path, `refs/heads/${worktree.branch}`),
      git.revParse(worktree.path, `${worktree.baseCommit}^{tree}`),
      stage(itemId, worktree),
    ]);
    if (!tip.ok || tip.value !== worktree.baseCommit || !baseTree.ok || !staged.ok || staged.value !== baseTree.value) return;
    if (await keepsIgnored(ctx.workflow, worktree)) return;
    const removed = finisher.start(itemId, "discard");
    if (!removed.ok) deps.log?.(`item ${itemId}: the unused worktree was not removed: ${removed.error.message}`);
  };

  const finish = async (ctx: Context): Promise<Next> => {
    const { item } = ctx;
    // An item with no repo changes nothing to commit: it ends with its words, and its scratch folder stays until Discard.
    if (ctx.scratch !== undefined) {
      append(item.id, [{ type: "item_ended", outcome: "done", detail: ctx.workflow.finish.includes("findings") ? FINDINGS_DELIVERED : "Finished: the output is the result." }]);
      return WAIT;
    }
    const worktree = worktreeOf(ctx);
    if (worktree === undefined) return { kind: "end", outcome: "failed", detail: "The item's worktree has no recorded base commit." };
    const gate = await intact(ctx, worktree, { branchMayMove: true });
    if (gate !== undefined) return gate;
    const fail = (text: string) => askRunFailure(item, text);
    // `finish:` says what the item delivers: only a workflow that lists commit or pull-request commits.
    if (readsOnly(ctx.workflow) || !finishCommits(ctx.workflow)) return finishWithoutCommit(ctx, worktree, fail);

    // The tree to commit: the one you approved, when no attempt ran after you were asked (even the
    // base tree, when the step changed nothing); else the last one the checks passed on or a
    // reviewer approved; without either, the worktree as it is now.
    const approval = item.decisions.findLast((d) => d.kind === "plan_approval" && d.tree !== undefined && d.resolved?.choice === APPROVE.id);
    const approvedLast = approval !== undefined && !item.steps.some((s) => s.attempts.some((a) => a.endedAt !== undefined && a.endedAt > approval.askedAt));
    const recorded = lastTree(item);
    let tree: string;
    // Files changed after that tree are not committed unless the engineer says so.
    let compare: "approved" | "checked" | undefined;
    if (approvedLast) {
      tree = approval.tree!;
      compare = "approved";
    } else if (recorded === undefined) {
      const staged = await stage(item.id, worktree);
      if (!staged.ok) return stageFailed(ctx, staged.error.message, () => fail(`Cannot stage the changes: ${staged.error.message}`));
      tree = staged.value;
    } else {
      tree = recorded.tree!;
      if (item.steps.some((s) => s.attempts.some((a) => a !== recorded && a.endedAt !== undefined && a.endedAt > recorded.endedAt!))) compare = "checked";
    }
    if (compare !== undefined) {
      const staged = await stage(item.id, worktree);
      if (!staged.ok) return stageFailed(ctx, staged.error.message, () => fail(`Cannot stage the changes: ${staged.error.message}`));
      if (staged.value !== tree && !treeAnswered(item, staged.value, COMMIT_CHECKED.id)) {
        const changed = await changedPaths(worktree, tree, staged.value);
        const [text, commitChoice] =
          compare === "approved"
            ? [`The worktree changed after you approved it; only the approved change is committed. Changed:\n${changed}`, choice(COMMIT_CHECKED.id, "Commit the approved tree")]
            : [`A step after the checks changed files; only checked work is committed. Changed:\n${changed}`, COMMIT_CHECKED];
        append(item.id, [decision("tamper", undefined, [commitChoice, STOP], text, { tree: staged.value })]);
        return WAIT;
      }
    }
    const unread = await recordTree(ctx, worktree, tree, fail);
    if (unread !== undefined) return unread;

    // The reviewed tree, the checked tree and the committed tree are one tree.
    const reviewers = new Set(ctx.workflow.steps.filter((s) => s.doneWhen === "reviewer approves").map((s) => s.id));
    let reviewed: AttemptRecord | undefined;
    for (const step of item.steps.filter((s) => reviewers.has(s.id))) {
      for (const a of step.attempts) if (a.tree !== undefined && (reviewed === undefined || a.endedAt! >= reviewed.endedAt!)) reviewed = a;
    }
    if (reviewed !== undefined && reviewed.tree !== tree && !treeAnswered(item, tree, COMMIT_ANYWAY.id)) {
      append(item.id, [decision("tamper", undefined, [COMMIT_ANYWAY, STOP], "The tree to commit is not the one the reviewer approved: a later step changed it.", { tree })]);
      return WAIT;
    }

    const done = async (commit: string): Promise<Next> => {
      const change = await readChange(git, worktree.path, worktree.baseCommit, commit, { planFiles: approvedPlanFiles(item.steps), log: (text) => deps.log?.(`item ${item.id}: ${text}`) });
      append(item.id, [{ type: "item_ended", outcome: "done", detail: detail(`Committed ${commit.slice(0, 12)} on ${worktree.branch}.`), commits: [{ repoId: ctx.repo!.id, commit }], change, tree }]);
      return WAIT;
    };
    const tip = await git.revParse(worktree.path, `refs/heads/${worktree.branch}`);
    if (!tip.ok) return fail(`Cannot read the item branch: ${tip.error.message}`);
    if (tip.value !== worktree.baseCommit) {
      if (await isOurCommit(worktree, tip.value, tree)) {
        // A crash can have come before `commitItem` reset the worktree's index to the commit.
        await resetWorktreeIndex(git, worktree.path, (text) => deps.log?.(`item ${item.id}: ${text}`));
        return done(tip.value);
      }
      return { kind: "end", outcome: "failed", detail: `Stopped: the item branch ${worktree.branch} moved off its base commit.` };
    }
    const commitTree = (toCommit: string) =>
      refLedger.around(ctx.repo!.path, [branchRef(worktree.branch)], () => commitItem(git, worktree.path, worktree, { id: item.id, title: workHeadline(item) ?? item.title, text: item.text, tree: toCommit }, (text) => deps.log?.(`item ${item.id}: ${text}`)));
    const commit = await commitTree(tree);
    if (!commit.ok && commit.error.reason === "nothing-to-commit") {
      // Setup's own files are not the item's change; when they are all there is, the engineer can still commit them.
      // Only when nothing but setup's own files differs: a file planted after an approval is not setup's to commit.
      const setupOnly = await onlySetupFilesDiffer(item.id, worktree, tree);
      if (setupOnly !== undefined) {
        const named = setupOnly.paths;
        const withSetup = setupOnly.tree;
        const said = `Setup wrote ${named.slice(0, 5).join(", ")}${named.length > 5 ? ` and ${named.length - 5} more` : ""}; they are not in the commit.`;
        if (treeAnswered(item, withSetup, INCLUDE_SETUP.id)) {
          const unread = await recordTree(ctx, worktree, withSetup, fail);
          if (unread !== undefined) return unread;
          const included = await commitTree(withSetup);
          if (!included.ok) return askCommitFailure(item, withSetup, included.error.message);
          return done(included.value);
        }
        if (!treeAnswered(item, withSetup, LEAVE_SETUP.id)) {
          append(item.id, [decision("tamper", undefined, [INCLUDE_SETUP, LEAVE_SETUP], `The item made no changes of its own. ${said}`, { tree: withSetup })]);
          return WAIT;
        }
        append(item.id, [{ type: "item_ended", outcome: "done", detail: detail(`The item made no changes, so there is nothing to commit. ${said}`), change: { files: 0 } }]);
        return WAIT;
      }
      append(item.id, [{ type: "item_ended", outcome: "done", detail: "The item made no changes, so there is nothing to commit.", change: { files: 0 } }]);
      return WAIT;
    }
    if (!commit.ok) return askCommitFailure(item, tree, commit.error.message);
    return done(commit.value);
  };

  // ---- the loop -----------------------------------------------------------------------------

  const perform = async (itemId: ItemId, next: Next, signal: AbortSignal): Promise<Next> => {
    const item = store.get(itemId);
    if (item === undefined || item.outcome !== undefined || item.deleted || signal.aborted) return WAIT;
    if (next.kind === "end") {
      endItem(itemId, next.outcome, next.detail, next.said);
      if (next.removeUnused === true) await removeUnusedWorktree(itemId);
      return WAIT;
    }
    if (openDecisions(item).length > 0) return WAIT;
    if (next.kind === "begin") return begin(item, signal);
    const ctx = contextOf(item);
    if (isNext(ctx)) return ctx;
    switch (next.kind) {
      case "attempt": {
        const blocked = beforeAttempt(ctx, next.stepId);
        if (blocked !== undefined) return blocked;
        if (stepDef(ctx.workflow, next.stepId).doneWhen !== "reviewer approves") return runAttempt(ctx, next.stepId, signal);
        const tree = await reviewTree(ctx, next.stepId);
        return typeof tree === "string" ? runAttempt({ ...ctx, item: store.get(itemId)! }, next.stepId, signal, tree) : tree;
      }
      case "after_agent":
        return afterAgent(ctx, next.stepId, next.attempt, signal);
      case "pass":
        return passStep(item, next.stepId, []);
      case "back":
        return sendBack(ctx, next.stepId);
      case "finish":
        return finish(ctx);
      case "wait":
        return WAIT;
    }
  };

  /** Runs the loop from `first` until it waits; one run at a time per item. */
  const drive = (itemId: ItemId, first: Next): Promise<void> => {
    const entry = liveOf(itemId);
    entry.chain = entry.chain.then(async () => {
      const { signal } = entry.controller;
      try {
        for (let next = first; next.kind !== "wait"; ) next = await perform(itemId, next, signal);
      } catch (error) {
        try {
          if (!signal.aborted) recordCrash(itemId, error);
        } catch {
          // Nothing more can be recorded; restart recovery takes the item from its log.
        }
      }
      if (store.get(itemId)?.outcome !== undefined) forget(itemId);
    });
    return entry.chain;
  };

  /** A bug or a failed write: the attempt (if any) becomes a run failure and the engineer decides. */
  const recordCrash = (itemId: ItemId, error: unknown): void => {
    const item = store.get(itemId);
    if (item === undefined || item.outcome !== undefined) return;
    const text = `Tokama hit an error: ${error instanceof Error ? error.message : String(error)}`;
    const open = openAttempt(item);
    const ended = open === undefined ? undefined : attemptEnded(open.step.id, open.attempt.attempt, "run_failed", { failure: "crash", detail: text });
    // Like any end: its line is written first, and the end records what the lines ran.
    if (ended !== undefined) writeEventLines(item, ended);
    store.append(itemId, [...(ended === undefined ? [] : [withRan(itemId, withOutputCut(itemId, ended))]), decision("run_failure", open?.step.id ?? item.currentStepId, [RETRY, STOP], text)]);
  };

  /**
   * "Send the output to the agent": the attempt whose setup failed ends as a failed one (it counts),
   * and the setup's output becomes the feedback of the step's next attempt, like a failed check's.
   * When the attempt is no longer open (a restart ended it), nothing is written and the answer
   * carries on like Retry step.
   */
  const closeAttemptWithSetupOutput = async (item: StoredItem, asked: StoredDecision): Promise<StoredItem> => {
    const open = openAttempt(item);
    if (open === undefined || asked.stepId === undefined || open.step.id !== asked.stepId || asked.setupFailed === undefined) return item;
    const { stepId } = asked;
    const attempt = open.attempt.attempt;
    const failed = asked.setupFailed;
    // The end of the log only (it can be large, and may hold invalid UTF-8): read the tail, take the
    // terminal codes out, hide our folders, then secrets, and only then cut to the feedback size.
    const tail = await readTextTail(itemPath(item.id, open.attempt.setup?.outputFile ?? `${attemptDir(stepId, attempt)}/setup.log`), { maxBytes: SETUP_FEEDBACK_READ_BYTES, maxLines: 5000, countLinesUpTo: 0 });
    const output = tail.ok ? terminalText(tail.value.text) : "(the setup's output could not be read)";
    const head = scrubTokens(scrub(`$ ${failed.command} (${failed.exitCode === undefined ? failed.ended.replaceAll("_", " ") : `exit ${failed.exitCode}`})`));
    const body = scrubTokens(scrub(output)).slice(-Math.max(0, FEEDBACK_MAX_BYTES - head.length - 1));
    writeItemFile(item.id, `${attemptDir(stepId, attempt)}/feedback.txt`, `${head}\n${body}`);
    return append(item.id, [attemptEnded(stepId, attempt, "failed", { detail: "The setup failed before the checks; its output went to the agent." })]);
  };

  /** The step a decision was about and its agent's name, when the record still names them. */
  const stepAndAgent = (item: StoredItem, asked: StoredDecision): { readonly step: WorkflowStepDef | undefined; readonly who: string } => {
    const ctx = contextOf(item);
    const step = isNext(ctx) || asked.stepId === undefined ? undefined : ctx.workflow.steps.find((s) => s.id === asked.stepId);
    const found = isNext(ctx) || step === undefined ? undefined : deps.agent(ctx.repo, step.agentId, ctx.workflow);
    return { step, who: found !== undefined && "name" in found ? found.name : "The agent" };
  };

  /** Why an item ended with its agent's question unanswered: the step and the agent, when the record still names them. */
  const unansweredDetail = (item: StoredItem, asked: StoredDecision): string => {
    const { step, who } = stepAndAgent(item, asked);
    return detail(step === undefined ? `Stopped: ${who} asked a question and got no answer.` : `Stopped at ${step.name}: ${who} asked a question and got no answer.`);
  };

  /** Why an item ended after its agent changed nothing and the engineer chose not to go on. */
  const nothingChangedDetail = (item: StoredItem, asked: StoredDecision): string => {
    const { step } = stepAndAgent(item, asked);
    return detail(step === undefined ? "Nothing changed · ended" : `Nothing changed · ended at ${step.name}`);
  };

  /**
   * What an answer means, read from the item as the log has it once no question is open. A
   * restart can leave a question and a run failure open together; whichever is answered last, an
   * answer whose attempt has ended carries on like Retry step.
   */
  const nextAfter = (item: StoredItem, asked: StoredDecision, chosen: string): Next => {
    // Nobody answered: the item stops (it is not delivered work), and a worktree that holds no change goes.
    if (chosen === STOP.id && asked.kind === "agent_question") return { kind: "end", outcome: "stopped", detail: unansweredDetail(item, asked), removeUnused: true };
    // There is no work to keep: the item is stopped, not done, and its empty worktree goes.
    if (chosen === STOP.id && asked.kind === "nothing_changed") return { kind: "end", outcome: "stopped", detail: nothingChangedDetail(item, asked), removeUnused: true };
    // Stopped at the findings is not done: the findings stay readable, and the worktree, which holds nothing, goes.
    if (chosen === STOP.id && asked.kind === "findings_ready") return { kind: "end", outcome: "stopped", detail: "Stopped at the findings.", removeUnused: true };
    if (chosen === STOP.id) return { kind: "end", outcome: "stopped", detail: "Stopped by the engineer." };
    if (chosen === NO_ACTION.id) {
      return asked.proposes === "no_change"
        ? { kind: "end", outcome: "no_action_needed", detail: NO_CHANGE_DETAIL, removeUnused: true }
        : { kind: "end", outcome: "no_action_needed", detail: "Ended: no action needed." };
    }
    if (openDecisions(item).length > 0) return WAIT;
    const carryOn = (): Next => {
      if (!item.steps.some((s) => s.state !== "pending")) return { kind: "begin" };
      return item.currentStepId === undefined ? { kind: "finish" } : { kind: "attempt", stepId: item.currentStepId };
    };
    switch (asked.kind) {
      case "plan_approval":
        if (asked.stepId === undefined || asked.stepId !== item.currentStepId) return carryOn();
        return chosen === APPROVE.id ? { kind: "pass", stepId: asked.stepId } : { kind: "attempt", stepId: asked.stepId };
      case "tamper": {
        // The attempt that asked is still open: the check reads the objects again from where it stopped, and no agent runs.
        const open = openAttempt(item);
        if (chosen === CHECK_AGAIN.id && open !== undefined && open.step.id === asked.stepId) return { kind: "after_agent", stepId: open.step.id, attempt: open.attempt.attempt };
        return carryOn();
      }
      case "findings_ready":
        // Done delivers the findings (the attempt that wrote them already passed); a follow-up runs the step again.
        if (asked.stepId === undefined || asked.stepId !== item.currentStepId) return carryOn();
        return chosen === FINDINGS_DONE.id ? { kind: "pass", stepId: asked.stepId } : { kind: "attempt", stepId: asked.stepId };
      case "commit_failure":
        // The commit is all that is left: no step runs again, whatever the item's current step is.
        return { kind: "finish" };
      case "agent_question":
      case "nothing_changed":
        // The reply starts the step's next attempt, which reads the answer from the log.
        return asked.stepId === undefined || asked.stepId !== item.currentStepId ? carryOn() : { kind: "attempt", stepId: asked.stepId };
      case "after_failure":
        // Run one more round: the step that asked sends the work back once more.
        return chosen === ONE_MORE_ROUND.id && asked.stepId !== undefined && asked.stepId === item.currentStepId ? { kind: "back", stepId: asked.stepId } : carryOn();
      case "run_failure": {
        // A setup that failed before a step's checks left its attempt open: run it, and the checks, again, with no agent call.
        const open = openAttempt(item);
        if (asked.setupFailed?.when === "checks" && chosen === RERUN_SETUP.id && open !== undefined && open.step.id === asked.stepId) {
          return { kind: "after_agent", stepId: open.step.id, attempt: open.attempt.attempt };
        }
        return carryOn();
      }
      case "budget":
      case "cloud_summary":
      case "outside_change":
        return carryOn();
    }
  };

  // ---- start up: recovery, then pick up items that were starting or finishing ---------------

  // close() aborts recovery: what it has not recorded yet, the next start's recovery records.
  const recoveryAbort = new AbortController();
  let closing = false;
  // Set by stopStarting() and close(): no item starts and no command is taken; the queries still answer until close().
  let noCommands = false;
  const ready = (async () => {
    const recovered = await recoverItems(store, {
      table: deps.processes,
      clock,
      signal: recoveryAbort.signal,
      deliveredBefore: (item, stepId) => findingsEndItemByThemselves(item, stepId),
      ...(deps.recoveryGraceMs !== undefined && { graceMs: deps.recoveryGraceMs }),
    });
    if (!noCommands) finisher.recover();
    for (const item of store.list()) {
      if (noCommands) break;
      // An item that ended while the engine was down (or before its copies went) still has them.
      if (!item.deleted && item.outcome !== undefined && item.reads !== undefined && item.readCopies !== undefined && item.hostId === store.hostId) void releaseReads(item.id);
      if (!item.deleted && item.outcome !== undefined) void noteLeftovers(item.id);
      if (item.deleted || item.outcome !== undefined || item.hostId !== store.hostId || openDecisions(item).length > 0) continue;
      if (!item.steps.some((s) => s.state !== "pending")) void drive(item.id, { kind: "begin" });
      else if (item.currentStepId === undefined) void drive(item.id, { kind: "finish" });
    }
    return recovered;
  })();
  // Callers see a failed recovery through the commands; it is never an unhandled rejection.
  ready.catch(() => undefined);

  const failure = (code: CommandErrorCode, message: string): Result<never, CommandError> => err({ code, message });
  const closed = (): Result<never, CommandError> => failure("invalid_state", "The engine is shutting down.");

  /** A step's attempt by the step's index, for the queries; the ids come from the stored item, never from the query. */
  const attemptOf = async (itemId: ItemId, stepIndex: number, attempt: number): Promise<Result<{ item: StoredItem; step: StoredStep; record: AttemptRecord }, CommandError>> => {
    await ready;
    if (closing) return closed();
    const item = store.get(itemId);
    if (item === undefined || item.deleted) return failure("not_found", `No item ${itemId}.`);
    const step = item.steps[stepIndex];
    if (step === undefined) return failure("not_found", `Item ${itemId} has no step ${stepIndex + 1}.`);
    const record = step.attempts.find((a) => a.attempt === attempt);
    if (record === undefined) return failure("not_found", `The step has no attempt ${attempt}.`);
    return ok({ item, step, record });
  };

  const filesOf = (itemId: ItemId, stepId: StepId, attempt: number) => ({
    path: (name: string) => itemPath(itemId, `${attemptDir(stepId, attempt)}/${name}`),
    itemPath: (rel: string) => itemPath(itemId, rel),
  });

  /** The checks a step runs after its agent, as the workflow snapshot and the repo's config give them now. */
  const plannedChecks = (item: StoredItem, stepId: StepId): readonly string[] | undefined => {
    const workflow = parseWorkflowRecord(item.workflow.record);
    if (!workflow.ok) return undefined;
    const step = workflow.value.steps.find((s) => s.id === stepId);
    if (step === undefined) return undefined;
    const repoId = item.repoIds[0];
    const repo = repoId === undefined ? undefined : deps.repo(repoId);
    const commands = checkCommandsOf(workflow.value, step, repo?.checks ?? []);
    return step.checks === undefined && commands.length === 0 ? undefined : commands;
  };

  const liveItem = (itemId: ItemId): Result<StoredItem, CommandError> => {
    const item = store.get(itemId);
    if (item === undefined || item.deleted) return failure("not_found", `No item ${itemId}.`);
    if (item.outcome !== undefined) return failure("invalid_state", `Item ${itemId} has ended.`);
    return ok(item);
  };

  /** Starts an item that has no repo: it works in a scratch folder of its own, made when its first step begins. */
  const startWithoutRepo = (input: StartItemInput, inputs: InputValues | undefined): Result<ItemId, CommandError> => {
    const { workflow } = input;
    if (workflow.source.kind === "repo") return failure("invalid_request", `${workflow.ref} belongs to repo ${workflow.source.repoId} and runs only there.`);
    if (!mayRunWithoutRepo(workflow)) return failure("invalid_request", `${workflow.name} needs a repo.`);
    if ((input.reads?.length ?? 0) > 0) return failure("reads_not_allowed", `${workflow.name} read no repo to start with, so it cannot read others.`);
    if (input.commitByItself === true) return failure("invalid_request", `${workflow.name} has no commit question to skip: it has no repo.`);
    if (deps.scratchRoot === undefined) return failure("invalid_state", "This engine has no scratch folder set up, so an item with no repo cannot start.");
    const workflowVersion = workflow.source.kind === "builtin" ? builtinWorkflowVersion(workflow.id) : undefined;
    const created = store.create({ workflow: withoutRepoContent(workflow), workFolder: "scratch", ...(workflowVersion !== undefined && { workflowVersion }), title: input.title ?? titleFrom(input.text), text: input.text, ...(inputs !== undefined && { inputs }), repoIds: [] });
    if (!created.ok) return failure("invalid_request", created.error.message);
    void drive(created.value.id, { kind: "begin" });
    return ok(created.value.id);
  };

  return {
    ready,

    async startItem(input) {
      await ready;
      if (noCommands) return closed();
      if (input.text.trim() === "") return failure("invalid_request", "The item needs a description.");
      // The values are checked here, whoever asks: what the item keeps is what the workflow declared.
      const inputs = checkStartInputs(input.workflow.inputs, input.inputs);
      if (!inputs.ok) return failure("invalid_request", inputs.error);
      if (input.repoId === undefined) return startWithoutRepo(input, inputs.value);
      const repo = deps.repo(input.repoId);
      if (repo === undefined) return failure("not_found", `No repo ${input.repoId}.`);
      const reads = input.reads ?? [];
      if (reads.length > 0) {
        if (input.workflow.uses.repos.picked !== "read") return failure("reads_not_allowed", `${input.workflow.name} cannot read other repos.`);
        const folders = readFolders([input.repoId, ...reads.map((read) => read.repoId)]);
        if (!folders.ok) return failure("invalid_request", folders.error);
        for (const read of reads) if (deps.repo(read.repoId) === undefined) return failure("read_repo_unknown", `No repo ${read.repoId}.`);
      }
      if (input.commitByItself === true && !offersCommitByItself(input.workflow)) return failure("invalid_request", `${input.workflow.name} has no commit question to skip: its last step does not wait for you.`);
      // Every workflow that commits (not read-only, `commit` or `pull-request` in `finish:`) needs git to know the author: better to hear it now than after an approval.
      // This reads the repo's own folder; a setting that only holds in the item's worktree or branch is caught by the commit_failure question instead.
      if (!readsOnly(input.workflow) && finishCommits(input.workflow)) {
        const who = await git.identity(repo.path);
        if (!who.ok && isIdentityMessage(who.error.message)) return failure("invalid_request", `${IDENTITY_UNKNOWN}, so ${input.workflow.name} could not commit. Run ${IDENTITY_FIX}, then start it again.`);
      }
      const workflowVersion = input.workflow.source.kind === "builtin" ? builtinWorkflowVersion(input.workflow.id) : undefined;
      const created = store.create({ workflow: input.commitByItself === true ? withCommitByItself(input.workflow) : input.workflow, ...(input.commitByItself === true && { commitByItself: true }), ...(workflowVersion !== undefined && { workflowVersion }), title: input.title ?? titleFrom(input.text), text: input.text, ...(inputs.value !== undefined && { inputs: inputs.value }), repoIds: [input.repoId], ...(reads.length > 0 && { reads }) });
      if (!created.ok) return failure("invalid_request", created.error.message);
      void drive(created.value.id, { kind: "begin" });
      return ok(created.value.id);
    },

    async resolveDecision(itemId, decisionId, chosen, note, approver) {
      await ready;
      if (noCommands) return closed();
      const item = liveItem(itemId);
      if (!item.ok) return item;
      const asked = item.value.decisions.find((d) => d.id === decisionId);
      if (asked === undefined || asked.resolved !== undefined) return failure("stale_decision", `Decision ${decisionId} is not open.`);
      if (!asked.choices.some((c) => c.id === chosen)) return failure("invalid_choice", `"${chosen}" is not a choice of ${decisionId}.`);
      const words = note?.trim().slice(0, MAX_NOTE_CHARS) ?? "";
      const approvesPlan = chosen === APPROVE_ID && approvesWithNote(asked);
      if (words !== "" && chosen !== REQUEST_CHANGES.id && chosen !== REPLY_ID && !approvesPlan) return failure("invalid_request", "Only Request changes, a reply and the approval of a plan take a note.");
      if (words === "" && chosen === REPLY_ID) return failure("invalid_request", "A reply needs text: say what the agent should do.");
      // Build anyway runs the step again, and with no note the agent would only say the same.
      if (words === "" && chosen === REQUEST_CHANGES.id && asked.proposes === "no_change") return failure("invalid_request", "Build anyway needs a note that says what should be built.");
      const resolved: ItemEventBody = { type: "decision_resolved", decisionId: asked.id, choice: chosen, ...(words !== "" && { note: words }), ...(approver !== undefined && { approver }) };
      const appended = store.append(itemId, [resolved]);
      if (!appended.ok) return failure("invalid_state", appended.error.message);
      // The answer is a line in the log of the attempt the question was about.
      writeEventLines(appended.value, resolved);
      let latest = appended.value;
      if (chosen === SEND_SETUP_OUTPUT_ID && asked.setupFailed !== undefined && openDecisions(latest).length === 0) latest = await closeAttemptWithSetupOutput(latest, asked);
      const next = nextAfter(latest, asked, chosen);
      if (next.kind !== "wait") void drive(itemId, next);
      return ok(null);
    },

    async askFollowUp(itemId, question, approver) {
      await ready;
      if (noCommands) return closed();
      // What the item's end started (its worktree's removal, its copies') is over before the worktree is made again.
      await releasing.get(itemId);
      await finisher.settled(itemId);
      const item = store.get(itemId);
      if (item === undefined || item.deleted) return failure("not_found", `No item ${itemId}.`);
      const words = question.trim().slice(0, MAX_NOTE_CHARS);
      if (words === "") return failure("invalid_request", "A follow-up needs text: say what to ask.");
      const ctx = contextOf(item);
      if (isNext(ctx)) return failure("invalid_state", "The item's workflow or repo is not available.");
      // A follow-up makes the item's worktree again; an item with no repo has none.
      const repo = ctx.repo;
      if (repo === undefined) return failure("invalid_state", "An item with no repo takes no follow-up. Start a new item with the findings.");
      const last = ctx.workflow.steps.at(-1);
      if (item.hostId !== store.hostId) return failure("invalid_state", "The item belongs to another machine.");
      const findings = item.steps.at(-1)?.attempts.findLast((a) => a.result === "passed" && a.reply?.followUp !== true && a.said?.findings !== undefined);
      const kept = (item.outcome?.commits?.length ?? 0) > 0 || item.finish?.merged !== undefined || item.finish?.pullRequest !== undefined || item.finish?.pushed !== undefined;
      if (item.outcome?.kind !== "done" || last === undefined || last.doneWhen === "you approve" || !followUpWorkflowOk(ctx.workflow) || findings === undefined || kept) {
        return failure("invalid_state", "Only an item that finished with findings, that read its repo and changed nothing, and that did not wait for you on them, takes a follow-up.");
      }
      if (item.finish?.running !== undefined) return failure("invalid_state", `${item.finish.running} is still running.`);
      if (live.has(itemId) || openAttempt(item) !== undefined) return failure("invalid_state", "The item is still finishing. Try again in a moment.");
      const recorded = item.worktrees[0];
      if (recorded?.baseCommit === undefined) return failure("invalid_state", "The item has no worktree with a recorded base commit.");
      // The worktree went when the item finished: it comes back where it was, at the commit the findings were about.
      // The branch is made here, like at Start: the ledger tells the watch of another item in the repo that this write is Tokama's.
      const { branch, dir, baseCommit } = recorded;
      const place = { branch, folder: dir, baseCommit };
      const restored = await refLedger.around(repo.path, [branchRef(branch)], () => restoreWorktree(git, repo, place));
      if (!restored.ok) return failure("invalid_state", detail(`Cannot make the item's worktree again: ${restored.error.message}`));
      // One write: the item is running again at once, and no moment of it waits on Needs you.
      const asked = decision("findings_ready", last.id, [FINDINGS_DONE, ASK_FOLLOW_UP, STOP], "Follow-up on the findings of a finished item.");
      if (asked.type !== "decision_opened") throw new Error("unreachable");
      const resolved: ItemEventBody = { type: "decision_resolved", decisionId: asked.decisionId, choice: REPLY_ID, note: words, ...(approver !== undefined && { approver }) };
      const appended = store.append(itemId, [{ type: "item_reopened", stepId: last.id }, asked, resolved]);
      if (!appended.ok) {
        // No agent runs: the worktree and branch made above go again, so a refused write leaves nothing behind.
        if (restored.value) await refLedger.around(repo.path, [branchRef(branch)], () => discardWorktree(git, repo.path, place));
        return failure("invalid_state", appended.error.message);
      }
      // The question is a line in the log of the attempt it is about.
      writeEventLines(appended.value, resolved);
      void drive(itemId, { kind: "attempt", stepId: last.id });
      return ok(null);
    },

    async decisionDiff(itemId, decisionId, flag) {
      await ready;
      if (closing) return closed();
      const item = store.get(itemId);
      if (item === undefined || item.deleted) return failure("not_found", `No item ${itemId}.`);
      const asked = item.decisions.find((d) => d.id === decisionId);
      if (asked === undefined || asked.resolved !== undefined || (asked.kind !== "plan_approval" && asked.kind !== "commit_failure") || asked.tree === undefined) {
        return failure("stale_decision", `Decision ${decisionId} is not open, or has no change to show.`);
      }
      // A query records nothing: the repo is looked up here, not through contextOf.
      const repoId = item.repoIds[0];
      const repo = repoId === undefined ? undefined : deps.repo(repoId);
      if (repo === undefined) return failure("not_found", `Repo ${repoId ?? "(none)"} is not set up on this machine.`);
      rootsOf(item.id).set(repo.path, `<repo ${repo.id}>`);
      const worktree = worktreeOf({ item, repo });
      if (worktree === undefined) return failure("invalid_state", "The item's worktree has no recorded base commit.");
      // The trees are read as git objects: what the worktree holds now plays no part. Each view hashes the objects again and reads the diff from the bytes it hashed, so it is the diff of the change that a commit would hold.
      const tree = asked.tree;
      const shown = await git.diffTreeChecked(worktree.path, worktree.baseCommit, tree, (view) => diffOf(item, worktree.path, worktree.baseCommit, tree, flag, view));
      if (!shown.ok) return failure("invalid_state", detail(`Cannot read the change: ${shown.error.message}`));
      if (shown.value.forged.length > 0) return failure("invalid_state", detail(`The objects behind the change do not match their ids, so the diff is not shown: ${shown.value.forged.slice(0, FORGED_LISTED).map((object) => `${object.kind} at ${object.path}`).join(", ")}.`));
      const diff = shown.value.read;
      if (diff === undefined || !diff.ok) return failure("invalid_state", detail(`Cannot read the change: ${diff === undefined ? "the objects were not read" : diff.error.message}`));
      return ok({ ...diff.value, worktree: { repoId: repo.id, dir: item.worktrees[0]!.dir, branch: worktree.branch, baseCommit: worktree.baseCommit } });
    },

    async itemDiff(itemId, flag) {
      await ready;
      if (closing) return closed();
      const item = store.get(itemId);
      if (item === undefined || item.deleted) return failure("not_found", `No item ${itemId}.`);
      if (item.outcome === undefined) return failure("invalid_state", `Item ${itemId} has not ended: its change shows with its decisions.`);
      const repoId = item.repoIds[0];
      if (repoId === undefined) return ok({ kind: "none" });
      const repo = deps.repo(repoId);
      if (repo === undefined) return failure("not_found", `Repo ${repoId} is not set up on this machine.`);
      rootsOf(item.id).set(repo.path, `<repo ${repo.id}>`);
      const cannot = (text: string, message: string) => failure("invalid_state", detail(`${text}: ${message}`));

      const merged = item.finish?.merged;
      if (merged !== undefined) {
        // Read in the repo itself: the worktree is usually gone after a merge. Only a repo that
        // reads, with the commit missing, says the commit is gone.
        const top = await git.topLevel(repo.path);
        if (!top.ok) return cannot(`Cannot read repo ${repo.id}`, top.error.message);
        const found = await git.revParse(repo.path, `${merged.commit}^{commit}`);
        if (!found.ok) return ok({ kind: "gone", repoId: repo.id, commit: merged.commit });
        // The recorded commit is the tip the merge left. When the item's commit was already in the
        // base branch (merged by hand), that tip is some later commit: the item's own commit is shown.
        let commit = merged.commit;
        const own = item.outcome.commits?.find((made) => made.repoId === repo.id)?.commit;
        if (own !== undefined && own !== merged.commit) {
          const second = await git.revParse(repo.path, `${merged.commit}^2`);
          if (!second.ok || second.value !== own) {
            const ownFound = await git.revParse(repo.path, `${own}^{commit}`);
            if (!ownFound.ok) return ok({ kind: "gone", repoId: repo.id, commit: own });
            commit = own;
          }
        }
        // The first parent is the base branch before the merge, for a fast-forward and a merge commit alike.
        const parent = await git.revParse(repo.path, `${commit}^1`);
        if (!parent.ok) return cannot("Cannot find the commit before the merge", parent.error.message);
        const diff = await diffOf(item, repo.path, parent.value, commit, flag);
        if (!diff.ok) return cannot("Cannot read the change", diff.error.message);
        return ok({ kind: "merged", ...diff.value, repoId: repo.id, baseBranch: merged.baseBranch, commit, parent: parent.value });
      }
      if (item.finish?.worktreeRemoved === true) return ok({ kind: "none" });
      // A done item has one commit, and that is all Merge and Open PR deliver: it is read in the
      // repo, so files left in the worktree after Done, or a worktree folder that is gone, change nothing.
      const recorded = item.worktrees[0];
      const own = item.state === "done" ? item.outcome.commits?.find((made) => made.repoId === repo.id)?.commit : undefined;
      if (own !== undefined && recorded?.baseCommit !== undefined && recorded.branch !== undefined) {
        // Only a repo that reads, with the commit missing, says the commit is gone.
        const top = await git.topLevel(repo.path);
        if (!top.ok) return cannot(`Cannot read repo ${repo.id}`, top.error.message);
        const found = await git.revParse(repo.path, `${own}^{commit}`);
        if (!found.ok) return ok({ kind: "gone", repoId: repo.id, commit: own });
        const diff = await diffOf(item, repo.path, recorded.baseCommit, own, flag);
        if (!diff.ok) return cannot("Cannot read the change", diff.error.message);
        return ok({ kind: "worktree", ...diff.value, worktree: { repoId: repo.id, dir: recorded.dir, branch: recorded.branch, baseCommit: recorded.baseCommit } });
      }
      const worktree = worktreeOf({ item, repo });
      if (worktree === undefined || !existsSync(worktree.path)) return ok({ kind: "none" });
      // As in the loop, git runs in the worktree only while its `.git` file points to this repo.
      if (!(await pointsHome(git, repo.path, worktree.path))) {
        return failure("invalid_state", "The worktree's .git file no longer points to this repo, so Tokama does not read it.");
      }
      // A temp index: the worktree's own index is left as it is.
      const snapshot = await git.snapshotTree(worktree.path);
      if (!snapshot.ok) return cannot("Cannot read the worktree", snapshot.error.message);
      const diff = await diffOf(item, worktree.path, worktree.baseCommit, snapshot.value.tree, flag);
      if (!diff.ok) return cannot("Cannot read the change", diff.error.message);
      // Files left out of the snapshot still changed: they count as files the diff does not list. A flag's files are all read from the tree.
      const { listed, count } = snapshot.value.skipped;
      const left = count === 0 || flag !== undefined ? {} : { moreFiles: diff.value.moreFiles + count, cut: true, ...(listed.length > 0 && { skipped: listed }) };
      // A tracked file that left the index but stays on disk is both "deleted" in the tree and
      // untracked and left out: it counts once, as left out.
      const named = new Set(listed.map((skip) => skip.path));
      const files = diff.value.files.filter((file) => !(file.status === "deleted" && named.has(file.path)));
      return ok({ kind: "worktree", ...diff.value, files, ...left, worktree: { repoId: repo.id, dir: item.worktrees[0]!.dir, branch: worktree.branch, baseCommit: worktree.baseCommit } });
    },

    async stepOutput(itemId, stepIndex, attempt) {
      await ready;
      if (closing) return closed();
      const item = store.get(itemId);
      if (item === undefined || item.deleted) return failure("not_found", `No item ${itemId}.`);
      const step = item.steps[stepIndex];
      if (step === undefined) return failure("not_found", `Item ${itemId} has no step ${stepIndex + 1}.`);
      const asked = attempt === undefined ? step.attempts.at(-1) : step.attempts.find((a) => a.attempt === attempt);
      if (asked === undefined) return failure("not_found", attempt === undefined ? "The step has not run yet." : `The step has no attempt ${attempt}.`);
      // The ids come from the stored item, never from the query. Errors leave the path out.
      const path = itemPath(item.id, `${attemptDir(step.id, asked.attempt)}/agent.txt`);
      const read = await readTextHead(path, { maxBytes: MAX_STEP_OUTPUT_BYTES });
      if (read.ok && read.value.truncated) {
        // A cut output loses its end, where a reviewer's verdict is: the end comes too. A failed
        // read of it leaves it out; the head still serves.
        const tail = await readTextTail(path, { maxBytes: OUTPUT_TAIL_BYTES, maxLines: Number.MAX_SAFE_INTEGER, countLinesUpTo: 0 });
        return ok({ attempt: asked.attempt, ...read.value, ...(tail.ok && { tail: tail.value.text }) });
      }
      if (read.ok) return ok({ attempt: asked.attempt, ...read.value });
      if (read.error.reason === "not_found") return failure("not_found", `Attempt ${asked.attempt} has no saved output.`);
      if (read.error.reason === "invalid_utf8") return failure("invalid_state", `The output of attempt ${asked.attempt} is not text.`);
      return failure("invalid_state", `Cannot read the output of attempt ${asked.attempt}: ${read.error.message}.`);
    },

    async attemptChecks(itemId, stepIndex, attempt) {
      const found = await attemptOf(itemId, stepIndex, attempt);
      if (!found.ok) return found;
      const { item, step, record } = found.value;
      return ok(await attemptChecks(record, filesOf(item.id, step.id, record.attempt), plannedChecks(item, step.id)));
    },

    async attemptLog(itemId, stepIndex, attempt) {
      const found = await attemptOf(itemId, stepIndex, attempt);
      if (!found.ok) return found;
      const { item, step, record } = found.value;
      return ok(await attemptLog(record, filesOf(item.id, step.id, record.attempt)));
    },

    async attemptLines(itemId, stepIndex, attempt, after = 0, limit = MAX_LINES_PAGE) {
      const found = await attemptOf(itemId, stepIndex, attempt);
      if (!found.ok) return found;
      const { item, step, record } = found.value;
      const read = await readLines(filesOf(item.id, step.id, record.attempt).path("lines.jsonl"), after, Math.min(limit, MAX_LINES_PAGE));
      return ok({ attempt: record.attempt, ...read });
    },

    async attemptFile(itemId, stepIndex, attempt, file) {
      const found = await attemptOf(itemId, stepIndex, attempt);
      if (!found.ok) return found;
      const { item, step, record } = found.value;
      const files = filesOf(item.id, step.id, record.attempt);
      const outputFile = typeof file === "number" ? record.checks[file - 1]?.outputFile : undefined;
      const path =
        file === "transcript" ? files.path("transcript.txt") : file === "setup" ? (record.setup?.outputFile === undefined ? files.path("setup.log") : files.itemPath(record.setup.outputFile)) : outputFile !== undefined ? files.itemPath(outputFile) : files.path(`check-${file}.log`);
      if (!existsSync(path)) {
        return failure("not_found", file === "transcript" ? `Attempt ${record.attempt} has no saved transcript.` : file === "setup" ? `Attempt ${record.attempt} has no saved setup output.` : `Check ${file} of attempt ${record.attempt} has no saved output.`);
      }
      return ok({ path });
    },

    async readCopyPath(itemId, repoId) {
      await ready;
      if (closing) return closed();
      const item = store.get(itemId);
      if (item === undefined || item.deleted) return failure("not_found", `No item ${itemId}.`);
      // Only a copy Tokama recorded as kept, found from the stored item: the query names nothing else.
      const main = item.worktrees[0];
      const repo = item.repoIds[0] === undefined ? undefined : deps.repo(item.repoIds[0]);
      if (main === undefined || repo === undefined || item.keptReads?.some((read) => read.repoId === repoId) !== true) return failure("not_found", `Item ${itemId} keeps no read copy of ${repoId}.`);
      const path = readCopyPath(join(repo.path, ...posix.dirname(main.dir).split("/")), repoId);
      if (!existsSync(path)) return failure("not_found", `The read copy of ${repoId} is not there.`);
      return ok({ path });
    },

    async itemTreePath(itemId) {
      await ready;
      if (closing) return closed();
      const item = store.get(itemId);
      if (item === undefined || item.deleted) return failure("not_found", `No item ${itemId}.`);
      if (item.workFolder === "scratch") {
        const folder = deps.scratchRoot === undefined ? undefined : scratchPath(deps.scratchRoot, item.id);
        return folder !== undefined && existsSync(folder) ? ok({ path: folder, where: "worktree" as const }) : failure("not_found", "The scratch folder of this item is not there any more.");
      }
      const repo = item.repoIds[0] === undefined ? undefined : deps.repo(item.repoIds[0]);
      if (repo === undefined) return failure("not_found", `Item ${itemId} has no repo set up on this machine.`);
      // A merged change is in the repo's own checkout; the worktree is usually gone by then.
      if (item.finish?.merged !== undefined) return existsSync(repo.path) ? ok({ path: repo.path, where: "checkout" as const }) : failure("not_found", `The folder of repo ${repo.id} is not there.`);
      const worktree = worktreeOf({ item, repo });
      if (worktree === undefined || !existsSync(worktree.path)) return failure("not_found", "The worktree of this item is not there any more.");
      return ok({ path: worktree.path, where: "worktree" as const });
    },

    async finishItem(itemId, action, approver) {
      await ready;
      if (noCommands) return closed();
      return finisher.start(itemId, action, approver);
    },

    async acceptGitChanges(itemId) {
      await ready;
      if (noCommands) return closed();
      return finisher.acceptGitChanges(itemId);
    },

    async refreshPullRequest(itemId) {
      await ready;
      if (noCommands) return closed();
      return finisher.refreshPullRequest(itemId);
    },

    async stopItem(itemId) {
      await ready;
      if (noCommands) return closed();
      const item = liveItem(itemId);
      if (!item.ok) return item;
      const entry = liveOf(itemId);
      entry.controller.abort();
      await entry.chain;
      // Stop on a follow-up about the findings of a finished Ask: the findings were delivered before, so the item ends delivered again, with the question unanswered.
      const open = openAttempt(store.get(itemId)!);
      if (open?.attempt.reply?.followUp === true && findingsEndItemByThemselves(store.get(itemId)!, open.step.id)) {
        append(itemId, [attemptEnded(open.step.id, open.attempt.attempt, "stopped", { detail: "Stopped by the engineer." }), { type: "step_ended", stepId: open.step.id, result: "passed" }]);
        // A new entry: the old one's signal is aborted, and the item still has to finish.
        live.delete(itemId);
        void drive(itemId, { kind: "finish" });
        return ok(null);
      }
      endItem(itemId, "stopped", "Stopped by the engineer.");
      forget(itemId);
      return ok(null);
    },

    stopStarting() {
      noCommands = true;
      recoveryAbort.abort();
    },

    async close() {
      closing = true;
      noCommands = true;
      recoveryAbort.abort();
      await ready.catch(() => undefined);
      // Agents and checks stop first; a finish action that is running ends on its own.
      const chains = [...live.values()].map((entry) => {
        entry.controller.abort();
        return entry.chain;
      });
      await Promise.allSettled([...chains, finisher.close(), ...releasing.values()]);
    },

    async settled(itemId) {
      await ready;
      // A run can queue another; wait until the chain stops growing.
      for (let chain = live.get(itemId)?.chain; chain !== undefined; ) {
        await chain;
        const now = live.get(itemId)?.chain;
        chain = now === chain ? undefined : now;
      }
      await finisher.settled(itemId);
      await releasing.get(itemId);
    },
  };
}
