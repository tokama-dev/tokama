// Stored items to API item records, on logs written by the real item store.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type DecisionId, ItemStore, loadHostId, manualClock, parseItemRecord, parseWorkflowRecord, type StepId, type StoredItem, type WorkflowRecord } from "@tokama/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { toItemRecord } from "./records.js";

const T0 = Date.UTC(2026, 10, 24, 10, 0, 0);
const FIX = "fix" as StepId;
const REVIEW = "review" as StepId;
const DECISION = "decision_0190a000-0000-7000-8000-00000000000d" as DecisionId;
const COMMIT = "3f2a9c1d4e5f60718293a4b5c6d7e8f901234567";

let home: string;
let store: ItemStore;
let clock: ReturnType<typeof manualClock>;

interface Shape {
  /** The names of the two steps. */
  readonly names?: readonly [string, string];
  readonly finish?: readonly string[];
  readonly budget?: number;
  /** An Ask: one step that only reads the repo and ends by itself with findings. */
  readonly ask?: true;
  /** What the two steps wait for, instead of checks pass and the reviewer's verdict. */
  readonly doneWhens?: readonly [string, string];
}

function workflow(shape: Shape = {}): WorkflowRecord {
  const names = shape.names ?? ["Fix", "Review"];
  const step = (id: string, extra: Record<string, unknown>) => ({
    id,
    name: id === "fix" ? names[0] : names[1],
    agentId: id === "fix" ? "builder" : "reviewer",
    instructions: { text: "Do it." },
    doneWhen: "agent finishes",
    ifFailed: { action: "ask" },
    maxAttempts: 3,
    data: "none",
    sees: [],
    connections: [],
    commands: [],
    ...extra,
  });
  const parsed = parseWorkflowRecord({
    schemaVersion: 2,
    ref: "orders-api/careful-fix",
    id: "careful-fix",
    source: { kind: "repo", repoId: "orders-api", file: ".tokama/workflows/careful-fix.yaml" },
    name: "Careful fix",
    uses: { repos: { picked: shape.ask ? "read" : "edit", named: [] }, connections: [], commands: [] },
    start: { needs: ["text", "repo"], askBeforeCloud: false, notify: false },
    finish: shape.ask ? ["findings"] : (shape.finish ?? ["commit"]),
    ...(shape.budget !== undefined && { budget: { timeMinutes: shape.budget } }),
    steps: shape.ask
      ? [step("fix", { data: "repo-and-diff" })]
      : shape.doneWhens !== undefined
        ? [step("fix", { doneWhen: shape.doneWhens[0], data: "repo-and-diff" }), step("review", { doneWhen: shape.doneWhens[1], ...(shape.doneWhens[1] === "reviewer approves" && { ifChangesRequested: { action: "ask" } }) })]
        : [step("fix", { doneWhen: "checks pass", checks: { from: "repo" }, data: "repo-and-diff" }), step("review", { doneWhen: "reviewer approves", ifChangesRequested: { action: "ask" } })],
  });
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.error));
  return parsed.value;
}

function created(shape: Shape = {}): StoredItem {
  const made = store.create({ workflow: workflow(shape), title: "Fix the greeting", text: "Fix the greeting\nIt says helo.", repoIds: ["orders-api" as never] });
  if (!made.ok) throw new Error(made.error.message);
  return made.value;
}

function append(item: StoredItem, events: Parameters<ItemStore["append"]>[1]): StoredItem {
  const appended = store.append(item.id, events);
  if (!appended.ok) throw new Error(appended.error.message);
  return appended.value;
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "tk-records-"));
  const hostId = loadHostId(home);
  if (!hostId.ok) throw new Error(hostId.error);
  clock = manualClock(T0);
  store = ItemStore.open({ home, hostId: hostId.value, clock }).store;
});

afterEach(() => rmSync(home, { recursive: true, force: true }));

