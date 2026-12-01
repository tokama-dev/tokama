// The usage events through the real engine, socket and client: a scripted agent runs items in a
// temp repo, and the entries the engine keeps are read back from its diagnostics file. No word of
// the task, the repo or the agent's text may be in them.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { connect, type EngineClient } from "@tokama/client";
import type { AgentCallRequest, AgentRuntime, DiagnosticEntry, ProcessTable } from "@tokama/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type EngineOptions, startEngine } from "./engine.js";
import type { HealthChecks } from "./real/health.js";
import { tempEngineDir, testApprover } from "./testing/helpers.js";

const SLOW = { timeout: 60_000 };
const NO_TOKENS = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const table: ProcessTable = { list: async () => [], bootTime: () => Date.UTC(2026, 10, 1), signalGroup: () => undefined };
const healthy: HealthChecks = async () => ({ git: { ok: true, version: "git version 2.54.0" }, clis: [{ cliId: "claude-code", installed: true, loggedIn: true, version: "2.1.331" }] });
const TASK = "Fix the greeting typo in the Contoso checkout";
const AGENT_SAYS = "CANARYSAYS";

let cleanups: (() => unknown)[] = [];
let root: string;
let home: string;
let repoPath: string;

/** What the agent does in a call: fix the greeting, hang until stopped, or fail with this kind. */
type Behavior = "fix" | "hang" | { readonly fails: "quota" | "rate_limit" | "auth" | "crash" };

/** A runtime that plays the script in order (the last entry repeats). */
function scripted(script: readonly Behavior[]): AgentRuntime & { hanging: Promise<void> } {
  let calls = 0;
  let hung = () => {};
  const hanging = new Promise<void>((resolve) => (hung = resolve));
  return {
    hanging,
    async *launch(request: AgentCallRequest, signal) {
      const behavior = script[Math.min(calls++, script.length - 1)]!;
      yield { type: "started", pid: 4242 };
      if (behavior === "hang") {
        yield { type: "turn" };
        hung();
        await new Promise<void>((resolve) => (signal.aborted ? resolve() : signal.addEventListener("abort", () => resolve(), { once: true })));
        yield { type: "end", outcome: "aborted", usage: NO_TOKENS };
        return;
      }
      if (behavior !== "fix") {
        yield { type: "end", outcome: "failed", usage: NO_TOKENS, error: `the call failed: ${AGENT_SAYS}`, errorKind: behavior.fails };
        return;
      }
      yield { type: "turn" };
      yield { type: "tool_call", id: "write-1", name: "Write", kind: "edit", input: { file_path: join(request.cwd, "greeting.txt") } };
      mkdirSync(dirname(join(request.cwd, "greeting.txt")), { recursive: true });
      writeFileSync(join(request.cwd, "greeting.txt"), "hello world\n");
      yield { type: "text", text: AGENT_SAYS };
      yield { type: "end", outcome: "completed", usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 } };
    },
  };
}

const git = (...args: string[]) => {
  const run = spawnSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], {
    cwd: repoPath,
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
  });
  if (run.status !== 0) throw new Error(`git ${args.join(" ")}: ${run.stderr}`);
  return run.stdout.trim();
};

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "tk-share-")));
  home = join(root, "home");
  repoPath = join(root, "orders-api");
  mkdirSync(home);
  mkdirSync(repoPath);
  writeFileSync(join(repoPath, "greeting.txt"), "helo world\n");
  writeFileSync(join(repoPath, "check.sh"), "grep -qx 'hello world' greeting.txt\n");
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("commit", "-q", "-m", "seed");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.com");
  writeFileSync(join(home, "repos.yaml"), `format: 1\nrepos:\n  - id: orders-api\n    path: ${repoPath}\n    base_branch: main\n    checks: ["sh check.sh"]\n`);
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
});

afterEach(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
  cleanups = [];
});

async function engine(runtime: AgentRuntime, extra: Pick<EngineOptions, "selfCheck"> = {}) {
  const dir = tempEngineDir(cleanups);
  const started = await startEngine({ dir, home, processTable: table, runtime: () => runtime, checks: healthy, recoveryGraceMs: 0, planSources: {}, userHome: join(root, "user"), engineVersion: "0.2.0", approver: testApprover.publicKey, ...extra });
  if (!started.ok) throw new Error(started.error.message);
  const connected = await connect({ dir, lockPath: started.value.endpoint.lockPath, startTimeoutMs: 2_000, approver: testApprover });
  if (!connected.ok) throw new Error(connected.error.message);
  const { client } = { client: connected.value };
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    client.close();
    await started.value.close();
  };
  cleanups.push(stop);
  return { client, stop, handle: started.value };
}

