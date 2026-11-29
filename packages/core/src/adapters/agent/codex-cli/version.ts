import { existsSync } from "node:fs";
import type { ProcessRunner } from "../../../kernel/process/index.js";
import { compareVersions } from "../../../kernel/version/index.js";
import { NO_DAEMON, NO_DAEMON_FEATURE } from "./command.js";

/**
 * The first Codex CLI version Tokama runs. It is the version the permission profile, the strict
 * config check, the no-daemon flags and the sandbox command were tested on; an older one may read
 * a profile differently, so it does not run.
 */
export const CODEX_MIN = "0.172.0";

/** What a person types to sign in. */
export const LOGIN_COMMAND = "codex login";

/** What a person types to update Codex CLI. */
export const UPDATE_COMMAND = "npm install -g @openai/codex@latest";

/** The version in `codex --version` output: `codex-cli 0.172.0`, or `codex-cli 0.173.0-alpha.2` for a pre-release. */
export function parseVersion(out: string): string | undefined {
  return /^codex-cli (\d+\.\d+\.\d+(?:[-+][\w.+-]+)?)(?:\s|$)/.exec(out.trim())?.[1];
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

/** Runs `codex --version` the way the call itself will start the CLI. */
export async function readCodexVersion(options: ReadVersionOptions): Promise<VersionRead> {
  const timeoutMs = options.timeoutMs ?? 10_000;
  const lines: string[] = [];
  const result = await options.runner.run({
    command: { argv: [...options.command, ...NO_DAEMON, "--version", ...NO_DAEMON_FEATURE] },
    cwd: options.cwd,
    timeoutMs,
    signal: options.signal,
    ...(options.env !== undefined && { env: options.env }),
    stdout: { onLine: (line) => void (lines.length < 20 && lines.push(line)) },
  });
  if (result.kind === "not-started") {
    return result.reason === "aborted" ? { kind: "aborted" } : { kind: "unknown", why: "`codex --version` did not start", ...(result.code === "ENOENT" && existsSync(options.cwd) && { missing: true as const }) };
  }
  if (result.aborted || options.signal.aborted) return { kind: "aborted" };
  if (result.timedOut) return { kind: "unknown", why: `it did not answer within ${Math.round(timeoutMs / 1000)} s` };
  if (result.exitCode !== 0) return { kind: "unknown", why: `it exited with code ${result.exitCode ?? "none"}` };
  const version = parseVersion(lines.join("\n"));
  return version === undefined ? { kind: "unknown", why: "it printed no version" } : { kind: "version", version };
}

/** Why Codex CLI cannot run steps on this version, or undefined when it can. An unreadable version fails closed. */
export function versionProblem(version: string | undefined): string | undefined {
  if (version === undefined) {
    return `Tokama could not read the Codex CLI version, and it needs Codex CLI ${CODEX_MIN} or newer. Check that \`codex --version\` works.`;
  }
  // A pre-release of the minimum comes before the minimum.
  const compared = compareVersions(version, CODEX_MIN);
  if (compared > 0 || (compared === 0 && !version.includes("-"))) return undefined;
  return `Codex CLI ${CODEX_MIN} or newer is needed; this is Codex CLI ${version}. Update it (for example with \`${UPDATE_COMMAND}\`), then check again.`;
}
