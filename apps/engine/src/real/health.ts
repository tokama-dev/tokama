// Startup checks: git is new enough, and each AI CLI Tokama drives is installed and logged in.
// Read-only commands only. The result is kept for a short time, so the setup query can ask for it
// often without starting processes each time.
import { type AiCliAdapter, aiCliAdapters, createGit, createSecretStore, ghStatus, type Health, type ProcessRunner, type SecretStore } from "@tokama/core";

/** `signal` ends a run that is still going. */
export type HealthChecks = (signal?: AbortSignal) => Promise<Omit<Health, "config">>;

/**
 * The checks against this machine: git, the GitHub CLI, every AI CLI in `list` and the OS secret store.
 * The setup reply waits for them, so a hung CLI is cut off well inside a client's request timeout.
 */
export function machineChecks(
  runner: ProcessRunner,
  ghCommand?: readonly [string, ...string[]],
  list: readonly AiCliAdapter[] = aiCliAdapters,
  secretStore: SecretStore = createSecretStore({ runner }),
): HealthChecks {
  const git = createGit({ runner, timeoutMs: 10_000 });
  return async (signal) => {
    const [version, clis, gh, secrets] = await Promise.all([
      git.checkGitVersion(),
      Promise.all(list.map((adapter) => adapter.status({ runner, timeoutMs: 8_000, ...(signal !== undefined && { signal }) }))),
      ghStatus({ runner, timeoutMs: 8_000, ...(ghCommand !== undefined && { command: ghCommand }) }),
      secretStore.check(),
    ]);
    return {
      // A git that is too old still reports the version it printed; a git that is missing has none.
      git: version.ok
        ? { ok: true, version: version.value.slice(0, 100) }
        : { ok: false, ...(version.error.found !== undefined && version.error.found !== "" && { version: version.error.found.slice(0, 100) }), message: version.error.message.slice(0, 1000) },
      clis,
      gh: { installed: gh.installed, loggedIn: gh.loggedIn, ...(gh.message !== undefined && { message: gh.message }) },
      secrets: secrets.ok ? { ok: true } : { ok: false, message: secrets.error.message.slice(0, 1000) },
    };
  };
}

/**
 * Runs the checks at most once per `maxAgeMs`, and callers within that time share the run or its answer; with 0, every ask 1 ms or more after the last starts a new run, even while one is in progress.
 * `get(true)` never takes an answer that is already finished: it starts a new run, which asks that come while it runs share. The answer of that run then serves the plain asks within `maxAgeMs`.
 * `stop` ends every run in progress (a plain one and a fresh one can go at once) and waits until they have cleaned up.
 */
export function cachedChecks(checks: HealthChecks, now: () => number, maxAgeMs = 5_000, list: readonly AiCliAdapter[] = aiCliAdapters): { get(fresh?: boolean): Promise<Omit<Health, "config">>; stop(): Promise<void> } {
  let last: { at: number; fresh: boolean; running: boolean; result: Promise<Omit<Health, "config">> } | undefined;
  const live = new Set<Promise<unknown>>();
  const stopping = new AbortController();
  // Every AI CLI unknown, not missing: the window then offers Check again.
  const unknown = (message: string): Omit<Health, "config"> => ({ git: { ok: false, message }, clis: list.map((adapter) => ({ cliId: adapter.id, installed: false, loggedIn: false, timedOut: true as const, message })) });
  return {
    async stop() {
      stopping.abort();
      await Promise.all(live);
    },
    get(fresh = false) {
      // After `stop` no check starts and the result of the stopped one is not kept: it is unknown, never "missing".
      if (stopping.signal.aborted) return Promise.resolve(unknown("The checks were stopped."));
      // A fresh ask joins only a run that a fresh ask started and that is still going: any older run may have read the machine before the change the caller wants to see.
      const reusable = last !== undefined && (fresh ? last.fresh && last.running : now() - last.at <= maxAgeMs);
      if (last === undefined || !reusable) {
        const result = checks(stopping.signal).catch((error: unknown) => unknown(`The checks failed: ${String(error)}`.slice(0, 1000)));
        const run = { at: now(), fresh, running: true, result };
        live.add(result);
        void result.then(() => {
          run.running = false;
          live.delete(result);
        });
        last = run;
      }
      return last.result;
    },
  };
}
