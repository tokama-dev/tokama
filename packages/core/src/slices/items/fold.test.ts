import { describe, expect, it } from "vitest";
import { err, ok, type Result } from "../../kernel/result/index.js";
import { ItemEventSchema, StoredItemSchema, type DecisionId, type ItemEvent, type ItemEventBody, type RepoId, type StoredItem } from "../../kernel/schemas/index.js";
import { applyEvent, countedAttempts, foldItem, openAttempt, openDecisions, type FoldError } from "./fold.js";
import { BUILD, created, DECISION, events, HOST, ITEM, REVIEW, T0, WORKFLOW_REF } from "./testing/events.js";

const decisionId = DECISION as DecisionId;

/** Freezes a value and everything under it, so a write to it throws (test files are strict). */
function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

/** The reference fold: one `applyEvent` per event, each on its own copy of the item. */
function stepwise(log: readonly ItemEvent[]): Result<StoredItem, FoldError> {
  let item: StoredItem | undefined;
  for (const event of log) {
    const next = applyEvent(item, event);
    if (!next.ok) return next;
    item = next.value;
  }
  return item ? ok(item) : err({ seq: 0, message: "the log is empty" });
}

/**
 * Folds with `foldItem` on events that are deep-frozen (a write into an event, or into a part the
 * result shares with one, throws) and checks the result against the reference fold.
 */
function foldChecked(bodies: readonly ItemEventBody[]): Result<StoredItem, FoldError> {
  const log = deepFreeze(events(bodies));
  const before = structuredClone(log);
  const folded = foldItem(log);
  expect(folded).toStrictEqual(stepwise(log));
  expect(log).toStrictEqual(before);
  return folded;
}

function fold(bodies: readonly ItemEventBody[]): StoredItem {
  const folded = foldChecked(bodies);
  if (!folded.ok) throw new Error(`fold failed at seq ${folded.error.seq}: ${folded.error.message}`);
  // The fold's output is always a valid stored record.
  expect(StoredItemSchema.safeParse(folded.value).success).toBe(true);
  return folded.value;
}

function foldError(bodies: readonly ItemEventBody[]): string {
  const folded = foldChecked(bodies);
  if (folded.ok) throw new Error("expected the fold to fail");
  return folded.error.message;
}

const call = (n: number, attempt = 1) => ({
  callId: `call_0190a000-0000-7000-8000-00000000000${n}` as never,
  stepId: BUILD,
  attempt,
  agentId: "builder" as never,
  cliId: "claude-code" as const,
  model: "claude-opus-5-5",
  outcome: "completed" as const,
  startedAt: T0,
  endedAt: T0 + 1_000,
  tokens: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 },
});

const startBuild: ItemEventBody[] = [created(), { type: "step_started", stepId: BUILD }, { type: "attempt_started", stepId: BUILD, attempt: 1 }];
/** Both steps of the sample workflow passed; the item has not ended. */
const passedSteps: ItemEventBody[] = [
  ...startBuild,
  { type: "attempt_ended", stepId: BUILD, attempt: 1, result: "passed" },
  { type: "step_ended", stepId: BUILD, result: "passed" },
  { type: "step_started", stepId: REVIEW },
  { type: "attempt_started", stepId: REVIEW, attempt: 1 },
  { type: "attempt_ended", stepId: REVIEW, attempt: 1, result: "passed" },
  { type: "step_ended", stepId: REVIEW, result: "passed" },
];

