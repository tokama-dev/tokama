// The live log of an attempt, written while it runs: `lines.jsonl` beside the attempt's
// transcript. Three parts. The line log appends lines, numbers them and counts what ran. The
// agent mapper turns an agent call's events into lines (the commands it runs and how they end,
// the files it reads and changes, its words). The event mapper turns what Tokama recorded in the
// item's log (an attempt started, a check ended, a question opened) into lines. Every line is
// cleaned once, in the line log, so no mapper can save a control sequence.
import { closeSync, openSync, readSync, statSync } from "node:fs";
import { appendTextSync, readTextTail } from "../../kernel/fs-safe/index.js";
import {
  type AgentCallEvent,
  type DecisionId,
  type DecisionKind,
  type ItemEventBody,
  type LogLine,
  LogLineSchema,
  MAX_ATTEMPT_CHECKS,
  MAX_ATTEMPT_LINES,
  MAX_LINE_CHARS,
  type Ran,
  REPLY_ID,
  type StepId,
  terminalText,
} from "../../kernel/schemas/index.js";
import { cutText, isUserDataPath, scrubTokens } from "../../kernel/text/index.js";
import { commandPaths, labelText, redactPaths, toolSubject } from "../execution/index.js";

/**
 * What a line of the agent's own call reached, for the counts of what ran; it is counted and never
 * saved in the line. `file`: a path the call names, `opened` when the call is a Read of it, `system`
 * when a path outside the worktree is no user data (temp, system, the CLI's own file). `command`: a
 * command that names a path in the user's own data outside the worktree.
 */
export type Reached = { readonly file: string; readonly opened: boolean; readonly system?: boolean } | { readonly command: "outside" };

type SavedLine = Omit<LogLine, "seq" | "at">;

/** A line before it has a number and a time. */
export type LineInput = SavedLine & { readonly reached?: Reached };

export interface LineLog {
  /** Saves a line and returns its `seq`; 0 when the line was not saved. `at` defaults to now. */
  add(input: LineInput, at?: number): number;
  /** What the lines so far ran. */
  ran(): Ran;
  last(): number;
}

export interface LineLogOptions {
  readonly path: string;
  readonly now: () => number;
  /** Called after each saved line with its `seq`. */
  readonly onSaved?: (seq: number) => void;
  readonly log?: (message: string) => void;
}

/** How much of the end of a saved log is read to find its lines. */
const READ_TAIL_BYTES = 1024 * 1024;

/** The valid lines in the text of a saved log; a line that does not parse is left out. */
function parseLines(text: string): LogLine[] {
  const lines: LogLine[] = [];
  for (const entry of text.split("\n")) {
    if (entry === "") continue;
    try {
      const parsed = LogLineSchema.safeParse(JSON.parse(entry));
      if (parsed.success) lines.push(parsed.data);
    } catch {
      // A line cut in the middle (the read starts in it, or the write was cut short).
    }
  }
  return lines;
}

/**
 * The lines of a saved log with a `seq` above `after`, oldest first, at most the newest `limit` of
 * them, and the highest `seq` in the file. Only the end of the file is read. A missing file has no lines.
 */
export async function readLines(path: string, after: number, limit: number): Promise<{ readonly lines: LogLine[]; readonly last: number }> {
  const read = await readTextTail(path, { maxBytes: READ_TAIL_BYTES, maxLines: Number.MAX_SAFE_INTEGER, countLinesUpTo: 0 });
  if (!read.ok) return { lines: [], last: 0 };
  const all = parseLines(read.value.text);
  return { lines: all.filter((line) => line.seq > after).slice(-limit), last: all.at(-1)?.seq ?? 0 };
}

/** The highest `seq` in a saved log, read at once; 0 when there is no file or no readable line. */
function lastSeqSync(path: string): number {
  try {
    const size = statSync(path).size;
    const handle = openSync(path, "r");
    try {
      const length = Math.min(size, 64 * 1024);
      const buffer = Buffer.alloc(length);
      readSync(handle, buffer, 0, length, size - length);
      return parseLines(buffer.toString("utf8")).at(-1)?.seq ?? 0;
    } finally {
      closeSync(handle);
    }
  } catch {
    return 0;
  }
}

