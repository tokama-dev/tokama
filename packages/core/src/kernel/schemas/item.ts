// Item and step records. Steps are stored inside their item, so the
// item's schema version covers them.
import { z } from "zod";
import { MAX_CONNECTION_TOOLS, ToolNameSchema } from "./connections.js";
import { AgentIdSchema, AiCliIdSchema, ConnectionIdSchema, DecisionIdSchema, EpochMsSchema, ItemIdSchema, RepoIdSchema, WorkflowRefSchema } from "./ids.js";
import { AgentCallErrorKindSchema, CallAccessSchema, MAX_SERVER_NAME, MAX_SKIPPED_SERVERS, SkippedRepoServerSchema } from "./usage.js";

/** The board column a step counts as. */
export const StageSchema = z.enum(["queued", "working", "verifying", "review", "done"]);
export const ItemKindSchema = z.enum(["task", "investigation"]);
export const StepStateSchema = z.enum(["pending", "running", "needs_you", "passed", "failed", "stopped"]);
export const ItemStateSchema = z.enum(["queued", "running", "needs_you", "done", "failed", "stopped"]);
/**
 * What a step may send off the machine. `results` sends the step's inputs and the earlier steps'
 * results, and no repo content: it is the rule of a workflow that uses no repo.
 */
export const DataRuleSchema = z.enum(["none", "summary-after-approval", "repo-and-diff", "results"]);
/** What ends a step: its agent finishing, its checks passing, a reviewer's approval or yours. */
export const DoneWhenSchema = z.enum(["agent finishes", "checks pass", "reviewer approves", "you approve"]);
/** The card's privacy label: "local only" when no step may send anything out. */
export const PrivacySchema = z.enum(["local_only", "local_and_cloud"]);

/** Why the engine asks the engineer. */
export const DecisionKindSchema = z.enum([
  "plan_approval",
  "cloud_summary",
  "outside_change",
  "after_failure",
  "run_failure",
  /** The commit of an approved change failed (git has no author, say): the change is kept, and Commit again tries once more. */
  "commit_failure",
  "budget",
  "tamper",
  "agent_question",
  "nothing_changed",
  /** The last step of a workflow that ends with findings (Investigate incident) has written them: Done, Ask a follow-up or Stop. */
  "findings_ready",
]);

/** How an item ended. `no_action_needed` ends it early without failing. */
export const ItemOutcomeSchema = z.enum(["done", "no_action_needed", "failed", "stopped"]);

/**
 * How an attempt ended. `run_failed` means the run failed, not the work (quota, rate limit, CLI
 * crash, timeout, a silent agent, engine restart); it does not count as an attempt. `asked` means
 * the agent changed no file and asked a question: no check ran, and it does not count either.
 * `no_change` means an attempt of a step that may edit files ended with the item still as it was
 * at its base commit: it is not a pass, no check ran, no retry follows and it does not count.
 */
export const AttemptResultSchema = z.enum(["passed", "failed", "run_failed", "stopped", "asked", "no_change"]);

/** The choice that answers an agent's question with the engineer's reply; it needs a note. */
export const REPLY_ID = "reply";
/** From this many questions of one step on, the card says how often the agent asked. */
export const QUESTION_COUNT_SHOWN_FROM = 3;
/** The longest title, option or why of an agent's ASK line, how many options a question carries (more is read as free text), and how many questions one reply carries. */
export const MAX_ASK_CHARS = 160;
export const MAX_ASK_OPTIONS = 6;
export const MAX_QUESTIONS = 6;

/** How the engineer answers: `pick` one option, `multi` several, `text` in their own words. */
export const QuestionTypeSchema = z.enum(["pick", "multi", "text"]);

/**
 * One question of an agent's ASK line. `picks` are the places in `options` the agent marked with `*`
 * (at most one for `pick`; for `text` the one option, the answer the agent suggests). `unread` is set
 * when the line could not be read: it is then a `text` question with no option and the line as its title.
 */
export const QuestionSchema = z.strictObject({
  title: z.string().min(1).max(MAX_ASK_CHARS),
  type: QuestionTypeSchema,
  options: z.array(z.string().min(1).max(MAX_ASK_CHARS)).max(MAX_ASK_OPTIONS),
  picks: z.array(z.int().nonnegative().max(MAX_ASK_OPTIONS - 1)).max(MAX_ASK_OPTIONS),
  why: z.string().min(1).max(MAX_ASK_CHARS).optional(),
  unread: z.literal(true).optional(),
});

/** The questions an agent asked, in order; `moreQuestions` counts ASK lines past the ones carried. */
export const AskedSchema = z.strictObject({
  questions: z.array(QuestionSchema).min(1).max(MAX_QUESTIONS),
  moreQuestions: z.int().nonnegative(),
});

/**
 * Why a run failed: an agent call error, the agent sent nothing for too long (`silent`, or
 * `tool_silent` while one of its tool calls ran), or the engine stopped while the attempt ran.
 */
export const RunFailureSchema = z.enum([...AgentCallErrorKindSchema.options, "silent", "tool_silent", "engine_restart"]);


/** Connections a step may use, each with the access it asks for ("query", "read-only"). */
export const ConnectionUsesSchema = z
  .array(z.strictObject({ connectionId: ConnectionIdSchema, access: z.string().min(1).max(100), tools: z.array(ToolNameSchema).min(1).max(MAX_CONNECTION_TOOLS).optional() }))
  .max(20);

const GIT_ID = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/, "must be a git object id");

/** What the engineer can do with a done item's branch: merge it locally, open a pull request, or throw it away. */
export const FinishActionSchema = z.enum(["merge", "pull_request", "discard"]);

/**
 * Why a Merge was refused, when it is one of the cases the engineer fixes in the checkout: its
 * uncommitted changes, another branch, a conflict with the base, or files where the merge writes.
 */
export const FinishRefusalSchema = z.enum(["dirty_checkout", "other_branch", "conflict", "files_in_the_way", "steering_changed"]);

/**
 * One change to the repo's shared git config or hooks since the item's baseline: what (`setting
 * core.sshCommand`, `hook pre-push`) and its value before and after, as text, cut to fit.
 */
export const GitChangeSchema = z.strictObject({
  what: z.string().min(1).max(300),
  before: z.string().max(300).optional(),
  after: z.string().max(300).optional(),
});

