// The engine service: serves the engine API on a user-owned Unix domain socket.
//
// Start order: a 0700 directory owned by the user, a new per-session token (0600 file), the
// socket (0600) under a name of its own (`s-<8 hex>.sock`), and only then the lock, which names
// that socket. The socket accepts from the first moment: a connection that comes while the engine
// is still opening its storage waits, paused, and gets its welcome once the engine is ready. A
// client that sees an accepted connection knows that an engine lives and waits for it.
//
// The lock is one line, `<pid> <engineId> <socketPath>`, published with link(2) so that it appears
// whole or not at all and only one engine can have it. A real engine's lock is in the Tokama home,
// so one home has one engine whatever its engine dir. When a lock exists, the engine asks its
// socket: an answer means an engine runs and this one exits; a refused connection or a missing
// socket means that engine is dead, and its lock is taken over.
//
// Each connection starts with a hello carrying the token and the client's API version; after the
// welcome, the client sends commands and queries (one JSON message per line) and receives replies
// and events.
//
// The token opens queries and the reversible commands. Merge, push, pull request, discard, every
// answer to a decision and every consent (see `needsApproval`) run only as an approved command:
// signed by the desktop app's key, whose public half the engine got at its start. The signature
// covers the engine id, the connection's nonce and the request id, so a copy is of no use. An
// engine without that key refuses all of them.
//
// A connection may start with a shutdown request (with the token) in place of the hello: a newer
// app sends it to replace this engine, whatever its API version. With `ifIdle`, the engine stops
// only when no item is running, queued or finishing; otherwise it answers `shutdown_refused` with
// the count and keeps running. Once it drains, commands get `invalid_state`. Replies to a
// shutdown request and the welcome carry the engine's id and pid, so a client can tell which
// process answered.
//
// Shutdown, when the signal aborts, close() is called or a client asks for it: wait for in-flight
// requests (bounded), close the connections, stop the run loop, release storage, remove the lock
// if it is still this engine's, stop listening, then remove the socket and token. While it drains,
// the socket still answers (a token-checked shutdown request gets its reply; anything else is
// closed), so an engine starting meanwhile sees a live engine instead of a stale lock.
// Threat model: local desktop, no network listener.
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { chmodSync, closeSync, constants, mkdirSync, openSync, readdirSync, readFileSync, rmSync, unlinkSync } from "node:fs";
// eslint-disable-next-line no-restricted-imports -- the lock's temp file is created exclusively (O_EXCL); renameSync moves a stale lock or a damaged usage database aside.
import { renameSync, writeSync } from "node:fs";
// eslint-disable-next-line no-restricted-imports -- link(2) publishes the lock whole and fails if one exists: that is the lock itself.
import { linkSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  addRepo,
  createMemorySecretStore,
  createSecretStore,
  type Connector,
  type ConnectorTarget,
  type SecretStore,
  resetAgent,
  type ResetAgentResult,
  setAgentLimits,
  type SetAgentLimitsResult,
  setAgentTool,
  type SetAgentToolResult,
  type SetAiCliEnvResult,
  type SetAiCliOwnSetupResult,
  type SetAiSuggestionsResult,
  type WorkflowRecord,
  type AddRepoResult,
  type UpdateRepoResult,
  type AgentsListResult,
  aiCliAdapters,
  type AiCliEnvRow,
  type AiCliId,
  type AiClisResult,
  API_VERSION,
  MAX_EXTRA_ENV,
  refusedEnvName,
  resolveExtraEnv,
  BOARD_COUNT_DAYS,
  type BoardResult,
  type ItemListResult,
  type ItemRecord,
  checkEngineDir,
  displayPath,
  hasCode,
  parseJsonLine,
  withDeadline,
  type Clock,
  type CommandErrorCode,
  type ConnectionErrorCode,
  type DecisionDiffResult,
  type ItemDiffResult,
  type StepOutputResult,
  type ItemInputsResult,
  type AttemptChecksResult,
  type AttemptFileResult,
  type ReadCopyPathResult,
  type ItemTreePathResult,
  type AttemptLinesResult,
  type AttemptLogResult,
  type ClientMessage,
  type CommandMessage,
  type QueryMessage,
  approverKeyId,
  needsApproval,
  parseApprovalPayload,
  verifyApproval,
  type CheckTrialResult,
  type HelperRunQueryResult,
  type HelpersResult,
  type RunHelperResult,
  type TryChecksResult,
  type Command,
  createGit,
  createMachineSource,
  createMonitor,
  createProcessRunner,
  encodeLine,
  type EngineEvent,
  formatProblem,
  type Git,
  type EngineEndpoint,
  engineEndpoint,
  engineLockPath,
  newSocketPath,
  probeSocket,
  tokenPathOf,
  readEngineLock,
  err,
  type ItemResult,
  type ActivityResult,
  type ItemActivity,
  LineDecoder,
  loadRepos,
  MAX_MESSAGE_BYTES,
  localDate,
  ok,
  parseClientMessage,
  parseOpeningMessage,
  type ParseError,
  replaceTextSync,
  removeRepo,
  repoBranches,
  type RepoBranchesResult,
  type RepoEditError,
  type Result,
  suggestRepo,
  initRepo,
  makeFirstCommit,
  updateRepo,
  type SuggestRepoResult,
  type SuggestWorkflowResult,
  systemClock,
  type MachineResult,
  type MachineSource,
  type UsageResult,
  type SetupResult,
  type WorkflowDetailResult,
  type WorkflowsResult,
  ItemStore,
  loadHostId,
  posixProcessTable,
  type ProcessTable,
  type ItemId,
  type Agent,
  type AgentRuntime,
  type ProcessRunner,
  type MachineFacts,
  type AgentCallFact,
  type AiCliAdapter,
  type RepoMcpChoice,
  type RepoMcpServersResult,
} from "@tokama/core";
import { ConnectionsEngine, isConnectionCommand } from "./connections.js";
import { ActivityFeed } from "./activity-feed.js";
import { type LinesNotice, LinesFeed } from "./lines-feed.js";
import { EngineDiagnostics, isDiagnosticsCommand } from "./diagnostics.js";
import { isHelperCommand } from "./helpers.js";
import { listAgents } from "./agents-list.js";
import { aiClis, helperModel, type ModelsOf, modelLists } from "./ai-clis.js";
import { AI_CLI_SETTINGS_FILE, AiCliSettings } from "./ai-cli-settings.js";
import { ItemIndex } from "./item-index.js";
import { boardCounts, COUNTS_BUDGET, groupOf, listDay, listPage, listTime, nameHits } from "./item-list.js";
import { type HealthChecks, machineChecks } from "./real/health.js";
import { NO_REPO_MCP, nextRepoMcp, readRepoMcp, repoMcpAnswer } from "./repo-mcp.js";
import { runningGroups } from "./machine.js";
import type { HelperRuns } from "./real/helpers.js";
import type { CheckTrials } from "./real/trials.js";
import { RealEngine, type RealEngineOptions } from "./real/real.js";
import { SampleEngine } from "./sample/sample.js";
import { agentTool } from "./real/clis.js";
import { agentAccessOf, agentsFor, agentToolOf, loadConfig, startProblem, stepProblems, stepWarnings } from "./real/config.js";
import { sampleAgentAccess, sampleRepoMcp } from "./sample/data.js";
import { sampleModels } from "./sample/models.js";
import { sampleWorkflowLoads } from "./sample/workflows.js";
import { openSampleDiagnostics } from "./sample/diagnostics.js";
import { sampleMachineReport } from "./sample/machine.js";
import { sampleHelperCalls, sampleHistory, sampleLogTotals, sampleOtherPlans, samplePlanSources, sampleUsageItems, sampleUsageRows } from "./sample/usage.js";
import { ClaudeLogs, logReader } from "./claude-logs.js";
import { type PlanSources, planSources, UsageService, usageItemsOf, usageRowsOf } from "./usage.js";
import { type SelfCheckOptions, watchPaths } from "./self-check.js";
import { MemoryItemStore } from "./store.js";
import { workflowDetail, workflowEntries, type WorkflowFiles } from "./workflows.js";

export interface EngineOptions {
  /** Directory for the socket, token and lock; created with mode 0700 if missing. */
  readonly dir: string;
  /** Aborting it shuts the engine down. */
  readonly signal?: AbortSignal;
  readonly store?: MemoryItemStore;
  /** Fake engine mode: serve the sample data set and handle commands on it (sample/sample.ts). */
  readonly sample?: boolean;
  /** Fake engine mode only: the home folder is this run's own, so it is emptied once the engine holds the lock. */
  readonly emptyHome?: boolean;
  /** Fake engine mode only: this many generated finished items over the last two months, for trying long lists. */
  readonly sampleHistory?: number;
  /** With `sampleHistory`: serve only the history, without the sample's own items. */
  readonly sampleHistoryOnly?: boolean;
  /** Fake engine mode only: the id of an AI CLI the sample machine does not have (`claude-code` or `codex-cli`), so a step that needs it shows its missing tool. */
  readonly sampleMissingCli?: string;
  /** Fake engine mode only: how often a working item moves on by one step (20 s by default); the UI flow tests shorten it. */
  readonly sampleTickMs?: number;
  /**
   * Tokama's home folder (`~/.tokama`): item logs in `items/`, the usage database in `tokama.db`, and
   * `repos.yaml`. Without it nothing is stored; in sample mode only repos.yaml is.
   */
  readonly home?: string;
  /** Read and signal leftover agent processes on start. Default: the POSIX process table. */
  readonly processTable?: ProcessTable;
  /** Real mode: runs git, setup and check commands and the AI CLIs. Default: a new process runner. */
  readonly runner?: ProcessRunner;
  /** The AI CLIs asked for the MCP servers a repo's own files define. Default: every adapter, and none in sample mode, which starts no real AI CLI. */
  readonly repoMcpAdapters?: readonly AiCliAdapter[];
  /** Real mode: the runtime for an agent. Default: Claude Code for claude-code agents. */
  readonly runtime?: (agent: Pick<Agent, "cliId">) => AgentRuntime | undefined;
  /** Real mode: the startup checks. Default: git's version and Claude Code's login, on this machine. */
  readonly checks?: HealthChecks;
  /** How long the answer of the health checks is reused (default 5 s); 0 runs them at every ask. */
  readonly checksMaxAgeMs?: number;
  /** Where the models of each AI CLI come from. Default: asked of the CLI itself, once per file and version. */
  readonly models?: ModelsOf;
  /** Real mode: the helpers this engine offers and how their inputs are collected. Default: the built-in list, with the repo gatherer. */
  readonly helpers?: RealEngineOptions["helpers"];
  /** Real mode: time between SIGTERM and SIGKILL for a leftover agent tree at start. */
  readonly recoveryGraceMs?: number;
  /**
   * Where plan windows come from, by AI CLI. Default: each adapter's usage request and its cached
   * copy. Leave out `request` to never start the CLI for them (it calls its vendor).
   */
  readonly planSources?: PlanSources;
  /** Where the machine query reads memory and processes. Default: this OS's source, none on an OS without one. */
  readonly machineSource?: MachineSource;
  /** Tests only: awaited before each command is handled, so a test can hold a command in flight. */
  readonly beforeCommand?: (command: Command) => Promise<void>;
  /** Tests only: awaited once the socket listens and before the lock is published, so a test can hold the start there. */
  readonly afterListen?: () => Promise<void>;
  /**
   * Real mode: Claude Code's projects folder (`~/.claude/projects`), whose session logs split a plan
   * limit between Tokama and the user's own sessions. Absent: the logs are never read.
   */
  readonly claudeLogs?: string;
  /** The OS secret store for connection credentials. Default: this OS's store, and an in-memory one in fake engine mode. Tests give the memory store. */
  readonly secrets?: SecretStore;
  /** Tests only: the connector Test uses in place of the MCP client. */
  readonly connectionsConnector?: (target: ConnectorTarget) => Connector;
  /** Real mode: argv that starts gh for Open PR and its check. Default: `["gh"]`. */
  readonly ghCommand?: readonly [string, ...string[]];
  /** The environment an extra variable without a typed value is read from, at each agent call. Default: the engine process's own. Tests give a fake map. */
  readonly agentEnvSource?: Readonly<Record<string, string | undefined>>;
  /** Default: the system clock. */
  readonly clock?: Clock;
  /** The build version diagnostics entries and the handshake carry. Default "0.0.0". */
  readonly engineVersion?: string;
  /** When this engine started, ms since the Unix epoch, as the handshake says it. Default: now. */
  readonly startedAt?: number;
  /** Folders that hold this engine's own code; their built files show as `<app>/…` in diagnostics. Default: none. */
  readonly codeRoots?: readonly string[];
  /** The user's home folder, cleaned from diagnostics as a path. Default: this process's home. */
  readonly userHome?: string;
  /** Machine facts for diagnostics entries. Default: read from this machine. */
  readonly machineFacts?: MachineFacts;
  /** Called once diagnostics are open, early in the start, so errors during the rest of it are recorded. */
  readonly onDiagnostics?: (diagnostics: EngineDiagnostics) => void;
  /** A connection that sends no hello within this time is closed. Default 5 s. */
  readonly helloTimeoutMs?: number;
  /** How long shutdown waits for in-flight requests and open connections. Default 5 s. */
  readonly shutdownTimeoutMs?: number;
  /** Shut down when one of these paths that exists at start is gone for two checks in a row, e.g. the app was uninstalled. Default: no check. */
  readonly selfCheck?: SelfCheckOptions;
  /**
   * The public key (base64url) of the desktop app's approval key. Only a command it signed may
   * merge, push, open a pull request, discard, answer a decision or give a consent. Without it the
   * engine refuses all of those. It is held in memory only and never changes during this run.
   */
  readonly approver?: string;
  readonly log?: (message: string) => void;
}

