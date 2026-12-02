import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type ManualClock, manualClock } from "../../kernel/clock/index.js";
import { READ_ONLY } from "../../kernel/ports/index.js";
import { err, ok } from "../../kernel/result/index.js";
import type { AgentCallEvent, AgentCallUsage, AiCliId, HelperRunPhase, HelperRunRequest } from "../../kernel/schemas/index.js";
import type { HelperDefinition } from "../helpers/index.js";
import { HELPER_LOCAL_ONLY, HELPER_NO_CLI, HELPER_OFF } from "./helper-target.js";
import { HEADLINE_RULE } from "./headline.js";
import { cleanCliText, createHelperRunner, type HelperGatherer, type HelperRunnerDeps, type HelperRunHooks, type PreparedHelperRun } from "./helper-runner.js";
import { crashes, FAKE_PID, fakeRuntime, hangs, type Behavior, type FakeRuntime } from "./testing/fake-runtime.js";
import { GOOD_ANSWER, testSuggestChecks } from "./testing/suggest-checks.js";

const TOKENS = { input: 1200, output: 80, cacheRead: 0, cacheWrite: 0 };
const REQUEST: HelperRunRequest = { helperId: "suggest-checks", input: { path: "/work/orders-api" } as never };
const NAMES = "package.json\nsrc/index.ts\n";
const BUILDS = '{ "scripts": { "test": "vitest run" } }';

const completed = (): AgentCallEvent => ({ type: "end", outcome: "completed", usage: TOKENS, costUsd: 0.004 });
/** One turn, one reply, done: what a helper does. */
const replies = (text: string): Behavior =>
  async function* () {
    yield { type: "turn" };
    yield { type: "text", text };
    yield completed();
  };
const answers = () => replies(JSON.stringify(GOOD_ANSWER));
const whenStopped = (signal: AbortSignal) => new Promise<void>((resolve) => (signal.aborted ? resolve() : signal.addEventListener("abort", () => resolve(), { once: true })));
/** Asks for a tool after `turns` turns: past the cap. */
const toolAfter = (turns: number): Behavior =>
  async function* ({ signal }) {
    for (let i = 0; i < turns; i++) yield { type: "turn" };
    yield { type: "tool_call", id: "read-1", name: "Read", kind: "other", input: { file_path: "x" } };
    await whenStopped(signal);
    yield { type: "end", outcome: "aborted", usage: TOKENS };
  };

let home: string;
let scratch: string;
let clock: ManualClock;
beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "tk-helper-runner-")));
  scratch = join(home, "helper-scratch");
  clock = manualClock(Date.UTC(2026, 10, 27, 9));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

interface Setup {
  script?: readonly Behavior[];
  definitions?: readonly HelperDefinition[];
  gather?: HelperGatherer;
  cliStatus?: HelperRunnerDeps["cliStatus"];
  localOnly?: boolean;
  noRuntime?: boolean;
  /** The switch "AI suggestions". Default: on. */
  enabled?: boolean;
  /** The small model of each CLI. Default: haiku on Claude Code. */
  small?: Partial<Record<AiCliId, string>>;
}

function setUp(setup: Setup = {}) {
  const runtime: FakeRuntime = fakeRuntime(setup.script ?? [answers()]);
  const gathered: unknown[] = [];
  const gather: HelperGatherer =
    setup.gather ??
    (async (input) => {
      gathered.push(input);
      return ok({ "repo-file-names": NAMES, "repo-build-files": BUILDS });
    });
  const runner = createHelperRunner({
    clock,
    definitions: setup.definitions ?? [testSuggestChecks],
    gatherers: { "suggest-checks": gather },
    enabled: () => setup.enabled !== false,
    cliStatus: setup.cliStatus ?? (async () => ({ ready: true })),
    smallModel: async (cliId: AiCliId) => (setup.small ?? { "claude-code": "haiku" })[cliId],
    cliName: (cliId: AiCliId) => (cliId === "claude-code" ? "Claude Code" : cliId),
    runtime: () => (setup.noRuntime === true ? undefined : runtime),
    localOnly: () => setup.localOnly === true,
    scratchDir: scratch,
    folders: [[home, "~/.tokama"]],
  });
  return { runner, runtime, gathered };
}