/**
 * What the repo's own setup command did at Start, reported and never counted as the agent's work:
 * the files it wrote (kept out of the change, its flags and its risk; `moreFiles` past the first
 * 30) and the shared git config or hooks it changed (the same listing Finish shows).
 */
export const SetupWroteSchema = z.strictObject({
  files: z.array(z.string().min(1).max(300)).max(30),
  moreFiles: z.int().positive().optional(),
  git: z.array(GitChangeSchema).max(30),
});

/** A remote URL as Tokama records it: no spaces or control characters, no password in it. */
export const PushUrlSchema = z
  .string()
  .min(1)
  .max(500)
  .regex(/^(?!-)[^\s\p{Cc}]+$/u, "must be a URL with no spaces or control characters")
  .refine((url) => !/^[a-z][a-z0-9+.-]*:\/\/[^/@]*:[^/@]*@/i.test(url), "must not hold a password");

/** A pull request's web page, as the code host gave it. */
export const PullRequestUrlSchema = z
  .string()
  .max(500)
  .regex(/^https:\/\/[A-Za-z0-9.-]+(?::\d+)?\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/\d+$/, "must be a pull request URL");

/** Where a pull request stands on the code host: open, closed without a merge, or merged. */
export const PullRequestStateSchema = z.enum(["open", "closed", "merged"]);
export type PullRequestState = z.output<typeof PullRequestStateSchema>;

/** The longest headline and point a step's agent can have in what it said. */
export const MAX_HEADLINE_CHARS = 140;
export const MAX_POINT_CHARS = 160;
/** The longest "what this run changed" line of an agent's later attempt. */
export const MAX_SINCE_CHARS = 160;
/** The most points carried; the rest are only counted. */
export const MAX_POINTS = 3;

/** The longest part of a plan summary line, and the most choices and risks carried; the rest are only counted. */
export const MAX_PLAN_PART_CHARS = 160;
export const MAX_CHOICES = 7;
export const MAX_RISKS = 3;

const planPart = z.string().min(1).max(MAX_PLAN_PART_CHARS);

/** A choice the agent made that the task did not settle: what was open, what it picked, what that means. `unsure` when the agent said so. */
export const PlanChoiceSchema = z.strictObject({ open: planPart.optional(), picked: planPart, means: planPart.optional(), unsure: z.literal(true).optional() });

export const ReachKindSchema = z.enum(["files", "deps", "services", "secrets"]);

/** One reach line of a plan: the value the agent wrote, or `none` when it wrote none. */
export const PlanReachSchema = z.strictObject({ kind: ReachKindSchema, value: planPart.optional(), none: z.literal(true).optional(), note: planPart.optional() });

/** What a plan the engineer approves says about its choices, reach and risks; any part can be missing. */
export const PlanSummarySchema = z.strictObject({
  choices: z.array(PlanChoiceSchema).max(MAX_CHOICES),
  /** CHOICE lines past the ones carried. */
  moreChoices: z.int().nonnegative(),
  reach: z.array(PlanReachSchema).max(4),
  risks: z.array(planPart).max(MAX_RISKS),
  /** RISK lines past the ones carried. */
  moreRisks: z.int().nonnegative(),
  /** Which risk belongs to which choice, both by place in `risks` and `choices`; a risk with no link is the plan's own. Absent when no RISK line named a choice. */
  riskLinks: z.array(z.strictObject({ risk: z.int().nonnegative().max(MAX_RISKS - 1), choice: z.int().nonnegative().max(MAX_CHOICES - 1) })).max(MAX_RISKS).optional(),
});

/** The most must-fix lines of a review and evidence lines of findings carried; the rest are only counted. Parts are at most `MAX_PLAN_PART_CHARS`. */
export const MAX_MUST_FIX = 5;
export const MAX_EVIDENCE = 5;

/** A line of a review or of findings: where in the code, a log or a commit it is (when the agent said), and what is wrong or shown there. */
export const PlacedNoteSchema = z.strictObject({ where: planPart.optional(), what: planPart });

/** How an evidence line says it was gathered: run or read in this item, run again in this step, taken from notes, or named and not looked at. */
export const EvidenceCheckSchema = z.enum(["checked", "again", "earlier", "not"]);

/** An evidence line: a placed note, with how it was gathered when the line starts with `checked:`, `checked again:`, `from earlier notes:` or `not checked:`. */
export const EvidenceNoteSchema = PlacedNoteSchema.extend({ check: EvidenceCheckSchema.optional() });

/** What a reviewer said must be changed before the work can be approved. */
export const ReviewSaidSchema = z.strictObject({
  mustFix: z.array(PlacedNoteSchema).max(MAX_MUST_FIX),
  /** MUST lines past the ones carried. */
  moreMustFix: z.int().nonnegative(),
});

/** What the last step of a findings workflow said: the evidence behind its answer and the next step it recommends. */
export const FindingsSaidSchema = z.strictObject({
  evidence: z.array(EvidenceNoteSchema).max(MAX_EVIDENCE),
  /** EVIDENCE lines past the ones carried. */
  moreEvidence: z.int().nonnegative(),
  /** How many of ALL the EVIDENCE lines, also those past the ones carried, started with each marker. Absent when no line did, and in older records. */
  checks: z.strictObject({ checked: z.int().nonnegative(), again:z.int().nonnegative(), earlier: z.int().nonnegative(), not: z.int().nonnegative() }).optional(),
  next: planPart.optional(),
});

/** The most notes of the engineer that go to a step (the latest ones), and the most characters of each that are sent. */
export const MAX_YOUR_NOTES = 5;
export const MAX_YOUR_NOTE_CHARS = 600;
/** The answers that go with Approve are kept whole, up to the most the engine stores for a note; the notes together stay within `MAX_YOUR_NOTES_TOTAL_CHARS`. */
export const MAX_YOUR_ANSWERS_CHARS = 2000;
/** The most characters of all notes together that a step is given: with the headings it stays under the notes block's byte limit. */
export const MAX_YOUR_NOTES_TOTAL_CHARS = 6000;
/**
 * A note that the budget leaves fewer than this many characters of is left out whole, never cut to a
 * few characters; its text is then `NOTE_LEFT_OUT`. Whoever raises `MAX_YOUR_NOTES_TOTAL_CHARS` or
 * `MAX_YOUR_ANSWERS_CHARS` works out the notes block's byte limit again.
 */
export const MIN_NOTE_CHARS = 200;
export const NOTE_LEFT_OUT = "left out: over the notes limit";

