import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { createAsyncQueue } from "../../../kernel/async-queue/index.js";
import { systemClock, type Clock, type TimerHandle } from "../../../kernel/clock/index.js";
import { createGit } from "../../../kernel/git/index.js";
import { buildEnv, createProcessRunner, interruptTree, LINE_CUT_EXPLANATION, posixProcessTable, sweepFields, type ProcessRunner, type ProcessTable, type RunResult } from "../../../kernel/process/index.js";
import { READ_ONLY, type AgentRuntime } from "../../../kernel/ports/index.js";
import { checkSandboxSpec, isWithin, type SandboxCheck } from "../../../kernel/sandbox/index.js";
import type { AgentCallErrorKind, AgentCallEvent, AgentCallProblem, TokenUsage } from "../../../kernel/schemas/index.js";
import { buildArgs, COMMAND_LIST_PROBLEM, DEFAULT_TOKAMA_HOME, PLAIN_PROBLEM } from "./args.js";
import { CODEX_CLI_COMMAND } from "./command.js";
import { classifyFailure, createStreamParser, type StreamParser } from "./stream.js";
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
  /** The folders of every repo set up now, read at each call. Their environment files are closed to the call's commands. */
  readonly repoRoots?: () => readonly string[];
  /** Where the runtime says what it left out. Default: nowhere. */
  readonly log?: (message: string) => void;
  /** The process table the stop reads the CLI's tree from. Default: the system's. */
  readonly table?: ProcessTable;
  /** Whether this machine can run Codex CLI's sandbox for a call that does or does not edit. Default: checked through `runner`. */
  readonly sandboxCheck?: (edit: boolean, signal: AbortSignal, cwd: string) => Promise<SandboxCheck>;
}

const NO_TOKENS: TokenUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const STDERR_LINES = 20;
const ERROR_CHARS = 1_000;
const RESULT_GRACE_MS = 10_000;
const STOP_GRACE_MS = 3_000;
// How much longer than its own timeout the runner may hold the process before it stops it too.
const RUNNER_SLACK_MS = 30_000;

/** Why a call is stopped before the CLI ends it. */
type StopReason = "abort" | "timeout" | "violation" | "fatal" | "after-result";

/**
 * Drives `codex exec --json`: one call per launch, the prompt on stdin. Every request needs
 * `timeoutMs`: the runtime owns the call's timeout and reports it as a run failure. A step that
 * edits needs a `SandboxSpec` whose writable folder is the working directory.
 *
 * The CLI starts as a plain child (no daemon). A stop sends SIGINT first, then SIGKILL to every
 * process of the tree that is still there: Codex starts each sandboxed command in a group of its
 * own, which a plain group kill would not reach.
 */
