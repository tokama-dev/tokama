// A scripted agent runtime for run-loop tests. Each call runs the next behavior of the script (the
// last one repeats): edit files in the call's working directory, reply, crash, loop, or hang until
// stopped. Every call is kept, so a test can read the prompts the loop sent.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { AgentCallRequest, AgentRuntime } from "../../../kernel/ports/index.js";
import type { AgentCallErrorKind, AgentCallEvent, AgentCallProblem, SkippedRepoServer } from "../../../kernel/schemas/index.js";

export const FAKE_PID = 4242;
const NO_TOKENS = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

export interface FakeCall {
  readonly request: AgentCallRequest;
  readonly signal: AbortSignal;
}

export type Behavior = (call: FakeCall) => AsyncGenerator<AgentCallEvent, void, undefined>;

export interface FakeRuntime extends AgentRuntime {
  readonly calls: FakeCall[];
}

/**
 * `resumes`: the runtime says its CLI can continue a session, as Claude Code can.
 * `envNames`: the extra environment variables the fake reports each call started with.
 * `ownSetup`: whether the fake reports each call started with the person's own setup.
 * `access`: the shell and web access the fake reports each call started with.
 * `repoServersSkipped`: the repo MCP servers the fake reports each call left out.
 */
export function fakeRuntime(
  script: readonly Behavior[],
  options: {
    readonly resumes?: boolean;
    readonly shellAlwaysOn?: boolean;
    readonly envNames?: readonly string[];
    readonly ownSetup?: boolean;
    readonly access?: { readonly shell: boolean; readonly shellForcedOn?: true; readonly web: boolean };
    readonly repoServersSkipped?: readonly SkippedRepoServer[];
  } = {},
): FakeRuntime {
  const { envNames, ownSetup, access, repoServersSkipped } = options;
  const calls: FakeCall[] = [];
  return {
    calls,
    ...(options.resumes === true && { resumes: true }),
    ...(options.shellAlwaysOn === true && { shellAlwaysOn: true }),
    async *launch(request, signal) {
      const call = { request, signal };
      const behavior = script[Math.min(calls.length, script.length - 1)];
      calls.push(call);
      yield { type: "started", pid: FAKE_PID, ...(ownSetup !== undefined && { ownSetup }), ...(access !== undefined && { access }), ...(envNames !== undefined && { envNames: [...envNames] }), ...(repoServersSkipped !== undefined && { repoServersSkipped: [...repoServersSkipped] }) };
      if (behavior !== undefined) yield* behavior(call);
    },
  };
}

const completed = (): AgentCallEvent => ({ type: "end", outcome: "completed", usage: NO_TOKENS });

/** Writes the files (relative to the working directory), then replies `text`. */
export const edits = (files: Readonly<Record<string, string>>, text = "Done."): Behavior =>
  async function* ({ request }) {
    for (const [path, content] of Object.entries(files)) {
      const full = join(request.cwd, path);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, content);
    }
    yield { type: "turn" };
    yield { type: "tool_call", id: "edit-1", name: "Write", kind: "edit", input: { file_path: Object.keys(files)[0] ?? "" } };
    yield { type: "tool_result", id: "edit-1" };
    yield { type: "text", text };
    yield completed();
  };

export const says = (text: string): Behavior => edits({}, text);

/** Replies `text` and reports the session the CLI kept for the call. */
export const saysInSession = (text: string, sessionId: string): Behavior =>
  async function* () {
    yield { type: "turn" };
    yield { type: "text", text };
    yield { type: "end", outcome: "completed", usage: NO_TOKENS, sessionId };
  };

/** The CLI refuses the session it was asked to continue: it ends the call failed, having said nothing. */
export const refusesSession = (error = "No conversation found with session ID"): Behavior =>
  async function* () {
    yield { type: "end", outcome: "failed", usage: NO_TOKENS, error, errorKind: "crash" };
  };

export const crashes = (errorKind: AgentCallErrorKind, error = `the call failed (${errorKind})`, problem?: AgentCallProblem): Behavior =>
  async function* () {
    yield { type: "end", outcome: "failed", usage: NO_TOKENS, error, errorKind, ...(problem !== undefined && { problem }) };
  };

/** Edits the files once, then repeats the same command until a guard (or a stop) ends the call. */
export const loops = (files: Readonly<Record<string, string>>): Behavior =>
  async function* (call) {
    yield* edits(files, "Checking again.")(call);
    for (let i = 0; !call.signal.aborted && i < 1000; i++) {
      yield { type: "turn" };
      yield { type: "tool_call", id: `ls-${i}`, name: "Bash", kind: "command", input: { command: "ls" } };
      await new Promise((resolve) => setImmediate(resolve));
    }
    yield { type: "end", outcome: "aborted", usage: NO_TOKENS };
  };

/** Runs until the call is stopped; `onStart` runs once the call is under way. */
export const hangs = (onStart?: () => void, toolOpen = false): Behavior =>
  async function* ({ signal }) {
    yield { type: "turn" };
    if (toolOpen) yield { type: "tool_call", id: "frozen", name: "Bash", kind: "command", input: { command: "npm test" } };
    onStart?.();
    await new Promise<void>((resolve) => (signal.aborted ? resolve() : signal.addEventListener("abort", () => resolve(), { once: true })));
    yield { type: "end", outcome: "aborted", usage: NO_TOKENS };
  };

/** Runs `effect` (e.g. moving a test clock), then behaves as `then`. */
export const after = (effect: () => void, then: Behavior): Behavior =>
  async function* (call) {
    effect();
    yield* then(call);
  };

const write = (cwd: string, files: Readonly<Record<string, string>>) => {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), content);
  }
};

/** Writes the files, then the CLI crashes. */
export const editsThenCrashes = (files: Readonly<Record<string, string>>, errorKind: AgentCallErrorKind = "crash"): Behavior =>
  async function* ({ request }) {
    write(request.cwd, files);
    yield { type: "end", outcome: "failed", usage: NO_TOKENS, error: "the CLI crashed", errorKind };
  };

/** Writes the files, then the call ends completed while processes it started (pids) still run. */
export const editsThenLeavesRunning = (files: Readonly<Record<string, string>>, leftRunning: readonly [number, ...number[]]): Behavior =>
  async function* ({ request }) {
    write(request.cwd, files);
    yield { type: "end", outcome: "completed", usage: NO_TOKENS, leftRunning: [...leftRunning] };
  };

/** Writes the files, then the call ends completed after the sweep stopped `count` processes the call left running (`names`: their programs). */
export const editsThenStoppedProcesses = (files: Readonly<Record<string, string>>, count: number, names: readonly string[]): Behavior =>
  async function* ({ request }) {
    write(request.cwd, files);
    yield { type: "end", outcome: "completed", usage: NO_TOKENS, stoppedRunning: count, stoppedNames: [...names] };
  };

/** Writes the files, then the call ends completed, with a line of its output reported as cut. */
export const editsThenCutLine = (files: Readonly<Record<string, string>>): Behavior =>
  async function* ({ request }) {
    write(request.cwd, files);
    yield { type: "end", outcome: "completed", usage: NO_TOKENS, outputCut: true };
  };

/** Writes the files, then runs until stopped (or a guard's timeout). */
export const editsThenHangs = (files: Readonly<Record<string, string>>): Behavior =>
  async function* (call) {
    write(call.request.cwd, files);
    yield* hangs()(call);
  };