/**
 * Where Tokama found the place an agent named for a note: a file of the tree, changed by the item or not,
 * or nothing at that file and line. A plan changes nothing yet, so its place is only `found` or `not_found`.
 */
export const NotePlaceSchema = z.enum(["in_change", "outside_change", "found", "not_found"]);

/**
 * One `NOTE:` line: the number of the engineer's note, whether the agent says it kept the note as
 * written, the place it names (a file:line) and what shows it there. `place` is Tokama's own check
 * of `where` and is present exactly when `where` is.
 */
export const NoteAnswerSchema = z.strictObject({
  note: z.int().positive(),
  kept: z.boolean(),
  where: planPart.optional(),
  what: planPart,
  place: NotePlaceSchema.optional(),
});

/**
 * What a step's agent said about its own work, as the row and the cards show it: a headline and
 * up to three points it wrote, or (`first_lines`) the first lines of its reply when it wrote
 * none. `readMinutes` is present exactly when the reply is a must-read.
 */
export const SaidSchema = z.strictObject({
  source: z.enum(["headline", "first_lines"]),
  headline: z.string().min(1).max(MAX_HEADLINE_CHARS),
  points: z.array(z.string().min(1).max(MAX_POINT_CHARS)).max(MAX_POINTS),
  /** POINT lines past the ones carried. */
  morePoints: z.int().nonnegative(),
  /** The reply without its headline block, in UTF-8 bytes. */
  bodyBytes: z.int().nonnegative(),
  readMinutes: z.int().min(1).max(60).optional(),
  /** From a step's second attempt on, when the agent was asked for it: what this run changed compared with the run before; then `headline` is about the whole change. Absent otherwise. */
  since: z.string().min(1).max(MAX_SINCE_CHARS).optional(),
  /** The step changed nothing and its agent said no change is needed: its reply is the answer. Absent otherwise and in older records. */
  noChange: z.literal(true).optional(),
  /** Present exactly when the plan block was asked for and the step changed nothing: empty when the agent wrote none of it. Absent otherwise and in older records. */
  plan: PlanSummarySchema.optional(),
  /** Present exactly when the step is a reviewer step: empty when the agent wrote no MUST line. Absent otherwise and in older records. */
  review: ReviewSaidSchema.optional(),
  /** Present exactly when the step is the last of a workflow that finishes with findings: empty when the agent wrote none. Absent otherwise and in older records. */
  findings: FindingsSaidSchema.optional(),
  /** Present exactly when the attempt was asked to judge the engineer's notes (the rule and the `your notes` block were sent): empty when the agent wrote no valid `NOTE:` line. Absent otherwise and in older records. */
  notes: z.array(NoteAnswerSchema).max(MAX_YOUR_NOTES).optional(),
  /** The questions the agent asked: with no file changed and no plan the attempt ends as `asked`; with a plan, or a change the engineer approves, they ride on the approval. Absent when it asked none. */
  asks: AskedSchema.optional(),
});

/** What a changed file is, for the Changed row and the risk rules; the first six are the sensitive kinds. */
export const TouchKindSchema = z.enum(["dependencies", "migrations", "ci", "infrastructure", "secrets", "sign_in", "tests_added", "tests_edited"]);

/**
 * What Tokama measured on a change, each kind at most once, risk-raising first (the order of this
 * list). `checks_off` and `tests_skipped` count added lines; the others count files, and
 * `new_packages` counts the names it lists.
 */
export const FlagKindSchema = z.enum([
  "checks_off",
  "tests_deleted",
  "new_packages",
  "ci",
  "git_attributes",
  "tests_skipped",
  "deps_manifest_only",
  "deps_lockfile_only",
  "deps",
  "tests_edited",
  "snapshots",
  "test_config",
  "tokama_files",
  "migrations",
  "infrastructure",
  "secrets",
  "sign_in",
  "outside_plan",
]);

/** The most paths and package names one flag carries; `more` counts the paths past them. */
export const FLAG_LIMITS = { paths: 20, names: 10 } as const;

export const FlagSchema = z.strictObject({
  kind: FlagKindSchema,
  count: z.int().positive(),
  /** The first files the flag is about, in the order git lists them. */
  paths: z.array(z.string().min(1).max(4096)).max(FLAG_LIMITS.paths),
  /** Files past `paths`. */
  more: z.int().nonnegative(),
  /** `new_packages` only: "name version" of each package new in a manifest. */
  names: z.array(z.string().min(1).max(300)).max(FLAG_LIMITS.names).optional(),
});

/**
 * What a change to a repo comes to, as counted from one `git diff --numstat`: files and lines,
 * and how many files of each kind. `touches` are counts only; `flags` name the files.
 * `unreadable` says the lines could not be counted: only binary files, too many files to count,
 * or (`unknown`) git did not give the files. `linesScanned` is false when the patch was too large
 * to look for flagged lines, or git showed no lines for a file (a `-diff` attribute): the file
 * flags are complete, the line flags may miss lines. `packagesScanned` is false when a changed
 * `package.json` was not read (too many, too large or unreadable): `new_packages` may miss packages.
 */
export const ChangeSummarySchema = z.strictObject({
  files: z.int().nonnegative(),
  added: z.int().nonnegative().optional(),
  removed: z.int().nonnegative().optional(),
  touches: z.array(z.strictObject({ kind: TouchKindSchema, files: z.int().positive() })).max(8).optional(),
  unreadable: z.enum(["binary_only", "too_large", "unknown"]).optional(),
  flags: z.array(FlagSchema).max(FlagKindSchema.options.length).optional(),
  linesScanned: z.boolean().optional(),
  packagesScanned: z.boolean().optional(),
});

/** Why an item is rated as it is; the words belong to the clients. */
export const RiskReasonSchema = z.enum([
  "no_checks",
  "review_asked_changes",
  "note_not_kept",
  "note_unchecked",
  "no_review_sensitive",
  "no_review_large",
  "no_review_last_attempt",
  "flagged_no_review",
  "flagged_reviewed",
  "very_large",
  "small_checked_reviewed",
  "small_checked",
  "unreadable_change",
]);

/** The risk of a change, from fixed rules over measured facts; no AI judges it. */
export const RiskSchema = z.strictObject({
  level: z.enum(["low", "high", "not_rated"]),
  reasons: z.array(RiskReasonSchema).min(1).max(10),
});

