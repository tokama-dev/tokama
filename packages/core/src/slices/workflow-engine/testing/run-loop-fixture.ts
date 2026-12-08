import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, expect } from "vitest";
import { systemClock, type Clock } from "../../../kernel/clock/index.js";
import { createGit, type Git } from "../../../kernel/git/index.js";
import type { AgentRuntime } from "../../../kernel/ports/index.js";
import { createProcessRunner, type ProcessRunner } from "../../../kernel/process/index.js";
import type { ProcessTable } from "../../../kernel/process/leftover.js";
import { HostIdSchema, WorkflowRecordSchema, type AgentId, type ItemEvent, type ItemId, type RepoId, type StoredItem, type WorkflowRecord } from "../../../kernel/schemas/index.js";
import type { Agent, Repo } from "../../config/index.js";
import { EVENTS_FILE, ItemStore, openDecisions, readLog } from "../../items/index.js";
import { createRunLoop, type ConnectionsForRuns, type RunLoop, type RunLoopDeps } from "../index.js";
import { ok } from "../../../kernel/result/index.js";

// The fixture of the run loop's integration tests (`run-loop.*.int.test.ts`): one real git repo per
// test, a store in a temp folder and a scripted agent. The files are separate so they run in
// parallel; each calls `useRunLoopFixture()` once at its top.

export const SLOW = { timeout: 60_000 };
export const HOST = HostIdSchema.parse("host_0190a000-0000-7000-8000-000000000001");
export const BOOT = Date.UTC(2026, 10, 1);
export const FIXED = { "app.txt": "fixed\n" };
export const WRONG = { "app.txt": "still broken\n" };

// The state of the running test. Tests read these; to change one they call its setter, because an
// imported binding cannot be assigned.
export let root: string;
export let tokamaHome: string;
export let repo: Repo;
export let store: ItemStore;
export let git: Git;
export let runner: ProcessRunner;
let clockOffset: number;
export const setRepo = (next: Repo): void => {
  repo = next;
};
export const setStore = (next: ItemStore): void => {
  store = next;
};
/** Moves the clock the loop and the store read forward. */
export const advanceClock = (ms: number): number => (clockOffset += ms);

export const clock: Clock = { ...systemClock, now: () => Date.now() + clockOffset };
export const table: ProcessTable = { list: async () => [], bootTime: () => BOOT, signalGroup: () => undefined };

