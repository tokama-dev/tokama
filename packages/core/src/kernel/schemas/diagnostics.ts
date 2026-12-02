// Diagnostics entries: what Tokama records about its own errors and use, so a user can choose to
// send it. One schema for the stored line, the engine API and a server that receives them.
//
// Every field is typed: enums, ids, codes, versions, counts and ranges. The one text field is an
// error's stack, cleaned by the diagnostics redactor before it is written: the error's name and
// its frames, never its message. No field holds code, prompts, agent output, file, repo, workflow
// or item names, paths, emails, tokens or git config.
//
// An entry has no install, machine or AI tool facts; a batch that sends entries carries them once.
import { z } from "zod";
import { AiCliStateSchema } from "./ai-clis.js";
import { AgentIdSchema, AiCliIdSchema, BatchIdSchema, DiagnosticIdSchema, EpochMsSchema, ItemCodeSchema, SessionIdSchema, StepIdSchema, SupportIdSchema, WorkflowIdSchema, WorkflowCodeSchema } from "./ids.js";
import { DataRuleSchema, ItemKindSchema, ItemOutcomeSchema } from "./item.js";
import { TokenUsageSchema } from "./usage.js";

export const DIAGNOSTICS_SCHEMA_VERSION = 2;

/**
 * The version of the list of what sharing sends, which the user agrees to. Raise it when a new
 * kind of data is added (a new event type, a new group of fields); a new value inside a field that
 * is already listed does not raise it. Every shared batch carries the version it was agreed to, and
 * the text the user saw for each version stays in this file's history.
 */
export const SHARING_LIST_VERSION = 2;

/**
 * The words of the question for list version 1, as the user reads them. A change to any word
 * needs a new list version and a new constant; the test pins this one.
 */
export const SHARING_DIALOG_V1 = {
  title: "Share usage and diagnostics with Tokama?",
  intro: "This helps us see what works and fix what breaks. The data goes to Tokama’s own server, run by Tokama’s maker. Tokama works the same with either answer.",
  sharedLabel: "What is shared",
  shared: [
    "Which features you use, and how often.",
    "How agent runs end: finished or stopped and why, how long, token counts, and which AI tool, model and workflow step ran.",
    "Errors and crashes of Tokama itself, with paths and names removed.",
    "The app version, your system (for example macOS 15 or Ubuntu 24.04), your hardware as ranges, how setup went (which AI tools, git and the sandbox were found, number of repos as a range), and a random support id for this install.",
  ],
  neverLabel: "Never shared",
  never: "Your code, task texts, chats, agent answers, file paths, repo and branch names.",
  closing:
    "Entries are sent by themselves while Tokama runs, and are kept 90 days. We open the entries of this install only when you send us its support id with a problem report. You can turn sharing off, or delete what was sent, at any time in Settings › Privacy.",
  privacyLink: "Privacy notice · tokama.dev/privacy",
  dontShare: "Don’t share",
  share: "Share",
  /** Shown above the question once, after the update that adds sharing. */
  updateNote: "Until now nothing was sent unless you pressed Send. That stays so unless you choose Share.",
} as const;

/**
 * The words of the question for list version 2: the setup facts no longer include whether the
 * sandbox was found. The test pins this one too.
 */
export const SHARING_DIALOG_V2 = {
  title: "Share usage and diagnostics with Tokama?",
  intro: "This helps us see what works and fix what breaks. The data goes to Tokama’s own server, run by Tokama’s maker. Tokama works the same with either answer.",
  sharedLabel: "What is shared",
  shared: [
    "Which features you use, and how often.",
    "How agent runs end: finished or stopped and why, how long, token counts, and which AI tool, model and workflow step ran.",
    "Errors and crashes of Tokama itself, with paths and names removed.",
    "The app version, your system (for example macOS 15 or Ubuntu 24.04), your hardware as ranges, how setup went (which AI tools and git were found, number of repos as a range), and a random support id for this install.",
  ],
  neverLabel: "Never shared",
  never: "Your code, task texts, chats, agent answers, file paths, repo and branch names.",
  closing:
    "Entries are sent by themselves while Tokama runs, and are kept 90 days. We open the entries of this install only when you send us its support id with a problem report. You can turn sharing off, or delete what was sent, at any time in Settings › Privacy.",
  privacyLink: "Privacy notice · tokama.dev/privacy",
  dontShare: "Don’t share",
  share: "Share",
  /** Shown above the question once, after the update that adds sharing. */
  updateNote: "Until now nothing was sent unless you pressed Send. That stays so unless you choose Share.",
} as const;

