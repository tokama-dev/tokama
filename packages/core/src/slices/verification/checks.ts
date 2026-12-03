// Check and setup commands Tokama runs itself in an item's worktree. Each command passes the
// command policy first, then runs through the process runner: in /bin/sh, with the allowlisted
// environment, its own process group and a timeout. The policy controls the command string only
// (which commands start, no shell syntax that escapes the allowlist), not the code those commands
// run: `pnpm test` runs whatever the worktree's scripts and config say. Output comes back as a
// capped tail; the raw output can go to a file the caller names, outside the worktree. The runner
// caps that file too: a huge output keeps its start and its end, with a mark where the middle was cut.
import { checkCommand, posixSh, type CommandDecision } from "../../kernel/command-policy/index.js";
import { MAX_LINE_CHARS, sweepFields, type ProcessRunner } from "../../kernel/process/index.js";
import { scrubTokens } from "../../kernel/text/index.js";

export type CheckOutcome =
  | "passed"
  | "failed"
  | "timed-out"
  /** The caller's signal stopped it, or fired before it started. */
  | "aborted"
  /** The command policy refused it; it did not run. */
  | "refused"
  /** The shell did not start. */
  | "not-started";

/** One command's result. Plain JSON, with no paths. */
export interface CheckResult {
  readonly command: string;
  readonly outcome: CheckOutcome;
  /** null when it did not run or a signal ended it. */
  readonly exitCode: number | null;
  readonly durationMs: number;
  /** The end of stdout and stderr, line by line in arrival order; the refusal for a refused command. */
  readonly output: string;
  /** Earlier output was dropped to stay within the cap. */
  readonly outputTruncated: boolean;
  /** Pids of processes the command started that still run after the sweep of leftovers; absent when none. */
  readonly leftRunning?: readonly number[];
  /** Why the sweep could not tell whether the command left a process running; absent when it could. */
  readonly sweepUnread?: string;
  /** How many processes the sweep stopped that the command left running; absent when none. */
  readonly stoppedRunning?: number;
  /** The program names of those processes (at most 5, distinct); absent when none was stopped. */
  readonly stoppedNames?: readonly string[];
}

export interface RunCommandOptions {
  /** The command policy's allowlist, e.g. `["pnpm test:*", "pnpm install"]`. */
  readonly rules: readonly string[];
  readonly cwd: string;
  readonly timeoutMs: number;
  /** Added to the allowlisted environment, e.g. `{ CI: "1" }`. */
  readonly env?: Readonly<Record<string, string>>;
  readonly signal?: AbortSignal;
  /** Characters of output kept in the result. Default: 16 000. */
  readonly outputCap?: number;
  /** Receives the full raw output (mode 0600). Never inside the worktree. */
  readonly outputFile?: string;
  /** Called with the shell's pid (and process group id) right after it started. */
  readonly onSpawn?: (pid: number) => void;
}

export const DEFAULT_OUTPUT_CAP = 16_000;

/** How long a setup command may run, in Try checks and in every item: an install can take a while. */
export const SETUP_LIMIT_MINUTES = 20;

const firstWord = (command: string) => command.trim().split(/\s+/)[0] ?? "";

/**
 * How Tokama runs a check or setup command it was given as text: the rule lets this one command
 * through (its pipe helpers too), and `CI=1` is set. Item steps and Try checks both use it.
 */
export function checkRunOptions(command: string, options: Pick<RunCommandOptions, "cwd" | "timeoutMs" | "signal" | "outputFile" | "outputCap" | "onSpawn">): RunCommandOptions {
  return { ...options, rules: [firstWord(command)], env: { CI: "1" } };
}

function refusal(decision: Exclude<CommandDecision, { allowed: true }>): string {
  return `refused by the command policy (${decision.reason}): ${decision.part}`;
}

/** How many characters of a line the runner cut stay in the output, after the note line. */
const CUT_LINE_KEPT_CHARS = 2000;

/** The note line that comes before the start of a line the runner cut. */
const CUT_LINE_NOTE = `[This line was longer than Tokama reads (${MAX_LINE_CHARS / (1024 * 1024)} Mi characters). Its first 2,000 characters follow; the rest was not read.]`;