async function plainIn(run: ProcessRunner, env: Record<string, string>, cwd: string, args: string[]): Promise<string> {
  const out: string[] = [];
  const result = await run.run({ command: { argv: ["git", ...args] }, cwd, env: { GIT_CONFIG_NOSYSTEM: "1", ...env }, stdout: { onLine: (line) => out.push(line) } });
  if (result.kind !== "finished" || result.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed`);
  return out.join("\n");
}

/** Plain git for fixtures and assertions, never through the wrapper. */
export const plainWith = (env: Record<string, string>, cwd: string, ...args: string[]): Promise<string> => plainIn(runner, env, cwd, args);
export const plain = (cwd: string, ...args: string[]) => plainWith({}, cwd, ...args);

export const agent = (id: string, edit = true): Agent => ({
  id: id as AgentId,
  name: id,
  cliId: "ollama",
  drivenBy: "claude-code",
  model: "qwen3-coder",
  limits: { edit, shell: true, web: false },
  role: `You are ${id}.`,
  owner: { kind: "builtin" },
});
export const AGENTS: Record<string, Agent> = { builder: agent("builder"), reviewer: agent("reviewer", false) };

/** The agent with its MCP switch on: a step that names a connection needs it. */
export const withMcp = (one: Agent): Agent => ({ ...one, limits: { ...one.limits, mcp: true } });
/** One connection, `northwind-logs`, with a tool ticked, for the tests whose workflows name it. Nothing is stored. */
export const northwindLogs = (localAiOnly: boolean): ConnectionsForRuns => ({
  list: async () => [{ id: "northwind-logs", name: "Northwind logs", localAiOnly, ticked: ["query"], sentTo: [] }],
  target: async () => ok({ transport: "stdio", command: "logs-mcp", args: [], env: {}, secrets: {} }),
  recordSentTo: async () => undefined,
});
/** The same, with its Local AI only switch off. */
export const NORTHWIND_LOGS = northwindLogs(false);

export type StepInput = { id: string } & Record<string, unknown>;
export function workflow(steps: readonly StepInput[], extra: Record<string, unknown> = {}): WorkflowRecord {
  return WorkflowRecordSchema.parse({
    schemaVersion: 4,
    ref: "orders-api/quick-fix",
    id: "quick-fix",
    source: { kind: "builtin" },
    name: "Quick fix",
    uses: { repos: { picked: "edit", named: [] }, connections: [] },
    start: { needs: ["text", "repo"], askBeforeCloud: false, notify: false },
    finish: ["commit"],
    ...extra,
    steps: steps.map((step) => ({
      name: step.id,
      agentId: "builder",
      instructions: { text: `Do the ${step.id} step.` },
      doneWhen: "agent finishes",
      ifFailed: { action: "ask" },
      maxAttempts: 1,
      data: "none",
      sees: [],
      connections: [],
      ...step,
    })),
  });
}
export const BUILD_CHECKED: StepInput = { id: "build", doneWhen: "checks pass", checks: { from: "repo" }, ifFailed: { action: "retry" }, maxAttempts: 3 };
/** A check that writes nothing, so a reviewer after it sees the checked tree unchanged. */
export const QUIET_CHECKED: StepInput = { ...BUILD_CHECKED, checks: { commands: ["grep -q fixed app.txt"] } };

export function engine(runtime: AgentRuntime, overrides: Partial<RunLoopDeps> = {}): RunLoop {
  return createRunLoop({
    store,
    git,
    runner,
    clock,
    processes: table,
    repo: (id) => (id === repo.id ? repo : undefined),
    agent: (_repo, id) => AGENTS[id],
    runtime: () => runtime,
    guard: { turnCap: 150, repeatLimit: 6, idleMs: 0, silentMs: 0, toolSilentMs: 0, timeoutMs: 60_000 },
    recoveryGraceMs: 0,
    ...overrides,
  });
}

export async function start(loop: RunLoop, tpl: WorkflowRecord, text = "Fix the app\nIt is broken."): Promise<ItemId> {
  const started = await loop.startItem({ workflow: tpl, repoId: repo.id, text });
  if (!started.ok) throw new Error(started.error.message);
  await loop.settled(started.value);
  return started.value;
}

export const item = (id: ItemId): StoredItem => store.get(id)!;

export function log(id: ItemId): ItemEvent[] {
  const read = readLog(join(tokamaHome, "items", id, EVENTS_FILE));
  if (!read.ok) throw new Error(read.error.message);
  return read.value.events;
}

/** The log as short lines, e.g. `attempt_ended build#1 failed`. */
export function story(id: ItemId): string[] {
  return log(id).flatMap((event) => {
    switch (event.type) {
      case "step_started":
      case "step_ended":
        return [`${event.type} ${event.stepId}${event.type === "step_ended" ? ` ${event.result}` : ""}`];
      case "attempt_started":
        return [`attempt ${event.stepId}#${event.attempt}`];
      case "attempt_ended":
        return [`attempt_ended ${event.stepId}#${event.attempt} ${event.result}${event.failure ? ` ${event.failure}` : ""}`];
      case "check_result":
        return [`check ${event.command} ${event.passed ? "passed" : `exit ${event.exitCode}`}`];
      case "decision_opened":
        return [`decision ${event.kind}${event.stepId ? ` ${event.stepId}` : ""}`];
      case "decision_resolved":
        return [`resolved ${event.choice}`];
      case "item_ended":
        return [`item_ended ${event.outcome}`];
      default:
        return [event.type];
    }
  });
}

/** Answers the item's only open decision and waits for the loop. */
export async function answer(loop: RunLoop, id: ItemId, choice: string, kind?: string): Promise<void> {
  const open = openDecisions(item(id)).filter((d) => kind === undefined || d.kind === kind);
  expect(open, `open decisions of ${id}`).toHaveLength(1);
  const resolved = await loop.resolveDecision(id, open[0]!.id, choice);
  if (!resolved.ok) throw new Error(resolved.error.message);
  await loop.settled(id);
}

export const worktreeDir = (id: ItemId) => join(repo.path, ...item(id).worktrees[0]!.dir.split("/"));
export const openDecision = (id: ItemId) => openDecisions(item(id))[0];

/** Registers the hooks: a fresh repo and store for every test, a check that no event holds a path of this machine. */
export function useRunLoopFixture(): void {
  let seedRoot: string;
  let seedRepo: string;

  // The repo every test starts from is made once per file and copied: a git repo costs five
  // processes, and the copy costs none.
  beforeAll(async () => {
    seedRoot = realpathSync(mkdtempSync(join(tmpdir(), "tokama-run-loop-seed-")));
    const home = join(seedRoot, "home");
    seedRepo = join(seedRoot, "orders-api");
    for (const dir of [home, seedRepo, join(seedRepo, "tools")]) mkdirSync(dir, { recursive: true });
    writeFileSync(join(seedRepo, "app.txt"), "broken\n");
    // The check prints where it runs, passes once app.txt says fixed, then writes a file of its own.
    writeFileSync(join(seedRepo, "check.sh"), "pwd\ngrep -q fixed app.txt || exit 3\necho ran > check-output.txt\n");
    writeFileSync(join(seedRepo, ".gitignore"), "node_modules/\n");
    // Like an installer, setup leaves a file that is already there alone.
    writeFileSync(join(seedRepo, "setup.sh"), "mkdir -p node_modules/.bin\n[ -f node_modules/.bin/runner ] || cp tools/runner.sh node_modules/.bin/runner\n");
    writeFileSync(join(seedRepo, "tools", "runner.sh"), "grep -q fixed app.txt\n");
    const seedRunner = createProcessRunner({ parentEnv: { PATH: process.env["PATH"], HOME: home } });
    const seedGit = (...args: string[]) => plainIn(seedRunner, {}, seedRepo, args);
    await seedGit("init", "-q", "-b", "main");
    await seedGit("config", "user.name", "Test");
    await seedGit("config", "user.email", "test@example.com");
    await seedGit("add", "-A");
    await seedGit("commit", "-q", "-m", "seed");
  }, SLOW.timeout);

  afterAll(() => {
    rmSync(seedRoot, { recursive: true, force: true });
  });

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "tokama-run-loop-")));
    tokamaHome = join(root, "tokama");
    const home = join(root, "home");
    const path = join(root, "orders-api");
    for (const dir of [tokamaHome, home]) mkdirSync(dir, { recursive: true });
    cpSync(seedRepo, path, { recursive: true });
    runner = createProcessRunner({ parentEnv: { PATH: process.env["PATH"], HOME: home } });
    git = createGit({ runner });
    clockOffset = 0;
    repo = { id: "orders-api" as RepoId, path, baseBranch: "main", worktreeFolder: ".tokama/wt", checks: ["sh check.sh"] };
    store = ItemStore.open({ home: tokamaHome, hostId: HOST, clock }).store;
  }, SLOW.timeout);

  afterEach(() => {
    try {
      // Events may sync later: no event holds a path of this machine, whatever git, a check or the
      // agent printed.
      const items = join(tokamaHome, "items");
      for (const id of existsSync(items) ? readdirSync(items) : []) {
        const events = readFileSync(join(items, id, EVENTS_FILE), "utf8");
        expect(events).not.toContain(root);
        expect(events).not.toContain(root.replace(/^\/private/, ""));
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}
