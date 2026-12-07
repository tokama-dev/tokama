import { writeFileSync } from "node:fs";
import { aiCliAdapters, type ProcessRunner, type SecretStore } from "@tokama/core";
import { describe, expect, it, vi } from "vitest";
import { fakeAiCli } from "../testing/fake-ai-cli.js";
import { cachedChecks, type HealthChecks, machineChecks } from "./health.js";

const healthy = { git: { ok: true }, clis: [] };

describe("cachedChecks", () => {
  it("runs the checks once while the result is fresh, and again once it is older than the limit", async () => {
    let now = 1_000;
    const checks = vi.fn<HealthChecks>(async () => healthy);
    const cached = cachedChecks(checks, () => now, 5_000);
    await Promise.all([cached.get(), cached.get()]);
    now += 5_000;
    await cached.get();
    expect(checks).toHaveBeenCalledTimes(1);
    now += 1;
    await cached.get();
    expect(checks).toHaveBeenCalledTimes(2);
  });

  it("a fresh ask runs the checks again at once, even inside the age limit, and shows what changed", async () => {
    let now = 1_000;
    let loggedIn = false;
    const checks = vi.fn<HealthChecks>(async () => ({ git: { ok: true }, clis: [{ cliId: "claude-code", installed: true, loggedIn }] }));
    const cached = cachedChecks(checks, () => now, 5_000);
    expect((await cached.get()).clis[0]?.loggedIn).toBe(false);
    loggedIn = true;
    now += 1_000;
    expect((await cached.get()).clis[0]?.loggedIn).toBe(false);
    expect((await cached.get(true)).clis[0]?.loggedIn).toBe(true);
    expect(checks).toHaveBeenCalledTimes(2);
  });

  it("fresh asks that come while a fresh run goes share it; one that comes after it ended starts another", async () => {
    let release: () => void = () => undefined;
    const checks = vi.fn<HealthChecks>((): ReturnType<HealthChecks> => (checks.mock.calls.length > 1 ? Promise.resolve(healthy) : new Promise((resolve) => (release = () => resolve(healthy)))));
    const cached = cachedChecks(checks, () => 0, 5_000);
    const first = cached.get(true);
    const second = cached.get(true);
    expect(checks).toHaveBeenCalledTimes(1);
    release();
    await Promise.all([first, second]);
    await cached.get(true);
    expect(checks).toHaveBeenCalledTimes(2);
  });

  it("a fresh ask does not join a plain run that is still going, and later plain asks take the fresh answer", async () => {
    let now = 0;
    const answerOf = (loggedIn: boolean): Awaited<ReturnType<HealthChecks>> => ({ git: { ok: true }, clis: [{ cliId: "claude-code", installed: true, loggedIn }] });
    const answers = [answerOf(false), answerOf(true)];
    const releases: (() => void)[] = [];
    let started = 0;
    const checks = vi.fn<HealthChecks>(() => {
      const answer = answers[started++]!;
      return new Promise((resolve) => releases.push(() => resolve(answer)));
    });
    const cached = cachedChecks(checks, () => now, 5_000);
    const plain = cached.get();
    const fresh = cached.get(true);
    expect(checks).toHaveBeenCalledTimes(2);
    now += 1_000;
    // A plain ask after the fresh run began joins the fresh run, not the older plain one.
    const late = cached.get();
    expect(checks).toHaveBeenCalledTimes(2);
    for (const release of releases) release();
    expect((await plain).clis[0]?.loggedIn).toBe(false);
    expect((await fresh).clis[0]?.loggedIn).toBe(true);
    expect((await late).clis[0]?.loggedIn).toBe(true);
  });

  it("a fresh run that throws ends, and the next fresh ask starts a new run", async () => {
    let started = 0;
    const checks = vi.fn<HealthChecks>(async () => (started++ === 0 ? Promise.reject(new Error("spawn failed")) : healthy));
    const cached = cachedChecks(checks, () => 0, 5_000);
    expect((await cached.get(true)).git).toEqual({ ok: false, message: "The checks failed: Error: spawn failed" });
    expect(await cached.get(true)).toEqual(healthy);
    expect(checks).toHaveBeenCalledTimes(2);
  });

  it("stop waits for a plain run and a fresh run that go at once", async () => {
    const finished: string[] = [];
    let started = 0;
    const checks = vi.fn<HealthChecks>(
      (signal) =>
        new Promise((resolve) => {
          const name = started++ === 0 ? "plain" : "fresh";
          signal?.addEventListener("abort", () => setTimeout(() => (finished.push(name), resolve(healthy)), name === "plain" ? 40 : 10), { once: true });
        }),
    );
    const cached = cachedChecks(checks, () => 0, 5_000);
    void cached.get();
    void cached.get(true);
    expect(checks).toHaveBeenCalledTimes(2);
    await cached.stop();
    expect(finished.sort()).toEqual(["fresh", "plain"]);
  });

  it("stop ends a run in progress and waits until it has finished", async () => {
    let finished = false;
    const checks: HealthChecks = (signal) =>
      new Promise((resolve) =>
        signal?.addEventListener("abort", () => setTimeout(() => ((finished = true), resolve(healthy)), 20), { once: true }),
      );
    const cached = cachedChecks(checks, () => 0);
    void cached.get();
    await cached.stop();
    expect(finished).toBe(true);
  });

  it("stop with no run in progress returns at once", async () => {
    await expect(cachedChecks(async () => healthy, () => 0).stop()).resolves.toBeUndefined();
  });

  it("after stop, get() starts no check and answers unknown for each CLI, with or without an earlier get()", async () => {
    const message = "The checks were stopped.";
    const unknown = { git: { ok: false, message }, clis: [expect.objectContaining({ cliId: "claude-code", timedOut: true, message }), expect.objectContaining({ cliId: "codex-cli", timedOut: true, message })] };
    for (const earlier of [true, false]) {
      const checks = vi.fn<HealthChecks>(async () => healthy);
      let now = 0;
      const cached = cachedChecks(checks, () => now, 5_000);
      if (earlier) await cached.get();
      await cached.stop();
      now += 10_000;
      expect(await cached.get()).toEqual(unknown);
      expect(checks).toHaveBeenCalledTimes(earlier ? 1 : 0);
    }
  });

  it("turns checks that throw into a git problem and an unknown entry for each CLI, not a failed setup", async () => {
    const cached = cachedChecks(async () => Promise.reject(new Error("spawn failed")), () => 0);
    const message = "The checks failed: Error: spawn failed";
    expect(await cached.get()).toEqual({
      git: { ok: false, message },
      clis: [
        { cliId: "claude-code", installed: false, loggedIn: false, timedOut: true, message },
        { cliId: "codex-cli", installed: false, loggedIn: false, timedOut: true, message },
      ],
    });
  });

  it("leaves one unknown entry per adapter when the checks throw, and none without adapters", async () => {
    const message = "The checks failed: Error: spawn failed";
    const failing = async () => Promise.reject(new Error("spawn failed"));
    const both = await cachedChecks(failing, () => 0, 5_000, [...aiCliAdapters.filter((adapter) => adapter.id === "claude-code"), fakeAiCli()]).get();
    expect(both.clis).toEqual([
      { cliId: "claude-code", installed: false, loggedIn: false, timedOut: true, message },
      { cliId: "codex-cli", installed: false, loggedIn: false, timedOut: true, message },
    ]);
    expect((await cachedChecks(failing, () => 0, 5_000, []).get()).clis).toEqual([]);
  });
});