/** Keeps the last `cap` characters of a stream of lines. */
function tail(cap: number) {
  const lines: string[] = [];
  let length = 0;
  let truncated = false;
  const add = (line: string) => {
    lines.push(line);
    length += line.length + 1;
    while (length > cap && lines.length > 1) {
      length -= lines.shift()!.length + 1;
      truncated = true;
    }
  };
  return {
    /** A line the runner cut becomes a note line and the start of the line. */
    push(line: string, cut = false) {
      if (!cut) return add(line);
      add(CUT_LINE_NOTE);
      // Scrubbed before the cut, so a secret across the cut point is not left half-known.
      const clean = scrubTokens(line);
      // A cut that lands between the two halves of a surrogate pair leaves the pair out.
      const high = clean.charCodeAt(CUT_LINE_KEPT_CHARS - 1);
      add(clean.slice(0, high >= 0xd800 && high <= 0xdbff ? CUT_LINE_KEPT_CHARS - 1 : CUT_LINE_KEPT_CHARS));
      truncated = true;
    },
    result() {
      // Secrets are scrubbed before the cut, so a cut inside one cannot leave a part the scrubber no longer knows.
      const text = scrubTokens(lines.join("\n"));
      return text.length > cap ? { output: text.slice(-cap), truncated: true } : { output: text, truncated };
    },
  };
}

/** Runs one command (a check or the setup command) if the command policy allows it. */
export async function runCommand(runner: ProcessRunner, command: string, options: RunCommandOptions): Promise<CheckResult> {
  const decision = checkCommand(command, options.rules, posixSh);
  if (!decision.allowed) {
    return { command, outcome: "refused", exitCode: null, durationMs: 0, output: refusal(decision), outputTruncated: false };
  }
  const output = tail(options.outputCap ?? DEFAULT_OUTPUT_CAP);
  const sink = { onLine: (line: string, cut?: boolean) => output.push(line, cut), ...(options.outputFile === undefined ? {} : { file: options.outputFile, capFile: true as const }) };
  const result = await runner.run({
    // The runner reads stdout and stderr from two pipes, and the order between two pipes is lost.
    // The shell points stderr at stdout's pipe, so the kernel keeps the order the command wrote in.
    command: { shell: `exec 2>&1\n${command}` },
    cwd: options.cwd,
    timeoutMs: options.timeoutMs,
    // A background process of a check or setup must not change the files after it ended.
    sweepOrphans: true,
    stdout: sink,
    ...(options.env === undefined ? {} : { env: options.env }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    ...(options.onSpawn === undefined ? {} : { onSpawn: options.onSpawn }),
  });
  if (result.kind === "not-started") {
    const outcome = result.reason === "aborted" ? "aborted" : "not-started";
    return { command, outcome, exitCode: null, durationMs: 0, output: result.message, outputTruncated: false };
  }
  const { output: text, truncated } = output.result();
  const outcome: CheckOutcome = result.timedOut
    ? "timed-out"
    : result.aborted
      ? "aborted"
      : result.exitCode === 0
        ? "passed"
        : "failed";
  return {
    command,
    outcome,
    exitCode: result.exitCode,
    durationMs: result.durationMs,
    output: text,
    outputTruncated: truncated || result.outputFileCut === true,
    ...sweepFields(result),
  };
}

/** Runs every command in order, each with its own timeout, and returns every result. */
export async function runChecks(runner: ProcessRunner, commands: readonly string[], options: Omit<RunCommandOptions, "outputFile">): Promise<CheckResult[]> {
  const results: CheckResult[] = [];
  for (const command of commands) results.push(await runCommand(runner, command, options));
  return results;
}

/**
 * The loop guards' `checksPass(timeoutMs, signal)`: true when every command passes within
 * `timeoutMs` in total. False for an empty list (a step without checks is never idle-stopped),
 * at the first failure, and once `signal` fires (the running command is stopped).
 */
export function checksPass(
  runner: ProcessRunner,
  commands: readonly string[],
  options: Omit<RunCommandOptions, "timeoutMs" | "signal" | "outputFile">,
): (timeoutMs: number, signal: AbortSignal) => Promise<boolean> {
  return async (timeoutMs, signal) => {
    if (commands.length === 0) return false;
    const deadline = Date.now() + timeoutMs;
    for (const command of commands) {
      const left = deadline - Date.now();
      if (left <= 0 || signal.aborted) return false;
      const result = await runCommand(runner, command, { ...options, timeoutMs: left, signal });
      if (result.outcome !== "passed") return false;
    }
    return true;
  };
}
