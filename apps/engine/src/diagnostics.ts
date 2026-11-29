// The engine's diagnostics: opens the store in the Tokama home, keeps what the redactor must know
// (repos, home folders, Tokama's own code), answers the diagnostics queries and commands, and
// counts the commands that are usage. Real mode only: the store is opened under the home lock.
import { userInfo } from "node:os";
import { basename } from "node:path";
import {
  type AgentCallFact,
  type CliHealth,
  type Command,
  type CommandErrorCode,
  DiagnosticsStore,
  diagnosticsDirOf,
  type DiagnosticsListResult,
  type DiagnosticsSettingsResult,
  type Clock,
  type Health,
  type ItemStore,
  type KnownWorkflow,
  loadRepos,
  type MachineFacts,
  type Query,
  readMachineFacts,
  type RedactionContext,
  reposRange,
  type Repo,
  REQUEST_CHANGES_ID,
  type TimerHandle,
  type UsageAction,
  unrefTimer,
} from "@tokama/core";
import { cliState } from "./real/clis.js";
import { agentCallFields, type EventContext, itemOutcomeFields, knownWorkflows } from "./sharing-events.js";

type ReplyResult = { ok: true; data: unknown } | { ok: false; error: { code: string; message: string } };

/** How often the day's usage counts are written while the engine runs. */
const USAGE_FLUSH_MS = 10 * 60 * 1000;

export interface DiagnosticsOptions {
  /** Tokama's home; the store is `<home>/diagnostics`. */
  readonly home: string;
  /** The user's home folder, cleaned from stacks as a path; its last part as the login name too. */
  readonly userHome: string;
  /** Folders of Tokama's own code, whose built files stacks may name. */
  readonly codeRoots: readonly string[];
  readonly engineVersion: string;
  /** Default: read from this machine. */
  readonly machine?: MachineFacts;
  readonly clock: Clock;
  readonly onChange: () => void;
  /** Called when entries are recorded or deleted. */
  readonly onEntries?: () => void;
  readonly log: (message: string) => void;
}

/** How long the engine waits for a client's first report before it records its start without one. */
const CLIENT_WAIT_MS = 2 * 60 * 1000;

/** What the engine reads when it records the start of a session. */
export interface SessionFacts {
  /** The health checks: git and the AI CLIs. */
  readonly health: () => Promise<Health>;
  /** Whether the sandbox of the AI CLIs can run on this machine. */
  readonly sandboxOk: () => Promise<boolean>;
}

export class EngineDiagnostics {
  private readonly timer: ReturnType<typeof setInterval>;
  private sessionFacts: SessionFacts | undefined;
  private clientSeen = false;
  private sessionStarted = false;
  private startPending = false;
  /** How many times the user deleted all entries; a start being read across one is dropped. */
  private deletedAll = 0;
  /** Whether a new support id began after the last delete of all entries. */
  private idSinceDelete = false;
  /** Why this run began, until the first new id of the run (the install's first Share) uses it. */
  private runReason: "first_run" | "start" | "after_update" | "after_crash" = "start";
  /** The reason of a renewal start still being read; the next renewal takes it if this one is skipped. */
  private carriedReason: "first_run" | "start" | "after_update" | "after_crash" | undefined;
  private clientWait: TimerHandle | undefined;
  private appVersion: string | undefined;
  private unwatch: (() => void) | undefined;

  private constructor(
    readonly store: DiagnosticsStore,
    private readonly home: string,
    /** The repos the redactor knows; shared with the store's redaction context. */
    private readonly known: { repos: readonly Repo[] },
    private readonly clock: Clock,
    private readonly log: (message: string) => void,
    /** The workflows that ship with Tokama. */
    private readonly shipped: readonly KnownWorkflow[],
  ) {
    this.timer = setInterval(() => store.flushUsage(), USAGE_FLUSH_MS);
    this.timer.unref();
  }

  static async open(options: DiagnosticsOptions): Promise<EngineDiagnostics> {
    const userName = loginName(options.userHome);
    const known: { repos: readonly Repo[] } = { repos: [] };
    const context = (): RedactionContext => ({
      codeRoots: options.codeRoots,
      paths: [options.userHome, options.home, ...known.repos.map((repo) => repo.path)],
      repoNames: known.repos.flatMap((repo) => [repo.id, basename(repo.path)]),
      ...(userName === undefined ? {} : { userName }),
    });
    const store = await DiagnosticsStore.open({
      dir: diagnosticsDirOf(options.home),
      engineVersion: options.engineVersion,
      machine: options.machine ?? (await readMachineFacts()),
      redaction: context,
      clock: options.clock,
      onChange: options.onChange,
      ...(options.onEntries !== undefined && { onEntries: options.onEntries }),
      log: options.log,
    });
    const diagnostics = new EngineDiagnostics(store, options.home, known, options.clock, options.log, await knownWorkflows());
    await diagnostics.refreshRepos();
    return diagnostics;
  }