describe("toItemRecord", () => {
  it("times each ended attempt, step and the ended item from the log, with the time it waited for you apart, also after a restart", () => {
    const at = (ms: number, events: Parameters<ItemStore["append"]>[1]) => (item: StoredItem) => {
      clock.advance(ms);
      return append(item, events);
    };
    const steps: Array<(item: StoredItem) => StoredItem> = [
      at(10_000, [{ type: "step_started", stepId: FIX }, { type: "attempt_started", stepId: FIX, attempt: 1 }]),
      at(185_000, [{ type: "attempt_ended", stepId: FIX, attempt: 1, result: "failed" }, { type: "attempt_started", stepId: FIX, attempt: 2 }]),
      // Attempt 2 asks about a protected change after a minute; you answer 6 minutes later.
      at(60_000, [{ type: "decision_opened", decisionId: DECISION, kind: "tamper", stepId: FIX, choices: [{ id: "approve", label: "Approve" }] }]),
      at(360_000, [{ type: "decision_resolved", decisionId: DECISION, choice: "approve" }]),
      at(192_000, [{ type: "attempt_ended", stepId: FIX, attempt: 2, result: "passed" }, { type: "step_ended", stepId: FIX, result: "passed" }]),
      at(2_000, [{ type: "step_started", stepId: REVIEW }, { type: "attempt_started", stepId: REVIEW, attempt: 1 }]),
    ];
    const running = steps.reduce((item, step) => step(item), created());
    const live = toItemRecord(running)!;
    expect(live.durationMs).toBeUndefined();
    expect(live.steps[1]).toMatchObject({ state: "running", attempts: [{ attempt: 1, startedAt: clock.now() }] });
    expect(live.steps[1]!.attempts![0]).not.toHaveProperty("durationMs");
    expect(live.steps[1]).not.toHaveProperty("durationMs");

    const ended = at(252_000, [
      { type: "attempt_ended", stepId: REVIEW, attempt: 1, result: "passed" },
      { type: "step_ended", stepId: REVIEW, result: "passed" },
      { type: "item_ended", outcome: "done" },
    ])(running);
    const check = (record: ReturnType<typeof toItemRecord>) => {
      const [fix, review] = record!.steps;
      expect(fix!.attempts!.map((attempt) => attempt.durationMs)).toEqual([185_000, 252_000]);
      expect(fix).toMatchObject({ durationMs: 437_000, waitedMs: 360_000 });
      expect(review).toMatchObject({ durationMs: 252_000, attempts: [{ startedAt: T0 + 809_000, endedAt: T0 + 1_061_000, durationMs: 252_000 }] });
      expect(review).not.toHaveProperty("waitedMs");
      // First attempt start to the end, less the 6 minutes it waited for you.
      expect(record!.durationMs).toBe(1_051_000 - 360_000);
    };
    check(toItemRecord(ended));
    // A restart folds the same log again: the same figures.
    const reopened = ItemStore.open({ home, hostId: ended.hostId, clock: manualClock(T0 + 99 * 3_600_000) }).store;
    check(toItemRecord(reopened.get(ended.id)!));
  });

  it("sends whether an ended attempt's transcript was saved and its size; an attempt recorded without them sends neither", () => {
    const record = toItemRecord(
      append(created(), [
        { type: "step_started", stepId: FIX },
        { type: "attempt_started", stepId: FIX, attempt: 1 },
        { type: "attempt_ended", stepId: FIX, attempt: 1, result: "failed", transcriptSaved: true, transcriptBytes: 38_912 },
        { type: "attempt_started", stepId: FIX, attempt: 2 },
        { type: "attempt_ended", stepId: FIX, attempt: 2, result: "failed", transcriptSaved: false },
        { type: "attempt_started", stepId: FIX, attempt: 3 },
        { type: "attempt_ended", stepId: FIX, attempt: 3, result: "failed" },
        { type: "attempt_started", stepId: FIX, attempt: 4 },
      ]),
    )!;
    const [one, two, three, four] = record.steps[0]!.attempts!;
    expect(one).toMatchObject({ transcriptSaved: true, transcriptBytes: 38_912 });
    expect(two).toMatchObject({ transcriptSaved: false });
    expect(two).not.toHaveProperty("transcriptBytes");
    for (const old of [three, four]) {
      expect(old).not.toHaveProperty("transcriptSaved");
      expect(old).not.toHaveProperty("transcriptBytes");
    }
  });

  it("sends what Tokama stopped on the attempt that left it, the setup at Start included; an attempt that left nothing sends none", () => {
    const record = toItemRecord(
      append(created(), [
        { type: "processes_stopped", stepId: FIX, attempt: 1, during: "setup", command: "pnpm install", count: 1, names: ["esbuild"] },
        { type: "step_started", stepId: FIX },
        { type: "attempt_started", stepId: FIX, attempt: 1 },
        { type: "processes_stopped", stepId: FIX, attempt: 1, during: "agent", count: 2, names: ["java", "node"] },
        { type: "attempt_ended", stepId: FIX, attempt: 1, result: "failed" },
        { type: "attempt_started", stepId: FIX, attempt: 2 },
      ]),
    )!;
    const [one, two] = record.steps[0]!.attempts!;
    expect(one?.stopped).toEqual([
      { during: "setup", command: "pnpm install", count: 1, names: ["esbuild"], at: expect.any(Number) },
      { during: "agent", count: 2, names: ["java", "node"], at: expect.any(Number) },
    ]);
    expect(two).not.toHaveProperty("stopped");
    expect(parseItemRecord(record).ok).toBe(true);
  });

  it("sends outputCut on the attempt whose agent output had a cut line; an attempt without one sends none", () => {
    const record = toItemRecord(
      append(created(), [
        { type: "step_started", stepId: FIX },
        { type: "attempt_started", stepId: FIX, attempt: 1 },
        { type: "attempt_ended", stepId: FIX, attempt: 1, result: "failed", outputCut: true },
        { type: "attempt_started", stepId: FIX, attempt: 2 },
        { type: "attempt_ended", stepId: FIX, attempt: 2, result: "passed" },
      ]),
    )!;
    const [one, two] = record.steps[0]!.attempts!;
    expect(one?.outputCut).toBe(true);
    expect(two).not.toHaveProperty("outputCut");
    expect(parseItemRecord(record).ok).toBe(true);
  });

  it("sends why an attempt ran and what it changed since the attempt before, never the tree; an attempt recorded without them sends neither", () => {
    const tree = "a".repeat(40);
    const record = toItemRecord(
      append(created(), [
        { type: "step_started", stepId: FIX },
        { type: "attempt_started", stepId: FIX, attempt: 1, why: "first" },
        { type: "attempt_ended", stepId: FIX, attempt: 1, result: "failed", endTree: tree, delta: { files: 2, added: 7, removed: 3 } },
        { type: "attempt_started", stepId: FIX, attempt: 2, why: "checks_failed" },
        { type: "attempt_ended", stepId: FIX, attempt: 2, result: "passed", endTree: "b".repeat(40), delta: { files: 3, unreadable: "binary_only" } },
        { type: "attempt_started", stepId: FIX, attempt: 3 },
        { type: "attempt_ended", stepId: FIX, attempt: 3, result: "passed" },
      ]),
    )!;
    const [one, two, three] = record.steps[0]!.attempts!;
    expect(one).toMatchObject({ why: "first", delta: { files: 2, added: 7, removed: 3 } });
    expect(two).toMatchObject({ why: "checks_failed", delta: { files: 3, unreadable: "binary_only" } });
    expect(three).not.toHaveProperty("why");
    expect(three).not.toHaveProperty("delta");
    expect(JSON.stringify(record)).not.toContain(tree);
    expect(parseItemRecord(record).ok).toBe(true);
  });

  it("sends what an ended attempt ran as its log counted it, with the files its Read tool opened and the paths outside the worktree, numbers only; an attempt counted before those counts sends only the old ones", () => {
    const record = toItemRecord(
      append(created(), [
        { type: "step_started", stepId: FIX },
        { type: "attempt_started", stepId: FIX, attempt: 1 },
        { type: "attempt_ended", stepId: FIX, attempt: 1, result: "failed", ran: { commands: 12, files: 1, questions: 0, errors: 2, read: 4, outsideFiles: 1, outsideCommands: 3 } },
        { type: "attempt_started", stepId: FIX, attempt: 2 },
        { type: "attempt_ended", stepId: FIX, attempt: 2, result: "passed", ran: { commands: 5, files: 0, questions: 0, errors: 0 } },
      ]),
    )!;
    const [one, two] = record.steps[0]!.attempts!;
    expect(one!.ran).toEqual({ commands: 12, files: 1, questions: 0, errors: 2, read: 4, outsideFiles: 1, outsideCommands: 3 });
    expect(two!.ran).toEqual({ commands: 5, files: 0, questions: 0, errors: 0 });
    expect(parseItemRecord(record).ok).toBe(true);
  });

  it("sends whether the attempt's agent loaded the own setup, read from its call's usage; an attempt whose call did not say sends none", () => {
    const usage = (attempt: number, ownSetup?: boolean) => ({
      type: "usage_recorded" as const,
      usage: {
        callId: `call_0190a000-0000-7000-8000-00000000010${attempt}` as never,
        stepId: FIX,
        attempt,
        agentId: "builder" as never,
        cliId: "claude-code" as const,
        model: "sonnet",
        outcome: "completed" as const,
        startedAt: T0,
        endedAt: T0 + 1,
        tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
        ...(ownSetup !== undefined && { ownSetup }),
      },
    });
    const ended = (attempt: number) => [{ type: "attempt_started" as const, stepId: FIX, attempt }, usage(attempt, attempt === 3 ? undefined : attempt === 1), { type: "attempt_ended" as const, stepId: FIX, attempt, result: "failed" as const }];
    const record = toItemRecord(append(created(), [{ type: "step_started", stepId: FIX }, ...ended(1), ...ended(2), ...ended(3)]))!;
    const [one, two, three] = record.steps[0]!.attempts!;
    expect(one?.ownSetup).toBe(true);
    expect(two?.ownSetup).toBe(false);
    expect(three).not.toHaveProperty("ownSetup");
    expect(parseItemRecord(record).ok).toBe(true);
  });

  it("sends the names of the repo's MCP servers an attempt's call left out, and nothing for an attempt that left none out", () => {
    const record = toItemRecord(
      append(created(), [
        { type: "step_started", stepId: FIX },
        { type: "attempt_started", stepId: FIX, attempt: 1 },
        { type: "repo_servers_skipped", stepId: FIX, attempt: 1, servers: [{ name: "sql", reason: "off" }, { name: "logs", reason: "unchecked" }] },
        { type: "attempt_ended", stepId: FIX, attempt: 1, result: "failed" },
        { type: "attempt_started", stepId: FIX, attempt: 2 },
        { type: "attempt_ended", stepId: FIX, attempt: 2, result: "passed" },
      ]),
    )!;
    const [one, two] = record.steps[0]!.attempts!;
    expect(one?.repoServersSkipped).toEqual([{ name: "sql", reason: "off" }, { name: "logs", reason: "unchecked" }]);
    expect(two).not.toHaveProperty("repoServersSkipped");
    expect(parseItemRecord(record).ok).toBe(true);
  });

  it("sends the model the tool reported for the attempt's call: the one with most tokens; an attempt whose call reported none sends none", () => {
    const tokens = (n: number) => ({ input: n, output: 0, cacheRead: 0, cacheWrite: 0 });
    const usage = (attempt: number, models?: Record<string, ReturnType<typeof tokens>>) => ({
      type: "usage_recorded" as const,
      usage: {
        callId: `call_0190a000-0000-7000-8000-00000000020${attempt}` as never,
        stepId: FIX,
        attempt,
        agentId: "builder" as never,
        cliId: "claude-code" as const,
        model: "opus",
        outcome: "completed" as const,
        startedAt: T0,
        endedAt: T0 + 1,
        tokens: tokens(1),
        ...(models !== undefined && { models }),
      },
    });
    const ended = (attempt: number, models?: Record<string, ReturnType<typeof tokens>>) => [{ type: "attempt_started" as const, stepId: FIX, attempt }, usage(attempt, models), { type: "attempt_ended" as const, stepId: FIX, attempt, result: "failed" as const }];
    const record = toItemRecord(append(created(), [{ type: "step_started", stepId: FIX }, ...ended(1, { "claude-haiku-5": tokens(10), "claude-opus-5-5": tokens(500) }), ...ended(2)]))!;
    const [one, two] = record.steps[0]!.attempts!;
    expect(one?.reportedModel).toBe("claude-opus-5-5");
    expect(two).not.toHaveProperty("reportedModel");
    expect(parseItemRecord(record).ok).toBe(true);
  });

  it("sends the model a Codex call was rerouted to as the reported model, next to the model it was set to", () => {
    const tokens = { input: 60, output: 5, cacheRead: 40, cacheWrite: 0 };
    const usage = {
      type: "usage_recorded" as const,
      usage: { callId: "call_0190a000-0000-7000-8000-000000000301" as never, stepId: FIX, attempt: 1, agentId: "builder" as never, cliId: "codex-cli" as const, model: "gpt-5.5", outcome: "completed" as const, startedAt: T0, endedAt: T0 + 1, tokens, models: { "gpt-5.5-mini": tokens } },
    };
    const record = toItemRecord(append(created(), [{ type: "step_started", stepId: FIX }, { type: "attempt_started", stepId: FIX, attempt: 1 }, usage, { type: "attempt_ended", stepId: FIX, attempt: 1, result: "failed" }]))!;
    expect(record.steps[0]!.attempts![0]!.reportedModel).toBe("gpt-5.5-mini");
    expect(parseItemRecord(record).ok).toBe(true);
  });

  it("sends what the attempt's agent ran with, from its process start; an attempt recorded without it sends none", () => {
    const launch = { cliId: "codex-cli" as const, model: "gpt-5", shell: true, shellForcedOn: true as const, web: false };
    const record = toItemRecord(
      append(created(), [
        { type: "step_started", stepId: FIX },
        { type: "attempt_started", stepId: FIX, attempt: 1 },
        { type: "process_started", stepId: FIX, attempt: 1, role: "agent", pid: 4242, bootTime: T0, launch },
        { type: "attempt_ended", stepId: FIX, attempt: 1, result: "failed" },
        { type: "attempt_started", stepId: FIX, attempt: 2 },
        { type: "process_started", stepId: FIX, attempt: 2, role: "agent", pid: 4243, bootTime: T0 },
        { type: "attempt_ended", stepId: FIX, attempt: 2, result: "failed" },
      ]),
    )!;
    const [one, two] = record.steps[0]!.attempts!;
    expect(one?.launch).toEqual(launch);
    expect(two).not.toHaveProperty("launch");
    expect(parseItemRecord(record).ok).toBe(true);
  });

  it("sends what the agent said on its ended attempt; an attempt recorded without it sends none", () => {
    const plan = { choices: [{ open: "Port", picked: "8080" }], moreChoices: 0, reach: [{ kind: "deps" as const, none: true as const }], risks: ["Slow."], moreRisks: 0 };
    const said = { source: "headline" as const, headline: "Fixed the greeting.", points: ["Not run on Windows."], morePoints: 0, bodyBytes: 240, readMinutes: 2, plan };
    const record = toItemRecord(
      append(created(), [
        { type: "step_started", stepId: FIX },
        { type: "attempt_started", stepId: FIX, attempt: 1 },
        { type: "attempt_ended", stepId: FIX, attempt: 1, result: "passed", said },
        { type: "attempt_started", stepId: FIX, attempt: 2 },
        { type: "attempt_ended", stepId: FIX, attempt: 2, result: "failed" },
      ]),
    )!;
    const [one, two] = record.steps[0]!.attempts!;
    expect(one?.said).toEqual(said);
    expect(two).not.toHaveProperty("said");
    expect(parseItemRecord(record).ok).toBe(true);
  });

  it("does not count the time the engine was down as working time", () => {
    let item = append(created(), [{ type: "step_started", stepId: FIX }, { type: "attempt_started", stepId: FIX, attempt: 1 }]);
    // The engine stops during the attempt and comes back 15 hours later; recovery ends the attempt then.
    clock.advance(15 * 3_600_000);
    item = append(item, [{ type: "attempt_ended", stepId: FIX, attempt: 1, result: "run_failed", failure: "engine_restart" }, { type: "attempt_started", stepId: FIX, attempt: 2 }]);
    clock.advance(252_000);
    item = append(item, [{ type: "attempt_ended", stepId: FIX, attempt: 2, result: "passed" }, { type: "step_ended", stepId: FIX, result: "passed" }, { type: "item_ended", outcome: "stopped" }]);
    const record = toItemRecord(item)!;
    expect(record.steps[0]!.attempts!.map((attempt) => attempt.durationMs)).toEqual([undefined, 252_000]);
    expect(record.steps[0]!.durationMs).toBe(252_000);
    expect(record.durationMs).toBe(252_000);
  });

  it("maps a new item from its workflow snapshot: ref, kind, privacy and every step pending", () => {
    const record = toItemRecord(created())!;
    expect(record).toMatchObject({ workflowId: "orders-api/careful-fix", kind: "task", privacy: "local_and_cloud", state: "queued", title: "Fix the greeting", cardLine: "starting" });
    expect(record.steps).toEqual([
      { name: "Fix", stage: "working", state: "pending", agentId: "builder", doneWhen: "checks pass", data: "repo-and-diff", runs: 0, maxAttempts: 3 },
      { name: "Review", stage: "review", state: "pending", agentId: "reviewer", doneWhen: "reviewer approves", data: "none", runs: 0, maxAttempts: 3 },
    ]);
  });

  it("reads a stored version 1 snapshot: step names and agents come from it", () => {
    const fixture = JSON.parse(readFileSync(join(import.meta.dirname, "..", "..", "..", "..", "packages", "core", "src", "kernel", "schemas", "testing", "fixtures", "workflow-snapshot-v1.json"), "utf8")) as { record: unknown };
    const parsed = parseWorkflowRecord(fixture.record);
    if (!parsed.ok) throw new Error(JSON.stringify(parsed.error));
    const made = store.create({ workflow: parsed.value, title: "Fix the greeting", text: "Fix the greeting", repoIds: ["orders-api" as never] });
    if (!made.ok) throw new Error(made.error.message);
    expect(toItemRecord(made.value)!.steps.map((step) => [step.name, step.agentId])).toEqual([["Plan", "architect"], ["Build", "builder"], ["Review", "reviewer"]]);
  });

  it("does not throw on a snapshot a newer Tokama wrote: step names fall back to the ids", () => {
    const made = store.create({ workflow: { ...workflow(), schemaVersion: 99 } as never, title: "Fix the greeting", text: "Fix the greeting", repoIds: ["orders-api" as never] });
    if (!made.ok) throw new Error(made.error.message);
    const record = toItemRecord(made.value)!;
    expect(record.steps.map((step) => step.name)).toEqual(["fix", "review"]);
    expect(record.steps.every((step) => step.agentId === undefined)).toBe(true);
  });

  it("shows a checks step as verifying while its checks run, with the attempt and its count", () => {
    let item = append(created(), [
      { type: "step_started", stepId: FIX },
      { type: "attempt_started", stepId: FIX, attempt: 1 },
    ]);
    expect(toItemRecord(item)!.steps[0]).toMatchObject({ stage: "working", state: "running", detail: "attempt 1 of 3", attempts: [{ attempt: 1, checks: [] }] });
    item = append(item, [{ type: "process_started", stepId: FIX, attempt: 1, role: "check", pid: 4242, bootTime: T0 }]);
    expect(toItemRecord(item)).toMatchObject({ cardLine: "Fix · attempt 1 of 3", steps: [{ stage: "verifying" }, {}] });
  });

  it("counts the runs of the current round: a step the work came back to starts again from run 1", () => {
    let item = append(created(), [
      { type: "step_started", stepId: FIX },
      { type: "attempt_started", stepId: FIX, attempt: 1 },
      { type: "attempt_ended", stepId: FIX, attempt: 1, result: "failed" },
      { type: "attempt_started", stepId: FIX, attempt: 2 },
      { type: "attempt_ended", stepId: FIX, attempt: 2, result: "passed" },
      { type: "step_ended", stepId: FIX, result: "passed" },
      { type: "step_started", stepId: REVIEW },
      { type: "attempt_started", stepId: REVIEW, attempt: 1 },
      { type: "attempt_ended", stepId: REVIEW, attempt: 1, result: "failed" },
      { type: "step_ended", stepId: REVIEW, result: "failed" },
      { type: "step_started", stepId: FIX },
    ]);
    expect(toItemRecord(item)!.steps[0]).toMatchObject({ state: "running", detail: "starting", runs: 0, maxAttempts: 3 });
    item = append(item, [{ type: "attempt_started", stepId: FIX, attempt: 3 }]);
    expect(toItemRecord(item)!.steps[0]).toMatchObject({ detail: "attempt 1 of 3", runs: 1, maxAttempts: 3 });
  });

  it("serves an open decision with its kind, step and choices, and a detail cut to fit", () => {
    const long = `The agent call timed out. ${"x".repeat(600)}`;
    const item = append(created(), [
      { type: "step_started", stepId: FIX },
      { type: "attempt_started", stepId: FIX, attempt: 1 },
      { type: "attempt_ended", stepId: FIX, attempt: 1, result: "run_failed", failure: "timeout", detail: long.slice(0, 500) },
      { type: "decision_opened", decisionId: DECISION, kind: "run_failure", stepId: FIX, choices: [{ id: "retry_step", label: "Retry step" }, { id: "stop", label: "Stop" }], detail: long.slice(0, 500) },
    ]);
    const record = toItemRecord(item)!;
    expect(record.state).toBe("needs_you");
    expect(record.decision).toMatchObject({ id: DECISION, kind: "run_failure", stepIndex: 0, question: "Fix could not run. Run Fix again?", choices: [{ id: "retry_step" }, { id: "stop" }] });
    expect(record.decision!.why!.length).toBeLessThanOrEqual(500);
    expect(record.steps[0]).toMatchObject({ state: "needs_you", detail: "waits for you", attempts: [{ result: "run_failed", failure: "timeout" }] });
    expect(parseItemRecord(record).ok).toBe(true);
  });

  describe("commitsNothing", () => {
    it("is set for a workflow that edits and lists neither commit nor pull-request, and for no other", () => {
      for (const finish of [["findings"], ["document"], ["outside-changes"]]) {
        const record = toItemRecord(created({ finish }))!;
        expect(record.commitsNothing).toBe(true);
        expect(parseItemRecord(record).ok).toBe(true);
      }
      for (const finish of [["commit"], ["pull-request"], ["findings", "commit"]]) expect(toItemRecord(created({ finish }))!).not.toHaveProperty("commitsNothing");
      expect(toItemRecord(created({ ask: true }))!).not.toHaveProperty("commitsNothing");
    });

    it("sends no laterChecks on the approval of a workflow that commits nothing", () => {
      const item = append(created({ doneWhens: ["you approve", "agent finishes"], finish: ["document"] }), [
        { type: "step_started", stepId: FIX },
        { type: "attempt_started", stepId: FIX, attempt: 1 },
        { type: "attempt_ended", stepId: FIX, attempt: 1, result: "passed" },
        { type: "decision_opened", decisionId: DECISION, kind: "plan_approval", stepId: FIX, choices: [{ id: "approve", label: "Approve" }], tree: "a".repeat(40), change: { files: 1 } },
      ]);
      expect(toItemRecord(item)!.decision).not.toHaveProperty("laterChecks");
    });

    it("rates no risk for a workflow that commits nothing, and still serves its change; the same approval in a workflow that commits is rated", () => {
      const approval = (shape: Shape) =>
        toItemRecord(
          append(created(shape), [
            { type: "step_started", stepId: FIX },
            { type: "attempt_started", stepId: FIX, attempt: 1 },
            { type: "attempt_ended", stepId: FIX, attempt: 1, result: "passed" },
            { type: "decision_opened", decisionId: DECISION, kind: "plan_approval", stepId: FIX, choices: [{ id: "approve", label: "Approve" }], tree: "a".repeat(40), change: { files: 3, added: 40, removed: 8 } },
          ]),
        )!;
      const rated = approval({ doneWhens: ["you approve", "agent finishes"], finish: ["commit"] });
      expect(rated.risk).toMatchObject({ level: "high", reasons: ["no_checks"] });
      const unrated = approval({ doneWhens: ["you approve", "agent finishes"], finish: ["document"] });
      expect(unrated.change).toMatchObject({ files: 3 });
      expect(unrated).not.toHaveProperty("risk");
    });
  });

  describe("laterChecks on the approval of a step you approve", () => {
    const approval = (shape: Shape) =>
      append(created(shape), [
        { type: "step_started", stepId: FIX },
        { type: "attempt_started", stepId: FIX, attempt: 1 },
        { type: "attempt_ended", stepId: FIX, attempt: 1, result: "passed" },
        { type: "decision_opened", decisionId: DECISION, kind: "plan_approval", stepId: FIX, choices: [{ id: "approve", label: "Approve" }], tree: "a".repeat(40), change: { files: 1 } },
      ]);
    it("is repo when the step before the commit takes the repo's checks, whether or not the repo lists some: the desktop decides with its live setup", () => {
      const record = toItemRecord(approval({ doneWhens: ["you approve", "agent finishes"] }))!;
      expect(record.decision?.laterChecks).toBe("repo");
      expect(parseItemRecord(record).ok).toBe(true);
    });

    it("is listed when a later step checks", () => {
      expect(toItemRecord(approval({ doneWhens: ["you approve", "checks pass"] }))!.decision?.laterChecks).toBe("listed");
    });

    it("is not sent for the step before the commit itself, which runs its checks before its own question", () => {
      const item = append(created({ doneWhens: ["agent finishes", "you approve"] }), [
        { type: "step_started", stepId: FIX },
        { type: "attempt_started", stepId: FIX, attempt: 1 },
        { type: "attempt_ended", stepId: FIX, attempt: 1, result: "passed" },
        { type: "step_ended", stepId: FIX, result: "passed" },
        { type: "step_started", stepId: REVIEW },
        { type: "attempt_started", stepId: REVIEW, attempt: 1 },
        { type: "attempt_ended", stepId: REVIEW, attempt: 1, result: "passed" },
        { type: "decision_opened", decisionId: DECISION, kind: "plan_approval", stepId: REVIEW, choices: [{ id: "approve", label: "Approve" }], tree: "a".repeat(40), change: { files: 1 } },
      ]);
      expect(toItemRecord(item)!.decision).not.toHaveProperty("laterChecks");
    });
  });

  it("explains a step that stopped at its limit, and names the step on the button that runs it again", () => {
    const item = append(created(), [
      { type: "step_started", stepId: FIX },
      { type: "attempt_started", stepId: FIX, attempt: 1 },
      { type: "check_result", stepId: FIX, attempt: 1, command: "pnpm test", exitCode: 0, passed: true },
      { type: "attempt_ended", stepId: FIX, attempt: 1, result: "passed" },
      { type: "step_ended", stepId: FIX, result: "passed" },
      { type: "step_started", stepId: REVIEW },
      { type: "attempt_started", stepId: REVIEW, attempt: 1 },
      { type: "attempt_ended", stepId: REVIEW, attempt: 1, result: "failed", detail: "The reviewer asked for changes." },
      // A log from before the card: the button still said Retry once more.
      { type: "decision_opened", decisionId: DECISION, kind: "after_failure", stepId: REVIEW, choices: [{ id: "one_more_attempt", label: "Retry once more" }, { id: "no_action_needed", label: "End: no action needed" }, { id: "stop", label: "Stop" }], detail: "Step Review reached its limit of 3 attempts." },
    ]);
    const record = toItemRecord(item)!;
    expect(record.decision).toMatchObject({
      kind: "after_failure",
      stepIndex: 1,
      why: "Step Review reached its limit of 3 attempts.",
      stopped: { limit: true, then: { kind: "none" }, why: "Review may run 3 times per round." },
      choices: [{ id: "one_more_attempt", label: "Run Review again" }, { label: "End: no action needed" }, { label: "Stop" }],
    });
    expect(parseItemRecord(record).ok).toBe(true);
  });

  it("counts runs as the engine does, and carries the Request changes note only while the step runs again", () => {
    const TREE = "a".repeat(40);
    const asked = (id: string, choices: { id: string; label: string }[]) => ({ type: "decision_opened" as const, decisionId: id as never, kind: "plan_approval" as const, stepId: FIX, choices, tree: TREE });
    const approval = [{ id: "approve", label: "Approve" }, { id: "request_changes", label: "Request changes" }];
    const FIRST = "decision_00000000-0000-4000-8000-0000000000f1";
    const SECOND = "decision_00000000-0000-4000-8000-0000000000f2";
    let item = append(created(), [
      { type: "step_started", stepId: FIX },
      { type: "attempt_started", stepId: FIX, attempt: 1 },
      { type: "attempt_ended", stepId: FIX, attempt: 1, result: "passed" },
      asked(FIRST, approval),
      { type: "decision_resolved", decisionId: FIRST as never, choice: "request_changes", note: "Keep the old name." },
      { type: "attempt_started", stepId: FIX, attempt: 2 },
    ]);
    expect(toItemRecord(item)!.steps[0]).toMatchObject({ state: "running", runs: 2, maxAttempts: 3, changesNote: "Keep the old name." });
    // The running attempt counts; a run failure does not. Once it is answered, the note is no longer the latest answer.
    item = append(item, [
      { type: "attempt_ended", stepId: FIX, attempt: 2, result: "run_failed", failure: "timeout" },
      { type: "decision_opened", decisionId: SECOND as never, kind: "run_failure", stepId: FIX, choices: [{ id: "retry_step", label: "Retry step" }] },
      { type: "decision_resolved", decisionId: SECOND as never, choice: "retry_step" },
      { type: "attempt_started", stepId: FIX, attempt: 3 },
    ]);
    const step = toItemRecord(item)!.steps[0]!;
    expect(step).toMatchObject({ state: "running", runs: 2, maxAttempts: 3 });
    expect(step.changesNote).toBeUndefined();
  });

  it("serves an agent's question: the question as the row line, the suggestions, no run used, and the reply while the step runs again", () => {
    const asks = { questions: [{ title: "Which parser?", type: "pick" as const, options: ["lib", "tools"], picks: [] }], moreQuestions: 0 };
    const said = { source: "headline" as const, headline: "Need an answer.", points: [], morePoints: 0, bodyBytes: 10, asks };
    let item = append(created(), [
      { type: "step_started", stepId: FIX },
      { type: "attempt_started", stepId: FIX, attempt: 1 },
      { type: "attempt_ended", stepId: FIX, attempt: 1, result: "asked", said, sessionId: "sess-1" },
      {
        type: "decision_opened",
        decisionId: DECISION,
        kind: "agent_question",
        stepId: FIX,
        choices: [{ id: "reply", label: "Send to builder" }, { id: "stop", label: "End without answering" }],
        detail: "builder asks: Which parser?",
        asks: { ...asks, session: "same", round: 1 },
      },
    ]);
    const asked = toItemRecord(item)!;
    expect(asked.state).toBe("needs_you");
    expect(asked.cardLine).toBe("builder asks: Which parser?");
    expect(asked.decision).toMatchObject({ kind: "agent_question", question: "builder asks: Which parser?", asks: { ...asks, session: "same", round: 1 }, choices: [{ id: "reply" }, { id: "stop" }] });
    expect(asked.decision).not.toHaveProperty("why");
    expect(asked.steps[0]).toMatchObject({ runs: 0, attempts: [{ result: "asked", said: { asks } }] });
    expect(asked.steps[0]).not.toHaveProperty("replyNote");
    item = append(item, [
      { type: "decision_resolved", decisionId: DECISION, choice: "reply", note: "Use lib." },
      { type: "attempt_started", stepId: FIX, attempt: 2, reply: { toAttempt: 1, sameSession: true } },
    ]);
    const running = toItemRecord(item)!.steps[0]!;
    expect(running).toMatchObject({ state: "running", runs: 1, replyNote: "Use lib." });
    expect(running.attempts?.[1]).toMatchObject({ reply: { toAttempt: 1, sameSession: true, note: "Use lib." } });
    // The answer stays on the attempt that carried it after that attempt ended, for the Steps tab.
    item = append(item, [{ type: "attempt_ended", stepId: FIX, attempt: 2, result: "failed" }]);
    const ended = toItemRecord(item)!.steps[0]!;
    expect(ended.attempts?.[1]).toMatchObject({ result: "failed", reply: { toAttempt: 1, note: "Use lib." } });
  });

  it("serves an attempt that changed nothing: its own row line, no reason text, no run used, and the note while the step runs again", () => {
    const said = { source: "headline" as const, headline: "Cannot be done as written.", points: [], morePoints: 0, bodyBytes: 10 };
    let item = append(created(), [
      { type: "step_started", stepId: FIX },
      { type: "attempt_started", stepId: FIX, attempt: 1 },
      { type: "attempt_ended", stepId: FIX, attempt: 1, result: "no_change", said },
      {
        type: "decision_opened",
        decisionId: DECISION,
        kind: "nothing_changed",
        stepId: FIX,
        choices: [{ id: "reply", label: "Send to builder" }, { id: "stop", label: "End without a change" }],
        detail: "builder changed nothing.",
      },
    ]);
    const waiting = toItemRecord(item)!;
    expect(waiting.state).toBe("needs_you");
    expect(waiting.cardLine).toBe("builder changed nothing.");
    expect(waiting.decision).toMatchObject({ kind: "nothing_changed", question: "builder changed nothing.", choices: [{ id: "reply" }, { id: "stop" }] });
    expect(waiting.decision).not.toHaveProperty("why");
    expect(waiting.steps[0]).toMatchObject({ runs: 0, attempts: [{ result: "no_change", said: { headline: "Cannot be done as written." } }] });
    item = append(item, [
      { type: "decision_resolved", decisionId: DECISION, choice: "reply", note: "Fix app.txt." },
      { type: "attempt_started", stepId: FIX, attempt: 2, reply: { toAttempt: 1, sameSession: false } },
    ]);
    const running = toItemRecord(item)!.steps[0]!;
    expect(running).toMatchObject({ state: "running", runs: 1, replyNote: "Fix app.txt." });
    expect(running.attempts?.[1]).toMatchObject({ reply: { toAttempt: 1, note: "Fix app.txt." } });
  });

  it("places a decision with no step at the step the item is in", () => {
    const item = append(created(), [{ type: "decision_opened", decisionId: DECISION, kind: "run_failure", choices: [{ id: "retry_step", label: "Check again" }], detail: "The setup command failed." }]);
    expect(toItemRecord(item)!.decision).toMatchObject({ stepIndex: 0, why: "The setup command failed." });
  });

  it("serves when a question was asked and when the item ended", () => {
    clock.advance(60_000);
    const asked = clock.now();
    let item = append(created(), [{ type: "decision_opened", decisionId: DECISION, kind: "run_failure", choices: [{ id: "retry_step", label: "Check again" }, { id: "stop", label: "Stop" }] }]);
    expect(toItemRecord(item)!.decision?.askedAt).toBe(asked);
    clock.advance(120_000);
    item = append(item, [{ type: "decision_resolved", decisionId: DECISION, choice: "stop" }, { type: "item_ended", outcome: "stopped" }]);
    const record = toItemRecord(item)!;
    expect(record.outcome).toMatchObject({ kind: "stopped", at: asked + 120_000 });
    expect(parseItemRecord(record).ok).toBe(true);
  });

  it("serves the commit and branch of a done item", () => {
    const item = append(created(), [
      { type: "worktree_added", repoId: "orders-api" as never, branch: "tokama/0b9f3c1e", dir: ".tokama/wt/item-0b9f3c1e", baseCommit: COMMIT },
      { type: "step_started", stepId: FIX },
      { type: "step_ended", stepId: FIX, result: "passed" },
      { type: "step_started", stepId: REVIEW },
      { type: "step_ended", stepId: REVIEW, result: "passed" },
      { type: "item_ended", outcome: "done", detail: "Committed.", commits: [{ repoId: "orders-api" as never, commit: COMMIT }] },
    ]);
    expect(toItemRecord(item)).toMatchObject({
      state: "done",
      cardLine: "commit 3f2a9c1 · tokama/0b9f3c1e",
      outcome: { kind: "done", detail: "Committed.", commits: [{ repoId: "orders-api", commit: COMMIT, branch: "tokama/0b9f3c1e" }] },
    });
  });

  describe("the change and the risk of an item", () => {
    const TREE = "9f8e7d6c5b4a39281706f5e4d3c2b1a099887766";
    const CHANGE = { files: 3, added: 40, removed: 8 };
    const ran = [{ type: "step_started", stepId: FIX }, { type: "attempt_started", stepId: FIX, attempt: 1 }, { type: "attempt_ended", stepId: FIX, attempt: 1, result: "passed", tree: TREE }] as const;
    const finished = (extra: Record<string, unknown>) =>
      toItemRecord(append(created(), [...ran, { type: "step_ended", stepId: FIX, result: "passed" }, { type: "item_ended", outcome: "done", commits: [{ repoId: "orders-api" as never, commit: COMMIT }], ...extra }] as never))!;

    it("sends the change a done item recorded, and a risk rated from it: no checks ran, so high", () => {
      const record = finished({ change: CHANGE, tree: TREE });
      expect(record.change).toEqual(CHANGE);
      expect(record.risk).toEqual({ level: "high", reasons: ["no_checks"] });
      expect(parseItemRecord(record).ok).toBe(true);
    });

    it("rates an item from before changes were recorded as not rated, with no change", () => {
      const record = finished({});
      expect(record.risk).toEqual({ level: "not_rated", reasons: ["unreadable_change"] });
      expect(record).not.toHaveProperty("change");
    });

    it("sends the change waiting for approval and its risk, and neither for a plan that changed no file or a failed item", () => {
      const asked = (change: unknown) => toItemRecord(append(created(), [...ran, { type: "decision_opened", decisionId: DECISION, kind: "plan_approval", stepId: FIX, choices: [{ id: "approve", label: "Approve" }], tree: TREE, change }] as never))!;
      expect(asked(CHANGE)).toMatchObject({ change: CHANGE, risk: { level: "high" } });
      expect(asked({ files: 0 })).not.toHaveProperty("risk");
      expect(toItemRecord(append(created(), [...ran, { type: "item_ended", outcome: "failed", detail: "Stopped." }] as never))).not.toHaveProperty("risk");
    });
  });

  describe("the question each kind of decision asks", () => {
    const TREE = "9f8e7d6c5b4a39281706f5e4d3c2b1a099887766";
    const BOTH = [{ id: "approve", label: "Approve" }, { id: "request_changes", label: "Request changes" }, { id: "no_action_needed", label: "End: no action needed" }, { id: "stop", label: "Stop" }];
    const START = [{ type: "step_started", stepId: FIX }, { type: "attempt_started", stepId: FIX, attempt: 1 }, { type: "attempt_ended", stepId: FIX, attempt: 1, result: "passed" }] as const;
    /** The step Fix or Review asks about a plan approval, with what the log kept of its change. */
    const approval = (shape: Shape, stepId: StepId, extra: Record<string, unknown>) =>
      toItemRecord(append(created(shape), [...START, { type: "decision_opened", decisionId: DECISION, kind: "plan_approval", stepId, choices: BOTH, detail: "The step finished.", ...extra }] as never))!;
    const labels = (record: ReturnType<typeof approval>) => record.decision!.choices.map((choice) => choice.label);

    it("a plan approval of a step that changed no files asks about the next step, and is no change approval", () => {
      const record = approval({ names: ["Plan", "Build"] }, FIX, { tree: TREE, change: { files: 0 } });
      expect(record.decision).toMatchObject({ kind: "plan_approval", question: "Build it this way?", why: "The step finished." });
      expect(record.decision!.hasDiff).toBeUndefined();
      expect(labels(record)).toEqual(["Approve and start Build", "Change the plan…", "End: no action needed", "Stop"]);
      expect(record.cardLine).toBe("Build it this way?");
      expect(parseItemRecord(record).ok).toBe(true);
    });

    it("a plan that says no change is needed asks to finish with its answer: two answers and Stop, no Approve", () => {
      const NO_CHANGE = [{ id: "no_action_needed", label: "End: no action needed" }, { id: "request_changes", label: "Request changes" }, { id: "stop", label: "Stop" }];
      const record = toItemRecord(append(created({ names: ["Plan", "Build"] }), [...START, { type: "decision_opened", decisionId: DECISION, kind: "plan_approval", stepId: FIX, choices: NO_CHANGE, proposes: "no_change", tree: TREE, change: { files: 0 } }] as never))!;
      expect(record.decision).toMatchObject({ kind: "plan_approval", question: "No change needed. Finish with this answer?", proposes: "no_change", choices: [{ id: "no_action_needed", label: "Finish, keep the answer" }, { id: "request_changes", label: "Build anyway…" }, { id: "stop", label: "Stop" }] });
      expect(record.decision!.hasDiff).toBeUndefined();
      expect(record.cardLine).toBe("No change needed. Finish with this answer?");
      expect(parseItemRecord(record).ok).toBe(true);
      // A plan question without it, and an older log, are unchanged.
      expect(approval({ names: ["Plan", "Build"] }, FIX, { tree: TREE, change: { files: 0 } }).decision).not.toHaveProperty("proposes");
    });

    it("an item that ended on a no-change answer says so, with its worktree removed", () => {
      const ended = append(created({ names: ["Plan", "Build"] }), [
        { type: "worktree_added", repoId: "orders-api" as never, branch: "tokama/0b9f3c1e", dir: ".tokama/wt/item-0b9f3c1e", baseCommit: COMMIT },
        { type: "step_started", stepId: FIX },
        { type: "decision_opened", decisionId: DECISION, kind: "plan_approval", stepId: FIX, choices: [{ id: "no_action_needed", label: "End" }, { id: "stop", label: "Stop" }], proposes: "no_change" },
        { type: "decision_resolved", decisionId: DECISION, choice: "no_action_needed" },
        { type: "item_ended", outcome: "no_action_needed", detail: "No change needed: the answer is the result." },
      ] as never);
      // The worktree is still there (files appeared in it, or its removal did not run): the record says so, and Discard can follow.
      expect(toItemRecord(ended)!.finish).toEqual({ worktreeRemoved: false });
      // An item ended by the quiet End: no action needed has no finish record at all.
      const quiet = append(created(), [{ type: "worktree_added", repoId: "orders-api" as never, branch: "tokama/0b9f3c1e", dir: ".tokama/wt/item-0b9f3c1e", baseCommit: COMMIT }, { type: "item_ended", outcome: "no_action_needed" }]);
      expect(toItemRecord(quiet)!.finish).toBeUndefined();
      const removed = toItemRecord(append(ended, [{ type: "finish_started", action: "discard" }, { type: "discarded", repoId: "orders-api" as never, readCopiesRemoved: 0 }]))!;
      expect(removed).toMatchObject({ state: "done", cardLine: "No change needed: the answer is the result.", outcome: { kind: "no_action_needed" }, finish: { worktreeRemoved: true } });
      expect(parseItemRecord(removed).ok).toBe(true);
    });

    it("a finished Ask whose unused worktree went is not called discarded, and a committed item that was discarded is", () => {
      const worktree = { type: "worktree_added", repoId: "orders-api" as never, branch: "tokama/0b9f3c1e", dir: ".tokama/wt/item-0b9f3c1e", baseCommit: COMMIT };
      const discard = [{ type: "finish_started", action: "discard" }, { type: "discarded", repoId: "orders-api" as never, readCopiesRemoved: 0 }];
      const answered = toItemRecord(append(created(), [worktree, { type: "item_ended", outcome: "done", detail: "Nothing changed: the output is the result." }, ...discard] as never))!;
      expect(answered).toMatchObject({ state: "done", cardLine: "Nothing changed: the output is the result.", finish: { worktreeRemoved: true } });
      const committed = toItemRecord(append(created(), [worktree, { type: "item_ended", outcome: "done", commits: [{ repoId: "orders-api" as never, commit: COMMIT }] }, ...discard] as never))!;
      expect(committed.cardLine).toBe("discarded");
    });

    it("a stopped or failed item says what is on disk until Discard, which it then says it did", () => {
      const ended = (outcome: "stopped" | "failed") =>
        append(created({ names: ["Plan", "Build"] }), [
          { type: "worktree_added", repoId: "orders-api" as never, branch: "tokama/0b9f3c1e", dir: ".tokama/wt/item-0b9f3c1e", baseCommit: COMMIT },
          { type: "item_ended", outcome, detail: "Stopped by you." },
        ] as never);
      const failed = ended("failed");
      expect(toItemRecord(failed)).toMatchObject({ state: "failed", onDisk: { worktree: { branch: "tokama/0b9f3c1e" }, readCopies: [] } });
      expect(toItemRecord(failed)!.finish).toBeUndefined();
      const counted = append(failed, [{ type: "worktree_kept", commits: 2, files: 3 }]);
      expect(toItemRecord(counted)!.onDisk).toEqual({ worktree: { branch: "tokama/0b9f3c1e", commits: 2, uncommittedFiles: 3 }, readCopies: [] });
      const started = append(counted, [{ type: "finish_started", action: "discard" }]);
      expect(toItemRecord(started)).toMatchObject({ finish: { running: "discard", worktreeRemoved: false }, onDisk: { worktree: {} } });
      const removed = toItemRecord(append(started, [{ type: "discarded", repoId: "orders-api" as never, readCopiesRemoved: 0 }]))!;
      // The card keeps saying why it failed; nothing is on disk; the record is valid.
      expect(removed).toMatchObject({ state: "failed", finish: { worktreeRemoved: true, readCopiesRemoved: 0 } });
      expect(removed.cardLine).not.toBe("discarded");
      expect(removed.onDisk).toBeUndefined();
      expect(parseItemRecord(removed).ok).toBe(true);
      // A done item and a running one have none.
      expect(toItemRecord(created())!.onDisk).toBeUndefined();
    });

    it("an item with no repo says its scratch folder is on disk from its end until Discard, done or not, and shows no repo", () => {
      const made = store.create({ workflow: workflow({ ask: true }), workFolder: "scratch", title: "Look", text: "Look", repoIds: [] });
      if (!made.ok) throw new Error(made.error.message);
      const running = toItemRecord(made.value)!;
      expect(running).toMatchObject({ repoIds: [], workFolder: "scratch" });
      expect(running.onDisk).toBeUndefined();
      const done = append(made.value, [{ type: "item_ended", outcome: "done", detail: "Findings delivered." }] as never);
      expect(toItemRecord(done)).toMatchObject({ state: "done", workFolder: "scratch", onDisk: { scratch: true, readCopies: [] } });
      expect(toItemRecord(done)!.finish).toBeUndefined();
      const started = append(done, [{ type: "finish_started", action: "discard" }]);
      expect(toItemRecord(started)).toMatchObject({ finish: { running: "discard", worktreeRemoved: false }, onDisk: { scratch: true } });
      const removed = toItemRecord(append(started, [{ type: "discarded", readCopiesRemoved: 0 }] as never))!;
      expect(removed).toMatchObject({ state: "done", finish: { worktreeRemoved: true } });
      expect(removed.onDisk).toBeUndefined();
      expect(parseItemRecord(removed).ok).toBe(true);
      // An item stored before the change has a worktree.
      expect(toItemRecord(created())!.workFolder).toBe("worktree");
    });

    it("a next step whose name is no command is asked as Go on to <name> this way", () => {
      expect(approval({ names: ["Plan", "Pull request"] }, FIX, { tree: TREE, change: { files: 0 } }).decision!.question).toBe("Go on to Pull request this way?");
      expect(approval({}, FIX, { tree: TREE, change: { files: 0 } }).decision!.question).toBe("Go on to Review this way?");
    });

    describe("checked: the attempt whose check commands passed on the tree the question is about", () => {
      const OTHER = "1111111111111111111111111111111111111111";
      const passedOn = (tree: string, attempt: number, checks: boolean) => [
        { type: "attempt_started", stepId: FIX, attempt },
        ...(checks ? [{ type: "check_result", stepId: FIX, attempt, command: "pnpm test", exitCode: 0, passed: true }] : []),
        { type: "attempt_ended", stepId: FIX, attempt, result: "passed", tree },
      ];
      const asked = (events: unknown[], tree: string) =>
        toItemRecord(append(created(), [{ type: "step_started", stepId: FIX }, ...events, { type: "decision_opened", decisionId: DECISION, kind: "plan_approval", stepId: FIX, choices: BOTH, tree, change: { files: 2 } }] as never))!.decision!;

      it("names the attempt that passed on this tree, also when a later attempt on the same tree ran none (request changes, nothing changed)", () => {
        expect(asked([...passedOn(TREE, 1, true), ...passedOn(TREE, 2, false)], TREE).checked).toEqual({ stepIndex: 0, attempt: 1 });
      });

      it("is absent when the checks passed on another tree, as with a change of binary files only that nothing checked", () => {
        expect(asked([...passedOn(OTHER, 1, true), ...passedOn(TREE, 2, false)], TREE).checked).toBeUndefined();
      });

      it("is absent when a failed check ran on the tree", () => {
        const failed = [{ type: "attempt_started", stepId: FIX, attempt: 1 }, { type: "check_result", stepId: FIX, attempt: 1, command: "pnpm test", exitCode: 1, passed: false }, { type: "attempt_ended", stepId: FIX, attempt: 1, result: "passed", tree: TREE }];
        expect(asked(failed, TREE).checked).toBeUndefined();
      });
    });

    it("a plan approval that changed files, with a step after it, asks to go on with the change and shows the diff", () => {
      const record = approval({}, FIX, { tree: TREE, change: { files: 3 } });
      expect(record.decision).toMatchObject({ question: "Go on to Review with this change?", hasDiff: true });
      expect(labels(record)).toEqual(["Approve and start Review", "Request changes…", "End: no action needed", "Stop"]);
    });

    it("the last step with files asks to commit when the workflow commits, else to accept and finish", () => {
      const commit = approval({}, REVIEW, { tree: TREE, change: { files: 2 } });
      expect(commit.decision).toMatchObject({ question: "Commit this change?", hasDiff: true });
      expect(labels(commit)).toEqual(["Approve and commit", "Request changes…", "End: no action needed", "Stop"]);
      const plain = approval({ finish: ["findings"] }, REVIEW, { tree: TREE, change: { files: 2 } });
      expect(plain.decision!.question).toBe("Accept this result and finish?");
      expect(labels(plain)[0]).toBe("Approve and finish");
    });

    it("the last step with no files asks to accept and finish, with no diff and nothing to commit", () => {
      const record = approval({}, REVIEW, { tree: TREE, change: { files: 0 } });
      expect(record.decision).toMatchObject({ question: "Accept this result and finish?" });
      expect(record.decision!.hasDiff).toBeUndefined();
      expect(labels(record)).toEqual(["Approve and finish", "Change the plan…", "End: no action needed", "Stop"]);
    });

    it("a failed commit says why in its question, what to do as the reason, keeps the diff, and offers Commit again", () => {
      const choices = [{ id: "commit_again", label: "Commit again" }, { id: "stop", label: "Stop" }];
      const detail = `Couldn't commit: git doesn't know who you are.\nRun git config --global user.name "Your Name" and git config --global user.email "you@example.com", then choose Commit again.`;
      const failed = toItemRecord(append(created(), [...START, { type: "step_ended", stepId: FIX, result: "passed" }, { type: "decision_opened", decisionId: DECISION, kind: "commit_failure", choices, detail, tree: TREE }] as never))!;
      expect(failed).toMatchObject({ state: "needs_you" });
      expect(failed.decision).toMatchObject({
        kind: "commit_failure",
        question: "Couldn't commit: git doesn't know who you are.",
        why: `Run git config --global user.name "Your Name" and git config --global user.email "you@example.com", then choose Commit again.`,
        hasDiff: true,
        choices,
      });
      expect(failed.decision!.question).not.toContain("run failed");
      expect(failed.decision!.stopped).toBeUndefined();
      expect(parseItemRecord(failed).ok).toBe(true);
    });

    it("a log from before the count was kept shows the diff of its tree, with the same words as a change", () => {
      const record = approval({}, FIX, { tree: TREE });
      expect(record.decision).toMatchObject({ question: "Go on to Review with this change?", hasDiff: true });
      expect(labels(record)[1]).toBe("Request changes…");
      // No tree either: no diff, and the question still names the step.
      expect(approval({}, FIX, {}).decision!.hasDiff).toBeUndefined();
    });

    it("a label that would not fit keeps the stored one", () => {
      const record = approval({ names: ["Plan", "B".repeat(60)] }, FIX, { tree: TREE, change: { files: 0 } });
      expect(labels(record)[0]).toBe("Approve");
      expect(record.decision!.question).toBe(`Go on to ${"B".repeat(60)} this way?`);
    });

    it("a failed step asks to run it again, and at its limit says how many runs it used", () => {
      const failed = toItemRecord(
        append(created(), [...START, { type: "decision_opened", decisionId: DECISION, kind: "after_failure", stepId: FIX, choices: [{ id: "retry_step", label: "Retry step" }, { id: "stop", label: "Stop" }], detail: "Step Fix failed." }]),
      )!;
      expect(failed.decision).toMatchObject({ question: "Fix failed. Run Fix again?", choices: [{ label: "Run Fix again" }, { label: "Stop" }] });
      const limit = toItemRecord(
        append(created(), [...START, { type: "decision_opened", decisionId: DECISION, kind: "after_failure", stepId: FIX, choices: [{ id: "one_more_attempt", label: "Retry once more" }, { id: "stop", label: "Stop" }], detail: "Step Fix reached its limit of 3 attempts." }]),
      )!;
      expect(limit.decision!.question).toBe("Fix used its 3 runs. Run it once more?");
      expect(limit.cardLine).toBe("Fix used its 3 runs. Run it once more?");
      const rounds = toItemRecord(
        append(created(), [...START, { type: "decision_opened", decisionId: DECISION, kind: "after_failure", stepId: FIX, choices: [{ id: "one_more_round", label: "Run one more round" }, { id: "stop", label: "Stop" }], detail: "Fix sent the work back 3 times." }]),
      )!;
      expect(rounds.decision!.question).toBe("Fix sent the work back too often. Run one more round?");
    });

    it("a run that could not start asks to run the step again", () => {
      const item = append(created(), [{ type: "step_started", stepId: FIX }, { type: "decision_opened", decisionId: DECISION, kind: "run_failure", stepId: FIX, choices: [{ id: "retry_step", label: "Retry step" }, { id: "stop", label: "Stop" }], detail: "The agent call timed out." }]);
      expect(toItemRecord(item)!.decision).toMatchObject({ question: "Fix could not run. Run Fix again?", choices: [{ label: "Run Fix again" }, { label: "Stop" }] });
    });

    it("a run failure with no step of its own (setup, Finish) names no step and keeps its button", () => {
      const item = append(created(), [{ type: "decision_opened", decisionId: DECISION, kind: "run_failure", choices: [{ id: "retry_step", label: "Check again" }, { id: "stop", label: "Stop" }], detail: "Cannot commit." }]);
      expect(toItemRecord(item)!.decision).toMatchObject({ question: "The run failed. Retry the step, or stop?", choices: [{ label: "Check again" }, { label: "Stop" }] });
    });

    it("a plan approval whose log kept neither a tree nor a count asks the general question", () => {
      expect(approval({}, FIX, {}).decision!.question).toBe("Go on with this result?");
    });

    it("the time budget asks to continue for the same time, and falls back when the workflow has none", () => {
      const open = (shape: Shape) => toItemRecord(append(created(shape), [{ type: "step_started", stepId: FIX }, { type: "decision_opened", decisionId: DECISION, kind: "budget", stepId: FIX, choices: [{ id: "continue", label: "Continue" }, { id: "stop", label: "Stop" }], detail: "The item used its time budget." }]))!;
      expect(open({ budget: 60 }).decision!.question).toBe("The item used its time budget. Continue for 60 more min?");
      expect(open({}).decision!.question).toBe("The item used its time budget. Continue?");
    });

    it("keeps the words of a tamper, a cloud summary and a change outside the worktree", () => {
      const ask = (kind: string) => toItemRecord(append(created(), [{ type: "step_started", stepId: FIX }, { type: "decision_opened", decisionId: DECISION, kind, stepId: FIX, choices: [{ id: "approve", label: "Approve" }, { id: "stop", label: "Stop" }], detail: "Why." } as never]))!.decision!.question;
      expect(ask("tamper")).toBe("Files changed after they were checked or approved. How do you want to go on?");
      expect(ask("cloud_summary")).toBe("Send this summary to the cloud agent?");
      expect(ask("outside_change")).toBe("Allow this change outside the worktree?");
    });

    it("a tamper question about objects that do not match their ids says so, not that files changed", () => {
      const item = append(created(), [{ type: "step_started", stepId: FIX }, { type: "decision_opened", decisionId: DECISION, kind: "tamper", stepId: FIX, choices: [{ id: "check_again", label: "Check again" }, { id: "stop", label: "Stop" }], detail: "Why." }]);
      expect(toItemRecord(item)!.decision).toMatchObject({ question: "The objects behind the change do not match their ids. Check again, or stop?", choices: [{ label: "Check again" }, { label: "Stop" }] });
    });

    it("a plan approval that has a tree or a count never asks \"Approve this step's result?\"", () => {
      const all = [approval({}, FIX, { tree: TREE, change: { files: 0 } }), approval({}, FIX, { tree: TREE }), approval({}, REVIEW, { tree: TREE, change: { files: 1 } })];
      for (const record of all) expect(record.decision!.question).not.toContain("Approve this step");
    });
  });

  describe("an item that reads several repos", () => {
    const PAY = "b".repeat(40);
    const readsItem = (): StoredItem => {
      const made = store.create({
        workflow: workflow(),
        title: "Why is the name cut?",
        text: "Why is the name cut?",
        repoIds: ["orders-api" as never],
        reads: [{ repoId: "payments-api" as never, baseBranch: "main", commit: PAY }],
      });
      if (!made.ok) throw new Error(made.error.message);
      return made.value;
    };

    it("lists the main repo first and the others after it, with the folder, and no commit for the main repo until its worktree exists", () => {
      expect(toItemRecord(readsItem())!.reads).toEqual([
        { repoId: "orders-api", folder: "orders-api", role: "main" },
        { repoId: "payments-api", folder: "payments-api", role: "also", branch: "main", commit: PAY },
      ]);
    });

    it("adds the branch and commit of the main repo, and counts opened files as the most any attempt opened (absent: not known)", () => {
      let item = append(readsItem(), [{ type: "worktree_added", repoId: "orders-api" as never, branch: "tokama/0000000a", dir: ".tokama/wt/0000000a/orders-api", baseCommit: COMMIT, baseBranch: "main" }]);
      item = append(item, [{ type: "step_started", stepId: FIX }, { type: "attempt_started", stepId: FIX, attempt: 1 }, { type: "attempt_ended", stepId: FIX, attempt: 1, result: "failed", opened: [{ repoId: "orders-api" as never, files: 2 }, { repoId: "payments-api" as never, files: 5 }] }]);
      item = append(item, [{ type: "attempt_started", stepId: FIX, attempt: 2 }, { type: "attempt_ended", stepId: FIX, attempt: 2, result: "failed", opened: [{ repoId: "orders-api" as never, files: 4 }, { repoId: "payments-api" as never, files: 1 }] }]);
      expect(toItemRecord(item)!.reads).toEqual([
        { repoId: "orders-api", folder: "orders-api", role: "main", branch: "main", commit: COMMIT, opened: 4 },
        { repoId: "payments-api", folder: "payments-api", role: "also", branch: "main", commit: PAY, opened: 5 },
      ]);
    });

    it("leaves an item of one repo without reads", () => {
      expect(toItemRecord(created())).not.toHaveProperty("reads");
    });
  });

  it("serves nothing for a deleted item", () => {
    expect(toItemRecord(append(created(), [{ type: "tombstone" }]))).toBeUndefined();
  });

  it("keeps step ids as names and says data may leave when the snapshot no longer reads", () => {
    const item = created();
    const record = toItemRecord({ ...item, workflow: { ...item.workflow, record: { schemaVersion: 99 } } })!;
    expect(record).toMatchObject({ privacy: "local_and_cloud", steps: [{ name: "fix", data: "repo-and-diff" }, { name: "review" }] });
  });
});

