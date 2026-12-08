// Real mode: the engine API served from the item logs, the config files and the run loop.
//
// The stored items are projected into the engine's MemoryItemStore as API item records, so board
// and item replies and item_updated events take the one path the engine already has. Config is
// read again for every setup query and before every start, so edits to repos.yaml, agents and
// workflows apply without a restart. Commands wait until restart recovery is done (the run loop
// holds them).
import { realpathSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  type Agent,
  type AgentRuntime,
  type AiCliAdapter,
  aiCliAdapters,
  type AiCliId,
  type AttemptChecksResult,
  type AttemptFile,
  type AttemptFileResult,
  type ReadCopyPathResult,
  type ItemTreePathResult,
  type AttemptLinesResult,
  type AttemptLogResult,
  BUILTIN_HELPERS,
  type CheckTrialDeps,
  type CheckTrialFolder,
  type CliHealth,
  type Clock,
  type Command,
  type CommandError,
  createCheckTrialRunner,
  createHelperRunner,
  DEFAULT_WORKTREE_FOLDER,
  type DecisionId,
  type FlagKind,
  type EngineEvent,
  type HelperDefinition,
  type HelperGatherer,
  type HelperId,
  type ItemChange,
  type ItemDiff,
  type ItemId,
  type CommandResult,
  createGit,
  createRepoGatherer,
  createRunLoop,
  err,
  type Git,
  ItemStore,
  ok,
  type ProcessRunner,
  type ProcessTable,
  type RecoveredItem,
  type Repo,
  type ReadRef,
  type RepoId,
  type WorkflowRecord,
  type LoadedAgents,
  checkReadRepoIds,
  mayRunWithoutRepo,
  runsInCloud,
  scratchRootOf,
  type Result,
  type RunLoop,
  type RunLoopDeps,
  type Setup,
  type StepOutputResult,
  type StoredItem,
  type ItemInputsResult,
  blockKindOf,
  parseWorkflowRecord,
  plansWanted,
  startInputsReply,
  suggestRepo,
  summarizeOutput,
  withoutHeadlineBlock,
  supportsNoLazyFetch,
  withDeadline,
} from "@tokama/core";
import type { MemoryItemStore } from "../store.js";
import { agentsFor, type Config, findWorkflow, loadConfig, resolveAgent, startProblem, stepProblems, toolProblems, toSetup } from "./config.js";
import { cachedChecks, type HealthChecks } from "./health.js";
import { cliName, cliReadiness, cliState } from "./clis.js";
import { HelperRuns } from "./helpers.js";
import { type Suggestion, suggestFrom } from "./suggest.js";
import { CheckTrials } from "./trials.js";
import { toItemRecord } from "./records.js";