/** The most events one batch holds. */
export const MAX_BATCH_EVENTS = 2000;
/** The most refusals of a whole batch an entry takes before it is marked "not sent". */
export const MAX_SEND_REFUSALS = 3;

/** The longest cleaned stack an entry holds, in characters. */
export const MAX_STACK_CHARS = 3000;
/** The most stack lines an entry holds, the first line (`TypeError: ...`) included. */
export const MAX_STACK_LINES = 30;
/** The longest raw stack a client may report; the engine cleans it and cuts it to `MAX_STACK_CHARS`. */
export const MAX_REPORTED_STACK_CHARS = 16_000;
/**
 * The most the stored entries may take, counted in bytes of the body that sends them all (the
 * indented JSON the user reads). It equals what a receiver takes in one upload, unpacked, so
 * sending every stored entry at once always fits.
 */
export const MAX_DIAGNOSTICS_BYTES = 2 * 1024 * 1024;
/** The most entries one diagnostics_list reply carries. */
export const MAX_LISTED_DIAGNOSTICS = 200;

export const DiagnosticTypeSchema = z.enum(["error", "warning", "usage", "crash", "session_start", "agent_call", "item_outcome"]);
/** The process an entry comes from. */
export const DiagnosticSourceSchema = z.enum(["engine", "desktop", "renderer"]);
/** The sources a client reports for; the engine records its own entries itself. */
export const ClientSourceSchema = z.enum(["desktop", "renderer"]);

/** Where an error was caught. */
export const ErrorWhereSchema = z.enum([
  /** Nothing caught it: the process ends (engine) or keeps going (desktop main, renderer). */
  "uncaught",
  "unhandled_rejection",
  /** An engine API request failed inside the engine. */
  "request",
  /** The engine could not start running items. */
  "startup",
  /** Restart recovery of the items that were running. */
  "recovery",
  /** Item storage or the usage database. */
  "storage",
  "shutdown",
]);

/** A stable code per warning; new codes are added at the end. */
export const WarningCodeSchema = z.enum([
  /** An item's log did not load at start. */
  "item_not_loaded",
  /** The usage database was damaged and was made anew. */
  "index_rebuilt",
  /** The renderer stopped answering for a while. */
  "renderer_unresponsive",
  /** The check for a new app version failed. */
  "update_check_failed",
  /** The download of a new app version failed. */
  "update_download_failed",
  /** Installing a new app version failed; the app kept its version. */
  "update_install_failed",
]);

/** The actions usage counts, each a fixed name. No content, no ids. */
export const UsageActionSchema = z.enum([
  "start_task",
  "start_investigation",
  "approve",
  "request_changes",
  /** Any other answer to a decision: retry, stop, continue. */
  "answer_decision",
  "stop_item",
  "finish_merge",
  "finish_pull_request",
  "finish_discard",
  "accept_git_changes",
  "add_repo",
  "remove_repo",
  "expand_view",
  // Added at the end. The engine counts `suggest_checks` and `try_checks` from its commands; the screens report the others.
  "start_ask",
  "suggest_checks",
  "try_checks",
  "open_insights",
  "open_needs_you",
  "open_settings",
  "open_diagnostics",
  "open_get_started",
  "edit_workflow",
  "edit_agent",
  /** Carrier only: the desktop sends it once after it connects so the engine learns the client and app version. Never counted. */
  "app_start",
]);

/** How a process ended without a clean stop. */
export const CrashKindSchema = z.enum([
  /** It did not stop cleanly last time: found on the next start. */
  "unclean_exit",
  // A renderer that went away, as Electron names the reason.
  "crashed",
  "oom",
  "killed",
  "launch_failed",
  "integrity_failure",
  "abnormal_exit",
  "memory_eviction",
]);

/** RAM, as a range in GB. */
export const RamRangeSchema = z.enum(["<8", "8-16", "16-32", "32-64", "64-128", "128+"]);
/** A GPU's own memory, as a range in GB; null when it shares the system's memory. */
export const VramRangeSchema = z.enum(["<4", "4-8", "8-16", "16-32", "32+"]);

/** A version as programs print it: `2.1.331`, `24.04`, `6.8.0-1015-azure`. */
export const VersionLabelSchema = z.string().regex(/^[0-9A-Za-z][0-9A-Za-z._+-]{0,39}$/, "must be a version");
/** A hardware family name: letters, digits and spaces only, such as `Apple M3 Pro` or `Intel Core i7`. */
const familyName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9 ]{0,39}$/, "must be a family name");