/** The hooks of a run, and what they were told. */
const hooksFor = (): HelperRunHooks & { phases: HelperRunPhase[]; pids: number[]; usage: AgentCallUsage[] } => {
  const phases: HelperRunPhase[] = [];
  const pids: number[] = [];
  const usage: AgentCallUsage[] = [];
  return { phases, pids, usage, onPhase: (phase) => void phases.push(phase), onProcess: (pid) => void pids.push(pid), onUsage: (call) => void usage.push(call) };
};

async function prepared(runner: ReturnType<typeof setUp>["runner"]): Promise<PreparedHelperRun> {
  // The person agrees to the tool the screen shows, which is the pick.
  const result = await runner.prepare(REQUEST, (await runner.list()).pick?.cliId);
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  return result.value;
}
async function run(setup: Setup = {}, signal: AbortSignal = new AbortController().signal) {
  const world = setUp(setup);
  const hooks = hooksFor();
  const outcome = await world.runner.run(await prepared(world.runner), hooks, signal);
  return { ...world, hooks, outcome };
}

describe("a helper run", () => {
  it("gathers, asks once and returns the valid answer, with the usage of the call", async () => {
    const { outcome, hooks, runtime, gathered } = await run();
    expect(outcome).toMatchObject({ state: "done", result: GOOD_ANSWER, usage: { tokens: TOKENS, costUsd: 0.004 } });
    expect(gathered).toEqual([REQUEST.input]);
    expect(runtime.calls).toHaveLength(1);
    expect(hooks.phases).toEqual(["asking"]);
    expect(hooks.pids).toEqual([FAKE_PID]);
    expect(hooks.usage).toHaveLength(1);
    expect(hooks.usage[0]).toMatchObject({ stepId: "suggest-checks", attempt: 1, agentId: "ai-suggestions", cliId: "claude-code", model: "haiku", outcome: "completed", tokens: TOKENS });
  });

  it("asks with exactly the request a read-only helper needs: Tokama's folder, read-only limits (no edit, no shell, no web), the helper's time", async () => {
    const { runtime } = await run();
    const { request } = runtime.calls[0]!;
    expect(Object.keys(request).sort()).toEqual(["cwd", "limits", "model", "plain", "prompt", "role", "timeoutMs"]);
    // The answer must depend on the prompt alone, not on the person's own instruction files or hooks.
    expect(request.plain).toBe(true);
    expect(request.model).toBe("haiku");
    expect(request.cwd).toBe(scratch);
    expect(request.limits).toEqual(READ_ONLY);
    expect(request.limits).toEqual({ edit: false, shell: false, web: false });
    expect(request.timeoutMs).toBe(90_000);
    expect(request.prompt).toContain(NAMES);
    expect(request.prompt).toContain(BUILDS);
  });

  it("never sends a token a gatherer returned, whatever the input holds", async () => {
    const token = `ghp_${"a1B2c3D4e5F6g7H8i9J0".repeat(2)}`;
    const gather: HelperGatherer = async () => ok({ "repo-file-names": NAMES, "repo-build-files": `${BUILDS}\nFAIL: fetch failed with ${token}\n` });
    const { runtime } = await run({ gather });
    expect(runtime.calls[0]!.request.prompt).toContain("fetch failed with <redacted>");
    for (const call of runtime.calls) expect(`${call.request.prompt}${call.request.role ?? ""}`).not.toContain(token);
  });

  it("does not ask a helper for the headline block: its answer is one JSON object, and it also gets no verdict rule", async () => {
    const { runtime } = await run();
    for (const call of runtime.calls) {
      for (const text of [call.request.prompt, call.request.role ?? ""]) {
        expect(text).not.toContain(HEADLINE_RULE.trim());
        expect(text).not.toContain("HEADLINE:");
        expect(text).not.toContain("POINT:");
        expect(text).not.toContain("VERDICT");
      }
    }
  });

  it("shows the agent one example answer, not a schema", async () => {
    const { runtime } = await run();
    const prompt = runtime.calls[0]!.request.prompt;
    expect(prompt).toContain(JSON.stringify(testSuggestChecks.example, null, 2));
    expect(prompt).not.toContain("$schema");
    expect(prompt).not.toContain("additionalProperties");
  });

  // What Claude Code (haiku) really answered in the owner's run: the schema, then the answer with a `$schema` key.
  const SCHEMA_REPLY = JSON.stringify({ $schema: "https://json-schema.org/draft/2020-12/schema", type: "object", properties: { checks: { type: "array", maxItems: 4, items: { type: "object" } } }, required: ["checks"], additionalProperties: false }, null, 2);
  const WITH_META = JSON.stringify({
    $schema: "https://json-schema.org/draft/2020-12/schema",
    checks: [
      { command: "npm run test", why: "Runs the test script of package.json.", minutes: 5 },
      { command: "npm run lint", why: "Runs the lint script of package.json.", minutes: 3 },
    ],
  });

  it("takes an answer that carries the $schema key of the schema the agent saw", async () => {
    const { outcome, runtime } = await run({ script: [replies(WITH_META)] });
    expect(outcome).toMatchObject({ state: "done", result: { checks: [{ command: "npm run test" }, { command: "npm run lint" }] } });
    expect(runtime.calls).toHaveLength(1);
  });

  it("asks again, with its own note, when the agent answers with the schema, and takes the answer that follows", async () => {
    const { outcome, runtime, hooks } = await run({ script: [replies(SCHEMA_REPLY), replies(WITH_META)] });
    expect(outcome).toMatchObject({ state: "done" });
    expect(hooks.phases).toEqual(["asking", "retrying"]);
    expect(runtime.calls[1]!.request.prompt).toContain("You replied with the schema. Reply with the answer object, like the example, not the schema.");
  });

  it("still refuses a stray key other than $schema", async () => {
    const stray = JSON.stringify({ ...JSON.parse(WITH_META), extra: true });
    const { runtime } = await run({ script: [replies(stray), answers()] });
    expect(runtime.calls[1]!.request.prompt).toContain("(answer)");
  });

  it("asks Codex CLI with its small model when Claude Code is not ready, with the same read-only limits and a plain call", async () => {
    const { runtime, hooks } = await run({ cliStatus: async (cliId) => ({ ready: cliId === "codex-cli" }), small: { "claude-code": "haiku", "codex-cli": "gpt-small" } });
    expect(runtime.calls[0]!.request).toMatchObject({ model: "gpt-small", limits: { edit: false, shell: false, web: false }, plain: true });
    expect(hooks.usage[0]).toMatchObject({ cliId: "codex-cli", model: "gpt-small" });
  });

  it("takes the time of the definition for the call, per try", async () => {
    const { runtime } = await run({ definitions: [{ ...testSuggestChecks, maxTimeMs: 45_000 }] });
    expect(runtime.calls[0]!.request.timeoutMs).toBe(45_000);
  });

  it("records names and sizes, the target and that the prompt went to the cloud, and no input text or answer", async () => {
    const { outcome } = await run();
    expect(outcome.record).toMatchObject({
      helperId: "suggest-checks",
      helperVersion: 3,
      target: { cliId: "claude-code", model: "haiku" },
      sentToCloud: true,
      inputs: [
        { name: "repo-file-names", bytes: Buffer.byteLength(NAMES) },
        { name: "repo-build-files", bytes: Buffer.byteLength(BUILDS) },
      ],
    });
    expect(outcome.record.tries).toHaveLength(1);
    expect(outcome.record.tries[0]).toMatchObject({ attempt: 1, end: { outcome: "completed" }, guard: { stop: null } });
    const text = JSON.stringify(outcome.record);
    expect(text).not.toContain("package.json");
    expect(text).not.toContain("vitest run");
    expect(text).not.toContain("pnpm test");
  });

  it("asks a second time after a bad answer, with a note that does not repeat the answer, and records both calls", async () => {
    const bad = JSON.stringify({ checks: [{ command: "SECRET-TEXT", why: "x", minutes: 0 }] });
    const { outcome, hooks, runtime } = await run({ script: [replies(bad), answers()] });
    expect(outcome).toMatchObject({ state: "done", result: GOOD_ANSWER, usage: { tokens: { input: 2400, output: 160, cacheRead: 0, cacheWrite: 0 } } });
    expect(hooks.phases).toEqual(["asking", "retrying"]);
    expect(hooks.usage.map((usage) => usage.attempt)).toEqual([1, 2]);
    expect(runtime.calls).toHaveLength(2);
    expect(runtime.calls[1]!.request.prompt).toContain("checks.0.minutes");
    expect(runtime.calls[1]!.request.prompt).not.toContain("SECRET-TEXT");
    expect(runtime.calls[1]!.request.prompt).not.toBe(runtime.calls[0]!.request.prompt);
    expect(outcome.record.tries.map((entry) => entry.attempt)).toEqual([1, 2]);
  });

  it("fails with bad_answer after two bad answers, and makes no third call", async () => {
    const { outcome, runtime, hooks } = await run({ script: [replies("no json here"), replies("{}")] });
    expect(outcome).toMatchObject({ state: "failed", error: { code: "bad_answer", message: "The helper's answer was not valid twice. Try again." } });
    expect(runtime.calls).toHaveLength(2);
    expect(hooks.usage).toHaveLength(2);
  });

  it("applies the helper's own rule: a command with && is a bad answer", async () => {
    const rule = JSON.stringify({ checks: [{ command: "pnpm lint && pnpm test", why: "Both.", minutes: 2 }] });
    const { runtime } = await run({ script: [replies(rule), answers()] });
    expect(runtime.calls[1]!.request.prompt).toContain("a check holds more than one command.");
  });

  it("is cancelled when the signal fires during the call, and still records the call", async () => {
    const controller = new AbortController();
    const { outcome, hooks } = await run({ script: [hangs(() => controller.abort())] }, controller.signal);
    expect(outcome).toMatchObject({ state: "cancelled" });
    expect(outcome.error).toBeUndefined();
    expect(hooks.usage).toHaveLength(1);
  });

  it("is cancelled when the signal fires before the call", async () => {
    const controller = new AbortController();
    const world = setUp({ gather: async () => (controller.abort(), ok({ "repo-file-names": NAMES, "repo-build-files": BUILDS })) });
    const outcome = await world.runner.run(await prepared(world.runner), hooksFor(), controller.signal);
    expect(outcome.state).toBe("cancelled");
    expect(world.runtime.calls).toHaveLength(0);
  });

  it("is a timeout when the call runs out its time while the agent keeps sending events", async () => {
    const slowly: Behavior = async function* ({ signal }) {
      for (let step = 0; step < 4 && !signal.aborted; step++) {
        clock.advance(30_000);
        yield { type: "turn" };
      }
      await whenStopped(signal);
      yield { type: "end", outcome: "aborted", usage: TOKENS };
    };
    const { outcome, runtime } = await run({ script: [slowly] });
    expect(outcome).toMatchObject({ state: "failed", error: { code: "timeout", message: "The helper took longer than 90 seconds." } });
    expect(runtime.calls).toHaveLength(1);
  });

  it("is a timeout after a minute of silence", async () => {
    const { outcome } = await run({ script: [hangs(() => clock.advance(60_000))] });
    expect(outcome).toMatchObject({ state: "failed", error: { code: "timeout", message: "The helper went silent and was stopped." } });
  });

  it("fails with crash when the agent asks for a tool: it should answer in one turn", async () => {
    const { outcome } = await run({ script: [toolAfter(3)] });
    expect(outcome).toMatchObject({ state: "failed", error: { code: "crash", message: "The helper did not answer in one turn." } });
  });

  it.each(["quota", "rate_limit", "auth", "crash"] as const)("keeps the error kind %s of a failed call", async (kind) => {
    const { outcome } = await run({ script: [crashes(kind, "it did not work")] });
    expect(outcome).toMatchObject({ state: "failed", error: { code: kind, message: "it did not work" } });
  });

  it("cleans a CLI's error text: no escape sequences, no Tokama folder, cut short", async () => {
    const text = `\u001b[31mError\u001b[0m reading ${home}/agents/helper.md\n${"x".repeat(500)}`;
    const { outcome } = await run({ script: [crashes("crash", text)] });
    expect(outcome.error?.message).toContain("Error reading ~/.tokama/agents/helper.md");
    expect(outcome.error?.message).not.toContain(home);
    expect(outcome.error?.message).not.toContain("\u001b");
    expect(outcome.error?.message.length).toBeLessThanOrEqual(300);
    expect(JSON.stringify(outcome.record)).not.toContain(home);
  });

  it("fails with crash when the gatherer fails, throws or leaves an input out", async () => {
    const failing = await run({ gather: async () => err(`could not read ${home}/repo`) });
    expect(failing.outcome).toMatchObject({ state: "failed", error: { code: "crash", message: "could not read ~/.tokama/repo" } });
    const throwing = await run({ gather: async () => Promise.reject(new Error("boom")) });
    expect(throwing.outcome).toMatchObject({ state: "failed", error: { code: "crash", message: expect.stringContaining("boom") } });
    const missing = await run({ gather: async () => ok({ "repo-file-names": NAMES }) });
    expect(missing.outcome).toMatchObject({ state: "failed", error: { code: "crash", message: expect.stringContaining("repo-build-files") } });
    for (const world of [failing, throwing, missing]) expect(world.runtime.calls).toHaveLength(0);
  });

  it("fails with too_large, without a call, when an input is over its cap or the inputs are over 96 KiB together", async () => {
    const big = await run({ gather: async () => ok({ "repo-file-names": "x".repeat(16 * 1024 + 1), "repo-build-files": BUILDS }) });
    expect(big.outcome).toMatchObject({ state: "failed", error: { code: "too_large", message: expect.stringContaining("repo-file-names") } });
    const together = await run({ gather: async () => ok({ "repo-file-names": "x".repeat(16 * 1024), "repo-build-files": "y".repeat(80 * 1024 + 1) }) });
    expect(together.outcome.error?.code).toBe("too_large");
    expect(big.runtime.calls).toHaveLength(0);
    expect(together.runtime.calls).toHaveLength(0);
  });
});

