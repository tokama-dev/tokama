import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createProcessRunner } from "../../../kernel/process/index.js";
import type { AgentCallRequest, AgentRuntime } from "../../../kernel/ports/index.js";
import { describeAgentRuntimeContract } from "../../../kernel/ports/testing/contracts.js";
import type { SandboxCheck } from "../../../kernel/sandbox/index.js";
import type { AgentCallEvent } from "../../../kernel/schemas/index.js";
import { COMMAND_LIST_PROBLEM } from "./args.js";
import { createCodexCliRuntime, type CodexCliOptions } from "./runtime.js";
import { UPDATE_COMMAND } from "./version.js";

// Runs the adapter against testing/fake-codex.ts through the real process runner and the real
// process table. The fake CLI starts no sandbox: the sandbox check is answered by the test.

const SLOW = { timeout: 20_000 };
const FAKE = join(import.meta.dirname, "testing", "fake-codex.ts");
const READY = async (): Promise<SandboxCheck> => ({ ok: true });
const runtime = (env?: Record<string, string>, extra: Partial<CodexCliOptions> = {}): AgentRuntime =>
  createCodexCliRuntime({
    command: [process.execPath, FAKE],
    // Short graces keep the stop tests fast.
    runner: createProcessRunner({ killGraceMs: 200, drainMs: 500 }),
    stopGraceMs: 400,
    sandboxCheck: READY,
    ...(env !== undefined && { env }),
    ...extra,
  });

let dir: string;
const tracked: number[] = [];
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tokama-codex-"));
});
afterEach(() => {
  for (const pid of tracked.splice(0)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // already gone
    }
  }
  rmSync(dir, { recursive: true, force: true });
});

const request = (prompt: string, extra: Partial<AgentCallRequest> = {}): AgentCallRequest => ({ model: "gpt-6.2-sol", prompt, cwd: dir, timeoutMs: 60_000, ...extra });
const editing = (prompt: string, extra: Partial<AgentCallRequest> = {}): AgentCallRequest =>
  request(prompt, { limits: { edit: true, commands: [], web: false }, sandbox: { writableRoot: dir, readOnlyRoots: [], network: { allow: [], unlisted: "deny" } }, ...extra });

async function collect(stream: AsyncIterable<AgentCallEvent>): Promise<AgentCallEvent[]> {
  const events: AgentCallEvent[] = [];
  for await (const event of stream) events.push(event);
  return events;
}
const run = (rt: AgentRuntime, req: AgentCallRequest, signal = new AbortController().signal) => collect(rt.launch(req, signal));
const endOf = (events: AgentCallEvent[]) => {
  const end = events.at(-1);
  if (end?.type !== "end") throw new Error("no end event");
  return end;
};
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const until = async (check: () => boolean, ms = 5_000) => {
  for (const start = Date.now(); !check() && Date.now() - start < ms; ) await new Promise((resolve) => setTimeout(resolve, 20));
  return check();
};
/** The pid a scenario's `command <pid>` message names. */
const commandPid = (events: AgentCallEvent[]): number => {
  const said = events.flatMap((event) => (event.type === "text" ? [event.text] : [])).join("\n");
  const pid = Number(/command (\d+)/.exec(said)?.[1]);
  tracked.push(pid);
  return pid;
};
/** Starts a call and collects it in the background, until the command is running. */
async function startRunning(prompt: string, rt: AgentRuntime, extra: Partial<AgentCallRequest> = {}) {
  const controller = new AbortController();
  const events: AgentCallEvent[] = [];
  const done = (async () => {
    for await (const event of rt.launch(request(prompt, extra), controller.signal)) events.push(event);
  })();
  await until(() => events.some((event) => event.type === "text"));
  return { controller, events, done, pid: commandPid(events) };
}

describeAgentRuntimeContract("codex-cli", () => ({
  runtime: runtime(),
  completing: request("read-only"),
  failing: request("crash"),
  hanging: request("hang"),
}));

