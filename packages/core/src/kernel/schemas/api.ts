// Engine API messages. Every message carries the API version and
// is plain JSON: no Node, OS or Electron types. Clients send commands and queries; the engine
// answers each with a reply carrying the same requestId, and pushes events.
// `*Input` types are what a sender builds (ids as plain strings); the other types are what a
// parser returns (ids branded).
import { z } from "zod";
import { checkCommand, folderPath, MAX_CHECK_CHARS } from "./common.js";
import { AgentIdSchema, AiCliIdSchema, CheckTrialIdSchema, ConnectionIdSchema, DecisionIdSchema, DiagnosticIdSchema, EpochMsSchema, HelperRunIdSchema, InputIdSchema, ItemIdSchema, RepoIdSchema, SupportIdSchema, WorkflowRefSchema } from "./ids.js";
import { MAX_INPUTS, MAX_TEXT_BYTES, StartInputsSchema } from "./workflow-inputs.js";
import { CheckTrialSchema, HelperRunRequestSchema, HelperRunSchema, HelpersResultSchema, MAX_TRIAL_CHECKS } from "./helpers.js";
import {
  DiagnosticReportSchema,
  DiagnosticsListSchema,
  DiagnosticsSettingsSchema,
  DiagnosticTypeSchema,
  MAX_BATCH_EVENTS,
  MAX_LISTED_DIAGNOSTICS,
  VersionLabelSchema,
} from "./diagnostics.js";
import { FinishActionSchema, FlagKindSchema, ItemRecordSchema, OutputSummarySchema } from "./item.js";
import { ItemUsageSchema, MAX_SERVER_NAME, UsageReportSchema, UsageWindowSchema } from "./usage.js";
import { ItemActivitySchema } from "./activity.js";
import { AgentsListSchema } from "./agents.js";
import { AiCliEnvRowSchema, AiCliEnvVarSchema, AiCliListSchema } from "./ai-clis.js";
import { EXTRA_ENV_NAME, MAX_EXTRA_ENV } from "../process/env.js";
import { AttemptChecksSchema, AttemptFileSchema, AttemptLogSchema } from "./attempt-files.js";
import { ConnectionFields, ConnectionSchema, ConnectionsResultSchema, TestConnectionResultSchema, ToolNameSchema } from "./connections.js";
import { AttemptLinesSchema, MAX_LINES_PAGE } from "./attempt-lines.js";
import { ItemChangeSchema, ItemDiffSchema } from "./diff.js";
import { MAX_NOTE_CHARS } from "./item-log.js";
import { MachineReportSchema } from "./machine.js";
import { RepoSummarySchema, SetupSchema } from "./setup.js";
import { MAX_WORKFLOW_ENTRIES, WorkflowDetailSchema, WorkflowEntrySchema, WorkflowFileKeySchema } from "./workflow-files.js";

export const API_VERSION = 85;

/** The first API version whose engine understands `ifIdle` in a shutdown request; an older engine stops whatever it runs. */
export const SHUTDOWN_IF_IDLE_SINCE = 15;

/** The most branches the engine lists for a base branch choice; `moreBranches` counts the rest. */
export const MAX_BRANCH_CHOICES = 200;

/** The files of a repo that define MCP servers an AI CLI would start: Claude Code's and Codex CLI's. */
export const REPO_MCP_FILES = [".mcp.json", ".codex/config.toml"] as const;
export type RepoMcpFile = (typeof REPO_MCP_FILES)[number];

/** The most server names a repo's MCP answer lists; `more` counts the rest. */
export const MAX_REPO_MCP_NAMES = 20;
const mcpServerName = z.string().min(1).max(MAX_SERVER_NAME);

/** The MCP servers a repo's own files define, and what the person chose for them. Names only, never a definition. */
export const RepoMcpServersSchema = z.strictObject({
  names: z.array(mcpServerName).max(MAX_REPO_MCP_NAMES),
  /** Servers left out of `names` because of the cap. */
  more: z.int().min(0),
  /** The files the servers are defined in. */
  files: z.array(z.enum(REPO_MCP_FILES)).max(REPO_MCP_FILES.length),
  /** The person started the repo's servers. Always false for a folder that is not added yet. */
  start: z.boolean(),
  /** While started: the servers that are new or changed since the person started them, so they do not start. */
  changed: z.array(mcpServerName).max(MAX_REPO_MCP_NAMES),
});

const apiVersion = z.literal(API_VERSION);
const requestId = z.string().min(1).max(128);
export { MAX_CHECK_CHARS };