describe("the refusals, before anything is gathered or asked", () => {
  async function refused(setup: Setup, accepted = true) {
    const world = setUp(setup);
    const result = await world.runner.prepare(REQUEST, accepted ? "claude-code" : undefined);
    if (result.ok) throw new Error("expected a refusal");
    expect(world.gathered).toEqual([]);
    expect(world.runtime.calls).toEqual([]);
    return result.error;
  }

  it("refuses a helper that is not in the list", async () => {
    expect(await refused({ definitions: [] })).toEqual({ code: "helper_unavailable", message: "This helper is not in this engine yet." });
  });

  it("refuses a helper that has a definition but no gatherer", async () => {
    const runner = createHelperRunner({
      clock,
      definitions: [testSuggestChecks],
      gatherers: {},
      enabled: () => true,
      cliStatus: async () => ({ ready: true }),
      smallModel: async () => "haiku",
      cliName: () => "Claude Code",
      runtime: () => fakeRuntime([]),
      localOnly: () => false,
      scratchDir: scratch,
      folders: [],
    });
    const result = await runner.prepare(REQUEST, "claude-code");
    expect(result).toEqual({ ok: false, error: { code: "helper_unavailable", message: "This helper is not in this engine yet." } });
  });

  it("refuses with the switch off, before anything is picked or asked", async () => {
    expect(await refused({ enabled: false })).toEqual({ code: "helper_unavailable", message: HELPER_OFF });
  });

  it("refuses a cloud tool in local-only mode", async () => {
    expect(await refused({ localOnly: true })).toEqual({ code: "helper_unavailable", message: HELPER_LOCAL_ONLY });
  });

  it("refuses when this build has no runtime for the CLI, or the CLI is not ready", async () => {
    expect(await refused({ noRuntime: true })).toEqual({ code: "helper_unavailable", message: HELPER_NO_CLI });
    expect(await refused({ cliStatus: async () => ({ ready: false, problem: "Claude Code is installed but not logged in." }) })).toEqual({ code: "helper_unavailable", message: HELPER_NO_CLI });
  });

  it("refuses a cloud tool without the person's OK, saying what would be sent where", async () => {
    expect(await refused({}, false)).toEqual({ code: "cloud_not_accepted", message: "Sends file names and build files of this folder to Claude Code · haiku." });
  });

  it("takes a cloud tool with the OK, and shows the tool and model it picked", async () => {
    const world = setUp();
    const result = await world.runner.prepare(REQUEST, "claude-code");
    expect(result).toMatchObject({ ok: true, value: { agent: { cliId: "claude-code", name: "Claude Code", model: "haiku", runsOn: "cloud" } } });
    expect(result.ok && result.value.agent).not.toHaveProperty("agentId");
  });

  it("does not take the OK for one cloud tool as the OK for another the pick moved to, and asks again with that tool's disclosure", async () => {
    // The screen showed Claude Code and the person agreed to it; its login ended before the click, so the pick is Codex CLI now.
    const world = setUp({ cliStatus: async (cliId) => ({ ready: cliId === "codex-cli" }), small: { "claude-code": "haiku", "codex-cli": "gpt-small" } });
    const result = await world.runner.prepare(REQUEST, "claude-code");
    if (result.ok) throw new Error("expected a refusal");
    expect(result.error).toEqual({ code: "cloud_not_accepted", message: "Sends file names and build files of this folder to codex-cli · gpt-small." });
    expect(world.runtime.calls).toEqual([]);
    expect((await world.runner.prepare(REQUEST, "codex-cli")).ok).toBe(true);
  });
});