/** General facts about the machine. Ranges and families, never exact amounts; no display, no locale. */
export const MachineFactsSchema = z.strictObject({
  os: z.enum(["macos", "linux", "windows", "other"]),
  /** The OS's own version (macOS 15.2, Windows 10.0.22631); on Linux, the distribution's. */
  osVersion: VersionLabelSchema.nullable(),
  /** Linux only: the distribution's id, such as `ubuntu`. */
  distro: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,31}$/, "must be a distribution id").nullable(),
  arch: z.string().regex(/^[a-z0-9_]{1,16}$/, "must be an architecture"),
  cpu: z.strictObject({ family: familyName, cores: z.int().min(1).max(4096) }),
  ramGb: RamRangeSchema,
  /** Null when the GPU is not known. */
  gpu: z.strictObject({ model: familyName, vramGb: VramRangeSchema.nullable() }).nullable(),
});

/** An AI CLI found on this machine, with the version it printed. */
export const DiagnosticCliSchema = z.strictObject({ cliId: AiCliIdSchema, version: VersionLabelSchema.nullable() });

const envelope = {
  schemaVersion: z.literal(DIAGNOSTICS_SCHEMA_VERSION),
  id: DiagnosticIdSchema,
  /** When it was recorded: milliseconds since the Unix epoch (UTC). */
  at: EpochMsSchema,
  sessionId: SessionIdSchema,
  /** The desktop app's version; null when no app has talked to this engine session yet. */
  appVersion: VersionLabelSchema.nullable(),
  engineVersion: VersionLabelSchema,
};

const count = z.int().min(0);

/**
 * Why an agent call ended as it did. `ok`: it finished. Stopped: a loop guard, the user, or an
 * engine restart (`loop_guard` covers a repeated tool call and no file change for too long). Failed:
 * the run, not the work (the plan's quota, rate limit, login, a crash, a sandbox that refused the
 * call, a missing CLI, output that could not be read, anything else). New values are added at the end.
 */
export const AgentCallReasonSchema = z.enum([
  "ok",
  "loop_guard",
  "silent",
  "tool_silent",
  "turn_cap",
  "timeout",
  "user_stopped",
  "engine_restart",
  "quota",
  "rate_limit",
  "auth",
  "crash",
  "sandbox_refused",
  "cli_missing",
  "output_unreadable",
  "other",
]);
export const AgentCallResultSchema = z.enum(["finished", "stopped", "failed"]);
/** Why an item did not end done: any reason of an agent call except `ok`, or a check or the repo setup that failed. */
export const ItemEndReasonSchema = z.enum([...AgentCallReasonSchema.exclude(["ok"]).options, "checks_failed", "setup_failed"]);

/**
 * The workflow an event belongs to. A workflow that ships with Tokama and is not edited is named by
 * its id and a version (8 hex of a hash of its file). A workflow of the user's own is only a code
 * made on this computer, and `basedOn` names the built-in one it was copied from, or is null.
 */
export const WorkflowEventRefSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("builtin"), id: WorkflowIdSchema, version: z.string().regex(/^[0-9a-f]{8}$/, "must be 8 hex characters") }),
  z.strictObject({ kind: z.literal("custom"), code: WorkflowCodeSchema, basedOn: WorkflowIdSchema.nullable() }),
]);

const stepPlace = { index: z.int().min(1).max(20), of: z.int().min(1).max(20) };
const inRange = ({ index, of }: { index: number; of: number }) => index <= of;

/**
 * A step of a workflow: its place (1-based `index` of `of` steps), its id only in a built-in
 * workflow (null in the user's own), and `role`, a built-in agent's id such as `planner`, or `custom`.
 */
export const StepRefSchema = z.strictObject({ id: StepIdSchema.nullable(), ...stepPlace, role: AgentIdSchema }).refine(inRange, "index must not pass of");
/** Where an item ended: a step's place, as `StepRef` without the role. */
export const StepPlaceSchema = z.strictObject({ id: StepIdSchema.nullable(), ...stepPlace }).refine(inRange, "index must not pass of");