// Every change a command makes also goes out as events. Reply data per command: CommandResultSchemas.
export const CommandSchema = z.discriminatedUnion("type", [
  // `text` is the description or the pasted alert; the engine derives the title from it.
  z.strictObject({
    type: z.literal("start_item"),
    /** The workflow's ref: `<repo>/<id>` or `builtin/<id>`. */
    workflowId: WorkflowRefSchema,
    /** The item's repo. Empty only for a workflow whose `start.repoOptional` is set: the item then has no repo and works in a scratch folder. */
    repoIds: z.array(RepoIdSchema).max(20),
    /**
     * Other repos the item reads, read-only, at the last commit of each one's base branch: only
     * for a workflow that only reads (`start.readsRepos` in its setup summary). Distinct, and not the item's own repo.
     * Refusal codes: `reads_not_allowed`, `too_many_reads`, `read_repo_unknown`,
     * `read_repo_unusable`, `read_repo_local_only`.
     */
    readRepoIds: z.array(RepoIdSchema).min(1).max(20).optional(),
    text: z.string().max(4000).regex(/\S/, "must not be blank"),
    /**
     * The values for the workflow's inputs (`inputs` of its setup summary), by input id, each as
     * text. The engine refuses a missing required input, an id the workflow does not have, a value
     * over its cap or with characters its type refuses, and a choice outside its options, naming
     * the input. The cap here only keeps a frame bounded, so the engine's own refusal is the one
     * the engineer reads.
     */
    inputs: z
      .unknown()
      // The record below drops an own `__proto__` key without a word, so refuse it before.
      .refine((values) => typeof values !== "object" || values === null || !Object.hasOwn(values, "__proto__"), 'must not have an input named "__proto__"')
      .pipe(
        z
          .record(InputIdSchema, z.string().max(4 * MAX_TEXT_BYTES))
          .refine((values) => Object.keys(values).length <= MAX_INPUTS, `has more than ${MAX_INPUTS} entries`)
          .optional(),
      )
      .optional(),
    options: z
      .strictObject({
        /**
         * Wait for approval before each step that sends data to a cloud agent. The engine decides
         * the default: the workflow's own setting, which is off unless the workflow turns it on.
         */
        askBeforeCloud: z.boolean().optional(),
        /** Send a desktop notification when the item needs you or ends. */
        notify: z.boolean().optional(),
        /**
         * Only for a workflow that offers it (`start.commitByItself` in the setup; the built-in
         * Quick change): when the checks pass, Tokama commits without asking, and a failed check
         * goes back to the agent. Default: off. Refused for a workflow that does not offer it.
         */
        commitByItself: z.boolean().optional(),
      })
      .optional(),
  }),
  // Answers one decision by id, so a stale button cannot answer a newer question.
  z.strictObject({
    type: z.literal("resolve_decision"),
    itemId: ItemIdSchema,
    decisionId: DecisionIdSchema,
    choice: z.string().min(1).max(64),
    /** With Request changes on a step you approve: what to change, for the step's next attempt. With `reply` on an agent's question: the answer, which the engine refuses blank. With `approve` on a plan that changed no file (`hasDiff` off): the engineer's answers to its open questions, which go to the later steps as a note; refused on any other approval. */
    note: z.string().max(MAX_NOTE_CHARS).optional(),
  }),
  // A follow-up question about the findings of a finished item that ended by itself (Ask, Review
  // code): the item runs its last step again, in the same session where the AI tool can continue
  // one, and finishes again with the question and the answer added to its findings. Refused
  // (`invalid_state`) for an item that is not done, delivers no findings, or waits for you on them.
  z.strictObject({ type: z.literal("ask_follow_up"), itemId: ItemIdSchema, question: z.string().max(MAX_NOTE_CHARS).regex(/\S/, "must not be blank") }),
  z.strictObject({ type: z.literal("stop_item"), itemId: ItemIdSchema }),
  // A change outside the worktree on a done item, which Tokama runs itself: merge its commit into
  // the base branch, push it and open a pull request, or remove its worktree and branch. Replies
  // once the start is recorded; the result comes as item_updated events.
  z.strictObject({ type: z.literal("finish_item"), itemId: ItemIdSchema, action: FinishActionSchema }),
  // After a Finish action was refused because the repo's git config or hooks changed: the
  // engineer made those changes, so they become the item's new baseline. Refused when they changed
  // again since the refusal.
  z.strictObject({ type: z.literal("accept_git_changes"), itemId: ItemIdSchema }),
  // Reads the state of the item's pull request again (open, closed, merged) with the same gh and
  // repo Open PR used, and records a change as an item event. The desktop sends it when the item's
  // drawer opens. Replies null after the read, whatever it found: when gh is missing, logged out or
  // offline, the last known state stays and nothing is said. Refused (`invalid_state`) for an item without a pull request.
  z.strictObject({ type: z.literal("refresh_pr_state"), itemId: ItemIdSchema }),
  // Adds a folder to repos.yaml. Omitted fields take the suggest_repo values. The engine checks
  // every field and answers a bad one in plain words, so the id is free text here.
  z.strictObject({
    type: z.literal("add_repo"),
    path: folderPath,
    id: z.string().max(100).optional(),
    baseBranch: z.string().max(255).optional(),
    checks: z.array(checkCommand).max(20).optional(),
    /** One command that runs in every new worktree before the checks. Default: none. */
    setup: checkCommand.optional(),
    /** Start the MCP servers the repo's own files define. Default: no. The engine reads their fingerprints now. */
    startMcpServers: z.boolean().optional(),
  }),
  // First step of making a folder ready to add: git init (branch `baseBranch`, default main) when
  // it is no repo, and a default .gitignore when it has none. Does nothing for a repo with commits.
  z.strictObject({ type: z.literal("init_repo"), path: folderPath, baseBranch: z.string().max(255).optional() }),
  // Second step: a first commit of what git does not ignore, in a repo that has none.
  z.strictObject({ type: z.literal("first_commit"), path: folderPath }),
  // Replaces a repo's base branch and checks in repos.yaml, by the add_repo rules. An empty list
  // removes the checks. `setup`: absent keeps the repo's setup command, empty removes it.
  // `startMcpServers`: absent keeps the choice. Turning it on from off approves the servers the repo's files define now;
  // true while it is on changes nothing, so saving other settings never approves a server that changed since.
  // Turning it off forgets what was approved. `approveMcpServers`: names the person saw as new or changed and chose to
  // start too; the engine approves their current definitions. Refused while the repo's servers are off.
  z.strictObject({
    type: z.literal("update_repo"),
    repoId: RepoIdSchema,
    baseBranch: z.string().max(255),
    checks: z.array(checkCommand).max(20),
    setup: checkCommand.optional(),
    startMcpServers: z.boolean().optional(),
    approveMcpServers: z.array(mcpServerName).min(1).max(MAX_REPO_MCP_NAMES).optional(),
  }),
  // Removes a repo from repos.yaml. Its items and worktrees are kept.
  z.strictObject({ type: z.literal("remove_repo"), repoId: RepoIdSchema }),
  // Adds a connection (an MCP server) to connections.yaml and its secret values to the OS secret
  // store. `id` is free text here, as in add_repo: the engine refuses a bad one in plain words. Every
  // name in `secretNames` needs a value in `secrets`. Refused, with nothing stored, while the OS secret
  // store cannot be used. Secret values travel inward only.
  z.strictObject({ type: z.literal("add_connection"), id: z.string().max(100), ...ConnectionFields }),
  // Replaces a connection's fields (the id never changes): what the command leaves out is removed
  // (`account`, `localAiOnly`, a plain env value). A name in `secretNames` keeps its stored secret unless
  // `secrets` gives a new value; a secret name that is no longer listed is deleted from the secret store.
  z.strictObject({ type: z.literal("edit_connection"), connectionId: ConnectionIdSchema, ...ConnectionFields }),
  // Deletes the connection's secrets from the OS secret store, then its entry in connections.yaml.
  // Refused, with nothing removed, when a secret cannot be deleted.
  z.strictObject({ type: z.literal("remove_connection"), connectionId: ConnectionIdSchema }),
  // Starts the connection's server, lists its tools, stops it and stores the listing. Replies with the
  // connection and `gone` (ticked tools the server no longer lists). A Test that fails is still an ok
  // reply: the connection comes back with `tested.ok` false and the reason. Refused only when the
  // connection is not there, or when this build has no connector for MCP servers.
  z.strictObject({ type: z.literal("test_connection"), connectionId: ConnectionIdSchema }),
  // Replaces the list of tools an agent step may call. Every name must be in the last listing.
  z.strictObject({ type: z.literal("set_connection_tools"), connectionId: ConnectionIdSchema, ticked: z.array(ToolNameSchema).max(200) }),
  // Deletes diagnostics entries: the listed ids, or every entry with `all`. Exactly one of the two.
  z.strictObject({
    type: z.literal("diagnostics_delete"),
    ids: z.array(DiagnosticIdSchema).min(1).max(1000).optional(),
    all: z.literal(true).optional(),
  }),
  // Changes the diagnostics settings. Replies with the settings after the change.
  // - `collect`: turn recording on or off. `crashSeen`: mark the waiting crash as seen.
  // - `sharing`: the answer to the sharing question. "share" makes a new support id (it keeps the
  //   id when the user already shares and only agrees to a newer list); "dont_share" removes it.
  //   `forget`, only with "dont_share", keeps the id aside in `pendingForget` until `forgetDone` names it.
  // - `asked`: the question was shown once more. `resetSupportId`: a new id, while sharing.
  // - `includeEarlier`: let automatic sends take the entries recorded before the answer; it does
  //   nothing once the id has been replaced, so no entry reaches a second id.
  z.strictObject({
    type: z.literal("diagnostics_settings"),
    collect: z.boolean().optional(),
    crashSeen: z.literal(true).optional(),
    sharing: z.enum(["share", "dont_share"]).optional(),
    forget: z.literal(true).optional(),
    asked: z.literal(true).optional(),
    resetSupportId: z.literal(true).optional(),
    includeEarlier: z.literal(true).optional(),
    forgetDone: SupportIdSchema.optional(),
  }),
  // Marks entries as sent (the receiver took the batch) or as refused (it refused the whole batch;
  // an entry refused MAX_SEND_REFUSALS times is marked "not sent"). Unknown ids are ignored.
  z.strictObject({
    type: z.literal("diagnostics_mark_sent"),
    ids: z.array(DiagnosticIdSchema).min(1).max(MAX_BATCH_EVENTS),
    result: z.enum(["sent", "refused"]),
  }),
  // An error, warning, usage count or crash a client saw. The engine cleans and records it when
  // collecting is on, and does nothing when it is off. `appVersion` is the client app's version.
  z.strictObject({ type: z.literal("report_diagnostic"), report: DiagnosticReportSchema, appVersion: VersionLabelSchema.optional() }),
  // Starts a helper. Replies at once with the run id; the result comes in helper_run_updated.
  // `cloud: { accepted: cliId }` is the user's OK to send the helper's inputs to that AI tool, the one
  // the screen named; without it, or when the automatic pick is another tool now, a cloud helper is refused.
  z.strictObject({ type: z.literal("run_helper"), run: HelperRunRequestSchema, cloud: z.strictObject({ accepted: AiCliIdSchema }).optional() }),
  z.strictObject({ type: z.literal("cancel_helper"), runId: HelperRunIdSchema }),
  // Runs the commands once in a temporary worktree at the base branch. No AI. Replies at once with
  // the trial id; progress comes in check_trial_updated. `minutes` is the time the command is
  // expected to take (a suggestion has it): each command's time limit is three times it, at least
  // 2 and at most 20 minutes; a command without it gets the usual check limit. `setup` is one
  // command that runs once before the checks (installing dependencies, say); with a setup command
  // the list of checks may be empty ("Try setup"). The folder is a full `path` (a folder not added
  // yet) or the `repoId` of a configured repo, whose folder only the engine knows in full: exactly one.
  z
    .strictObject({
      type: z.literal("try_checks"),
      path: folderPath.optional(),
      repoId: RepoIdSchema.optional(),
      baseBranch: z.string().min(1).max(255).optional(),
      checks: z.array(z.strictObject({ command: checkCommand.min(1), minutes: z.int().min(1).max(120).optional() })).max(MAX_TRIAL_CHECKS),
      setup: checkCommand.min(1).optional(),
    })
    .refine((command) => command.checks.length > 0 || command.setup !== undefined, { message: "give at least one check or a setup command", path: ["checks"] })
    .refine((command) => (command.path === undefined) !== (command.repoId === undefined), { message: "give exactly one of a folder path and a repo id", path: ["path"] }),
  z.strictObject({ type: z.literal("cancel_check_trial"), trialId: CheckTrialIdSchema }),
  // Changes the AI CLI and the model of one agent by writing the agent's personal file
  // (`agents/<agentId>.md` in Tokama's home): its `runs_on:` and `model:` lines only. A built-in
  // agent gets a full personal copy. Refused for an agent a repo shares, a file that does not load,
  // a link, and a CLI that cannot run the agent's limits. Replies with the file's name.
  z.strictObject({ type: z.literal("set_agent_tool"), agentId: AgentIdSchema, cliId: AiCliIdSchema, model: z.string().min(1).max(100) }),
  // Turns the Shell, Web and MCP servers switches of one agent on or off by writing the agent's personal
  // file: its `shell:`, `web:` and `mcp:` lines only (a line that is missing is added). A built-in agent
  // gets a full personal copy. Refused for an agent a repo shares, a file that does not load, and a link.
  z.strictObject({ type: z.literal("set_agent_limits"), agentId: AgentIdSchema, shell: z.boolean().optional(), web: z.boolean().optional(), mcp: z.boolean().optional() }),
  // Deletes the personal file of a built-in agent, so the built-in is used again.
  z.strictObject({ type: z.literal("reset_agent"), agentId: AgentIdSchema }),
  // Turns "Use my own setup" on or off for one AI CLI, and keeps the choice. It counts from the next
  // agent call on. Refused for a CLI this engine cannot run agents on. Replies with the value now set.
  z.strictObject({ type: z.literal("set_ai_cli_own_setup"), cliId: AiCliIdSchema, ownSetup: z.boolean() }),
  // Turns "AI suggestions" on or off: the one switch for every helper (the small AI jobs started by
  // a button marked "with AI"). On unless set off. Off: a helper run is refused. It counts from the
  // next run. Replies with the value now set.
  z.strictObject({ type: z.literal("set_ai_suggestions"), on: z.boolean() }),
  // Changes the extra environment variables the agents of one AI CLI get, on top of the engine's
  // default list, by one step: `set` adds a variable at the end of the list or replaces the one of
  // that name where it stands (a name with a typed value, or without one: the value of the engine's
  // own environment at each launch); `remove` takes a name out (no error when it is not there).
  // Exactly one of the two. The engine never sends a typed value back, so a client changes the list
  // by these steps and never by resending it. It counts from the next agent call on. Refused for a
  // CLI this engine cannot run agents on, a name that never reaches an agent (`TOKAMA_*`, the
  // engine's own) and a list over the limit. Replies with the list now set, by name.
  z
    .strictObject({ type: z.literal("set_ai_cli_env"), cliId: AiCliIdSchema, set: AiCliEnvVarSchema.optional(), remove: z.string().regex(EXTRA_ENV_NAME).optional() })
    .refine((command) => (command.set === undefined) !== (command.remove === undefined), { message: "give exactly one of set and remove", path: ["set"] }),
]);

