import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { manualClock } from "../../../kernel/clock/index.js";
import { createProcessRunner, posixOrphanTable } from "../../../kernel/process/index.js";
import type { AgentCallRequest, AgentRuntime } from "../../../kernel/ports/index.js";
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
    expect(echo.env.every((name) => ["PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL", "TMPDIR", "TERM", "EXTRA_VAR", "TOKAMA_RUN_ID", "__CF_USER_TEXT_ENCODING"].includes(name))).toBe(true);
  });

  it("passes no settings of its own, no restricted mode and no tool list to an agent step", async () => {
    const echo = echoOf(await collect(runtime().launch(request("echo", { limits: { edit: true, shell: true, web: true } }), new AbortController().signal)));
    expect(echo.argv).toContain("--permission-mode=dontAsk");
    expect(echo.argv.some((word) => word.startsWith("--settings"))).toBe(false);
    expect(echo.argv).not.toContain("--restricted");
    expect(echo.argv).not.toContain("--strict-mcp-config");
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

    it("is on when asked: no setting-sources flag, no connector switch", async () => {
      const echo = await echoWith(() => true);
      expect(echo.argv.some((word) => word.startsWith("--setting-sources"))).toBe(false);
      expect(echo.env).not.toContain("ENABLE_CLAUDEAI_MCP_SERVERS");
      expect(echo.connectors).toBeNull();
    });

    it("is off when the runtime is given no hook", async () => {
      expect((await echoWith(undefined)).argv).toContain("--setting-sources=project,local");
    });

    it("adds a sentence naming the switch to a login failure while off, and to none while on", async () => {
      const failure = async (own: boolean, prompt: string) => end(await collect(runtime(undefined, { ownSetup: () => own }).launch(request(prompt), new AbortController().signal)));
      const off = await failure(false, "logged-out");
      expect(off).toMatchObject({ outcome: "failed", errorKind: "auth", error: `Not logged in · Please run /login ${OWN_SETUP_OFF_NOTE}` });
      expect(OWN_SETUP_OFF_NOTE).toBe("Your Claude Code setup is off for Tokama; if you sign in through its settings, turn on 'Use my own setup' in Settings › AI CLIs.");
      expect(await failure(true, "logged-out")).toMatchObject({ error: "Not logged in · Please run /login" });
      // Only a login or key error is explained by the switch.
      expect((await failure(false, "quota")).error).not.toContain("Use my own setup");
      expect((await failure(false, "crash")).error).not.toContain("Use my own setup");
    });

    it("when off, limits the settings to the repo's and turns the account's connectors off", async () => {
      const echo = await echoWith(() => false);
      expect(echo.argv).toContain("--setting-sources=project,local");
      expect(echo.env).toContain("ENABLE_CLAUDEAI_MCP_SERVERS");
      expect(echo.connectors).toBe("false");
    });

    it("when off, keeps the repo's own .mcp.json, and only when the file is there", async () => {
      const absent = await echoWith(() => false);
      expect(absent.argv).toContain("--strict-mcp-config");
      expect(absent.argv.some((word) => word.startsWith("--mcp-config"))).toBe(false);
      writeFileSync(join(dir, ".mcp.json"), '{"mcpServers":{}}\n');
      const present = await echoWith(() => false);
      expect(present.argv).toContain("--strict-mcp-config");
      expect(present.argv).toContain(`--mcp-config=${join(dir, ".mcp.json")}`);
      // With the person's setup on, the CLI reads the MCP files itself.
      expect((await echoWith(() => true)).argv.some((word) => word.startsWith("--mcp-config"))).toBe(false);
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
});
