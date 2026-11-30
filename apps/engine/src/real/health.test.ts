import { writeFileSync } from "node:fs";
import { aiCliAdapters, type ProcessRunner } from "@tokama/core";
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
    const health = await machineChecks(runnerWithGit("git version 2.39.5"))();
    expect(health.git).toEqual({ ok: false, version: "git version 2.39.5", message: "git 2.40 or newer is required; found: git version 2.39.5" });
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
