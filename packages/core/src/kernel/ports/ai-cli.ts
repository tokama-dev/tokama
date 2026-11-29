// What one AI CLI (Claude Code, Codex CLI, ...) gives the engine, as one object. The engine lists
// the adapters it was built with and loops over them; it never looks a CLI up by name.
import type { ProcessRunner } from "../process/index.js";
import { type AiCliId, AiCliIdSchema, type AiCliModel, type CliHealth, type PlanReading, type TokenUsage } from "../schemas/index.js";
import type { Result } from "../result/index.js";
import type { AgentRuntime, ToolLimits } from "./index.js";

/** What a call on this CLI runs, for the AI CLIs page: argument groups with placeholders, never values. */
export interface AiCliLaunch {
  /** The executable, looked up on the allowlisted PATH. */
  readonly command: string;
  readonly headlessArgs: readonly string[];
  readonly modelArgs: readonly string[];
  /** For a read-only step. A step that may edit, run commands or use the web adds tools and rules. */
  readonly permissionArgs: readonly string[];
  /** Where the step's prompt goes. The agent's role is an argument. */
  readonly promptVia: "stdin" | "argument";
  readonly roleArgs: readonly string[];
  /** Names only. These are the only variables the CLI gets from Tokama's own environment. */
  readonly envNames: readonly string[];
}

/** The models an agent can pick on a CLI, best first; `defaultModel` is the one to offer first. */
export interface AiCliModelList {
  readonly models: readonly AiCliModel[];
  readonly defaultModel: string;
}

/** One assistant message's usage, from a CLI's own session logs. */
export interface LocalUsageMessage {
  /** Counts the message once, in whichever log and however often it appears. */
  readonly key: string;
  readonly at: number;
  readonly model: string;
  /** A hash of the project folder's name: the folder name is a full path, so it is not kept. */
  readonly project: string;
  readonly tokens: TokenUsage;
}

/** Where the last read of a log file ended. */
export interface LogMark {
  readonly ino: number;
  readonly offset: number;
}

export interface LogScanOptions {
  readonly root: string;
  /** Messages before this time are skipped. */
  readonly since: number;
  /** The mark of each file read before, by file key. */
  readonly mark: (fileKey: string) => LogMark | undefined;
  /** Called once per file read, with its new mark and the messages found since the old one. */
  readonly onFile: (fileKey: string, mark: LogMark, messages: readonly LocalUsageMessage[]) => void;
  readonly signal?: AbortSignal;
}

export interface LogScanResult {
  /** False when the root folder does not exist or cannot be listed. */
  readonly found: boolean;
  /** False when the scan stopped early: `fileKeys` is then partial. */
  readonly complete: boolean;
  readonly files: number;
  readonly skippedFiles: number;
  readonly skippedLines: number;
  /** The key of every log file that exists now; marks of other files can go. */
  readonly fileKeys: readonly string[];
}

/** Reads every session log under the root from where its last read ended. */
export type LogScanFn = (options: LogScanOptions) => Promise<LogScanResult>;

export interface AiCliAdapter {
  readonly kind: "ai-cli";
  readonly id: AiCliId;
  /** The name people see: `Claude Code`. */
  readonly name: string;
  readonly description: string;
  /** What a person types in a terminal to sign in. */
  readonly loginCommand: string;
  readonly updateCommand?: string;
  /** True: a health problem (too old, no sandbox) stops only the steps whose agent has a command list; the others still run. Absent: it stops every step. */
  readonly healthProblemStopsOnlyCommands?: boolean;
  /** The oldest version that runs everything Tokama asks of it. */
  readonly minimumVersion?: string;
  /** Absent: this CLI cannot run agents yet, so `collectAiCliAdapters` leaves the adapter out and the engine lists the CLI as not supported. */
  createRuntime?(options: {
    runner: ProcessRunner;
    tokamaHome: string;
    closedDirs: readonly string[];
    /** The folders of every repo set up now, read at each call: a call cannot read the environment files of a repo it does not work in. */
    repoRoots?: () => readonly string[];
    /** Where the runtime says what it left out of a call. */
    log?: (message: string) => void;
  }): AgentRuntime;
  /**
   * Why an agent with these limits cannot run on this CLI, in plain words; undefined when it can. Absent: every limit can run.
   * `plain`: the call must answer from its prompt alone, as a helper does (no instruction files, no skills, no shell).
   */
  limitsProblem?(limits: ToolLimits, call?: { readonly plain?: boolean }): string | undefined;
  /** Installed and logged in, read-only. `signal` ends a check that is still running, which then cleans up after itself. A stopped check reports the CLI as not answering (`timedOut: true`), never as missing or logged out. */
  status(options: { runner: ProcessRunner; timeoutMs: number; signal?: AbortSignal }): Promise<CliHealth>;
  launch(): AiCliLaunch;
  /**
   * The models an agent can name on this CLI. Never throws: a list that cannot be read is a `problem` in plain words.
   * Absent: this CLI has no list. The engine keeps a good answer per CLI path and version.
   */
  models?(options: { runner: ProcessRunner }): Promise<AiCliModelList | { readonly problem: string }>;
  /** Plan windows. Absent: this CLI has no source. */
  readonly plan?: {
    /** Asks the CLI itself. Absent: never asked. */
    request?(signal?: AbortSignal): Promise<Result<PlanReading & { readonly version?: string }, string>>;
    /** Reads the CLI's cached copy of its last answer. */
    cache?(): Promise<Result<PlanReading, string>>;
  };
  /** Usage from the CLI's own session logs. Absent: the logs are not read. */
  readonly localUsage?: {
    /** The folder holding the logs, from the user's home folder. */
    root(home: string): string;
    scan: LogScanFn;
  };
}

const isAiCliAdapter = (value: unknown): value is AiCliAdapter => typeof value === "object" && value !== null && (value as { kind?: unknown }).kind === "ai-cli";

/**
 * The AI CLI adapters among `values` (the exports of `composition.ts`) that can run agents, in the
 * order of `AiCliIdSchema`. Other values, and adapters without a runtime, are ignored. Two adapters
 * with one id is a wiring mistake: it throws.
 */
export function collectAiCliAdapters(values: readonly unknown[]): readonly AiCliAdapter[] {
  const found = new Map<AiCliId, AiCliAdapter>();
  for (const value of values) {
    if (!isAiCliAdapter(value) || value.createRuntime === undefined) continue;
    if (found.has(value.id)) throw new Error(`Two AI CLI adapters have the id ${value.id}.`);
    found.set(value.id, value);
  }
  return AiCliIdSchema.options.flatMap((id) => found.get(id) ?? []);
}