// A step id is the name of a step in a shipped workflow; in the user's own workflow it is the user's text.
const OWN_STEP_ID = "a workflow of the user's own carries no step id";
const callStepIsOwn = ({ workflow, step }: { workflow: { kind: string }; step: { id: unknown } }) => workflow.kind === "builtin" || step.id === null;
const outcomeStepIsOwn = ({ workflow, endedAt }: { workflow: { kind: string }; endedAt: { id: unknown } | null }) => workflow.kind === "builtin" || endedAt === null || endedAt.id === null;

/** A model as events name it: the name a cloud AI tool reports if it starts with a public prefix, a public local model, or `custom`. Never text a user typed. */
export const ModelLabelSchema = z.string().regex(/^[a-z0-9][a-z0-9._:-]{0,47}$/, "must be a model label");

const callCli = z.strictObject({ id: AiCliIdSchema, version: VersionLabelSchema.nullable() });

/** The fields of an `agent_call` entry: one each time an AI tool was called for a step and the call ended. */
export const AgentCallFieldsSchema = z.strictObject({
  /** Joins the calls of one item. */
  item: ItemCodeSchema,
  itemKind: ItemKindSchema,
  workflow: WorkflowEventRefSchema,
  step: StepRefSchema,
  attempt: z.int().min(1).max(50),
  cli: callCli,
  model: ModelLabelSchema.nullable(),
  runsOn: z.enum(["local", "cloud"]),
  dataRule: DataRuleSchema,
  sandbox: z.enum(["on", "off", "unavailable"]),
  result: AgentCallResultSchema,
  reason: AgentCallReasonSchema,
  exitCode: z.int().min(-(2 ** 31)).max(2 ** 32 - 1).nullable(),
  durationMs: count,
  /** Time to the first output; null when there was none. Tells a start that hangs from a run that hangs. */
  firstOutputMs: count.nullable(),
  turns: count,
  /** How many tool calls; never their names or commands. */
  toolCalls: count,
  tokens: TokenUsageSchema,
}).refine(callStepIsOwn, OWN_STEP_ID);

/** The fields of an `item_outcome` entry: one when an item ends. */
export const ItemOutcomeFieldsSchema = z.strictObject({
  item: ItemCodeSchema,
  itemKind: ItemKindSchema,
  workflow: WorkflowEventRefSchema,
  outcome: ItemOutcomeSchema,
  /** Null when the item ended done or needed no action. */
  reason: ItemEndReasonSchema.nullable(),
  /** The step the item ended at; null when it ended before its first step. */
  endedAt: StepPlaceSchema.nullable(),
  agentCalls: count,
  attempts: count,
  durationMs: count,
  /** How long the item waited for the user to answer a question. */
  waitedOnUserMs: count,
  checks: z.strictObject({ run: count, failed: count }),
  /** How many repos, 3 for three or more. */
  repos: z.int().min(0).max(3),
  tokens: TokenUsageSchema,
}).refine(outcomeStepIsOwn, OWN_STEP_ID);

/** The fields of a `session_start` entry: one per engine start. */
export const SessionStartFieldsSchema = z.strictObject({
  reason: z.enum(["first_run", "start", "after_update", "after_crash"]),
  /** The app version of the last session; null on a first run. */
  previousAppVersion: VersionLabelSchema.nullable(),
  client: z.enum(["desktop", "cli", "none"]),
  setup: z.strictObject({
    clis: z.array(z.strictObject({ cliId: AiCliIdSchema, state: AiCliStateSchema })).max(AiCliIdSchema.options.length),
    git: z.enum(["ok", "too_old", "missing"]),
    /** How many repos are added, as a range. */
    repos: z.enum(["0", "1", "2-5", "6+"]),
  }),
});

const ErrorEntrySchema = z.strictObject({
  ...envelope,
  type: z.literal("error"),
  source: DiagnosticSourceSchema,
  where: ErrorWhereSchema,
  /** The error's class, such as `TypeError`; `Error` when it has no usable name. */
  name: z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/),
  /** The error's own code when it is a fixed word such as `ENOENT` or `ERR_INVALID_ARG_TYPE`: it tells two `Error` rows apart without the message. */
  code: z.string().regex(/^[A-Z][A-Z0-9_]{1,40}$/).optional(),
  /** Stable across runs and versions for the same failure: from the cleaned stack, without line numbers. */
  fingerprint: z.string().regex(/^[0-9a-f]{16}$/),
  /** The cleaned stack: paths, repo names, emails, URLs and tokens replaced by placeholders. */
  stack: z.string().max(MAX_STACK_CHARS),
});