/**
 * Which commands need the desktop app's signature. `always`: merge, push, pull request, discard,
 * every answer to a decision, the acceptance of git changes, and every command that stores or runs
 * a command line or changes what the engine runs for the user (a repo's entry, checks, setup and base
 * branch, a trial of checks, an agent's tool, shell and web switches, the extra environment an AI
 * CLI's agents get). A function: only when this command gives a consent
 * (data goes to a cloud agent, sharing diagnostics starts, or an AI CLI runs with the user's own
 * setup, whose hooks and settings Tokama does not control). `never`: reversible commands, and
 * those that only make things safer; the engine token alone opens them, as it opens every query.
 * A new command does not compile until it is listed here.
 * What `never` leaves open is starting and stopping items; the agent walls cover those.
 */
type ApprovalRule<C> = "always" | "never" | ((command: C) => boolean);
const APPROVAL_RULES: { readonly [K in z.output<typeof CommandSchema>["type"]]: ApprovalRule<Extract<z.output<typeof CommandSchema>, { type: K }>> } = {
  start_item: "never",
  resolve_decision: "always",
  ask_follow_up: "always",
  stop_item: "never",
  finish_item: "always",
  accept_git_changes: "always",
  refresh_pr_state: "never",
  add_repo: "always",
  init_repo: "never",
  first_commit: "never",
  update_repo: "always",
  remove_repo: "always",
  // Each one stores or starts a command line, changes what an agent may call, or deletes secrets.
  add_connection: "always",
  edit_connection: "always",
  remove_connection: "always",
  test_connection: "always",
  set_connection_tools: "always",
  diagnostics_delete: "never",
  diagnostics_settings: (command) => command.sharing === "share" || command.includeEarlier === true,
  diagnostics_mark_sent: "never",
  report_diagnostic: "never",
  run_helper: (command) => command.cloud !== undefined,
  cancel_helper: "never",
  try_checks: "always",
  cancel_check_trial: "never",
  set_agent_tool: "always",
  set_agent_limits: "always",
  reset_agent: "always",
  set_ai_cli_own_setup: (command) => command.ownSetup,
  set_ai_suggestions: "always",
  set_ai_cli_env: "always",
};

