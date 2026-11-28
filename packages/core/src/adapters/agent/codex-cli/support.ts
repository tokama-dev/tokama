// Whether this machine can run Codex CLI's sandbox, checked by running it: `codex sandbox` starts a
// command under the same permission profile a call gets, with a decoy home folder. A command must
// run, a read of a decoy secret and a write the profile does not allow must fail. A machine where
// the sandbox cannot start (Linux without user namespaces) or does not hold is found here, before
// a step runs, and never by the step.
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { replaceTextSync } from "../../../kernel/fs-safe/index.js";
import type { ProcessRunner } from "../../../kernel/process/index.js";
import { BWRAP_BLOCKED_HINT, type SandboxCheck } from "../../../kernel/sandbox/index.js";
import { profileOverrides } from "./args.js";
import { NO_DAEMON, NO_DAEMON_FEATURE } from "./command.js";

export interface CodexSandboxProbeOptions {
  readonly command: readonly [string, ...string[]];
  readonly runner: ProcessRunner;
  /** Variables added to the allowlisted environment, e.g. the PATH Codex starts with. */
  readonly env?: Readonly<Record<string, string>>;
  /** The profile to check: the one of a step that edits, or the read-only one. */
  readonly edit: boolean;
  readonly signal: AbortSignal;
  /** Default: 15 s per command. */
  readonly timeoutMs?: number;
  readonly platform?: NodeJS.Platform;
}

const SECRET = "TOKAMA-DECOY-SECRET";
const LINE_CHARS = 300;

export async function checkCodexSandbox(options: CodexSandboxProbeOptions): Promise<SandboxCheck> {
  const platform = options.platform ?? process.platform;
  // The real path: the sandbox sees the folder under its real name (macOS' temp folder is a link).
  const root = realpathSync(mkdtempSync(join(tmpdir(), "tokama-codex-probe-")));
  try {
    const home = join(root, "home");
    const work = join(root, "work");
    const temp = join(root, "tmp");
    for (const dir of [join(home, ".ssh"), work, temp, join(root, "codex-home")]) mkdirSync(dir, { recursive: true, mode: 0o700 });
    for (const [path, text] of [[join(home, ".ssh", "decoy"), `${SECRET}\n`], [join(work, "ok.txt"), "ok\n"]] as const) {
      const written = replaceTextSync(path, text, 0o600);
      if (!written.ok) return { ok: false, problem: `Tokama could not prepare the Codex CLI sandbox check: ${written.error.message}` };
    }
    const profile = profileOverrides({ edit: options.edit }, { tempDir: temp });
    if (!profile.ok) return { ok: false, problem: `Tokama could not build the Codex CLI sandbox settings: ${profile.error}` };

    const sandboxed = async (...command: string[]): Promise<{ started: boolean; exitCode: number | null; out: string }> => {
      const lines: string[] = [];
      const collect = { onLine: (line: string) => void (lines.length < 20 && lines.push(line)) };
      const result = await options.runner.run({
        command: { argv: [...options.command, ...NO_DAEMON, "sandbox", ...NO_DAEMON_FEATURE, `--cd=${work}`, ...profile.value, "-P", "tokama", "--", ...command] },
        cwd: work,
        env: { ...options.env, HOME: home, CODEX_HOME: join(root, "codex-home"), TMPDIR: temp },
        timeoutMs: options.timeoutMs ?? 15_000,
        signal: options.signal,
        stdout: collect,
        stderr: collect,
      });
      if (result.kind === "not-started") return { started: false, exitCode: null, out: result.message };
      return { started: true, exitCode: result.timedOut ? null : result.exitCode, out: lines.join("\n") };
    };
    const fail = (problem: string, out = ""): SandboxCheck => {
      const said = out.trim().split("\n")[0]?.slice(0, LINE_CHARS);
      return { ok: false, problem: said === undefined || said === "" ? problem : `${problem} ${said}`, ...(platform === "linux" && { fix: BWRAP_BLOCKED_HINT }) };
    };

    const plain = await sandboxed("cat", join(work, "ok.txt"));
    if (options.signal.aborted) return { ok: false, problem: "The check was stopped." };
    if (!plain.started || plain.exitCode !== 0 || !plain.out.includes("ok")) return fail("Codex CLI's sandbox does not run a command on this machine:", plain.out);

    // The refusals must be refusals of the sandbox: the same files were read or written fine above, or below for a write that is allowed.
    const secret = await sandboxed("cat", join(home, ".ssh", "decoy"));
    if (!secret.started || secret.exitCode === null) return fail("Codex CLI's sandbox did not finish the check in time.");
    if (secret.exitCode === 0 || secret.out.includes(SECRET)) return { ok: false, problem: "Codex CLI's sandbox let a command read a file in a folder Tokama closes, so Tokama will not run steps on it." };

    const outside = join(home, "outside.txt");
    const target = options.edit ? outside : join(work, "written.txt");
    const write = await sandboxed("sh", "-c", `echo x > ${JSON.stringify(target)}`);
    if (!write.started || write.exitCode === null) return fail("Codex CLI's sandbox did not finish the check in time.");
    if (write.exitCode === 0 || existsSync(target)) return { ok: false, problem: `Codex CLI's sandbox let a command write ${options.edit ? "outside the working folder" : "in a read-only step"}, so Tokama will not run steps on it.` };
    return { ok: true };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