export interface RealEngineOptions {
  readonly home: string;
  /** The engine's own folder (socket and token): closed to the agents' commands. */
  readonly engineDir?: string;
  readonly items: ItemStore;
  readonly store: MemoryItemStore;
  readonly clock: Clock;
  readonly processes: ProcessTable;
  readonly runner: ProcessRunner;
  readonly checks: HealthChecks;
  /** How long the answer of the health checks is reused. Default 5 s; the UI flow tests set 0 so a click on Check again runs them. */
  readonly checksMaxAgeMs?: number;
  /** The runtime for an agent. Default: Claude Code for claude-code agents, none for others. */
  readonly runtime?: (agent: Pick<Agent, "cliId">) => AgentRuntime | undefined;
  /** Whether the agents of a CLI load the person's own setup; read at each agent call. Default: never. Not used with a `runtime`. */
  readonly ownSetup?: (cliId: AiCliId) => boolean;
  /** The extra environment variables the agents of a CLI get, with their values; read at each agent call. Default: none. Not used with a `runtime`. */
  readonly extraEnv?: (cliId: AiCliId) => Readonly<Record<string, string>>;
  /** The stored connections, for the steps that use them. Read at each use. */
  readonly connections?: RunLoopDeps["connections"];
  /** The AI service a cloud agent's calls go to; read at each use, since the person's setup can change. */
  readonly provider?: RunLoopDeps["provider"];
  /** Time between SIGTERM and SIGKILL for a leftover agent tree at start. */
  readonly recoveryGraceMs?: number;
  /** argv that starts gh for Open PR. Default: `["gh"]`. */
  readonly ghCommand?: readonly [string, ...string[]];
  /** The SSH agent socket, for a push to an SSH remote only. Default: this process's SSH_AUTH_SOCK. */
  readonly sshAuthSock?: string;
  readonly log: (message: string) => void;
  /** Called with an error the engine handles and logs, for diagnostics. */
  readonly onError?: (error: unknown) => void;
  /** What a running item does now, for live display; `undefined` once nothing runs. */
  readonly onActivity?: RunLoopDeps["onActivity"];
  /** Told after each log line an attempt saved. */
  readonly onLines?: RunLoopDeps["onLines"];
  /** Told about each agent call that ended. */
  readonly onAgentCall?: RunLoopDeps["onAgentCall"];
  /** Where helper runs send their events: `helper_run_updated` and `usage_changed`. Default: nowhere. */
  readonly emit?: (event: EngineEvent) => void;
  /** The switch "AI suggestions", read for every helper question. Default: always on. */
  readonly aiSuggestions?: () => boolean;
  /** The model a helper runs on for a CLI, given the CLIs' health. Default: `haiku` on Claude Code, none for another CLI. */
  readonly smallModel?: (cliId: AiCliId, clis: readonly CliHealth[]) => Promise<string | undefined>;
  /** The helpers this engine offers and how it collects their inputs. Default: the built-in list, with the repo gatherer. */
  readonly helpers?: { readonly definitions: readonly HelperDefinition[]; readonly gatherers: Readonly<Partial<Record<HelperId, HelperGatherer>>> };
}

/** The folder a helper's call runs in, inside the Tokama home. */
const HELPER_FOLDER = "helper-scratch";

/** A folder in each form a CLI may report it: as given and as its real path (a temp folder on macOS is reached through a link). */
const forms = (path: string): string[] => {
  try {
    return [...new Set([path, realpathSync(path)])];
  } catch {
    return [path];
  }
};

/** The commands about items; repo commands are the engine's own. */
type ItemCommand = Extract<Command, { type: "start_item" | "resolve_decision" | "ask_follow_up" | "stop_item" | "finish_item" | "accept_git_changes" | "refresh_pr_state" }>;

const fail = (code: CommandError["code"], message: string): Result<never, CommandError> => err({ code, message });

/** How long closing waits for a health check that was told to stop: the AI CLI probes that take the signal settle within about 100 ms and remove their temp folders, git and gh take no signal and are left behind so that closing stays bounded. */
const HEALTH_STOP_MS = 1_000;

export class RealEngine {
  /** Settles once restart recovery is done. */
  readonly ready: Promise<readonly RecoveredItem[]>;
  private readonly loop: RunLoop;
  private readonly git: Git;
  private readonly health: ReturnType<typeof cachedChecks>;
  private readonly unsubscribe: () => void;
  /** The helper runs: asking, cancelling, the log and the usage rows. */
  readonly helpers: HelperRuns;
  /** Try checks: the trial runs and the open-trials file. */
  readonly trials: CheckTrials;