  private eventContext(): EventContext {
    return { itemCode: (id) => this.store.itemCode(id), workflowCode: (ref) => this.store.workflowCode(ref), known: this.shipped, cliVersion: (cliId) => this.store.cliVersion(cliId) };
  }

  /** Records an agent call that ended; a call whose step the item's workflow does not have is left out. */
  agentCall(fact: AgentCallFact): void {
    const fields = agentCallFields(fact, this.eventContext());
    if (fields !== undefined) this.store.agentCall(fields);
  }

  /**
   * Records an item's outcome the first time it has one. Items that ended before this call count as
   * seen, so a restart does not record them again.
   */
  watchItems(items: ItemStore): void {
    const seen = new Set(items.list().flatMap((item) => (item.outcome === undefined ? [] : [item.id])));
    this.unwatch = items.subscribe((item) => {
      if (item.outcome === undefined || seen.has(item.id)) return;
      seen.add(item.id);
      try {
        const fields = itemOutcomeFields(item, this.eventContext());
        if (fields !== undefined) this.store.itemOutcome(fields);
      } catch (error) {
        this.log(`cannot record the outcome of item ${item.id}: ${String(error)}`);
      }
    });
  }

  /**
   * Starts the clock for this engine run's `session_start`: it is recorded when a client first
   * reports (it then knows the app version) or, with none, after two minutes.
   */
  beginSession(facts: SessionFacts): void {
    this.sessionFacts = facts;
    if (this.clientSeen) void this.startSession("desktop");
    else {
      this.clientWait = this.clock.setTimeout(() => void this.startSession("none"), CLIENT_WAIT_MS);
      // The wait must not keep the process alive.
      unrefTimer(this.clientWait);
    }
  }

  private clientReported(appVersion: string | undefined): void {
    if (appVersion !== undefined) this.appVersion = appVersion;
    if (this.clientSeen) return;
    this.clientSeen = true;
    if (this.sessionFacts !== undefined) void this.startSession("desktop");
  }

  /** Records the start of this engine run once; a later call (a timer after a report) does nothing. */
  private async startSession(client: "desktop" | "none"): Promise<void> {
    if (this.sessionStarted || this.sessionFacts === undefined) return;
    this.sessionStarted = true;
    this.startPending = true;
    if (this.clientWait !== undefined) this.clock.clearTimeout(this.clientWait);
    const { store } = this;
    const previous = store.previousAppVersion;
    const reason = store.firstUse ? "first_run" : previous !== null && this.appVersion !== undefined && previous !== this.appVersion ? "after_update" : store.crashedLastTime ? "after_crash" : "start";
    // Only an install that does not share yet has a first Share still to come.
    this.runReason = store.settings().supportId === null ? reason : "start";
    try {
      await this.writeSessionStart(reason, client, previous);
    } finally {
      this.startPending = false;
    }
  }

  /** A new id (Share or Reset) starts a session of its own: its events would otherwise belong to a session the receiver never saw begin. */
  private renewed(): void {
    // A start still being written lands under the new id by itself.
    if (!this.sessionStarted) return;
    if (this.startPending) {
      // The pending start carries the run's reason under the new id.
      this.runReason = "start";
      return;
    }
    // A start skipped for a newer id passes its reason on to that id's start.
    const reason = this.carriedReason ?? this.runReason;
    this.carriedReason = reason;
    this.runReason = "start";
    void this.writeSessionStart(reason, "desktop", this.store.previousAppVersion, true);
  }

  /** `renewal`: the start of a new id. If another new id comes while the facts are read, that one writes the start. */
  private async writeSessionStart(reason: "first_run" | "start" | "after_update" | "after_crash", client: "desktop" | "none", previousAppVersion: string | null, renewal = false): Promise<void> {
    try {
      const facts = this.sessionFacts;
      if (facts === undefined) return;
      const deletions = this.deletedAll;
      const session = this.store.sessionId;
      const [health, sandboxOk] = await Promise.all([facts.health(), facts.sandboxOk()]);
      if (renewal) {
        if (this.store.sessionId !== session) return;
        this.carriedReason = undefined;
      }
      // The user deleted everything while the facts were read: this start is from before that. A
      // new support id after the last delete begins a session that needs its start, so that one is kept.
      if (this.deletedAll !== deletions && !this.idSinceDelete) return;
      this.store.sessionStart({
        reason,
        previousAppVersion,
        client,
        setup: {
          clis: health.clis.map((cli) => ({ cliId: cli.cliId, state: cliState(cli) })),
          // A git that printed a version but is refused is too old; one with none is missing.
          git: health.git.ok ? "ok" : health.git.version !== undefined ? "too_old" : "missing",
          sandbox: sandboxOk ? "ok" : "unavailable",
          repos: reposRange(this.known.repos.length),
        },
      });
    } catch (error) {
      this.log(`cannot record the start of the session: ${String(error)}`);
    }
  }

  /** Reads repos.yaml again, so new repo names and folders are cleaned from then on. */
  async refreshRepos(): Promise<void> {
    const loaded = await loadRepos({ tokamaHome: this.home });
    if (loaded.ok) this.known.repos = loaded.value;
  }

