import { existsSync } from "node:fs";
import type { ProcessRunner } from "../../../kernel/process/index.js";
import { compareVersions } from "../../../kernel/version/index.js";

/**
 * The first Claude Code version a call that runs commands needs. It is the newest of the versions
 * that added what that call relies on: a hook's `onFailure` (a command-policy hook that cannot
 * start blocks the call), `strictAllowlist`, a strict sandbox that holds, the startup check for
 * Ubuntu's AppArmor rule on bubblewrap, and quarantined folders that are no longer deleted.
 */
export const SHELL_CALLS_FROM = "2.1.315";

/** What a person types to update Claude Code. */
export const UPDATE_COMMAND = "claude update";

const VERSION_TIMEOUT_MS = 10_000;
const VERSION_LINES = 20;

/** The leading `major.minor.patch` of `claude --version` output, e.g. `2.1.332` from `2.1.332 (Claude Code)`. */
export function parseVersion(out: string): string | undefined {
  return /^\d+\.\d+\.\d+/.exec(out.trim())?.[0];
}

/**
 * Why a call that runs commands cannot run on this Claude Code version, or undefined when it can.
 * An undefined version fails closed.
 */
export function shellCallsProblem(version: string | undefined, why = "it printed no version"): string | undefined {
  if (version === undefined) {
    return `Tokama could not read the Claude Code version (${why}), and steps that run commands need Claude Code ${SHELL_CALLS_FROM} or newer. Check that \`claude --version\` works, then retry the step.`;
  }
  if (compareVersions(version, SHELL_CALLS_FROM) >= 0) return undefined;
  return `Claude Code ${SHELL_CALLS_FROM} or newer is needed to run commands inside its sandbox; this is Claude Code ${version}. Update Claude Code (for example with \`${UPDATE_COMMAND}\`), then retry the step.`;
}

export type VersionRead = { readonly kind: "version"; readonly version: string } | { readonly kind: "aborted" } | { readonly kind: "unknown"; readonly why: string; /** The CLI is not installed (no such command). */ readonly missing?: true };

export interface ReadVersionOptions {
  readonly command: readonly [string, ...string[]];
  readonly runner: ProcessRunner;
  /** The folder the call runs in: a version manager's shim picks the CLI by it. */
  readonly cwd: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly signal: AbortSignal;
  readonly timeoutMs?: number;
}

/** Runs `claude --version` the way the call itself will start the CLI. */
export async function readClaudeVersion(options: ReadVersionOptions): Promise<VersionRead> {
  const timeoutMs = options.timeoutMs ?? VERSION_TIMEOUT_MS;
  const lines: string[] = [];
  const result = await options.runner.run({
    command: { argv: [...options.command, "--version"] },
    cwd: options.cwd,
    timeoutMs,
    signal: options.signal,
    ...(options.env !== undefined && { env: options.env }),
    stdout: { onLine: (line) => void (lines.length < VERSION_LINES && lines.push(line)) },
  });
  if (result.kind === "not-started") {
    return result.reason === "aborted" ? { kind: "aborted" } : { kind: "unknown", why: "`claude --version` did not start", ...(result.code === "ENOENT" && existsSync(options.cwd) && { missing: true as const }) };
  }
  if (result.aborted || options.signal.aborted) return { kind: "aborted" };
  if (result.timedOut) return { kind: "unknown", why: `it did not answer within ${Math.round(timeoutMs / 1000)} s` };
  if (result.exitCode !== 0) return { kind: "unknown", why: `it exited with code ${result.exitCode ?? "none"}` };
  const version = parseVersion(lines.join("\n"));
  return version === undefined ? { kind: "unknown", why: "it printed no version" } : { kind: "version", version };
}