/** Whether the engine runs this command only when the desktop app signed it. */
export function needsApproval(command: z.output<typeof CommandSchema>): boolean {
  const rule = APPROVAL_RULES[command.type] as ApprovalRule<typeof command>;
  return typeof rule === "function" ? rule(command) : rule === "always";
}

/** One attempt of one step: the step by index, as the item record lists steps. */
const attemptKey = { itemId: ItemIdSchema, stepIndex: z.int().nonnegative().max(1000), attempt: z.int().min(1).max(10_000) };

/**
 * The groups of the work list: needs you, running (running and queued), done, failed, and stopped
 * by the engineer. `on_disk` lists the stopped items that still have a worktree, a branch or a
 * kept read copy, however old.
 */
export const ListGroupSchema = z.enum(["needs", "running", "done", "failed", "stopped", "on_disk"]);
/** A local calendar day, `YYYY-MM-DD`. */
export const LocalDaySchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
/** Where a page of the work list ended: the last row's list time (end time of a finished item, else start time) and id. Opaque to clients. */
export const ListCursorSchema = z.string().max(200).regex(/^\d{1,16}:item_[0-9a-f-]{36}$/);
/** The most rows one page of the work list may ask for. */
export const MAX_LIST_PAGE = 1000;
/** The longest search text the work list takes. */
export const MAX_LIST_SEARCH = 200;
/** The local days, today included, that the board counts finished items by day; older ones are counted together. */
export const BOARD_COUNT_DAYS = 31;
/** The most count rows one board reply holds. */
export const MAX_BOARD_COUNTS = 10_000;
/**
 * Finished items of one day, workflow and set of repos: `day` is the day the items ended (the day
 * they started, when no end time was recorded), and null for the days before the last `BOARD_COUNT_DAYS`.
 */
export const BoardCountSchema = z.strictObject({
  day: LocalDaySchema.nullable(),
  workflowId: WorkflowRefSchema,
  repoIds: z.array(RepoIdSchema),
  done: z.int().nonnegative(),
  failed: z.int().nonnegative(),
  stopped: z.int().nonnegative(),
  /** Of the stopped items, those that still have a worktree, a branch or a kept read copy. */
  stoppedOnDisk: z.int().nonnegative(),
});

export const QuerySchema = z.discriminatedUnion("type", [
  /** What is set up on this machine: repos, connections, agents and workflows. `fresh` runs the health checks again now; without it the engine may answer from checks that ran a few seconds ago. */
  z.strictObject({ type: z.literal("setup"), fresh: z.boolean().optional() }),
  /** The open items (needs you, running, queued) in board order, and the finished ones as counts; item_list pages the finished rows. */
  z.strictObject({ type: z.literal("board") }),
  /**
   * One page of one group of the work list, newest first by end time (start time for a live item), scoped like the sidebar view
   * (`repo` or `workflow`). `since` (a local day) limits finished items to those that ended
   * on or after it (started, when no end time was recorded); live groups and `on_disk` ignore it. `endedAfter` (epoch ms) limits done and failed items to
   * those that ended at or after it, whenever they started; an item with no end time is left out,
   * and live groups and `on_disk` ignore it. `q` matches the title, a repo id, the workflow's name,
   * and the id or name of any step's agent, ignoring case. `before` is the `nextCursor` of the
   * page before.
   */
  z.strictObject({
    type: z.literal("item_list"),
    group: ListGroupSchema,
    since: LocalDaySchema.optional(),
    endedAfter: EpochMsSchema.optional(),
    repo: RepoIdSchema.optional(),
    /** Only items with no repo (their `repoIds` is empty). Together with `repo` nothing matches. */
    noRepo: z.literal(true).optional(),
    workflow: WorkflowRefSchema.optional(),
    q: z.string().max(MAX_LIST_SEARCH).optional(),
    before: ListCursorSchema.optional(),
    limit: z.int().min(1).max(MAX_LIST_PAGE),
  }),
  z.strictObject({ type: z.literal("item"), itemId: ItemIdSchema }),
  /** What a running item does now, as the last `item_activity` event said; null when nothing runs. Not throttled. */
  z.strictObject({ type: z.literal("activity"), itemId: ItemIdSchema }),
  /**
   * The change an open decision is about (one with `hasDiff`): base commit to the tree it would commit.
   * With `flag`: only the files that flag counts, and for the two line flags the flagged lines of each.
   */
  z.strictObject({ type: z.literal("decision_diff"), itemId: ItemIdSchema, decisionId: DecisionIdSchema, flag: FlagKindSchema.optional() }),
  /** What an ended item changed: its worktree against its base commit, or the commit it was merged as. `flag` as in `decision_diff`. */
  z.strictObject({ type: z.literal("item_diff"), itemId: ItemIdSchema, flag: FlagKindSchema.optional() }),
  /** The final message the agent of a step's attempt wrote; `attempt` defaults to the step's latest. */
  z.strictObject({ type: z.literal("step_output"), itemId: ItemIdSchema, stepIndex: z.int().nonnegative().max(1000), attempt: z.int().min(1).max(10_000).optional() }),
  /** The inputs the item was started with (see `start_item`): label, type and value of each one given, a long value cut. Not part of the item record, which travels in lists and updates. */
  z.strictObject({ type: z.literal("item_inputs"), itemId: ItemIdSchema }),
  /** Each check command of a step's attempt, with the end of its saved output. */
  z.strictObject({ type: z.literal("attempt_checks"), ...attemptKey }),
  /** The agent's transcript of a step's attempt, its end, and the agent's final message. */
  z.strictObject({ type: z.literal("attempt_log"), ...attemptKey }),
  /** The live log lines of a step's attempt with a `seq` above `after` (default 0): the newest `limit` of them, oldest first. */
  z.strictObject({ type: z.literal("attempt_lines"), ...attemptKey, after: z.int().nonnegative().optional(), limit: z.int().min(1).max(MAX_LINES_PAGE).optional() }),
  /**
   * The full path of a saved file of a step's attempt, for the desktop's Open the file. Only the
   * desktop's main process asks; it never passes the path on to its window.
   */
  z.strictObject({ type: z.literal("attempt_file"), ...attemptKey, file: AttemptFileSchema }),
  /**
   * The full path of the read copy Tokama kept for an ended item, for the desktop's Open the
   * folder. Only the desktop's main process asks; it never passes the path on to its window.
   */
  z.strictObject({ type: z.literal("read_copy_path"), itemId: ItemIdSchema, repoId: RepoIdSchema }),
  /**
   * The folder that holds an item's files for the desktop's Open in your editor: its worktree
   * while that is on disk, the repo's own checkout after a merge. Only the desktop's main
   * process asks; it never passes the path on to its window.
   */
  z.strictObject({ type: z.literal("item_tree_path"), itemId: ItemIdSchema }),
  /** The workflow the engine suggests for New work text, by ref; `workflowId` is null when none fits. */
  z.strictObject({ type: z.literal("suggest_workflow"), text: z.string().max(4000) }),
  /** What the engine proposes for a folder before add_repo: id, base branch and checks. */
  z.strictObject({ type: z.literal("suggest_repo"), path: folderPath }),
  /** The branches to offer as the base branch of an added repo, as suggest_repo lists them for a folder. */
  z.strictObject({ type: z.literal("repo_branches"), repoId: RepoIdSchema }),
  /** The MCP servers an added repo's own files define, and whether they start. Read from the repo's main checkout; starts nothing. */
  z.strictObject({ type: z.literal("repo_mcp_servers"), repoId: RepoIdSchema }),
  /** Every connection with its listing, ticks, last test, whether each secret is stored, and the workflows that use it. Never a secret value. */
  z.strictObject({ type: z.literal("connections") }),
  /** Every agent: personal, each repo's shared ones and the built-ins, with the files that do not load. */
  z.strictObject({ type: z.literal("agents_list") }),
  /** Each AI CLI: whether it is found and logged in, and what Tokama runs, read-only. `fresh` runs the health checks again now, as for `setup`. */
  z.strictObject({ type: z.literal("ai_clis"), fresh: z.boolean().optional() }),
  /** Every workflow file the engine finds, loaded or not, read again from disk. */
  z.strictObject({ type: z.literal("workflows") }),
  /** One workflow file in full: the workflow, its problems with line numbers, and its text. */
  WorkflowFileKeySchema.extend({ type: z.literal("workflow_detail") }),
  /**
   * Plan windows per AI CLI, and tokens and estimated cost by day, workflow, item, model and repo
   * over the last `range` days. `scope` defaults to `tokama`. `window` picks the weekly window the
   * report's `week` block covers; default `current`.
   */
  z.strictObject({ type: z.literal("usage"), window: UsageWindowSchema.optional() }),
  /**
   * CPU and memory of this machine and of Tokama's processes. Asking is what makes the engine
   * read them: it samples while a client keeps asking and stops soon after.
   */
  z.strictObject({ type: z.literal("machine") }),
  /**
   * Diagnostics entries, newest first: of the given types (default all) recorded from `since` up to
   * `until` (inclusive, epoch ms), at most `limit` (default and most: MAX_LISTED_DIAGNOSTICS). With
   * `unsent`, only entries that no send has marked, or marked refused fewer than MAX_SEND_REFUSALS times.
   */
  z.strictObject({
    type: z.literal("diagnostics_list"),
    types: z.array(DiagnosticTypeSchema).min(1).max(DiagnosticTypeSchema.options.length).optional(),
    since: EpochMsSchema.optional(),
    until: EpochMsSchema.optional(),
    limit: z.int().min(1).max(MAX_LISTED_DIAGNOSTICS).optional(),
    unsent: z.literal(true).optional(),
  }),
  /** Whether diagnostics are collected, the sharing answer and support id, and whether a crash report waits. */
  z.strictObject({ type: z.literal("diagnostics_settings") }),
  /** The helpers, whether each can run now and why not, and what a run sends to which agent. */
  z.strictObject({ type: z.literal("helpers") }),
  /** One helper run, running or ended. Ended runs are kept in memory for a short while only. */
  z.strictObject({ type: z.literal("helper_run"), runId: HelperRunIdSchema }),
  /** One Try checks run, running or ended. Ended runs are kept in memory for a short while only. */
  z.strictObject({ type: z.literal("check_trial"), trialId: CheckTrialIdSchema }),
]);

