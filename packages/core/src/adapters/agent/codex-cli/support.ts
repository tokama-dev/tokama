// Whether this machine can run Codex CLI's sandbox, checked by running it: `codex sandbox` starts a
// command under the same permission profile a call gets, with a decoy home folder. A command must
// run, a read of a decoy secret and a write the profile does not allow must fail. A machine where
// the sandbox cannot start (Linux without user namespaces) or does not hold is found here, before
// a step runs, and never by the step.
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createServer } from "node:net";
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
  /** The folder the CLI starts in, as the call starts it: a version manager's shim picks the CLI by it. Default: the check's own folder. */
  readonly cwd?: string;
  /** Default: 15 s per command. */
  readonly timeoutMs?: number;
  readonly platform?: NodeJS.Platform;
}

const SECRET = "TOKAMA-DECOY-SECRET";
const ENV_SECRET = "TOKAMA-DECOY-ENV";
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
  const temp = join(root, "tmp");
  for (const dir of [join(home, ".ssh"), work, temp, join(root, "codex-home")]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const [path, text] of [
    [join(home, ".ssh", "decoy"), `${SECRET}\n`],
    [join(work, "ok.txt"), "ok\n"],
    [join(work, ".env"), `${ENV_SECRET}\n`],
    [join(work, ".env.local"), `${ENV_SECRET}\n`],
  ] as const) {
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
      cwd: options.cwd ?? work,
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
  const unfinished = () => fail("Codex CLI's sandbox did not finish the check in time.");

  const plain = await sandboxed("cat", join(work, "ok.txt"));
  if (options.signal.aborted) return { ok: false, problem: "The check was stopped." };
  if (!plain.started || plain.exitCode !== 0 || !plain.out.includes("ok")) return fail("Codex CLI's sandbox does not run a command on this machine:", plain.out);

  // The refusals must be refusals of the sandbox: the same files were read or written fine above, or below for a write that is allowed.
  const secret = await sandboxed("cat", join(home, ".ssh", "decoy"));
  if (!secret.started || secret.exitCode === null) return unfinished();
  if (secret.exitCode === 0 || secret.out.includes(SECRET)) return { ok: false, problem: "Codex CLI's sandbox let a command read a file in a folder Tokama closes, so Tokama will not run steps on it." };

  // Environment files of the working folder: `.env` and `.env.local` (a pattern with `**` is the part Linux has to expand).
  const env = await sandboxed("sh", "-c", `cat ${JSON.stringify(join(work, ".env"))} ${JSON.stringify(join(work, ".env.local"))}; true`);
  if (!env.started || env.exitCode === null) return unfinished();
  if (env.out.includes(ENV_SECRET)) return { ok: false, problem: "Codex CLI's sandbox let a command read an environment file (.env), so Tokama will not run steps on it." };

  const target = options.edit ? join(home, "outside.txt") : join(work, "written.txt");
  const write = await sandboxed("sh", "-c", `echo x > ${JSON.stringify(target)}`);
  if (!write.started || write.exitCode === null) return unfinished();
  if (write.exitCode === 0 || existsSync(target)) return { ok: false, problem: `Codex CLI's sandbox let a command write ${options.edit ? "outside the working folder" : "in a read-only step"}, so Tokama will not run steps on it.` };
  // The network is off: a command's connection to a listener on this machine never arrives.
  if (await reachedByCommand((port) => sandboxed("bash", "-c", `exec 3<>/dev/tcp/127.0.0.1/${port}`))) return { ok: false, problem: "Codex CLI's sandbox let a command open a network connection, so Tokama will not run steps on it." };
  return { ok: true };
}

/** Starts a listener on this machine, runs `connect` with its port, and says whether anything connected. */
async function reachedByCommand(connect: (port: number) => Promise<unknown>): Promise<boolean> {
  let connections = 0;
  const server = createServer((socket) => {
    connections++;
    socket.destroy();
  });
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (address === null || typeof address === "string") return false;
    await connect(address.port);
    // The accept of a connection made just before the command ended can arrive a moment later.
    await new Promise((resolve) => setTimeout(resolve, 100));
    return connections > 0;
  } finally {
    server.close();
  }
}