/** Program names of processes Tokama stopped: distinct, in the order found, each the program's file name cut at 32 characters. */
export const StoppedNamesSchema = z.array(z.string().min(1).max(32)).max(5);
export const StoppedDuringSchema = z.enum(["agent", "setup", "check"]);
/** What one sweep stopped that a call left running: `command` is the setup or check command, absent for the agent's call; `at` is when the sweep ended. */
export const StoppedSchema = z.strictObject({
  during: StoppedDuringSchema,
  command: z.string().min(1).max(500).optional(),
  count: z.int().positive(),
  names: StoppedNamesSchema,
  at: EpochMsSchema,
});

/** Why an attempt ran: the step's first run (a run that failed before does not count), after failed checks, after a setup whose output was sent to the agent, after the reviewer asked for changes, after the engineer's Request changes, or as the engineer's answer to a question the agent asked (or note after a run that changed nothing) when no failed check or review sent the step back first. */
export const ATTEMPT_WHYS = ["first", "checks_failed", "setup_failed", "changes_requested", "your_note", "your_answer"] as const;
export const AttemptWhySchema = z.enum(ATTEMPT_WHYS);

/**
 * What an attempt changed in the files since the attempt before it (the first one: since the base
 * commit), counted by Tokama from the two staged trees. `unreadable` says the lines were not
 * counted: only binary files, or too many files; the counts are then absent, never 0.
 */
export const AttemptDeltaSchema = z.strictObject({
  files: z.int().nonnegative(),
  added: z.int().nonnegative().optional(),
  removed: z.int().nonnegative().optional(),
  unreadable: z.enum(["binary_only", "too_large"]).optional(),
});

/**
 * What an ended attempt ran, counted from its log lines. `files` counts different files the agent changed.
 * `read` counts different files the agent opened with its own Read tool; a file it read through a shell
 * command is a command here, not a file. `outsideFiles` counts different paths outside the worktree that
 * Read, LS, Grep or Glob named, and `outsideCommands` the commands that name a path outside it. The last
 * three are absent on an attempt counted before they existed, which is not 0.
 */
export const RanSchema = z.strictObject({
  commands: z.int().nonnegative(),
  files: z.int().nonnegative(),
  questions: z.int().nonnegative(),
  errors: z.int().nonnegative(),
  read: z.int().nonnegative().optional(),
  outsideFiles: z.int().nonnegative().optional(),
  outsideCommands: z.int().nonnegative().optional(),
});

/** Most MCP servers one attempt keeps by name; a call of one more is still made, and not named. */
export const MAX_USED_SERVERS = 50;

/** Most connections one attempt keeps; a step names at most 20. */
export const MAX_ATTEMPT_CONNECTIONS = 20;
/** A connection an attempt's call was given and the AI service it sends it to: a company word, or `routed:<cli>`. Absent for a local agent. */
export const AttemptConnectionGivenSchema = z.strictObject({
  connectionId: ConnectionIdSchema,
  sentTo: z.string().min(1).max(60).optional(),
  /** `false`: the agent was given no tool of this connection. Its results still reach the AI service, through a step the step sees or through the notes. Absent: the agent was given the connection. */
  given: z.literal(false).optional(),
});
/** What an attempt records of one connection: whom its results were sent to, and how often its agent called a tool of it. Never the tool, its input or its result. */
export const AttemptConnectionSchema = AttemptConnectionGivenSchema.extend({ calls: z.int().nonnegative() });

/** The names, never the values, of the extra environment variables an attempt's agent call got. */
export const PassedEnvSchema = z.array(z.string().min(1).max(100)).min(1).max(100);

/** What an attempt's agent ran with when its process started: the AI tool, the model, and the shell and web access the runtime gave it. The agent's file may say something else since. */
export const AgentLaunchSchema = CallAccessSchema.extend({
  cliId: AiCliIdSchema,
  model: z.string().min(1).max(200),
  /** The CLI can continue this call's session: a reply or follow-up goes into it. Absent for a CLI that cannot. */
  resumes: z.literal(true).optional(),
});

/**
 * An attempt that answers an agent's question: the attempt that asked, and whether the agent got the
 * answer in the same session (otherwise in a new one, with its question and the answer).
 * `followUp` marks an attempt that answers the engineer's follow-up question about findings: it
 * does not count toward `max_attempts`.
 */
export const AttemptReplySchema = z.strictObject({
  toAttempt: z.int().min(1),
  sameSession: z.boolean(),
  followUp: z.literal(true).optional(),
  /** For a follow-up: the decision the engineer's question was answered on, so a question is never mixed up with another one. */
  decisionId: DecisionIdSchema.optional(),
});

/** The most follow-ups an item's record lists; the engine keeps no limit. */
export const MAX_FOLLOW_UPS = 50;

/**
 * One follow-up the engineer asked about the findings: the question, the answer (its headline;
 * absent while the agent works), whether the agent got it in the same session, and the evidence
 * its answer added to what the findings listed before.
 */
export const FollowUpSchema = z.strictObject({
  question: z.string().min(1).max(2000),
  answer: z.string().min(1).max(MAX_HEADLINE_CHARS).optional(),
  session: z.enum(["same", "new"]),
  newEvidence: z.array(EvidenceNoteSchema).max(MAX_EVIDENCE),
  /** When the question was asked (UTC epoch ms). */
  at: EpochMsSchema,
});

/** The most repos an item reads besides its own (an Ask across several repos). */
export const MAX_READ_REPOS = 2;

/** Per repo the item only reads: the branches and tags that changed there during an attempt, each in words ("branch side was created"); `more` counts the changes past the 20 kept. */
export const ReadRefsSchema = z
  .array(z.strictObject({ repoId: RepoIdSchema, changes: z.array(z.string().min(1).max(200)).min(1).max(20), more: z.int().positive().optional() }))
  .max(MAX_READ_REPOS);