export const EventSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("item_updated"), item: ItemRecordSchema }),
  /**
   * What a running item does now: its agent's latest action, last event and running tool, or
   * Tokama running a check. At most one per item per second; in memory only, never stored.
   */
  z.strictObject({ type: z.literal("item_activity"), activity: ItemActivitySchema }),
  /**
   * An attempt saved log lines: run the `attempt_lines` query again with `after` set to the last
   * `seq` you have. At most one per attempt every 250 ms; it carries no lines.
   */
  z.strictObject({ type: z.literal("attempt_lines"), itemId: ItemIdSchema, stepIndex: z.int().nonnegative().max(1000), attempt: z.int().min(1).max(10_000), last: z.int().min(1) }),
  /** An agent call was recorded or a plan window was read again: run the usage query again. */
  z.strictObject({ type: z.literal("usage_changed") }),
  /** Repos, connections, agents or workflows changed: run the setup query again. */
  z.strictObject({ type: z.literal("setup_changed") }),
  /** Diagnostics entries were recorded or deleted: run the diagnostics queries again. */
  z.strictObject({ type: z.literal("diagnostics_changed") }),
  /** A helper run started, moved to a new phase or ended. */
  z.strictObject({ type: z.literal("helper_run_updated"), run: HelperRunSchema }),
  /** A check trial started a check, finished one, or ended. */
  z.strictObject({ type: z.literal("check_trial_updated"), trial: CheckTrialSchema }),
]);

const BranchListShape = {
  /** The repo's default branch, also first in `branches`; null when none is known. */
  defaultBranch: z.string().min(1).max(100).nullable(),
  /** The default first, then the usual base names, then the others A to Z. */
  branches: z
    .array(z.strictObject({ name: z.string().min(1).max(100), group: z.enum(["default", "usual", "other"]) }))
    .max(MAX_BRANCH_CHOICES),
  /** Branches left out of `branches` because of the cap. */
  moreBranches: z.int().min(0),
};

export const RepoSuggestionSchema = z.strictObject({
  /** The folder's real path. */
  path: folderPath,
  /** The path for display: the home folder written as `~`. */
  displayPath: z.string().max(1000),
  gitRepo: z.boolean(),
  /** False when the repo has no commit yet; add_repo refuses it. */
  hasCommits: z.boolean(),
  /** The current branch; null when HEAD is detached or the folder isn't a repo. */
  branch: z.string().max(255).nullable(),
  /** From the folder name; null when it gives no valid id. */
  id: RepoIdSchema.nullable(),
  checks: z.array(checkCommand).max(20),
  /** From one known file in the top folder, such as `npm ci` for package-lock.json; null when there is none or more than one kind. */
  setup: checkCommand.nullable().optional(),
  /** The file name `setup` comes from; null with it. */
  setupFrom: z.string().max(255).nullable().optional(),
  /** Set when a first commit can be made here (no git repo yet, or a repo without commits): what it would hold. */
  firstCommit: z
    .strictObject({
      files: z.number().int().min(0),
      /** Their size in bytes; 0 when there are too many to measure. */
      bytes: z.number().int().min(0),
      sample: z.array(z.strictObject({ path: z.string().max(1000), bytes: z.number().int().min(0) })).max(10),
      /** The names of the files after the sample, when only a few remain. */
      more: z.array(z.string().max(1000)).max(6),
      addsGitignore: z.boolean(),
      /** What the new .gitignore leaves out, top level: files is null when there are too many to count. */
      leftOut: z.array(z.strictObject({ name: z.string().max(255), files: z.number().int().min(0).nullable() })).max(20),
      refusal: z.string().max(1000).nullable(),
    })
    .nullable(),
  /** The package.json scripts the checks come from, such as test and lint. */
  checksFrom: z.array(z.string().max(100)).max(4),
  ...BranchListShape,
  /** A check to offer when `checks` is empty: `node --check` on the package.json main file or a plain JS project's entry file; null when none fits. */
  fallbackCheck: checkCommand.nullable(),
  /** The fallback file is the `main` of package.json. */
  fallbackFromPackage: z.boolean(),
  /** The MCP servers the folder's own files define; `start` is false, as nothing is approved before the repo is added. */
  mcpServers: RepoMcpServersSchema,
  /** Why the folder can't be added as it is, in plain words; null when it can. */
  problem: z.string().max(1000).nullable(),
  /** What to fix before work that commits can start here (git has no author); the folder can be added anyway. Absent when there is nothing to fix. */
  warning: z.string().max(1000).optional(),
});