const WarningEntrySchema = z.strictObject({ ...envelope, type: z.literal("warning"), source: DiagnosticSourceSchema, code: WarningCodeSchema });

const UsageEntrySchema = z.strictObject({
  ...envelope,
  type: z.literal("usage"),
  /** The UTC day the counts are for. The engine writes a day's counts in a few entries, not one per action. */
  day: z.iso.date(),
  counts: z.array(z.strictObject({ action: UsageActionSchema, count: z.int().min(1).max(1_000_000) })).min(1).max(UsageActionSchema.options.length),
});

const CrashEntrySchema = z.strictObject({ ...envelope, type: z.literal("crash"), source: DiagnosticSourceSchema, kind: CrashKindSchema });

const SessionStartEntrySchema = z.strictObject({ ...envelope, type: z.literal("session_start"), ...SessionStartFieldsSchema.shape });
const AgentCallEntrySchema = z.strictObject({ ...envelope, type: z.literal("agent_call"), ...AgentCallFieldsSchema.shape }).refine(callStepIsOwn, OWN_STEP_ID);
const ItemOutcomeEntrySchema = z.strictObject({ ...envelope, type: z.literal("item_outcome"), ...ItemOutcomeFieldsSchema.shape }).refine(outcomeStepIsOwn, OWN_STEP_ID);

export const DiagnosticEntrySchema = z.discriminatedUnion("type", [
  ErrorEntrySchema,
  WarningEntrySchema,
  UsageEntrySchema,
  CrashEntrySchema,
  SessionStartEntrySchema,
  AgentCallEntrySchema,
  ItemOutcomeEntrySchema,
]);

/**
 * An entry of schema version 1, which also held the install id, the machine facts and the AI tools
 * (they are sent once per batch now), as a current entry; undefined when it is not a version 1
 * entry or does not fit. Used when stored entries are read.
 */
export function fromV1(value: unknown): DiagnosticEntry | undefined {
  if (typeof value !== "object" || value === null || !("schemaVersion" in value) || value.schemaVersion !== 1) return undefined;
  const dropped = ["installId", "machine", "clis"];
  const rest = Object.fromEntries(Object.entries(value).filter(([key]) => !dropped.includes(key)));
  const parsed = DiagnosticEntrySchema.safeParse({ ...rest, schemaVersion: DIAGNOSTICS_SCHEMA_VERSION });
  return parsed.success ? parsed.data : undefined;
}

/**
 * What Save as file writes: the entries, as stored, and nothing else. Its text is at most
 * MAX_DIAGNOSTICS_BYTES.
 */
export const DiagnosticsBodySchema = z.strictObject({ entries: z.array(DiagnosticEntrySchema).min(1) });

const batchBase = {
  schemaVersion: z.literal(DIAGNOSTICS_SCHEMA_VERSION),
  batchId: BatchIdSchema,
  sentAt: EpochMsSchema,
  machine: MachineFactsSchema,
  clis: z.array(DiagnosticCliSchema).max(AiCliIdSchema.options.length),
  events: z.array(DiagnosticEntrySchema).min(1).max(MAX_BATCH_EVENTS),
};

/**
 * What a client posts to the events receiver (gzipped): the entries with the machine facts and AI
 * tools once. `shared` is the automatic send of a user who agreed: it carries the support id and
 * the list version. `manual` is Send all by a user who did not: it carries no id at all.
 */
export const EventsBatchSchema = z.discriminatedUnion("mode", [
  z.strictObject({ ...batchBase, mode: z.literal("shared"), supportId: SupportIdSchema, consentVersion: z.int().min(1).max(1000) }),
  z.strictObject({ ...batchBase, mode: z.literal("manual") }),
]);

/** What a client reports to the engine; the engine adds the envelope and cleans the stack. */
export const DiagnosticReportSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("error"), source: ClientSourceSchema, where: ErrorWhereSchema, stack: z.string().min(1).max(MAX_REPORTED_STACK_CHARS) }),
  z.strictObject({ type: z.literal("warning"), source: ClientSourceSchema, code: WarningCodeSchema }),
  z.strictObject({ type: z.literal("usage"), action: UsageActionSchema }),
  z.strictObject({ type: z.literal("crash"), source: ClientSourceSchema, kind: CrashKindSchema }),
]);