/** The text of a line as it is saved: no control sequences, no secrets, one length. */
const cleanText = (text: string): string => cutText(scrubTokens(terminalText(text)).replace(/\s+$/, ""), MAX_LINE_CHARS);

/**
 * A log file of this attempt that exists already (the engine restarted) keeps its lines: the
 * numbers go on from its last one.
 */
export function createLineLog(options: LineLogOptions): LineLog {
  let seq = lastSeqSync(options.path);
  let ok = true;
  // A file that holds the notice already (the engine restarted) does not get a second one.
  let full = seq > MAX_ATTEMPT_LINES;
  const counts = { commands: 0, questions: 0, errors: 0, outsideCommands: 0 };
  const files = new Set<string>();
  const opened = new Set<string>();
  const outside = new Set<string>();

  const count = (input: SavedLine, reached: Reached | undefined) => {
    if (input.kind === "run") counts.commands++;
    else if (input.kind === "ask") counts.questions++;
    else if (input.kind === "error") counts.errors++;
    else if (input.kind === "edit" && input.ref?.tab === "diff" && input.ref.path !== undefined) files.add(input.ref.path);
    if (reached === undefined) return;
    if ("command" in reached) counts.outsideCommands++;
    else {
      if (reached.opened) opened.add(reached.file);
      if (OUTSIDE.test(reached.file) && reached.system !== true) outside.add(reached.file);
    }
  };

  const write = (input: SavedLine, at: number): number => {
    seq++;
    const line: LogLine = { ...input, seq, at, text: cleanText(input.text) };
    const saved = appendTextSync(options.path, `${JSON.stringify(line)}\n`);
    if (!saved.ok) {
      ok = false;
      options.log?.(`the log of an attempt stopped: ${saved.error.message}`);
      return 0;
    }
    options.onSaved?.(seq);
    return seq;
  };

  return {
    add({ reached, ...input }, at = options.now()) {
      // Counted before the limits below: a log that is full or stopped still knows what the agent reached.
      count(input, reached);
      if (!ok) return 0;
      if (seq >= MAX_ATTEMPT_LINES) {
        if (full) return 0;
        full = true;
        return write({ by: "tokama", kind: "event", text: "The log is full. Later lines are not saved here; the transcript file has them." }, at);
      }
      return write(input, at);
    },
    ran: () => ({ commands: counts.commands, files: files.size, questions: counts.questions, errors: counts.errors, read: opened.size, outsideFiles: outside.size, outsideCommands: counts.outsideCommands }),
    last: () => seq,
  };
}

// ---- the agent's own lines ----------------------------------------------------------------