/** The most of a step's output a reply carries, in bytes of UTF-8. */
export const MAX_STEP_OUTPUT_BYTES = 64 * 1024;

export const StepOutputSchema = z.strictObject({
  attempt: z.int().min(1),
  /** As the agent wrote it, without its headline block (the card shows that), cut at `MAX_STEP_OUTPUT_BYTES`; empty when the agent wrote no final message. */
  text: z.string().max(MAX_STEP_OUTPUT_BYTES),
  /** The agent wrote more than the reply carries. */
  truncated: z.boolean(),
  /** What the output says, as far as Tokama can read it; absent where the engine does not read it. */
  summary: OutputSummarySchema.optional(),
});

/** The data of a successful reply, per query type. */
export const QueryResultSchemas = {
  setup: SetupSchema,
  board: z.strictObject({ items: z.array(ItemRecordSchema), counts: z.array(BoardCountSchema).max(MAX_BOARD_COUNTS) }),
  item_list: z.strictObject({
    items: z.array(ItemRecordSchema).max(MAX_LIST_PAGE),
    /** Null on the last page. */
    nextCursor: ListCursorSchema.nullable(),
    /** Every item that matches, on all pages. */
    total: z.int().nonnegative(),
    /** For each local day of a done or failed item on this page: how many items of that day match, on all pages. */
    days: z.array(z.strictObject({ day: LocalDaySchema, count: z.int().min(1) })).max(MAX_LIST_PAGE),
  }),
  /** `usage`: what the item used; absent when the engine has no calls of it in the last 90 days. */
  item: z.strictObject({ item: ItemRecordSchema, usage: ItemUsageSchema.optional() }),
  activity: z.strictObject({ activity: ItemActivitySchema.nullable() }),
  decision_diff: ItemDiffSchema,
  item_diff: ItemChangeSchema,
  step_output: StepOutputSchema,
  item_inputs: StartInputsSchema,
  attempt_checks: AttemptChecksSchema,
  attempt_log: AttemptLogSchema,
  attempt_lines: AttemptLinesSchema,
  attempt_file: z.strictObject({ path: z.string().min(1).max(4096) }),
  read_copy_path: z.strictObject({ path: z.string().min(1).max(4096) }),
  item_tree_path: z.strictObject({ path: z.string().min(1).max(4096), where: z.enum(["worktree", "checkout"]) }),
  // `reason` says why the workflow is suggested, when the text is the reason: "question" for Ask.
  suggest_workflow: z.strictObject({ workflowId: WorkflowRefSchema.nullable(), reason: z.literal("question").optional() }),
  suggest_repo: RepoSuggestionSchema,
  repo_branches: z.strictObject(BranchListShape),
  repo_mcp_servers: RepoMcpServersSchema,
  connections: ConnectionsResultSchema,
  agents_list: AgentsListSchema,
  ai_clis: AiCliListSchema,
  workflows: z.strictObject({ workflows: z.array(WorkflowEntrySchema).max(MAX_WORKFLOW_ENTRIES) }),
  workflow_detail: WorkflowDetailSchema,
  usage: UsageReportSchema,
  machine: MachineReportSchema,
  diagnostics_list: DiagnosticsListSchema,
  diagnostics_settings: DiagnosticsSettingsSchema,
  helpers: HelpersResultSchema,
  helper_run: z.strictObject({ run: HelperRunSchema }),
  check_trial: z.strictObject({ trial: CheckTrialSchema }),
} as const satisfies Record<z.output<typeof QuerySchema>["type"], z.ZodType>;

/** The data of a successful reply, per command type. */
export const CommandResultSchemas = {
  start_item: z.strictObject({ itemId: ItemIdSchema }),
  resolve_decision: z.null(),
  ask_follow_up: z.null(),
  stop_item: z.null(),
  finish_item: z.null(),
  accept_git_changes: z.null(),
  refresh_pr_state: z.null(),
  /** `warning`: the repo is added, and this says what to fix before work that commits can start (git has no author). */
  add_repo: z.strictObject({ repo: RepoSummarySchema, warning: z.string().max(1000).optional() }),
  init_repo: z.strictObject({ gitInit: z.boolean(), ignoreRules: z.number().int().min(0).nullable() }),
  first_commit: z.strictObject({ commit: z.string().max(64), files: z.number().int().min(0) }),
  update_repo: z.strictObject({ repo: RepoSummarySchema }),
  remove_repo: z.null(),
  /** `warnings`: the connection is saved, and each line says what in it deserves a second look (a password in a URL stored as plain text); absent when there is none. */
  add_connection: z.strictObject({ connection: ConnectionSchema, warnings: z.array(z.string().min(1).max(1000)).max(10).optional() }),
  edit_connection: z.strictObject({ connection: ConnectionSchema, warnings: z.array(z.string().min(1).max(1000)).max(10).optional() }),
  remove_connection: z.null(),
  test_connection: TestConnectionResultSchema,
  set_connection_tools: z.strictObject({ connection: ConnectionSchema }),
  diagnostics_delete: z.strictObject({ deleted: z.int().min(0) }),
  diagnostics_settings: DiagnosticsSettingsSchema,
  diagnostics_mark_sent: z.strictObject({ marked: z.int().min(0) }),
  report_diagnostic: z.null(),
  run_helper: z.strictObject({ runId: HelperRunIdSchema }),
  cancel_helper: z.null(),
  try_checks: z.strictObject({ trialId: CheckTrialIdSchema }),
  cancel_check_trial: z.null(),
  // The agent file written, relative to Tokama's home: `agents/<agentId>.md`.
  set_agent_tool: z.strictObject({ source: z.string().min(1).max(300) }),
  set_agent_limits: z.strictObject({ source: z.string().min(1).max(300) }),
  reset_agent: z.strictObject({}),
  set_ai_cli_own_setup: z.strictObject({ cliId: AiCliIdSchema, ownSetup: z.boolean() }),
  set_ai_suggestions: z.strictObject({ on: z.boolean() }),
  set_ai_cli_env: z.strictObject({ cliId: AiCliIdSchema, extraEnv: z.array(AiCliEnvRowSchema).max(MAX_EXTRA_ENV) }),
} as const satisfies Record<z.output<typeof CommandSchema>["type"], z.ZodType>;

