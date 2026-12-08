// Command-line entry of the engine service: `node dist/main.js [--dir <engine dir>] [--home <dir>] [--sample] [--approver=<key>]`,
// or `node dist/main.js --stop [--dir <engine dir>] [--home <dir>]` to stop the running engine.
// `--home` is Tokama's home folder, where items are stored (default `~/.tokama`; with `--sample`, `<engine dir>/sample-home`).
// `--dir` defaults to `~/.tokama/run`; with `--sample`, to a folder of its own in the temp folder. A sample
// run never writes below `~/.tokama`.
// `--approver=<key>` is the desktop app's approval public key (base64url, written with `=` because
// a key may start with `-`). Only a command the app signed
// with its private half may merge, push, open a pull request, discard, answer a decision or give a
// consent; without the flag the engine refuses all of those.
// `--stop` asks the engine to stop with the same token-checked request the app sends, and exits 0 when
// the engine is gone or none runs, 1 when it still runs. An uninstall script can call it.
// The engine also stops itself when its executable, entry file, engine dir or home folder is gone
// (the app was uninstalled or moved), checked every 20 s (TOKAMA_ENGINE_SELF_CHECK_MS, for tests).
// `--sample` starts the fake engine mode with the sample data set (sample/sample.ts); it stores no
// items, but repo, agent and connection changes still go to home files (`--home`, or TOKAMA_SAMPLE_HOME when it
// is an absolute path, which a UI test sets to keep one home across restarts; otherwise `<engine dir>/sample-home`,
// which the engine empties at each start, once it holds the lock).
// SIGINT and SIGTERM abort one root controller, which shuts the engine down gracefully;
// a second signal ends the process at once (default handling).
// Exit codes: 0 stopped (also when stopped while starting), 1 failed to start, 2 usage error, 3 an engine is already running.
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { parseArgs } from "node:util";
import { stopEngine } from "@tokama/client";
import { defaultEngineDir, diagnosticsDirOf, engineLockPath, ensureSampleBase, isApproverPublicKey, markStoppedByApp, posixEngineProcesses, sampleEngineDir, sampleHomeOf, unmarkStoppedByApp } from "@tokama/core";
import { logReader } from "./claude-logs.js";
import { engineCodeRoots } from "./code-roots.js";
import type { EngineDiagnostics } from "./diagnostics.js";
import { startEngine } from "./engine.js";
import { selfCheckPaths } from "./self-check.js";

const log = (message: string) => process.stderr.write(`tokama-engine: ${message}\n`);

/** This engine's version, from its package.json; "0.0.0" when it cannot be read or is not a plain x.y.z. */
function engineVersion(): string {
  try {
    const parsed: unknown = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    return typeof parsed === "object" && parsed !== null && "version" in parsed && typeof parsed.version === "string" && /^\d+\.\d+\.\d+$/.test(parsed.version) ? parsed.version : "0.0.0";
  } catch {
    return "0.0.0";
  }
}

let diagnostics: EngineDiagnostics | undefined;
// An error nothing caught ends the process as before; the monitor only records it first. The
// write is synchronous, and the crash marker stays, so the next start records a crash too.
process.on("uncaughtExceptionMonitor", (error, origin) => {
  diagnostics?.store.error("engine", origin === "unhandledRejection" ? "unhandled_rejection" : "uncaught", error);
});

/** `--stop`: the app's own stop of the engine whose lock is in `home`. 0 when it is gone or none runs, 1 when it still runs. */
async function stop(dir: string, home: string): Promise<number> {
  const result = await stopEngine({
    lockPath: engineLockPath({ dir, home }),
    ifIdle: false,
    force: true,
    stepMs: 5_000,
    signal: posixEngineProcesses.signal,
    // A killed engine cannot end cleanly; the note tells the next engine this was no crash. It is never written into a home that is gone.
    beforeKill: (pid) => {
      if (!existsSync(home)) return undefined;
      const diagnosticsDir = diagnosticsDirOf(home);
      return markStoppedByApp(diagnosticsDir, pid, Date.now()) ? () => unmarkStoppedByApp(diagnosticsDir) : undefined;
    },
  });
  if (result.kind === "stopped" || result.kind === "replaced") return 0;
  log("the engine is still running");
  return 1;
}