export function createCodexCliRuntime(options: CodexCliOptions = {}): AgentRuntime {
  const command = options.command ?? [CODEX_CLI_COMMAND];
  const runner = options.runner ?? createProcessRunner();
  const clock = options.clock ?? systemClock;
  const resultGraceMs = options.resultGraceMs ?? RESULT_GRACE_MS;
  const stopGraceMs = options.stopGraceMs ?? STOP_GRACE_MS;
  const table = options.table ?? posixProcessTable;
  const childEnv = buildEnv(process.env, options.env);
  const home = childEnv["HOME"] ?? homedir();
  const customHome = options.tokamaHome === undefined ? undefined : resolve(options.tokamaHome);
  const tokamaHomeDir = customHome ?? join(home, ".tokama");
  const closedDirs = [...(options.closedDirs ?? []).map((dir) => resolve(dir)), resolve(childEnv["CODEX_HOME"] ?? join(home, ".codex"))];
  // A machine that can run the sandbox keeps doing so; only a pass is remembered, per profile and version.
  const passed = new Set<string>();
  const sandboxCheck =
    options.sandboxCheck ??
    ((edit: boolean, signal: AbortSignal, cwd: string) => checkCodexSandbox({ command, runner, ...(options.env !== undefined && { env: options.env }), edit, signal, cwd }));
  const refused = (error: string, problem?: AgentCallProblem): EndEvent => ({ type: "end", outcome: "failed", usage: NO_TOKENS, error, errorKind: "crash", ...(problem !== undefined && { problem }) });
  const aborted: EndEvent = { type: "end", outcome: "aborted", usage: NO_TOKENS };

  return {
    async *launch(request, signal) {
      if (request.timeoutMs === undefined) {
        yield refused("a Codex CLI call needs timeoutMs");
        return;
      }
      const timeoutMs = request.timeoutMs;
      const limits = request.limits ?? READ_ONLY;
      if (limits.commands.length > 0) {
        yield refused(COMMAND_LIST_PROBLEM);
        return;
      }
      // A call that must answer from its prompt alone (a helper) cannot be given a model without a shell.
      if (request.plain === true) {
        yield refused(PLAIN_PROBLEM);
        return;
      }
      // The shell is always on in Codex, so what holds a step is its profile. A step that edits must
      // say which folder it may write, and it must be the one the call runs in.
      if (limits.edit) {
        if (request.sandbox === undefined) {
          yield refused("Tokama did not give this call a sandbox, so it will not let Codex CLI edit files. This is a Tokama bug; please report it.");
          return;
        }
        const checked = checkSandboxSpec(request.sandbox, { cwd: request.cwd, tokamaHome: tokamaHomeDir });
        if (!checked.ok) {
          yield refused(`The sandbox for this step is not valid: ${checked.error}.`);
          return;
        }
      }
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
      const passKey = `${limits.edit}|${read.kind === "version" ? read.version : ""}`;
      if (!passed.has(passKey)) {
        // The stream never throws: a check that fails by throwing is a check that failed.
        const support = await sandboxCheck(limits.edit, signal, request.cwd).catch((error: unknown): SandboxCheck => ({ ok: false, problem: `Tokama could not check Codex CLI's sandbox: ${String(error).slice(0, ERROR_CHARS)}` }));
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

      let tempDir: string;
      try {
        tempDir = realpathSync(mkdtempSync(join(tmpdir(), "tokama-codex-")));
      } catch (error) {
        yield refused(`could not make the call's temp folder: ${String(error)}`);
        return;
      }
      const cleanup = () => rmSync(tempDir, { recursive: true, force: true });
      // The working directory of an item lies inside its repo, and the repo's own `.env` files are one `../` away.
      // Every configured repo is closed too: a command in one item must not read the `.env` of another repo.
      const repoRoot = await repoRootOf(runner, request.cwd);
      // A path with a glob character cannot be closed as a plain path. For the call's own repo the call is refused
      // (buildArgs says why); another repo with such a path is left out, and the engine's log says so.
      const others = (options.repoRoots?.() ?? []).map((root) => resolve(root)).filter((root) => root !== repoRoot);
      const skipped = others.filter((root) => GLOB_CHARS.test(root));
      for (const root of skipped) options.log?.(`Codex CLI: the environment files of the repo at ${root} are not closed to this call, because its path has a glob character (* ? [ ] { }).`);
      const envRoots = [...new Set([...(repoRoot === undefined ? [] : [repoRoot]), ...others.filter((root) => !GLOB_CHARS.test(root))])];
      // A read-only root inside the working folder would be writable with the rest of it under `:workspace`.
      const readOnlyRoots = limits.edit && request.sandbox !== undefined ? request.sandbox.readOnlyRoots.map((root) => resolve(root)).filter((root) => root !== resolve(request.cwd) && isWithin(root, resolve(request.cwd))) : [];
      const args = buildArgs(request, { tokamaHome: customHome ?? DEFAULT_TOKAMA_HOME, closedDirs, tempDir, ...(envRoots.length > 0 && { envRoots }), ...(readOnlyRoots.length > 0 && { readOnlyRoots }) });
      if (!args.ok) {
        cleanup();
        yield refused(args.error);
        return;
      }

      if (signal.aborted) {
        cleanup();
        yield aborted;
        return;
      }
      // The runner's own stop (SIGTERM, then SIGKILL, to the group) is only the last resort behind `stopTree`.
      const backstop = new AbortController();
      const events = createAsyncQueue<AgentCallEvent>();
      const parser = createStreamParser({ cwd: request.cwd, web: limits.web });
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
          env: { ...options.env, TMPDIR: tempDir },
          stdin: request.prompt,
          sweepOrphans: true,
          timeoutMs: timeoutMs + stopGraceMs + RUNNER_SLACK_MS,
          signal: backstop.signal,
          onSpawn: (spawned) => {
            pid = spawned;
            events.push({ type: "started", pid: spawned });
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
            const end = endEvent(result, parser, stderr.join("\n"), reason, timeoutMs, request.cwd);
            return { ...end, ...sweepFields(result) };
          },
          (error: unknown) => failed(parser, `the call failed: ${String(error)}`, "crash"),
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
        signal.removeEventListener("abort", onAbort);
        clock.clearTimeout(timer);
        if (grace !== undefined) clock.clearTimeout(grace);
        cleanup();
      }
    },
  };
}