const READ_TOOLS = new Set(["Read", "LS"]);
const SEARCH_TOOLS = new Set(["Grep", "Glob"]);
const OUTSIDE = /^outside:[0-9a-f]+$/;
const OUTSIDE_WORDS = "a file outside the worktree";
const MAX_COMMAND_CHARS = 600;
const MAX_LABEL_CHARS = 300;
// `/bin/zsh -c 'pnpm test'`: how Codex CLI writes the command it ran. The shell is not the command.
const SHELL_WRAPPER = /^(?:\/[\w./-]+\/)?(?:ba|z|da|k)?sh\s+-l?c\s+(['"])([\s\S]*)\1$/;

/** The command as the agent meant it, with the shell Codex CLI wraps it in taken off and paths outside the worktree left out. */
export function commandText(command: string): string {
  const inner = SHELL_WRAPPER.exec(command.trim())?.[2] ?? command;
  return cutText(redactPaths(inner.trim()), MAX_COMMAND_CHARS);
}

/**
 * Whether a command names a path in the user's own data: `~/…` or a path under a folder of other
 * users, mounted disks or servers. A path of the system or of a tool (`/usr/bin/git`, `/tmp/x`), a
 * regex or an ID with slashes (`sed -n '/start/,/^}/p'`, `/api/v1/orders`) and the `=~` of a query
 * are no such path. This is a name in the command, not proof that a file was read.
 */
function namesOutside(command: string): boolean {
  const inner = (SHELL_WRAPPER.exec(command.trim())?.[2] ?? command).trim();
  return commandPaths(inner).some((path) => isUserDataPath(path));
}

type ToolCall = Extract<AgentCallEvent, { type: "tool_call" }>;
type ToolResult = Extract<AgentCallEvent, { type: "tool_result" }>;

const QUOTED = /"(?:[^"\\]|\\.)*"|'[^']*'/g;
// `2>&1`, `>&2`, `&>file`: the `&` is no separator.
// The digit runs are bounded, so a long run of digits stays linear.
const REDIRECT_AMPERSAND = /\d{0,3}[<>]{1,2}&\d{0,3}-?|&>>?/g;
const SEPARATORS = /[|;&\n]+/;
// Words that come before the program of a part: shell keywords, function braces and wrappers.
const SKIPPED_WORDS = new Set(["if", "then", "else", "elif", "fi", "for", "while", "until", "do", "done", "{", "}", "!", "sudo", "env", "time", "command", "exec", "nohup", "nice", "timeout", "xargs"]);
// A function head (`q(){`, `q()`), a variable assignment, a flag or a number (`timeout 30`, `xargs -I{}`) before the program.
const SKIPPED_TOKEN = /^(?:[\w-]+\(\)\{?|[A-Za-z_]\w*=.*|-.*|\d+[smhd]?)$/;
const ERRNO_LINE = /^([\w.+-]+): .*: (?:No such file or directory|Permission denied|Not a directory|Is a directory|Operation not permitted)\s*$/;
const SHELL_NOT_FOUND = /^(?:ba|z|da|k)?sh: (?:command not found: |.*: command not found\s*$)/;

// The failure summary of each test runner, with the count of failures never 0 (`# fail 0` is a pass).
// `node`: the TAP format (`# fail 1`) and the spec format of current Node (`ℹ fail 1`, `✖ failing tests:`).
const TEST_FAILURES: Record<string, RegExp> = {
  node: /^(?:[#ℹ] fail [1-9]\d*|✖ failing tests:)$/,
  vitest: /^Test(?:s| Files| Suites):?\s.*?(?<![\d.])[1-9]\d* failed\b/,
  pytest: /^(?:=+ )?(?:\d+ \w+, )*[1-9]\d* failed\b.* in \d/,
  go: /^(?:FAIL\b|--- FAIL: )/,
  // A package script may run any runner and print other `FAIL` lines (jest's file lines): only go's own forms count.
  "go-script": /^(?:FAIL\t|--- FAIL: )/,
  cargo: /^test result: FAILED\./,
};
const SCRIPT_RUNNERS = ["node", "vitest", "pytest", "go-script", "cargo"];
// Runner words a package manager or `npx` hands the command to, and the runner each one is.
const RUNNER_WORDS: Record<string, string> = { vitest: "vitest", jest: "vitest", pytest: "pytest", "py.test": "pytest" };
const PACKAGE_RUNNERS = new Set(["pnpm", "npm", "yarn", "bun", "npx", "pnpx", "bunx"]);
const TEST_SCRIPT = /^(?:t|test(?::[\w:-]+)?)$/;

/** The test runners one part of a command runs: its program and the words after it. `pnpm test` runs whichever runner the package names, so it stands for all of them. */
function runnersOf(program: string, rest: readonly string[]): string[] {
  const own = RUNNER_WORDS[program];
  if (own !== undefined) return [own];
  if (program === "node" || program === "tsx") return rest.includes("--test") ? ["node"] : [];
  if (program === "go" || program === "cargo") return rest.includes("test") ? [program] : [];
  if (program.startsWith("python") || program === "uv" || program === "poetry") return rest.includes("pytest") ? ["pytest"] : [];
  if (!PACKAGE_RUNNERS.has(program)) return [];
  const named = rest.flatMap((token) => RUNNER_WORDS[token] ?? []);
  if (rest.includes("--test") && (rest.includes("tsx") || rest.includes("node"))) named.push("node");
  return rest.some((token) => TEST_SCRIPT.test(token)) ? [...named, ...SCRIPT_RUNNERS] : named;
}

/** The parts of a command outside quotes (split at `|`, `;`, `&`, a new line), the program each one runs, and the test runners among them. */
function commandParts(command: string): { count: number; programs: Set<string>; runners: Set<string> } {
  const inner = SHELL_WRAPPER.exec(command.trim())?.[2] ?? command;
  const parts = inner.replace(QUOTED, "").replace(REDIRECT_AMPERSAND, "").split(SEPARATORS).filter((part) => part.trim() !== "");
  const programs = new Set<string>();
  const runners = new Set<string>();
  for (const part of parts) {
    const tokens = part
      .trim()
      .split(/\s+/)
      .map((token) => token.replace(/^[({!]+|^\$\(/, ""));
    const at = tokens.findIndex((token) => token !== "" && !SKIPPED_WORDS.has(token) && !SKIPPED_TOKEN.test(token));
    const word = tokens[at];
    if (word === undefined) continue;
    const program = word.slice(word.lastIndexOf("/") + 1);
    programs.add(program);
    for (const runner of runnersOf(program, tokens.slice(at + 1))) runners.add(runner);
  }
  return { count: parts.length, programs, runners };
}

/** Whether a line of output is the error line of a program the command ran. Each marker belongs to its program. */
function isErrorLine(line: string, programs: ReadonlySet<string>, runners: ReadonlySet<string>): boolean {
  const runs = (...names: string[]) => names.some((name) => programs.has(name));
  if (runners.size > 0 && [...runners].some((runner) => TEST_FAILURES[runner]?.test(line))) return true;
  if (SHELL_NOT_FOUND.test(line)) return true;
  if (/^ERROR: /.test(line)) return runs("az", "gcloud");
  if (/^fatal: /.test(line)) return runs("git");
  if (/^Traceback \(most recent call last\)/.test(line)) return runs("python", "python3", "pip", "az");
  if (/^curl: \(\d+\)/.test(line)) return runs("curl");
  const errno = ERRNO_LINE.exec(line);
  return errno !== null && programs.has(errno[1] ?? "");
}

/**
 * Whether a command failed, the one rule for the log's lines and for what the attempt ran. Its
 * exit code or the CLI's error flag says so. A command of several parts (`a | b`, `a; b`, `a && b`,
 * `a || b`) ends with the exit code of its last part, so a part that failed can leave 0: there the
 * output decides, when a line of it is the error line of a program the command runs or the failure
 * summary of a test runner it runs (`node --test`, vitest, jest, pytest, go, cargo, `pnpm test`). A `|` inside
 * quotes (a grep pattern, a query) is no part. Both CLIs hand over stdout and stderr as one text.
 */
export function commandFailed(command: string, result: ResultFacts): boolean {
  return result.isError === true || (result.exitCode !== undefined && result.exitCode !== 0) || decidingLine(command, result) !== undefined;
}

type ResultFacts = Pick<ToolResult, "isError" | "exitCode" | "output" | "tail">;

/** The line of the output, its head and its end, that makes a command of several parts fail although it exited 0; undefined when no line does. */
function decidingLine(command: string, result: Pick<ToolResult, "output" | "tail">): string | undefined {
  if (result.output === undefined && result.tail === undefined) return undefined;
  const { count, programs, runners } = commandParts(command);
  if (count < 2) return undefined;
  // The first lines hold the error line of a tool (`az`, `git`, `curl`…); a test summary is at the end. The end is read for the summaries only: a long query result or log can hold any error words.
  for (const line of result.output?.split("\n") ?? []) {
    const trimmed = line.trim();
    if (isErrorLine(trimmed, programs, runners)) return trimmed;
  }
  for (const line of result.tail?.split("\n") ?? []) {
    const trimmed = line.trim();
    if ([...runners].some((runner) => TEST_FAILURES[runner]?.test(trimmed))) return trimmed;
  }
  return undefined;
}

/** The saved head with the deciding line after it. The head is cut first, so the row still fits one line's length and keeps the deciding line. */
function withReason(head: string, why: string): string {
  const reason = cutText(why, MAX_LINE_CHARS / 2);
  if (head === "") return reason;
  const gap = "\n…\n";
  return `${cutText(head, MAX_LINE_CHARS - reason.length - gap.length)}${gap}${reason}`;
}

/** The files an edit call changes, as the runtime recorded them: relative paths, `outside:<hash>` for the rest. */
function editedPaths(call: ToolCall): string[] {
  const changes = call.input["changes"];
  // Codex CLI: `update:src/a.ts,add:b.ts`.
  if (typeof changes === "string") return changes.split(",").filter((entry) => entry !== "").map((entry) => entry.slice(entry.indexOf(":") + 1));
  const subject = toolSubject(call.input);
  return subject === undefined ? [] : [subject];
}

export interface AgentLines {
  /** Saves the lines this event stands for. */
  event(event: AgentCallEvent): void;
}

/** What the lines of one agent call need: the log to write to, and a clock for how long a command ran. */
export function createAgentLines(log: Pick<LineLog, "add">, now: () => number): AgentLines {
  // `edits`: the files of an edit call. They are written when the call ends without failing, so a
  // failed edit (the text to replace was not found) is no changed file and has no Diff link.
  const running = new Map<string, { readonly seq: number; readonly startedAt: number; readonly name: string; readonly command?: string; readonly edits?: readonly string[] }>();

  const call = (event: ToolCall) => {
    if (event.kind === "command") {
      const at = now();
      const command = toolSubject(event.input) ?? event.name;
      const seq = log.add({ by: "agent", kind: "run", text: commandText(command), ...(namesOutside(command) && { reached: { command: "outside" as const } }) }, at);
      running.set(event.id, { seq, startedAt: at, name: event.name, command });
      return;
    }
    if (event.kind === "edit") {
      running.set(event.id, { seq: 0, startedAt: now(), name: event.name, edits: editedPaths(event) });
      return;
    }
    running.set(event.id, { seq: 0, startedAt: now(), name: event.name });
    const subject = toolSubject(event.input);
    const path = subject === undefined ? undefined : OUTSIDE.test(subject) ? OUTSIDE_WORDS : subject;
    // A Read opens the file it names; a listing or a search of a path outside the worktree is counted as outside only.
    const reached = (opened: boolean) => (subject !== undefined && (opened || OUTSIDE.test(subject)) ? { reached: { file: subject, opened, ...(event.notUserData === true && { system: true }) } } : {});
    if (READ_TOOLS.has(event.name)) return void log.add({ by: "agent", kind: "read", text: path ?? event.name, ...reached(event.name === "Read") });
    if (SEARCH_TOOLS.has(event.name)) {
      const pattern = event.input["pattern"];
      return void log.add({ by: "agent", kind: "read", text: `search ${typeof pattern === "string" ? JSON.stringify(cutText(pattern, 120)) : (path ?? event.name)}`, ...reached(false) });
    }
    const target = event.input["url"] ?? event.input["query"];
    const label = typeof target === "string" ? `${event.name} ${target}` : event.name;
    log.add({ by: "agent", kind: "other", text: labelText(cutText(label, MAX_LABEL_CHARS)) });
  };

  const result = (event: ToolResult) => {
    const started = running.get(event.id);
    running.delete(event.id);
    if (started === undefined) return;
    const durationMs = Math.max(0, now() - started.startedAt);
    if (started.command !== undefined) {
      const failed = commandFailed(started.command, event);
      // An exit 0 that the output turns into a failure shows the line that decided it, when the saved head does not hold it.
      const why = failed && event.isError !== true && (event.exitCode === undefined || event.exitCode === 0) ? decidingLine(started.command, event) : undefined;
      const head = event.output ?? "";
      const inHead = why === undefined ? -1 : head.split("\n").findIndex((line) => line.trim() === why);
      const text = why === undefined || inHead !== -1 ? head : withReason(head, why);
      // The row folds to the lines from the deciding one, so it shows why the command counts as failed.
      const decides = why === undefined ? undefined : inHead !== -1 ? inHead : text.split("\n").length - 1;
      log.add({
        by: "agent",
        kind: failed ? "error" : "run_end",
        text,
        ...(decides !== undefined && { decides }),
        ...(started.seq > 0 && { of: started.seq }),
        ...(event.exitCode !== undefined && { exitCode: event.exitCode }),
        durationMs,
        ...(event.more !== undefined && { more: event.more }),
      });
      return;
    }
    if (commandFailed("", event)) return void log.add({ by: "agent", kind: "error", text: `${started.name} failed${event.output === undefined ? "" : `\n${event.output}`}` });
    for (const path of started.edits ?? []) {
      const outside = OUTSIDE.test(path);
      log.add({ by: "agent", kind: "edit", text: outside ? OUTSIDE_WORDS : path, ...(!outside && { ref: { tab: "diff" as const, path } }) });
    }
  };

  return {
    event(event) {
      if (event.type === "text") {
        if (event.text.trim() !== "") log.add({ by: "agent", kind: "say", text: event.text });
      } else if (event.type === "tool_call") call(event);
      else if (event.type === "tool_result") result(event);
    },
  };
}

// ---- Tokama's lines -----------------------------------------------------------------------

/** The time as the lines write it: `6 s`, `2 m 48 s`. */
export function secondsText(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  return total < 60 ? `${total} s` : `${Math.floor(total / 60)} m ${total % 60} s`;
}

const WHY_WORDS: Record<string, string> = {
  checks_failed: "checks failed",
  setup_failed: "setup failed",
  changes_requested: "the reviewer asked for changes",
  your_note: "your note",
};

/** What the event mapper needs from the item as it stands after the event was recorded. */
export interface EventContext {
  /** The newest attempt of a step. */
  readonly attemptOf: (stepId: StepId) => number | undefined;
  /** The step an open decision belongs to. */
  readonly stepOfDecision: (decisionId: DecisionId) => StepId | undefined;
  /** Whether the decision asked about the findings: its reply is a follow-up question. */
  readonly isFollowUp?: (decisionId: DecisionId) => boolean;
  /** How many checks (not the setup) the attempt has recorded, the one just recorded included. */
  readonly checkCount: (stepId: StepId, attempt: number) => number;
}

export interface EventLine {
  readonly stepId: StepId;
  readonly attempt: number;
  readonly line: LineInput;
}

const DECISION_WORDS: Partial<Record<DecisionKind, string>> = {
  plan_approval: "Waiting for your answer on the plan",
  cloud_summary: "Waiting for your answer before code goes to a cloud agent",
  outside_change: "Waiting for your answer on a change made outside Tokama",
  after_failure: "Waiting for your answer after a failure",
  budget: "Waiting for your answer on a budget limit",
  tamper: "Waiting for your answer on a change to Tokama's own files",
};

/** The line Tokama writes for one thing it recorded in the item's log; undefined for events that need none. */
export function linesForEvent(event: ItemEventBody, context: EventContext): EventLine[] {
  const tokama = (stepId: StepId, attempt: number, line: Omit<LineInput, "by">): EventLine => ({ stepId, attempt, line: { by: "tokama", ...line } });
  switch (event.type) {
    case "attempt_started": {
      // The run after a question says it carries the engineer's answer, and in which session.
      const why =
        event.reply?.followUp === true
          ? ` · your follow-up · ${event.reply.sameSession ? "same session" : "new session, with the findings and your question"}`
          : event.reply !== undefined
          ? ` · your answer · ${event.reply.sameSession ? "same session" : "new session, with your answer"}`
          : event.why === undefined || event.why === "first"
            ? ""
            : ` · why: ${WHY_WORDS[event.why] ?? event.why}`;
      return [tokama(event.stepId, event.attempt, { kind: "event", text: `Attempt ${event.attempt} started${why}` })];
    }
    case "check_result": {
      const time = event.durationMs === undefined ? "" : ` · ${secondsText(event.durationMs)}`;
      const what = event.setup === true ? "Setup" : "Check";
      const n = event.setup === true ? ("setup" as const) : Math.min(context.checkCount(event.stepId, event.attempt), MAX_ATTEMPT_CHECKS);
      if (n === 0) return [];
      const ref = { tab: "checks" as const, attempt: event.attempt, n };
      if (event.passed) return [tokama(event.stepId, event.attempt, { kind: "event", text: `${what} passed · ${event.command}${time}`, ref })];
      const exit = event.exitCode === null ? "stopped" : `exit ${event.exitCode}`;
      return [tokama(event.stepId, event.attempt, { kind: "error", text: `${what} failed · ${event.command} · ${exit}${time}`, ref })];
    }
    case "processes_stopped": {
      const names = event.names.length > 0 ? ` · ${event.names.join(", ")}` : "";
      return [tokama(event.stepId, event.attempt, { kind: "event", text: `Stopped ${event.count} process${event.count === 1 ? "" : "es"} left running by the ${event.during === "agent" ? "agent" : event.during}${names}` })];
    }
    case "attempt_ended": {
      if (event.result === "run_failed") return [tokama(event.stepId, event.attempt, { kind: "error", text: `The run failed${event.detail === undefined ? "" : ` · ${event.detail}`}` })];
      if (event.result === "stopped") return [tokama(event.stepId, event.attempt, { kind: "event", text: `Stopped${event.detail === undefined ? "" : ` · ${event.detail}`}` })];
      return [];
    }
    case "decision_opened": {
      const stepId = event.stepId;
      const attempt = stepId === undefined ? undefined : context.attemptOf(stepId);
      if (stepId === undefined || attempt === undefined || event.kind === "run_failure") return [];
      const flags = event.change?.flags ?? [];
      return [
        ...(flags.length === 0 ? [] : [tokama(stepId, attempt, { kind: "event", text: `Flags: ${flags.map((flag) => `${flag.kind.replace(/_/g, " ")} ${flag.count}`).join(" · ")}`, ref: { tab: "diff" } })]),
        tokama(stepId, attempt, { kind: "ask", text: event.detail ?? DECISION_WORDS[event.kind] ?? "Waiting for your answer", ref: { tab: "needs_you" } }),
      ];
    }
    case "decision_resolved": {
      const stepId = context.stepOfDecision(event.decisionId);
      const attempt = stepId === undefined ? undefined : context.attemptOf(stepId);
      if (stepId === undefined || attempt === undefined) return [];
      // The reply to an agent's question is the words themselves, not the name of the choice.
      if (event.choice === REPLY_ID && event.note !== undefined && context.isFollowUp?.(event.decisionId) === true) return [tokama(stepId, attempt, { kind: "event", text: `You asked · follow-up · “${event.note}”` })];
      if (event.choice === REPLY_ID && event.note !== undefined) return [tokama(stepId, attempt, { kind: "event", text: `You answered · “${event.note}”` })];
      return [tokama(stepId, attempt, { kind: "event", text: `You answered: ${event.choice}${event.note === undefined ? "" : ` · “${event.note}”`}` })];
    }
    default:
      return [];
  }
}
