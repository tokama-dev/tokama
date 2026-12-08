import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createAsyncQueue } from "../../../kernel/async-queue/index.js";
import { systemClock, type Clock, type TimerHandle } from "../../../kernel/clock/index.js";
import { createProcessRunner, findCli, interruptTree, LINE_CUT_EXPLANATION, posixProcessTable, sweepFields, type ProcessRunner, type ProcessTable, type RunResult } from "../../../kernel/process/index.js";
import { READ_ONLY, type AgentRuntime } from "../../../kernel/ports/index.js";
import type { SandboxCheck } from "../../../kernel/sandbox/index.js";
import type { AgentCallErrorKind, AgentCallEvent, AgentCallProblem, SkippedRepoServer, TokenUsage } from "../../../kernel/schemas/index.js";
import { scrubValues, withJsonForms } from "../../../kernel/text/index.js";
import { buildArgs, type CodexArgsOptions, DEFAULT_TOKAMA_HOME } from "./args.js";
import { CODEX_CLI_COMMAND } from "./command.js";
import { connectionTables, usable, withPlainEnv } from "./connections.js";
import { hideSecrets, readCodexMcpServers, readRepoCodexFile, readUserCodexMcpServers, splitRepoServers } from "./mcp-servers.js";
import { classifyFailure, createStreamParser, type StreamParser, type StreamState } from "./stream.js";
import { repoCodexConfigExists } from "./repo-config.js";
import { checkCodexSandbox } from "./support.js";
import { readCodexVersion, UPDATE_COMMAND, versionProblem } from "./version.js";

export interface CodexCliOptions {
  /** argv that starts the CLI. Default: `[CODEX_CLI_COMMAND]`, found on the allowlisted PATH. */
  readonly command?: readonly [string, ...string[]];
  /** Variables added to the allowlisted environment, e.g. `CODEX_HOME`. */
  readonly env?: Readonly<Record<string, string>>;
  readonly runner?: ProcessRunner;
  /** Timers for the stops. Default: the system clock. */
  readonly clock?: Clock;
  /** How long the CLI may keep running after it reported its result. Default: 10 s. */
  readonly resultGraceMs?: number;
  /** How long the CLI has to stop after SIGINT before its tree is killed. Default: 3 s. */
  readonly stopGraceMs?: number;
  /** Tokama's own folder, absolute: closed to the agent's commands. Default: `~/.tokama`. */
  readonly tokamaHome?: string;
  /** Other absolute folders closed to the agent's commands, e.g. the engine's socket and token folder. */
  readonly closedDirs?: readonly string[];
  /** The process table the stop reads the CLI's tree from. Default: the system's. */
  readonly table?: ProcessTable;
  /** Whether this machine can run Codex CLI's sandbox for a call with or without a shell. Default: checked through `runner`. */
  readonly sandboxCheck?: (shell: boolean, signal: AbortSignal, cwd: string) => Promise<SandboxCheck>;
  /** Read at each call: false does not load the person's own Codex config. Default: true. */
  readonly ownSetup?: () => boolean;
  /** Read at each call: extra variables for the agent, under `env` and the call's own temp folder. */
  readonly extraEnv?: () => Readonly<Record<string, string>>;
  /** A folder of Tokama's own, absolute: the listing of the person's own MCP servers is read in a new folder under it, which is no project. Default: the system's temp folder. */
  readonly runDir?: string;
}