/** The codes this engine sends in a command's error reply. Clients accept any code. */
export const COMMAND_ERROR_CODES = [
  "not_found",
  "invalid_request",
  "stale_decision",
  "invalid_choice",
  "invalid_state",
  "not_implemented",
  "already_exists",
  /** repos.yaml (or another config file) has problems the engineer must fix first. */
  "invalid_config",
  "write_failed",
  /** No helper can run now (AI suggestions are off, or no AI tool is ready); the message says why. */
  "helper_unavailable",
  /** The helper's AI tool is a cloud tool and the command did not carry `cloud: { accepted }` for that tool (the pick may have changed since the screen read it); the message says what would be sent where. */
  "cloud_not_accepted",
  /** Too many helper runs, or a check trial, already run; or another change to an agent file is still being written. */
  "busy",
  /** `start_item` carried `readRepoIds` for a workflow that cannot read other repos. */
  "reads_not_allowed",
  /** `start_item` carried more `readRepoIds` than an item may read. */
  "too_many_reads",
  /** A repo in `readRepoIds` is not set up on this machine. */
  "read_repo_unknown",
  /** A repo in `readRepoIds` cannot be read now: its folder is gone, or its base branch has no commit. */
  "read_repo_unusable",
  /** A repo in `readRepoIds` keeps its code on this machine and a step of the workflow runs on a cloud agent. */
  "read_repo_local_only",
  /** A command that needs the desktop app's signature came without one, or this engine has no approver. */
  "approval_required",
  /** The signature, engine id, nonce or request id of an approved command is wrong, or the message was used before. */
  "approval_invalid",
] as const;

export const CommandMessageSchema = z.strictObject({
  apiVersion,
  kind: z.literal("command"),
  requestId,
  command: CommandSchema,
});

/** The most characters of the signed text of an approved command; as many as a message may hold. */
const MAX_SIGNED_CHARS = 1024 * 1024;

/**
 * A command the desktop app signed. `signed` is the JSON text of an `ApprovalPayloadSchema` object,
 * `signature` the base64 Ed25519 signature (64 bytes) of that exact text with the approval prefix.
 */
export const ApprovedCommandMessageSchema = z.strictObject({
  apiVersion,
  kind: z.literal("approved_command"),
  requestId,
  signed: z.string().min(2).max(MAX_SIGNED_CHARS),
  signature: z.string().regex(/^[A-Za-z0-9+/]{86}==$/),
});

/** What the app signs for one command: valid on one connection of one engine start, once. */
export const ApprovalPayloadSchema = z.strictObject({
  engineId: z.string().min(1).max(128),
  nonce: z.string().min(1).max(128),
  requestId,
  command: CommandSchema,
});

export const QueryMessageSchema = z.strictObject({
  apiVersion,
  kind: z.literal("query"),
  requestId,
  query: QuerySchema,
});

export const ReplyMessageSchema = z.strictObject({
  apiVersion,
  kind: z.literal("reply"),
  requestId,
  result: z.discriminatedUnion("ok", [
    // Typed per query once the queries have result shapes.
    z.strictObject({ ok: z.literal(true), data: z.json() }),
    z.strictObject({ ok: z.literal(false), error: z.strictObject({ code: z.string().min(1), message: z.string() }) }),
  ]),
});

export const EventMessageSchema = z.strictObject({
  apiVersion,
  kind: z.literal("event"),
  /** Position in the engine's event stream, so a client can tell it missed events. */
  seq: z.int().nonnegative(),
  event: EventSchema,
});

// Handshake: the first message each way on a connection. Unlike the messages above, these carry
// any integer apiVersion and allow unknown fields, so every client and engine version can read
// them: a newer client still gets a clear `unsupported_version` from an older engine.

/** The client's first message: its API version and the engine's per-session token. */
export const HelloMessageSchema = z.object({
  kind: z.literal("hello"),
  apiVersion: z.int(),
  token: z.string().min(1).max(256),
});

/**
 * The client's first message in place of a hello: stop now. Every engine version from this one on
 * accepts it with its token, whatever the `apiVersion`, so a newer app can replace an older engine.
 */
export const ShutdownRequestSchema = z.object({
  kind: z.literal("shutdown"),
  apiVersion: z.int(),
  token: z.string().min(1).max(256),
  /** Stop only when no item is running, queued or finishing; otherwise the engine answers `shutdown_refused` and keeps running. */
  ifIdle: z.boolean().optional(),
});

/** What a client may send first: a hello, or a shutdown request. */
export const OpeningMessageSchema = z.discriminatedUnion("kind", [HelloMessageSchema, ShutdownRequestSchema]);

/** How many items run now (`state` running, or a Finish action in progress); restarting the engine pauses them. */
const runningItems = z.int().nonnegative().optional();

/** The engine's build version, as written in its package.json. Any text: only the client decides whether it can compare it. */
const engineVersion = z.string().min(1).max(128).optional();

/** When the engine process started, in ms since the Unix epoch. A dev app whose built engine files are newer than this knows the engine runs older code. */
const startedAt = z.int().positive().optional();

const engineIdField = z.string().min(1).max(128).optional();
const enginePid = z.int().positive().optional();

/** The engine accepted the hello. `engineId` is new on each engine start: a new id means `seq` restarted. */
export const WelcomeMessageSchema = z.object({
  kind: z.literal("welcome"),
  apiVersion: z.int(),
  engineId: z.string().min(1).max(128),
  engineVersion,
  startedAt,
  runningItems,
  /** The engine's process id; an engine older than the lock rewrite does not send it. */
  pid: enginePid,
  /** New for each connection: an approved command is signed for this nonce only. */
  nonce: z.string().min(1).max(128).optional(),
  /** The id of the approval key this engine was started with; absent when it has none. */
  approver: z.string().regex(/^[0-9a-f]{16}$/).optional(),
});

/**
 * The engine accepted a shutdown request; it closes the connection and stops. `engineId` and
 * `pid` say which engine it is, so a client signals only the process that answered.
 */
export const ShutdownAcceptedSchema = z.object({
  kind: z.literal("shutdown_accepted"),
  apiVersion: z.int(),
  engineId: engineIdField,
  pid: enginePid,
});

/**
 * The engine did not stop: the request had `ifIdle` and items are busy, or the engine could not
 * count them (then `runningItems` is absent). The engine keeps running and closes the connection.
 */
export const ShutdownRefusedSchema = z.object({
  kind: z.literal("shutdown_refused"),
  apiVersion: z.int(),
  runningItems,
  engineId: engineIdField,
  pid: enginePid,
});

/** The codes this engine sends in a connection error. Clients accept any code. */
export const CONNECTION_ERROR_CODES = [
  "unsupported_version",
  "unauthorized",
  "bad_message",
  "message_too_large",
  "hello_timeout",
] as const;

/**
 * A connection-level error: a refused hello, or a message the engine cannot answer with a reply
 * (it has no requestId). The engine closes the connection after it. `apiVersion` is the engine's.
 */
