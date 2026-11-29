import { describe, expect, it } from "vitest";
import type { ProcessRunner, RunRequest, RunResult } from "../../../kernel/process/index.js";
import type { SandboxCheck } from "../../../kernel/sandbox/index.js";
import { codexCliStatus as checkStatus, type CodexCliStatusOptions } from "./status.js";

// The sandbox check runs commands; every test but the sandbox ones brings its own answer.
const READY = async (): Promise<SandboxCheck> => ({ ok: true });
const codexCliStatus = (options: CodexCliStatusOptions) => checkStatus({ sandboxCheck: READY, ...options });

type Reply = { readonly exitCode: number; readonly out?: string } | "missing" | "timeout";

const VERSION = "codex --no-daemon --version --disable daemon_auto_start";
const LOGIN = "codex --no-daemon login status --disable daemon_auto_start";

/** A runner that answers each argv (joined by spaces) with a fixed reply. */
function fakeRunner(replies: Readonly<Record<string, Reply>>): ProcessRunner & { argvs: string[] } {
  const argvs: string[] = [];
  return {
    argvs,
    run: async (request: RunRequest): Promise<RunResult> => {
      const argv = "argv" in request.command ? request.command.argv.join(" ") : request.command.shell;
      argvs.push(argv);
      const reply = replies[argv] ?? "missing";
      if (reply === "missing") return { kind: "not-started", reason: "spawn-error", message: "ENOENT", code: "ENOENT" };
      if (reply === "timeout") return { kind: "finished", pid: 2, exitCode: null, signal: "SIGTERM", timedOut: true, aborted: false, startedAt: 0, endedAt: 0, durationMs: 0 };
      for (const line of (reply.out ?? "").split("\n")) request.stdout?.onLine?.(line);
      return { kind: "finished", pid: 2, exitCode: reply.exitCode, signal: null, timedOut: false, aborted: false, startedAt: 0, endedAt: 0, durationMs: 0 };
    },
  };
}

