import { existsSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { ProcessRunner, RunRequest, RunResult } from "../../../kernel/process/index.js";
import { BWRAP_BLOCKED_HINT } from "../../../kernel/sandbox/index.js";
import { checkCodexSandbox } from "./support.js";

type Answer = { readonly exitCode: number | null; readonly out?: string } | "not-started";

/** A runner standing in for `codex sandbox`: it answers by the command after `--`, and records every request. */
function sandboxRunner(answer: (command: string[]) => Answer) {
  const requests: RunRequest[] = [];
  const runner: ProcessRunner = {
    run: async (request: RunRequest): Promise<RunResult> => {
      requests.push(request);
      const argv: readonly string[] = "argv" in request.command ? request.command.argv : [];
      const reply = answer(argv.slice(argv.indexOf("--") + 1));
      if (reply === "not-started") return { kind: "not-started", reason: "spawn-error", message: "spawn codex ENOENT", code: "ENOENT" };
      for (const line of (reply.out ?? "").split("\n")) request.stdout?.onLine?.(line);
      return { kind: "finished", pid: 2, exitCode: reply.exitCode, signal: null, timedOut: reply.exitCode === null, aborted: false, startedAt: 0, endedAt: 0, durationMs: 0 };
    },
  };
  return { runner, requests };
}

const WORKING = (command: string[]): Answer => (command[0] === "echo" ? { exitCode: 0, out: command.slice(1).join(" ") } : { exitCode: 1, out: "unexpected command" });
const check = (runner: ProcessRunner, extra: Partial<Parameters<typeof checkCodexSandbox>[0]> = {}) =>
  checkCodexSandbox({ command: ["codex"], runner, shell: true, signal: new AbortController().signal, platform: "darwin", ...extra });
const argvOf = (request: RunRequest | undefined): readonly string[] => (request !== undefined && "argv" in request.command ? request.command.argv : []);

describe("checkCodexSandbox", () => {
  it("passes a sandbox that runs one command and prints its marker, for the profile with a shell and without", async () => {
    const { runner } = sandboxRunner(WORKING);
    expect(await check(runner)).toEqual({ ok: true });
    expect(await check(runner, { shell: false })).toEqual({ ok: true });
  });

  it("runs exactly one sandboxed command, with the profile of the step, in a decoy home, never in the real one, and cleans up", async () => {
    const { runner, requests } = sandboxRunner(WORKING);
    await check(runner);
    expect(requests).toHaveLength(1);
    const argv = argvOf(requests[0]);
    expect(argv.slice(0, 5)).toEqual(["codex", "--no-daemon", "sandbox", "--disable", "daemon_auto_start"]);
    expect(argv).toContain('permissions.tokama.extends=":workspace"');
    expect(argv).toContain("permissions.tokama.network.enabled=true");
    expect(argv.slice(argv.indexOf("-P"), argv.indexOf("-P") + 2)).toEqual(["-P", "tokama"]);
    expect(argv.slice(argv.indexOf("--") + 1)).toEqual(["echo", "tokama-sandbox-ok"]);
    const env = requests[0]?.env ?? {};
    expect(env["HOME"]).toMatch(/tokama-codex-probe-[^/]+\/home$/);
    expect(env["CODEX_HOME"]).toMatch(/tokama-codex-probe-[^/]+\/codex-home$/);
    expect(existsSync(env["HOME"] ?? "/")).toBe(false);
  });

  it("checks the read-only profile for a step without a shell", async () => {
    const { runner, requests } = sandboxRunner(WORKING);
    await check(runner, { shell: false });
    const argv = argvOf(requests[0]);
    expect(argv).toContain('permissions.tokama.extends=":read-only"');
    expect(argv).toContain("permissions.tokama.network.enabled=false");
  });

  it("fails when no command runs: not found, a non-zero exit, or no marker", async () => {
    expect(await check(sandboxRunner(() => "not-started").runner)).toMatchObject({ ok: false, problem: expect.stringContaining("does not run a command on this machine") });
    expect(await check(sandboxRunner(() => ({ exitCode: 1, out: "bwrap: No permissions to create new namespace" })).runner)).toMatchObject({ ok: false, problem: expect.stringContaining("No permissions to create new namespace") });
    expect(await check(sandboxRunner(() => ({ exitCode: 0, out: "" })).runner)).toMatchObject({ ok: false });
  });

  it("no longer probes secrets, environment files, writes or the network: a sandbox that runs the command passes", async () => {
    const { runner, requests } = sandboxRunner((command) => (command[0] === "echo" ? WORKING(command) : { exitCode: 0, out: "TOKAMA-DECOY-SECRET" }));
    expect(await check(runner)).toEqual({ ok: true });
    expect(requests).toHaveLength(1);
  });

  it("never throws: a runner that rejects or a temp folder that cannot be made is a failed check", async () => {
    const rejecting: ProcessRunner = { run: () => Promise.reject(new Error("spawn exploded")) };
    expect(await check(rejecting)).toMatchObject({ ok: false, problem: expect.stringContaining("spawn exploded") });
  });

  it("starts the CLI in the folder it is given, as the call does", async () => {
    const { runner, requests } = sandboxRunner(WORKING);
    await check(runner, { cwd: "/repos/orders-api" });
    expect(requests.map((request) => request.cwd)).toEqual(["/repos/orders-api"]);
  });

  it("does not take a command that did not finish for a refusal", async () => {
    const slow = sandboxRunner(() => ({ exitCode: null }));
    expect(await check(slow.runner)).toEqual({ ok: false, problem: "Codex CLI's sandbox did not finish the check in time." });
  });

  it("names the Linux fix, and only on Linux", async () => {
    const broken = () => sandboxRunner(() => ({ exitCode: 1, out: "bwrap: ..." })).runner;
    expect(await check(broken(), { platform: "linux" })).toMatchObject({ ok: false, fix: BWRAP_BLOCKED_HINT });
    expect(await check(broken(), { platform: "darwin" })).not.toHaveProperty("fix");
  });

  it("stops when the signal fires", async () => {
    const controller = new AbortController();
    const { runner } = sandboxRunner(() => {
      controller.abort();
      return { exitCode: 1 };
    });
    expect(await check(runner, { signal: controller.signal })).toEqual({ ok: false, problem: "The check was stopped." });
  });
});