async function main(): Promise<number> {
  let dir: string;
  let home: string;
  let sample: boolean;
  let stopping: boolean;
  let approver: string | undefined;
  /** The sample engine's own home (`<engine dir>/sample-home`): emptied once the engine holds the lock. */
  let ownedHome = false;
  let checkSampleBase: boolean;
  const uid = process.getuid?.() ?? "user";
  try {
    const { values } = parseArgs({ options: { dir: { type: "string" }, home: { type: "string" }, sample: { type: "boolean" }, stop: { type: "boolean" }, approver: { type: "string" } }, strict: true });
    if (values.approver !== undefined && !isApproverPublicKey(values.approver)) throw new Error("--approver is not an Ed25519 public key in base64url");
    approver = values.approver;
    sample = values.sample ?? false;
    stopping = values.stop ?? false;
    if (stopping && sample) throw new Error("--stop does not go with --sample");
    dir = values.dir ?? (sample ? sampleEngineDir(process.env, tmpdir(), uid) : defaultEngineDir(process.env, homedir()));
    // A dir the engine picked in the temp folder: its per-user parent must be this user's private folder (the app checks its own).
    checkSampleBase = sample && values.dir === undefined;
    // Only an absolute path: a relative one would depend on the folder the engine starts in.
    const fromEnv = sample ? process.env["TOKAMA_SAMPLE_HOME"] : undefined;
    const sampleHome = fromEnv !== undefined && isAbsolute(fromEnv) ? fromEnv : undefined;
    if (values.home !== undefined) home = values.home;
    else if (sampleHome !== undefined) home = sampleHome;
    else if (sample) {
      home = sampleHomeOf(dir);
      ownedHome = true;
    } else home = join(homedir(), ".tokama");
  } catch (error) {
    log(String(error));
    return 2;
  }
  if (stopping) return stop(dir, home);
  if (checkSampleBase) {
    const base = ensureSampleBase(process.env, tmpdir(), uid);
    if (!base.ok) {
      log(base.error.message);
      return 1;
    }
  }

  const root = new AbortController();
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => root.abort());

  // An AI CLI's session logs, read only to split a plan limit between Tokama and the user's own sessions; never in sample mode.
  const logsRoot = sample ? undefined : logReader()?.root(homedir());
  // Fake engine mode only: TOKAMA_SAMPLE_HISTORY=200 adds a long history of finished items.
  const history = sample ? Math.min(1500, Math.max(0, Number.parseInt(process.env["TOKAMA_SAMPLE_HISTORY"] ?? "0", 10) || 0)) : 0;
  // With it, TOKAMA_SAMPLE_ONLY_HISTORY=1 leaves out the sample's own items, so nothing is open.
  const historyOnly = sample && process.env["TOKAMA_SAMPLE_ONLY_HISTORY"] === "1";
  // TOKAMA_SAMPLE_MISSING_CLI=codex-cli (or claude-code) shows that AI CLI as not installed on the sample machine.
  const missingCli = sample && ["claude-code", "codex-cli"].includes(process.env["TOKAMA_SAMPLE_MISSING_CLI"] ?? "") ? process.env["TOKAMA_SAMPLE_MISSING_CLI"] : undefined;
  // TOKAMA_SAMPLE_TICK_MS=2000 moves the sample's working items on every 2 s instead of every 20 s, so a UI test does not wait out the tick.
  const tickMs = Number.parseInt(process.env["TOKAMA_SAMPLE_TICK_MS"] ?? "", 10);
  const sampleTickMs = sample && tickMs >= 500 && tickMs <= 600_000 ? tickMs : undefined;
  // TOKAMA_ENGINE_CHECKS_MAX_AGE_MS=0 runs the health checks at every ask instead of reusing an answer for 5 s, so a UI test sees a change at once.
  const checksAge = Number.parseInt(process.env["TOKAMA_ENGINE_CHECKS_MAX_AGE_MS"] ?? "", 10);
  const checksMaxAgeMs = checksAge >= 0 && checksAge <= 3_600_000 ? checksAge : undefined;
  const codeRoots = engineCodeRoots(import.meta.dirname, (path) => statSync(path, { throwIfNoEntry: false })?.isFile() === true);
  // The interval has a floor, so a stray value cannot make the engine stat files in a tight loop.
  const intervalMs = Number.parseInt(process.env["TOKAMA_ENGINE_SELF_CHECK_MS"] ?? "", 10);
  const selfCheck = { paths: selfCheckPaths({ execPath: process.execPath, entry: process.argv[1], dir, home, sample }), ...(intervalMs > 0 && { intervalMs: Math.max(50, intervalMs) }) };
  const started = await startEngine({ dir, home, signal: root.signal, log, sample, emptyHome: ownedHome, selfCheck, sampleHistory: history, sampleHistoryOnly: historyOnly, ...(approver !== undefined && { approver }), ...(missingCli !== undefined && { sampleMissingCli: missingCli }), ...(sampleTickMs !== undefined && { sampleTickMs }), ...(checksMaxAgeMs !== undefined && { checksMaxAgeMs }), engineVersion: engineVersion(), codeRoots, onDiagnostics: (opened) => (diagnostics = opened), ...(logsRoot !== undefined && { claudeLogs: logsRoot }) });
  if (!started.ok) {
    log(started.error.message);
    if (started.error.code === "stopped") return 0;
    return started.error.code === "already_running" ? 3 : 1;
  }
  await started.value.closed;
  return 0;
}

process.exitCode = await main();