const MCP_OFF_UNREADABLE = "Tokama could not read the MCP servers of your Codex CLI setup, so it could not switch them off for this agent, and the step did not start. Check that `codex mcp list --json` works, or turn off 'Bring my Codex CLI setup' in Settings › AI CLIs.";
const MCP_REPO_UNREADABLE = "Tokama could not read the MCP servers of your Codex CLI setup, so it could not keep the servers of the repo's own .codex/config.toml from starting, and the step did not start. Check that `codex mcp list --json` works, or turn off 'Bring my Codex CLI setup' in Settings › AI CLIs.";
// The refusal says how many servers, never which: a name from a repo's config can hold any character, control and bidi ones too.
const unnamed = (count: number): string => `Codex CLI lists ${count} MCP server${count === 1 ? "" : "s"} that Tokama cannot name (no name, a name that is too long, or more than 100 servers)`;
const MCP_OFF_UNNAMED = (count: number): string => `${unnamed(count)}, so it could not switch ${count === 1 ? "it" : "them"} off for this agent, and the step did not start. Remove ${count === 1 ? "it" : "them"} from your Codex CLI setup or the repo's .codex/config.toml, or turn off 'Bring my Codex CLI setup' in Settings › AI CLIs.`;
const MCP_REPO_UNNAMED = (count: number): string => `${unnamed(count)}, so it could not keep ${count === 1 ? "it" : "them"} from starting if ${count === 1 ? "it is" : "they are"} the repo's, and the step did not start. Remove ${count === 1 ? "it" : "them"} from your Codex CLI setup or the repo's .codex/config.toml, or turn off 'Bring my Codex CLI setup' in Settings › AI CLIs.`;
const CONNECTIONS_PLAIN = "A helper call answers from its prompt alone, so it cannot use connections, and the step did not start.";
const CONNECTIONS_NEED_MCP = "This agent has MCP turned off, so it cannot use connections, and the step did not start. Turn on MCP for the agent.";
const CONNECTIONS_UNREADABLE = "Tokama could not read the MCP servers of your Codex CLI setup, so it could not tell whether one has the name of a connection, and the step did not start. Check that `codex mcp list --json` works.";
// Codex merges a `-c` table into the table of the same name in the config: the person's `env`, headers and transport would stay in the connection's server.
// The remedies never ask the person to edit their own Codex file. The switch is offered only when the person's setup is loaded; a clash that comes from the repo names the repo's file instead.
const CONNECTIONS_NAME_TAKEN = (names: readonly string[], from: { readonly setup: boolean; readonly repoFile: boolean }): string => {
  const source = from.setup && from.repoFile ? "your Codex CLI setup or the repo's .codex/config.toml" : from.repoFile ? "the repo's .codex/config.toml" : "your Codex CLI setup";
  const remedies = [`add the connection again under another id and name that id in the workflow`, `run the step on Claude Code`, ...(from.setup ? [`turn off 'Bring my Codex CLI setup' in Settings › AI CLIs`] : [])];
  return `Codex CLI already has an MCP server with the id of ${names.length === 1 ? "a connection" : "connections"} of this step (${names.join(", ")}) in ${source}, and Codex would merge the two. The step did not start. You can ${remedies.slice(0, -1).join(", ")}, or ${remedies.at(-1)}.`;
};
const CONNECTIONS_NO_VARIABLE = (names: readonly string[]): string => `The secrets of ${names.length === 1 ? "a connection" : "connections"} of this step (${names.join(", ")}) need an environment variable name that a call cannot set, or that another connection sets to another value. The step did not start.`;
const NO_TOKENS: TokenUsage ={ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const STDERR_LINES = 20;
const ERROR_CHARS = 1_000;
const RESULT_GRACE_MS = 10_000;
const STOP_GRACE_MS = 3_000;
// How much longer than its own timeout the runner may hold the process before it stops it too.
const RUNNER_SLACK_MS = 30_000;

/** The answer of `read`, or, when it gave none, of one more try (not after an abort). */
async function twice<T>(read: () => Promise<T | undefined>, signal: AbortSignal): Promise<T | undefined> {
  return (await read()) ?? (signal.aborted ? undefined : await read());
}

/** Why a call is stopped before the CLI ends it. */
type StopReason = "abort" | "timeout" | "violation" | "fatal" | "after-result";

/**
 * Drives `codex exec --json`: one call per launch, the prompt on stdin. Every request needs
 * `timeoutMs`: the runtime owns the call's timeout and reports it as a run failure. The step runs
 * in Codex's own workspace sandbox with the person's own Codex config.
 *
 * The CLI starts as a plain child (no daemon). A stop sends SIGINT first, then SIGKILL to every
 * process of the tree that is still there: Codex starts each sandboxed command in a group of its
 * own, which a plain group kill would not reach.
 */
export function createCodexCliRuntime(options: CodexCliOptions = {}): AgentRuntime {
  // The CLI itself, never a wrapper script earlier on the PATH that adds flags of its own (a bypass flag, for one).
  const startCommand = (): { readonly command: readonly [string, ...string[]] } | { readonly problem: string } => {
    if (options.command !== undefined) return { command: options.command };
    const found = findCli(CODEX_CLI_COMMAND, { ...process.env, ...options.env });
    return "file" in found ? { command: [found.file] } : found;
  };
  const runner = options.runner ?? createProcessRunner();
  const clock = options.clock ?? systemClock;
  const resultGraceMs = options.resultGraceMs ?? RESULT_GRACE_MS;
  const stopGraceMs = options.stopGraceMs ?? STOP_GRACE_MS;
  const table = options.table ?? posixProcessTable;
  const customHome = options.tokamaHome === undefined ? undefined : resolve(options.tokamaHome);
  const closedDirs = (options.closedDirs ?? []).map((dir) => resolve(dir));
  // A machine that can run the sandbox keeps doing so; only a pass is remembered, per profile and version.
  const passed = new Set<string>();
  const sandboxCheck =
    options.sandboxCheck ??
    ((shell: boolean, signal: AbortSignal, cwd: string) => {
      // `launch` has refused a wrapper-only PATH before it asks.
      const start = startCommand();
      return checkCodexSandbox({ command: "command" in start ? start.command : [CODEX_CLI_COMMAND], runner, ...(options.env !== undefined && { env: options.env }), shell, signal, cwd });
    });
  const refused = (error: string, problem?: AgentCallProblem): EndEvent => ({ type: "end", outcome: "failed", usage: NO_TOKENS, error, errorKind: "crash", ...(problem !== undefined && { problem }) });
  const aborted: EndEvent = { type: "end", outcome: "aborted", usage: NO_TOKENS };

  return {
    shellAlwaysOn: true,
    async *launch(request, signal) {
      if (request.timeoutMs === undefined) {
        yield refused("a Codex CLI call needs timeoutMs");
        return;
      }
      const timeoutMs = request.timeoutMs;
      const connections = usable(request.connections);
      if (connections.length > 0 && request.plain === true) {
        yield refused(CONNECTIONS_PLAIN);
        return;
      }
      if (connections.length > 0 && request.limits?.mcp !== true) {
        yield refused(CONNECTIONS_NEED_MCP);
        return;
      }
      const start = startCommand();
      if ("problem" in start) {
        yield refused(start.problem);
        return;
      }
      const command = start.command;
      // A plain call (a helper) answers from its prompt alone: the read-only profile, no network, none of the person's setup.
      const plain = request.plain === true;
      const limits = plain ? READ_ONLY : (request.limits ?? READ_ONLY);
      // The version is read on every call: the runtime outlives updates and downgrades of the CLI.
      const read = await readCodexVersion({ command, runner, signal, cwd: request.cwd, ...(options.env !== undefined && { env: options.env }) });
      if (read.kind === "aborted") {
        yield aborted;
        return;
      }
      const problem = versionProblem(read.kind === "version" ? read.version : undefined);
      if (problem !== undefined) {
        yield refused(read.kind === "unknown" ? `${problem} (${read.why})` : problem, read.kind === "unknown" && read.missing ? "cli_missing" : undefined);
        return;
      }
      // Codex always gives the model a shell: the workspace profile is the one to check, and for a plain call the read-only one.
      const passKey = `${read.kind === "version" ? read.version : ""}${plain ? "\0plain" : ""}`;
      if (!passed.has(passKey)) {
        // The stream never throws: a check that fails by throwing is a check that failed.
        const support = await sandboxCheck(!plain, signal, request.cwd).catch((error: unknown): SandboxCheck => ({ ok: false, problem: `Tokama could not check Codex CLI's sandbox: ${String(error).slice(0, ERROR_CHARS)}` }));
        if (signal.aborted) {
          yield aborted;
          return;
        }
        if (!support.ok) {
          yield refused([support.problem, support.fix, support.fix === undefined ? undefined : "Then retry the step."].filter((part) => part !== undefined).join(" "), "sandbox_refused");
          return;
        }
        passed.add(passKey);
      }

      // A plain call never loads the person's setup and gets none of their extra variables.
      const ownSetup = plain ? false : (options.ownSetup?.() ?? false);
      // What Tokama sets itself wins over the person's extra variables.
      const extra = plain ? {} : (options.extraEnv?.() ?? {});
      const extraNames = Object.keys(extra).filter((name) => name !== "TMPDIR" && options.env?.[name] === undefined);
      // Codex drops names with KEY, SECRET or TOKEN from its commands unless told to keep them; the call's environment holds only the allowlist and these extras.
      const keepSecretNames = extraNames.some((name) => /KEY|SECRET|TOKEN/i.test(name));
      // The agent's MCP switch decides, whatever the person's own setup says. Codex always has a shell, so the switch is the only condition.
      // Asked of Codex itself: with the switch on, the servers to pass on; off while the person's own config loads, the names to switch off.
      const mcpOn = limits.mcp === true;
      let mcp: CodexArgsOptions["mcp"];
      let secrets: ReadonlySet<string> = new Set();
      // The servers the call is given, and the values of their definitions that go in the process's environment.
      let given: ReadonlySet<string> = new Set();
      let secretEnv: Readonly<Record<string, string>> = {};
      // The servers of the repo's own `.codex/config.toml` that the call is not given: the person did not start them for the repo, or they changed since.
      let repoServersSkipped: readonly SkippedRepoServer[] = [];
      // The person's own servers with the name of a connection: not in the call.
      let ownServersLeftOut: readonly string[] = [];
      const handed = connectionTables(connections);
      // Sets the call's servers: the connections first, so their variable names win over a server of the person's. Returns why a connection cannot be passed.
      const assemble = (own: Parameters<typeof hideSecrets>[0], approve: readonly string[], disable: readonly string[]): string | undefined => {
        const hidden = hideSecrets({ ...handed.servers, ...own }, new Set(Object.keys({ ...extra, ...options.env })));
        const missing = connections.map((connection) => connection.id).filter((id) => !Object.hasOwn(hidden.servers, id));
        if (missing.length > 0) return CONNECTIONS_NO_VARIABLE(missing);
        const servers = withPlainEnv(hidden.servers, handed.plainEnv);
        mcp = { servers, approve, disable, hide: Object.keys(hidden.env) };
        secretEnv = hidden.env;
        given = new Set([...approve, ...Object.keys(servers)]);
        return undefined;
      };
      if (mcpOn || ownSetup) {
        const listEnv = { ...extra, ...options.env };
        // A listing that fails is asked for once more: the usual cause is a busy machine and the listing's time limit.
        const known = await twice(() => readCodexMcpServers({ command, runner, cwd: request.cwd, env: listEnv, signal }), signal);
        if (signal.aborted) {
          yield aborted;
          return;
        }
        // Whether the repo can define servers of its own. Only asked where the answer is used: with the person's config loaded Codex starts them itself.
        const repoFile = mcpOn && ownSetup ? await repoCodexConfigExists(request.cwd) : false;
        // A call with connections also needs it when the person's config is off: a repo server of the connection's name would merge into the connection's.
        const repoConfig = repoFile || (connections.length > 0 && !ownSetup && (await repoCodexConfigExists(request.cwd)));
        if (known !== undefined && known.dropped > 0 && ownSetup && (!mcpOn || repoFile)) {
          // A server Tokama cannot name cannot be switched off by name, and Codex would start it. With the switch on and no repo config file, it can only be the person's own.
          yield refused(mcpOn ? MCP_REPO_UNNAMED(known.dropped) : MCP_OFF_UNNAMED(known.dropped));
          return;
        }
        if (known !== undefined) {
          secrets = known.secrets;
          if (!mcpOn) mcp = { servers: {}, approve: [], disable: known.names, hide: [] };
          else {
            // Only a second listing, in a folder that is no project, tells the repo's servers from the person's own. With no server enabled there is nothing to tell apart.
            const user = known.enabled.length === 0 ? undefined : await twice(() => readUserCodexMcpServers({ command, runner, env: listEnv, signal, ...(options.runDir !== undefined && { runDir: options.runDir }) }), signal);
            if (signal.aborted) {
              yield aborted;
              return;
            }
            const split = splitRepoServers(known, user, request.repoMcp, repoFile);
            repoServersSkipped = split.skipped;
            // Codex merges a connection's table into a server of the same name: only a server that is not loaded can be left out.
            const taken = connections.map((connection) => connection.id).filter((id) => known.names.includes(id));
            if (taken.length > 0 && (ownSetup || repoConfig)) {
              // With the person's setup off, only the repo's file can clash. With it on, their own listing tells whose server it is.
              const userHas = (id: string) => user?.names.includes(id) === true;
              // The repo file's own server names, asked of Codex: the listing above also holds the person's servers, which a call with their setup off does not load. Undefined: not known, so the repo file counts.
              const inRepoFile = repoConfig ? await readRepoCodexFile({ command, runner, cwd: request.cwd, env: listEnv, signal, ...(options.runDir !== undefined && { runDir: options.runDir }) }) : undefined;
              const repoHas = (id: string) => inRepoFile === undefined || Object.hasOwn(inRepoFile, id);
              // With the person's setup on, a server they have is loaded, and so is any other the listing shows: all clash. With it off, only the repo file's servers do.
              const clash = ownSetup ? taken : taken.filter(repoHas);
              if (clash.length > 0) {
                const fromSetup = ownSetup && (user === undefined || clash.some(userHas));
                const fromRepo = repoConfig && clash.some((id) => repoHas(id) && (!ownSetup || user === undefined || !userHas(id)));
                yield refused(CONNECTIONS_NAME_TAKEN(clash, { setup: fromSetup, repoFile: fromRepo }));
                return;
              }
            }
            ownServersLeftOut = taken;
            // With the person's config loaded Codex has the definitions: only the approval is passed, so the person's tool limits stay and no value is in the argument list.
            const own = ownSetup ? {} : Object.fromEntries(Object.entries(split.servers).filter(([name]) => !taken.includes(name)));
            const problem = assemble(own, ownSetup ? split.enabled : [], ownSetup ? split.skipped.map((server) => server.name) : []);
            if (problem !== undefined) {
              yield refused(problem);
              return;
            }
          }
        } else if (!mcpOn) {
          // Without the names, the servers of the person's own config cannot be switched off, and the switch says none.
          yield refused(MCP_OFF_UNREADABLE);
          return;
        } else if (ownSetup && repoFile) {
          // Nor can the repo's: Codex would start them. A repo with no `.codex/config.toml` has none to start, so its step runs as it did.
          yield refused(MCP_REPO_UNREADABLE);
          return;
        } else if (connections.length > 0) {
          // Without the names, a server of the connection's name cannot be told: only a call that loads no config of the person's or the repo's can go on.
          const problem = ownSetup || repoConfig ? CONNECTIONS_UNREADABLE : assemble({}, [], []);
          if (problem !== undefined) {
            yield refused(problem);
            return;
          }
        }
      }
      // A connection's secret never comes back in an error, in any of its forms.
      secrets = withJsonForms(new Set([...secrets, ...handed.secretTexts]));
      const args = buildArgs(request, { tokamaHome: customHome ?? DEFAULT_TOKAMA_HOME, closedDirs, ownSetup, keepSecretNames, ...(mcp !== undefined && { mcp }) });
      if (!args.ok) {
        yield refused(scrubValues(args.error, secrets));
        return;
      }

      // The profile lets a command write the temp folder: a folder of this call's own, so a command cannot reach the engine's temp files.
      let tempDir: string;
      try {
        tempDir = realpathSync(mkdtempSync(join(tmpdir(), "tokama-codex-")));
      } catch (error) {
        yield refused(`could not make the call's temp folder: ${String(error)}`);
        return;
      }
      const cleanup = () => rmSync(tempDir, { recursive: true, force: true });
      if (signal.aborted) {
        cleanup();
        yield aborted;
        return;
      }
      // The runner's own stop (SIGTERM, then SIGKILL, to the group) is only the last resort behind `stopTree`.
      const backstop = new AbortController();
      const events = createAsyncQueue<AgentCallEvent>();
      // The connections' values, in each form, leave every text of the parser, an error included, before anything is cut.
      const parser = createStreamParser({ cwd: request.cwd, web: limits.web, servers: given, secrets: handed.secretTexts });
      const stderr: string[] = [];
      let pid: number | undefined;
      let reason: StopReason | undefined;
      let grace: TimerHandle | undefined;
      let stopped: Promise<void> | undefined;
      let finished = false;
      const stopTree = (why: StopReason) => {
        // Once the call has ended its pid may be another process's.
        if (stopped !== undefined || finished) return;
        reason ??= why;
        stopped = (pid === undefined ? Promise.resolve() : interruptTree(pid, { table, clock, graceMs: stopGraceMs }).then(() => undefined, () => undefined)).then(() => backstop.abort());
      };
      const onLine = (line: string, cut?: boolean) => {
        // A cut line is only the start of a JSON event: unreadable, not data.
        if (cut) return;
        parser.line(line).forEach(events.push);
        const state = parser.state();
        if (state.violation !== undefined) stopTree("violation");
        else if (state.fatal !== undefined) stopTree("fatal");
        else if (grace === undefined && (state.completed || state.failure !== undefined)) grace = clock.setTimeout(() => stopTree("after-result"), resultGraceMs);
      };
      const onAbort = () => stopTree("abort");
      signal.addEventListener("abort", onAbort, { once: true });
      const timer = clock.setTimeout(() => stopTree("timeout"), timeoutMs);

      const run = runner
        .run({
          command: { argv: [...command, ...args.value] },
          cwd: request.cwd,
          env: { ...secretEnv, ...extra, ...options.env, TMPDIR: tempDir },
          stdin: request.prompt,
          sweepOrphans: true,
          timeoutMs: timeoutMs + stopGraceMs + RUNNER_SLACK_MS,
          signal: backstop.signal,
          onSpawn: (spawned) => {
            pid = spawned;
            // Codex cannot take its shell away: with the shell off the agent still runs with it on.
            events.push({ type: "started", pid: spawned, ownSetup, access: { shell: true, web: limits.web, ...(!limits.shell && !plain && { shellForcedOn: true as const }) }, ...(extraNames.length > 0 && { envNames: extraNames }), ...(repoServersSkipped.length > 0 && { repoServersSkipped: [...repoServersSkipped] }), ...(ownServersLeftOut.length > 0 && { ownServersLeftOut: [...ownServersLeftOut] }) });
            // An abort that came while the process started.
            if (signal.aborted) stopTree("abort");
          },
          stdout: { onLine },
          stderr: {
            onLine: (line) => {
              stderr.push(line);
              if (stderr.length > STDERR_LINES) stderr.shift();
            },
          },
        })
        .then(
          (result) => {
            const end = endEvent(result, parser, stderr.join("\n"), reason, timeoutMs, request.cwd, ownSetup, plain);
            // Codex may repeat a value of a server's definition in its error: those never leave the call.
            return { ...(end.error !== undefined && secrets.size > 0 ? { ...end, error: scrubValues(end.error, secrets) } : end), ...sweepFields(result) };
          },
          (error: unknown) => failed(parser, scrubValues(`the call failed: ${String(error)}`, secrets), "crash"),
        )
        .then((end) => {
          finished = true;
          events.push(end);
          events.close();
        });
      try {
        yield* events;
      } finally {
        // The caller stopped reading before the end: the tree never outlives the call.
        if (!finished) stopTree("abort");
        await run;
        await stopped;
        cleanup();
        signal.removeEventListener("abort", onAbort);
        clock.clearTimeout(timer);
        if (grace !== undefined) clock.clearTimeout(grace);
      }
    },
  };
}

type EndEvent = Extract<AgentCallEvent, { type: "end" }>;

const UPDATE_CODEX = `Update Codex CLI (for example with \`${UPDATE_COMMAND}\`), then try again.`;

/** The call's end, marked when a line of its output was cut and the end does not already say so (the no-result failure does). */
function endEvent(result: RunResult, parser: StreamParser, stderr: string, reason: StopReason | undefined, timeoutMs: number, cwd: string, ownSetup: boolean, plain: boolean): EndEvent {
  // A plain call loads no config of the person's, so no note about "Use my own setup" fits its failure.
  const ended = endOf(result, parser, stderr, reason, timeoutMs, cwd, ownSetup);
  const end = plain ? ended : withConfigNote(ended, ownSetup);
  return result.kind === "finished" && result.stdoutCut && !end.error?.includes(LINE_CUT_EXPLANATION) ? { ...end, outputCut: true } : end;
}

/** An error that names the person's own config, its provider, or a model that is not there: it may be theirs, not Tokama's. A model named in passing ("the model's context window") is not one. */
const CONFIG_ERROR = /\bconfig(?:uration)?\b|unknown (?:configuration )?(?:field|variant|key)|\bprovider\b|\bmodel\b[^\n]{0,80}\b(?:not (?:available|found|supported)|unavailable|does not exist)\b/i;
export const OWN_CONFIG_NOTE = "Codex CLI loads your own config (~/.codex/config.toml).";
export const OWN_SETUP_OFF_NOTE = "Your Codex CLI setup is off for Tokama; if you sign in or choose a provider in its config, turn on 'Bring my Codex CLI setup' in Settings › AI CLIs.";

function withConfigNote(end: EndEvent, ownSetup: boolean): EndEvent {
  if (end.outcome !== "failed" || end.error === undefined) return end;
  if (ownSetup) {
    if (end.errorKind !== "crash" || !CONFIG_ERROR.test(end.error)) return end;
    return { ...end, error: `${end.error} ${OWN_CONFIG_NOTE}`.slice(0, ERROR_CHARS) };
  }
  // Off: a custom `model_provider` in config.toml is not loaded, so a login, key or model error may be the switch.
  if (end.errorKind !== "auth" && !(end.errorKind === "crash" && CONFIG_ERROR.test(end.error))) return end;
  return { ...end, error: `${end.error.slice(0, ERROR_CHARS - OWN_SETUP_OFF_NOTE.length - 1)} ${OWN_SETUP_OFF_NOTE}` };
}

function endOf(result: RunResult, parser: StreamParser, stderr: string, reason: StopReason | undefined, timeoutMs: number, cwd: string, ownSetup: boolean): EndEvent {
  const state = parser.state();
  if (result.kind === "not-started") {
    if (result.reason === "aborted") return { type: "end", outcome: "aborted", usage: NO_TOKENS };
    return failed(parser, `Codex CLI did not start: ${parser.scrub(result.message)}`, "crash", undefined, result.code === "ENOENT" && existsSync(cwd) ? "cli_missing" : undefined);
  }
  const { durationMs } = result;
  // What the call did that its step does not allow outranks anything the agent said after it.
  if (state.violation !== undefined) return failed(parser, state.violation, "crash", durationMs);
  // An error before the turn started fails the call, though the turn may have gone on and ended.
  if (state.fatal !== undefined) return failed(parser, `Codex CLI reported an error before the step started: ${state.fatal}`, classifyFailure(state.fatal), durationMs);
  // The turn ended: its result wins over a stop that came after it.
  if (state.completed) return { type: "end", outcome: "completed", usage: state.usage, ...modelUsageOf(state), durationMs };
  if (state.failure !== undefined) return failed(parser, state.failure, classifyFailure(state.failure), durationMs);
  if (reason === "abort") return { type: "end", outcome: "aborted", usage: NO_TOKENS, durationMs };
  if (reason === "timeout") return failed(parser, `timed out after ${timeoutMs} ms`, "timeout", durationMs);
  // A CLI too old for a setting Tokama passes exits at once, before any event, with this on its output.
  // With the person's own config loaded, an unknown setting is more likely theirs: show what Codex said.
  if (/unknown configuration field|unknown variant|unknown option|unexpected argument/i.test(stderr)) {
    const said = stderr.trim().split("\n")[0] ?? "";
    return failed(parser, ownSetup && said !== "" && !/unknown option|unexpected argument/i.test(said) ? said : UPDATE_CODEX, "crash", durationMs);
  }
  const exit = result.exitCode !== null ? `exit code ${result.exitCode}` : `signal ${result.signal ?? "unknown"}`;
  const lost = result.stdoutCut ? `Codex CLI ended without a result (${exit}): ${LINE_CUT_EXPLANATION}` : undefined;
  const said = state.lastError ?? lost ?? (stderr.trim() || `Codex CLI ended without a result (${exit})`);
  // A line too long to read cut the output, so the result may have been in it.
  const kind = classifyFailure(said);
  const unreadable = lost !== undefined && state.lastError === undefined && kind === "crash" ? "output_unreadable" : undefined;
  return failed(parser, said, kind, durationMs, unreadable);
}

/** Codex reports no model otherwise, so only a reroute names one: the call's tokens are then the target model's. */
function modelUsageOf(state: StreamState): { modelUsage?: Record<string, TokenUsage> } {
  return state.reroutedTo === undefined ? {} : { modelUsage: { [state.reroutedTo]: state.usage } };
}

function failed(parser: StreamParser, error: string, errorKind: AgentCallErrorKind, durationMs?: number, problem?: AgentCallProblem): EndEvent {
  return {
    type: "end",
    outcome: "failed",
    usage: parser.state().usage,
    ...modelUsageOf(parser.state()),
    error: parser.scrub(error).slice(0, ERROR_CHARS),
    errorKind,
    ...(problem !== undefined && { problem }),
    ...(durationMs !== undefined && { durationMs }),
  };
}
