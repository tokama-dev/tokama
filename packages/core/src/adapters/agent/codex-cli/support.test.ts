import { existsSync } from "node:fs";
import { connect } from "node:net";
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

const WORKING = (command: string[]): Answer => {
  if (command[0] === "cat" && command[1]?.endsWith("ok.txt")) return { exitCode: 0, out: "ok" };
  return { exitCode: 1, out: "Operation not permitted" };
};
const check = (runner: ProcessRunner, extra: Partial<Parameters<typeof checkCodexSandbox>[0]> = {}) =>
  checkCodexSandbox({ command: ["codex"], runner, edit: true, signal: new AbortController().signal, platform: "darwin", ...extra });

describe("checkCodexSandbox", () => {
  it("passes a sandbox that runs a command and refuses the decoy secret and the write", async () => {
    const { runner } = sandboxRunner(WORKING);
    expect(await check(runner)).toEqual({ ok: true });
    expect(await check(runner, { edit: false })).toEqual({ ok: true });
  });

  it("runs the sandbox with the same profile a call gets, in a decoy home, never in the real one, and cleans up", async () => {
    const { runner, requests } = sandboxRunner(WORKING);
    await check(runner);
    expect(requests).toHaveLength(5);
    const first = requests[0];
    const argv = first !== undefined && "argv" in first.command ? first.command.argv : [];
    expect(argv.slice(0, 5)).toEqual(["codex", "--no-daemon", "sandbox", "--disable", "daemon_auto_start"]);
    expect(argv).toContain("default_permissions=\"tokama\"");
    expect(argv).toContain("-P");
    const env = first?.env ?? {};
    expect(env["HOME"]).toMatch(/tokama-codex-probe-[^/]+\/home$/);
    expect(env["CODEX_HOME"]).toMatch(/tokama-codex-probe-[^/]+\/codex-home$/);
    expect(env["TMPDIR"]).toMatch(/tokama-codex-probe-[^/]+\/tmp$/);
    expect(existsSync(env["HOME"] ?? "/")).toBe(false);
  });

  it("fails when no command runs: not found, a non-zero exit, or no output", async () => {
    expect(await check(sandboxRunner(() => "not-started").runner)).toMatchObject({ ok: false, problem: expect.stringContaining("does not run a command on this machine") });
    expect(await check(sandboxRunner(() => ({ exitCode: 1, out: "bwrap: No permissions to create new namespace" })).runner)).toMatchObject({ ok: false, problem: expect.stringContaining("No permissions to create new namespace") });
    expect(await check(sandboxRunner(() => ({ exitCode: 0, out: "" })).runner)).toMatchObject({ ok: false });
  });

  it("fails closed when the sandbox lets a command read a closed folder, or write where it may not", async () => {
    const leaks = sandboxRunner((command) => (command[1]?.endsWith("decoy") ? { exitCode: 0, out: "TOKAMA-DECOY-SECRET" } : WORKING(command)));
    expect(await check(leaks.runner)).toMatchObject({ ok: false, problem: expect.stringContaining("read a file in a folder Tokama closes") });
    const writes = sandboxRunner((command) => (command[0] === "sh" ? { exitCode: 0 } : WORKING(command)));
    expect(await check(writes.runner)).toMatchObject({ ok: false, problem: expect.stringContaining("write outside the working folder") });
    expect(await check(writes.runner, { edit: false })).toMatchObject({ ok: false, problem: expect.stringContaining("write in a read-only step") });
  });

  it("fails closed when the sandbox lets a command read an environment file of the working folder", async () => {
    const leaks = sandboxRunner((command) => (command[0] === "sh" && command[2]?.includes(".env") ? { exitCode: 0, out: "TOKAMA-DECOY-ENV" } : WORKING(command)));
    expect(await check(leaks.runner)).toMatchObject({ ok: false, problem: expect.stringContaining("read an environment file") });
  });

  it("fails closed when a command can open a network connection to a listener on this machine, and passes when it cannot", async () => {
    // A runner whose sandbox lets the `bash` command through: it really connects to the port in the command.
    const open: ProcessRunner = {
      run: async (request) => {
        const argv: readonly string[] = "argv" in request.command ? request.command.argv : [];
        const command = argv.slice(argv.indexOf("--") + 1);
        const port = /\/dev\/tcp\/127\.0\.0\.1\/(\d+)/.exec(command[2] ?? "")?.[1];
        if (command[0] === "bash" && port !== undefined) {
          await new Promise<void>((resolve) => {
            const socket = connect(Number(port), "127.0.0.1");
            socket.on("error", () => resolve());
            socket.on("connect", () => (socket.destroy(), resolve()));
          });
          return { kind: "finished", pid: 2, exitCode: 0, signal: null, timedOut: false, aborted: false, startedAt: 0, endedAt: 0, durationMs: 0 };
        }
        return sandboxRunner(WORKING).runner.run(request);
      },
    };
    expect(await check(open)).toMatchObject({ ok: false, problem: expect.stringContaining("network connection") });
    expect(await check(sandboxRunner(WORKING).runner)).toEqual({ ok: true });
  });

  it("never throws: a runner that rejects or a temp folder that cannot be made is a failed check", async () => {
    const rejecting: ProcessRunner = { run: () => Promise.reject(new Error("spawn exploded")) };
    expect(await check(rejecting)).toMatchObject({ ok: false, problem: expect.stringContaining("spawn exploded") });
  });

  it("starts the CLI in the folder it is given, as the call does", async () => {
    const { runner, requests } = sandboxRunner(WORKING);
    await check(runner, { cwd: "/repos/orders-api" });
    expect(requests.map((request) => request.cwd)).toEqual(Array(5).fill("/repos/orders-api"));
  });

  it("does not take a command that did not finish for a refusal", async () => {
    const slow = sandboxRunner((command) => (command[1]?.endsWith("decoy") ? { exitCode: null } : WORKING(command)));
    expect(await check(slow.runner)).toMatchObject({ ok: false, problem: expect.stringContaining("did not finish the check in time") });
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
