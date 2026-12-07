import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { createAsyncQueue } from "../../../kernel/async-queue/index.js";
import { systemClock, type Clock, type TimerHandle } from "../../../kernel/clock/index.js";
import { createProcessRunner, findCli, LINE_CUT_EXPLANATION, sweepFields, type ProcessRunner, type RunResult } from "../../../kernel/process/index.js";
import { mcpOn, READ_ONLY, type AgentRuntime } from "../../../kernel/ports/index.js";
import type { AgentCallErrorKind, AgentCallEvent, AgentCallProblem, TokenUsage } from "../../../kernel/schemas/index.js";
import { buildArgs, userMessage } from "./args.js";
import { classifyFailure, createStreamParser, type StreamParser, type StreamState } from "./stream.js";
import { CLAUDE_CODE_COMMAND } from "./command.js";
import { scrubValues, withJsonForms } from "../../../kernel/text/index.js";
import { connectionServers, newCallPrefix, readMcpServers, sweepMcpConfigs, writeMcpConfig } from "./mcp-servers.js";
import { UPDATE_COMMAND } from "./version.js";

export interface ClaudeCodeOptions {
  /** argv that starts the CLI. Default: the first `claude` on the allowlisted PATH that is not an agent wrapper script. */
  readonly command?: readonly [string, ...string[]];
  /** Variables added to the allowlisted environment, e.g. for local-model routing. */
  readonly env?: Readonly<Record<string, string>>;
  readonly runner?: ProcessRunner;
  /** Timers for the stop after a result. Default: the system clock. */
  readonly clock?: Clock;
  /** How long the CLI may keep running after it reported its result. Default: 10 s. */
  readonly resultGraceMs?: number;
  /** Tokama's own folder, absolute: closed to the agent's file tools. Default: `~/.tokama`. */
  readonly tokamaHome?: string;
  /** Other absolute folders closed to the agent's file tools, e.g. the engine's socket and token folder. */
  readonly closedDirs?: readonly string[];
  /** Read at each call: false loads the repo's own setup only, not the person's. Default: true. */
  readonly ownSetup?: () => boolean;
  /** Read at each call: extra variables for the agent, under `env` and what the runtime forces; none for a plain call. */
  readonly extraEnv?: () => Readonly<Record<string, string>>;
  /** A folder of Tokama's own, private to it: the config file of a call's MCP servers is made in a new folder under it for the call and removed after. Absent: no call gets an MCP server. */
  readonly runDir?: string;
  /** The CLI's own global file, where the person's MCP servers are. Default: `.claude.json` in the CLI's config folder (`CLAUDE_CONFIG_DIR`, else the home folder). */
  readonly globalFile?: string;
}

/**
 * The account's own connectors (mail, drive, calendar) are MCP servers the CLI adds outside every settings
 * source and outside `--strict-mcp-config`; this switch is the only way to leave them out. A step gets MCP
 * servers only through its agent's switch, so they are always left out.
 */
const NO_ACCOUNT_CONNECTORS = { ENABLE_CLAUDEAI_MCP_SERVERS: "false" } as const;

/** The permission mode every call asks for; the CLI's start message names the one it runs in. */
const EXPECTED_MODE = "dontAsk";

const NO_TOKENS: TokenUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const STDERR_LINES = 20;
const ERROR_CHARS = 1_000;
const RESULT_GRACE_MS = 10_000;

/**
 * Drives `claude -p` headless: one call per launch, stream-json in and out. Every request needs
 * `timeoutMs`: the runtime owns the call's timeout and reports it as a run failure. Run it under
 * the execution slice's `agentCliGuardDefaults`, whose timeout is only a backstop.
 */