  private constructor(
    private readonly options: RealEngineOptions,
    private config: Config,
  ) {
    const { items, store, log } = options;
    this.health = cachedChecks(options.checks, () => options.clock.now(), options.checksMaxAgeMs);
    const project = (item: StoredItem) => {
      try {
        const record = toItemRecord(item);
        if (record !== undefined) store.put(record);
      } catch (error) {
        log(String(error instanceof Error ? error.message : error));
        options.onError?.(error);
      }
    };
    for (const item of items.list()) project(item);
    this.unsubscribe = items.subscribe(project);

    const runtime = options.runtime ?? defaultRuntime(options.runner, options.home, options.engineDir, undefined, options.ownSetup, options.extraEnv);
    const sshAuthSock = "sshAuthSock" in options ? options.sshAuthSock : process.env["SSH_AUTH_SOCK"];
    this.git = createGit({ runner: options.runner });
    this.loop = createRunLoop({
      store: items,
      git: this.git,
      runner: options.runner,
      clock: options.clock,
      processes: options.processes,
      repo: (id) => this.config.repos.find((repo) => repo.id === id),
      removedRepo: (id) => this.config.removedRepos.get(id),
      scratchRoot: scratchRootOf(options.home),
      agent: (_repo, id, workflow) => resolveAgent(agentsFor(this.config, workflow), id),
      runtime,
      ...(options.connections !== undefined && { connections: options.connections }),
      ...(options.provider !== undefined && { provider: options.provider }),
      ...(options.recoveryGraceMs !== undefined && { recoveryGraceMs: options.recoveryGraceMs }),
      log,
      ...(options.ghCommand !== undefined && { ghCommand: options.ghCommand }),
      ...(sshAuthSock !== undefined && sshAuthSock !== "" && { sshAuthSock }),
      ...(options.onActivity !== undefined && { onActivity: options.onActivity }),
      ...(options.onLines !== undefined && { onLines: options.onLines }),
      ...(options.onAgentCall !== undefined && { onAgentCall: options.onAgentCall }),
    });
    this.ready = this.loop.ready;

    const home = options.home;
    const homes = forms(home);
    const helpers = options.helpers ?? {
      definitions: BUILTIN_HELPERS,
      gatherers: {
        "suggest-checks": createRepoGatherer({
          tokamaHome: home,
          userHome: homedir(),
          worktreeFolders: () => [DEFAULT_WORKTREE_FOLDER, ...this.config.repos.map((repo) => repo.worktreeFolder)],
          repoFolder: (repoId) => this.config.repos.find((repo) => repo.id === repoId)?.path,
        }),
      },
    };
    this.helpers = new HelperRuns({
      runner: createHelperRunner({
        clock: options.clock,
        definitions: helpers.definitions,
        gatherers: helpers.gatherers,
        enabled: options.aiSuggestions ?? (() => true),
        cliStatus: async (cliId) => {
          const { clis } = await this.health.get();
          const status = cliReadiness(cliId, clis);
          // A helper on Codex CLI runs in its sandbox: a Codex whose check found a problem (too old, sandbox not working) is not ready for it.
          const health = clis.find((entry) => entry.cliId === cliId);
          if (status.ready && cliId === "codex-cli" && cliState(health) !== "ready") return { ready: false, problem: health?.message ?? `${cliName(cliId)} is not ready.` };
          return status;
        },
        smallModel: async (cliId) => (options.smallModel === undefined ? (cliId === "claude-code" ? "haiku" : undefined) : options.smallModel(cliId, (await this.health.get()).clis)),
        cliName: (cliId) => cliName(cliId),
        runtime,
        // Local-only mode is not built yet; the helper checks it for every call from the day it is.
        localOnly: () => false,
        scratchDir: join(home, HELPER_FOLDER),
        // Longest first is scrubPaths' own job: the helper folder, the Tokama home and the user's home, each in both forms.
        folders: [...homes.map((path) => [join(path, HELPER_FOLDER), "~/.tokama/helper-scratch"] as const), ...homes.map((path) => [path, "~/.tokama"] as const), ...forms(homedir()).map((path) => [path, "~"] as const)],
      }),
      home,
      hostId: items.hostId,
      clock: options.clock,
      processes: options.processes,
      ...(options.recoveryGraceMs !== undefined && { recoveryGraceMs: options.recoveryGraceMs }),
      emit: options.emit ?? (() => {}),
      log,
    });
    this.trials = new CheckTrials({
      runner: createCheckTrialRunner({
        git: this.git,
        runner: options.runner,
        clock: options.clock,
        resolveRepo: (folder, baseBranch) => this.resolveTrialRepo(folder, baseBranch),
        folders: [...homes.map((path) => [path, "~/.tokama"] as const), ...forms(homedir()).map((path) => [path, "~"] as const)],
      }),
      git: this.git,
      home,
      clock: options.clock,
      processes: options.processes,
      ...(options.recoveryGraceMs !== undefined && { recoveryGraceMs: options.recoveryGraceMs }),
      emit: options.emit ?? (() => {}),
      log,
    });
  }