describe("machineChecks: git", () => {
  /** A runner whose git prints `output` (nothing when it is undefined: git is missing) and whose other tools are missing. */
  const runnerWithGit = (output: string | undefined): ProcessRunner => ({
    run: async (request) => {
      const [command = ""] = "argv" in request.command ? request.command.argv : [];
      if (command !== "git" || output === undefined) return { kind: "not-started", reason: "spawn-error", message: "not found", code: "ENOENT" };
      if (request.stdout?.file !== undefined) writeFileSync(request.stdout.file, `${output}\n`);
      return { kind: "finished", pid: 1, exitCode: 0, signal: null, timedOut: false, aborted: false, startedAt: 0, endedAt: 0, durationMs: 0 };
    },
  });

  it("reports the version of a git that is new enough", async () => {
    const health = await machineChecks(runnerWithGit("git version 2.47.1"))();
    expect(health.git).toEqual({ ok: true, version: "git version 2.47.1" });
  });

  it("reports the version of a git that is too old, with the reason", async () => {
    const health = await machineChecks(runnerWithGit("git version 2.37.1"))();
    expect(health.git).toEqual({ ok: false, version: "git version 2.37.1", message: "git 2.38 or newer is required; found: git version 2.37.1" });
  });

  it("checks every adapter in the list, in its order, and none without adapters", async () => {
    const list = [...aiCliAdapters.filter((adapter) => adapter.id === "claude-code"), fakeAiCli({ health: { loggedIn: false, message: "Not logged in." } })];
    const health = await machineChecks(runnerWithGit("git version 2.47.1"), undefined, list)();
    expect(health.clis.map((cli) => cli.cliId)).toEqual(["claude-code", "codex-cli"]);
    expect(health.clis[0]).toMatchObject({ installed: false });
    expect(health.clis[1]).toEqual({ cliId: "codex-cli", installed: true, loggedIn: false, version: "0.1.0", message: "Not logged in." });
    expect((await machineChecks(runnerWithGit("git version 2.47.1"), undefined, [])()).clis).toEqual([]);
  });

  it("reports no version when git is missing", async () => {
    const health = await machineChecks(runnerWithGit(undefined))();
    expect(health.git.ok).toBe(false);
    expect(health.git).not.toHaveProperty("version");
  });
});

describe("machineChecks: secret store", () => {
  const runner: ProcessRunner = { run: async () => ({ kind: "not-started", reason: "spawn-error", message: "not found", code: "ENOENT" }) };
  /** A store whose every call except `check` is recorded in `used` and refused. */
  const used: string[] = [];
  const answering = (check: SecretStore["check"]): SecretStore => {
    const refuse = (name: string) => () => {
      used.push(name);
      return Promise.reject(new Error(`${name} must not run`));
    };
    return { set: refuse("set"), get: refuse("get"), has: refuse("has"), delete: refuse("delete"), check };
  };
  const secretsOf = async (check: SecretStore["check"]) => (await machineChecks(runner, undefined, [], answering(check))()).secrets;

  it("reports a store that can be used as ready", async () => {
    expect(await secretsOf(async () => ({ ok: true, value: undefined }))).toEqual({ ok: true });
  });

  it("reports a store that cannot be used, with its reason", async () => {
    for (const message of ["No keyring is running in this session", "secret-tool is not installed"]) {
      expect(await secretsOf(async () => ({ ok: false, error: { code: "unavailable", message } }))).toEqual({ ok: false, message });
    }
  });

  it("reads and writes no secret: only the check of the store runs", async () => {
    await secretsOf(async () => ({ ok: true, value: undefined }));
    expect(used).toEqual([]);
  });

  it("uses the OS store of this machine, through the runner it is given, when no store is passed", async () => {
    // The runner starts nothing, so the OS store cannot be used on any OS and says why.
    const health = await machineChecks(runner, undefined, [])();
    expect(health.secrets).toMatchObject({ ok: false });
    expect(health.secrets?.message).toMatch(/\S/);
  });
});
