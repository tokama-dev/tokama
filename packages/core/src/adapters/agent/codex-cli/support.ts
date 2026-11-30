// Whether this machine can run Codex CLI's sandbox, checked by running it: `codex sandbox` starts a
// command under the same permission profile a call gets, in a throwaway folder with a decoy home
// (so the person's own config cannot fail the check). The command must run. A machine where the
// sandbox cannot start (Linux without user namespaces) is found here, before a step runs, and never
// by the step.
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProcessRunner } from "../../../kernel/process/index.js";
import { BWRAP_BLOCKED_HINT, type SandboxCheck } from "../../../kernel/sandbox/index.js";
import { profileOverrides } from "./args.js";
import { NO_DAEMON, NO_DAEMON_FEATURE } from "./command.js";

export interface CodexSandboxProbeOptions {
  readonly command: readonly [string, ...string[]];
  readonly runner: ProcessRunner;
  /** Variables added to the allowlisted environment, e.g. the PATH Codex starts with. */
  readonly env?: Readonly<Record<string, string>>;
  /** The profile to check: the one of a step with a shell (workspace) or without (read-only). */
  readonly shell: boolean;
  readonly signal: AbortSignal;
  /** The folder the CLI starts in, as the call starts it: a version manager's shim picks the CLI by it. Default: the check's own folder. */
  readonly cwd?: string;
  /** Default: 15 s. */
  readonly timeoutMs?: number;
  readonly platform?: NodeJS.Platform;
}

const MARKER = "tokama-sandbox-ok";
const LINE_CHARS = 300;

/** Never throws: a check that cannot be set up or run is a check that failed. */
export async function checkCodexSandbox(options: CodexSandboxProbeOptions): Promise<SandboxCheck> {
  let root: string | undefined;
  try {
    return await run(options, (made) => (root = made));
  } catch (error) {
    return { ok: false, problem: `Tokama could not run the Codex CLI sandbox check: ${String(error).slice(0, LINE_CHARS)}` };
  } finally {
    if (root !== undefined) rmSync(root, { recursive: true, force: true });
  }
}

async function run(options: CodexSandboxProbeOptions, made: (root: string) => void): Promise<SandboxCheck> {
  const platform = options.platform ?? process.platform;
  const created = mkdtempSync(join(tmpdir(), "tokama-codex-probe-"));
  made(created);
  // The real path: the sandbox sees the folder under its real name (macOS' temp folder is a link).
  const root = realpathSync(created);
  const home = join(root, "home");
  const work = join(root, "work");
  for (const dir of [home, work, join(root, "codex-home")]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const profile = profileOverrides({ shell: options.shell });
  if (!profile.ok) return { ok: false, problem: `Tokama could not build the Codex CLI sandbox settings: ${profile.error}` };

  const lines: string[] = [];
  const collect = { onLine: (line: string) => void (lines.length < 20 && lines.push(line)) };
  const result = await options.runner.run({
    command: { argv: [...options.command, ...NO_DAEMON, "sandbox", ...NO_DAEMON_FEATURE, `--cd=${work}`, ...profile.value, "-P", "tokama", "--", "echo", MARKER] },
    cwd: options.cwd ?? work,
    env: { ...options.env, HOME: home, CODEX_HOME: join(root, "codex-home") },
    timeoutMs: options.timeoutMs ?? 15_000,
    signal: options.signal,
    stdout: collect,
    stderr: collect,
  });
  if (options.signal.aborted) return { ok: false, problem: "The check was stopped." };
  const out = lines.join("\n");
  if (result.kind === "finished" && !result.timedOut && result.exitCode === 0 && out.includes(MARKER)) return { ok: true };
  const said = (result.kind === "not-started" ? result.message : out).trim().split("\n")[0]?.slice(0, LINE_CHARS);
  const problem = result.kind === "finished" && result.timedOut ? "Codex CLI's sandbox did not finish the check in time." : "Codex CLI's sandbox does not run a command on this machine:";
  return { ok: false, problem: said === undefined || said === "" || result.kind === "finished" && result.timedOut ? problem : `${problem} ${said}`, ...(platform === "linux" && { fix: BWRAP_BLOCKED_HINT }) };
}