/** One attempt of a step: one agent session plus its checks. */
export const AttemptSummarySchema = z.strictObject({
  attempt: z.int().min(1),
  /** When the attempt started (UTC epoch ms); the live timer counts from it. */
  startedAt: EpochMsSchema.optional(),
  /** When it ended; absent while it runs. */
  endedAt: EpochMsSchema.optional(),
  /** How long it worked, once it ended: start to end without the time it waited for you. */
  durationMs: z.int().nonnegative().optional(),
  /** Absent while the attempt runs. */
  result: AttemptResultSchema.optional(),
  failure: RunFailureSchema.optional(),
  detail: z.string().min(1).max(500).optional(),
  /** Once it ended: whether its transcript was saved, and how large it is. Absent while it runs and on attempts recorded before these existed. */
  transcriptSaved: z.boolean().optional(),
  transcriptBytes: z.int().nonnegative().optional(),
  /** What the step's agent said, once its attempt ended; absent when the agent said nothing and on attempts recorded before this existed. */
  said: SaidSchema.optional(),
  /** A line of the agent's output was too long for Tokama to read and was skipped; absent when none was. */
  outputCut: z.literal(true).optional(),
  /** The names of the extra environment variables the attempt's agent got, set in Settings › AI CLIs; absent when none. Never values. */
  passedEnv: PassedEnvSchema.optional(),
  /** What the attempt's agent ran with once its process started; absent before that and on attempts recorded before this existed. */
  launch: AgentLaunchSchema.optional(),
  /** The exact model the AI tool reported for the attempt's call (`claude-opus-5-5` for `opus`); absent when the tool did not report one and on attempts recorded before this existed. */
  reportedModel: z.string().min(1).max(200).optional(),
  /** Why the attempt ran. */
  why: AttemptWhySchema.optional(),
  /** Present on an attempt that answers its agent's question; `note` is the engineer's answer (cut), so the Steps tab keeps it after the attempt ended. */
  reply: AttemptReplySchema.extend({ note: z.string().min(1).max(2000).optional() }).optional(),
  /** What the attempt changed since the attempt before; present on an attempt of a step that edits, when Tokama could read it. */
  delta: AttemptDeltaSchema.optional(),
  /** On a step that may not edit: how many files its commands wrote that Tokama put back as they were; absent when none. */
  discarded: z.int().positive().optional(),
  /** The branches and tags that changed during the attempt in a repo the item only reads; absent when none did. The attempt went on: Tokama stops an item only for its own repo. */
  readRefs: ReadRefsSchema.optional(),
  /** What the attempt ran, once it ended; absent when its log lines were not kept and on attempts recorded before the log existed. */
  ran: RanSchema.optional(),
  /** The MCP servers the attempt's agent called, by name only, in the order of their first call; absent when it called none. It grows while the attempt runs. */
  servers: z.array(z.string().min(1).max(MAX_SERVER_NAME)).max(MAX_USED_SERVERS).optional(),
  /** The connections the attempt's agent was given, with the AI service each goes to and the number of tool calls; absent when it was given none and on attempts recorded before this existed. */
  connections: z.array(AttemptConnectionSchema).max(MAX_ATTEMPT_CONNECTIONS).optional(),
  /** The MCP servers the repo's own files define that the attempt's agent was not given, by name with the reason (the first one named for a name); absent when none were left out. */
  repoServersSkipped: z.array(SkippedRepoServerSchema).max(MAX_SKIPPED_SERVERS).optional(),
  /** Whether the attempt's agent loaded the person's own setup; absent when its call was not recorded or did not say. */
  ownSetup: z.boolean().optional(),
  checks: z.array(z.strictObject({ command: z.string().min(1).max(500), passed: z.boolean(), exitCode: z.int().nullable() })).max(20),
  /** The setup that ran before this attempt's checks (the latest run); never counted among `checks`. */
  setup: z.strictObject({ command: z.string().min(1).max(500), passed: z.boolean(), exitCode: z.int().nullable() }).optional(),
  /** What Tokama stopped that this attempt's calls left running, in the order it stopped them; absent when nothing. */
  stopped: z.array(StoppedSchema).max(30).optional(),
});

export const StepRecordSchema = z.strictObject({
  name: z.string().min(1),
  stage: StageSchema,
  state: StepStateSchema,
  /** Absent for steps Tokama runs itself, such as checks. */
  agentId: AgentIdSchema.optional(),
  data: DataRuleSchema,
  /** What ends the step, as its workflow says; absent when the snapshot does not describe the step. */
  doneWhen: DoneWhenSchema.optional(),
  uses: ConnectionUsesSchema.optional(),
  /** One line about the step in its current state, on every step: what it waits for, how it ended. */
  detail: z.string().min(1).max(200).optional(),
  /** The step's attempts so far, oldest first. */
  attempts: z.array(AttemptSummarySchema).max(50).optional(),
  /** The runs that count toward the limit: every attempt but those whose run failed. */
  runs: z.int().nonnegative().optional(),
  /** How often the step may run in the item now: max_attempts plus the runs the engineer granted. */
  maxAttempts: z.int().min(1).max(100).optional(),
  /** While the step runs again after Request changes: the note it was sent with. */
  changesNote: z.string().min(1).max(2000).optional(),
  /** While the step runs again after the engineer answered its agent's question: the reply it was sent with. */
  replyNote: z.string().min(1).max(2000).optional(),
  /** Once the step ended: the time its attempts worked, without the time they waited for you. */
  durationMs: z.int().nonnegative().optional(),
  /** The time the step's questions waited for you, apart from its working time; absent when it never waited. */
  waitedMs: z.int().positive().optional(),
});

/** The choice that answers a step you approve with "change this"; only it may carry a note. */
export const REQUEST_CHANGES_ID = "request_changes";

/** The most must-fix items and first lines an output summary carries. */
export const MAX_SUMMARY_ITEMS = 3;
/** The longest must-fix text or first line an output summary carries. */
export const MAX_SUMMARY_LINE_CHARS = 300;
const summaryLine = z.string().min(1).max(MAX_SUMMARY_LINE_CHARS);

/**
 * What an agent's output says, as far as Tokama can read it: the verdict with its must-fix items
 * (each with the file:line it names, when it names one), or its first lines as written when it has
 * no verdict, or nothing when it is empty. All of it is text from the output.
 */
export const OutputSummarySchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("verdict"),
    verdict: z.enum(["approve", "changes"]),
    mustFix: z.array(z.strictObject({ ref: z.string().min(1).max(200).optional(), text: summaryLine })).max(MAX_SUMMARY_ITEMS),
    /** Must-fix items past the ones carried. */
    more: z.int().nonnegative(),
    /** The first lines, for a verdict without a must-fix list. */
    lines: z.array(summaryLine).max(MAX_SUMMARY_ITEMS),
  }),
  /** `no_verdict`: the step has a verdict format, but the output did not follow it. `none`: the step has none. */
  z.strictObject({ kind: z.literal("lines"), format: z.enum(["no_verdict", "none"]), lines: z.array(summaryLine).min(1).max(MAX_SUMMARY_ITEMS) }),
  z.strictObject({ kind: z.literal("empty") }),
]);

