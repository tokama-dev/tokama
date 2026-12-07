import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { manualClock } from "../../../kernel/clock/index.js";
import { jsonFingerprint } from "../../../kernel/hash/index.js";
import { createProcessRunner, posixOrphanTable, type ProcessRunner } from "../../../kernel/process/index.js";
import type { AgentCallRequest, AgentRuntime, ConnectionHandOver } from "../../../kernel/ports/index.js";
import { Secret } from "../../../kernel/secrets/index.js";
import { describeAgentRuntimeContract } from "../../../kernel/ports/testing/contracts.js";
import type { AgentCallEvent } from "../../../kernel/schemas/index.js";
import { createClaudeCodeRuntime, type ClaudeCodeOptions } from "./index.js";
import { OWN_SETUP_OFF_NOTE } from "./runtime.js";

// Runs the adapter against testing/fake-claude.ts through the real process runner. Kill cases
// ported from ai-pipeline tests/test_claude_call.py (timeout, stop, background tools).

const SLOW = { timeout: 20_000 };
const FAKE = join(import.meta.dirname, "testing", "fake-claude.ts");
const runtime = (env?: Record<string, string>, extra: Partial<ClaudeCodeOptions> = {}): AgentRuntime =>
  createClaudeCodeRuntime({
    command: [process.execPath, FAKE],
    // A short grace keeps the stop tests fast.
    runner: createProcessRunner({ killGraceMs: 200, drainMs: 500 }),
    // On, as most of these tests expect; the cases for the switch say otherwise.
    ownSetup: () => true,
    ...(env !== undefined && { env }),
    ...extra,
  });

/** A runtime that is given no hook for the switch. */
const unhooked = (): AgentRuntime => createClaudeCodeRuntime({ command: [process.execPath, FAKE], runner: createProcessRunner({ killGraceMs: 200, drainMs: 500 }) });

let dir: string;
const tracked: number[] = [];
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tokama-claude-"));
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

const request = (prompt: string, extra: Partial<AgentCallRequest> = {}): AgentCallRequest => ({
  model: "claude-haiku-5-5",
  prompt,
  cwd: dir,
  timeoutMs: 60_000,
  ...extra,
});

/** What the fake CLI saw: its argv, working directory and environment variable names. */
function echoOf(events: AgentCallEvent[]): { argv: string[]; cwd: string; env: string[]; connectors: string | null } {
  const said = events.find((event) => event.type === "text");
  if (said?.type !== "text") throw new Error("no text event");
  return JSON.parse(said.text) as { argv: string[]; cwd: string; env: string[]; connectors: string | null };
}