export interface EngineHandle {
  /** New on each start; clients see it in the welcome and resync when it changes. */
  readonly engineId: string;
  /** The engine dir and the files of this run: its socket and token, and the lock it holds. */
  readonly endpoint: EngineEndpoint & { readonly socketPath: string; readonly tokenPath: string; readonly lockPath: string };
  readonly store: MemoryItemStore;
  /** The item logs, when the engine stores items. */
  readonly items?: ItemStore;
  /** Resolves once the engine has shut down and removed its files. */
  readonly closed: Promise<void>;
  /** Shuts the engine down, as aborting the signal does. */
  close(): Promise<void>;
}

export interface StartError {
  /** `stopped`: the signal aborted or close() was called before the start finished. */
  readonly code: "already_running" | "invalid_endpoint" | "unsafe_dir" | "start_failed" | "stopped";
  readonly message: string;
}

type ReplyResult = { ok: true; data: unknown } | { ok: false; error: { code: string; message: string } };

const PROBE_TIMEOUT_MS = 1_000;
// A client that stops reading is disconnected once this much output is queued for it.
const MAX_QUEUED_BYTES = 8 * MAX_MESSAGE_BYTES;
/** The most bytes of item records one item_list reply holds, well under the message limit. */
const LIST_REPLY_BUDGET = MAX_MESSAGE_BYTES / 2;
/** Room kept in a board reply for the message envelope around its items and counts. */
const REPLY_MARGIN_BYTES = 4096;
export async function startEngine(options: EngineOptions): Promise<Result<EngineHandle, StartError>> {
  const log = options.log ?? (() => {});
  const endpoint = engineEndpoint(options.dir);
  if (!endpoint.ok) return err({ code: "invalid_endpoint", message: endpoint.error.message });

  const dir = ensurePrivateDir(endpoint.value.dir);
  if (!dir.ok) return dir;
  const engineId = randomUUID();
  const version = options.engineVersion ?? "0.0.0";
  // Taken now, before any of the work below, and sent in every welcome.
  const startedAt = options.startedAt ?? Date.now();
  // This run's own socket and token; the lock names the socket.
  const socketPath = newSocketPath(endpoint.value.dir);
  const tokenPath = tokenPathOf(socketPath);
  const lockPath = engineLockPath({ dir: endpoint.value.dir, home: options.home, sample: options.sample });
  // Unique per engine instance (two engines in one process share the pid).
  const lockContent = `${process.pid} ${engineId} ${socketPath}\n`;

  // The item store has one writer: the engine that holds the lock, and a real engine's lock is in
  // the home folder.
  let storage: Storage | undefined;
  let diagnostics: EngineDiagnostics | undefined;
  // Set once events can go out; the storage calls it when an item records new agent calls.
  let usageRecorded = () => {};
  // Set once events can go out; diagnostics call it when a crash is recorded or the settings change.
  let diagnosticsChanged = () => {};
  // Set once events can go out; diagnostics call it when entries are recorded or deleted.
  let entriesChanged = () => {};
  // Set once events can go out; helper runs send their updates through it.
  let helperEvent: (event: EngineEvent) => void = () => {};
  // Set once a real engine exists: the helper runs a stop that waits for idle must not interrupt.
  let helperRuns: HelperRuns | undefined;
  // Likewise the Try checks trial that is going.
  let trialRuns: CheckTrials | undefined;
  const releaseStorage = () => {
    storage?.close();
    diagnostics?.close();
  };

  // Connections that come before the engine is ready wait here, paused, until `accept` takes them.
  const early = new Set<Socket>();
  let accept = (socket: Socket): void => {
    socket.on("error", () => {});
    early.add(socket);
    socket.once("close", () => early.delete(socket));
  };
  let server: Server;
  let token: Buffer;
  try {
    token = writeToken(tokenPath);
    server = await listen(socketPath, (socket) => accept(socket));
    chmodSync(socketPath, 0o600);
  } catch (error) {
    unlinkIfPresent(socketPath);
    unlinkIfPresent(tokenPath);
    return err({ code: "start_failed", message: `could not listen on ${socketPath}: ${String(error)}` });
  }
  // An accept error (e.g. EMFILE) must not end the engine; the server keeps listening.
  server.on("error", (error) => log(`socket server error: ${String(error)}`));

  /** Closes what this run opened: connections that wait, the socket and token, and the lock if it is ours. */
  const abandon = () => {
    for (const socket of early) socket.destroy();
    early.clear();
    server.close();
    unlinkIfPresent(socketPath);
    unlinkIfPresent(tokenPath);
    releaseLock(lockPath, lockContent);
  };

  await options.afterListen?.();

  // The lock is published after the socket listens: a client that finds it reaches a live engine.
  const published = await publishLock(lockPath, lockContent, engineId, log);
  if (!published.ok) {
    abandon();
    return published;
  }
  // Another engine that took over the same stale lock may have replaced ours since.
  if (!ownsLock(lockPath, lockContent)) {
    abandon();
    return err({ code: "already_running", message: `another engine is starting in ${dirname(lockPath)}` });
  }

  // The lock proves that no live engine uses this home: the folder is emptied before any file in it is read.
  if (options.sample && options.emptyHome && options.home !== undefined) {
    try {
      rmSync(options.home, { recursive: true, force: true });
      mkdirSync(options.home, { recursive: true, mode: 0o700 });
    } catch (error) {
      abandon();
      return err({ code: "start_failed", message: `cannot empty the sample home ${options.home}: ${String(error)}` });
    }
  }
  if (options.home !== undefined && !options.sample) {
    const home = options.home;
    const opened = await (async (): Promise<Result<Storage, StartError>> => {
      // Only the engine holding the lock may read or clear the last engine's crash marker.
      diagnostics = await EngineDiagnostics.open({
        home,
        userHome: options.userHome ?? homedir(),
        codeRoots: options.codeRoots ?? [],
        engineVersion: version,
        ...(options.machineFacts !== undefined && { machine: options.machineFacts }),
        clock: options.clock ?? systemClock,
        onChange: () => diagnosticsChanged(),
        onEntries: () => entriesChanged(),
        log,
      }).catch((error: unknown) => {
        log(`diagnostics are off for this run: ${String(error)}`);
        return undefined;
      });
      if (diagnostics !== undefined) options.onDiagnostics?.(diagnostics);
      const result = await openStorage(home, options.clock ?? systemClock, log, () => usageRecorded(), diagnostics);
      if (!result.ok) {
        diagnostics?.close();
        diagnostics = undefined;
      }
      return result;
    })();
    if (!opened.ok) {
      abandon();
      return opened;
    }
    storage = opened.value;
    // Before the run loop starts: items that ended earlier count as seen.
    diagnostics?.watchItems(storage.items);
  }
  if (options.sample) {
    // Under the engine dir's lock, which this engine holds; the Tokama home is never touched.
    diagnostics = await openSampleDiagnostics({
      dir: endpoint.value.dir,
      userHome: options.userHome ?? homedir(),
      codeRoots: options.codeRoots ?? [],
      engineVersion: version,
      ...(options.machineFacts !== undefined && { machine: options.machineFacts }),
      clock: options.clock ?? systemClock,
      onChange: () => diagnosticsChanged(),
      onEntries: () => entriesChanged(),
      log,
    }).catch((error: unknown) => {
      log(`sample diagnostics are off for this run: ${String(error)}`);
      return undefined;
    });
  }
  const store = options.store ?? new MemoryItemStore();
  // The last setup served: the work-list search matches workflow and agent names from it.
  let servedSetup: SetupResult | undefined;
  // What running items do now: pushed to every client, at most once a second per item, once the
  // event stream below exists (the sample items have their activity from the start).
  let pushActivity: (latest: ItemActivity) => void = () => {};
  const activity = new ActivityFeed(options.clock ?? systemClock, (latest) => pushActivity(latest));
  // Which attempts saved log lines: a notice per attempt at most every 250 ms, once the event stream below exists.
  let pushLines: (notice: LinesNotice) => void = () => {};
  const lines = new LinesFeed(options.clock ?? systemClock, (notice) => pushLines(notice));
  const sample = options.sample ? new SampleEngine(store, options.clock ?? systemClock, activity, options.sampleHistory, options.sampleHistoryOnly, (event) => broadcast(event), options.sampleMissingCli) : undefined;
  const runner = options.runner ?? createProcessRunner();
  // The models of each AI CLI, asked once for a CLI file and version.
  const models = options.models ?? modelLists(runner);
  // The person's choices per AI CLI. Sample mode keeps them in memory: it never writes the Tokama home.
  const cliSettings = await AiCliSettings.open(options.home !== undefined && !options.sample ? join(options.home, AI_CLI_SETTINGS_FILE) : undefined, log);
  // Real mode: the engine stores items. Its run loop starts restart recovery at once. If it cannot
  // start, the engine still answers, and its setup says why nothing can run.
  let realFailure: string | undefined;
  const realEngine: Promise<RealEngine | undefined> =
    storage === undefined || options.home === undefined
      ? Promise.resolve(undefined)
      : RealEngine.create({
          home: options.home,
          engineDir: options.dir,
          items: storage.items,
          store,
          clock: options.clock ?? systemClock,
          processes: options.processTable ?? posixProcessTable,
          runner,
          checks: options.checks ?? machineChecks(runner, options.ghCommand),
          ...(options.checksMaxAgeMs !== undefined && { checksMaxAgeMs: options.checksMaxAgeMs }),
          ...(options.runtime !== undefined && { runtime: options.runtime }),
          ownSetup: (cliId) => cliSettings.ownSetup(cliId),
          extraEnv: (cliId) => resolveExtraEnv(cliSettings.extraEnv(cliId), options.agentEnvSource ?? process.env, homedir()).env,
          // Read at each use, and only then: the store of connections is made below this call.
          connections: {
            list: () => connectionStore.runPort().list(),
            target: (id) => connectionStore.runPort().target(id),
            recordSentTo: (id, key) => connectionStore.runPort().recordSentTo(id, key),
          },
          provider: (agent) => {
            const adapter = aiCliAdapters.find((candidate) => candidate.id === agent.cliId);
            if (adapter?.provider === undefined) return undefined;
            const env = resolveExtraEnv(cliSettings.extraEnv(agent.cliId), options.agentEnvSource ?? process.env, homedir()).env;
            return { cliId: agent.cliId, cliName: adapter.name, name: adapter.provider, routed: adapter.routed?.({ env, ownSetup: cliSettings.ownSetup(agent.cliId) }) === true };
          },
          ...(options.recoveryGraceMs !== undefined && { recoveryGraceMs: options.recoveryGraceMs }),
          ...(options.ghCommand !== undefined && { ghCommand: options.ghCommand }),
          ...(options.helpers !== undefined && { helpers: options.helpers }),
          aiSuggestions: () => cliSettings.aiSuggestions(),
          smallModel: async (cliId, clis) => {
            const adapter = aiCliAdapters.find((candidate) => candidate.id === cliId);
            return adapter === undefined ? undefined : helperModel(adapter, { clis, env: process.env, models });
          },
          emit: (event) => helperEvent(event),
          onActivity: (itemId, latest) => activity.update(itemId, latest),
          onLines: (itemId, stepIndex, attempt, last) => lines.saved({ itemId, stepIndex, attempt, last }),
          ...(diagnostics !== undefined && { onError: (error: unknown) => diagnostics?.store.error("engine", "storage", error), onAgentCall: (fact: AgentCallFact) => diagnostics?.agentCall(fact) }),
          log,
        }).catch((error: unknown) => {
          realFailure = `Tokama could not start running items: ${String(error)}`.slice(0, 1000);
          log(realFailure);
          diagnostics?.store.error("engine", "startup", error);
          return undefined;
        });
  // Before any command waits on the engine, so a stop that waits for idle always sees the helper runs.
  void realEngine.then((created) => {
    helperRuns = created?.helpers;
    trialRuns = created?.trials;
  });
  const clock = options.clock ?? systemClock;
  const usageChanged = () => broadcast({ type: "usage_changed" });
  // Stops a usage request in flight when the engine shuts down.
  const usageAbort = new AbortController();
  const index = storage?.index;
  const tokamaHome = options.home;
  const reader = logReader();
  const claudeLogs =
    index !== undefined && tokamaHome !== undefined && options.claudeLogs !== undefined && reader !== undefined
      ? new ClaudeLogs({
          index,
          reader,
          root: options.claudeLogs,
          clock,
          onChange: usageChanged,
          log,
          signal: usageAbort.signal,
        })
      : undefined;
  const usage = new UsageService(
    sample
      ? {
          rows: () => sampleUsageRows(sample.setup, store.list(), clock.now()),
          items: () => sampleUsageItems(sample.setup, store.list(), clock.now()),
          sources: samplePlanSources(clock.now),
          otherClis: sampleOtherPlans,
          helperCalls: () => sampleHelperCalls(clock.now()),
          // The window that closed when this one began; the sample keeps nothing, so a new one is never kept.
          history: { get: () => sampleHistory(sampleUsageRows(sample.setup, store.list(), clock.now()).map((row) => row.call), clock.now()), save: () => {} },
          logs: {
            cliId: "claude-code",
            refresh: () => {},
            complete: () => true,
            totals: (from, to) => sampleLogTotals(sampleUsageRows(sample.setup, store.list(), clock.now()).map((row) => row.call), from, to),
            coveredFrom: () => 0,
          },
          clock,
          onChange: usageChanged,
        }
      : {
          rows: (since) => (storage === undefined ? [] : usageRowsOf(storage.items.list(), since)),
          items: (since) => (storage === undefined ? [] : usageItemsOf(storage.items.list(), since)),
          helperCalls: (since) => helperRuns?.calls(since) ?? [],
          ...(index !== undefined && {
            samples: { get: (cliId) => index.planSample(cliId), save: (cliId, reading) => index.savePlanSample(cliId, reading) },
            history: { get: (cliId) => index.planHistory(cliId), save: (cliId, windows) => index.savePlanHistory(cliId, windows) },
          }),
          sources: options.planSources ?? planSources(aiCliAdapters, usageAbort.signal),
          ...(claudeLogs !== undefined && { logs: claudeLogs }),
          clock,
          onChange: usageChanged,
          log,
        },
  );
  // Reads the machine only while a client asks. Sample mode serves sample readings instead.
  const machineSource = options.machineSource ?? createMachineSource(runner);
  const items = storage?.items;
  const machine =
    sample !== undefined || machineSource === undefined
      ? undefined
      : createMonitor({ source: machineSource, groups: () => (items === undefined ? [] : runningGroups(items)), clock, log });
  const helloTimeoutMs = options.helloTimeoutMs ?? 5_000;
  const shutdownTimeoutMs = options.shutdownTimeoutMs ?? 5_000;
  const connections = new Set<Socket>();
  const ready = new Set<Socket>();
  const inFlight = new Set<Promise<void>>();
  const approverId = options.approver === undefined ? undefined : approverKeyId(options.approver);
  // Per connection: the nonce an approved command must be signed for, and the request ids it already used.
  const approvals = new WeakMap<Socket, { readonly nonce: string; readonly used: Set<string> }>();
  let seq = 0;
  let shuttingDown = false;
  let onAllClosed: (() => void) | undefined;

  const write = (socket: Socket, line: string) => {
    if (socket.destroyed || socket.writableEnded) return;
    socket.write(line);
    if (socket.writableLength > MAX_QUEUED_BYTES) {
      log("disconnecting a client that stopped reading");
      socket.destroy();
    }
  };

  /** Sends a connection-level error, then closes the connection. */
  const fail = (socket: Socket, code: ConnectionErrorCode, message: string, extra: { runningItems?: number; engineVersion?: string } = {}) => {
    ready.delete(socket);
    const line = encodeLine({ kind: "connection_error", apiVersion: API_VERSION, code, message, ...extra });
    if (line.ok) write(socket, line.value);
    socket.end();
    // Do not wait on a peer that keeps the connection open.
    setTimeout(() => socket.destroy(), 1_000).unref();
  };

  const reply = (socket: Socket, requestId: string, result: ReplyResult) => {
    const line = encodeLine({ apiVersion: API_VERSION, kind: "reply", requestId, result });
    if (line.ok) return write(socket, line.value);
    const tooLarge = encodeLine({
      apiVersion: API_VERSION,
      kind: "reply",
      requestId,
      result: { ok: false, error: { code: "reply_too_large", message: `the reply is larger than ${MAX_MESSAGE_BYTES} bytes` } },
    });
    if (tooLarge.ok) write(socket, tooLarge.value);
  };

  // repos.yaml changes one at a time, so two adds cannot both read the file before either writes.
  let git: Git | undefined;
  let repoChanges: Promise<unknown> = Promise.resolve();
  // In sample mode the sample repos keep their ids: a repos.yaml repo can't take one.
  const sampleRepoIds = sample?.setup.repos.map((repo) => repo.id) ?? [];
  const repoOptions = (tokamaHome: string) => ({ tokamaHome, git: (git ??= createGit({ runner: createProcessRunner() })), reservedIds: sampleRepoIds });
  // The AI CLIs that read a repo's own MCP servers. Sample mode starts no real AI CLI, so it asks none unless a test gives its own.
  const repoMcpReader = {
    adapters: options.repoMcpAdapters ?? (options.sample ? [] : aiCliAdapters),
    runner,
    env: (adapter: { readonly id: AiCliId }) => resolveExtraEnv(cliSettings.extraEnv(adapter.id), options.agentEnvSource ?? process.env, homedir()).env,
    ...(options.home !== undefined && { runDir: join(options.home, "run") }),
  };
  const mcpSignal = () => AbortSignal.any([usageAbort.signal, AbortSignal.timeout(30_000)]);

  // The OS secret store for connection credentials. Fake engine mode keeps secrets in memory: it never touches the real Keychain or keyring.
  const connectionStore = new ConnectionsEngine({
    home: options.home,
    secrets: options.secrets ?? (options.sample ? createMemorySecretStore() : createSecretStore({ runner })),
    runner,
    sample: options.sample === true,
    workflows: async () => (await (await realEngine)?.setup() ?? (await setup())).workflows,
    changed: async () => {
      await Promise.all([(await realEngine)?.refresh(), diagnostics?.refreshRepos()]);
      broadcast({ type: "setup_changed" });
    },
    ...(options.connectionsConnector === undefined ? {} : { connect: options.connectionsConnector }),
    log,
  });

  const isRepoCommand = (command: Command): command is Extract<Command, { type: "add_repo" | "init_repo" | "first_commit" | "update_repo" | "remove_repo" }> =>
    command.type === "add_repo" || command.type === "init_repo" || command.type === "first_commit" || command.type === "update_repo" || command.type === "remove_repo";

  type AgentCommand = Extract<Command, { type: "set_agent_tool" | "set_agent_limits" | "reset_agent" }>;
  const isAgentCommand = (command: Command): command is AgentCommand => command.type === "set_agent_tool" || command.type === "set_agent_limits" || command.type === "reset_agent";

  const repoCommand = async (command: Extract<Command, { type: "add_repo" | "init_repo" | "first_commit" | "update_repo" | "remove_repo" }>): Promise<ReplyResult> => {
    const home = options.home;
    if (home === undefined) return { ok: false, error: { code: "not_implemented" satisfies CommandErrorCode, message: "this engine has no Tokama home folder for repos.yaml" } };
    if ((command.type === "update_repo" || command.type === "remove_repo") && sampleRepoIds.includes(command.repoId)) {
      const verb = command.type === "remove_repo" ? "removed" : "edited";
      return { ok: false, error: { code: "not_found" satisfies CommandErrorCode, message: `${command.repoId} is a sample repo; it isn't in repos.yaml, so it can't be ${verb}.` } };
    }
    if (command.type === "init_repo" || command.type === "first_commit") {
      // The folder changes, not repos.yaml; it still waits its turn behind the other repo changes.
      const folderChange = repoChanges.then((): Promise<Result<unknown, RepoEditError>> =>
        command.type === "init_repo"
          ? initRepo(repoOptions(home), { path: command.path, ...(command.baseBranch === undefined ? {} : { baseBranch: command.baseBranch }) })
          : makeFirstCommit(repoOptions(home), { path: command.path }),
      );
      repoChanges = folderChange.catch(() => undefined);
      const done = await folderChange;
      if (!done.ok) return { ok: false, error: done.error };
      log(command.type === "init_repo" ? "set up git in a folder" : "made a first commit in a folder");
      return { ok: true, data: done.value };
    }
    const change = repoChanges.then(async () => {
      if (command.type === "add_repo") {
        // Switching the repo's servers on approves the definitions the repo has now, read here and never taken from the client.
        const mcp = command.startMcpServers === true ? { start: true, approved: (await readRepoMcp(repoMcpReader, command.path, mcpSignal())).servers } : undefined;
        return addRepo(repoOptions(home), {
          path: command.path,
          ...(command.id === undefined ? {} : { id: command.id }),
          ...(command.baseBranch === undefined ? {} : { baseBranch: command.baseBranch }),
          ...(command.checks === undefined ? {} : { checks: command.checks }),
          ...(command.setup === undefined ? {} : { setup: command.setup }),
          ...(mcp === undefined ? {} : { mcp }),
        });
      }
      if (command.type === "remove_repo") {
        // An item still working or waiting needs its repo; a finished one can be discarded after.
        const unfinished = (await realEngine)?.unfinishedItems(command.repoId) ?? 0;
        if (unfinished > 0) return err({ code: "invalid_state", message: `${unfinished === 1 ? "An item of this repo is" : `${unfinished} items of this repo are`} running or waiting for an answer. Stop ${unfinished === 1 ? "it" : "them"} or let ${unfinished === 1 ? "it" : "them"} finish, then remove the repo.` });
        return removeRepo(repoOptions(home), command.repoId);
      }
      let mcp: RepoMcpChoice | undefined;
      if (command.startMcpServers !== undefined || command.approveMcpServers !== undefined) {
        const loaded = await loadRepos({ tokamaHome: home });
        const current = loaded.ok ? loaded.value.find((repo) => repo.id === command.repoId) : undefined;
        // A repo that is gone, or a repos.yaml with problems, is refused by updateRepo in plain words.
        if (current !== undefined) {
          const next = nextRepoMcp(current.mcpServers, await readRepoMcp(repoMcpReader, current.path, mcpSignal()), { start: command.startMcpServers, approve: command.approveMcpServers });
          if (next === "not_started") return err({ code: "invalid_request", message: "Start the repo's MCP servers before you approve one of them." });
          mcp = next;
        }
      }
      return updateRepo(repoOptions(home), { repoId: command.repoId, baseBranch: command.baseBranch, checks: command.checks, ...(command.setup === undefined ? {} : { setup: command.setup }), ...(mcp === undefined ? {} : { mcp }) });
    });
    repoChanges = change.catch(() => undefined);
    const result = await change;
    if (!result.ok) return { ok: false, error: result.error };
    // Real mode reads the repos again, so the run loop sees the change at once, and diagnostics
    // clean the new repo's name and folder from then on.
    await Promise.all([(await realEngine)?.refresh(), diagnostics?.refreshRepos()]);
    broadcast({ type: "setup_changed" });
    log(`${{ add_repo: "added", update_repo: "updated", remove_repo: "removed" }[command.type]} repo ${result.value.id}`);
    if (command.type === "remove_repo") return { ok: true, data: null };
    const repo = { id: result.value.id, baseBranch: result.value.baseBranch, checks: [...result.value.checks], ...(result.value.setup === undefined ? {} : { setup: result.value.setup }) };
    const warning = "warning" in result.value && typeof result.value.warning === "string" ? result.value.warning : undefined;
    return { ok: true, data: command.type === "add_repo" ? ({ repo, ...(warning === undefined ? {} : { warning }) } satisfies AddRepoResult) : ({ repo } satisfies UpdateRepoResult) };
  };

  // Agent files change one at a time, and a change that comes while another is written is refused.
  let agentChanging = false;
  const agentCommand = async (command: AgentCommand): Promise<ReplyResult> => {
    const home = options.home;
    if (home === undefined) return { ok: false, error: { code: "not_implemented" satisfies CommandErrorCode, message: "this engine has no Tokama home folder for agents" } };
    if (agentChanging) return { ok: false, error: { code: "busy" satisfies CommandErrorCode, message: "Another change to an agent file is being written. Try again in a moment." } };
    agentChanging = true;
    try {
      const changed =
        command.type === "set_agent_tool"
          ? await setAgentTool({ tokamaHome: home, adapters: aiCliAdapters }, { agentId: command.agentId, cliId: command.cliId, model: command.model })
          : command.type === "set_agent_limits"
            ? await setAgentLimits({ tokamaHome: home }, { agentId: command.agentId, shell: command.shell, web: command.web, mcp: command.mcp })
            : await resetAgent({ tokamaHome: home }, { agentId: command.agentId });
      if (!changed.ok) return { ok: false, error: changed.error };
      // The run loop reads agents from this config for every step it starts, so the change counts from the next step on.
      await (await realEngine)?.refresh();
      broadcast({ type: "setup_changed" });
      log(`${{ set_agent_tool: "changed the tool of", set_agent_limits: "changed the shell, web or MCP servers of", reset_agent: "reset" }[command.type]} agent ${command.agentId}`);
      if (command.type === "reset_agent") return { ok: true, data: {} satisfies ResetAgentResult };
      return { ok: true, data: { source: `agents/${command.agentId}.md` } satisfies SetAgentToolResult & SetAgentLimitsResult };
    } finally {
      agentChanging = false;
    }
  };

  /** What the page lists of a CLI's extra variables: no typed value, only whether there is one and whether a value exists now. */
  const envRows = (cliId: AiCliId): AiCliEnvRow[] =>
    cliSettings.extraEnv(cliId).map((entry) => ({ name: entry.name, typed: entry.value !== undefined, set: entry.value !== undefined || (options.agentEnvSource ?? process.env)[entry.name] !== undefined }));

  const isAiCliCommand = (command: Command): command is Extract<Command, { type: "set_ai_cli_own_setup" | "set_ai_cli_env" | "set_ai_suggestions" }> =>
    command.type === "set_ai_cli_own_setup" || command.type === "set_ai_cli_env" || command.type === "set_ai_suggestions";

  // The setting is saved before the reply, and the agent runtime reads it at each call, so it counts from the next step on.
  const aiCliCommand = (command: Extract<Command, { type: "set_ai_cli_own_setup" | "set_ai_cli_env" | "set_ai_suggestions" }>): ReplyResult => {
    if (command.type === "set_ai_suggestions") {
      const savedSwitch = cliSettings.setAiSuggestions(command.on);
      if (!savedSwitch.ok) return { ok: false, error: { code: "write_failed" satisfies CommandErrorCode, message: `Tokama could not save the setting: ${savedSwitch.error}` } };
      // Every client re-reads the helpers query, so an open Add repo greys its button at once.
      broadcast({ type: "setup_changed" });
      log(`${command.on ? "turned on" : "turned off"} AI suggestions`);
      return { ok: true, data: { on: command.on } satisfies SetAiSuggestionsResult };
    }
    if (!aiCliAdapters.some((adapter) => adapter.id === command.cliId)) {
      return { ok: false, error: { code: "not_found" satisfies CommandErrorCode, message: `Tokama cannot run ${command.cliId} agents, so it has no setting for it.` } };
    }
    if (command.type === "set_ai_cli_env") {
      const current = cliSettings.extraEnv(command.cliId);
      const change = command.set;
      if (change !== undefined) {
        const refused = refusedEnvName(change.name);
        if (refused !== undefined) return { ok: false, error: { code: "invalid_request" satisfies CommandErrorCode, message: refused } };
      }
      const next =
        change === undefined
          ? current.filter((entry) => entry.name !== command.remove)
          : current.some((entry) => entry.name === change.name)
            ? current.map((entry) => (entry.name === change.name ? change : entry))
            : [...current, change];
      if (next.length > MAX_EXTRA_ENV) return { ok: false, error: { code: "invalid_request" satisfies CommandErrorCode, message: `A CLI takes at most ${MAX_EXTRA_ENV} extra environment variables.` } };
      const savedEnv = cliSettings.setExtraEnv(command.cliId, next);
      if (!savedEnv.ok) return { ok: false, error: { code: "write_failed" satisfies CommandErrorCode, message: `Tokama could not save the setting: ${savedEnv.error}` } };
      broadcast({ type: "setup_changed" });
      // The name only: a value may be a password.
      log(`${change === undefined ? `removed ${command.remove}` : `set ${change.name}`} in the extra environment variables of ${command.cliId} agents`);
      return { ok: true, data: { cliId: command.cliId, extraEnv: envRows(command.cliId) } satisfies SetAiCliEnvResult };
    }
    const saved = cliSettings.setOwnSetup(command.cliId, command.ownSetup);
    if (!saved.ok) return { ok: false, error: { code: "write_failed" satisfies CommandErrorCode, message: `Tokama could not save the setting: ${saved.error}` } };
    broadcast({ type: "setup_changed" });
    log(`${command.ownSetup ? "turned on" : "turned off"} own setup for ${command.cliId}`);
    return { ok: true, data: { cliId: command.cliId, ownSetup: command.ownSetup } satisfies SetAiCliOwnSetupResult };
  };

  const noHelpers: ReplyResult = { ok: false, error: { code: "not_implemented" satisfies CommandErrorCode, message: "helpers are not built into this engine yet" } };
  const noDiagnostics: ReplyResult = { ok: false, error: { code: "not_implemented" satisfies CommandErrorCode, message: "this engine keeps no diagnostics" } };

  /** The crash flag for the setup's health, when the engine keeps diagnostics. */
  const crashFlag = () => (diagnostics === undefined ? {} : { crashWaiting: diagnostics.store.settings().crashWaiting });

  /** The sample setup in sample mode, with the repos of repos.yaml after its own. */
  const setup = async (): Promise<SetupResult> => {
    let base: SetupResult = sample ? { ...sample.setup, repos: sample.setup.repos.map((repo) => ({ ...repo, sample: true as const })) } : {
          repos: [],
          connections: [],
          agents: [],
          workflows: [],
          health: { git: { ok: true }, clis: [], config: realFailure === undefined ? [] : [{ file: "engine", message: realFailure }], ...crashFlag() },
        };
    if (options.home === undefined) return base;
    base = { ...base, connections: [...base.connections, ...(await connectionStore.summaries())] };
    const loaded = await loadRepos({ tokamaHome: options.home });
    if (!loaded.ok) {
      log(`repos.yaml is not loaded: ${loaded.error.problems.map(formatProblem).join("; ")}`);
      return base;
    }
    const added = loaded.value.filter((repo) => !base.repos.some((known) => known.id === repo.id));
    return { ...base, repos: [...base.repos, ...added.map((repo) => ({ id: repo.id, baseBranch: repo.baseBranch, checks: [...repo.checks], ...(repo.setup === undefined ? {} : { setup: repo.setup }), path: displayPath(repo.path) }))] };
  };

  /** Every workflow file, read again on each query so the page shows the files as they are now. */
  // The sample workflows in sample mode, then each configured repo's workflows and the built-ins.
  // A loaded workflow also gets the reasons it cannot start now, as on the setup's summary.
  // `withTools`: also read the AI CLI health, which the tool of each step needs; the list of files does not.
  const workflowFiles = async (withTools = false): Promise<WorkflowFiles> => {
    const samples = sample ? await sampleWorkflowLoads() : [];
    const isSample = (workflow: WorkflowRecord) => samples.some((load) => load.ok && load.workflow === workflow);
    const sampleAccess: NonNullable<WorkflowFiles["agentAccess"]> = (workflow, agentId) => (isSample(workflow) ? sampleAgentAccess(agentId) : undefined);
    const sampleTool: NonNullable<WorkflowFiles["agentTool"]> = (workflow, agentId) => {
      const access = isSample(workflow) ? sampleAgentAccess(agentId) : undefined;
      return access?.cliId === undefined || sample === undefined ? undefined : agentTool({ name: access.name, cliId: access.cliId }, sample.setup.health.clis);
    };
    if (options.home === undefined) return { loads: samples, repoPath: () => undefined, agentAccess: sampleAccess, agentTool: sampleTool };
    const config = await loadConfig(options.home);
    const clis = withTools ? ((await (await realEngine)?.cliHealth()) ?? []) : [];
    const loads = config.workflows.map((load) => {
      if (!load.ok) return load;
      const start = startProblem(load.workflow, config.connections);
      return { ...load, warnings: [...(start === undefined ? [] : [start]), ...stepProblems(load.workflow, agentsFor(config, load.workflow)), ...stepWarnings(load.workflow, agentsFor(config, load.workflow)), ...load.warnings] };
    });
    return {
      loads: [...samples, ...loads],
      repoPath: (id) => config.repos.find((repo) => repo.id === id)?.path,
      agentAccess: (workflow, agentId) => sampleAccess(workflow, agentId) ?? agentAccessOf(agentsFor(config, workflow), agentId),
      agentTool: (workflow, agentId) => sampleTool(workflow, agentId) ?? agentToolOf(agentsFor(config, workflow), agentId, clis),
    };
  };

  const dispatch = async (message: CommandMessage | QueryMessage, approver: string | undefined): Promise<ReplyResult> => {
    if (message.kind === "command") await options.beforeCommand?.(message.command);
    const result = await answer(message, approver);
    if (result.ok && message.kind === "command") diagnostics?.countCommand(message.command, (id) => store.list().find((item) => item.id === id), result.data);
    return result;
  };

  const answer = async (message: CommandMessage | QueryMessage, approver: string | undefined): Promise<ReplyResult> => {
    // Real mode answers once its config is read and its items are projected into the store.
    const real = await realEngine;
    if (real !== undefined) {
      if (message.kind === "command") {
        const { command } = message;
        if (!isRepoCommand(command) && !isConnectionCommand(command) && !isAgentCommand(command) && !isAiCliCommand(command) && !isDiagnosticsCommand(command) && !isHelperCommand(command)) {
          const result = await real.command(command, approver);
          return result.ok ? { ok: true, data: result.value } : { ok: false, error: result.error };
        }
        if (command.type === "try_checks") {
          const folder = command.repoId !== undefined ? { repoId: command.repoId } : { path: command.path! };
          const started = await real.trials.start({ ...folder, baseBranch: command.baseBranch, checks: command.checks, setup: command.setup });
          return started.ok ? { ok: true, data: started.value satisfies TryChecksResult } : { ok: false, error: started.error };
        }
        if (command.type === "cancel_check_trial") {
          const cancelled = real.trials.cancel(command.trialId);
          return cancelled.ok ? { ok: true, data: null } : { ok: false, error: cancelled.error };
        }
        if (command.type === "run_helper") {
          const started = await real.helpers.start(command.run, command.cloud?.accepted);
          return started.ok ? { ok: true, data: started.value satisfies RunHelperResult } : { ok: false, error: started.error };
        }
        if (command.type === "cancel_helper") {
          const cancelled = real.helpers.cancel(command.runId);
          return cancelled.ok ? { ok: true, data: null } : { ok: false, error: cancelled.error };
        }
      } else if (message.query.type === "helpers") {
        return { ok: true, data: (await real.helpers.helpers()) satisfies HelpersResult };
      } else if (message.query.type === "check_trial") {
        const trial = real.trials.get(message.query.trialId);
        return trial.ok ? { ok: true, data: { trial: trial.value } satisfies CheckTrialResult } : { ok: false, error: trial.error };
      } else if (message.query.type === "helper_run") {
        const run = real.helpers.get(message.query.runId);
        return run.ok ? { ok: true, data: { run: run.value } satisfies HelperRunQueryResult } : { ok: false, error: run.error };
      } else if (message.query.type === "setup") {
        const current = await real.setup({ fresh: message.query.fresh === true });
        diagnostics?.setClis(current.health.clis);
        servedSetup = { ...current, health: { ...current.health, ...crashFlag() } };
        return { ok: true, data: servedSetup };
      } else if (message.query.type === "suggest_workflow") { return { ok: true, data: (await real.suggestWorkflow(message.query.text)) satisfies SuggestWorkflowResult };
      } else if (message.query.type === "decision_diff") {
        const diff = await real.decisionDiff(message.query.itemId, message.query.decisionId, message.query.flag);
        return diff.ok ? { ok: true, data: diff.value satisfies DecisionDiffResult } : { ok: false, error: diff.error };
      } else if (message.query.type === "item_diff") {
        const diff = await real.itemDiff(message.query.itemId, message.query.flag);
        return diff.ok ? { ok: true, data: diff.value satisfies ItemDiffResult } : { ok: false, error: diff.error };
      } else if (message.query.type === "step_output") {
        const output = await real.stepOutput(message.query.itemId, message.query.stepIndex, message.query.attempt);
        return output.ok ? { ok: true, data: output.value satisfies StepOutputResult } : { ok: false, error: output.error };
      } else if (message.query.type === "item_inputs") {
        const inputs = real.itemInputs(message.query.itemId);
        return inputs.ok ? { ok: true, data: inputs.value satisfies ItemInputsResult } : { ok: false, error: inputs.error };
      } else if (message.query.type === "attempt_checks") {
        const { itemId, stepIndex, attempt } = message.query;
        const checks = await real.attemptChecks(itemId, stepIndex, attempt);
        return checks.ok ? { ok: true, data: checks.value satisfies AttemptChecksResult } : { ok: false, error: checks.error };
      } else if (message.query.type === "attempt_log") {
        const { itemId, stepIndex, attempt } = message.query;
        const log = await real.attemptLog(itemId, stepIndex, attempt);
        return log.ok ? { ok: true, data: log.value satisfies AttemptLogResult } : { ok: false, error: log.error };
      } else if (message.query.type === "attempt_lines") {
        const { itemId, stepIndex, attempt, after, limit } = message.query;
        const found = await real.attemptLines(itemId, stepIndex, attempt, after, limit);
        return found.ok ? { ok: true, data: found.value satisfies AttemptLinesResult } : { ok: false, error: found.error };
      } else if (message.query.type === "attempt_file") {
        const { itemId, stepIndex, attempt, file } = message.query;
        const found = await real.attemptFile(itemId, stepIndex, attempt, file);
        return found.ok ? { ok: true, data: found.value satisfies AttemptFileResult } : { ok: false, error: found.error };
      } else if (message.query.type === "read_copy_path") {
        const found = await real.readCopyPath(message.query.itemId, message.query.repoId);
        return found.ok ? { ok: true, data: found.value satisfies ReadCopyPathResult } : { ok: false, error: found.error };
      } else if (message.query.type === "item_tree_path") {
        const found = await real.itemTreePath(message.query.itemId);
        return found.ok ? { ok: true, data: found.value satisfies ItemTreePathResult } : { ok: false, error: found.error };
      }
    }
    if (message.kind === "command") {
      const command = message.command;
      if (isRepoCommand(command)) return repoCommand(command);
      if (isConnectionCommand(command)) return connectionStore.command(command);
      if (isAgentCommand(command)) return agentCommand(command);
      if (isAiCliCommand(command)) return aiCliCommand(command);
      if (isDiagnosticsCommand(command)) return diagnostics?.command(command) ?? noDiagnostics;
      if (isHelperCommand(command)) {
        if (sample === undefined) return noHelpers;
        const result = sample.helpers.command(command, cliSettings.aiSuggestions());
        return result.ok ? { ok: true, data: result.value } : { ok: false, error: result.error };
      }
      if (!sample) {
        const code: CommandErrorCode = "not_implemented";
        return { ok: false, error: { code, message: `command "${message.command.type}" is not implemented yet` } };
      }
      const result = sample.command(command);
      return result.ok ? { ok: true, data: result.value } : { ok: false, error: result.error };
    }
    const query = message.query;
    switch (query.type) {
      case "setup":
        servedSetup = await setup();
        return { ok: true, data: servedSetup };
      case "board": {
        // Finished items come as counts here and a page at a time from item_list.
        const today = new Date(clock.now());
        const firstDay = localDate(new Date(today.getFullYear(), today.getMonth(), today.getDate() - (BOARD_COUNT_DAYS - 1)).getTime());
        const all = store.list();
        const items = all.filter((item) => groupOf(item.state) === "needs" || groupOf(item.state) === "running");
        // The counts take what the open items leave of the message, up to their own budget.
        const left = MAX_MESSAGE_BYTES - REPLY_MARGIN_BYTES - Buffer.byteLength(JSON.stringify(items));
        const budget = { rows: COUNTS_BUDGET.rows, bytes: Math.max(0, Math.min(COUNTS_BUDGET.bytes, left)) };
        return { ok: true, data: { items, counts: boardCounts(all, firstDay, budget) } satisfies BoardResult };
      }
      case "item_list": {
        const names = query.q === undefined || query.q.trim() === "" ? undefined : nameHits(servedSetup ?? (real === undefined ? await setup() : await real.setup()), query.q);
        const page = listPage(store.list(), query, names);
        // A page ends early at half the message limit; its cursor then goes on from its last row.
        const items: ItemRecord[] = [];
        let bytes = 0;
        let cut = false;
        for (const id of page.ids) {
          const item = store.get(id);
          if (item === undefined) continue;
          bytes += Buffer.byteLength(JSON.stringify(item));
          if (items.length > 0 && bytes > LIST_REPLY_BUDGET) {
            cut = true;
            break;
          }
          items.push(item);
        }
        const last = items.at(-1);
        const nextCursor = cut && last !== undefined ? `${listTime(last)}:${last.id}` : page.nextCursor;
        const shownDays = new Set(items.map(listDay));
        const days = page.days.filter((day) => shownDays.has(day.day));
        return { ok: true, data: { items, nextCursor, total: page.total, days } satisfies ItemListResult };
      }
      case "item": {
        const item = store.get(query.itemId);
        if (!item) return { ok: false, error: { code: "not_found", message: `no item ${query.itemId}` } };
        // What the item used is an extra: if it cannot be told, the item still opens.
        const itemUsage = await usage.itemUsage(query.itemId).catch(() => undefined);
        return { ok: true, data: { item, ...(itemUsage !== undefined && { usage: itemUsage }) } satisfies ItemResult };
      }
      case "activity":
        if (store.get(query.itemId) === undefined) return { ok: false, error: { code: "not_found", message: `no item ${query.itemId}` } };
        return { ok: true, data: { activity: activity.get(query.itemId) } satisfies ActivityResult };
      case "decision_diff": {
        const diff = sample?.decisionDiff(query.itemId, query.decisionId, query.flag);
        if (diff === undefined) return { ok: false, error: { code: "not_implemented", message: "this engine serves no items" } };
        return diff.ok ? { ok: true, data: diff.value satisfies DecisionDiffResult } : { ok: false, error: diff.error };
      }
      case "item_diff": {
        const diff = sample?.itemDiff(query.itemId, query.flag);
        if (diff === undefined) return { ok: false, error: { code: "not_implemented", message: "this engine serves no items" } };
        return diff.ok ? { ok: true, data: diff.value satisfies ItemDiffResult } : { ok: false, error: diff.error };
      }
      case "step_output": {
        const output = sample?.stepOutput(query.itemId, query.stepIndex, query.attempt);
        if (output === undefined) return { ok: false, error: { code: "not_implemented", message: "this engine serves no items" } };
        return output.ok ? { ok: true, data: output.value satisfies StepOutputResult } : { ok: false, error: output.error };
      }
      case "item_inputs": {
        const inputs = sample?.itemInputs(query.itemId);
        if (inputs === undefined) return { ok: false, error: { code: "not_implemented", message: "this engine serves no items" } };
        return inputs.ok ? { ok: true, data: inputs.value satisfies ItemInputsResult } : { ok: false, error: inputs.error };
      }
      case "attempt_checks": {
        const checks = sample?.attemptChecks(query.itemId, query.stepIndex, query.attempt);
        if (checks === undefined) return { ok: false, error: { code: "not_implemented", message: "this engine serves no items" } };
        return checks.ok ? { ok: true, data: checks.value satisfies AttemptChecksResult } : { ok: false, error: checks.error };
      }
      case "attempt_log": {
        const log = sample?.attemptLog(query.itemId, query.stepIndex, query.attempt);
        if (log === undefined) return { ok: false, error: { code: "not_implemented", message: "this engine serves no items" } };
        return log.ok ? { ok: true, data: log.value satisfies AttemptLogResult } : { ok: false, error: log.error };
      }
      case "attempt_lines": {
        const found = sample?.attemptLines(query.itemId, query.stepIndex, query.attempt, query.after, query.limit);
        if (found === undefined) return { ok: false, error: { code: "not_implemented", message: "this engine serves no items" } };
        return found.ok ? { ok: true, data: found.value satisfies AttemptLinesResult } : { ok: false, error: found.error };
      }
      case "attempt_file":
        return { ok: false, error: { code: "not_found", message: sample === undefined ? "this engine serves no items" : "The sample items have no saved files to open." } };
      case "read_copy_path":
        return { ok: false, error: { code: "not_found", message: sample === undefined ? "this engine serves no items" : "The sample items have no folders to open." } };
      case "item_tree_path":
        return { ok: false, error: { code: "not_found", message: sample === undefined ? "this engine serves no items" : "The sample items have no files on this computer to open." } };
      case "suggest_workflow":
        return { ok: true, data: { workflowId: sample?.suggestWorkflow(query.text) ?? null } satisfies SuggestWorkflowResult };
      case "suggest_repo": {
        if (options.home === undefined) return { ok: false, error: { code: "not_implemented", message: "this engine has no Tokama home folder for repos.yaml" } };
        const suggested = await suggestRepo(repoOptions(options.home), query.path);
        if (!suggested.ok) return { ok: false, error: suggested.error };
        const { path, displayPath, gitRepo, hasCommits, branch, id, checks, checksFrom, setup, setupFrom, defaultBranch, branches, moreBranches, fallbackCheck, fallbackFromPackage, firstCommit, problem, warning } = suggested.value;
        // Nothing is approved before the repo is added: the servers are listed, with the switch off.
        const mcpServers = repoMcpAnswer(gitRepo && hasCommits ? await readRepoMcp(repoMcpReader, path, mcpSignal()) : NO_REPO_MCP, undefined);
        return { ok: true, data: { mcpServers, path, displayPath, gitRepo, hasCommits, branch: branch ?? null, id: id ?? null, checks: [...checks], checksFrom: [...checksFrom], setup: setup ?? null, setupFrom: setupFrom ?? null, defaultBranch: defaultBranch ?? null, branches: branches.map((entry) => ({ ...entry })), moreBranches, fallbackCheck: fallbackCheck ?? null, fallbackFromPackage, firstCommit: firstCommit === undefined ? null : { files: firstCommit.files, bytes: firstCommit.bytes, sample: firstCommit.sample.map((file) => ({ ...file })), more: [...firstCommit.more], addsGitignore: firstCommit.addsGitignore, leftOut: firstCommit.leftOut.map((entry) => ({ ...entry })), refusal: firstCommit.refusal ?? null }, problem: problem ?? null, ...(warning === undefined ? {} : { warning }) } satisfies SuggestRepoResult };
      }
      case "repo_branches": {
        // A sample repo has no folder: its base branch is the only choice.
        const sampleRepo = sample?.setup.repos.find((repo) => repo.id === query.repoId);
        if (sampleRepo !== undefined) {
          return { ok: true, data: { defaultBranch: sampleRepo.baseBranch, branches: [{ name: sampleRepo.baseBranch, group: "default" }], moreBranches: 0 } satisfies RepoBranchesResult };
        }
        if (options.home === undefined) return { ok: false, error: { code: "not_implemented", message: "this engine has no Tokama home folder for repos.yaml" } };
        const found = await repoBranches(repoOptions(options.home), query.repoId);
        if (!found.ok) return { ok: false, error: found.error };
        const { defaultBranch, branches, more } = found.value;
        return { ok: true, data: { defaultBranch: defaultBranch ?? null, branches: branches.map((entry) => ({ ...entry })), moreBranches: more } satisfies RepoBranchesResult };
      }
      case "repo_mcp_servers": {
        // A sample repo has no folder: the sample says which servers it defines, and the switch is always Off.
        if (sample?.setup.repos.some((repo) => repo.id === query.repoId) === true) return { ok: true, data: repoMcpAnswer(sampleRepoMcp(query.repoId), undefined) satisfies RepoMcpServersResult };
        if (options.home === undefined) return { ok: false, error: { code: "not_implemented", message: "this engine has no Tokama home folder for repos.yaml" } };
        const loaded = await loadRepos({ tokamaHome: options.home });
        if (!loaded.ok) return { ok: false, error: { code: "invalid_config", message: `repos.yaml has problems; fix them first. ${loaded.error.problems.map(formatProblem).join("; ")}` } };
        const repo = loaded.value.find((entry) => entry.id === query.repoId);
        if (repo === undefined) return { ok: false, error: { code: "not_found", message: `No repo has the id '${query.repoId}'.` } };
        return { ok: true, data: repoMcpAnswer(await readRepoMcp(repoMcpReader, repo.path, mcpSignal()), repo.mcpServers) satisfies RepoMcpServersResult };
      }
      case "connections":
        return connectionStore.list();
      case "agents_list":
        if (options.home === undefined) return { ok: false, error: { code: "not_implemented", message: "this engine has no Tokama home folder for agents" } };
        return { ok: true, data: (await listAgents(options.home)) satisfies AgentsListResult };
      case "ai_clis": {
        // The same checks and agents as the setup, so the page and the rest of the app agree.
        const current = real === undefined ? await setup() : await real.setup({ fresh: query.fresh === true });
        return { ok: true, data: (await aiClis({ clis: current.health.clis, agents: current.agents, env: process.env, models: sample !== undefined && real === undefined ? sampleModels : models, ownSetup: (cliId) => cliSettings.ownSetup(cliId), extraEnv: envRows, calls: () => (storage === undefined ? [] : storage.items.list().flatMap((item) => item.calls ?? [])) })) satisfies AiClisResult };
      }
      case "workflows":
        return { ok: true, data: { workflows: workflowEntries(await workflowFiles()) } satisfies WorkflowsResult };
      case "workflow_detail": {
        const detail = workflowDetail(await workflowFiles(true), { origin: query.origin, file: query.file });
        if (detail === undefined) return { ok: false, error: { code: "not_found", message: `no workflow file ${query.file} in ${query.origin}` } };
        return { ok: true, data: detail satisfies WorkflowDetailResult };
      }
      case "usage":
        return { ok: true, data: (await usage.report(query.window)) satisfies UsageResult };
      case "diagnostics_list":
      case "diagnostics_settings":
        return diagnostics?.query(query) ?? noDiagnostics;
      case "helpers":
        return sample === undefined ? noHelpers : { ok: true, data: sample.helpers.helpers(cliSettings.aiSuggestions()) satisfies HelpersResult };
      case "helper_run": {
        if (sample === undefined) return noHelpers;
        const run = sample.helpers.helperRun(query.runId);
        return run.ok ? { ok: true, data: { run: run.value } satisfies HelperRunQueryResult } : { ok: false, error: run.error };
      }
      case "check_trial": {
        if (sample === undefined) return noHelpers;
        const trial = sample.helpers.checkTrial(query.trialId);
        return trial.ok ? { ok: true, data: { trial: trial.value } satisfies CheckTrialResult } : { ok: false, error: trial.error };
      }
      case "machine": {
        if (sample !== undefined) return { ok: true, data: sampleMachineReport(store.list(), clock.now()) satisfies MachineResult };
        if (machine === undefined) return { ok: false, error: { code: "not_implemented", message: "this engine cannot read the machine on this operating system" } };
        const report = await machine.report();
        return report.ok ? { ok: true, data: report.value satisfies MachineResult } : { ok: false, error: { code: "unavailable", message: report.error.slice(0, 1000) } };
      }
    }
  };

  // Items a restart would pause: those running a step, and done items running a Finish action.
  // A store that cannot list leaves the count out, so the handshake still goes through.
  const runningItems = (): { runningItems?: number } => {
    try {
      return { runningItems: store.list().filter((item) => item.state === "running" || item.finish?.running !== undefined).length };
    } catch {
      return {};
    }
  };

  // What a stop that waits for idle must not interrupt: the items counted above, and queued ones,
  // which the run loop starts while the engine drains. undefined: the store could not list.
  // A command still being handled may be about to start an item, so it counts too.
  let commandsInFlight = 0;
  const busyItems = (): number | undefined => {
    try {
      return commandsInFlight + (helperRuns?.running() ?? 0) + (trialRuns?.running() ?? 0) + store.list().filter((item) => item.state === "running" || item.state === "queued" || item.finish?.running !== undefined).length;
    } catch {
      return undefined;
    }
  };

  const handleHello = (socket: Socket, line: string): boolean => {
    const opening = parseJsonLine(line);
    const hello = parseOpeningMessage(opening.ok ? opening.value : undefined);
    if (!hello.ok) {
      fail(socket, "bad_message", "the first message must be a hello");
      return false;
    }
    if (!sameToken(token, hello.value.token)) {
      fail(socket, "unauthorized", "wrong engine token");
      return false;
    }
    // A shutdown request is accepted from any version: a newer app replaces this engine with it.
    if (hello.value.kind === "shutdown") {
      // The count and the start of the drain happen in the same tick, so no item can start in between.
      const busy = hello.value.ifIdle === true ? busyItems() : 0;
      if (busy === undefined || busy > 0) {
        log(`a client with API version ${hello.value.apiVersion} asked the engine to stop when idle; ${busy === undefined ? "it could not count its items" : `${busy} still run`}, so it keeps running`);
        const refused = encodeLine({ kind: "shutdown_refused", apiVersion: API_VERSION, engineId, pid: process.pid, ...(busy !== undefined && { runningItems: busy }) });
        if (refused.ok) write(socket, refused.value);
        socket.end();
        return false;
      }
      log(`a client with API version ${hello.value.apiVersion} asked the engine to stop`);
      const accepted = encodeLine({ kind: "shutdown_accepted", apiVersion: API_VERSION, engineId, pid: process.pid });
      if (accepted.ok) write(socket, accepted.value);
      socket.end();
      void shutdown();
      return false;
    }
    if (hello.value.apiVersion !== API_VERSION) {
      fail(socket, "unsupported_version", `engine speaks API version ${API_VERSION}, client sent ${hello.value.apiVersion}`, { ...runningItems(), engineVersion: version });
      return false;
    }
    const nonce = randomBytes(16).toString("base64url");
    approvals.set(socket, { nonce, used: new Set() });
    const welcome = encodeLine({ kind: "welcome", apiVersion: API_VERSION, engineId, engineVersion: version, startedAt, pid: process.pid, nonce, ...(approverId !== undefined && { approver: approverId }), ...runningItems() });
    if (welcome.ok) write(socket, welcome.value);
    ready.add(socket);
    return true;
  };

  /**
   * What a client may have run: a query, a command the token alone opens, or an approved command
   * whose signature, engine, connection and request id all check out (with the id of the key that
   * signed it). Anything else is the reply that refuses it.
   */
  const checkApproval = (socket: Socket, message: ClientMessage): Result<{ request: CommandMessage | QueryMessage; approver?: string }, { code: CommandErrorCode; message: string }> => {
    if (message.kind === "query") return ok({ request: message });
    if (message.kind === "command") {
      if (!needsApproval(message.command)) return ok({ request: message });
      return err({ code: "approval_required", message: options.approver === undefined ? "This engine has no approver key, so it cannot approve or finish anything." : "This command needs the Tokama app's approval." });
    }
    if (options.approver === undefined || approverId === undefined) return err({ code: "approval_required", message: "This engine has no approver key, so it cannot approve or finish anything." });
    const invalid = (why: string) => {
      log(`refused an approved command: ${why}`);
      return err({ code: "approval_invalid" as const, message: `The approval is not valid: ${why}.` });
    };
    const session = approvals.get(socket);
    if (session === undefined || !verifyApproval(options.approver, message.signed, message.signature)) return invalid("the signature does not match");
    const signedJson = parseJsonLine(message.signed);
    const payload = parseApprovalPayload(signedJson.ok ? signedJson.value : undefined);
    if (!payload.ok) return invalid("the signed text is not a command");
    const { engineId: signedEngine, nonce, requestId, command } = payload.value;
    if (signedEngine !== engineId) return invalid("it was signed for another engine");
    if (nonce !== session.nonce) return invalid("it was signed for another connection");
    if (requestId !== message.requestId) return invalid("the request id differs");
    if (session.used.has(requestId)) return invalid("the request id was used before");
    session.used.add(requestId);
    return ok({ request: { apiVersion: API_VERSION, kind: "command", requestId, command }, approver: approverId });
  };

  const handleMessage = (socket: Socket, line: string) => {
    const parsedLine = parseJsonLine(line);
    const json = parsedLine.ok ? parsedLine.value : undefined;
    const parsed = parseClientMessage(json);
    if (!parsed.ok) {
      const requestId = requestIdOf(json);
      const message = describe(parsed.error);
      if (requestId === undefined) return fail(socket, "bad_message", message);
      return reply(socket, requestId, { ok: false, error: { code: "invalid_message", message } });
    }
    // Once the engine drains, no command may start work that the stop would then cut off.
    if (shuttingDown && parsed.value.kind !== "query") {
      return reply(socket, parsed.value.requestId, { ok: false, error: { code: "invalid_state" satisfies CommandErrorCode, message: "The engine is shutting down." } });
    }
    const checked = checkApproval(socket, parsed.value);
    if (!checked.ok) return reply(socket, parsed.value.requestId, { ok: false, error: checked.error });
    const { request, approver } = checked.value;
    const work = dispatch(request, approver)
      .catch((error: unknown): ReplyResult => {
        log(`request failed: ${String(error)}`);
        diagnostics?.store.error("engine", "request", error);
        return { ok: false, error: { code: "internal", message: "the engine failed to handle the request" } };
      })
      .then((result) => reply(socket, request.requestId, result));
    inFlight.add(work);
    if (request.kind === "command") {
      commandsInFlight++;
      void work.finally(() => commandsInFlight--);
    }
    void work.finally(() => inFlight.delete(work));
  };

  // Connections that come while the engine drains: a token-checked shutdown request is answered
  // (with the engine's id and pid, which is how a client proves who it is about to signal); any
  // other first line, or none in time, closes the connection.
  const stopping = new Set<Socket>();
  const acceptWhileStopping = (socket: Socket) => {
    stopping.add(socket);
    const decoder = new LineDecoder();
    const timer = setTimeout(() => socket.destroy(), helloTimeoutMs);
    timer.unref();
    socket.on("error", () => {});
    socket.on("close", () => {
      clearTimeout(timer);
      stopping.delete(socket);
    });
    socket.on("data", (chunk: Buffer) => {
      if (!stopping.has(socket)) return;
      const lines = decoder.push(chunk);
      const line = lines.ok ? lines.value[0] : undefined;
      if (line === undefined) {
        if (!lines.ok) socket.destroy();
        return;
      }
      clearTimeout(timer);
      stopping.delete(socket);
      const opening = parseJsonLine(line);
      const request = parseOpeningMessage(opening.ok ? opening.value : undefined);
      if (!request.ok || request.value.kind !== "shutdown" || !sameToken(token, request.value.token)) return socket.destroy();
      const accepted = encodeLine({ kind: "shutdown_accepted", apiVersion: API_VERSION, engineId, pid: process.pid });
      if (accepted.ok) write(socket, accepted.value);
      socket.end();
      setTimeout(() => socket.destroy(), 1_000).unref();
    });
    socket.resume();
  };

  const acceptConnection = (socket: Socket) => {
    if (shuttingDown) return acceptWhileStopping(socket);
    connections.add(socket);
    const decoder = new LineDecoder();
    let welcomed = false;
    const helloTimer = setTimeout(() => fail(socket, "hello_timeout", `no hello within ${helloTimeoutMs} ms`), helloTimeoutMs);
    helloTimer.unref();
    socket.on("data", (chunk: Buffer) => {
      if (socket.writableEnded) return;
      const lines = decoder.push(chunk);
      if (!lines.ok) return fail(socket, "message_too_large", `messages are limited to ${MAX_MESSAGE_BYTES} bytes`);
      for (const line of lines.value) {
        if (socket.writableEnded) return;
        if (welcomed) {
          handleMessage(socket, line);
          continue;
        }
        clearTimeout(helloTimer);
        welcomed = handleHello(socket, line);
      }
    });
    // A close event always follows an error; nothing else to do here.
    socket.on("error", () => {});
    socket.on("close", () => {
      clearTimeout(helloTimer);
      connections.delete(socket);
      ready.delete(socket);
      if (connections.size === 0) onAllClosed?.();
    });
    // The server pauses a new connection; it is read from here on.
    socket.resume();
  };
  // The connections that came before the engine was ready get their turn now, in order.
  accept = acceptConnection;
  for (const socket of early) acceptConnection(socket);
  early.clear();

  // Events go out only when something changes; there is no heartbeat.
  function broadcast(event: EngineEvent): void {
    const line = encodeLine({ apiVersion: API_VERSION, kind: "event", seq: seq++, event });
    if (!line.ok) return log(`dropped an event larger than ${MAX_MESSAGE_BYTES} bytes`);
    for (const socket of ready) write(socket, line.value);
  }
  const unsubscribe = store.subscribe((item) => broadcast({ type: "item_updated", item }));
  usageRecorded = usageChanged;
  pushActivity = (latest) => broadcast({ type: "item_activity", activity: latest });
  pushLines = (notice) => broadcast({ type: "attempt_lines", ...notice });
  diagnosticsChanged = () => broadcast({ type: "setup_changed" });
  entriesChanged = () => broadcast({ type: "diagnostics_changed" });
  helperEvent = broadcast;

  const stopTicking = sample?.startTicking(options.sampleTickMs);

  let resolveClosed = () => {};
  const closed = new Promise<void>((resolve) => (resolveClosed = resolve));

  let stopSelfCheck = () => {};
  const shutdown = async () => {
    if (shuttingDown) return closed;
    shuttingDown = true;
    stopSelfCheck();
    stopTicking?.();
    pushActivity = () => {};
    pushLines = () => {};
    activity.close();
    lines.close();
    unsubscribe();
    usageRecorded = () => {};
    diagnosticsChanged = () => {};
    entriesChanged = () => {};
    usageAbort.abort();
    // Recovery would start the next leftover tree's grace period, or begin an item, while the drain below runs.
    (await realEngine)?.stopStarting();
    await withDeadline(clock, Promise.allSettled([...inFlight, usage.settled(), machine?.close(), claudeLogs?.settled()]), shutdownTimeoutMs);
    const allClosed = new Promise<void>((resolve) => {
      onAllClosed = resolve;
      if (connections.size === 0) resolve();
    });
    for (const socket of connections) socket.end();
    await withDeadline(clock, allClosed, shutdownTimeoutMs);
    for (const socket of connections) socket.destroy();
    // The run loop writes to the item logs; it must be done before another engine may open them.
    await (await realEngine)?.close().catch((error: unknown) => {
      log(`closing the run loop failed: ${String(error)}`);
      diagnostics?.store.error("engine", "shutdown", error);
    });
    // The socket answers until the lock is gone, so a starter never finds a lock whose engine is dead.
    releaseStorage();
    releaseLock(lockPath, lockContent);
    for (const socket of stopping) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    unlinkIfPresent(socketPath);
    unlinkIfPresent(tokenPath);
    log("stopped");
    resolveClosed();
    return closed;
  };

  if (options.signal?.aborted) void shutdown();
  else options.signal?.addEventListener("abort", () => void shutdown(), { once: true });
  if (options.selfCheck !== undefined && !shuttingDown) {
    stopSelfCheck = watchPaths({
      ...options.selfCheck,
      clock,
      onGone: (path) => {
        log(`stopping: ${path} is gone`);
        void shutdown();
      },
    });
  }

  // Recovery can take seconds (a grace period per leftover tree). It runs once the socket answers,
  // so an engine starting meanwhile sees this one as live rather than its lock as stale.
  const real = await realEngine;
  // The AI CLIs entries name, once the startup checks are done; the setup query keeps them current.
  if (real !== undefined && diagnostics !== undefined) {
    const known = diagnostics;
    void real.setup().then((current) => known.setClis(current.health.clis), () => undefined);
    known.beginSession({ health: async () => (await real.setup()).health });
  }
  if (real !== undefined && !shuttingDown) {
    const recoveryFailed = (error: unknown) => {
      log(`restart recovery failed: ${String(error)}`);
      diagnostics?.store.error("engine", "recovery", error);
      return [];
    };
    for (const recovered of await real.ready.catch(recoveryFailed)) {
      const kills = recovered.kills.map(({ pid, outcome }) => `${pid} ${outcome.kind}${"reason" in outcome ? ` (${outcome.reason})` : ""}${"message" in outcome ? ` (${outcome.message})` : ""}`);
      log(`item ${recovered.itemId}: step ${recovered.stepId} was running; asking retry or stop${kills.length > 0 ? `; processes: ${kills.join(", ")}` : ""}${recovered.error ? `; not recorded: ${recovered.error.message}` : ""}`);
    }
  }
  if (shuttingDown) {
    await closed;
    return err({ code: "stopped", message: "the engine was stopped while it started" });
  }

  // Sockets that engines left behind when they died (kill -9, power loss) are cleaned up here.
  await sweepDeadSockets(endpoint.value.dir, socketPath, log);
  log(`listening on ${socketPath} (engine ${engineId}${sample ? ", sample data" : ""})`);
  return ok({ engineId, endpoint: { ...endpoint.value, socketPath, tokenPath, lockPath }, store, ...(storage && { items: storage.items }), closed, close: shutdown });
}