/** What ran after a step's last attempt, for the card of a step that stopped. */
export const StopThenSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("none") }),
  /** The attempt's own checks failed: these commands, of `total`. */
  z.strictObject({ kind: z.literal("checks_failed"), failed: z.array(z.string().min(1).max(500)).min(1).max(20), total: z.int().min(1) }),
  /** The latest attempt of another step that ran after it, with its checks when it had any. */
  z.strictObject({
    kind: z.literal("later"),
    stepIndex: z.int().nonnegative(),
    attempt: z.int().min(1),
    result: AttemptResultSchema,
    checks: z.strictObject({ passed: z.int().nonnegative(), total: z.int().min(1) }).optional(),
  }),
]);

/**
 * A setup command that did not pass: what ran, how it ended and what it said last, as the card
 * for it shows. `when` is `start` before the first step, `checks` before a step's checks (the
 * checks were not started: `checksNotRun` of them).
 */
export const SetupFailedSchema = z.strictObject({
  when: z.enum(["start", "checks"]),
  command: z.string().min(1).max(500),
  ended: z.enum(["failed", "timed_out", "could_not_start"]),
  exitCode: z.int().optional(),
  durationMs: z.int().nonnegative(),
  /** The last line of its output, as text; empty when it printed nothing. */
  lastLine: z.string().max(300),
  checksNotRun: z.int().nonnegative(),
});

/** A question put to the engineer. Present only while the item's state is `needs_you`. */
export const DecisionSchema = z.strictObject({
  id: DecisionIdSchema,
  kind: DecisionKindSchema.optional(),
  stepIndex: z.int().nonnegative(),
  question: z.string().min(1).max(500),
  /** When the question was asked (UTC epoch ms); absent on records from an older engine. */
  askedAt: EpochMsSchema.optional(),
  /** Why the engine asks, e.g. the step's data rule sends data to a cloud agent. */
  why: z.string().min(1).max(500).optional(),
  /** For a cloud-step approval: the exact text that would leave the machine. */
  summaryText: z.string().min(1).max(20_000).optional(),
  /** For a step you approve, and for a commit that failed: the engine serves the change through `decision_diff`. */
  hasDiff: z.boolean().optional(),
  /** For a step you approve: the attempt (of the step at `stepIndex`) whose check commands all passed on exactly the tree the question is about; absent when no check ran on it. */
  checked: z.strictObject({ stepIndex: z.int().nonnegative(), attempt: z.int().positive() }).optional(),
  /** For a step you approve whose agent said no change is needed: ending the item with its answer is what the question proposes. */
  proposes: z.literal("no_change").optional(),
  /** For a setup command that did not pass, at the start or before a step's checks. */
  setupFailed: SetupFailedSchema.optional(),
  /**
   * For an agent's question: what it asked, the answers it suggested, whether the reply goes into
   * the same session (`new`: a session that is given the question and the reply), and how many
   * questions the step has asked so far (1 for the first).
   */
  asks: AskedSchema.extend({ session: z.enum(["same", "new"]), round: z.int().positive() }).optional(),
  /** For "Done with these findings?": whether a follow-up goes into the same session or a new one, which is given the findings and the question. */
  session: z.enum(["same", "new"]).optional(),
  /**
   * For a step that failed or reached a limit: whether it was a limit, what ran after its last
   * ended attempt, and why Tokama stopped, in plain words. What the agent said comes with the
   * attempt's `step_output`.
   */
  stopped: z
    .strictObject({
      limit: z.boolean(),
      then: StopThenSchema,
      why: z.string().min(1).max(500),
    })
    .optional(),
  choices: z
    .array(z.strictObject({ id: z.string().min(1).max(64), label: z.string().min(1).max(64) }))
    .min(1)
    .max(5),
});

/**
 * One repo an item reads, as the item's record shows it: the repo, its part (`main` is where the
 * item lives and its agent starts, `also` is read-only), the branch and the commit read. The
 * commit was fixed at Start: later commits in the repo are not in the answer.
 */
export const ItemReadSchema = z.strictObject({
  repoId: RepoIdSchema,
  /** The repo's folder name in the agent's working folder: the first part of every path the agent writes for it. Clients match by equality, never rebuild it. */
  folder: z.string().min(1).max(64),
  role: z.enum(["main", "also"]),
  /** The base branch. Absent for the main repo until its worktree is made. */
  branch: z.string().min(1).max(200).optional(),
  /** The commit read. Absent for the main repo until its worktree is made. */
  commit: GIT_ID.optional(),
  /**
   * At least this many different files the agent opened in this repo (its Read, Grep and Glob
   * calls; a search of a whole folder counts once). Absent means not known, never 0 files.
   */
  opened: z.int().nonnegative().optional(),
});

/**
 * A note the engineer wrote on the item (a Request changes note, or an answer to an agent's
 * question), as it goes to the later steps. `number` counts all the notes of the item from 1, oldest
 * first, and is the number every step is given; `text` is cut to `MAX_YOUR_NOTE_CHARS` (the answers sent with Approve to `MAX_YOUR_ANSWERS_CHARS`); `givenAt` is
 * the name of the step it was written at; `source` tells a Request changes note from an answer to the
 * question the agent of that step asked; `leftOut` is set on a note the budget had no room for (its `text` is `NOTE_LEFT_OUT`, and no agent is asked about it, so `answers` is empty). `answers` has one slot for each agent that was asked to
 * judge notes: the planner (a step that wrote a plan), the author (the step that edits) and the
 * reviewer; a slot without `answer` is an agent that wrote no valid line for this note.
 */
export const NoteRecordSchema = z.strictObject({
  number: z.int().positive(),
  text: z.string().min(1).max(MAX_YOUR_ANSWERS_CHARS),
  givenAt: z.string().min(1).max(200),
  source: z.enum(["request_changes", "answer"]),
  leftOut: z.literal(true).optional(),
  answers: z
    .array(z.strictObject({ by: z.enum(["planner", "author", "reviewer"]), step: z.string().min(1).max(200), agentId: AgentIdSchema, answer: NoteAnswerSchema.optional() }))
    .max(3),
});

export const ITEM_SCHEMA_VERSION = 1;