  setClis(clis: readonly CliHealth[]): void {
    this.store.setClis(clis.filter((cli) => cli.installed).map((cli) => ({ cliId: cli.cliId, version: cli.version })));
  }

  query(query: Extract<Query, { type: "diagnostics_list" | "diagnostics_settings" }>): ReplyResult {
    if (query.type === "diagnostics_settings") return { ok: true, data: this.store.settings() satisfies DiagnosticsSettingsResult };
    const { types, since, until, limit, unsent } = query;
    return {
      ok: true,
      data: this.store.list({ ...(types && { types }), ...(since !== undefined && { since }), ...(until !== undefined && { until }), ...(limit !== undefined && { limit }), ...(unsent && { unsent }) }) satisfies DiagnosticsListResult,
    };
  }

  command(command: DiagnosticsCommand): ReplyResult {
    switch (command.type) {
      case "diagnostics_delete": {
        if ((command.ids === undefined) === (command.all === undefined)) {
          return { ok: false, error: { code: "invalid_request" satisfies CommandErrorCode, message: "give either ids or all, not both" } };
        }
        if (command.all) {
          this.deletedAll++;
          this.idSinceDelete = false;
        }
        return { ok: true, data: { deleted: this.store.delete(command.all ? { all: true } : { ids: command.ids ?? [] }) } };
      }
      case "diagnostics_settings": {
        const { collect, crashSeen, sharing, forget, asked, resetSupportId, includeEarlier, forgetDone } = command;
        // Deleting what was sent belongs to turning sharing off.
        if (forget === true && sharing !== "dont_share") {
          return { ok: false, error: { code: "invalid_request" satisfies CommandErrorCode, message: "forget goes with sharing: dont_share" } };
        }
        const change = {
          ...(collect !== undefined && { collect }),
          ...(crashSeen && { crashSeen }),
          ...(sharing !== undefined && { sharing }),
          ...(forget && { forget }),
          ...(asked && { asked }),
          ...(resetSupportId && { resetSupportId }),
          ...(includeEarlier && { includeEarlier }),
          ...(forgetDone !== undefined && { forgetDone }),
        };
        const session = this.store.sessionId;
        const settings = this.store.updateSettings(change);
        // Only a new id of a user who shares begins a session the receiver should see.
        if (this.store.sessionId !== session && settings.supportId !== null) {
          this.idSinceDelete = true;
          this.renewed();
        }
        return { ok: true, data: settings satisfies DiagnosticsSettingsResult };
      }
      case "diagnostics_mark_sent":
        return { ok: true, data: { marked: this.store.markSent(command.ids, command.result) } };
      case "report_diagnostic":
        this.store.report(command.report, command.appVersion);
        this.clientReported(command.appVersion);
        return { ok: true, data: null };
    }
  }

  /** Counts a command that succeeded, by its action alone. */
  countCommand(command: Command, item: (id: string) => { kind: string } | undefined, data: unknown): void {
    const action = usageAction(command, item, data);
    if (action !== undefined) this.store.count(action);
  }

  close(): void {
    clearInterval(this.timer);
    if (this.clientWait !== undefined) this.clock.clearTimeout(this.clientWait);
    this.unwatch?.();
    this.store.close();
  }
}

export type DiagnosticsCommand = Extract<Command, { type: "diagnostics_delete" | "diagnostics_settings" | "diagnostics_mark_sent" | "report_diagnostic" }>;

export const isDiagnosticsCommand = (command: Command): command is DiagnosticsCommand =>
  command.type === "diagnostics_delete" || command.type === "diagnostics_settings" || command.type === "diagnostics_mark_sent" || command.type === "report_diagnostic";


/** The usage action of a command; undefined for one that is not counted. */
export function usageAction(command: Command, item: (id: string) => { kind: string } | undefined, data: unknown): UsageAction | undefined {
  switch (command.type) {
    case "start_item": {
      const id = typeof data === "object" && data !== null && "itemId" in data && typeof data.itemId === "string" ? data.itemId : undefined;
      const kind = id === undefined ? undefined : item(id)?.kind;
      return kind === "investigation" ? "start_investigation" : kind === "task" ? "start_task" : undefined;
    }
    case "resolve_decision":
      return command.choice === "approve" ? "approve" : command.choice === REQUEST_CHANGES_ID ? "request_changes" : "answer_decision";
    case "stop_item":
      return "stop_item";
    case "finish_item":
      return `finish_${command.action}`;
    case "accept_git_changes":
      return "accept_git_changes";
    case "add_repo":
      return "add_repo";
    case "remove_repo":
      return "remove_repo";
    case "run_helper":
      return command.run.helperId === "suggest-checks" ? "suggest_checks" : undefined;
    case "try_checks":
      return "try_checks";
    default:
      return undefined;
  }
}

function loginName(userHome: string): string | undefined {
  try {
    return userInfo().username;
  } catch {
    const name = basename(userHome);
    return name === "" ? undefined : name;
  }
}