export function createClaudeCodeRuntime(options: ClaudeCodeOptions = {}): AgentRuntime {
  const runner = options.runner ?? createProcessRunner();
  const clock = options.clock ?? systemClock;
  const resultGraceMs = options.resultGraceMs ?? RESULT_GRACE_MS;
  // A relative path in a permission rule would mean the call's folder.
  const customHome = options.tokamaHome === undefined ? undefined : resolve(options.tokamaHome);
  const closedDirs = (options.closedDirs ?? []).map((dir) => resolve(dir));
  if (options.runDir !== undefined) sweepMcpConfigs(options.runDir);
  // The CLI reads its global file from the config folder of the call's own environment (an extra variable can set it), never the engine's.
  const globalFile = (env: Readonly<Record<string, string>>): string => options.globalFile ?? join(env["CLAUDE_CONFIG_DIR"] ?? homedir(), ".claude.json");
  // The CLI itself, never a wrapper script earlier on the PATH that adds flags of its own (a bypass flag, for one).
  const startCommand = (): { readonly command: readonly [string, ...string[]] } | { readonly problem: string } => {
    if (options.command !== undefined) return { command: options.command };
    const found = findCli(CLAUDE_CODE_COMMAND, { ...process.env, ...options.env });
    return "file" in found ? { command: [found.file] } : found;
  };

  return {
    resumes: true,
    async *launch(request, signal) {
      if (request.timeoutMs === undefined) {
        yield { type: "end", outcome: "failed", usage: NO_TOKENS, error: "a Claude Code call needs timeoutMs", errorKind: "crash" };
        return;
      }
      const timeoutMs = request.timeoutMs;
      const ownSetup = options.ownSetup?.() ?? false;
      const limits = request.limits ?? READ_ONLY;
      const start = startCommand();
      if ("problem" in start) {
        yield { type: "end", outcome: "failed", usage: NO_TOKENS, error: start.problem, errorKind: "crash" };
        return;
      }
      const command = start.command;
      // The servers of an agent with a shell whose MCP switch is on, in a file of this call that goes when the call ends.
      const mayUseMcp = mcpOn(limits) && request.plain !== true && options.runDir !== undefined;
      const wanted = request.connections ?? [];
      // Defence in depth: the workflow refuses a step with connections and no MCP switch earlier. A call that cannot carry them never starts, and nothing is written.
      if (wanted.length > 0 && !mayUseMcp) {
        yield { type: "end", outcome: "failed", usage: NO_TOKENS, error: "This step has connections, but its agent cannot use them here: Claude Code needs the shell and the MCP switch on, and the call must not be a plain one.", errorKind: "crash" };
        return;
      }
      // A connection's server is named with a random word of this call in front: no allow rule written before the call (the person's, the repo's) can name it, so only the ticked tools are allowed.
      const handed = connectionServers(wanted, newCallPrefix());
      if (!handed.ok) {
        yield { type: "end", outcome: "failed", usage: NO_TOKENS, error: handed.error, errorKind: "crash" };
        return;
      }
      const read = mayUseMcp && options.runDir !== undefined ? await readMcpServers({ globalFile: globalFile({ ...options.extraEnv?.(), ...options.env }), cwd: request.cwd, repoPath: request.repoPath, repoMcp: request.repoMcp }) : undefined;
      // A server of the person's own with a connection's id is left out: the connection's tools are the only ones under that name.
      const connectionIds = new Set(Object.values(handed.value.ids));
      const ownServersLeftOut = Object.keys(read?.servers ?? {}).filter((name) => connectionIds.has(name));
      const ownServers = Object.fromEntries(Object.entries(read?.servers ?? {}).filter(([name]) => !ownServersLeftOut.includes(name)));
      const mcp = options.runDir === undefined ? undefined : writeMcpConfig(options.runDir, { ...ownServers, ...handed.value.servers }, handed.value.secrets);
      if (mcp === undefined && Object.keys(handed.value.servers).length > 0) {
        yield { type: "end", outcome: "failed", usage: NO_TOKENS, error: "Tokama could not write the connections' private config file for this call.", errorKind: "crash" };
        return;
      }
      const repoServersSkipped = read?.skipped ?? [];
      const args = buildArgs(request, { ...(customHome !== undefined && { tokamaHome: customHome }), closedDirs, ownSetup, ...(mcp !== undefined && { mcp: { configFile: mcp.path, servers: mcp.servers.filter((name) => !Object.hasOwn(handed.value.servers, name)), connections: handed.value.tools, deniedTools: handed.value.denied } }) });
      if (!args.ok) {
        mcp?.remove();
        yield { type: "end", outcome: "failed", usage: NO_TOKENS, error: args.error, errorKind: "crash" };
        return;
      }
      // What Tokama sets itself wins over the person's extra variables.
      const forced = request.plain === true ? options.env : { ...options.env, ...NO_ACCOUNT_CONNECTORS };
      const extra = request.plain === true ? {} : (options.extraEnv?.() ?? {});
      const passed = Object.keys(extra).filter((name) => forced?.[name] === undefined);
      const runEnv = passed.length === 0 ? forced : { ...extra, ...forced };
      // Stops the call when the caller stops reading, and shortly after a result if the CLI
      // lingers, so the process tree never outlives the call.
      const stop = new AbortController();
      let grace: TimerHandle | undefined;
      const events = createAsyncQueue<AgentCallEvent>();
      // The connections' values, in each form, leave every text of the parser, an error included, before anything is cut.
      const secretForms = withJsonForms(handed.value.secrets);
      const parser = createStreamParser(request.cwd, undefined, new Set(mcp?.servers), secretForms);
      const stderr: string[] = [];
      let wrongMode = false;
      // The random server name of a connection is the call's own: the records and logs get the connection's id.
      const publicEvent = (event: AgentCallEvent): AgentCallEvent => {
        if (event.type !== "tool_call" || event.server === undefined) return event;
        const id = handed.value.ids[event.server];
        return id === undefined ? event : { ...event, server: id, name: `mcp__${id}__${event.name.slice(`mcp__${event.server}__`.length)}` };
      };
      const onLine = (line: string, cut?: boolean) => {
        // A cut line is only the start of a JSON event: unreadable, not data.
        if (cut) return;
        parser.line(line).map(publicEvent).forEach(events.push);
        const state = parser.state();
        if (grace === undefined && state.result !== undefined) grace = clock.setTimeout(() => stop.abort(), resultGraceMs);
        // Tokama asks for dontAsk and nothing else. Another mode means a wrapper or a setting added a flag: the call stops before the model runs a tool.
        if (!wrongMode && state.permissionMode !== undefined && state.permissionMode !== EXPECTED_MODE) {
          wrongMode = true;
          stop.abort();
        }
      };
      const run = runner
        .run({
          command: { argv: [...command, ...args.value] },
          cwd: request.cwd,
          ...(runEnv !== undefined && { env: runEnv }),
          stdin: userMessage(request.prompt),
          sweepOrphans: true,
          timeoutMs,
          signal: AbortSignal.any([signal, stop.signal]),
          onSpawn: (pid) => events.push({ type: "started", pid, ownSetup, access: { shell: limits.shell, web: limits.web }, ...(passed.length > 0 && { envNames: passed }), ...(repoServersSkipped.length > 0 && { repoServersSkipped: [...repoServersSkipped] }), ...(ownServersLeftOut.length > 0 && { ownServersLeftOut }) }),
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
            const end = endEvent(result, parser, stderr.join("\n"), signal, timeoutMs, request.cwd, !ownSetup && request.plain !== true);
            // The CLI may repeat a bad definition in its error: the servers' own values never leave the call. The call's random server names go back to the connection ids.
            const named = end.error === undefined ? end : { ...end, error: Object.entries(handed.value.ids).reduce((text, [name, id]) => text.split(name).join(id), end.error) };
            return { ...(named.error !== undefined && mcp !== undefined ? { ...named, error: scrubValues(named.error, mcp.secrets) } : named), ...sweepFields(result) };
          },
          (error: unknown) => failed(parser.state(), parser.scrub(`the call failed: ${String(error)}`), "crash"),
        )
        .then((end) => {
          events.push(end);
          events.close();
        });
      try {
        yield* events;
      } finally {
        stop.abort();
        await run;
        mcp?.remove();
        if (grace !== undefined) clock.clearTimeout(grace);
      }
    },
  };
}