/** The main checkout of the repo `cwd` is in (also when `cwd` is a linked worktree), or undefined when it is in no repo. */
async function repoRootOf(runner: ProcessRunner, cwd: string): Promise<string | undefined> {
  const dirs = await createGit({ runner }).gitDirs(cwd);
  if (!dirs.ok || basename(dirs.value.commonDir) !== ".git") return undefined;
  return dirname(dirs.value.commonDir);
}

const GLOB_CHARS = /[*?[\]{}]/;

type EndEvent = Extract<AgentCallEvent, { type: "end" }>;

const UPDATE_CODEX = `Update Codex CLI (for example with \`${UPDATE_COMMAND}\`), then try again.`;

/** The call's end, marked when a line of its output was cut and the end does not already say so (the no-result failure does). */
function endEvent(result: RunResult, parser: StreamParser, stderr: string, reason: StopReason | undefined, timeoutMs: number, cwd: string): EndEvent {
  const end = endOf(result, parser, stderr, reason, timeoutMs, cwd);
  return result.kind === "finished" && result.stdoutCut && !end.error?.includes(LINE_CUT_EXPLANATION) ? { ...end, outputCut: true } : end;
}

function endOf(result: RunResult, parser: StreamParser, stderr: string, reason: StopReason | undefined, timeoutMs: number, cwd: string): EndEvent {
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
  if (state.completed) return { type: "end", outcome: "completed", usage: state.usage, durationMs };
  if (state.failure !== undefined) return failed(parser, state.failure, classifyFailure(state.failure), durationMs);
  if (reason === "abort") return { type: "end", outcome: "aborted", usage: NO_TOKENS, durationMs };
  if (reason === "timeout") return failed(parser, `timed out after ${timeoutMs} ms`, "timeout", durationMs);
  // A CLI too old for a setting Tokama passes exits at once, before any event, with this on its output.
  if (/unknown configuration field|unknown variant|unknown option|unexpected argument/i.test(stderr)) return failed(parser, UPDATE_CODEX, "crash", durationMs);
  const exit = result.exitCode !== null ? `exit code ${result.exitCode}` : `signal ${result.signal ?? "unknown"}`;
  const lost = result.stdoutCut ? `Codex CLI ended without a result (${exit}): ${LINE_CUT_EXPLANATION}` : undefined;
  const said = state.lastError ?? lost ?? (stderr.trim() || `Codex CLI ended without a result (${exit})`);
  // A line too long to read cut the output, so the result may have been in it.
  const kind = classifyFailure(said);
  const unreadable = lost !== undefined && state.lastError === undefined && kind === "crash" ? "output_unreadable" : undefined;
  return failed(parser, said, kind, durationMs, unreadable);
}

function failed(parser: StreamParser, error: string, errorKind: AgentCallErrorKind, durationMs?: number, problem?: AgentCallProblem): EndEvent {
  return {
    type: "end",
    outcome: "failed",
    usage: parser.state().usage,
    error: parser.scrub(error).slice(0, ERROR_CHARS),
    errorKind,
    ...(problem !== undefined && { problem }),
    ...(durationMs !== undefined && { durationMs }),
  };
}