describe("toItemRecord: follow-ups on findings", () => {
  const ASK_1 = "decision_0190a000-0000-7000-8000-00000000000e" as DecisionId;
  const ASK_2 = "decision_0190a000-0000-7000-8000-00000000000f" as DecisionId;
  const said = (headline: string, evidence: Array<{ where?: string; what: string; check?: "checked" | "again" | "earlier" | "not" }>) => ({
    source: "headline" as const,
    headline,
    points: [],
    morePoints: 0,
    bodyBytes: 10,
    findings: { evidence, moreEvidence: 0 },
  });
  const LOG = { where: "error log", what: "no errors" };
  const ROUNDING = { where: "src/total.ts:12", what: "the rounding" };
  /** An Ask that delivered its findings: the item is done. */
  function delivered(options: { resumes?: true; sessionId?: string } = {}): StoredItem {
    const launch = { cliId: "codex-cli" as const, model: "gpt-5", shell: false, web: false, ...(options.resumes && { resumes: options.resumes }) };
    return append(created({ ask: true }), [
      { type: "step_started", stepId: FIX },
      { type: "attempt_started", stepId: FIX, attempt: 1 },
      { type: "process_started", stepId: FIX, attempt: 1, role: "agent", pid: 4242, bootTime: T0, launch },
      { type: "attempt_ended", stepId: FIX, attempt: 1, result: "passed", said: said("Rounding drops cents.", [ROUNDING]), ...(options.sessionId && { sessionId: options.sessionId }) },
      { type: "step_ended", stepId: FIX, result: "passed" },
      { type: "item_ended", outcome: "done" },
    ]);
  }
  /** The engineer asks: the item is reopened, the question is the note of the decision, and attempt `attempt` carries it. */
  const asks = (item: StoredItem, decisionId: DecisionId, question: string, attempt: number, sameSession: boolean): StoredItem =>
    append(item, [
      { type: "item_reopened", stepId: FIX },
      { type: "decision_opened", decisionId, kind: "findings_ready", stepId: FIX, choices: [{ id: "reply", label: "Ask a follow-up" }] },
      { type: "decision_resolved", decisionId, choice: "reply", note: question },
      { type: "attempt_started", stepId: FIX, attempt, reply: { toAttempt: 1, sameSession, followUp: true, decisionId } },
    ]);

  it("offers a follow-up on a delivered Ask, in the session of the findings only when its CLI resumes and kept one", () => {
    expect(toItemRecord(delivered())!.followUpOffer).toEqual({ session: "new" });
    expect(toItemRecord(delivered({ resumes: true }))!.followUpOffer).toEqual({ session: "new" });
    expect(toItemRecord(delivered({ sessionId: "s1" }))!.followUpOffer).toEqual({ session: "new" });
    expect(toItemRecord(delivered({ resumes: true, sessionId: "s1" }))!.followUpOffer).toEqual({ session: "same" });
  });

  it("offers none while the item runs, for a workflow that edits or commits, or when the item did not finish with findings", () => {
    const item = delivered();
    expect(toItemRecord(asks(item, ASK_1, "Q1?", 2, true))!.followUpOffer).toBeUndefined();
    const edits = append(created(), [
      { type: "step_started", stepId: FIX },
      { type: "attempt_started", stepId: FIX, attempt: 1 },
      { type: "attempt_ended", stepId: FIX, attempt: 1, result: "passed", said: said("Fixed.", [ROUNDING]) },
      { type: "step_ended", stepId: FIX, result: "passed" },
      { type: "step_started", stepId: REVIEW },
      { type: "attempt_started", stepId: REVIEW, attempt: 1 },
      { type: "attempt_ended", stepId: REVIEW, attempt: 1, result: "passed", said: said("Fine.", [ROUNDING]) },
      { type: "step_ended", stepId: REVIEW, result: "passed" },
      { type: "item_ended", outcome: "done" },
    ]);
    expect(toItemRecord(edits)!.followUpOffer).toBeUndefined();
    const stopped = append(created({ ask: true }), [{ type: "step_started", stepId: FIX }, { type: "attempt_started", stepId: FIX, attempt: 1 }, { type: "attempt_ended", stepId: FIX, attempt: 1, result: "stopped" }, { type: "item_ended", outcome: "stopped" }]);
    expect(toItemRecord(stopped)!.followUpOffer).toBeUndefined();
  });

  it("lists one entry per question: an answer with the evidence it added, a question that did not run with no answer, a stopped one too", () => {
    let item = delivered({ resumes: true, sessionId: "s1" });
    expect(toItemRecord(item)!.followUps).toBeUndefined();
    item = asks(item, ASK_1, "Anything earlier?", 2, true);
    item = append(item, [{ type: "attempt_ended", stepId: FIX, attempt: 2, result: "passed", said: said("Nothing failed before 14:05.", [ROUNDING, LOG]) }, { type: "step_ended", stepId: FIX, result: "passed" }, { type: "item_ended", outcome: "done" }]);
    item = asks(item, ASK_2, "And at night?", 3, false);
    item = append(item, [{ type: "attempt_ended", stepId: FIX, attempt: 3, result: "run_failed", failure: "engine_restart" }, { type: "step_ended", stepId: FIX, result: "passed" }, { type: "item_ended", outcome: "done" }]);
    const record = toItemRecord(item)!;
    expect(record.followUps).toEqual([
      { question: "Anything earlier?", answer: "Nothing failed before 14:05.", session: "same", newEvidence: [LOG], at: expect.any(Number) },
      { question: "And at night?", session: "new", newEvidence: [], at: expect.any(Number) },
    ]);
    expect(record.followUps![1]).not.toHaveProperty("answer");
    // The follow-ups do not replace the findings: the offer stays.
    expect(record.followUpOffer).toBeDefined();
    // The step passed on its first attempt: the follow-ups are told apart, never as its attempt number.
    expect(record.steps[0]!.detail).toBe("passed on attempt 1 · 2 follow-ups");
  });

  it("says \"1 follow-up\" for one question, and keeps the step's own attempt number", () => {
    let item = delivered();
    expect(toItemRecord(item)!.steps[0]!.detail).toBe("passed on attempt 1");
    item = asks(item, ASK_1, "Anything earlier?", 2, false);
    item = append(item, [{ type: "attempt_ended", stepId: FIX, attempt: 2, result: "passed", said: said("Nothing.", [ROUNDING]) }, { type: "step_ended", stepId: FIX, result: "passed" }, { type: "item_ended", outcome: "done" }]);
    expect(toItemRecord(item)!.steps[0]!.detail).toBe("passed on attempt 1 · 1 follow-up");
  });

  it("lists a line the follow-up ran again as new, with its new mark, and a line it kept with the same mark as not new", () => {
    let item = append(created({ ask: true }), [
      { type: "step_started", stepId: FIX },
      { type: "attempt_started", stepId: FIX, attempt: 1 },
      { type: "attempt_ended", stepId: FIX, attempt: 1, result: "passed", said: said("Found.", [{ ...ROUNDING, check: "checked" }, { ...LOG, check: "earlier" }]) },
      { type: "step_ended", stepId: FIX, result: "passed" },
      { type: "item_ended", outcome: "done" },
    ]);
    item = asks(item, ASK_1, "Is the log right?", 2, false);
    item = append(item, [
      {
        type: "attempt_ended",
        stepId: FIX,
        attempt: 2,
        result: "passed",
        said: said("Yes.", [{ ...ROUNDING, check: "checked" }, { ...LOG, check: "again" }, { where: "deploy 14:02", what: "the only change", check: "checked" }]),
      },
      { type: "step_ended", stepId: FIX, result: "passed" },
      { type: "item_ended", outcome: "done" },
    ]);
    expect(toItemRecord(item)!.followUps![0]!.newEvidence).toEqual([{ ...LOG, check: "again" }, { where: "deploy 14:02", what: "the only change", check: "checked" }]);
  });

  it("does not mix a question up with another one: the next question has its own entry", () => {
    let item = delivered();
    for (const [decisionId, question, attempt] of [[ASK_1, "Q1?", 2], [ASK_2, "Q2?", 3]] as const) {
      item = asks(item, decisionId, question, attempt, false);
      item = append(item, [{ type: "attempt_ended", stepId: FIX, attempt, result: "passed", said: said(`Answer ${attempt}.`, [ROUNDING]) }, { type: "step_ended", stepId: FIX, result: "passed" }, { type: "item_ended", outcome: "done" }]);
    }
    expect(toItemRecord(item)!.followUps!.map((f) => [f.question, f.answer])).toEqual([["Q1?", "Answer 2."], ["Q2?", "Answer 3."]]);
  });
});