describe("codexCliStatus", () => {
  it("reports an installed CLI that is logged in, with its version, and runs only the two read-only commands, never into the daemon", async () => {
    const runner = fakeRunner({ [VERSION]: { exitCode: 0, out: "codex-cli 0.172.0" }, [LOGIN]: { exitCode: 0, out: "Logged in using ChatGPT" } });
    expect(await codexCliStatus({ runner })).toEqual({ cliId: "codex-cli", installed: true, loggedIn: true, version: "0.172.0" });
    expect(runner.argvs).toEqual([VERSION, LOGIN]);
  });

  it("does not read the login text: the exit code is the answer", async () => {
    const runner = fakeRunner({ [VERSION]: { exitCode: 0, out: "codex-cli 0.172.0" }, [LOGIN]: { exitCode: 0, out: "Logged in as someone@example.com" } });
    expect(JSON.stringify(await codexCliStatus({ runner }))).not.toContain("someone@example.com");
  });

  it("says the CLI is missing when it does not start", async () => {
    expect(await codexCliStatus({ runner: fakeRunner({}) })).toEqual({ cliId: "codex-cli", installed: false, loggedIn: false, message: expect.stringContaining("not installed") });
  });

  it("says a CLI whose version check fails is broken", async () => {
    const status = await codexCliStatus({ runner: fakeRunner({ [VERSION]: { exitCode: 1 } }) });
    expect(status).toMatchObject({ installed: false, loggedIn: false, message: expect.stringContaining("reinstall") });
  });

  it("says a broken settings file is the problem, not that the CLI is logged out", async () => {
    const runner = fakeRunner({ [VERSION]: { exitCode: 0, out: "codex-cli 0.172.0" }, [LOGIN]: { exitCode: 1, out: "Error loading configuration: invalid TOML" } });
    expect(await codexCliStatus({ runner })).toMatchObject({ installed: true, loggedIn: false, message: expect.stringContaining("could not read its settings file") });
  });

  it("says a CLI that is not logged in how to sign in", async () => {
    const runner = fakeRunner({ [VERSION]: { exitCode: 0, out: "codex-cli 0.172.0" }, [LOGIN]: { exitCode: 1, out: "Not logged in" } });
    expect(await codexCliStatus({ runner })).toEqual({ cliId: "codex-cli", installed: true, loggedIn: false, version: "0.172.0", message: expect.stringContaining("codex login") });
  });

  it("marks a logged-in CLI older than the minimum, and one whose version cannot be read", async () => {
    const loggedInOn = (out: string) => fakeRunner({ [VERSION]: { exitCode: 0, out }, [LOGIN]: { exitCode: 0 } });
    expect(await codexCliStatus({ runner: loggedInOn("codex-cli 0.171.0") })).toEqual({ cliId: "codex-cli", installed: true, loggedIn: true, version: "0.171.0", message: expect.stringContaining("0.172.0 or newer") });
    expect(await codexCliStatus({ runner: loggedInOn("codex-cli 0.172.0") })).not.toHaveProperty("message");
    expect(await codexCliStatus({ runner: loggedInOn("weird") })).toMatchObject({ installed: true, loggedIn: true, message: expect.stringContaining("could not read") });
  });

  it("reports a CLI that does not answer as unknown, not as missing or logged out", async () => {
    expect(await codexCliStatus({ runner: fakeRunner({ [VERSION]: "timeout" }) })).toMatchObject({ installed: true, loggedIn: false, timedOut: true });
    const runner = fakeRunner({ [VERSION]: { exitCode: 0, out: "codex-cli 0.172.0" }, [LOGIN]: "timeout" });
    expect(await codexCliStatus({ runner })).toMatchObject({ installed: true, loggedIn: false, timedOut: true, version: "0.172.0" });
  });

  it("says what is wrong with a sandbox that does not work, and what to do, once the CLI itself is fine", async () => {
    const runner = fakeRunner({ [VERSION]: { exitCode: 0, out: "codex-cli 0.172.0" }, [LOGIN]: { exitCode: 0 } });
    const sandboxCheck = async (): Promise<SandboxCheck> => ({ ok: false, problem: "Codex CLI's sandbox does not run a command on this machine.", fix: "Allow it: https://tokama.dev/docs/linux-sandbox" });
    expect(await checkStatus({ runner, sandboxCheck })).toEqual({
      cliId: "codex-cli",
      installed: true,
      loggedIn: true,
      version: "0.172.0",
      message: "Codex CLI's sandbox does not run a command on this machine. Allow it: https://tokama.dev/docs/linux-sandbox Then check again.",
    });
    // A version problem comes first, and the sandbox is not run for it.
    let ran = false;
    const old = fakeRunner({ [VERSION]: { exitCode: 0, out: "codex-cli 0.171.0" }, [LOGIN]: { exitCode: 0 } });
    expect(await checkStatus({ runner: old, sandboxCheck: async () => ((ran = true), { ok: true }) })).toMatchObject({ message: expect.stringContaining("0.172.0 or newer") });
    expect(ran).toBe(false);
  });

  it("calls a sandbox check that ran out of time unknown, not a sandbox that does not work", async () => {
    const runner = fakeRunner({ [VERSION]: { exitCode: 0, out: "codex-cli 0.172.0" }, [LOGIN]: { exitCode: 0 } });
    // The default budget is 12 s of real time; a check that fails after the budget signal fired is the same case, so the test fires it by failing late on a short fake.
    const sandboxCheck = async (signal: AbortSignal): Promise<SandboxCheck> => {
      await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
      return { ok: false, problem: "The check was stopped." };
    };
    const started = Date.now();
    const status = await checkStatus({ runner, sandboxCheck, sandboxBudgetMs: 50 });
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(status).toMatchObject({ installed: true, loggedIn: false, timedOut: true, version: "0.172.0" });
  });

  it("stops a sandbox check that is running when the caller's signal fires, and passes the signal to each command", async () => {
    const runner = fakeRunner({ [VERSION]: { exitCode: 0, out: "codex-cli 0.172.0" }, [LOGIN]: { exitCode: 0 } });
    const signals: (AbortSignal | undefined)[] = [];
    const inner = runner.run;
    runner.run = (request) => (signals.push(request.signal), inner(request));
    const stop = new AbortController();
    let sandboxSignal: AbortSignal | undefined;
    const sandboxCheck = async (signal: AbortSignal): Promise<SandboxCheck> => {
      sandboxSignal = signal;
      await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
      return { ok: false, problem: "The check was stopped." };
    };
    const pending = checkStatus({ runner, sandboxCheck, signal: stop.signal });
    await new Promise((resolve) => setTimeout(resolve, 20));
    stop.abort();
    await pending;
    expect(sandboxSignal?.aborted).toBe(true);
    expect(signals).toEqual([stop.signal, stop.signal]);
  });

  it("says a status stopped while a command runs, or before it starts, did not answer: not missing and not logged out", async () => {
    for (const stopAt of ["during", "before"] as const) {
      const stop = new AbortController();
      if (stopAt === "before") stop.abort();
      const runner: ProcessRunner = {
        run: async () => {
          stop.abort();
          return stopAt === "before" ? { kind: "not-started", reason: "spawn-error", message: "aborted", code: "ABORTED" } : { kind: "finished", pid: 2, exitCode: 1, signal: "SIGTERM", timedOut: false, aborted: true, startedAt: 0, endedAt: 0, durationMs: 0 };
        },
      };
      expect(await codexCliStatus({ runner, signal: stop.signal })).toMatchObject({ installed: true, loggedIn: false, timedOut: true });
    }
  });

  it("starts the command it is given", async () => {
    const runner = fakeRunner({ "/opt/codex --no-daemon --version --disable daemon_auto_start": { exitCode: 0, out: "codex-cli 0.172.0" }, "/opt/codex --no-daemon login status --disable daemon_auto_start": { exitCode: 0 } });
    expect(await codexCliStatus({ runner, command: ["/opt/codex"] })).toMatchObject({ loggedIn: true });
  });
});