interface Storage {
  readonly items: ItemStore;
  /** The usage database: plan samples and Claude Code's usage. The recorded calls are in `items`. */
  readonly index: ItemIndex;
  close(): void;
}

/** Loads the item logs and opens the usage database. Tells `onUsage` when an item records a new call. */
async function openStorage(home: string, clock: Clock, log: (message: string) => void, onUsage: () => void, diagnostics?: EngineDiagnostics): Promise<Result<Storage, StartError>> {
  try {
    const hostId = loadHostId(home, clock);
    if (!hostId.ok) return err({ code: "start_failed", message: hostId.error });
    const { store: items, problems } = ItemStore.open({ home, hostId: hostId.value, clock });
    for (const problem of problems) {
      log(`item ${problem.itemId} is not loaded: ${problem.message}`);
      diagnostics?.store.warning("engine", "item_not_loaded");
    }
    const index = openIndex(join(home, "tokama.db"), clock, log, () => diagnostics?.store.warning("engine", "index_rebuilt"));
    // Calls recorded per item, counted at open so that loading tells nobody.
    const calls = new Map<ItemId, number>(items.list().map((item) => [item.id, item.calls?.length ?? 0]));
    const unsubscribe = items.subscribe((item) => {
      const now = item.calls?.length ?? 0;
      const before = calls.get(item.id) ?? 0;
      calls.set(item.id, now);
      if (now > before) onUsage();
    });
    return ok({
      items,
      index,
      close: () => {
        unsubscribe();
        index.close();
      },
    });
  } catch (error) {
    return err({ code: "start_failed", message: `cannot open item storage in ${home}: ${String(error)}` });
  }
}