async function collect(stream: AsyncIterable<AgentCallEvent>): Promise<AgentCallEvent[]> {
  const events: AgentCallEvent[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

function end(events: AgentCallEvent[]): Extract<AgentCallEvent, { type: "end" }> {
  const last = events.at(-1);
  if (last?.type !== "end") throw new Error(`no end event in ${JSON.stringify(events)}`);
  return last;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function waitGone(pid: number): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (isAlive(pid)) {
    if (Date.now() > deadline) throw new Error(`pid ${pid} is still running`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describeAgentRuntimeContract("claude-code", () => ({
  runtime: runtime(),
  completing: request("success"),
  failing: request("crash"),
  hanging: request("hang"),
}));

describe("Claude Code runtime", SLOW, () => {
  it("starts with the pid, streams the events, and ends with usage, session id and wall time", async () => {
    const events = await collect(runtime().launch(request("success"), new AbortController().signal));
    const [started] = events;
    expect(started?.type).toBe("started");
    expect(events.map((event) => event.type)).toEqual(["started", "rate_limit", "turn", "text", "tool_call", "tool_result", "turn", "text", "tool_call", "tool_result", "turn", "text", "end"]);
    expect(end(events)).toEqual({
      type: "end",
      outcome: "completed",
      usage: { input: 5440, output: 213, cacheRead: 10831, cacheWrite: 0 },
      modelUsage: { "qwen3-coder:30b": { input: 5440, output: 213, cacheRead: 10831, cacheWrite: 0 } },
      costUsd: expect.closeTo(0.0281862, 6),
      sessionId: "d4bc8b9c-641c-40df-bc38-952463fb9366",
      durationMs: expect.any(Number),
    });
  });

  it("names the cut line as the cause when a call ends without a result because every line was over the line limit", async () => {
    const limited = runtime(undefined, { runner: createProcessRunner({ killGraceMs: 200, drainMs: 500, maxLineChars: 20 }) });
    const finished = end(await collect(limited.launch(request("success"), new AbortController().signal)));
    expect(finished).toMatchObject({ outcome: "failed", errorKind: "crash", problem: "output_unreadable", error: expect.stringContaining("longer than Tokama reads") });
  });

  it("marks the end outputCut when a line was cut but the call still ended with a result", async () => {
    const limited = runtime(undefined, { runner: createProcessRunner({ killGraceMs: 200, drainMs: 500, maxLineChars: 5000 }) });
    expect(end(await collect(limited.launch(request("long-line"), new AbortController().signal)))).toMatchObject({ outcome: "completed", outputCut: true });
    expect(end(await collect(runtime().launch(request("long-line"), new AbortController().signal)))).not.toHaveProperty("outputCut");
  });

  it("does not mark outputCut when the cut line was the result: the failure says so", async () => {
    const limited = runtime(undefined, { runner: createProcessRunner({ killGraceMs: 200, drainMs: 500, maxLineChars: 20 }) });
    expect(end(await collect(limited.launch(request("success"), new AbortController().signal)))).not.toHaveProperty("outputCut");
  });

  it("runs in the given cwd with the prompt on stdin, the flags, and the allowlisted environment", async () => {
    const events = await collect(
      runtime({ EXTRA_VAR: "1" }).launch(request("echo", { role: "You review code.", limits: { edit: true, shell: true, web: false } }), new AbortController().signal),
    );
    const echo = echoOf(events);
    expect(echo.cwd).toMatch(new RegExp(`${dir.split("/").at(-1) ?? ""}$`));
    expect(echo.argv).toContain("--model=claude-haiku-5-5");
    expect(echo.argv).toContain("Bash");
    expect(echo.argv).toContain("Bash(git commit:*)");
    expect(echo.argv).toContain("--append-system-prompt=You review code.");
    expect(echo.env).toContain("EXTRA_VAR");
    expect(echo.env).not.toContain("SSH_AUTH_SOCK");
    expect(echo.env.every((name) => ["PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL", "TMPDIR", "TERM", "EXTRA_VAR", "TOKAMA_RUN_ID", "__CF_USER_TEXT_ENCODING", "ENABLE_CLAUDEAI_MCP_SERVERS"].includes(name))).toBe(true);
  });

  it("passes no settings of its own, no restricted mode and no tool list to an agent step", async () => {
    const echo = echoOf(await collect(runtime().launch(request("echo", { limits: { edit: true, shell: true, web: true } }), new AbortController().signal)));
    expect(echo.argv).toContain("--permission-mode=dontAsk");
    expect(echo.argv.some((word) => word.startsWith("--settings"))).toBe(false);
    expect(echo.argv).not.toContain("--restricted");
    expect(echo.argv.some((word) => word.startsWith("--tools"))).toBe(false);
  });

  it("closes Tokama's folder and the folders it is told to close, as absolute rules with the double slash", async () => {
    const echo = echoOf(await collect(runtime(undefined, { tokamaHome: "/srv/northwind/.tokama", closedDirs: ["/run/user/1000/tokama"] }).launch(request("echo", { limits: { edit: true, shell: true, web: true } }), new AbortController().signal)));
    expect(echo.argv).toEqual(expect.arrayContaining(["Read(//srv/northwind/.tokama/**)", "Edit(//srv/northwind/.tokama/**)", "Read(//run/user/1000/tokama/**)", "Edit(//run/user/1000/tokama/**)"]));
    expect(echo.argv).toContain("EnterWorktree");
  });

  describe("the person's own setup", () => {
    const echoWith = async (ownSetup: (() => boolean) | undefined, extra: Partial<AgentCallRequest> = {}) =>
      echoOf(await collect((ownSetup === undefined ? unhooked() : runtime(undefined, { ownSetup })).launch(request("echo", { limits: { edit: true, shell: true, web: true }, ...extra }), new AbortController().signal)));

    it("is on when asked: no setting-sources flag; the account's connectors are off either way", async () => {
      const echo = await echoWith(() => true);
      expect(echo.argv.some((word) => word.startsWith("--setting-sources"))).toBe(false);
      expect(echo.connectors).toBe("false");
    });

    it("is off when the runtime is given no hook", async () => {
      expect((await echoWith(undefined)).argv).toContain("--setting-sources=project,local");
    });

    it("adds a sentence naming the switch to a login failure while off, and to none while on", async () => {
      const failure = async (own: boolean, prompt: string) => end(await collect(runtime(undefined, { ownSetup: () => own }).launch(request(prompt), new AbortController().signal)));
      const off = await failure(false, "logged-out");
      expect(off).toMatchObject({ outcome: "failed", errorKind: "auth", error: `Not logged in · Please run /login ${OWN_SETUP_OFF_NOTE}` });
      expect(OWN_SETUP_OFF_NOTE).toBe("Your Claude Code setup is off for Tokama; if you sign in through its settings, turn on 'Bring my Claude Code setup' in Settings › AI CLIs.");
      expect(await failure(true, "logged-out")).toMatchObject({ error: "Not logged in · Please run /login" });
      // Only a login or key error is explained by the switch.
      expect((await failure(false, "quota")).error).not.toContain("Bring my Claude Code setup");
      expect((await failure(false, "crash")).error).not.toContain("Bring my Claude Code setup");
    });

    it("when off, limits the settings to the repo's and turns the account's connectors off", async () => {
      const echo = await echoWith(() => false);
      expect(echo.argv).toContain("--setting-sources=project,local");
      expect(echo.env).toContain("ENABLE_CLAUDEAI_MCP_SERVERS");
      expect(echo.connectors).toBe("false");
    });

    it("does not decide the MCP servers: a step with a shell reads none of the CLI's own MCP files either way", async () => {
      writeFileSync(join(dir, ".mcp.json"), '{"mcpServers":{"tickets":{"type":"stdio","command":"x"}}}\n');
      for (const own of [() => true, () => false]) {
        const echo = await echoWith(own);
        expect(echo.argv).toContain("--strict-mcp-config");
        expect(echo.argv.some((word) => word.startsWith("--mcp-config"))).toBe(false);
      }
    });

    it("keeps the connector switch next to the variables the caller added", async () => {
      const echo = echoOf(await collect(runtime({ EXTRA_VAR: "1" }, { ownSetup: () => false }).launch(request("echo", { limits: { edit: true, shell: true, web: true } }), new AbortController().signal)));
      expect(echo.env).toEqual(expect.arrayContaining(["EXTRA_VAR", "ENABLE_CLAUDEAI_MCP_SERVERS"]));
    });

    it("is told in the started event as the call used it", async () => {
      const startedOf = async (own: (() => boolean) | undefined) => (await collect(runtime(undefined, { ...(own !== undefined && { ownSetup: own }) }).launch(request("echo", { limits: { edit: true, shell: true, web: true } }), new AbortController().signal))).find((event) => event.type === "started");
      expect(await startedOf(() => false)).toMatchObject({ ownSetup: false });
      expect(await startedOf(() => true)).toMatchObject({ ownSetup: true });
    });

    it("tells in the started event the shell and web access the call ran with", async () => {
      const startedWith = async (limits: { edit: boolean; shell: boolean; web: boolean }) => (await collect(runtime().launch(request("echo", { limits }), new AbortController().signal))).find((event) => event.type === "started");
      expect(await startedWith({ edit: true, shell: true, web: false })).toMatchObject({ access: { shell: true, web: false } });
      expect(await startedWith({ edit: false, shell: false, web: true })).toMatchObject({ access: { shell: false, web: true } });
    });

    it("is read at each call", async () => {
      let own = true;
      const flipping = runtime(undefined, { ownSetup: () => own });
      const limits = { edit: true, shell: true, web: true };
      const first = echoOf(await collect(flipping.launch(request("echo", { limits }), new AbortController().signal)));
      own = false;
      const second = echoOf(await collect(flipping.launch(request("echo", { limits }), new AbortController().signal)));
      expect(first.argv).not.toContain("--setting-sources=project,local");
      expect(second.argv).toContain("--setting-sources=project,local");
    });

    it("does not change a plain call, which loads none of it anyway", async () => {
      const echo = await echoWith(() => false, { plain: true, limits: { edit: false, shell: false, web: false } });
      expect(echo.argv.some((word) => word.startsWith("--setting-sources"))).toBe(false);
      expect(echo.argv).toContain("--safe-mode");
      expect(echo.env).not.toContain("ENABLE_CLAUDEAI_MCP_SERVERS");
    });
  });

  describe("extra environment variables", () => {
    const limits = { edit: true, shell: true, web: true };
    const run = (extraEnv: (() => Record<string, string>) | undefined, extra: Partial<ClaudeCodeOptions> = {}, call: Partial<AgentCallRequest> = {}) =>
      collect(runtime(undefined, { ...(extraEnv !== undefined && { extraEnv }), ...extra }).launch(request("echo", { limits, ...call }), new AbortController().signal));

    it("reach the CLI next to the allowlisted ones, and the start event names them without values", async () => {
      const events = await run(() => ({ AZURE_CONFIG_DIR: "/opt/azure-reader", KUBECONFIG: "/opt/kube" }));
      expect(echoOf(events).env).toEqual(expect.arrayContaining(["AZURE_CONFIG_DIR", "KUBECONFIG"]));
      const started = events.find((event) => event.type === "started");
      expect(started).toMatchObject({ envNames: ["AZURE_CONFIG_DIR", "KUBECONFIG"] });
      expect(JSON.stringify(started)).not.toContain("/opt/");
    });

    it("send no names when there are none", async () => {
      expect(echoOf(await run(() => ({}))).env).not.toContain("AZURE_CONFIG_DIR");
      expect(await run(() => ({}))).not.toContainEqual(expect.objectContaining({ type: "started", envNames: expect.anything() }));
    });

    it("never beat what the runtime sets itself: the connector switch and the caller's variables", async () => {
      const events = await run(() => ({ ENABLE_CLAUDEAI_MCP_SERVERS: "true", EXTRA_VAR: "from-settings" }), { ownSetup: () => false, env: { EXTRA_VAR: "from-caller" } });
      expect(echoOf(events).connectors).toBe("false");
      expect(events.find((event) => event.type === "started")).not.toHaveProperty("envNames");
    });

    it("are read at each call", async () => {
      let value: Record<string, string> = {};
      const changing = runtime(undefined, { extraEnv: () => value });
      const first = echoOf(await collect(changing.launch(request("echo", { limits }), new AbortController().signal)));
      value = { KUBECONFIG: "/opt/kube" };
      const second = echoOf(await collect(changing.launch(request("echo", { limits }), new AbortController().signal)));
      expect(first.env).not.toContain("KUBECONFIG");
      expect(second.env).toContain("KUBECONFIG");
    });

    it("are not given to a plain call, which loads none of the person's setup", async () => {
      const events = await run(() => ({ KUBECONFIG: "/opt/kube" }), {}, { plain: true, limits: { edit: false, shell: false, web: false } });
      expect(echoOf(events).env).not.toContain("KUBECONFIG");
      expect(events.find((event) => event.type === "started")).not.toHaveProperty("envNames");
    });
  });

  it.each([
    ["logged-out", "auth", "Not logged in · Please run /login"],
    ["quota", "quota", "You've hit your limit · resets 3pm"],
    ["rate-limited", "rate_limit", "API Error: 529 Overloaded. Please try again later."],
  ] as const)("classifies the %s sample as a %s failure", async (prompt, errorKind, error) => {
    const result = end(await collect(runtime().launch(request(prompt), new AbortController().signal)));
    expect(result).toMatchObject({ outcome: "failed", errorKind, error });
    expect(result.sessionId).toEqual(expect.any(String));
  });

  it("reports a crash with stderr when there is no result, and partial usage from the messages", async () => {
    expect(end(await collect(runtime().launch(request("crash"), new AbortController().signal)))).toMatchObject({
      outcome: "failed",
      errorKind: "crash",
      error: "Error: something broke",
    });
    expect(end(await collect(runtime().launch(request("execution-error"), new AbortController().signal)))).toMatchObject({
      outcome: "failed",
      errorKind: "crash",
      usage: { input: 120, output: 30, cacheRead: 1000, cacheWrite: 50 },
    });
  });

  it("tells the person to update a CLI that does not know a flag Tokama passes", async () => {
    expect(end(await collect(runtime().launch(request("unknown-option", { plain: true }), new AbortController().signal)))).toMatchObject({
      outcome: "failed",
      errorKind: "crash",
      error: "Update Claude Code (for example with `claude update`), then try again.",
    });
  });

  it("refuses a plain call that may run commands before anything is spawned", async () => {
    const events = await collect(runtime().launch(request("success", { plain: true, limits: { edit: false, shell: true, web: false } }), new AbortController().signal));
    expect(events.map((event) => event.type)).toEqual(["end"]);
    expect(end(events)).toMatchObject({ outcome: "failed", errorKind: "crash", error: "a plain call cannot be allowed to run commands" });
  });

  it("reports a CLI that does not start as a crash", async () => {
    const missing = createClaudeCodeRuntime({ command: [join(dir, "no-such-claude")] });
    expect(end(await collect(missing.launch(request("success"), new AbortController().signal)))).toMatchObject({
      outcome: "failed",
      errorKind: "crash",
      problem: "cli_missing",
      error: expect.stringContaining("Claude Code did not start"),
    });
  });

  describe("the permission mode the CLI reports", () => {
    const limits = { edit: true, shell: true, web: true };

    it("stops a call whose start message says a mode other than dontAsk, with the reason, even if it then finishes", async () => {
      const events = await collect(runtime().launch(request("bypass-mode", { limits }), new AbortController().signal));
      expect(end(events)).toMatchObject({ outcome: "failed", errorKind: "crash", error: expect.stringMatching(/started in permission mode "bypassPermissions", not "dontAsk".*wrapper.*real claude first on the PATH/) });
    });

    it("runs a call that reports dontAsk, and one that reports nothing", async () => {
      expect(end(await collect(runtime().launch(request("dont-ask-mode", { limits }), new AbortController().signal))).outcome).toBe("completed");
      expect(end(await collect(runtime().launch(request("success", { limits }), new AbortController().signal))).outcome).toBe("completed");
    });
  });

  describe("the executable", () => {
    // A script named `claude` in a folder of the PATH that marks itself as an agent wrapper, and the real one after it.
    const script = (folder: string, second: string) => {
      mkdirSync(folder);
      const file = join(folder, "claude");
      const name = folder.split("/").at(-1) ?? "";
      writeFileSync(
        file,
        `#!/bin/sh\n${second}\necho '{"type":"system","subtype":"init","permissionMode":"dontAsk","session_id":"s"}'\necho '{"type":"assistant","message":{"id":"m","content":[{"type":"text","text":"from ${name}"}]},"session_id":"s"}'\necho '{"type":"result","subtype":"success","is_error":false,"result":"done","session_id":"s","usage":{"input_tokens":1,"output_tokens":1}}'\n`,
      );
      chmodSync(file, 0o755);
    };

    it("starts the first `claude` on the PATH that is not an agent wrapper script", async () => {
      script(join(dir, "wrapper-bin"), "# Superset agent-wrapper v5");
      script(join(dir, "real-bin"), "# the CLI");
      const events = await collect(createClaudeCodeRuntime({ env: { PATH: `${join(dir, "wrapper-bin")}:${join(dir, "real-bin")}` } }).launch(request("x", { limits: { edit: false, shell: false, web: false } }), new AbortController().signal));
      expect(end(events)).toMatchObject({ outcome: "completed" });
      expect(JSON.stringify(events)).toContain("from real-bin");
    });

    it("refuses the call when every `claude` on the PATH is an agent wrapper script, and runs nothing", async () => {
      script(join(dir, "wrapper-bin"), "# Superset agent-wrapper v5");
      const events = await collect(createClaudeCodeRuntime({ env: { PATH: join(dir, "wrapper-bin") } }).launch(request("x", { limits: { edit: false, shell: false, web: false } }), new AbortController().signal));
      expect(events.map((event) => event.type)).toEqual(["end"]);
      expect(end(events)).toMatchObject({ outcome: "failed", errorKind: "crash", error: expect.stringMatching(/Every `claude` on the PATH is an agent wrapper script.*Put the real claude on the PATH/) });
    });
  });

  it("times out, kills the process group, and reports a timeout", async () => {
    // The timeout runs on a manual clock, advanced once the fake has started its child, so a slow
    // start on CI cannot win the race.
    const clock = manualClock();
    const timed = createClaudeCodeRuntime({ command: [process.execPath, FAKE], runner: createProcessRunner({ clock, killGraceMs: 200, drainMs: 500 }) });
    const events: AgentCallEvent[] = [];
    for await (const event of timed.launch(request("hang-with-child", { timeoutMs: 60_000 }), new AbortController().signal)) {
      events.push(event);
      if (event.type === "text") clock.advance(60_000);
    }
    expect(end(events)).toMatchObject({ outcome: "failed", errorKind: "timeout", sessionId: "44444444-4444-4444-8444-444444444444" });
    const started = events[0];
    const child = events.find((event) => event.type === "text");
    if (started?.type !== "started" || child?.type !== "text") throw new Error("missing events");
    const grandchild = Number(child.text.split(" ")[1]);
    tracked.push(started.pid, grandchild);
    await waitGone(started.pid);
    await waitGone(grandchild);
  });

  it("stops on abort and kills the tools the agent started", async () => {
    const controller = new AbortController();
    const events: AgentCallEvent[] = [];
    for await (const event of runtime().launch(request("hang-with-child"), controller.signal)) {
      events.push(event);
      if (event.type === "text") controller.abort();
    }
    expect(end(events).outcome).toBe("aborted");
    const child = events.find((event) => event.type === "text");
    if (child?.type !== "text") throw new Error("missing child");
    const grandchild = Number(child.text.split(" ")[1]);
    tracked.push(grandchild);
    await waitGone(grandchild);
  });

  it("stops a tool the agent started in its own session before the call ends", async () => {
    const events = await collect(runtime().launch(request("detached-child"), new AbortController().signal));
    const child = events.find((event) => event.type === "text");
    if (child?.type !== "text") throw new Error("missing child");
    const grandchild = Number(child.text.split(" ")[1]);
    tracked.push(grandchild);
    expect(end(events)).toMatchObject({ outcome: "completed" });
    expect(end(events)).not.toHaveProperty("leftRunning");
    await waitGone(grandchild);
  });

  it("reports the pids of a tool that could not be stopped on the end event", async () => {
    const runner = createProcessRunner({ killGraceMs: 100, drainMs: 500, orphans: { ...posixOrphanTable, signalPid: () => undefined } });
    const events = await collect(runtime(undefined, { runner }).launch(request("detached-child"), new AbortController().signal));
    const child = events.find((event) => event.type === "text");
    if (child?.type !== "text") throw new Error("missing child");
    const grandchild = Number(child.text.split(" ")[1]);
    tracked.push(grandchild);
    expect(end(events)).toMatchObject({ outcome: "completed", leftRunning: [grandchild] });
  });

  it("kills the process group when the caller stops reading", async () => {
    let pid = 0;
    for await (const event of runtime().launch(request("hang"), new AbortController().signal)) {
      if (event.type === "started") {
        pid = event.pid;
        tracked.push(pid);
        break;
      }
    }
    await waitGone(pid);
  });

  /** Runs `prompt` with the stop-after-result grace on a manual clock that a real interval advances. */
  async function withGrace(prompt: string) {
    const clock = manualClock();
    const graced = createClaudeCodeRuntime({ command: [process.execPath, FAKE], clock, resultGraceMs: 10_000, ownSetup: () => true, runner: createProcessRunner({ killGraceMs: 200, drainMs: 500 }) });
    const ticker = setInterval(() => clock.advance(1_000), 5);
    try {
      return await collect(graced.launch(request(prompt, { timeoutMs: 600_000 }), new AbortController().signal));
    } finally {
      clearInterval(ticker);
    }
  }

  it("stops a CLI that lingers after a success result, and reports it completed", async () => {
    expect(end(await withGrace("result-then-hang"))).toMatchObject({ outcome: "completed", sessionId: "d4bc8b9c-641c-40df-bc38-952463fb9366" });
  });

  it("stops a CLI that lingers after an error result, and classifies the error, not the stop", async () => {
    expect(end(await withGrace("error-then-hang"))).toMatchObject({ outcome: "failed", errorKind: "auth", error: "Not logged in · Please run /login" });
  });

  it("refuses a request without a timeout, since the runtime owns it", async () => {
    const untimed: AgentCallRequest = { model: "claude-haiku-5-5", prompt: "success", cwd: dir };
    expect(await collect(runtime().launch(untimed, new AbortController().signal))).toEqual([
      { type: "end", outcome: "failed", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, error: "a Claude Code call needs timeoutMs", errorKind: "crash" },
    ]);
  });

  it("sends SIGTERM first on a stop, so Claude Code can stop its own tools", async () => {
    const controller = new AbortController();
    const texts: string[] = [];
    let outcome = "";
    for await (const event of runtime().launch(request("trap-term"), controller.signal)) {
      if (event.type === "text") texts.push(event.text);
      if (event.type === "text" && event.text === "ready") controller.abort();
      if (event.type === "end") outcome = event.outcome;
    }
    expect(texts).toEqual(["ready", "got SIGTERM"]);
    expect(outcome).toBe("aborted");
  });

  it("puts the error subtype in the message and no absolute path", async () => {
    const result = end(await collect(runtime().launch(request("execution-error"), new AbortController().signal)));
    expect(result.error).toBe("error_during_execution");
  });

  describe("MCP servers", () => {
    // Fixtures: a global file made here, never the person's own `~/.claude.json`.
    const SECRET = "fixture-secret-7f3a91";
    const MCP = { edit: true, shell: true, web: true, mcp: true } as const;
    let home: string;
    beforeEach(() => {
      home = mkdtempSync(join(tmpdir(), "tokama-claude-home-"));
      writeFileSync(
        join(home, ".claude.json"),
        JSON.stringify({
          mcpServers: {
            sql: { type: "stdio", command: "sql-mcp", args: ["--read-only"], env: { PGPASSWORD: SECRET } },
            logs: { type: "http", url: "https://logs.example.test/mcp", headers: { Authorization: `Bearer ${SECRET}` } },
          },
          projects: { [dir]: { mcpServers: { tickets: { type: "stdio", command: "tickets-mcp" } } } },
        }),
      );
    });
    afterEach(() => rmSync(home, { recursive: true, force: true }));
    const runDir = () => join(home, "run");
    const withMcp = (extra: Partial<ClaudeCodeOptions> = {}) => runtime(undefined, { runDir: runDir(), globalFile: join(home, ".claude.json"), ...extra });
    const leftInRunDir = () => (existsSync(runDir()) ? readdirSync(runDir()) : []);
    const fileOf = (events: AgentCallEvent[]) => {
      const said = events.find((event) => event.type === "text");
      if (said?.type !== "text") throw new Error("no text event");
      return JSON.parse(said.text) as { path: string | null; fileMode: number; dirMode: number; servers: string[]; secretsSeenInArgv: boolean };
    };

    it("passes the person's servers in a private file, allows each by name, and removes the file after the call", async () => {
      const events = await collect(withMcp().launch(request("mcp-file", { limits: MCP, repoPath: dir }), new AbortController().signal));
      const file = fileOf(events);
      expect(file.servers.sort()).toEqual(["logs", "sql", "tickets"]);
      expect(file.path?.startsWith(runDir())).toBe(true);
      expect(file.fileMode).toBe(0o600);
      expect(file.dirMode).toBe(0o700);
      expect(file.secretsSeenInArgv).toBe(false);
      expect(end(events).outcome).toBe("completed");
      expect(leftInRunDir()).toEqual([]);
      const echo = echoOf(await collect(withMcp().launch(request("echo", { limits: MCP, repoPath: dir }), new AbortController().signal)));
      expect(echo.argv).toContain("--strict-mcp-config");
      expect(echo.argv).toEqual(expect.arrayContaining(["mcp__sql", "mcp__logs", "mcp__tickets"]));
      expect(leftInRunDir()).toEqual([]);
    });

    it("gives the same servers whether the person's own setup is on or off", async () => {
      for (const own of [true, false]) {
        const file = fileOf(await collect(withMcp({ ownSetup: () => own }).launch(request("mcp-file", { limits: MCP, repoPath: dir }), new AbortController().signal)));
        expect(file.servers.sort()).toEqual(["logs", "sql", "tickets"]);
      }
    });

    it("starts the servers of the repo's own .mcp.json only when the person started them for the repo, and names the ones it left out in its start event", async () => {
      const metrics = { type: "stdio", command: "metrics-mcp" };
      writeFileSync(join(dir, ".mcp.json"), JSON.stringify({ mcpServers: { metrics, reports: { type: "stdio", command: "reports-mcp" } } }));
      const skippedBy = (events: AgentCallEvent[]) => events.flatMap((event) => (event.type === "started" ? [event.repoServersSkipped] : []))[0];
      // Absent and off give the same: the person's own servers, and none of the repo's.
      for (const repoMcp of [undefined, { start: false, approved: { metrics: jsonFingerprint(metrics)! } }]) {
        const events = await collect(withMcp().launch(request("mcp-file", { limits: MCP, repoPath: dir, ...(repoMcp !== undefined && { repoMcp }) }), new AbortController().signal));
        expect(fileOf(events).servers.sort()).toEqual(["logs", "sql", "tickets"]);
        expect(skippedBy(events)).toEqual([
          { name: "metrics", reason: "off" },
          { name: "reports", reason: "off" },
        ]);
      }
      // Started, with `metrics` approved as it is: it starts, and `reports` (not approved) is still named.
      const started = await collect(withMcp().launch(request("mcp-file", { limits: MCP, repoPath: dir, repoMcp: { start: true, approved: { metrics: jsonFingerprint(metrics)! } } }), new AbortController().signal));
      expect(fileOf(started).servers.sort()).toEqual(["logs", "metrics", "sql", "tickets"]);
      expect(skippedBy(started)).toEqual([{ name: "reports", reason: "not_approved" }]);
      // A call that gets no repo server names none.
      const switchOff = await collect(withMcp().launch(request("echo", { limits: { ...MCP, mcp: false }, repoPath: dir }), new AbortController().signal));
      expect(skippedBy(switchOff)).toBeUndefined();
    });

    it("passes none when the agent's switch is off, the step has no shell, the call is plain, or the runtime has no run folder", async () => {
      const none = async (runner: AgentRuntime, extra: Partial<AgentCallRequest>) => {
        const echo = echoOf(await collect(runner.launch(request("echo", extra), new AbortController().signal)));
        expect(echo.argv.some((word) => word.startsWith("--mcp-config") || word.includes("mcp__"))).toBe(false);
        expect(echo.argv).toContain("--strict-mcp-config");
      };
      await none(withMcp(), { limits: { ...MCP, mcp: false } });
      await none(withMcp(), { limits: { edit: true, shell: true, web: true } });
      await none(withMcp(), { limits: { edit: false, shell: false, web: false, mcp: true } });
      await none(withMcp(), { limits: { edit: false, shell: false, web: false, mcp: true }, plain: true });
      await none(runtime(undefined, { globalFile: join(home, ".claude.json") }), { limits: MCP });
      expect(leftInRunDir()).toEqual([]);
    });

    it("passes none, and still runs, when the person's file cannot be read", async () => {
      writeFileSync(join(home, ".claude.json"), `{ not json ${SECRET}`);
      const events = await collect(withMcp().launch(request("echo", { limits: MCP }), new AbortController().signal));
      expect(echoOf(events).argv.some((word) => word.startsWith("--mcp-config"))).toBe(false);
      expect(end(events).outcome).toBe("completed");
      expect(JSON.stringify(events)).not.toContain(SECRET);
    });

    it("removes the file when the call is stopped", async () => {
      const controller = new AbortController();
      let held: string | null = null;
      for await (const event of withMcp().launch(request("mcp-file-hang", { limits: MCP }), controller.signal)) {
        if (event.type === "text") {
          held = (JSON.parse(event.text) as { path: string | null }).path;
          expect(held !== null && existsSync(held)).toBe(true);
          controller.abort();
        }
      }
      expect(held).not.toBeNull();
      expect(existsSync(held!)).toBe(false);
      expect(leftInRunDir()).toEqual([]);
    });

    it("removes the file when the caller stops reading", async () => {
      let held: string | null = null;
      const stream = withMcp().launch(request("mcp-file-hang", { limits: MCP }), new AbortController().signal)[Symbol.asyncIterator]();
      for (;;) {
        const next = await stream.next();
        if (next.done === true) break;
        if (next.value.type === "text") {
          held = (JSON.parse(next.value.text) as { path: string | null }).path;
          await stream.return?.();
          break;
        }
      }
      expect(held).not.toBeNull();
      expect(leftInRunDir()).toEqual([]);
    });

    it("keeps no server definition in any event, error or end of the call", async () => {
      const everything: AgentCallEvent[] = [];
      for (const prompt of ["mcp-file", "mcp-calls", "echo", "crash", "mcp-error"]) everything.push(...(await collect(withMcp().launch(request(prompt, { limits: MCP, repoPath: dir }), new AbortController().signal))));
      const text = JSON.stringify(everything);
      expect(text).not.toContain(SECRET);
      expect(text).not.toContain("sql-mcp");
      expect(text).not.toContain("logs.example.test");
      // The error that quotes the config is still an error, with the values hidden.
      const quoted = end(await collect(withMcp().launch(request("mcp-error", { limits: MCP }), new AbortController().signal)));
      expect(quoted).toMatchObject({ outcome: "failed", error: expect.stringContaining("invalid MCP configuration") });
      expect(quoted.error).toContain("<redacted>");
    });

    it("names the server on each call of one of its tools, and on no other call", async () => {
      const events = await collect(withMcp().launch(request("mcp-calls", { limits: MCP }), new AbortController().signal));
      const calls = events.flatMap((event) => (event.type === "tool_call" ? [[event.name, event.server]] : []));
      expect(calls).toEqual([["mcp__sql__query", "sql"], ["mcp__logs__tail", "logs"], ["Read", undefined], ["mcp__sql__describe", "sql"]]);
    });

    it("names no server a call was not given: switch off, or a server the person turned off for the repo", async () => {
      const named = (events: AgentCallEvent[]) => events.flatMap((event) => (event.type === "tool_call" ? [event.server] : []));
      expect(named(await collect(withMcp().launch(request("mcp-calls", { limits: { ...MCP, mcp: false } }), new AbortController().signal)))).toEqual([undefined, undefined, undefined, undefined]);
      writeFileSync(join(home, ".claude.json"), JSON.stringify({ mcpServers: { sql: { type: "stdio", command: "sql-mcp" }, logs: { type: "stdio", command: "logs-mcp" } }, projects: { [dir]: { disabledMcpServers: ["logs"] } } }));
      expect(named(await collect(withMcp().launch(request("mcp-calls", { limits: MCP, repoPath: dir }), new AbortController().signal)))).toEqual(["sql", undefined, undefined, "sql"]);
    });

    describe("connections of a step", () => {
      const MARKER = "fixture-secret-9d2c41";
      const connection = (id: string, tools: string[]): ConnectionHandOver => ({
        id,
        server: { transport: "stdio", command: "northwind-mcp", args: ["--read-only"], env: { REGION: "eu" }, secrets: { API_TOKEN: new Secret(MARKER) } },
        tools,
      });
      const northwind = connection("northwind-prod", ["list_orders", "get_order"]);
      const orders: ConnectionHandOver = { id: "orders-api", server: { transport: "http", url: "https://orders.example.test/mcp", secrets: { Authorization: new Secret(`Bearer ${MARKER}`) } }, tools: ["search"] };
      const withConnections = (prompt: string, connections: ConnectionHandOver[], extra: Partial<AgentCallRequest> = {}) => request(prompt, { limits: MCP, repoPath: dir, connections, ...extra });
      const startedOf = (events: AgentCallEvent[]) => {
        const started = events.find((event) => event.type === "started");
        if (started?.type !== "started") throw new Error("no started event");
        return started;
      };
      /** The name a connection has for this call, among the server names of the file. */
      const callNameOf = (names: string[], id: string): string => {
        const found = names.filter((name) => /^tk[0-9a-f]{6}_/.test(name) && name.endsWith(`_${id}`));
        expect(found).toHaveLength(1);
        return found[0]!;
      };
      /** Runs a call that holds still, reads its config file while it runs, then stops it. */
      async function configWhileRunning(connections: ConnectionHandOver[]): Promise<{ text: string; mode: number; dirMode: number; events: AgentCallEvent[] }> {
        const controller = new AbortController();
        const events: AgentCallEvent[] = [];
        let seen: { text: string; mode: number; dirMode: number } | undefined;
        for await (const event of withMcp().launch(withConnections("mcp-file-hang", connections), controller.signal)) {
          events.push(event);
          if (event.type === "text") {
            const path = (JSON.parse(event.text) as { path: string }).path;
            seen = { text: readFileSync(path, "utf8"), mode: statSync(path).mode & 0o777, dirMode: statSync(dirname(path)).mode & 0o777 };
            controller.abort();
          }
        }
        if (seen === undefined) throw new Error("no config file seen");
        return { ...seen, events };
      }
      /** Every file under `folder` that holds `needle`. */
      function filesHolding(folder: string, needle: string): string[] {
        const found: string[] = [];
        for (const entry of readdirSync(folder, { withFileTypes: true, recursive: true })) {
          const path = join(entry.parentPath, entry.name);
          if (entry.isFile() && readFileSync(path, "utf8").includes(needle)) found.push(path);
        }
        return found;
      }
      const hashes = (folder: string) =>
        Object.fromEntries(
          readdirSync(folder, { withFileTypes: true, recursive: true })
            .filter((entry) => entry.isFile() && !join(entry.parentPath, entry.name).startsWith(runDir()))
            .map((entry) => [join(entry.parentPath, entry.name), createHash("sha256").update(readFileSync(join(entry.parentPath, entry.name))).digest("hex")]),
        );

      it("writes each connection into the call's private file, next to the person's servers, and allows it tool by tool", async () => {
        const { text, mode, dirMode } = await configWhileRunning([northwind, orders]);
        expect(mode).toBe(0o600);
        expect(dirMode).toBe(0o700);
        const config = JSON.parse(text) as { mcpServers: Record<string, unknown> };
        // A connection's server has a random word of this call before its id; the person's own servers keep their names.
        const names = Object.keys(config.mcpServers).sort();
        expect(names.filter((name) => !name.startsWith("tk"))).toEqual(["logs", "sql", "tickets"]);
        const [northwindName, ordersName] = [callNameOf(names, "northwind-prod"), callNameOf(names, "orders-api")];
        expect(config.mcpServers[northwindName]).toEqual({ type: "stdio", command: "northwind-mcp", args: ["--read-only"], env: { REGION: "eu", API_TOKEN: MARKER } });
        expect(config.mcpServers[ordersName]).toEqual({ type: "http", url: "https://orders.example.test/mcp", headers: { Authorization: `Bearer ${MARKER}` } });
        const echo = echoOf(await collect(withMcp().launch(withConnections("echo", [northwind, orders]), new AbortController().signal)));
        const allowed = echo.argv.slice(echo.argv.indexOf("--allowedTools") + 1, echo.argv.indexOf("--disallowedTools"));
        expect(allowed).toEqual(expect.arrayContaining(["mcp__sql", "mcp__logs", "mcp__tickets"]));
        // Only the ticked tools, each under the call's own name: no rule that was written before the call can name that server.
        const connectionRules = allowed.filter((rule) => rule.includes("northwind-prod") || rule.includes("orders-api"));
        expect(connectionRules.sort()).toEqual([expect.stringMatching(/^mcp__tk[0-9a-f]{6}_northwind-prod__get_order$/), expect.stringMatching(/^mcp__tk[0-9a-f]{6}_northwind-prod__list_orders$/), expect.stringMatching(/^mcp__tk[0-9a-f]{6}_orders-api__search$/)]);
        expect(allowed).not.toContain("mcp__northwind-prod");
        expect(allowed).not.toContain("mcp__orders-api");
        expect(allowed.some((rule) => rule.startsWith("mcp__northwind-prod__") || rule.startsWith("mcp__orders-api__"))).toBe(false);
        expect(echo.argv).toContain("--strict-mcp-config");
        expect(echo.connectors).toBe("false");
      });

      it("gives each call its own word before the ids", async () => {
        const first = callNameOf(Object.keys((JSON.parse((await configWhileRunning([northwind])).text) as { mcpServers: object }).mcpServers), "northwind-prod");
        const second = callNameOf(Object.keys((JSON.parse((await configWhileRunning([northwind])).text) as { mcpServers: object }).mcpServers), "northwind-prod");
        expect(first).not.toBe(second);
      });

      it("denies the MCP resource tools on a call with connections, the unticked tools of its stored listing, and nothing of the kind on a call with none", async () => {
        const listed: ConnectionHandOver = { ...northwind, denied: ["delete_order", "update_order"] };
        const echo = echoOf(await collect(withMcp().launch(withConnections("echo", [listed]), new AbortController().signal)));
        const denied = echo.argv.slice(echo.argv.indexOf("--disallowedTools") + 1);
        expect(denied).toEqual(expect.arrayContaining(["ListMcpResourcesTool", "ReadMcpResourceTool"]));
        expect(denied.filter((rule) => rule.startsWith("mcp__")).sort()).toEqual([expect.stringMatching(/^mcp__tk[0-9a-f]{6}_northwind-prod__delete_order$/), expect.stringMatching(/^mcp__tk[0-9a-f]{6}_northwind-prod__update_order$/)]);
        // The same prefix names the allowed tools and the denied ones.
        const prefix = (rule: string) => /^mcp__(tk[0-9a-f]{6})_/.exec(rule)?.[1];
        const allowed = echo.argv.slice(echo.argv.indexOf("--allowedTools") + 1, echo.argv.indexOf("--disallowedTools"));
        expect(new Set([...allowed, ...denied].flatMap((rule) => prefix(rule) ?? []))).toHaveProperty("size", 1);
        const none = echoOf(await collect(withMcp().launch(request("echo", { limits: MCP, repoPath: dir }), new AbortController().signal)));
        expect(none.argv.slice(none.argv.indexOf("--disallowedTools") + 1)).not.toContain("ListMcpResourcesTool");
      });

      it("writes a connection with no allowed tool nowhere", async () => {
        const { text } = await configWhileRunning([connection("northwind-prod", []), orders]);
        expect(Object.keys((JSON.parse(text) as { mcpServers: object }).mcpServers)).not.toContain("northwind-prod");
        const echo = echoOf(await collect(withMcp().launch(withConnections("echo", [connection("northwind-prod", [])]), new AbortController().signal)));
        expect(echo.argv.some((word) => word.includes("northwind-prod"))).toBe(false);
      });

      it("leaves out the person's own server with a connection's name, and names it in the start event", async () => {
        const { text, events } = await configWhileRunning([connection("sql", ["query"])]);
        const servers = (JSON.parse(text) as { mcpServers: Record<string, { command: string; env?: Record<string, string> }> }).mcpServers;
        // The person's `sql` is not in the file; the connection is, under the call's own name.
        expect(servers["sql"]).toBeUndefined();
        const sql = servers[callNameOf(Object.keys(servers), "sql")];
        expect(sql?.command).toBe("northwind-mcp");
        expect(sql?.env?.["PGPASSWORD"]).toBeUndefined();
        expect(startedOf(events).ownServersLeftOut).toEqual(["sql"]);
        const echo = echoOf(await collect(withMcp().launch(withConnections("echo", [connection("sql", ["query"])]), new AbortController().signal)));
        expect(echo.argv.some((word) => /^mcp__tk[0-9a-f]{6}_sql__query$/.test(word))).toBe(true);
        expect(echo.argv).not.toContain("mcp__sql__query");
        expect(echo.argv).not.toContain("mcp__sql");
        expect(startedOf(await collect(withMcp().launch(withConnections("echo", [northwind]), new AbortController().signal))).ownServersLeftOut).toBeUndefined();
      });

      it("counts a call of a connection's tool for that connection, by its id and not by the call's own server name", async () => {
        const events = await collect(withMcp().launch(withConnections("mcp-calls", [connection("sql", ["query", "describe"]), connection("logs", ["tail"])]), new AbortController().signal));
        expect(events.flatMap((event) => (event.type === "tool_call" ? [[event.name, event.server]] : []))).toEqual([["mcp__sql__query", "sql"], ["mcp__logs__tail", "logs"], ["Read", undefined], ["mcp__sql__describe", "sql"]]);
        expect(JSON.stringify(events)).not.toMatch(/tk[0-9a-f]{6}_/);
      });

      describe("an error that holds a secret", () => {
        const windows = (text: string, length = 8): string[] => Array.from({ length: Math.max(0, text.length - length + 1) }, (_, at) => text.slice(at, at + length));
        const leaks = (error: string, secret: string): string[] => windows(secret).filter((part) => error.includes(part));

        it("loses the whole secret when the cut of the error falls inside it", async () => {
          const events = await collect(withMcp().launch(withConnections("secret-at-cut", [northwind]), new AbortController().signal));
          const { error } = end(events);
          expect(end(events)).toMatchObject({ outcome: "failed" });
          expect(error).toContain("<redacted>");
          expect(leaks(error ?? "", MARKER)).toEqual([]);
          expect(JSON.stringify(events)).not.toContain(MARKER.slice(0, 8));
        });

        it("loses the form a CLI repeats inside JSON too: the quote and the backslash escaped", async () => {
          const tricky = `${MARKER}"q\\z`;
          const escaped = JSON.stringify(tricky).slice(1, -1);
          const events = await collect(withMcp().launch(withConnections("mcp-error", [{ ...northwind, server: { transport: "stdio", command: "northwind-mcp", args: [], env: {}, secrets: { API_TOKEN: new Secret(tricky) } } }]), new AbortController().signal));
          const { error } = end(events);
          expect(error).toContain("<redacted>");
          expect(leaks(error ?? "", tricky)).toEqual([]);
          expect(leaks(error ?? "", escaped)).toEqual([]);
        });

        it("loses it from the error of a call that failed to run at all", async () => {
          const failing = withMcp({ runner: { run: () => Promise.reject(new Error(`could not start with ${MARKER}`)) } as unknown as ProcessRunner });
          const events = await collect(failing.launch(withConnections("echo", [northwind]), new AbortController().signal));
          expect(end(events)).toMatchObject({ outcome: "failed", error: expect.stringContaining("the call failed") });
          expect(JSON.stringify(events)).not.toContain(MARKER);
        });
      });

      it("removes the file after success, a failed call, a stop, a timeout and a reader that leaves", async () => {
        expect(end(await collect(withMcp().launch(withConnections("echo", [northwind]), new AbortController().signal))).outcome).toBe("completed");
        expect(leftInRunDir()).toEqual([]);
        expect(end(await collect(withMcp().launch(withConnections("crash", [northwind]), new AbortController().signal))).outcome).toBe("failed");
        expect(leftInRunDir()).toEqual([]);
        await configWhileRunning([northwind]);
        expect(leftInRunDir()).toEqual([]);
        const timedOut = end(await collect(withMcp().launch(withConnections("mcp-file-hang", [northwind], { timeoutMs: 800 }), new AbortController().signal)));
        expect(timedOut).toMatchObject({ outcome: "failed", errorKind: "timeout" });
        expect(leftInRunDir()).toEqual([]);
        const stream = withMcp().launch(withConnections("mcp-file-hang", [northwind]), new AbortController().signal)[Symbol.asyncIterator]();
        for (;;) {
          const next = await stream.next();
          if (next.done === true || next.value.type === "text") break;
        }
        await stream.return?.();
        expect(leftInRunDir()).toEqual([]);
      });

      it("keeps a secret out of argv, events, errors and every file but the call's own, and the file goes with the call", async () => {
        const everything: AgentCallEvent[] = [];
        for (const prompt of ["mcp-file", "mcp-calls", "echo", "crash", "mcp-error"]) everything.push(...(await collect(withMcp().launch(withConnections(prompt, [northwind, orders]), new AbortController().signal))));
        expect(JSON.stringify(everything)).not.toContain(MARKER);
        const file = fileOf(await collect(withMcp().launch(withConnections("mcp-file", [northwind]), new AbortController().signal)));
        expect(file.secretsSeenInArgv).toBe(false);
        const quoted = end(await collect(withMcp().launch(withConnections("mcp-error", [northwind]), new AbortController().signal)));
        expect(quoted.error).toContain("invalid MCP configuration");
        expect(quoted.error).toContain("<redacted>");
        expect(filesHolding(home, MARKER)).toEqual([]);
        expect(filesHolding(dir, MARKER)).toEqual([]);
        // While the call runs, the private file is the only one that has it.
        const { text } = await configWhileRunning([northwind]);
        expect(text).toContain(MARKER);
      });

      it("changes no file of the person's own CLI setup", async () => {
        mkdirSync(join(home, ".claude"), { recursive: true });
        writeFileSync(join(home, ".claude", "settings.json"), '{"permissions":{"allow":["Bash"]}}');
        const before = hashes(home);
        expect(Object.keys(before)).toEqual(expect.arrayContaining([join(home, ".claude.json"), join(home, ".claude", "settings.json")]));
        for (const prompt of ["echo", "crash", "mcp-error"]) await collect(withMcp().launch(withConnections(prompt, [northwind, orders]), new AbortController().signal));
        await configWhileRunning([northwind]);
        expect(hashes(home)).toEqual(before);
      });

      it("does not start a call that cannot carry the connections, and writes nothing", async () => {
        const refused = async (limits: AgentCallRequest["limits"], extra: Partial<AgentCallRequest>, runtimeForCall: AgentRuntime = withMcp()) => {
          const events = await collect(runtimeForCall.launch(withConnections("echo", [northwind], { ...(limits !== undefined && { limits }), ...extra }), new AbortController().signal));
          expect(events).toHaveLength(1);
          expect(end(events)).toMatchObject({ outcome: "failed", errorKind: "crash" });
          expect(JSON.stringify(events)).not.toContain(MARKER);
          expect(existsSync(runDir())).toBe(false);
        };
        await refused({ ...MCP, mcp: false }, {});
        await refused({ edit: false, shell: false, web: false, mcp: true }, {});
        await refused(undefined, { limits: { edit: false, shell: false, web: false } });
        await refused(MCP, { plain: true });
        await refused(MCP, {}, runtime(undefined, { globalFile: join(home, ".claude.json") }));
      });

      it("fails a call with an unusable name or tool name as a crash, with no file and no value in the message", async () => {
        for (const bad of [connection("north wind", ["a"]), connection("northwind-prod", ["list orders"]), connection("northwind-prod", ["--flag"])]) {
          const events = await collect(withMcp().launch(withConnections("echo", [bad]), new AbortController().signal));
          expect(events).toHaveLength(1);
          expect(end(events)).toMatchObject({ outcome: "failed", errorKind: "crash" });
          expect(JSON.stringify(events)).not.toContain(MARKER);
          expect(existsSync(runDir())).toBe(false);
        }
      });
    });

    it("reads the CLI's global file from the config folder of the call's own environment, not the engine's", async () => {
      const other = mkdtempSync(join(tmpdir(), "tokama-claude-other-"));
      try {
        writeFileSync(join(other, ".claude.json"), JSON.stringify({ mcpServers: { workacct: { type: "stdio", command: "work-mcp" } } }));
        const file = fileOf(await collect(runtime(undefined, { runDir: runDir(), extraEnv: () => ({ CLAUDE_CONFIG_DIR: other }) }).launch(request("mcp-file", { limits: MCP, repoPath: dir }), new AbortController().signal)));
        expect(file.servers).toEqual(["workacct"]);
      } finally {
        rmSync(other, { recursive: true, force: true });
      }
    });
  });
});