describe("createCodexCliRuntime: calls", () => {
  it("runs a read-only call and returns its events and usage", SLOW, async () => {
    const events = await run(runtime(), request("read-only"));
    expect(events[0]).toMatchObject({ type: "started", pid: expect.any(Number) });
    expect(events.map((event) => event.type)).toContain("tool_call");
    expect(endOf(events)).toMatchObject({ outcome: "completed", usage: { input: 31935 - 15744, output: 238, cacheRead: 15744, cacheWrite: 0 } });
  });

  it("names the cut line as the cause when a call ends without a result because every line was over the line limit", SLOW, async () => {
    const limited = runtime(undefined, { runner: createProcessRunner({ killGraceMs: 200, drainMs: 500, maxLineChars: 20 }) });
    const events = await run(limited, request("read-only"));
    expect(endOf(events)).toMatchObject({ outcome: "failed", errorKind: "crash", problem: "output_unreadable", error: expect.stringContaining("longer than Tokama reads") });
  });

  it("marks the end outputCut when a line was cut but the call still ended with a result", SLOW, async () => {
    const limited = runtime(undefined, { runner: createProcessRunner({ killGraceMs: 200, drainMs: 500, maxLineChars: 5000 }) });
    expect(endOf(await run(limited, request("long-line")))).toMatchObject({ outcome: "completed", outputCut: true });
    expect(endOf(await run(runtime(), request("long-line")))).not.toHaveProperty("outputCut");
  });

  it("does not mark outputCut when the cut line was the result: the failure says so", SLOW, async () => {
    const limited = runtime(undefined, { runner: createProcessRunner({ killGraceMs: 200, drainMs: 500, maxLineChars: 20 }) });
    expect(endOf(await run(limited, request("read-only")))).not.toHaveProperty("outputCut");
  });

  it("runs an editing call, and starts the CLI in the working folder with its own temp folder, removed afterwards", SLOW, async () => {
    // The call makes its temp folder in the system temp folder, which tests running at the same time also use.
    // Pointing it at a folder of this test alone keeps their folders out of the listing.
    const own = join(dir, "tmp");
    mkdirSync(own);
    const outer = process.env["TMPDIR"];
    process.env["TMPDIR"] = own;
    let events: AgentCallEvent[];
    try {
      events = await run(runtime({ CODEX_HOME: "/codex-home" }), editing("echo", { role: "Be careful." }));
    } finally {
      if (outer === undefined) delete process.env["TMPDIR"];
      else process.env["TMPDIR"] = outer;
    }
    const said = events.flatMap((event) => (event.type === "text" ? [event.text] : [])).join("");
    const seen = JSON.parse(said) as { argv: string[]; cwd: string; env: string[]; tmpdir: string };
    expect(endOf(events).outcome).toBe("completed");
    expect(seen.argv).toContain("--no-daemon");
    expect(seen.argv).toContain("--ignore-user-config");
    expect(seen.argv.at(-1)).toBe("-");
    expect(seen.argv.some((word) => word.startsWith("developer_instructions="))).toBe(true);
    expect(seen.env).toEqual(expect.arrayContaining(["CODEX_HOME", "PATH", "TMPDIR"]));
    expect(seen.env).not.toContain("OPENAI_API_KEY");
    expect(seen.tmpdir.startsWith(join(realpathSync(own), "tokama-codex-"))).toBe(true);
    expect(seen.argv.find((word) => word.startsWith("permissions.tokama.filesystem="))).toContain(`"${seen.tmpdir}"="write"`);
    expect(existsSync(seen.tmpdir)).toBe(false);
    expect(readdirSync(own)).toEqual([]);
  });

  it("closes Codex's own folder to commands, besides the folders it is given", SLOW, async () => {
    const events = await run(runtime({ CODEX_HOME: "/elsewhere/codex-home" }, { closedDirs: ["/run/engine"] }), request("echo"));
    const seen = JSON.parse(events.flatMap((event) => (event.type === "text" ? [event.text] : [])).join("")) as { argv: string[] };
    const filesystem = seen.argv.find((word) => word.startsWith("permissions.tokama.filesystem=")) ?? "";
    expect(filesystem).toContain('"/elsewhere/codex-home"="none"');
    expect(filesystem).toContain('"/run/engine"="none"');
  });

  it("closes the environment files of the repo a linked worktree belongs to, and of no repo for a plain folder", SLOW, async () => {
    const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" });
    const repo = join(dir, "repo");
    mkdirSync(repo);
    git(repo, "init", "-q", "-b", "main");
    git(repo, "commit", "-q", "--allow-empty", "-m", "seed");
    const worktree = join(repo, ".tokama", "wt", "item");
    git(repo, "worktree", "add", "-q", "-b", "item", worktree);
    const filesystemOf = async (cwd: string) => {
      const events = await run(runtime(), request("echo", { cwd }));
      const seen = JSON.parse(events.flatMap((event) => (event.type === "text" ? [event.text] : [])).join("")) as { argv: string[] };
      return seen.argv.find((word) => word.startsWith("permissions.tokama.filesystem=")) ?? "";
    };
    const real = realpathSync(repo);
    expect(await filesystemOf(worktree)).toContain(`"${real}/**/.env.*"="none"`);
    expect(await filesystemOf(repo)).toContain(`"${real}/**/*.env"="none"`);
    expect(await filesystemOf(dir)).not.toContain(`"${real}/`);
  });

  it("closes the environment files of every repo the engine knows, read at each call", SLOW, async () => {
    let repos = ["/repos/orders-api"];
    const rt = runtime(undefined, { repoRoots: () => repos });
    const filesystem = async () => {
      const events = await run(rt, request("echo"));
      const seen = JSON.parse(events.flatMap((event) => (event.type === "text" ? [event.text] : [])).join("")) as { argv: string[] };
      return seen.argv.find((word) => word.startsWith("permissions.tokama.filesystem=")) ?? "";
    };
    expect(await filesystem()).toContain('"/repos/orders-api/**/.env.*"="none"');
    repos = ["/repos/orders-api", "/repos/billing"];
    expect(await filesystem()).toContain('"/repos/billing/**/*.env"="none"');
  });

  it("leaves out, and logs, another repo whose path has a glob character, instead of failing every call", SLOW, async () => {
    const logged: string[] = [];
    const rt = runtime(undefined, { repoRoots: () => ["/repos/[client]/api", "/repos/billing"], log: (message) => logged.push(message) });
    const events = await run(rt, request("echo"));
    expect(endOf(events).outcome).toBe("completed");
    const seen = JSON.parse(events.flatMap((event) => (event.type === "text" ? [event.text] : [])).join("")) as { argv: string[] };
    const filesystem = seen.argv.find((word) => word.startsWith("permissions.tokama.filesystem=")) ?? "";
    expect(filesystem).toContain('"/repos/billing/**/*.env"="none"');
    expect(filesystem).not.toContain("[client]");
    expect(logged).toEqual([expect.stringContaining("/repos/[client]/api")]);
  });

  it("refuses a call in a repo whose own path has a glob character, with the reason", SLOW, async () => {
    const odd = join(dir, "repo[1]");
    mkdirSync(odd);
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: odd });
    const end = endOf(await run(runtime(), request("echo", { cwd: odd })));
    expect(end).toMatchObject({ outcome: "failed", error: expect.stringContaining("glob character") });
  });

  it("refuses a call that must answer from its prompt alone (a helper), before any check", SLOW, async () => {
    let checked = false;
    const rt = runtime(undefined, { sandboxCheck: async () => ((checked = true), { ok: true }) });
    expect(endOf(await run(rt, request("read-only", { plain: true })))).toMatchObject({ outcome: "failed", error: "Helpers can't run on Codex CLI yet: it always gives the model a shell." });
    expect(checked).toBe(false);
  });

  it("classifies a failure by the CLI's words, and keeps what was used", SLOW, async () => {
    expect(endOf(await run(runtime(), request("auth-failed")))).toMatchObject({ outcome: "failed", errorKind: "auth", error: expect.stringContaining("401") });
    expect(endOf(await run(runtime(), request("quota")))).toMatchObject({ outcome: "failed", errorKind: "quota" });
    expect(endOf(await run(runtime(), request("rate-limited")))).toMatchObject({ outcome: "failed", errorKind: "rate_limit" });
    expect(endOf(await run(runtime(), request("crash")))).toMatchObject({ outcome: "failed", errorKind: "crash", error: "Error: something broke" });
  });

  it("tells a Codex that is too old for a setting to update", SLOW, async () => {
    const end = endOf(await run(runtime(), request("unknown-config")));
    expect(end).toMatchObject({ outcome: "failed", errorKind: "crash", error: expect.stringContaining(UPDATE_COMMAND) });
  });

  it("stops and fails a call whose stream has an error event before the turn started", SLOW, async () => {
    const started = Date.now();
    const end = endOf(await run(runtime(), request("error-before-turn")));
    expect(end).toMatchObject({ outcome: "failed", error: expect.stringContaining("unknown configuration field") });
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it("fails a call that has a warning item before the turn, as Codex prints on Linux for a `**` pattern without a depth cap", SLOW, async () => {
    expect(endOf(await run(runtime(), request("warning-before-turn")))).toMatchObject({ outcome: "failed", error: expect.stringContaining("unbounded `**`") });
  });

  it("stops and fails a call that searched the web in a step with web search off", SLOW, async () => {
    expect(endOf(await run(runtime(), request("web-search")))).toMatchObject({ outcome: "failed", errorKind: "crash", error: expect.stringContaining("web search turned off") });
    expect(endOf(await run(runtime(), request("web-search", { limits: { edit: false, commands: [], web: true } }))).outcome).toBe("completed");
  });
});