export const ItemRecordSchema = z.strictObject({
  schemaVersion: z.literal(ITEM_SCHEMA_VERSION),
  id: ItemIdSchema,
  kind: ItemKindSchema,
  /** The workflow's ref: `<repo>/<id>` or `builtin/<id>`. */
  workflowId: WorkflowRefSchema,
  title: z.string().min(1).max(200),
  /** What the engineer asked for: the description or the pasted alert. */
  text: z.string().max(4000),
  /** Empty for an item with no repo. */
  repoIds: z.array(RepoIdSchema).max(20),
  /** Where the item's agents work: a worktree of its repo, or (an item with no repo) a scratch folder of its own that stays until Discard. */
  workFolder: z.enum(["worktree", "scratch"]).default("worktree"),
  /** Only on an item that reads more than its own repo: the main repo first, then the read-only ones. */
  reads: z.array(ItemReadSchema).min(2).max(1 + MAX_READ_REPOS).optional(),
  /** Started with "Commit by itself when the checks pass" on: the item commits without asking once the checks pass. Absent when off. */
  commitByItself: z.literal(true).optional(),
  privacy: PrivacySchema,
  state: ItemStateSchema,
  createdAt: EpochMsSchema,
  /** The card's one mono line, e.g. `p95 1.8s · 3 of 10 queries`. */
  cardLine: z.string().min(1).max(120).optional(),
  decision: DecisionSchema.optional(),
  steps: z.array(StepRecordSchema),
  /**
   * Once the item ended: agent and check time from its first attempt's start to its end, without
   * the time it waited for you. Absent when no attempt ran.
   */
  durationMs: z.int().nonnegative().optional(),
  /** How the item ended, with the commits it made. Absent while it runs. */
  outcome: z
    .strictObject({
      kind: ItemOutcomeSchema,
      detail: z.string().min(1).max(500).optional(),
      commits: z.array(z.strictObject({ repoId: RepoIdSchema, commit: GIT_ID, branch: z.string().min(1).max(200).optional() })).max(20).optional(),
      /** When the item ended (UTC epoch ms); absent on records from an older engine. */
      at: EpochMsSchema.optional(),
    })
    .optional(),
  /** The follow-up questions the engineer asked about the findings, oldest first; absent when none was asked. */
  followUps: z.array(FollowUpSchema).max(MAX_FOLLOW_UPS).optional(),
  /** Present while "Ask a follow-up…" is offered on a finished item: whether the question goes into the agent's session ("same") or starts a new one that is given the findings ("new"). */
  followUpOffer: z.strictObject({ session: z.enum(["same", "new"]) }).optional(),
  /** The latest notes the engineer wrote on the item (at most `MAX_YOUR_NOTES`) with what the agents said about each; absent when it has none. */
  notes: z.array(NoteRecordSchema).max(MAX_YOUR_NOTES).optional(),
  /** What a done task changed, or what the change waiting for approval would change; absent for a done item from before it was recorded. */
  change: ChangeSummarySchema.optional(),
  /** Rated from the change and the item's checks and reviews, each time it is read; absent when nothing was changed. */
  risk: RiskSchema.optional(),
  /** What the repo's setup command wrote and changed at Start; absent when it did neither. */
  setupWrote: SetupWroteSchema.optional(),
  /** A done item's worktree and what was done with it. Present once a done item has a worktree. */
  finish: z
    .strictObject({
      /** The action running now. */
      running: FinishActionSchema.optional(),
      merged: z.strictObject({ baseBranch: z.string().min(1).max(200), commit: GIT_ID }).optional(),
      /** The pull request Open PR made, and its state as Tokama last read it from the code host (open until it reads another). */
      pullRequest: z.strictObject({ url: PullRequestUrlSchema, state: PullRequestStateSchema }).optional(),
      /** Open PR pushed the branch, whether or not the pull request was opened after it. */
      pushed: z.literal(true).optional(),
      /** The worktree and branch are gone: discarded, or removed after a merge. */
      worktreeRemoved: z.boolean(),
      /** After Discard: how many read copies it removed, and the repos whose copy is still there. */
      readCopiesRemoved: z.int().nonnegative().optional(),
      readCopiesLeft: z.array(RepoIdSchema).min(1).max(20).optional(),
      /** The last action that did not succeed, and why, until the next one starts. */
      failed: z
        .strictObject({
          action: FinishActionSchema,
          detail: z.string().min(1).max(500),
          reason: FinishRefusalSchema.optional(),
          /** With `steering_changed`: what changed, so the engineer can say they made it. */
          changes: z.array(GitChangeSchema).max(30).optional(),
        })
        .optional(),
      /** When the last action ended (UTC epoch ms). */
      at: EpochMsSchema.optional(),
      /** A note on the last result, e.g. why the worktree was kept after a merge. */
      detail: z.string().min(1).max(500).optional(),
      /** Where Open PR pushes, e.g. `github.com/acme/orders-api`; absent when it can't push anywhere. */
      pushTarget: z.string().min(1).max(300).optional(),
    })
    .optional(),
  /**
   * What an item that ended stopped or failed still has on disk: its worktree, and the read
   * copies Tokama kept. Absent for any other item, and once Discard has removed it all. An item
   * with no repo that has ended (done too) has it while its scratch folder is on disk.
   */
  onDisk: z
    .strictObject({
      /** The item has no repo and has ended, and its scratch folder, with what the agent wrote there, is still on disk: Discard removes it. Set for a done item too. */
      scratch: z.literal(true).optional(),
      worktree: z
        .strictObject({
          branch: z.string().min(1).max(200),
          /** Commits on the branch and files not committed, as read when the item ended; absent when they could not be read. */
          commits: z.int().nonnegative().optional(),
          uncommittedFiles: z.int().nonnegative().optional(),
        })
        .optional(),
      readCopies: z.array(z.strictObject({ repoId: RepoIdSchema, reason: z.enum(["changed", "unreadable"]), files: z.int().nonnegative().optional() })).max(20),
    })
    .optional(),
});