export const ConnectionErrorMessageSchema = z.object({
  kind: z.literal("connection_error"),
  apiVersion: z.int(),
  code: z.string().min(1).max(64),
  message: z.string().max(1000),
  /** With `unsupported_version`, so a client can tell whether replacing the engine pauses work. */
  runningItems,
  /** With `unsupported_version`, like `runningItems`. */
  engineVersion,
});

/** What the engine answers to a hello. */
export const HandshakeReplySchema = z.discriminatedUnion("kind", [WelcomeMessageSchema, ConnectionErrorMessageSchema]);
/** What the engine answers to a shutdown request. An engine older than the request refuses it as a `bad_message`. */
export const ShutdownReplySchema = z.discriminatedUnion("kind", [ShutdownAcceptedSchema, ShutdownRefusedSchema, ConnectionErrorMessageSchema]);

/**
 * An event message of this API version whose event type this side does not know: a newer engine
 * added it. Clients skip it rather than treat it as a broken connection.
 */
export function isUnknownEvent(input: unknown): boolean {
  if (typeof input !== "object" || input === null) return false;
  const message = input as { apiVersion?: unknown; kind?: unknown; event?: unknown };
  if (message.apiVersion !== API_VERSION || message.kind !== "event" || typeof message.event !== "object" || message.event === null) return false;
  const type = (message.event as { type?: unknown }).type;
  return typeof type === "string" && !EventSchema.options.some((option) => option.shape.type.value === type);
}

/** What a client sends; the engine parses with this. */
export const ClientMessageSchema = z.discriminatedUnion("kind", [CommandMessageSchema, ApprovedCommandMessageSchema, QueryMessageSchema]);
/** What the engine sends; a client parses with this. */
export const ServerMessageSchema = z.discriminatedUnion("kind", [ReplyMessageSchema, EventMessageSchema]);
export const EngineMessageSchema = z.discriminatedUnion("kind", [
  CommandMessageSchema,
  ApprovedCommandMessageSchema,
  QueryMessageSchema,
  ReplyMessageSchema,
  EventMessageSchema,
]);

export type Command = z.output<typeof CommandSchema>;
export type Query = z.output<typeof QuerySchema>;
export type EngineEvent = z.output<typeof EventSchema>;
export type CommandMessage = z.output<typeof CommandMessageSchema>;
export type ApprovedCommandMessage = z.output<typeof ApprovedCommandMessageSchema>;
export type ApprovalPayload = z.output<typeof ApprovalPayloadSchema>;
export type QueryMessage = z.output<typeof QueryMessageSchema>;
export type ReplyMessage = z.output<typeof ReplyMessageSchema>;
export type EventMessage = z.output<typeof EventMessageSchema>;
export type ClientMessage = z.output<typeof ClientMessageSchema>;
export type ServerMessage = z.output<typeof ServerMessageSchema>;
export type EngineMessage = z.output<typeof EngineMessageSchema>;

export type CommandInput = z.input<typeof CommandSchema>;
export type QueryInput = z.input<typeof QuerySchema>;
export type CommandMessageInput = z.input<typeof CommandMessageSchema>;
export type QueryMessageInput = z.input<typeof QueryMessageSchema>;
export type ClientMessageInput = z.input<typeof ClientMessageSchema>;

export type HelloMessage = z.output<typeof HelloMessageSchema>;
export type WelcomeMessage = z.output<typeof WelcomeMessageSchema>;
export type ConnectionErrorMessage = z.output<typeof ConnectionErrorMessageSchema>;
export type ConnectionErrorCode = (typeof CONNECTION_ERROR_CODES)[number];
export type HandshakeReply = z.output<typeof HandshakeReplySchema>;
export type ShutdownRequest = z.output<typeof ShutdownRequestSchema>;
export type OpeningMessage = z.output<typeof OpeningMessageSchema>;
export type ShutdownReply = z.output<typeof ShutdownReplySchema>;

export type QueryType = keyof typeof QueryResultSchemas;
export type QueryResult<T extends QueryType> = z.output<(typeof QueryResultSchemas)[T]>;
export type BoardResult = QueryResult<"board">;
export type BoardCount = z.output<typeof BoardCountSchema>;
export type ItemListResult = QueryResult<"item_list">;
export type ListGroup = z.output<typeof ListGroupSchema>;
export type ItemResult = QueryResult<"item">;
export type ActivityResult = QueryResult<"activity">;
export type DecisionDiffResult = QueryResult<"decision_diff">;
export type ItemDiffResult = QueryResult<"item_diff">;
export type StepOutputResult = QueryResult<"step_output">;
export type ItemInputsResult = QueryResult<"item_inputs">;
export type AttemptChecksResult = QueryResult<"attempt_checks">;
export type AttemptLogResult = QueryResult<"attempt_log">;
export type AttemptFileResult = QueryResult<"attempt_file">;
export type ReadCopyPathResult = QueryResult<"read_copy_path">;
export type ItemTreePathResult = QueryResult<"item_tree_path">;
export type SetupResult = QueryResult<"setup">;
export type SuggestWorkflowResult = QueryResult<"suggest_workflow">;
export type SuggestRepoResult = QueryResult<"suggest_repo">;
export type RepoBranchesResult = QueryResult<"repo_branches">;
export type RepoMcpServers = z.output<typeof RepoMcpServersSchema>;
export type RepoMcpServersResult = QueryResult<"repo_mcp_servers">;
export type AgentsListResult = QueryResult<"agents_list">;
export type AiClisResult = QueryResult<"ai_clis">;
export type WorkflowsResult = QueryResult<"workflows">;
export type WorkflowDetailResult = QueryResult<"workflow_detail">;
export type UsageResult = QueryResult<"usage">;
export type MachineResult = QueryResult<"machine">;
export type DiagnosticsListResult = QueryResult<"diagnostics_list">;
export type DiagnosticsSettingsResult = QueryResult<"diagnostics_settings">;
export type HelpersResult = QueryResult<"helpers">;
export type HelperRunQueryResult = QueryResult<"helper_run">;
export type CheckTrialResult = QueryResult<"check_trial">;
export type CommandType = keyof typeof CommandResultSchemas;
export type CommandResult<T extends CommandType> = z.output<(typeof CommandResultSchemas)[T]>;
export type StartItemResult = CommandResult<"start_item">;
export type AddRepoResult = CommandResult<"add_repo">;
export type UpdateRepoResult = CommandResult<"update_repo">;
export type RunHelperResult = CommandResult<"run_helper">;
export type TryChecksResult = CommandResult<"try_checks">;
export type SetAgentToolResult = CommandResult<"set_agent_tool">;
export type SetAgentLimitsResult = CommandResult<"set_agent_limits">;
export type ResetAgentResult = CommandResult<"reset_agent">;
export type SetAiCliOwnSetupResult = CommandResult<"set_ai_cli_own_setup">;
export type SetAiSuggestionsResult = CommandResult<"set_ai_suggestions">;
export type SetAiCliEnvResult = CommandResult<"set_ai_cli_env">;
export type CommandErrorCode = (typeof COMMAND_ERROR_CODES)[number];