/**
 * Opens the usage database. One that cannot be opened is moved aside with its -wal and -shm
 * files and made anew: plan samples are read from the CLI again, Claude Code's usage from its logs.
 */
function openIndex(file: string, clock: Clock, log: (message: string) => void, onRebuild: () => void): ItemIndex {
  try {
    return ItemIndex.open(file, log);
  } catch (error) {
    const aside = `${file}.damaged-${clock.now()}`;
    log(`the usage database ${file} is damaged (${String(error)}); moving it to ${aside} and making a new one`);
    onRebuild();
    for (const suffix of ["", "-wal", "-shm"]) {
      try {
        renameSync(`${file}${suffix}`, `${aside}${suffix}`);
      } catch (moveError) {
        if (!hasCode(moveError, "ENOENT")) throw moveError;
      }
    }
    return ItemIndex.open(file, log);
  }
}

function ensurePrivateDir(dir: string): Result<void, StartError> {
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    let check = checkEngineDir(dir);
    // Our own directory with a loose mode is fixed; anything else is refused.
    if (!check.ok && check.error.code === "too_open") {
      chmodSync(dir, 0o700);
      check = checkEngineDir(dir);
    }
    return check.ok ? check : err({ code: "unsafe_dir", message: check.error.message });
  } catch (error) {
    return err({ code: "unsafe_dir", message: `cannot prepare ${dir}: ${String(error)}` });
  }
}