describe("the helpers list", () => {
  it("reports the switch, the pick and each helper with where it is, what it does and what it sends", async () => {
    expect(await setUp().runner.list()).toEqual({
      enabled: true,
      pick: { cliId: "claude-code", name: "Claude Code", model: "haiku", runsOn: "cloud" },
      helpers: [
        {
          helperId: "suggest-checks",
          name: "Suggest checks",
          version: 3,
          where: "in Add repo",
          about: testSuggestChecks.about,
          available: true,
          agent: { cliId: "claude-code", name: "Claude Code", model: "haiku", runsOn: "cloud" },
          sends: ["file names", "build files"],
        },
      ],
    });
  });

  it("picks Codex CLI with its small model when Claude Code is not ready, and none when no tool is ready", async () => {
    const codex = await setUp({ cliStatus: async (cliId) => ({ ready: cliId === "codex-cli" }), small: { "codex-cli": "gpt-small" } }).runner.list();
    expect(codex.pick).toEqual({ cliId: "codex-cli", name: "codex-cli", model: "gpt-small", runsOn: "cloud" });
    const none = await setUp({ cliStatus: async () => ({ ready: false }) }).runner.list();
    expect(none).toMatchObject({ enabled: true, helpers: [{ available: false, problem: HELPER_NO_CLI }] });
    expect(none).not.toHaveProperty("pick");
    expect(none.helpers[0]).not.toHaveProperty("agent");
  });

  it("lists every helper as unavailable with the switch off, and still shows the pick", async () => {
    const list = await setUp({ enabled: false }).runner.list();
    expect(list).toMatchObject({ enabled: false, pick: { cliId: "claude-code" }, helpers: [{ available: false, problem: HELPER_OFF }] });
  });

  it("says why in local-only mode", async () => {
    expect(await setUp({ localOnly: true }).runner.list()).toMatchObject({ helpers: [{ available: false, problem: HELPER_LOCAL_ONLY }] });
  });

  it("is empty when the engine has no helpers", async () => {
    expect((await setUp({ definitions: [] }).runner.list()).helpers).toEqual([]);
  });
});