/** What the app does on every start: a report, which tells the engine that a client is there and its version. */
const report = (client: EngineClient, appVersion: string) => client.command({ type: "report_diagnostic", report: { type: "usage", action: "expand_view" }, appVersion });

async function start(client: EngineClient): Promise<string> {
  const reply = await client.command({ type: "start_item", workflowId: "builtin/quick-change", repoIds: ["orders-api"], text: TASK, options: { commitByItself: true } });
  if (!reply.ok) throw new Error(`${reply.error.code}: ${reply.error.message}`);
  return reply.data.itemId;
}

async function until<T>(read: () => Promise<T | undefined> | T | undefined, label: string): Promise<T> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const value = await read();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** The state of an item, by the API. */
const stateOf = async (client: EngineClient, itemId: string) => {
  const reply = await client.query({ type: "item", itemId });
  return reply.ok ? reply.data.item.state : undefined;
};

/** Every entry the engine holds, oldest first, read from its file: it works after the engine stopped. */
function entries(): DiagnosticEntry[] {
  const file = join(home, "diagnostics", "entries.jsonl");
  return (existsSync(file) ? readFileSync(file, "utf8") : "")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as DiagnosticEntry);
}
const ofType = <T extends DiagnosticEntry["type"]>(type: T) => entries().filter((entry): entry is Extract<DiagnosticEntry, { type: T }> => entry.type === type);

function expectNoPrivateWord(): void {
  const text = readdirText();
  for (const word of ["Contoso", "greeting", "orders-api", AGENT_SAYS, root]) expect(text, `"${word}" is in the diagnostics files`).not.toContain(word);
}
const readdirText = () => ["entries.jsonl", "settings.json"].map((name) => readFileSync(join(home, "diagnostics", name), "utf8")).join("\n");