type EndEvent = Extract<AgentCallEvent, { type: "end" }>;

const UPDATE_CLAUDE = `Update Claude Code (for example with \`${UPDATE_COMMAND}\`), then try again.`;

/** The call's end, marked when a line of its output was cut and the end does not already say so (the no-result failure does). */
function endEvent(result: RunResult, parser: StreamParser, stderr: string, signal: AbortSignal, timeoutMs: number, cwd: string, ownSetupOff: boolean): EndEvent {
  const end = withOffNote(endOf(result, parser, stderr, signal, timeoutMs, cwd), ownSetupOff);
  return result.kind === "finished" && result.stdoutCut && !end.error?.includes(LINE_CUT_EXPLANATION) ? { ...end, outputCut: true } : end;
}

export const OWN_SETUP_OFF_NOTE = "Your Claude Code setup is off for Tokama; if you sign in through its settings, turn on 'Bring my Claude Code setup' in Settings › AI CLIs.";

/** A login or key error with the person's own setup off: a login kept in their settings.json (`env`, `apiKeyHelper`) is not loaded, so the cause may be the switch. */
function withOffNote(end: EndEvent, ownSetupOff: boolean): EndEvent {
  if (!ownSetupOff || end.outcome !== "failed" || end.errorKind !== "auth" || end.error === undefined) return end;
  return { ...end, error: `${end.error.slice(0, ERROR_CHARS - OWN_SETUP_OFF_NOTE.length - 1)} ${OWN_SETUP_OFF_NOTE}` };
}