  /**
   * The repo a Try checks request names: a configured repo with its own base branch and worktree
   * folder, or any other git repo with commits, with the branch `suggest_repo` proposes. A repo id
   * stands for the configured repo's own folder, which is then checked like any path.
   */
  private async resolveTrialRepo(target: CheckTrialFolder, baseBranch: string | undefined): ReturnType<CheckTrialDeps["resolveRepo"]> {
    const config = await this.reload();
    const path = target.repoId === undefined ? target.path : config.repos.find((repo) => repo.id === target.repoId)?.path;
    if (path === undefined) return fail("not_found", "No repo has this id. Reload the list and try again.");
    const suggested = await suggestRepo({ tokamaHome: this.options.home, git: this.git }, path);
    if (!suggested.ok) return fail(suggested.error.code === "not_found" ? "not_found" : "invalid_request", suggested.error.message);
    const folder = suggested.value;
    if (!folder.gitRepo) return fail("invalid_request", folder.problem ?? "This folder is not a git repo.");
    if (!folder.hasCommits) return fail("invalid_state", "This repo has no commits yet. Make a first commit, then try the checks.");
    let configured: Repo | undefined;
    for (const repo of config.repos) {
      if ((await realpath(repo.path).catch(() => repo.path)) === folder.path) configured = repo;
    }
    const branch = baseBranch ?? configured?.baseBranch ?? folder.defaultBranch ?? folder.branch;
    if (branch === undefined) return fail("invalid_request", "Tokama cannot tell which branch to start from. Give a base branch, such as main.");
    return ok({ path: folder.path, baseBranch: branch, worktreeFolder: configured?.worktreeFolder ?? DEFAULT_WORKTREE_FOLDER });
  }

  /** Reads the config first: the run loop picks up items as soon as it exists, and needs the repos. */
  static async create(options: RealEngineOptions): Promise<RealEngine> {
    return new RealEngine(options, await loadConfig(options.home));
  }

  /** How many items of the repo are not over: running, waiting for an answer or queued. Items that only read the repo count too. */
  unfinishedItems(repoId: RepoId): number {
    return this.options.items.list().filter((item) => !item.deleted && item.outcome === undefined && (item.repoIds.includes(repoId) || item.reads?.some((read) => read.repoId === repoId) === true)).length;
  }

  /** Reads the config again, e.g. after repos.yaml changed. */
  async refresh(): Promise<void> {
    await this.reload();
  }

  /** Reloads overlap; a read that started before a newer one finished never replaces it. */
  private reloads = 0;
  private latest = 0;
  private async reload(): Promise<Config> {
    const mine = ++this.reloads;
    const config = await loadConfig(this.options.home);
    if (mine > this.latest) {
      this.latest = mine;
      this.config = config;
    }
    return config;
  }

  /** With `fresh`, the health checks run again now instead of reusing an answer of the last few seconds. */
  async setup(options: { readonly fresh?: boolean } = {}): Promise<Setup> {
    const [config, health] = await Promise.all([this.reload(), this.health.get(options.fresh === true)]);
    return toSetup(config, { ...health, config: [] }, this.options.provider);
  }

  /** The AI CLI health checks as they stand now (kept for a few seconds), for the tool of each step. */
  async cliHealth(): Promise<readonly CliHealth[]> {
    return (await this.health.get()).clis;
  }

  /** The workflow New work suggests for the text. */
  async suggestWorkflow(text: string): Promise<Suggestion> {
    const startable = this.config.workflows.flatMap((load) => (load.ok && startProblem(load.workflow, this.config.connections) === undefined ? [load.workflow.ref] : []));
    return suggestFrom(startable, text);
  }

  /** `approver`: the id of the key that signed the command, written into the record of a decision and of a Finish action. */
  async command(command: ItemCommand, approver?: string): Promise<Result<CommandResult<ItemCommand["type"]>, CommandError>> {
    switch (command.type) {
      case "start_item":
        return this.startItem(command);
      case "resolve_decision":
        return this.loop.resolveDecision(command.itemId, command.decisionId, command.choice, command.note, approver);
      case "ask_follow_up":
        return this.loop.askFollowUp(command.itemId, command.question, approver);
      case "stop_item":
        return this.loop.stopItem(command.itemId);
      case "finish_item":
        return this.loop.finishItem(command.itemId, command.action, approver);
      case "accept_git_changes":
        return this.loop.acceptGitChanges(command.itemId);
      case "refresh_pr_state":
        return this.loop.refreshPullRequest(command.itemId);
    }
  }