describe("createCodexCliRuntime: refusals", () => {
  it("refuses a call without a timeout, and a list of commands", SLOW, async () => {
    expect(endOf(await run(runtime(), { model: "m", prompt: "read-only", cwd: dir }))).toMatchObject({ outcome: "failed", error: "a Codex CLI call needs timeoutMs" });
    expect(endOf(await run(runtime(), request("read-only", { limits: { edit: false, commands: ["npm test:*"], web: false } })))).toMatchObject({ outcome: "failed", error: COMMAND_LIST_PROBLEM });
  });

  it("refuses a call that edits without a sandbox, or with a writable folder other than its own", SLOW, async () => {
    expect(endOf(await run(runtime(), request("read-only", { limits: { edit: true, commands: [], web: false } })))).toMatchObject({ outcome: "failed", error: expect.stringContaining("will not let Codex CLI edit files") });
    const elsewhere = editing("read-only", { sandbox: { writableRoot: tmpdir(), readOnlyRoots: [], network: { allow: [], unlisted: "deny" } } });
    expect(endOf(await run(runtime(), elsewhere))).toMatchObject({ outcome: "failed", error: expect.stringContaining("writable folder must be the folder the call runs in") });
  });

  it("names a Codex CLI that is not installed", SLOW, async () => {
    const missing = createCodexCliRuntime({ command: [join(dir, "no-such-codex")], sandboxCheck: READY });
    expect(endOf(await run(missing, request("read-only")))).toMatchObject({ outcome: "failed", errorKind: "crash", problem: "cli_missing" });
  });

  it("refuses a Codex older than the minimum, and one that prints no version", SLOW, async () => {
    expect(endOf(await run(runtime({ FAKE_CODEX_VERSION: "codex-cli 0.171.0" }), request("read-only")))).toMatchObject({ outcome: "failed", error: expect.stringContaining("0.172.0 or newer") });
    expect(endOf(await run(runtime({ FAKE_CODEX_VERSION: "weird" }), request("read-only")))).toMatchObject({ outcome: "failed", error: expect.stringContaining("could not read the Codex CLI version") });
    expect(endOf(await run(runtime({ FAKE_CODEX_VERSION: "exit-3" }), request("read-only")))).toMatchObject({ outcome: "failed", error: expect.stringContaining("exited with code 3") });
  });

  it("refuses a call on a machine whose sandbox does not work, with the fix, and checks again on the next call", SLOW, async () => {
    let calls = 0;
    let ok = false;
    const sandboxCheck = async (): Promise<SandboxCheck> => {
      calls++;
      return ok ? { ok: true } : { ok: false, problem: "Codex CLI's sandbox does not run a command on this machine.", fix: "Allow it: https://tokama.dev/docs/linux-sandbox" };
    };
    const rt = runtime(undefined, { sandboxCheck });
    expect(endOf(await run(rt, request("read-only")))).toMatchObject({ outcome: "failed", problem: "sandbox_refused", error: "Codex CLI's sandbox does not run a command on this machine. Allow it: https://tokama.dev/docs/linux-sandbox Then retry the step." });
    ok = true;
    expect(endOf(await run(rt, request("read-only"))).outcome).toBe("completed");
    // A pass is kept for the same profile and version; the other profile is checked on its own.
    expect(endOf(await run(rt, request("read-only"))).outcome).toBe("completed");
    expect(calls).toBe(2);
    expect(endOf(await run(rt, editing("read-only"))).outcome).toBe("completed");
    expect(calls).toBe(3);
  });

  it("ends a call whose sandbox check throws with a failed end event, not a throw", SLOW, async () => {
    const rt = runtime(undefined, { sandboxCheck: () => Promise.reject(new Error("disk full")) });
    expect(endOf(await run(rt, request("read-only")))).toMatchObject({ outcome: "failed", errorKind: "crash", error: expect.stringContaining("disk full") });
  });

  it("gives the check the folder the call runs in", SLOW, async () => {
    const seen: string[] = [];
    await run(runtime(undefined, { sandboxCheck: async (_edit, _signal, cwd) => (seen.push(cwd), { ok: true }) }), request("read-only"));
    expect(seen).toEqual([dir]);
  });

  it("ends as aborted, without starting anything, when the signal fired before the start", SLOW, async () => {
    const events = await run(runtime(), request("hang"), AbortSignal.abort());
    expect(events.map((event) => event.type)).toEqual(["end"]);
    expect(endOf(events).outcome).toBe("aborted");
  });
});