describe("usage events through the real engine", () => {
  it("records the call, the outcome and the session start of an item that is done", SLOW, async () => {
    const { client } = await engine(scripted(["fix"]));
    await report(client, "0.2.0");
    const id = await start(client);
    await until(async () => ((await stateOf(client, id)) === "done" ? true : undefined), "done");
    await until(() => (ofType("item_outcome").length > 0 && ofType("session_start").length > 0 ? true : undefined), "the entries");

    expect(ofType("agent_call")).toEqual([
      expect.objectContaining({
        itemKind: "task",
        workflow: { kind: "builtin", id: "quick-change", version: expect.stringMatching(/^[0-9a-f]{8}$/) },
        step: { id: "change", index: 1, of: 1, role: "builder" },
        attempt: 1,
        cli: { id: "claude-code", version: "2.1.331" },
        runsOn: "cloud",
        dataRule: "repo-and-diff",
        result: "finished",
        reason: "ok",
        toolCalls: 1,
        turns: 1,
        tokens: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 },
      }),
    ]);
    const call = ofType("agent_call")[0]!;
    expect(call.firstOutputMs).toEqual(expect.any(Number));
    expect(ofType("item_outcome")).toEqual([
      expect.objectContaining({ item: call.item, outcome: "done", reason: null, endedAt: { id: "change", index: 1, of: 1 }, agentCalls: 1, attempts: 1, checks: { run: 1, failed: 0 }, repos: 1, waitedOnUserMs: 0 }),
    ]);
    // A home that never ran before, and a client that reported its version.
    expect(ofType("session_start")).toEqual([
      expect.objectContaining({ reason: "first_run", previousAppVersion: null, client: "desktop", appVersion: "0.2.0", setup: expect.objectContaining({ clis: [{ cliId: "claude-code", state: "ready" }], git: "ok", repos: "1" }) }),
    ]);
    expectNoPrivateWord();
  });

  it("records an item the engineer stopped as stopped by the user, call and outcome", SLOW, async () => {
    const runtime = scripted(["hang"]);
    const { client } = await engine(runtime);
    const id = await start(client);
    await runtime.hanging;
    expect(await client.command({ type: "stop_item", itemId: id })).toEqual({ ok: true, data: null });
    await until(() => (ofType("item_outcome").length > 0 ? true : undefined), "the outcome");
    expect(ofType("agent_call")).toEqual([expect.objectContaining({ result: "stopped", reason: "user_stopped", firstOutputMs: expect.any(Number) })]);
    expect(ofType("item_outcome")).toEqual([expect.objectContaining({ outcome: "stopped", reason: "user_stopped", agentCalls: 1, attempts: 1 })]);
  });

  it.each(["quota", "rate_limit", "auth", "crash"] as const)("records a call that failed with %s, and the item the engineer stops after it", SLOW, async (kind) => {
    const { client } = await engine(scripted([{ fails: kind }]));
    const id = await start(client);
    const waiting = await until(async () => {
      const reply = await client.query({ type: "item", itemId: id });
      return reply.ok && reply.data.item.decision !== undefined ? reply.data.item : undefined;
    }, "the question");
    expect(await client.command({ type: "resolve_decision", itemId: id, decisionId: waiting.decision!.id, choice: "stop" })).toEqual({ ok: true, data: null });
    await until(() => (ofType("item_outcome").length > 0 ? true : undefined), "the outcome");
    expect(ofType("agent_call")).toEqual([expect.objectContaining({ result: "failed", reason: kind, firstOutputMs: null, toolCalls: 0 })]);
    expect(ofType("item_outcome")).toEqual([expect.objectContaining({ outcome: "stopped", reason: kind, attempts: 1 })]);
    expectNoPrivateWord();
  });

  it("records a call the engine's stop ended as an engine restart, and the item as stopped for it once the engineer stops it", SLOW, async () => {
    const first = scripted(["hang"]);
    const one = await engine(first);
    const id = await start(one.client);
    await first.hanging;
    await one.stop();
    expect(ofType("agent_call")).toEqual([expect.objectContaining({ result: "stopped", reason: "engine_restart" })]);
    expect(ofType("item_outcome")).toEqual([]);

    const two = await engine(scripted(["fix"]));
    const waiting = await until(async () => {
      const reply = await two.client.query({ type: "item", itemId: id });
      return reply.ok && reply.data.item.decision !== undefined ? reply.data.item : undefined;
    }, "the question after the restart");
    expect(await two.client.command({ type: "resolve_decision", itemId: id, decisionId: waiting.decision!.id, choice: "stop" })).toEqual({ ok: true, data: null });
    await until(() => (ofType("item_outcome").length > 0 ? true : undefined), "the outcome");
    expect(ofType("item_outcome")).toEqual([expect.objectContaining({ outcome: "stopped", reason: "engine_restart", agentCalls: 1 })]);
    await two.stop();

    // A third start does not record the item again: it had ended when the engine loaded it.
    const three = await engine(scripted(["fix"]));
    await three.client.query({ type: "setup" });
    await three.stop();
    expect(ofType("item_outcome")).toHaveLength(1);
  });

  it("records the start of a session by what happened before it", SLOW, async () => {
    const run = async (appVersion: string) => {
      const { client, stop } = await engine(scripted(["fix"]));
      const before = ofType("session_start").length;
      await report(client, appVersion);
      await until(() => (ofType("session_start").length > before ? true : undefined), "the session start");
      await stop();
      return ofType("session_start").at(-1)!;
    };
    expect(await run("0.1.0")).toMatchObject({ reason: "first_run", previousAppVersion: null, client: "desktop", appVersion: "0.1.0" });
    expect(await run("0.1.0")).toMatchObject({ reason: "start", previousAppVersion: "0.1.0" });
    expect(await run("0.2.0")).toMatchObject({ reason: "after_update", previousAppVersion: "0.1.0", appVersion: "0.2.0" });
    // A marker that a stopped engine would have removed: this engine did not stop cleanly.
    writeFileSync(join(home, "diagnostics", "engine.running"), "999999\n");
    expect(await run("0.2.0")).toMatchObject({ reason: "after_crash", previousAppVersion: "0.2.0" });
  });

  it("makes nothing again in a home that was removed while an agent runs, when the engine stops for it", SLOW, async () => {
    const runtime = scripted(["hang"]);
    const { client, handle } = await engine(runtime, { selfCheck: { paths: [home], intervalMs: 100 } });
    await start(client);
    await runtime.hanging;
    rmSync(home, { recursive: true, force: true });
    // The self-check stops the engine, which ends the running call; the run loop must not write the attempt's files again.
    await handle.closed;
    expect(existsSync(home)).toBe(false);
  });
});