  /** The change an open decision about a step you approve shows. */
  async decisionDiff(itemId: ItemId, decisionId: DecisionId, flag?: FlagKind): Promise<Result<ItemDiff, CommandError>> {
    return this.loop.decisionDiff(itemId, decisionId, flag);
  }

  /** What an ended item changed: the commit it was merged as, or its worktree against its base commit. */
  async itemDiff(itemId: ItemId, flag?: FlagKind): Promise<Result<ItemChange, CommandError>> {
    return this.loop.itemDiff(itemId, flag);
  }

  /** The final message of the agent of a step's attempt, with what it says as far as Tokama can read it. */
  async stepOutput(itemId: ItemId, stepIndex: number, attempt?: number): Promise<Result<StepOutputResult, CommandError>> {
    const output = await this.loop.stepOutput(itemId, stepIndex, attempt);
    if (!output.ok) return output;
    const item = this.options.items.get(itemId);
    const workflow = item === undefined ? undefined : parseWorkflowRecord(item.workflow.record);
    const stepId = item?.steps[stepIndex]?.id;
    const def = workflow?.ok === true ? workflow.value.steps.find((step) => step.id === stepId) : undefined;
    // Built field by field: the loop's tail is for the summary only, and the reply's schema is strict.
    const { text, truncated, tail } = output.value;
    const shown = workflow?.ok === true && def !== undefined ? withoutHeadlineBlock(text, plansWanted(workflow.value, def), blockKindOf(workflow.value, def)) : withoutHeadlineBlock(text);
    return ok({ attempt: output.value.attempt, text: shown, truncated, summary: summarizeOutput(text, def?.doneWhen === "reviewer approves", tail) });
  }

  /** The inputs an item was started with, read from its log. The item's own copy of the workflow gives the labels and the order. */
  itemInputs(itemId: ItemId): Result<ItemInputsResult, CommandError> {
    const item = this.options.items.get(itemId);
    if (item === undefined) return fail("not_found", `no item ${itemId}`);
    const workflow = parseWorkflowRecord(item.workflow.record);
    if (!workflow.ok) return fail("invalid_state", `The workflow of item ${itemId} cannot be read, so its inputs cannot be shown.`);
    return ok(startInputsReply(workflow.value.inputs, item.inputs));
  }

  /** Each check of a step's attempt with the end of its saved output. */
  async attemptChecks(itemId: ItemId, stepIndex: number, attempt: number): Promise<Result<AttemptChecksResult, CommandError>> {
    return this.loop.attemptChecks(itemId, stepIndex, attempt);
  }

  /** The log lines of a step's attempt after a line number. */
  async attemptLines(itemId: ItemId, stepIndex: number, attempt: number, after?: number, limit?: number): Promise<Result<AttemptLinesResult, CommandError>> {
    return this.loop.attemptLines(itemId, stepIndex, attempt, after, limit);
  }

  /** The end of a step attempt's transcript and the agent's final message. */
  async attemptLog(itemId: ItemId, stepIndex: number, attempt: number): Promise<Result<AttemptLogResult, CommandError>> {
    return this.loop.attemptLog(itemId, stepIndex, attempt);
  }

  /** The full path of a read copy kept for an ended item, for the desktop's Open the folder. */
  async readCopyPath(itemId: ItemId, repoId: RepoId): Promise<Result<ReadCopyPathResult, CommandError>> {
    return this.loop.readCopyPath(itemId, repoId);
  }

  /** The folder of an item's files (worktree, or the checkout after a merge), for the desktop's Open in your editor. */
  async itemTreePath(itemId: ItemId): Promise<Result<ItemTreePathResult, CommandError>> {
    return this.loop.itemTreePath(itemId);
  }

  /** The full path of a saved file of a step's attempt, for the desktop's Open the file. */
  async attemptFile(itemId: ItemId, stepIndex: number, attempt: number, file: AttemptFile): Promise<Result<AttemptFileResult, CommandError>> {
    return this.loop.attemptFile(itemId, stepIndex, attempt, file);
  }