describe("createCodexCliRuntime: stopping", () => {
  it("ends the call as aborted on a signal, and ends the command in its own group", SLOW, async () => {
    const { controller, events, done, pid } = await startRunning("hang-with-command", runtime());
    expect(alive(pid)).toBe(true);
    controller.abort();
    await done;
    expect(endOf(events)).toMatchObject({ outcome: "aborted" });
    expect(await until(() => !alive(pid))).toBe(true);
  });

  it("kills a command the CLI leaves running when it exits on SIGINT", SLOW, async () => {
    const { controller, events, done, pid } = await startRunning("leave-command-on-interrupt", runtime());
    controller.abort();
    await done;
    expect(endOf(events).outcome).toBe("aborted");
    expect(await until(() => !alive(pid))).toBe(true);
  });

  it("kills the CLI and its command when the CLI ignores SIGINT", SLOW, async () => {
    const { controller, events, done, pid } = await startRunning("ignore-interrupt", runtime());
    const root = events.find((event) => event.type === "started");
    controller.abort();
    await done;
    expect(endOf(events).outcome).toBe("aborted");
    expect(await until(() => !alive(pid))).toBe(true);
    expect(root?.type === "started" && alive(root.pid)).toBe(false);
  });

  it("fails a call that runs past its timeout, and ends its command", SLOW, async () => {
    const { events, done, pid } = await startRunning("hang-with-command", runtime(), { timeoutMs: 800 });
    await done;
    expect(endOf(events)).toMatchObject({ outcome: "failed", errorKind: "timeout", error: "timed out after 800 ms" });
    expect(await until(() => !alive(pid))).toBe(true);
  });

  it("completes a call whose CLI lingers after its result, and ends the CLI", SLOW, async () => {
    const events: AgentCallEvent[] = [];
    for await (const event of runtime(undefined, { resultGraceMs: 300 }).launch(request("result-then-hang"), new AbortController().signal)) events.push(event);
    expect(endOf(events).outcome).toBe("completed");
    const root = events[0];
    expect(root?.type === "started" && (await until(() => !alive(root.pid)))).toBe(true);
  });

  it("ends the tree when the caller stops reading", SLOW, async () => {
    const rt = runtime();
    let pid = 0;
    const seen: AgentCallEvent[] = [];
    for await (const event of rt.launch(request("hang-with-command"), new AbortController().signal)) {
      seen.push(event);
      if (event.type === "text") {
        pid = commandPid(seen);
        break;
      }
    }
    expect(pid).toBeGreaterThan(1);
    expect(await until(() => !alive(pid))).toBe(true);
  });
});