describe("foldItem", () => {
  it("item_created: a queued item with pending steps and the workflow snapshot", () => {
    const item = fold([created()]);
    expect(item).toMatchObject({
      schemaVersion: 1,
      id: ITEM,
      hostId: HOST,
      workflowRef: WORKFLOW_REF,
      title: "Fix the checkout timeout",
      repoIds: ["orders-api"],
      worktrees: [],
      state: "queued",
      steps: [
        { id: BUILD, state: "pending", attempts: [] },
        { id: REVIEW, state: "pending", attempts: [] },
      ],
      decisions: [],
      deleted: false,
      createdAt: T0,
      updatedAt: T0,
      lastSeq: 0,
    });
    expect(item.workflow.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(item.workflow.record).toMatchObject({ name: "Quick fix" });
  });

  it("worktree_added: records the repo-relative worktree; several repos may have one each", () => {
    const item = fold([
      created(),
      { type: "worktree_added", repoId: "orders-api" as never, branch: "tokama/0190a000", dir: ".tokama/wt/0190a000" },
      { type: "worktree_added", repoId: "billing" as never, branch: "tokama/0190a000", dir: ".tokama/wt/0190a000" },
    ]);
    expect(item.worktrees).toEqual([
      { repoId: "orders-api", branch: "tokama/0190a000", dir: ".tokama/wt/0190a000" },
      { repoId: "billing", branch: "tokama/0190a000", dir: ".tokama/wt/0190a000" },
    ]);
    expect(
      foldError([
        created(),
        { type: "worktree_added", repoId: "orders-api" as never, branch: "a", dir: "a" },
        { type: "worktree_added", repoId: "orders-api" as never, branch: "b", dir: "b" },
      ]),
    ).toMatch(/already has a worktree/);
  });

  it("step_started and attempt_started: the item runs, the step has an open attempt", () => {
    const item = fold(startBuild);
    expect(item.state).toBe("running");
    expect(item.currentStepId).toBe(BUILD);
    expect(item.steps[0]).toMatchObject({ state: "running", attempts: [{ attempt: 1, startedAt: T0 + 2000, processes: [], checks: [] }] });
    expect(openAttempt(item)?.attempt.attempt).toBe(1);
  });

  it("process_started: records pid, start time, boot time and host on the attempt", () => {
    const item = fold([...startBuild, { type: "process_started", stepId: BUILD, attempt: 1, role: "agent", pid: 4242, bootTime: T0 - 86_400_000 }]);
    expect(item.steps[0]?.attempts[0]?.processes).toEqual([{ role: "agent", pid: 4242, startedAt: T0 + 3000, bootTime: T0 - 86_400_000, hostId: HOST }]);
    const grouped = fold([...startBuild, { type: "process_started", stepId: BUILD, attempt: 1, role: "check", pid: 77, bootTime: T0, pgid: 77 }]);
    expect(grouped.steps[0]?.attempts[0]?.processes[0]).toMatchObject({ pid: 77, pgid: 77 });
  });

  it("check_result: records each check on the attempt", () => {
    const item = fold([
      ...startBuild,
      { type: "check_result", stepId: BUILD, attempt: 1, command: "pnpm test", exitCode: 1, passed: false, outputFile: "checks/build-1.log" },
      { type: "check_result", stepId: BUILD, attempt: 1, command: "pnpm lint", exitCode: 0, passed: true, durationMs: 14_000 },
    ]);
    expect(item.steps[0]?.attempts[0]?.checks).toEqual([
      { command: "pnpm test", exitCode: 1, passed: false, outputFile: "checks/build-1.log", at: T0 + 3000 },
      { command: "pnpm lint", exitCode: 0, passed: true, durationMs: 14_000, at: T0 + 4000 },
    ]);
  });

  it("check_result with setup: is the attempt's setup (the latest run), never one of its checks", () => {
    const item = fold([
      ...startBuild,
      { type: "check_result", stepId: BUILD, attempt: 1, command: "pnpm install", exitCode: 1, passed: false, outputFile: "attempts/build-1/setup.log", durationMs: 12_000, setup: true },
      { type: "check_result", stepId: BUILD, attempt: 1, command: "pnpm install", exitCode: 0, passed: true, outputFile: "attempts/build-1/setup.log", durationMs: 9000, setup: true },
      { type: "check_result", stepId: BUILD, attempt: 1, command: "pnpm test", exitCode: 0, passed: true },
    ]);
    const attempt = item.steps[0]?.attempts[0];
    expect(attempt?.setup).toEqual({ command: "pnpm install", exitCode: 0, passed: true, outputFile: "attempts/build-1/setup.log", durationMs: 9000, at: T0 + 4000 });
    expect(attempt?.checks.map((check) => check.command)).toEqual(["pnpm test"]);
    // Only a running attempt takes it.
    expect(foldError([...startBuild, { type: "attempt_ended", stepId: BUILD, attempt: 1, result: "failed" }, { type: "check_result", stepId: BUILD, attempt: 1, command: "x", exitCode: 0, passed: true, setup: true }])).toMatch(/not running/);
  });

  it("processes_stopped is appended to the running attempt: the agent without a command, a check with one", () => {
    const item = fold([
      ...startBuild,
      { type: "processes_stopped", stepId: BUILD, attempt: 1, during: "agent", count: 2, names: ["java", "node"] },
      { type: "processes_stopped", stepId: BUILD, attempt: 1, during: "check", command: "pnpm test", count: 1, names: [] },
    ]);
    expect(item.steps[0]?.attempts[0]?.stopped).toEqual([
      { during: "agent", count: 2, names: ["java", "node"], at: T0 + 3000 },
      { during: "check", command: "pnpm test", count: 1, names: [], at: T0 + 4000 },
    ]);
    expect(item.steps[0]?.attempts[0]).not.toHaveProperty("stoppedAtStart");
  });

  it("server_used names each MCP server once, in the order of its first call, on the running attempt only", () => {
    const used = (server: string) => ({ type: "server_used" as const, stepId: BUILD, attempt: 1, server });
    const item = fold([...startBuild, used("sql"), used("logs"), used("sql")]);
    expect(item.steps[0]?.attempts[0]?.servers).toEqual(["sql", "logs"]);
    expect(fold([...startBuild]).steps[0]?.attempts[0]).not.toHaveProperty("servers");
    expect(foldError([...startBuild, { type: "attempt_ended", stepId: BUILD, attempt: 1, result: "failed" }, used("sql")])).toMatch(/not running/);
  });

  it("repo_servers_skipped names each left-out repo server once on the running attempt, with the first reason, however many calls name it", () => {
    const skipped = (servers: string[], reason: "off" | "changed" = "off") => ({ type: "repo_servers_skipped" as const, stepId: BUILD, attempt: 1, servers: servers.map((name) => ({ name, reason })) });
    const item = fold([...startBuild, skipped(["sql", "logs"]), skipped(["logs", "metrics"], "changed")]);
    expect(item.steps[0]?.attempts[0]?.repoServersSkipped).toEqual([
      { name: "sql", reason: "off" },
      { name: "logs", reason: "off" },
      { name: "metrics", reason: "changed" },
    ]);
    // One event that names a server twice keeps the first.
    const twice = { ...skipped(["sql"]), servers: [{ name: "sql", reason: "unchecked" as const }, { name: "sql", reason: "off" as const }] };
    expect(fold([...startBuild, twice]).steps[0]?.attempts[0]?.repoServersSkipped).toEqual([{ name: "sql", reason: "unchecked" }]);
    expect(fold([...startBuild]).steps[0]?.attempts[0]).not.toHaveProperty("repoServersSkipped");
    expect(foldError([...startBuild, { type: "attempt_ended", stepId: BUILD, attempt: 1, result: "failed" }, skipped(["sql"])])).toMatch(/not running/);
    // The list ends at the cap.
    const many = Array.from({ length: 150 }, (_, i) => `s${i}`);
    expect(fold([...startBuild, skipped(many.slice(0, 100)), skipped(many.slice(100))]).steps[0]?.attempts[0]?.repoServersSkipped).toHaveLength(100);
  });

  it("processes_stopped: a command is given exactly for a setup or a check, and only a running attempt takes it", () => {
    const stopped = { type: "processes_stopped" as const, stepId: BUILD, attempt: 1, count: 1, names: ["node"] };
    expect(foldError([...startBuild, { ...stopped, during: "check" }])).toMatch(/command is given exactly/);
    expect(foldError([...startBuild, { ...stopped, during: "setup" }])).toMatch(/command is given exactly/);
    expect(foldError([...startBuild, { ...stopped, during: "agent", command: "pnpm test" }])).toMatch(/command is given exactly/);
    expect(foldError([...startBuild, { type: "attempt_ended", stepId: BUILD, attempt: 1, result: "failed" }, { ...stopped, during: "agent" }])).toMatch(/not running/);
    expect(foldError([created(), { ...stopped, during: "agent" }])).toMatch(/not running/);
  });

  it("processes_stopped from the setup at Start waits on the step and goes to its attempt 1", () => {
    const early = { type: "processes_stopped" as const, stepId: BUILD, attempt: 1, during: "setup" as const, command: "pnpm install", count: 1, names: ["esbuild"] };
    const before = fold([created(), early]);
    expect(before.steps[0]?.stoppedAtStart).toEqual([{ during: "setup", command: "pnpm install", count: 1, names: ["esbuild"], at: T0 + 1000 }]);
    const item = fold([created(), early, { type: "step_started", stepId: BUILD }, { type: "attempt_started", stepId: BUILD, attempt: 1 }]);
    expect(item.steps[0]?.attempts[0]?.stopped).toEqual([{ during: "setup", command: "pnpm install", count: 1, names: ["esbuild"], at: T0 + 1000 }]);
    expect(item.steps[0]).not.toHaveProperty("stoppedAtStart");
    // Only the setup of the first attempt can come early.
    expect(foldError([created(), { ...early, attempt: 2 }])).toMatch(/not running/);
    expect(foldError([created(), { ...early, during: "check" }])).toMatch(/not running/);
  });

  it("the schema refuses more than 5 names, an empty or long name, and no process counted", () => {
    const base = { schemaVersion: 1, itemId: ITEM, seq: 1, hostId: HOST, at: T0, type: "processes_stopped", stepId: BUILD, attempt: 1, during: "agent", count: 1, names: ["java"] };
    expect(ItemEventSchema.safeParse(base).success).toBe(true);
    expect(ItemEventSchema.safeParse({ ...base, names: ["a", "b", "c", "d", "e", "f"] }).success).toBe(false);
    expect(ItemEventSchema.safeParse({ ...base, names: [""] }).success).toBe(false);
    expect(ItemEventSchema.safeParse({ ...base, names: ["x".repeat(33)] }).success).toBe(false);
    expect(ItemEventSchema.safeParse({ ...base, count: 0 }).success).toBe(false);
  });

  it("a check after a failed setup ends that setup's standing: it was removed before the rerun", () => {
    const item = fold([
      ...startBuild,
      { type: "check_result", stepId: BUILD, attempt: 1, command: "pnpm install", exitCode: 1, passed: false, setup: true },
      { type: "check_result", stepId: BUILD, attempt: 1, command: "pnpm test", exitCode: 0, passed: true },
    ]);
    expect(item.steps[0]?.attempts[0]?.setup).toBeUndefined();
    // A setup that passed stays.
    const kept = fold([
      ...startBuild,
      { type: "check_result", stepId: BUILD, attempt: 1, command: "pnpm install", exitCode: 0, passed: true, setup: true },
      { type: "check_result", stepId: BUILD, attempt: 1, command: "pnpm test", exitCode: 0, passed: true },
    ]);
    expect(kept.steps[0]?.attempts[0]?.setup?.passed).toBe(true);
  });

  it("decision_opened with setupFailed: the decision keeps how the setup ended", () => {
    const setupFailed = { when: "checks", command: "pnpm install", ended: "failed", exitCode: 1, durationMs: 12_000, lastLine: "ERR_PNPM_OUTDATED_LOCKFILE", checksNotRun: 3 } as const;
    const item = fold([...startBuild, { type: "decision_opened", decisionId, kind: "run_failure", stepId: BUILD, choices: [{ id: "rerun_setup", label: "Run setup and checks again" }, { id: "stop", label: "Stop" }], setupFailed }]);
    expect(item.decisions[0]?.setupFailed).toEqual(setupFailed);
    expect(item.steps[0]?.state).toBe("needs_you");
  });

  it("attempt_ended: outputCut lands on the attempt's record, and only when it was given", () => {
    const item = fold([
      ...startBuild,
      { type: "attempt_ended", stepId: BUILD, attempt: 1, result: "failed", outputCut: true },
      { type: "attempt_started", stepId: BUILD, attempt: 2 },
      { type: "attempt_ended", stepId: BUILD, attempt: 2, result: "failed" },
    ]);
    expect(item.steps[0]?.attempts.map((a) => a.outputCut)).toEqual([true, undefined]);
  });

  it("attempt_ended: passedEnv lands on the attempt's record, and only when it was given", () => {
    const item = fold([
      ...startBuild,
      { type: "attempt_ended", stepId: BUILD, attempt: 1, result: "failed", passedEnv: ["KUBECONFIG"] },
      { type: "attempt_started", stepId: BUILD, attempt: 2 },
      { type: "attempt_ended", stepId: BUILD, attempt: 2, result: "failed" },
    ]);
    expect(item.steps[0]?.attempts.map((a) => a.passedEnv)).toEqual([["KUBECONFIG"], undefined]);
  });

  it("decision_opened: a question after the attempt ended is counted in what the attempt ran; a run failure, a running attempt and an uncounted attempt are not", () => {
    const ran = { commands: 2, files: 1, questions: 0, errors: 0 };
    const ask = (id: string, kind: "plan_approval" | "run_failure"): ItemEventBody => ({ type: "decision_opened", decisionId: id as DecisionId, kind, stepId: BUILD, choices: [{ id: "stop", label: "Stop" }] });
    const asked = fold([...startBuild, { type: "attempt_ended", stepId: BUILD, attempt: 1, result: "passed", ran }, ask(DECISION, "plan_approval")]);
    expect(asked.steps[0]?.attempts[0]?.ran).toEqual({ ...ran, questions: 1 });
    const failure = fold([...startBuild, { type: "attempt_ended", stepId: BUILD, attempt: 1, result: "passed", ran }, ask(DECISION, "run_failure")]);
    expect(failure.steps[0]?.attempts[0]?.ran).toEqual(ran);
    // Still running: its own lines count the question when it ends.
    const running = fold([...startBuild, ask(DECISION, "plan_approval")]);
    expect(running.steps[0]?.attempts[0]).not.toHaveProperty("ran");
    // Ended with no count (a restart ended it): nothing is made up.
    const uncounted = fold([...startBuild, { type: "attempt_ended", stepId: BUILD, attempt: 1, result: "run_failed", failure: "engine_restart" }, ask(DECISION, "plan_approval")]);
    expect(uncounted.steps[0]?.attempts[0]).not.toHaveProperty("ran");
  });

  it("attempt_ended: discarded lands on the attempt's record, and only when it was given", () => {
    const item = fold([
      ...startBuild,
      { type: "attempt_ended", stepId: BUILD, attempt: 1, result: "passed", discarded: 2 },
      { type: "attempt_started", stepId: BUILD, attempt: 2 },
      { type: "attempt_ended", stepId: BUILD, attempt: 2, result: "passed" },
    ]);
    expect(item.steps[0]?.attempts.map((a) => a.discarded)).toEqual([2, undefined]);
    expect(item.steps[0]?.attempts[1]).not.toHaveProperty("discarded");
  });

  it("attempt_ended: readRefs lands on the attempt's record, and only when it was given", () => {
    const readRefs = [{ repoId: "payments-api" as RepoId, changes: ["branch side was created"] }];
    const item = fold([
      ...startBuild,
      { type: "attempt_ended", stepId: BUILD, attempt: 1, result: "passed", readRefs },
      { type: "attempt_started", stepId: BUILD, attempt: 2 },
      { type: "attempt_ended", stepId: BUILD, attempt: 2, result: "passed" },
    ]);
    expect(item.steps[0]?.attempts.map((a) => a.readRefs)).toEqual([readRefs, undefined]);
    expect(item.steps[0]?.attempts[1]).not.toHaveProperty("readRefs");
  });

  it("attempt_ended: discarded is a positive whole number, in the event and in the stored attempt", () => {
    const ended = { schemaVersion: 1, itemId: ITEM, seq: 1, hostId: HOST, at: T0, type: "attempt_ended", stepId: BUILD, attempt: 1, result: "passed" };
    const parse = (extra: Record<string, unknown>) => ItemEventSchema.safeParse({ ...ended, ...extra }).success;
    expect(parse({ discarded: 1 })).toBe(true);
    expect(parse({ discarded: 40 })).toBe(true);
    for (const bad of [0, -1, 1.5, "2", null]) expect(parse({ discarded: bad }), String(bad)).toBe(false);
    expect(parse({})).toBe(true);
  });

  it("attempt_ended: closes the attempt; run failures do not count, work failures do", () => {
    const item = fold([
      ...startBuild,
      { type: "attempt_ended", stepId: BUILD, attempt: 1, result: "run_failed", failure: "rate_limit" },
      { type: "attempt_started", stepId: BUILD, attempt: 2 },
      { type: "attempt_ended", stepId: BUILD, attempt: 2, result: "failed" },
      { type: "attempt_started", stepId: BUILD, attempt: 3 },
    ]);
    const build = item.steps[0];
    expect(build?.attempts.map((a) => [a.attempt, a.result, a.failure])).toEqual([
      [1, "run_failed", "rate_limit"],
      [2, "failed", undefined],
      [3, undefined, undefined],
    ]);
    expect(countedAttempts(build ?? { id: BUILD, state: "pending", attempts: [] })).toBe(2);
    expect(foldError([...startBuild, { type: "attempt_ended", stepId: BUILD, attempt: 1, result: "run_failed" }])).toMatch(/failure is given/);
    expect(foldError([...startBuild, { type: "attempt_ended", stepId: BUILD, attempt: 1, result: "failed", failure: "crash" }])).toMatch(/failure is given/);
  });

  it("attempt_ended: keeps what a crash was; an attempt without it has none, and it comes only with a crash", () => {
    const item = fold([
      ...startBuild,
      { type: "attempt_ended", stepId: BUILD, attempt: 1, result: "run_failed", failure: "crash", problem: "sandbox_refused" },
      { type: "attempt_started", stepId: BUILD, attempt: 2 },
      { type: "attempt_ended", stepId: BUILD, attempt: 2, result: "run_failed", failure: "crash" },
    ]);
    expect(item.steps[0]?.attempts.map((a) => a.problem)).toEqual(["sandbox_refused", undefined]);
    expect(foldError([...startBuild, { type: "attempt_ended", stepId: BUILD, attempt: 1, result: "run_failed", failure: "quota", problem: "cli_missing" }])).toMatch(/problem is given only/);
    expect(foldError([...startBuild, { type: "attempt_ended", stepId: BUILD, attempt: 1, result: "failed", problem: "cli_missing" }])).toMatch(/problem is given only/);
  });

  it("attempt_ended: keeps whether the transcript was saved and its size; an attempt that ended without them has neither", () => {
    const item = fold([
      ...startBuild,
      { type: "attempt_ended", stepId: BUILD, attempt: 1, result: "failed", transcriptSaved: true, transcriptBytes: 2048 },
      { type: "attempt_started", stepId: BUILD, attempt: 2 },
      { type: "attempt_ended", stepId: BUILD, attempt: 2, result: "run_failed", failure: "crash", transcriptSaved: false },
      { type: "attempt_started", stepId: BUILD, attempt: 3 },
      { type: "attempt_ended", stepId: BUILD, attempt: 3, result: "failed" },
    ]);
    expect(item.steps[0]?.attempts.map((a) => [a.transcriptSaved, a.transcriptBytes])).toEqual([
      [true, 2048],
      [false, undefined],
      [undefined, undefined],
    ]);
  });

  it("attempt_ended: keeps what the agent said; an old log without it folds with none", () => {
    const said = { source: "headline" as const, headline: "Fixed the null check.", points: ["Not run on Windows."], morePoints: 0, bodyBytes: 120 };
    const item = fold([
      ...startBuild,
      { type: "attempt_ended", stepId: BUILD, attempt: 1, result: "passed", said },
      { type: "attempt_started", stepId: BUILD, attempt: 2 },
      { type: "attempt_ended", stepId: BUILD, attempt: 2, result: "failed" },
    ]);
    expect(item.steps[0]?.attempts.map((a) => a.said)).toEqual([said, undefined]);
  });

  it("attempt_ended: carries the plan summary of what the agent said whole", () => {
    const plan = { choices: [{ open: "Port", picked: "8080" }], moreChoices: 0, reach: [{ kind: "deps" as const, none: true as const }], risks: ["Slow."], moreRisks: 0 };
    const said = { source: "headline" as const, headline: "A plan.", points: [], morePoints: 0, bodyBytes: 120, plan };
    const item = fold([...startBuild, { type: "attempt_ended", stepId: BUILD, attempt: 1, result: "passed", said }]);
    expect(item.steps[0]?.attempts[0]?.said?.plan).toEqual(plan);
  });

  it("attempt_ended: carries the review and findings records of what the agent said whole", () => {
    const review = { mustFix: [{ where: "a.ts:3", what: "leak" }], moreMustFix: 1 };
    const findings = { evidence: [{ what: "it streams" }], moreEvidence: 0, next: "Ship it." };
    const said = { source: "headline" as const, headline: "H.", points: [], morePoints: 0, bodyBytes: 12, review, findings };
    const item = fold([...startBuild, { type: "attempt_ended", stepId: BUILD, attempt: 1, result: "passed", said }]);
    expect(item.steps[0]?.attempts[0]?.said).toMatchObject({ review, findings });
  });

  it("attempt_ended and item_ended: the checked tree on a passed attempt, the commits on a done item", () => {
    const tree = "a".repeat(40);
    const commit = "b".repeat(40);
    const item = fold([
      created(),
      { type: "worktree_added", repoId: "orders-api" as never, branch: "tokama/0190a000", dir: ".tokama/wt/0190a000", baseCommit: "c".repeat(40) },
      { type: "step_started", stepId: BUILD },
      { type: "attempt_started", stepId: BUILD, attempt: 1 },
      { type: "attempt_ended", stepId: BUILD, attempt: 1, result: "passed", tree },
      { type: "step_ended", stepId: BUILD, result: "passed" },
      { type: "item_ended", outcome: "done", commits: [{ repoId: "orders-api" as never, commit }] },
    ]);
    expect(item.worktrees[0]?.baseCommit).toBe("c".repeat(40));
    expect(item.steps[0]?.attempts[0]?.tree).toBe(tree);
    expect(item.outcome?.commits).toEqual([{ repoId: "orders-api", commit }]);
    expect(foldError([...startBuild, { type: "attempt_ended", stepId: BUILD, attempt: 1, result: "failed", tree }])).toMatch(/only on a passed attempt/);
    const asked = fold([
      created(),
      { type: "worktree_added", repoId: "orders-api" as never, branch: "tokama/0190a000", dir: ".tokama/wt/0190a000" },
      { type: "baseline_recorded", repoId: "orders-api" as never, protectedDigest: "d".repeat(64) },
      { type: "decision_opened", decisionId, kind: "tamper", choices: [{ id: "use_recorded_tree", label: "Review the checked tree" }], tree },
    ]);
    expect(asked.worktrees[0]?.protectedDigest).toBe("d".repeat(64));
    const added = { type: "worktree_added", repoId: "orders-api" as never, branch: "tokama/0190a000", dir: ".tokama/wt/0190a000" } as const;
    const baseline = { type: "baseline_recorded", repoId: "orders-api" as never, protectedDigest: "d".repeat(64) } as const;
    expect(asked.setupWrote).toBeUndefined();
    const wrote = { files: ["package-lock.json"], git: [{ what: "setting core.hookspath", after: ".husky/_" }] };
    expect(fold([created(), added, { ...baseline, setup: wrote }]).setupWrote).toEqual(wrote);
    expect(foldError([created(), baseline])).toMatch(/no worktree for orders-api/);
    expect(foldError([created(), added, baseline, { ...baseline, protectedDigest: "e".repeat(64) }])).toMatch(/already has a baseline/);
    expect(asked.decisions[0]).toMatchObject({ tree });
    expect(foldError([created(), { type: "item_ended", outcome: "stopped", commits: [{ repoId: "orders-api" as never, commit }] }])).toMatch(/only when the item is done/);
  });

  it("step_ended: sets the step's result and leaves no current step; back to a step continues its attempt numbers", () => {
    const item = fold([
      ...startBuild,
      { type: "attempt_ended", stepId: BUILD, attempt: 1, result: "passed" },
      { type: "step_ended", stepId: BUILD, result: "passed" },
      { type: "step_started", stepId: REVIEW },
      { type: "attempt_started", stepId: REVIEW, attempt: 1 },
      { type: "attempt_ended", stepId: REVIEW, attempt: 1, result: "failed" },
      { type: "step_ended", stepId: REVIEW, result: "failed" },
      // back: build
      { type: "step_started", stepId: BUILD },
      { type: "attempt_started", stepId: BUILD, attempt: 2 },
    ]);
    expect(item.currentStepId).toBe(BUILD);
    expect(item.steps.map((s) => [s.id, s.state, s.attempts.length])).toEqual([
      [BUILD, "running", 2],
      [REVIEW, "failed", 1],
    ]);
    const between = fold([...startBuild, { type: "attempt_ended", stepId: BUILD, attempt: 1, result: "passed" }, { type: "step_ended", stepId: BUILD, result: "passed" }]);
    expect(between.currentStepId).toBeUndefined();
    expect(between.state).toBe("running");
  });

  it("rounds: plan, build, review asks for changes, build, review: each step entered again starts a new round", () => {
    const PLAN = "plan" as typeof BUILD;
    const planned: ItemEventBody[] = [
      { ...created(), steps: [{ id: PLAN }, { id: BUILD }, { id: REVIEW }] } as ItemEventBody,
      { type: "step_started", stepId: PLAN },
      { type: "attempt_started", stepId: PLAN, attempt: 1 },
      { type: "attempt_ended", stepId: PLAN, attempt: 1, result: "passed" },
      { type: "step_ended", stepId: PLAN, result: "passed" },
    ];
    const pass = (stepId: typeof BUILD, attempt: number): ItemEventBody[] => [
      { type: "step_started", stepId },
      { type: "attempt_started", stepId, attempt },
      { type: "attempt_ended", stepId, attempt, result: "passed" },
      { type: "step_ended", stepId, result: "passed" },
    ];
    const changes: ItemEventBody[] = [
      { type: "step_started", stepId: REVIEW },
      { type: "attempt_started", stepId: REVIEW, attempt: 1 },
      { type: "attempt_ended", stepId: REVIEW, attempt: 1, result: "failed", detail: "The reviewer asked for changes." },
      { type: "step_ended", stepId: REVIEW, result: "failed" },
    ];
    const item = fold([...planned, ...pass(BUILD, 1), ...changes, ...pass(BUILD, 2), { type: "step_started", stepId: REVIEW }]);
    const [plan, build, review] = item.steps;
    // The review after the fix has its full budget again; its first round is kept.
    expect(review).toMatchObject({ state: "running", roundStart: 1, sentBack: 1 });
    expect(countedAttempts(review!)).toBe(0);
    expect(build).toMatchObject({ state: "passed", roundStart: 1 });
    expect(build).not.toHaveProperty("sentBack");
    expect(countedAttempts(build!)).toBe(1);
    // A step entered once has no round fields.
    expect(plan).toEqual({ id: PLAN, state: "passed", attempts: [expect.anything()] });
  });

  it("decision_opened: keeps the tree and the count of changed files of a step you approve, also when it is 0", () => {
    const tree = "a".repeat(40);
    const open = (change?: { files: number }) =>
      fold([...startBuild, { type: "decision_opened", decisionId, kind: "plan_approval", stepId: BUILD, choices: [{ id: "approve", label: "Approve" }], tree, ...(change && { change }) }]);
    expect(open({ files: 0 }).decisions[0]).toMatchObject({ tree, change: { files: 0 } });
    expect(open({ files: 3 }).decisions[0]?.change).toEqual({ files: 3 });
    // A log from before the count was kept has none.
    expect(open().decisions[0]?.change).toBeUndefined();
  });

  it("decision_opened and decision_resolved: needs you while open, with kind and askedAt", () => {
    const asked: ItemEventBody[] = [
      ...startBuild,
      { type: "attempt_ended", stepId: BUILD, attempt: 1, result: "run_failed", failure: "quota" },
      {
        type: "decision_opened",
        decisionId,
        kind: "run_failure",
        stepId: BUILD,
        choices: [
          { id: "retry_step", label: "Retry step" },
          { id: "stop", label: "Stop" },
        ],
      },
    ];
    const waiting = fold(asked);
    expect(waiting.state).toBe("needs_you");
    expect(waiting.steps[0]?.state).toBe("needs_you");
    expect(openDecisions(waiting)).toEqual([{ id: decisionId, kind: "run_failure", stepId: BUILD, askedAt: T0 + 4000, choices: expect.any(Array) }]);

    const resolved = fold([...asked, { type: "decision_resolved", decisionId, choice: "retry_step" }]);
    expect(resolved.state).toBe("running");
    expect(resolved.steps[0]?.state).toBe("running");
    expect(resolved.decisions[0]?.resolved).toEqual({ choice: "retry_step", at: T0 + 5000 });
    expect(openDecisions(resolved)).toEqual([]);

    expect(foldError([...asked, { type: "decision_resolved", decisionId, choice: "approve" }])).toMatch(/not a choice/);
    expect(
      foldError([...asked, { type: "decision_resolved", decisionId, choice: "stop" }, { type: "decision_resolved", decisionId, choice: "stop" }]),
    ).toMatch(/already resolved/);
    expect(foldError([...asked, asked.at(-1) as ItemEventBody])).toMatch(/exists/);
  });

  it("item_ended: each outcome maps to a final state, including ended with no action needed", () => {
    for (const [outcome, state] of [
      ["done", "done"],
      ["no_action_needed", "done"],
      ["failed", "failed"],
      ["stopped", "stopped"],
    ] as const) {
      const item = fold([created(), { type: "step_started", stepId: BUILD }, { type: "item_ended", outcome }]);
      expect(item.state).toBe(state);
      expect(item.outcome).toEqual({ kind: outcome, at: T0 + 2000 });
      expect(item.currentStepId).toBeUndefined();
      expect(item.steps[0]?.state).toBe("stopped");
    }
    expect(foldError([created(), { type: "item_ended", outcome: "done" }, { type: "step_started", stepId: BUILD }])).toMatch(/has ended/);
    expect(foldError([...startBuild, { type: "item_ended", outcome: "stopped" }])).toMatch(/attempt is still running/);
  });

  it("item_reopened: a done item runs its last step again; no other item can be reopened", () => {
    const delivered: ItemEventBody[] = [...passedSteps, { type: "item_ended", outcome: "done" }];
    const reopened = fold([...delivered, { type: "item_reopened", stepId: REVIEW }]);
    expect(reopened).toMatchObject({ state: "running", currentStepId: REVIEW });
    expect(reopened.outcome).toBeUndefined();
    expect(reopened.steps.at(-1)?.state).toBe("running");
    expect(fold([...delivered, { type: "item_reopened", stepId: REVIEW }, { type: "attempt_started", stepId: REVIEW, attempt: 2 }]).steps.at(-1)?.attempts).toHaveLength(2);

    expect(foldError([...startBuild, { type: "item_reopened", stepId: BUILD }])).toMatch(/only a done item/);
    expect(foldError([...passedSteps, { type: "item_ended", outcome: "stopped" }, { type: "item_reopened", stepId: REVIEW }])).toMatch(/only a done item/);
    expect(foldError([...delivered, { type: "item_reopened", stepId: BUILD }])).toMatch(/not the last step/);
    // What a commit or a merge recorded stays: such an item is never reopened.
    const commit = "a".repeat(40);
    expect(foldError([...passedSteps, { type: "item_ended", outcome: "done", commits: [{ repoId: "orders-api" as never, commit }] }, { type: "item_reopened", stepId: REVIEW }])).toMatch(/cannot be reopened/);
    expect(foldError([...delivered, { type: "item_reopened", stepId: "deploy" as never }])).toMatch(/no step deploy/);
  });

  it("an ended item has no open decisions", () => {
    const item = fold([
      created(),
      { type: "decision_opened", decisionId, kind: "plan_approval", choices: [{ id: "approve", label: "Approve" }] },
      { type: "item_ended", outcome: "stopped" },
    ]);
    expect(openDecisions(item)).toEqual([]);
  });

  it("usage_recorded: adds the call to the item without changing its state or board time, even after the item ended", () => {
    const running = fold([...startBuild, { type: "usage_recorded", usage: call(1) }]);
    expect(running.calls).toEqual([call(1)]);
    expect(running.state).toBe("running");
    expect(running.updatedAt).toBe(fold(startBuild).updatedAt);

    const ended = fold([
      ...startBuild,
      { type: "attempt_ended", stepId: BUILD, attempt: 1, result: "stopped" },
      { type: "item_ended", outcome: "stopped" },
      { type: "usage_recorded", usage: call(2) },
    ]);
    expect(ended).toMatchObject({ state: "stopped", calls: [call(2)] });
  });

  it("usage_recorded: refuses an unknown step, an attempt that never started and a call recorded twice", () => {
    expect(foldError([...startBuild, { type: "usage_recorded", usage: { ...call(1), stepId: "deploy" as never } }])).toMatch(/no step deploy/);
    expect(foldError([...startBuild, { type: "usage_recorded", usage: call(1, 2) }])).toMatch(/never started/);
    expect(foldError([...startBuild, { type: "usage_recorded", usage: call(1) }, { type: "usage_recorded", usage: call(1) }])).toMatch(/already recorded/);
  });

  it("tombstone: marks the item deleted and nothing may follow", () => {
    const item = fold([created(), { type: "item_ended", outcome: "done" }, { type: "tombstone", reason: "cleanup" }]);
    expect(item.deleted).toBe(true);
    expect(item.state).toBe("done");
    expect(foldError([created(), { type: "tombstone" }, { type: "step_started", stepId: BUILD }])).toMatch(/tombstone/);
    expect(foldError([...startBuild, { type: "tombstone" }])).toMatch(/attempt is still running/);
  });

  it("refuses logs whose order or numbering is broken", () => {
    expect(foldError([])).toMatch(/empty/);
    expect(foldError([{ type: "step_started", stepId: BUILD }])).toMatch(/start with item_created/);
    expect(foldError([created(), created()])).toMatch(/only be the first/);
    expect(foldError([created(), { type: "step_started", stepId: "deploy" as never }])).toMatch(/no step deploy/);
    expect(foldError([created(), { type: "attempt_started", stepId: BUILD, attempt: 1 }])).toMatch(/not running/);
    expect(foldError([created(), { type: "step_started", stepId: BUILD }, { type: "attempt_started", stepId: BUILD, attempt: 2 }])).toMatch(/expected attempt 1/);
    expect(foldError([...startBuild, { type: "attempt_started", stepId: BUILD, attempt: 2 }])).toMatch(/still running/);
    expect(foldError([...startBuild, { type: "step_started", stepId: REVIEW }])).toMatch(/still running/);
    // Another step while the item is still in one (no step_ended in between).
    expect(foldError([created(), { type: "step_started", stepId: BUILD }, { type: "step_started", stepId: REVIEW }])).toMatch(/still in step build/);
    // A step that waits on a decision cannot be started again before the answer.
    expect(
      foldError([
        created(),
        { type: "step_started", stepId: BUILD },
        { type: "decision_opened", decisionId, kind: "after_failure", stepId: BUILD, choices: [{ id: "retry_step", label: "Retry step" }] },
        { type: "step_started", stepId: BUILD },
      ]),
    ).toMatch(/waits on a decision/);
    expect(foldError([...startBuild, { type: "step_ended", stepId: BUILD, result: "passed" }])).toMatch(/still running/);
    expect(foldError([created(), { type: "step_started", stepId: BUILD }, { type: "step_ended", stepId: REVIEW, result: "passed" }])).toMatch(/not the current step/);
    expect(foldError([...startBuild, { type: "process_started", stepId: BUILD, attempt: 2, role: "agent", pid: 5, bootTime: 0 }])).toMatch(/not running/);
    expect(foldError([...startBuild, { type: "check_result", stepId: REVIEW, attempt: 1, command: "x", exitCode: 0, passed: true }])).toMatch(/not running/);

    const gap = events([created(), { type: "step_started", stepId: BUILD }]);
    const skipped = gap.map((event, index) => (index === 1 ? { ...event, seq: 2 } : event));
    expect(foldItem(skipped)).toEqual({ ok: false, error: { seq: 2, message: "expected seq 1, got 2" } });
    const foreign = gap.map((event, index) => (index === 1 ? { ...event, itemId: "item_0190a000-0000-7000-8000-00000000000b" as never } : event));
    expect(foldItem(foreign).ok).toBe(false);
  });

  it("is pure: folding the same events twice gives equal records, and inputs are not changed", () => {
    const log = events(startBuild);
    const copy = structuredClone(log);
    const first = foldItem(log);
    expect(foldItem(log)).toEqual(first);
    expect(log).toEqual(copy);
  });
});

describe("finish events", () => {
  const COMMIT = "a".repeat(40);
  const worktree: ItemEventBody = { type: "worktree_added", repoId: "orders-api" as never, branch: "tokama/0000000a", dir: ".tokama/wt/0000000a", baseCommit: "b".repeat(40), pushUrl: "https://github.com/acme/orders-api.git" };
  const done: ItemEventBody[] = [created(), worktree, { type: "item_ended", outcome: "done", commits: [{ repoId: "orders-api" as never, commit: COMMIT }] }];
  const start = (action: "merge" | "pull_request" | "discard"): ItemEventBody => ({ type: "finish_started", action });

  it("follow a done item: the running action, its result, and the next action clears the last failure", () => {
    expect(fold(done).worktrees[0]?.pushUrl).toBe("https://github.com/acme/orders-api.git");
    expect(fold([...done, start("merge")]).finish).toEqual({ running: "merge", worktreeRemoved: false });
    const failed = fold([...done, start("merge"), { type: "finish_failed", action: "merge", detail: "dirty" }]);
    expect(failed.finish).toMatchObject({ worktreeRemoved: false, failed: { action: "merge", detail: "dirty" } });
    expect(failed.finish?.running).toBeUndefined();
    expect(failed.state).toBe("done");
    const opened = fold([...done, start("merge"), { type: "finish_failed", action: "merge", detail: "dirty" }, start("pull_request"), { type: "pr_opened", repoId: "orders-api" as never, url: "https://github.com/acme/orders-api/pull/7" }]);
    expect(opened.finish).toMatchObject({ pullRequest: { url: "https://github.com/acme/orders-api/pull/7", state: "open" }, worktreeRemoved: false });
    expect(opened.finish?.failed).toBeUndefined();
    // The code host's later word on the pull request is kept, also after Discard, and changes nothing else.
    const closed = fold([...done, start("pull_request"), { type: "pr_opened", repoId: "orders-api" as never, url: "https://github.com/acme/orders-api/pull/7" }, { type: "pr_state_changed", state: "closed" }]);
    expect(closed.finish?.pullRequest?.state).toBe("closed");
    expect(closed.state).toBe("done");
    const reopened = fold([...done, start("pull_request"), { type: "pr_opened", repoId: "orders-api" as never, url: "https://github.com/acme/orders-api/pull/7" }, { type: "pr_state_changed", state: "closed" }, { type: "pr_state_changed", state: "open" }]);
    expect(reopened.finish?.pullRequest?.state).toBe("open");
    expect(foldError([...done, { type: "pr_state_changed", state: "merged" }])).toMatch(/no pull request/);
    const pushedOnly = fold([...done, start("pull_request"), { type: "branch_pushed", repoId: "orders-api" as never }, { type: "finish_failed", action: "pull_request", detail: "gh said no" }]);
    expect(pushedOnly.finish).toMatchObject({ pushed: { at: expect.any(Number) }, failed: { action: "pull_request" } });
    expect(pushedOnly.finish?.pullRequest).toBeUndefined();
    const merged = fold([...done, start("merge"), { type: "merged", repoId: "orders-api" as never, baseBranch: "main", commit: COMMIT, worktreeRemoved: false, detail: "kept" }]);
    expect(merged.finish).toMatchObject({ merged: { baseBranch: "main", commit: COMMIT }, worktreeRemoved: false, detail: "kept" });
    expect(fold([...done, start("merge"), { type: "merged", repoId: "orders-api" as never, baseBranch: "main", commit: COMMIT, worktreeRemoved: false }, start("discard"), { type: "discarded", repoId: "orders-api" as never, readCopiesRemoved: 0 }]).finish?.worktreeRemoved).toBe(true);
  });

  it("a discard may follow an item that ended with no action needed; nothing else of Finish may", () => {
    const answered: ItemEventBody[] = [created(), worktree, { type: "item_ended", outcome: "no_action_needed" }];
    const removed = fold([...answered, start("discard"), { type: "discarded", repoId: "orders-api" as never, readCopiesRemoved: 0 }]);
    expect(removed).toMatchObject({ state: "done", outcome: { kind: "no_action_needed" }, finish: { worktreeRemoved: true } });
    expect(fold([...answered, start("discard"), { type: "finish_failed", action: "discard", detail: "busy" }]).finish).toMatchObject({ worktreeRemoved: false, failed: { action: "discard" } });
    // No commit, no merge or pull request.
    expect(foldError([...answered, start("merge")])).toMatch(/only once the item is done/);
    expect(foldError([...answered, start("pull_request")])).toMatch(/only once the item is done/);
    expect(foldError([...answered, start("discard"), { type: "git_changes_accepted", repoId: "orders-api" as never, protectedDigest: "1".repeat(64) }])).toMatch(/only once the item is done/);
  });

  it("a stopped or failed item can be discarded, and nothing else of Finish may follow it", () => {
    for (const outcome of ["stopped", "failed"] as const) {
      const ended: ItemEventBody[] = [created(), worktree, { type: "item_ended", outcome }];
      expect(fold([...ended, start("discard"), { type: "discarded", repoId: "orders-api" as never, readCopiesRemoved: 0 }])).toMatchObject({ outcome: { kind: outcome }, finish: { worktreeRemoved: true, readCopiesRemoved: 0 } });
      expect(fold([...ended, start("discard"), { type: "finish_failed", action: "discard", detail: "busy" }]).finish).toMatchObject({ worktreeRemoved: false, failed: { action: "discard" } });
      expect(foldError([...ended, start("merge")])).toMatch(/only once the item is done/);
      expect(foldError([...ended, start("pull_request")])).toMatch(/only once the item is done/);
    }
  });

  it("read_copy_kept replaces the entry of a repo; Discard clears the copies it removed and keeps the ones it named", () => {
    const [first, second, added] = readingLog();
    const ended: ItemEventBody[] = [first!, second!, added!, { type: "item_ended", outcome: "stopped" }];
    const payments = "payments-api" as never;
    const kept = fold([...ended, { type: "read_copy_kept", repoId: payments, reason: "unreadable" }, { type: "read_copy_kept", repoId: payments, reason: "changed", files: 2 }]);
    expect(kept.keptReads).toEqual([{ repoId: "payments-api", reason: "changed", files: 2 }]);
    const keptAll: ItemEventBody[] = [...ended, { type: "read_copy_kept", repoId: payments, reason: "changed", files: 2 }, { type: "worktree_kept", commits: 1, files: 3 }];
    expect(fold(keptAll).keptWorktree).toEqual({ commits: 1, files: 3 });
    const discarded = fold([...keptAll, start("discard"), { type: "discarded", repoId: "orders-api" as never, readCopiesRemoved: 1 }]);
    expect(discarded.keptReads).toBeUndefined();
    expect(discarded.keptWorktree).toBeUndefined();
    expect(discarded.finish).toMatchObject({ worktreeRemoved: true, readCopiesRemoved: 1 });
    const left = fold([...keptAll, start("discard"), { type: "discarded", repoId: "orders-api" as never, readCopiesRemoved: 0, readCopiesLeft: [payments] }]);
    expect(left.keptReads).toEqual([{ repoId: "payments-api", reason: "changed", files: 2 }]);
    expect(left.finish?.readCopiesLeft).toEqual(["payments-api"]);
  });

  it("read_copy_removed drops the repo from the kept copies and from the ones Discard left; a second Discard adds to the count", () => {
    const [first, second, added] = readingLog();
    const payments = "payments-api" as never;
    const ended: ItemEventBody[] = [first!, second!, added!, { type: "item_ended", outcome: "stopped" }, { type: "read_copy_kept", repoId: payments, reason: "changed", files: 2 }];
    const left: ItemEventBody[] = [...ended, start("discard"), { type: "discarded", repoId: "orders-api" as never, readCopiesRemoved: 1, readCopiesLeft: [payments] }];
    const gone = fold([...left, { type: "read_copy_removed", repoId: payments }]);
    expect(gone.keptReads).toBeUndefined();
    expect(gone.finish?.readCopiesLeft).toBeUndefined();
    expect(gone.finish).toMatchObject({ worktreeRemoved: true, readCopiesRemoved: 1 });
    // Before any Discard, a kept copy that was removed is not kept any more.
    expect(fold([...ended, { type: "read_copy_removed", repoId: payments }]).keptReads).toBeUndefined();
    // Discard runs again while a copy is left, and its count adds to the first one's.
    const again = fold([...left, start("discard"), { type: "discarded", repoId: "orders-api" as never, readCopiesRemoved: 1 }]);
    expect(again.finish).toMatchObject({ worktreeRemoved: true, readCopiesRemoved: 2 });
    expect(again.finish?.readCopiesLeft).toBeUndefined();
    expect(foldError([...left, { type: "read_copy_removed", repoId: "inventory-service" as never }])).toMatch(/does not read inventory-service/);
    expect(foldError([first!, second!, added!, { type: "read_copy_removed", repoId: payments }])).toMatch(/only once the item has ended/);
    // With no copy left, a third Discard is refused as before.
    expect(foldError([...left, { type: "read_copy_removed", repoId: payments }, start("discard")])).toMatch(/worktree is gone/);
  });

  it("read_copy_kept and worktree_kept follow the end of an item, not before, and not for a repo it does not read", () => {
    const [first, second, added] = readingLog();
    expect(foldError([first!, second!, added!, { type: "read_copy_kept", repoId: "payments-api" as never, reason: "changed" }])).toMatch(/only once the item has ended/);
    expect(foldError([first!, second!, { type: "item_ended", outcome: "stopped" }, { type: "read_copy_kept", repoId: "inventory-service" as never, reason: "changed" }])).toMatch(/does not read inventory-service/);
    expect(foldError([created(), { type: "item_ended", outcome: "failed" }, { type: "worktree_kept", commits: 0, files: 0 }])).toMatch(/no worktree/);
    expect(foldError([created(), worktree, { type: "item_ended", outcome: "failed" }, start("discard"), { type: "worktree_kept", commits: 0, files: 0 }])).toMatch(/being removed or is gone/);
    expect(foldError([first!, second!, { type: "item_ended", outcome: "stopped" }, start("discard"), { type: "discarded", repoId: "orders-api" as never, readCopiesRemoved: 0 }, { type: "read_copy_kept", repoId: "payments-api" as never, reason: "changed" }])).toMatch(/discarded already/);
  });

  it("a decision keeps what it proposes; an older log has none", () => {
    const asked: ItemEventBody = { type: "decision_opened", decisionId: "decision_0190a000-0000-7000-8000-000000000001" as never, kind: "plan_approval", stepId: BUILD, choices: [{ id: "no_action_needed", label: "End" }, { id: "stop", label: "Stop" }], proposes: "no_change" };
    expect(fold([created(), { type: "step_started", stepId: BUILD }, asked]).decisions[0]?.proposes).toBe("no_change");
    expect(fold([created(), { type: "step_started", stepId: BUILD }, { ...asked, proposes: undefined } as ItemEventBody]).decisions[0]).not.toHaveProperty("proposes");
  });

  it("a follow-up attempt about findings is not counted toward the attempt limit", () => {
    const item = fold([
      ...startBuild,
      { type: "attempt_ended", stepId: BUILD, attempt: 1, result: "passed" },
      { type: "attempt_started", stepId: BUILD, attempt: 2, reply: { toAttempt: 1, sameSession: true, followUp: true } },
      { type: "attempt_ended", stepId: BUILD, attempt: 2, result: "passed" },
      { type: "attempt_started", stepId: BUILD, attempt: 3 },
    ]);
    expect(item.steps[0]?.attempts[1]?.reply).toEqual({ toAttempt: 1, sameSession: true, followUp: true });
    expect(countedAttempts(item.steps[0]!)).toBe(2);
  });

  it("a question: an attempt ends as asked with its question, keeps the session and the reply link, and is not counted", () => {
    const asks = { questions: [{ title: "Which parser?", type: "pick" as const, options: ["lib", "tools"], picks: [] }], moreQuestions: 0 };
    const said = { source: "headline" as const, headline: "Need an answer.", points: [], morePoints: 0, bodyBytes: 10, asks };
    const question: ItemEventBody = { type: "decision_opened", decisionId: DECISION as never, kind: "agent_question", stepId: BUILD, choices: [{ id: "reply", label: "Send" }, { id: "stop", label: "End" }], asks: { ...asks, session: "same", round: 1 } };
    const start: ItemEventBody[] = [created(), { type: "step_started", stepId: BUILD }, { type: "attempt_started", stepId: BUILD, attempt: 1 }];
    const asked = fold([...start, { type: "attempt_ended", stepId: BUILD, attempt: 1, result: "asked", said, sessionId: "sess-1" }, question]);
    expect(asked.steps[0]?.attempts[0]).toMatchObject({ result: "asked", sessionId: "sess-1", said: { asks } });
    expect(asked.decisions[0]).toMatchObject({ kind: "agent_question", asks: { session: "same", round: 1 } });
    expect(countedAttempts(asked.steps[0]!)).toBe(0);
    // The reply attempt says which attempt it answers and whether it runs in the same session.
    const replied = fold([...start, { type: "attempt_ended", stepId: BUILD, attempt: 1, result: "asked", said }, question, { type: "decision_resolved", decisionId: DECISION as never, choice: "reply", note: "lib" }, { type: "attempt_started", stepId: BUILD, attempt: 2, reply: { toAttempt: 1, sameSession: false } }]);
    expect(replied.steps[0]?.attempts[1]?.reply).toEqual({ toAttempt: 1, sameSession: false });
    // A question and its result go together.
    expect(foldError([...start, { type: "attempt_ended", stepId: BUILD, attempt: 1, result: "asked" }])).toMatch(/an attempt that ended as asked carries its questions/);
    // Questions on a plan or a change the engineer approves ride on a passed attempt.
    expect(fold([...start, { type: "attempt_ended", stepId: BUILD, attempt: 1, result: "passed", said }]).steps[0]?.attempts[0]?.said?.asks).toEqual(asks);
  });

  it("git_changes_accepted: after a refusal for changed git config or hooks, sets the new baseline and clears the refusal", () => {
    const D1 = "1".repeat(64);
    const D2 = "2".repeat(64);
    const withBaseline: ItemEventBody[] = [created(), worktree, { type: "baseline_recorded", repoId: "orders-api" as never, protectedDigest: D1 }, done[2]!];
    const refused: ItemEventBody[] = [...withBaseline, start("merge"), { type: "finish_failed", action: "merge", reason: "steering_changed", detail: "changed", changes: [{ what: "setting core.autocrlf", after: "input" }], gitDigest: D2 }];
    expect(fold(refused).finish?.failed).toMatchObject({ reason: "steering_changed", changes: [{ what: "setting core.autocrlf" }], gitDigest: D2 });
    const accepted = fold([...refused, { type: "git_changes_accepted", repoId: "orders-api" as never, protectedDigest: D2 }]);
    expect(accepted.worktrees[0]?.protectedDigest).toBe(D2);
    expect(accepted.finish?.failed).toBeUndefined();
    expect(foldError([...withBaseline, { type: "git_changes_accepted", repoId: "orders-api" as never, protectedDigest: D2 }])).toMatch(/no Finish action was refused/);
    expect(foldError([...refused, start("merge"), { type: "git_changes_accepted", repoId: "orders-api" as never, protectedDigest: D2 }])).toMatch(/still running/);
  });

  it("refuse what does not fit: an item not done, a second start, a result without its start, anything after the worktree is gone", () => {
    expect(foldError([created(), worktree, start("discard")])).toMatch(/only once the item is done/);
    expect(foldError([created(), { type: "item_ended", outcome: "done" }, start("discard")])).toMatch(/no worktree/);
    expect(foldError([created(), worktree, { type: "item_ended", outcome: "done" }, start("merge")])).toMatch(/no commit/);
    expect(foldError([...done, start("merge"), start("discard")])).toMatch(/merge is still running/);
    expect(foldError([...done, { type: "discarded", repoId: "orders-api" as never, readCopiesRemoved: 0 }])).toMatch(/without a running discard/);
    expect(foldError([...done, start("merge"), { type: "finish_failed", action: "discard", detail: "x" }])).toMatch(/without a running discard/);
    expect(foldError([...done, start("discard"), { type: "discarded", repoId: "orders-api" as never, readCopiesRemoved: 0 }, start("discard")])).toMatch(/worktree is gone/);
    expect(foldError([...done, start("pull_request"), { type: "pr_opened", repoId: "orders-api" as never, url: "https://github.com/acme/orders-api/pull/7" }, start("merge")])).toMatch(/pull request/);
    expect(foldError([...done, { type: "branch_pushed", repoId: "orders-api" as never }])).toMatch(/without a running pull_request/);
    expect(foldError([...done, start("merge"), { type: "branch_pushed", repoId: "orders-api" as never }])).toMatch(/without a running pull_request/);
    expect(foldError([...done, start("discard"), { type: "tombstone" }])).toMatch(/still running/);
    expect(foldError([...done, { type: "step_started", stepId: BUILD }])).toMatch(/has ended/);
  });
});

describe("Commit by itself", () => {
  it("is kept from item_created on the item, and absent when it was not asked for", () => {
    expect(fold([{ ...created(), commitByItself: true } as ItemEventBody]).commitByItself).toBe(true);
    expect(fold([created()])).not.toHaveProperty("commitByItself");
  });
});

const READ_COMMIT = "b".repeat(40);
/** An item that reads payments-api besides its own repo: created with the read, its copy made, one attempt that opened files. */
function readingLog(): ItemEventBody[] {
  const repoId = "orders-api" as never;
  return [
    { ...created(), reads: [{ repoId: "payments-api" as never, baseBranch: "main", commit: READ_COMMIT }] } as ItemEventBody,
    { type: "worktree_added", repoId, branch: "tokama/0000000a", dir: ".tokama/wt/0000000a/orders-api", baseBranch: "main" },
    { type: "read_copy_added", repoId: "payments-api" as never, dir: ".tokama/wt/0000000a/payments-api" },
    { type: "step_started", stepId: BUILD },
    { type: "attempt_started", stepId: BUILD, attempt: 1 },
    { type: "attempt_ended", stepId: BUILD, attempt: 1, result: "passed", opened: [{ repoId, files: 2 }, { repoId: "payments-api" as never, files: 3 }] },
  ];
}

describe("an item that reads several repos", () => {
  it("keeps the repos it reads, the copies made, the base branch and what each attempt opened", () => {
    const item = fold(readingLog());
    expect(item.reads).toEqual([{ repoId: "payments-api", baseBranch: "main", commit: READ_COMMIT }]);
    expect(item.readCopies).toEqual([{ repoId: "payments-api", dir: ".tokama/wt/0000000a/payments-api" }]);
    expect(item.worktrees[0]?.baseBranch).toBe("main");
    expect(item.steps[0]?.attempts[0]?.opened).toEqual([{ repoId: "orders-api", files: 2 }, { repoId: "payments-api", files: 3 }]);
  });

  it("leaves an item of one repo without any of it", () => {
    const item = fold([created()]);
    expect(item).not.toHaveProperty("reads");
    expect(item).not.toHaveProperty("readCopies");
  });

  it("refuses a copy of a repo the item does not read, and a second copy of one", () => {
    const [first, second] = readingLog();
    const copy = { type: "read_copy_added", repoId: "inventory-service" as never, dir: ".tokama/wt/0000000a/inventory-service" } as ItemEventBody;
    expect(foldError([first!, second!, copy])).toMatch(/does not read inventory-service/);
    const [, , added] = readingLog();
    expect(foldError([first!, second!, added!, added!])).toMatch(/already has a copy/);
    expect(foldError([created(), added!])).toMatch(/does not read payments-api/);
  });
});

describe("folding a whole log on one working copy", () => {
  it("is exercised by every event type of the schema", () => {
    const COMMIT = "a".repeat(40);
    const repoId = "orders-api" as never;
    const call1 = call(1);
    const ran: ItemEventBody[] = [
      created(),
      { type: "worktree_added", repoId, branch: "tokama/0000000a", dir: ".tokama/wt/0000000a" },
      { type: "baseline_recorded", repoId, protectedDigest: "1".repeat(64) },
      { type: "step_started", stepId: BUILD },
      { type: "attempt_started", stepId: BUILD, attempt: 1 },
      { type: "process_started", stepId: BUILD, attempt: 1, role: "agent", pid: 4242, bootTime: T0 },
      { type: "check_result", stepId: BUILD, attempt: 1, command: "pnpm test", exitCode: 0, passed: true },
      { type: "processes_stopped", stepId: BUILD, attempt: 1, during: "agent", count: 1, names: ["node"] },
      { type: "server_used", stepId: BUILD, attempt: 1, server: "sql" },
      { type: "connections_given", stepId: BUILD, attempt: 1, connections: [{ connectionId: "sql" as never, sentTo: "Anthropic" }] },
      { type: "connection_calls", stepId: BUILD, attempt: 1, calls: [{ connectionId: "sql" as never, calls: 3 }] },
      { type: "repo_servers_skipped", stepId: BUILD, attempt: 1, servers: [{ name: "metrics", reason: "off" }] },
      { type: "decision_opened", decisionId, kind: "run_failure", stepId: BUILD, choices: [{ id: "stop", label: "Stop" }] },
      { type: "decision_resolved", decisionId, choice: "stop" },
      { type: "attempt_ended", stepId: BUILD, attempt: 1, result: "passed" },
      { type: "usage_recorded", usage: call1 },
      { type: "step_ended", stepId: BUILD, result: "passed" },
      { type: "item_ended", outcome: "done", commits: [{ repoId, commit: COMMIT }] },
    ];
    const refused: ItemEventBody[] = [...ran, { type: "finish_started", action: "merge" }, { type: "finish_failed", action: "merge", reason: "steering_changed", detail: "changed", gitDigest: "2".repeat(64) }, { type: "git_changes_accepted", repoId, protectedDigest: "2".repeat(64) }];
    const opened: ItemEventBody[] = [...refused, { type: "finish_started", action: "pull_request" }, { type: "branch_pushed", repoId }, { type: "pr_opened", repoId, url: "https://github.com/acme/orders-api/pull/7" }, { type: "pr_state_changed", state: "merged" }, { type: "finish_started", action: "discard" }, { type: "discarded", repoId, readCopiesRemoved: 0 }, { type: "tombstone" }];
    const merged: ItemEventBody[] = [...ran, { type: "finish_started", action: "merge" }, { type: "merged", repoId, baseBranch: "main", commit: COMMIT, worktreeRemoved: false }];
    fold(opened);
    fold(merged);
    const reading = readingLog();
    fold(reading);
    const keptLog: ItemEventBody[] = [...reading, { type: "item_ended", outcome: "stopped" }, { type: "read_copy_kept", repoId: "payments-api" as never, reason: "changed", files: 1 }, { type: "worktree_kept", commits: 0, files: 0 }, { type: "read_copy_removed", repoId: "payments-api" as never }];
    fold(keptLog);
    const reopened: ItemEventBody[] = [...passedSteps, { type: "item_ended", outcome: "done" }, { type: "item_reopened", stepId: REVIEW }];
    fold(reopened);
    const used = new Set([...opened, ...merged, ...keptLog, ...reopened].map((body) => body.type));
    const all = ItemEventSchema.options.map((option) => option.shape.type.value);
    expect(all.filter((type) => !used.has(type))).toEqual([]);
  });

  it("hands out an item that a later event does not change: that event works on a copy", () => {
    const item = deepFreeze(fold([...startBuild, { type: "check_result", stepId: BUILD, attempt: 1, command: "pnpm test", exitCode: 0, passed: true }]));
    const before = structuredClone(item);
    const next = applyEvent(item, events([...startBuild, { type: "check_result", stepId: BUILD, attempt: 1, command: "pnpm test", exitCode: 0, passed: true }, { type: "attempt_ended", stepId: BUILD, attempt: 1, result: "passed" }]).at(-1)!);
    expect(next.ok).toBe(true);
    expect(item).toStrictEqual(before);
    if (next.ok) expect(next.value.steps[0]?.attempts[0]?.result).toBe("passed");
  });
});