  private async startItem(command: Extract<Command, { type: "start_item" }>): Promise<Result<{ itemId: StoredItem["id"] }, CommandError>> {
    const [config, health] = await Promise.all([this.reload(), this.health.get()]);
    const load = findWorkflow(config, command.workflowId);
    if (load === undefined) return fail("not_found", `No workflow ${command.workflowId}.`);
    if (!load.ok) return fail("invalid_request", `Workflow ${command.workflowId} does not load: ${load.problems.map((p) => `line ${p.line}: ${p.message}`).join(" ")}`);
    const { workflow } = load;
    // The default is decided here, from the workflow: off unless the workflow turns it on.
    if (command.options?.askBeforeCloud ?? workflow.start.askBeforeCloud) {
      return fail("invalid_request", "Ask before cloud steps is not available yet: Tokama cannot pause before a cloud step. Start without it.");
    }
    const problem = startProblem(workflow, config.connections);
    if (problem !== undefined) return fail("invalid_request", problem);
    const [repoId, ...others] = command.repoIds;
    if (repoId === undefined) {
      // No repo: allowed only for a workflow that can run with none. Git is not needed: nothing is made in a repo.
      if (workflow.source.kind === "repo") return fail("invalid_request", `${workflow.ref} belongs to repo ${workflow.source.repoId} and runs only there.`);
      if (!mayRunWithoutRepo(workflow)) return fail("invalid_request", `${workflow.name} needs a repo.`);
      if ((command.readRepoIds?.length ?? 0) > 0) return fail("reads_not_allowed", `${workflow.name} has no repo to start with, so it cannot read others.`);
      const agents = agentsFor(config, workflow);
      const steps = stepProblems(workflow, agents);
      if (steps.length > 0) return fail("invalid_request", steps.join(" "));
      const tools = toolProblems(workflow, agents, health.clis);
      if (tools.length > 0) return fail("invalid_request", tools.join(" "));
      const started = await this.loop.startItem({ workflow, text: command.text, ...(command.inputs !== undefined && { inputs: command.inputs }), ...(command.options?.commitByItself === true && { commitByItself: true }) });
      return started.ok ? ok({ itemId: started.value }) : started;
    }
    if (!health.git.ok) return fail("invalid_request", health.git.message ?? "git cannot be used.");
    if (workflow.uses.repos.picked === undefined) return fail("invalid_request", `${workflow.name} uses no repo: start it with no repo.`);
    if (others.length > 0) return fail("invalid_request", "Tokama runs an item in one repo for now: choose one.");
    if (workflow.source.kind === "repo" && workflow.source.repoId !== repoId) {
      return fail("invalid_request", `${workflow.ref} belongs to repo ${workflow.source.repoId} and runs only there.`);
    }
    const repo = config.repos.find((candidate) => candidate.id === repoId);
    if (repo === undefined) return fail("not_found", `No repo ${repoId}.`);
    // Older git ignores GIT_NO_LAZY_FETCH, so a partial clone could fetch through its own config.
    // A repo that cannot be read is refused too, with git's reason.
    if (!supportsNoLazyFetch(health.git.version ?? "")) {
      const partial = await this.git.partialClone(repo.path);
      if (!partial.ok) return fail("invalid_request", `Tokama could not check whether ${repo.id} is a partial clone: ${partial.error.message}`);
      if (partial.value) return fail("invalid_request", "This repo is a partial clone. Update git to 2.44 or newer to use it.");
    }
    const agents = agentsFor(config, workflow);
    const steps = stepProblems(workflow, agents);
    if (steps.length > 0) return fail("invalid_request", steps.join(" "));
    // The tool of each step must be ready: the last health check answers, no new probe runs at Start.
    const tools = toolProblems(workflow, agents, health.clis);
    if (tools.length > 0) return fail("invalid_request", tools.join(" "));
    const reads = await this.readsFor(command, workflow, repoId, agents, config, health.git.version ?? "");
    if (!reads.ok) return reads;
    const started = await this.loop.startItem({ workflow, repoId, text: command.text, ...(command.inputs !== undefined && { inputs: command.inputs }), ...(reads.value.length > 0 && { reads: reads.value }), ...(command.options?.commitByItself === true && { commitByItself: true }) });
    return started.ok ? ok({ itemId: started.value }) : started;
  }