/**
 * Publishes the engine's lock: the text is written to a file of its own and linked to the lock
 * path, which fails when a lock exists, so a reader never sees half a lock and only one engine
 * gets it. When a lock exists, its socket tells: an answer (or no answer in time) means that engine
 * runs; a refused connection or a missing socket means it is dead, and its lock, if it is still the
 * same text, is removed. An unreadable or untrusted lock is removed too (an unlink never follows a
 * symlink). At most two rounds.
 */
async function publishLock(lockPath: string, content: string, engineId: string, log: (message: string) => void): Promise<Result<void, StartError>> {
  const folder = dirname(lockPath);
  const temp = `${lockPath}.${engineId}.tmp`;
  try {
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    const fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
    try {
      writeSync(fd, content);
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    return err({ code: "start_failed", message: `cannot create the engine lock in ${folder}: ${String(error)}` });
  }
  try {
    for (let round = 0; round < 2; round++) {
      try {
        linkSync(temp, lockPath);
        return ok(undefined);
      } catch (error) {
        if (!hasCode(error, "EEXIST")) {
          return err({ code: "start_failed", message: `cannot create ${lockPath} (the folder's file system must support hard links): ${String(error)}` });
        }
      }
      const existing = readEngineLock(lockPath);
      if (existing === undefined) log(`removing an unusable lock at ${lockPath}`);
      else {
        if ((await probeSocket(existing.socketPath, PROBE_TIMEOUT_MS)) !== "dead") {
          return err({ code: "already_running", message: `an engine is already running on ${existing.socketPath}` });
        }
        log(`taking over the lock of an engine that is gone (pid ${existing.pid})`);
      }
      // Moved aside in one step, so a lock another engine published meanwhile is never deleted
      // unseen: if what was moved is not the lock read above, it goes back and this engine yields.
      const aside = `${lockPath}.${engineId}.stale`;
      try {
        renameSync(lockPath, aside);
      } catch (error) {
        if (hasCode(error, "ENOENT")) continue;
        throw error;
      }
      const moved = readEngineLock(aside);
      if (moved !== undefined && moved.text !== existing?.text) {
        try {
          linkSync(aside, lockPath);
        } catch {
          // Another lock is there already: that engine holds it.
        }
        unlinkIfPresent(aside);
        return err({ code: "already_running", message: `another engine is starting in ${folder}` });
      }
      unlinkIfPresent(aside);
    }
    return err({ code: "already_running", message: `another engine is starting in ${folder}` });
  } catch (error) {
    return err({ code: "start_failed", message: `cannot take the engine lock ${lockPath}: ${String(error)}` });
  } finally {
    try {
      unlinkSync(temp);
    } catch {
      // Already gone.
    }
  }
}

/** Removes the sockets and tokens of engines that are gone: `s-*.sock` files in `dir` that refuse a connection. */
async function sweepDeadSockets(dir: string, own: string, log: (message: string) => void): Promise<void> {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  const others = names.filter((name) => /^s-[0-9a-f]{8}\.sock$/.test(name)).map((name) => join(dir, name)).filter((path) => path !== own);
  await Promise.all(
    others.map(async (path) => {
      if ((await probeSocket(path, PROBE_TIMEOUT_MS)) !== "dead") return;
      try {
        unlinkIfPresent(path);
        unlinkIfPresent(tokenPathOf(path));
        log(`removed the files of an engine that is gone: ${path}`);
      } catch (error) {
        log(`could not remove ${path}: ${String(error)}`);
      }
    }),
  );
}

function ownsLock(lockPath: string, content: string): boolean {
  try {
    return readFileSync(lockPath, "utf8") === content;
  } catch {
    return false;
  }
}

function releaseLock(lockPath: string, content: string): void {
  if (!ownsLock(lockPath, content)) return;
  try {
    unlinkSync(lockPath);
  } catch {
    // Already gone.
  }
}

/** Writes a new random token to a 0600 file; atomic, so a client never reads half a token. */
function writeToken(tokenPath: string): Buffer {
  const token = randomBytes(32).toString("hex");
  const written = replaceTextSync(tokenPath, token, 0o600);
  if (!written.ok) throw new Error(`cannot write ${tokenPath}: ${written.error.message}`);
  return Buffer.from(token);
}

/** Listens on the socket. A new connection is paused until `onConnection` reads it. */
function listen(socketPath: string, onConnection: (socket: Socket) => void): Promise<Server> {
  return new Promise((resolve, reject) => {
    const server = createServer({ pauseOnConnect: true }, onConnection);
    server.once("error", reject);
    server.listen(socketPath, () => {
      server.off("error", reject);
      resolve(server);
    });
  });
}

function sameToken(expected: Buffer, given: string): boolean {
  const candidate = Buffer.from(given);
  return candidate.length === expected.length && timingSafeEqual(candidate, expected);
}

function requestIdOf(json: unknown): string | undefined {
  if (typeof json !== "object" || json === null || !("requestId" in json)) return undefined;
  const { requestId } = json;
  return typeof requestId === "string" && requestId.length > 0 && requestId.length <= 128 ? requestId : undefined;
}

function describe(error: ParseError): string {
  return error.issues
    .slice(0, 5)
    .map((issue) => (issue.path ? `${issue.path}: ${issue.message}` : issue.message))
    .join("; ")
    .slice(0, 1000);
}

function unlinkIfPresent(path: string): void {
  try {
    unlinkSync(path);
  } catch (error) {
    if (!hasCode(error, "ENOENT")) throw error;
  }
}