export type DecisionKind = z.output<typeof DecisionKindSchema>;
export type FinishAction = z.output<typeof FinishActionSchema>;
export type FinishRefusal = z.output<typeof FinishRefusalSchema>;
export type GitChange = z.output<typeof GitChangeSchema>;
export type SetupWrote = z.output<typeof SetupWroteSchema>;
export type ItemOutcome = z.output<typeof ItemOutcomeSchema>;
export type AttemptResult = z.output<typeof AttemptResultSchema>;
export type RunFailure = z.output<typeof RunFailureSchema>;
export type Ran = z.output<typeof RanSchema>;
export type AttemptSummary = z.output<typeof AttemptSummarySchema>;
export type AttemptWhy = z.output<typeof AttemptWhySchema>;
export type AttemptDelta = z.output<typeof AttemptDeltaSchema>;
export type Said = z.output<typeof SaidSchema>;
export type PlanSummary = z.output<typeof PlanSummarySchema>;
export type ReviewSaid = z.output<typeof ReviewSaidSchema>;
export type Asked = z.output<typeof AskedSchema>;
export type Question = z.output<typeof QuestionSchema>;
export type QuestionType = z.output<typeof QuestionTypeSchema>;
export type AttemptReply = z.output<typeof AttemptReplySchema>;
export type FindingsSaid = z.output<typeof FindingsSaidSchema>;
export type PlacedNote = z.output<typeof PlacedNoteSchema>;
export type NoteAnswer = z.output<typeof NoteAnswerSchema>;
export type NotePlace = z.output<typeof NotePlaceSchema>;
export type NoteRecord = z.output<typeof NoteRecordSchema>;
export type EvidenceCheck = z.output<typeof EvidenceCheckSchema>;
export type EvidenceNote = z.output<typeof EvidenceNoteSchema>;
export type FollowUp = z.output<typeof FollowUpSchema>;
export type PlanChoice = z.output<typeof PlanChoiceSchema>;
export type PlanReach = z.output<typeof PlanReachSchema>;
export type ReachKind = z.output<typeof ReachKindSchema>;
export type SetupFailed = z.output<typeof SetupFailedSchema>;
export type TouchKind = z.output<typeof TouchKindSchema>;
export type ChangeSummary = z.output<typeof ChangeSummarySchema>;
export type FlagKind = z.output<typeof FlagKindSchema>;
export type Flag = z.output<typeof FlagSchema>;
export type RiskReason = z.output<typeof RiskReasonSchema>;
export type Risk = z.output<typeof RiskSchema>;
export type Stage = z.output<typeof StageSchema>;
export type ItemKind = z.output<typeof ItemKindSchema>;
export type ItemRead = z.output<typeof ItemReadSchema>;
export type StepState = z.output<typeof StepStateSchema>;
export type ItemState = z.output<typeof ItemStateSchema>;
export type DataRule = z.output<typeof DataRuleSchema>;
export type Privacy = z.output<typeof PrivacySchema>;
export type ConnectionUses = z.output<typeof ConnectionUsesSchema>;
export type StepRecord = z.output<typeof StepRecordSchema>;
export type Decision = z.output<typeof DecisionSchema>;
export type OutputSummary = z.output<typeof OutputSummarySchema>;
export type StopThen = z.output<typeof StopThenSchema>;
export type ItemRecord = z.output<typeof ItemRecordSchema>;

/** The index of the step the item is in: the first step that has not passed, or -1 when all passed. */
export function currentStepIndex(item: Pick<ItemRecord, "steps">): number {
  return item.steps.findIndex((step) => step.state !== "passed");
}

/**
 * The board column of an item, the one rule every client uses: queued and finished items by
 * their state, others by the stage of their current step.
 */
export function itemStage(item: Pick<ItemRecord, "state" | "steps">): Stage {
  if (item.state === "queued") return "queued";
  if (item.state === "done" || item.state === "stopped" || item.state === "failed") return "done";
  return item.steps[currentStepIndex(item)]?.stage ?? "done";
}

/**
 * What the last step of an item that delivers findings said, from the findings attempt (not a
 * follow-up's): the step's latest passed attempt that is not an answer to a follow-up. Undefined
 * for an item that delivers no findings.
 */
export function findingsOf(item: Pick<ItemRecord, "steps">): Said | undefined {
  const attempts = item.steps.at(-1)?.attempts ?? [];
  return attempts.findLast((a) => a.result === "passed" && a.reply?.followUp !== true && a.said?.findings !== undefined)?.said;
}

/**
 * Whether a finished item offers "Ask a follow-up…": it is done, its last step wrote findings and
 * did not wait for the engineer (an investigation asks on its waiting card), and nothing runs.
 */
export function followUpOffered(item: Pick<ItemRecord, "outcome" | "state" | "steps" | "finish">): boolean {
  if (item.state !== "done" || item.outcome?.kind !== "done" || item.finish?.running !== undefined) return false;
  // An item that committed, merged or pushed took work from the repo into its history: it is not asked about again.
  if ((item.outcome.commits?.length ?? 0) > 0 || item.finish?.merged !== undefined || item.finish?.pullRequest !== undefined || item.finish?.pushed !== undefined) return false;
  return item.steps.at(-1)?.doneWhen !== "you approve" && findingsOf(item) !== undefined;
}

/**
 * Whether a workflow may take follow-ups on a finished item: it only reads its repo and neither
 * commits nor opens a pull request, so the agent that answers can change nothing that is kept.
 */
export function followUpWorkflowOk(workflow: { readonly uses: { readonly repos: { readonly picked?: string | undefined } }; readonly finish: readonly string[] }): boolean {
  return workflow.uses.repos.picked === "read" && workflow.finish.includes("findings") && !workflow.finish.some((f) => f === "commit" || f === "pull-request");
}

/**
 * The attempt a reply or a follow-up carries on from: the step's latest attempt, not counting one
 * that did not finish (a run failure) or a follow-up that the engineer stopped. Such an attempt
 * leaves the question it was given unused; the next one is answered instead.
 */
export function replyAttemptOf<A extends { readonly result?: string | undefined; readonly reply?: { readonly followUp?: true | undefined } | undefined }>(attempts: readonly A[]): A | undefined {
  return attempts.findLast((a) => a.result !== "run_failed" && !(a.result === "stopped" && a.reply?.followUp === true));
}

/**
 * The finish actions a done item offers now, the one rule every client and the engine use. Merge
 * and Open PR need the item's commit; nothing is offered while an action runs or once the
 * worktree is gone; after a pull request only Discard is left.
 */
export function finishActions(item: Pick<ItemRecord, "outcome" | "finish">): FinishAction[] {
  const { finish, outcome } = item;
  if (outcome?.kind !== "done" || finish === undefined || finish.running !== undefined || finish.worktreeRemoved) return [];
  const committed = (outcome.commits?.length ?? 0) > 0 && finish.merged === undefined && finish.pullRequest === undefined;
  return [...(committed ? (["merge", "pull_request"] as const) : []), "discard"];
}