  /**
   * The repos an item reads besides its own, each with the last commit of its base branch on this
   * machine (nothing is fetched, and uncommitted work is not in it). Every refusal has its code.
   */
  private async readsFor(
    command: Extract<Command, { type: "start_item" }>,
    workflow: WorkflowRecord,
    mainRepoId: RepoId,
    agents: LoadedAgents,
    config: Config,
    gitVersion: string,
  ): Promise<Result<ReadRef[], CommandError>> {
    const ids = command.readRepoIds ?? [];
    if (ids.length === 0) return ok([]);
    const stepAgents = workflow.steps.flatMap((step) => {
      const agent = resolveAgent(agents, step.agentId);
      return agent !== undefined && !("problem" in agent) ? [agent] : [];
    });
    // Only Claude Code's file tools stay inside the item's folder; another CLI could read the repos' uncommitted work.
    if (stepAgents.some((agent) => agent.cliId !== "claude-code")) {
      return fail("reads_not_allowed", `${workflow.name} reads other repos only on Claude Code for now: one of its agents runs on another CLI.`);
    }
    const cloud = stepAgents.some((agent) => runsInCloud(agent.cliId));
    // No repo is local-only in repos.yaml yet; the check is the one a later setting plugs into.
    const checked = checkReadRepoIds({ workflow, mainRepoId, readRepoIds: ids, repo: (id) => (config.repos.some((repo) => repo.id === id) ? { id } : undefined), cloud });
    if (!checked.ok) return fail(checked.error.code, checked.error.message);
    const reads: ReadRef[] = [];
    for (const id of checked.value) {
      const repo = config.repos.find((candidate) => candidate.id === id)!;
      // Older git ignores GIT_NO_LAZY_FETCH: a partial clone could fetch while the copy is made or checked.
      if (!supportsNoLazyFetch(gitVersion)) {
        const partial = await this.git.partialClone(repo.path);
        if (!partial.ok) return fail("read_repo_unusable", `${id} cannot be read now: Tokama could not check whether it is a partial clone: ${partial.error.message}`);
        if (partial.value) return fail("read_repo_unusable", `${id} is a partial clone. Update git to 2.44 or newer to read it.`);
      }
      const commit = await this.git.revParse(repo.path, `refs/heads/${repo.baseBranch}^{commit}`);
      if (!commit.ok) return fail("read_repo_unusable", `${id} cannot be read now: its folder is missing, or it has no commit on ${repo.baseBranch}.`);
      reads.push({ repoId: id, baseBranch: repo.baseBranch, commit: commit.value });
    }
    return ok(reads);
  }

  /** Called first on shutdown: recovery stops and no item starts while the engine drains; close() does the rest. */
  stopStarting(): void {
    this.loop.stopStarting();
  }

  /** Stops running agents and checks without recording an end; the next start asks Retry step / Stop. */
  async close(): Promise<void> {
    // A health check still running holds commands and temp folders: it is told to stop first, so it ends while the rest closes.
    const health = this.health.stop();
    await this.helpers.close();
    await this.trials.close();
    await this.loop.close();
    this.unsubscribe();
    // git and gh take no signal: the wait for them is cut off, and they leave nothing in the temp folder.
    await withDeadline(this.options.clock, health, HEALTH_STOP_MS);
  }
}

/** The runtime of the adapter for the CLI the agent runs on, made once per CLI. Keyed on where the agent runs, never on the CLI that drives a local model. */
export function defaultRuntime(runner: ProcessRunner, tokamaHome: string, engineDir?: string, list: readonly AiCliAdapter[] = aiCliAdapters, ownSetup: (cliId: AiCliId) => boolean = () => false, extraEnv: (cliId: AiCliId) => Readonly<Record<string, string>> = () => ({})): (agent: Pick<Agent, "cliId">) => AgentRuntime | undefined {
  const runtimes = new Map<AiCliId, AgentRuntime>();
  // Made when the engine starts, not at the first step: a runtime clears what an engine killed mid-call left in the run folder, and that must not wait for a step of its CLI.
  for (const adapter of list) {
    // Read at each call, so a change of the switch counts from the next step on.
    const runtime = adapter.createRuntime?.({ runner, tokamaHome, closedDirs: engineDir === undefined ? [] : [engineDir], ownSetup: () => ownSetup(adapter.id), extraEnv: () => extraEnv(adapter.id), runDir: join(tokamaHome, "run") });
    if (runtime !== undefined) runtimes.set(adapter.id, runtime);
  }
  return (agent) => runtimes.get(agent.cliId);
}