function endOf(result: RunResult, parser: StreamParser, stderr: string, signal: AbortSignal, timeoutMs: number, cwd: string): EndEvent {
  const state = parser.state();
  if (result.kind === "not-started") {
    if (result.reason === "aborted") return { type: "end", outcome: "aborted", usage: NO_TOKENS };
    return failed(state, `Claude Code did not start: ${parser.scrub(result.message)}`, "crash", undefined, result.code === "ENOENT" && existsSync(cwd) ? "cli_missing" : undefined);
  }
  const { durationMs } = result;
  // Checked before the result: a call that started in another mode may have run tools without the rules Tokama asked for.
  if (state.permissionMode !== undefined && state.permissionMode !== EXPECTED_MODE) {
    return failed(state, `Claude Code started in permission mode "${parser.scrub(state.permissionMode)}", not "${EXPECTED_MODE}", so Tokama stopped the step. Something that starts Claude Code, such as a wrapper script earlier on the PATH, adds its own flags. Put the real claude first on the PATH, then retry the step.`, "crash", durationMs);
  }
  // A result that arrived first wins over a stop or timeout that came after it.
  if (state.result !== undefined) {
    if (!state.result.isError) return { type: "end", outcome: "completed", ...ending(state), durationMs };
    const subtype = state.result.subtype !== undefined && state.result.subtype !== "success" ? state.result.subtype : undefined;
    const words = state.result.text || state.assistantError?.text || stderr.trim();
    const said = subtype === undefined ? words || "Claude Code reported an error" : words ? `${words} (${subtype})` : subtype;
    return failed(state, parser.scrub(said), classifyFailure(state, stderr), durationMs);
  }
  if (result.aborted || signal.aborted) return { type: "end", outcome: "aborted", ...ending(state), durationMs };
  if (result.timedOut) return failed(state, `timed out after ${timeoutMs} ms`, "timeout", durationMs);
  // A CLI too old for a flag Tokama passes (`--safe-mode`, `--restricted`) exits at once with this on stderr.
  if (/unknown option/i.test(stderr)) return failed(state, UPDATE_CLAUDE, "crash", durationMs);
  const exit = result.exitCode !== null ? `exit code ${result.exitCode}` : `signal ${result.signal ?? "unknown"}`;
  const lost = result.stdoutCut ? `Claude Code ended without a result (${exit}): ${LINE_CUT_EXPLANATION}` : undefined;
  const said = state.assistantError?.text || lost || stderr.trim() || `Claude Code ended without a result (${exit})`;
  // A line too long to read cut the output, so the result may have been in it.
  const kind = classifyFailure(state, stderr);
  const unreadable = lost !== undefined && !state.assistantError?.text && kind === "crash" ? "output_unreadable" : undefined;
  return failed(state, parser.scrub(said), kind, durationMs, unreadable);
}

function failed(state: StreamState, error: string, errorKind: AgentCallErrorKind, durationMs?: number, problem?: AgentCallProblem): EndEvent {
  return {
    type: "end",
    outcome: "failed",
    ...ending(state),
    error: error.slice(0, ERROR_CHARS),
    errorKind,
    ...(problem !== undefined && { problem }),
    ...(durationMs !== undefined && { durationMs }),
  };
}

function ending(state: StreamState) {
  return {
    usage: state.usage,
    ...(state.modelUsage !== undefined && { modelUsage: state.modelUsage }),
    ...(state.costUsd !== undefined && { costUsd: state.costUsd }),
    ...(state.sessionId !== undefined && { sessionId: state.sessionId }),
  };
}