/** The user's answer to the sharing question and what it covered. */
export const SharingStateSchema = z.strictObject({
  answer: z.enum(["share", "dont_share"]).nullable(),
  /** The list version the answer was given for; null while unanswered or not sharing. */
  listVersion: z.int().min(1).nullable(),
  answeredAt: EpochMsSchema.nullable(),
  /** How many times the question was shown without an answer, at most 2. */
  asked: z.int().min(0).max(2),
});

/** The diagnostics switch and state, as diagnostics_settings answers. */
export const DiagnosticsSettingsSchema = z.strictObject({
  /** Off: nothing new is recorded. Entries already recorded stay until deleted. */
  collect: z.boolean(),
  /** A crash was recorded that the user has not seen yet. */
  crashWaiting: z.boolean(),
  sharing: SharingStateSchema,
  /** The id of this install while the answer is Share; null otherwise. */
  supportId: SupportIdSchema.nullable(),
  /** Automatic sends cover only entries recorded at or after this time; null while not sharing. */
  sharingSince: EpochMsSchema.nullable(),
  /** "Send the earlier entries too" would still do something: sharing is on and no second id was made. */
  canIncludeEarlier: z.boolean(),
  /** Ids whose data the user asked to delete and the server has not confirmed yet; an id is dropped after 90 days. */
  pendingForget: z.array(SupportIdSchema).max(20),
});

/** What a send did to an entry: it went (accepted or dropped by the receiver), or was refused three times. */
export const EntryMarkSchema = z.strictObject({ state: z.enum(["sent", "not_sent"]), at: EpochMsSchema });

export const DiagnosticsListSchema = z.strictObject({
  /** Newest first. */
  entries: z.array(DiagnosticEntrySchema).max(MAX_LISTED_DIAGNOSTICS),
  /** More entries match than the reply carries. */
  truncated: z.boolean(),
  /** The entries above that a send marked, by id. Kept apart from the entries, whose text is what is sent. */
  marks: z.record(DiagnosticIdSchema, EntryMarkSchema),
  /** Facts a batch of these entries carries once. */
  machine: MachineFactsSchema,
  clis: z.array(DiagnosticCliSchema).max(AiCliIdSchema.options.length),
});

export type DiagnosticType = z.output<typeof DiagnosticTypeSchema>;
export type DiagnosticSource = z.output<typeof DiagnosticSourceSchema>;
export type ClientSource = z.output<typeof ClientSourceSchema>;
export type ErrorWhere = z.output<typeof ErrorWhereSchema>;
export type WarningCode = z.output<typeof WarningCodeSchema>;
export type UsageAction = z.output<typeof UsageActionSchema>;
export type CrashKind = z.output<typeof CrashKindSchema>;
export type RamRange = z.output<typeof RamRangeSchema>;
export type VramRange = z.output<typeof VramRangeSchema>;
export type MachineFacts = z.output<typeof MachineFactsSchema>;
export type DiagnosticCli = z.output<typeof DiagnosticCliSchema>;
export type DiagnosticEntry = z.output<typeof DiagnosticEntrySchema>;
export type AgentCallReason = z.output<typeof AgentCallReasonSchema>;
export type AgentCallResult = z.output<typeof AgentCallResultSchema>;
export type ItemEndReason = z.output<typeof ItemEndReasonSchema>;
export type WorkflowEventRef = z.output<typeof WorkflowEventRefSchema>;
export type StepRef = z.output<typeof StepRefSchema>;
export type StepPlace = z.output<typeof StepPlaceSchema>;
/** What a builder makes (ids as plain strings); the schemas brand them. */
export type WorkflowEventRefInput = z.input<typeof WorkflowEventRefSchema>;
export type StepRefInput = z.input<typeof StepRefSchema>;
/** What the engine records for an agent call, an item outcome and a session start; it adds the envelope. */
export type AgentCallFields = z.input<typeof AgentCallFieldsSchema>;
export type ItemOutcomeFields = z.input<typeof ItemOutcomeFieldsSchema>;
export type SessionStartFields = z.input<typeof SessionStartFieldsSchema>;
export type EventsBatch = z.output<typeof EventsBatchSchema>;
export type SharingState = z.output<typeof SharingStateSchema>;
export type EntryMark = z.output<typeof EntryMarkSchema>;
export type DiagnosticReport = z.output<typeof DiagnosticReportSchema>;
export type DiagnosticReportInput = z.input<typeof DiagnosticReportSchema>;
export type DiagnosticsSettings = z.output<typeof DiagnosticsSettingsSchema>;
export type DiagnosticsList = z.output<typeof DiagnosticsListSchema>;