describe("the helper's working folder", () => {
  it("is made when missing, with mode 0700", async () => {
    await run();
    expect(statSync(scratch).isDirectory()).toBe(true);
    expect(statSync(scratch).mode & 0o777).toBe(0o700);
  });

  it("is emptied before the call when something is in it", async () => {
    mkdirSync(join(scratch, "old"), { recursive: true });
    writeFileSync(join(scratch, "old", "notes.txt"), "left over");
    writeFileSync(join(scratch, "stray.txt"), "stray");
    const { outcome } = await run();
    expect(outcome.state).toBe("done");
    expect(readdirSync(scratch)).toEqual([]);
  });

  it("gets its mode back to 0700 when it was loosened", async () => {
    mkdirSync(scratch);
    chmodSync(scratch, 0o755);
    await run();
    expect(statSync(scratch).mode & 0o777).toBe(0o700);
  });

  it("is never followed when it is a link: the run fails and the link's target is untouched", async () => {
    const target = join(home, "elsewhere");
    mkdirSync(target);
    writeFileSync(join(target, "keep.txt"), "mine");
    symlinkSync(target, scratch);
    const { outcome, runtime } = await run();
    expect(outcome).toMatchObject({ state: "failed", error: { code: "crash", message: "The helper's working folder is not a plain folder." } });
    expect(runtime.calls).toHaveLength(0);
    expect(readdirSync(target)).toEqual(["keep.txt"]);
  });

  it("fails with its folder written as a name when the folder cannot be read", async () => {
    const world = setUp();
    const ready = await prepared(world.runner);
    chmodSync(home, 0o000);
    try {
      const outcome = await world.runner.run(ready, hooksFor(), new AbortController().signal);
      expect(outcome).toMatchObject({ state: "failed", error: { code: "crash", message: expect.stringContaining("~/.tokama/helper-scratch") } });
      expect(outcome.error?.message).not.toContain(home);
    } finally {
      chmodSync(home, 0o700);
    }
  });

  it("fails when a file is in its place, and leaves the file", async () => {
    writeFileSync(scratch, "a file");
    const { outcome } = await run();
    expect(outcome).toMatchObject({ state: "failed", error: { code: "crash" } });
    expect(existsSync(scratch)).toBe(true);
    expect(statSync(scratch).isFile()).toBe(true);
  });

  it("is made once when two runs find it missing at the same time, and both go on", async () => {
    let started = 0;
    const controller = new AbortController();
    const world = setUp({ script: [hangs(() => void started++)] });
    const ready = [await prepared(world.runner), await prepared(world.runner)];
    const runs = ready.map((one) => world.runner.run(one, hooksFor(), controller.signal));
    await vi.waitFor(() => expect(started).toBe(2), { timeout: 5_000 });
    controller.abort();
    expect((await Promise.all(runs)).map((outcome) => outcome.state)).toEqual(["cancelled", "cancelled"]);
  });

  it("is not emptied while another helper call is under way", async () => {
    let started = () => {};
    const underWay = new Promise<void>((resolve) => (started = resolve));
    const controller = new AbortController();
    const world = setUp({ script: [hangs(() => started()), answers()] });
    const first = world.runner.run(await prepared(world.runner), hooksFor(), controller.signal);
    await underWay;
    writeFileSync(join(scratch, "other-call.txt"), "in use");
    const second = await world.runner.run(await prepared(world.runner), hooksFor(), new AbortController().signal);
    expect(second.state).toBe("done");
    expect(existsSync(join(scratch, "other-call.txt"))).toBe(true);
    controller.abort();
    expect((await first).state).toBe("cancelled");
    // Alone again, the next call empties it.
    const third = setUp();
    await third.runner.run(await prepared(third.runner), hooksFor(), new AbortController().signal);
    expect(readdirSync(scratch)).toEqual([]);
  });
});

describe("definitions", () => {
  const options = (definitions: readonly HelperDefinition[]) => ({
    clock,
    definitions,
    gatherers: {},
    enabled: () => true,
    cliStatus: async () => ({ ready: true }),
    smallModel: async () => "haiku",
    cliName: () => "Claude Code",
    runtime: () => undefined,
    localOnly: () => false,
    scratchDir: scratch,
    folders: [],
  });

  it("refuses to start with a wrong definition or two with one id", () => {
    expect(() => createHelperRunner(options([{ ...testSuggestChecks, maxTimeMs: 10 * 60_000 }]))).toThrow("maxTimeMs");
    expect(() => createHelperRunner(options([testSuggestChecks, testSuggestChecks]))).toThrow("same id");
  });
});

describe("cleanCliText", () => {
  it("removes escape sequences, writes folders as names (the longest first) and cuts", () => {
    expect(cleanCliText("\u001b[31mred\u001b[0m /a/b/c and /a/b", [["/a/b", "B"], ["/a/b/c", "C"]])).toBe("red C and B");
    expect(cleanCliText("x".repeat(400), [])).toHaveLength(300);
  });
});
