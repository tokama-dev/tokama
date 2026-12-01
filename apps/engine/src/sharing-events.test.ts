// The fields of `agent_call` and `item_outcome` events, from synthetic facts: one case for every
// reason an agent call or an item can end for, and what never reaches a field.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Agent,
  type AgentCallFact,
  AgentCallFieldsSchema,
  type AgentCallReason,
  builtinWorkflowVersion,
  HostIdSchema,
  type ItemEndReason,
  ItemOutcomeFieldsSchema,
  ItemStore,
  type ItemEventBody,
  type ItemId,
  loadBuiltins,
  manualClock,
  newId,
  parseWorkflowRecord,
  type StoredItem,
  type WorkflowRecord,
} from "@tokama/core";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { agentCallFields, type EventContext, itemOutcomeFields, knownWorkflows } from "./sharing-events.js";

const HOST = HostIdSchema.parse("host_0190a000-0000-7000-8000-000000000001");
const TOKENS = { input: 1200, output: 340, cacheRead: 5000, cacheWrite: 800 };
const GUARD = { stop: null, turns: 14, turnsAfterLastChange: 0, msAfterLastChange: 0, lastChangeAt: null, wastedMs: 0, loop: false } as const;

let known: Awaited<ReturnType<typeof knownWorkflows>>;
let quickChange: WorkflowRecord;
let planAndBuild: WorkflowRecord;
beforeAll(async () => {
  known = await knownWorkflows();
  const loads = await loadBuiltins(new Map(["builder", "architect", "reviewer"].map((id) => [id, { cloud: true }])));
  const find = (id: string) => {
    const load = loads.find((candidate) => candidate.ok && candidate.workflow.id === id);
    if (load === undefined || !load.ok) throw new Error(`no built-in ${id}`);
    return load.workflow;
  };
  quickChange = find("quick-change");
  planAndBuild = find("plan-and-build");
});

const context = (overrides: Partial<EventContext> = {}): EventContext => ({
  itemCode: () => "0123456789abcdef",
  workflowCode: () => "fedcba9876543210",
  known,
  cliVersion: (cliId) => (cliId === "claude-code" ? "2.1.331" : null),
  ...overrides,
});

const agent = (overrides: Partial<Agent> = {}): Agent => ({
  id: "builder" as Agent["id"],
  name: "Builder",
  cliId: "claude-code",
  model: "claude-sonnet-5-5",
  limits: { edit: true, shell: true, web: false },
  role: "You build.",
  owner: { kind: "builtin" },
  ...overrides,
});

type Call = AgentCallFact["call"];
const callOf = (over: { end?: Partial<Extract<Call["end"], { outcome: string }>>; stop?: Call["guard"]["stop"]; firstEventAt?: number | null; startedAt?: number; endedAt?: number } = {}): Call => ({
  end: { type: "end", outcome: "completed", usage: TOKENS, ...over.end },
  guard: { ...GUARD, stop: over.stop ?? null },
  startedAt: over.startedAt ?? 10_000,
  endedAt: over.endedAt ?? 104_000,
  firstEventAt: over.firstEventAt === undefined ? 12_100 : over.firstEventAt,
  toolCalls: 31,
});

const fact = (over: Partial<AgentCallFact> = {}): AgentCallFact => ({
  itemId: "item_0190a000-0000-7000-8000-000000000001" as ItemId,
  workflow: quickChange,
  stepId: quickChange.steps[0]!.id,
  attempt: 1,
  agent: agent(),
  call: callOf(),
  ...over,
});

const reasonOf = (over: Partial<AgentCallFact>): AgentCallReason | undefined => agentCallFields(fact(over), context())?.reason;

describe("knownWorkflows", () => {
  it("lists the workflows that ship with Tokama with an 8-hex version and their steps in order", () => {
    expect(known.map((workflow) => workflow.id).sort()).toEqual(["ask", "investigate-incident", "plan-and-build", "quick-change", "review-only"]);
    for (const workflow of known) expect(workflow.version).toMatch(/^[0-9a-f]{8}$/);
    // The version an item records at start is the one the list names.
    for (const workflow of known) expect(builtinWorkflowVersion(workflow.id)).toBe(workflow.version);
    expect(known.find((workflow) => workflow.id === "plan-and-build")?.steps.map((step) => step.agentId)).toEqual(["architect", "builder", "reviewer"]);
  });
});

describe("agentCallFields: why a call ended", () => {
  const cases: readonly [AgentCallReason, string, Partial<AgentCallFact>][] = [
    ["ok", "finished", {}],
    ["silent", "stopped", { call: callOf({ end: { outcome: "aborted" }, stop: "silent" }) }],
    ["tool_silent", "stopped", { call: callOf({ end: { outcome: "aborted" }, stop: "tool_silent" }) }],
    ["timeout", "stopped", { call: callOf({ end: { outcome: "aborted" }, stop: "timeout" }) }],
    ["timeout", "stopped", { call: callOf({ end: { outcome: "failed", errorKind: "timeout" } }) }],
    ["turn_cap", "stopped", { call: callOf({ end: { outcome: "aborted" }, stop: "turn_cap" }) }],
    ["loop_guard", "stopped", { call: callOf({ end: { outcome: "aborted" }, stop: "repeat_limit" }) }],
    ["loop_guard", "stopped", { call: callOf({ end: { outcome: "aborted" }, stop: "idle" }) }],
    ["quota", "failed", { call: callOf({ end: { outcome: "failed", errorKind: "quota" } }) }],
    ["rate_limit", "failed", { call: callOf({ end: { outcome: "failed", errorKind: "rate_limit" } }) }],
    ["auth", "failed", { call: callOf({ end: { outcome: "failed", errorKind: "auth" } }) }],
    ["crash", "failed", { call: callOf({ end: { outcome: "failed", errorKind: "crash" } }) }],
    ["other", "failed", { call: callOf({ end: { outcome: "failed" } }) }],
    ["sandbox_refused", "failed", { call: callOf({ end: { outcome: "failed", errorKind: "crash", problem: "sandbox_refused" } }) }],
    ["cli_missing", "failed", { call: callOf({ end: { outcome: "failed", errorKind: "crash", problem: "cli_missing" } }) }],
    ["output_unreadable", "failed", { call: callOf({ end: { outcome: "failed", errorKind: "crash", problem: "output_unreadable" } }) }],
    ["user_stopped", "stopped", { call: callOf({ end: { outcome: "aborted" } }), abortedBy: "user" }],
    ["engine_restart", "stopped", { call: callOf({ end: { outcome: "aborted" } }), abortedBy: "engine_restart" }],
    // Aborted with no guard and nobody to blame: the run loop calls this a crash too.
    ["crash", "failed", { call: callOf({ end: { outcome: "aborted" } }) }],
  ];
  it.each(cases)("%s (%s)", (reason, result, over) => {
    const fields = agentCallFields(fact(over), context());
    expect(fields).toMatchObject({ reason, result });
    // Every field fits the schema, so the store keeps the entry.
    expect(AgentCallFieldsSchema.safeParse(fields).success).toBe(true);
  });

  it("a guard stop stands over a failed end, and a call that completed keeps its ok", () => {
    expect(reasonOf({ call: callOf({ end: { outcome: "failed", errorKind: "crash" }, stop: "silent" }) })).toBe("silent");
    expect(reasonOf({ call: callOf({ end: { outcome: "completed" } }) })).toBe("ok");
  });

  it("leaves a call out whose step the item's workflow does not have", () => {
    expect(agentCallFields(fact({ stepId: "no-such-step" as AgentCallFact["stepId"] }), context())).toBeUndefined();
  });
});

describe("agentCallFields: what a field holds", () => {
  it("names a built-in workflow, its step and its agent, and the tool by version", () => {
    const fields = agentCallFields(fact(), context());
    expect(fields).toEqual({
      item: "0123456789abcdef",
      itemKind: "task",
      workflow: { kind: "builtin", id: "quick-change", version: known.find((workflow) => workflow.id === "quick-change")!.version },
      step: { id: "change", index: 1, of: 1, role: "builder" },
      attempt: 1,
      cli: { id: "claude-code", version: "2.1.331" },
      model: "claude-sonnet-5-5",
      runsOn: "cloud",
      dataRule: "repo-and-diff",
      sandbox: "off",
      result: "finished",
      reason: "ok",
      exitCode: null,
      durationMs: 94_000,
      firstOutputMs: 2100,
      turns: 14,
      toolCalls: 31,
      tokens: TOKENS,
    });
  });

  it("names the version the item started with, not the shipped one; an item with none gets the shipped version", () => {
    expect(agentCallFields(fact({ workflowVersion: "0badc0de" }), context())?.workflow).toEqual({ kind: "builtin", id: "quick-change", version: "0badc0de" });
    expect(agentCallFields(fact(), context())?.workflow).toEqual({ kind: "builtin", id: "quick-change", version: known.find((workflow) => workflow.id === "quick-change")!.version });
  });

  it("counts the step from 1 in a workflow of several steps", () => {
    const build = planAndBuild.steps[1]!;
    expect(agentCallFields(fact({ workflow: planAndBuild, stepId: build.id }), context())?.step).toEqual({ id: build.id, index: 2, of: planAndBuild.steps.length, role: "builder" });
  });

  it("reports no first output for an agent that sent nothing, and clamps what a schema bounds", () => {
    const fields = agentCallFields(fact({ call: callOf({ firstEventAt: null, startedAt: 5_000, endedAt: 4_000 }), attempt: 99 }), context());
    expect(fields).toMatchObject({ firstOutputMs: null, durationMs: 0, attempt: 50 });
  });

  it("sends a workflow of the user's own as a code, with the built-in it was copied from, and its steps without ids", () => {
    const copy = parseWorkflowRecord({
      ...quickChange,
      ref: "orders-api/northwind-refunds",
      id: "northwind-refunds",
      name: "Northwind refunds",
      source: { kind: "repo", repoId: "orders-api", file: ".tokama/workflows/northwind-refunds.yaml" },
    });
    if (!copy.ok) throw new Error(JSON.stringify(copy.error));
    const asked: string[] = [];
    const fields = agentCallFields(fact({ workflow: copy.value }), context({ workflowCode: (ref) => (asked.push(ref), "fedcba9876543210") }));
    expect(fields).toMatchObject({ workflow: { kind: "custom", code: "fedcba9876543210", basedOn: "quick-change" }, step: { id: null, role: "builder" } });
    expect(asked).toEqual(["orders-api/northwind-refunds"]);
    expect(JSON.stringify(fields)).not.toMatch(/northwind|refunds/i);
  });

  it("sends the role of an agent the user wrote as custom, and a workflow that matches no built-in with no basedOn", () => {
    const own = parseWorkflowRecord({
      ...quickChange,
      ref: "orders-api/secret-flow",
      id: "secret-flow",
      source: { kind: "repo", repoId: "orders-api", file: ".tokama/workflows/secret-flow.yaml" },
      steps: quickChange.steps.map((step) => ({ ...step, id: "contoso-quarterly", agentId: "contoso-agent" })),
    });
    if (!own.ok) throw new Error(JSON.stringify(own.error));
    const fields = agentCallFields(fact({ workflow: own.value, stepId: "contoso-quarterly" as AgentCallFact["stepId"], agent: agent({ id: "contoso-agent" as Agent["id"], name: "Contoso agent" }) }), context());
    expect(fields).toMatchObject({ workflow: { kind: "custom", basedOn: null }, step: { id: null, role: "custom" } });
    expect(JSON.stringify(fields)).not.toMatch(/contoso/i);
  });

  it("a built-in workflow that is not on the shipped list is a code and sends no step id", () => {
    const fields = agentCallFields(fact({ workflow: { ...quickChange, id: "invented" as WorkflowRecord["id"] } }), context());
    expect(fields).toMatchObject({ workflow: { kind: "custom" }, step: { id: null } });
  });

  it("sends a Codex call as a cloud call with a public model label, and a model the user named as custom", () => {
    expect(agentCallFields(fact({ agent: agent({ cliId: "codex-cli", model: "gpt-5-codex" }) }), context())).toMatchObject({ cli: { id: "codex-cli", version: null }, model: "gpt-5-codex", runsOn: "cloud", sandbox: "on" });
    expect(agentCallFields(fact({ agent: agent({ cliId: "codex-cli", model: "gpt-4o-northwind-prod" }) }), context())?.model).toBe("custom");
    expect(agentCallFields(fact({ agent: agent({ model: "orders-model" }) }), context())?.model).toBe("custom");
  });

  it("maps a Codex call's outcomes through the same reasons", () => {
    const codex = agent({ cliId: "codex-cli", model: "gpt-5-codex" });
    expect(reasonOf({ agent: codex, call: callOf({ end: { outcome: "failed", errorKind: "auth" } }) })).toBe("auth");
    expect(reasonOf({ agent: codex, call: callOf({ end: { outcome: "failed", errorKind: "crash" } }) })).toBe("crash");
    expect(reasonOf({ agent: codex, call: callOf({ end: { outcome: "aborted" }, stop: "silent" }) })).toBe("silent");
  });
});

describe("itemOutcomeFields", () => {
  let dir: string;
  let store: ItemStore;
  const clock = manualClock(1_800_000_000_000);
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tk-outcome-"));
    store = ItemStore.open({ home: dir, hostId: HOST, clock }).store;
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const usage = (stepId: string, attempt: number) => ({ callId: newId("call", clock.now()), stepId, attempt, agentId: "builder", cliId: "claude-code", model: "claude-sonnet-5-5", outcome: "completed", startedAt: clock.now(), endedAt: clock.now() + 1, tokens: TOKENS });
  const decisionId = () => newId("decision", clock.now());

  /** An item of `workflow` with the events of its history, a second apart. */
  function history(workflow: WorkflowRecord, ...steps: ((id: ItemId) => ItemEventBody)[]): StoredItem {
    const created = store.create({ workflow, title: "A task", text: "Fix the thing", repoIds: ["orders-api" as never] });
    if (!created.ok) throw new Error(created.error.message);
    let item = created.value;
    for (const step of steps) {
      clock.advance(1000);
      const appended = store.append(item.id, [step(item.id)]);
      if (!appended.ok) throw new Error(appended.error.message);
      item = appended.value;
    }
    return item;
  }

  const fix = (workflow: WorkflowRecord) => workflow.steps[0]!.id;
  const started = (id: string): ((item: ItemId) => ItemEventBody)[] => [() => ({ type: "step_started", stepId: id as never }), () => ({ type: "attempt_started", stepId: id as never, attempt: 1 })];
  const ended = (outcome: "done" | "failed" | "stopped" | "no_action_needed"): ((item: ItemId) => ItemEventBody) => () => ({ type: "item_ended", outcome });

  it("is a done item with its calls, checks, tokens and time", () => {
    const step = fix(quickChange);
    const item = history(
      quickChange,
      ...started(step),
      () => ({ type: "usage_recorded", usage: usage(step, 1) as never }),
      () => ({ type: "check_result", stepId: step as never, attempt: 1, command: "pnpm test", exitCode: 1, passed: false }),
      () => ({ type: "check_result", stepId: step as never, attempt: 1, command: "pnpm lint", exitCode: 0, passed: true }),
      () => ({ type: "attempt_ended", stepId: step as never, attempt: 1, result: "passed" }),
      () => ({ type: "step_ended", stepId: step as never, result: "passed" }),
      ended("done"),
    );
    const fields = itemOutcomeFields(item, context());
    expect(fields).toEqual({
      item: "0123456789abcdef",
      itemKind: "task",
      workflow: { kind: "builtin", id: "quick-change", version: known.find((workflow) => workflow.id === "quick-change")!.version },
      outcome: "done",
      reason: null,
      endedAt: { id: "change", index: 1, of: 1 },
      agentCalls: 1,
      attempts: 1,
      durationMs: 8000,
      waitedOnUserMs: 0,
      checks: { run: 2, failed: 1 },
      repos: 1,
      tokens: TOKENS,
    });
    expect(ItemOutcomeFieldsSchema.safeParse(fields).success).toBe(true);
  });

  it("counts the time a question waited, also one still open when the item ended", () => {
    const step = fix(quickChange);
    const first = decisionId();
    const second = decisionId();
    const choices = [{ id: "retry_step", label: "Retry step" }, { id: "stop", label: "Stop" }];
    const item = history(
      quickChange,
      ...started(step),
      () => ({ type: "attempt_ended", stepId: step as never, attempt: 1, result: "run_failed", failure: "quota" }),
      () => ({ type: "decision_opened", decisionId: first as never, kind: "run_failure", stepId: step as never, choices }),
      () => ({ type: "decision_resolved", decisionId: first as never, choice: "retry_step" }),
      () => ({ type: "attempt_started", stepId: step as never, attempt: 2 }),
      () => ({ type: "attempt_ended", stepId: step as never, attempt: 2, result: "run_failed", failure: "quota" }),
      () => ({ type: "decision_opened", decisionId: second as never, kind: "run_failure", stepId: step as never, choices }),
      ended("stopped"),
    );
    // One second for the first question; the second was open for none, the item ended a second after it.
    expect(itemOutcomeFields(item, context())).toMatchObject({ outcome: "stopped", reason: "quota", attempts: 2, waitedOnUserMs: 2000 });
  });

  it("counts the time two questions waited at once only once", () => {
    const step = fix(quickChange);
    const first = decisionId();
    const second = decisionId();
    const choices = [{ id: "retry_step", label: "Retry step" }, { id: "stop", label: "Stop" }];
    const item = history(
      quickChange,
      ...started(step),
      () => ({ type: "attempt_ended", stepId: step as never, attempt: 1, result: "run_failed", failure: "quota" }),
      () => ({ type: "decision_opened", decisionId: first as never, kind: "run_failure", stepId: step as never, choices }),
      () => ({ type: "decision_opened", decisionId: second as never, kind: "run_failure", stepId: step as never, choices }),
      () => ({ type: "decision_resolved", decisionId: first as never, choice: "stop" }),
      () => ({ type: "decision_resolved", decisionId: second as never, choice: "stop" }),
      ended("stopped"),
    );
    const total = (decisions: typeof item.decisions) => decisions.reduce((sum, decision) => sum + ((decision.resolved?.at ?? 0) - decision.askedAt), 0);
    const fields = itemOutcomeFields(item, context());
    // The two questions overlap, so the time is less than the sum of their waits.
    expect(fields?.waitedOnUserMs).toBeLessThan(total(item.decisions));
    expect(fields?.waitedOnUserMs).toBe(Math.max(...item.decisions.map((d) => d.resolved?.at ?? 0)) - Math.min(...item.decisions.map((d) => d.askedAt)));
  });

  const failure = (kind: "quota" | "rate_limit" | "auth" | "crash" | "timeout" | "silent" | "tool_silent" | "engine_restart") =>
    history(quickChange, ...started(fix(quickChange)), () => ({ type: "attempt_ended", stepId: fix(quickChange) as never, attempt: 1, result: "run_failed", failure: kind }), ended("stopped"));

  it.each(["quota", "rate_limit", "auth", "crash", "timeout", "silent", "tool_silent", "engine_restart"] as const)("the run of the last attempt failed: %s", (kind) => {
    expect(itemOutcomeFields(failure(kind), context())).toMatchObject({ outcome: "stopped", reason: kind satisfies ItemEndReason });
  });

  it.each(["sandbox_refused", "cli_missing", "output_unreadable"] as const)("a crash the runtime named ends as %s, and the event passes its schema", (problem) => {
    const step = fix(quickChange);
    const item = history(quickChange, ...started(step), () => ({ type: "attempt_ended", stepId: step as never, attempt: 1, result: "run_failed", failure: "crash", problem }), ended("stopped"));
    const fields = itemOutcomeFields(item, context());
    expect(fields).toMatchObject({ outcome: "stopped", reason: problem });
    expect(ItemOutcomeFieldsSchema.safeParse(fields).success).toBe(true);
  });

  it("names the version the item started with, and the shipped one for an item logged without it", () => {
    const created = store.create({ workflow: quickChange, workflowVersion: "0badc0de", title: "A task", text: "Fix the thing", repoIds: ["orders-api" as never] });
    if (!created.ok) throw new Error(created.error.message);
    const over = store.append(created.value.id, [{ type: "item_ended", outcome: "failed" }]);
    if (!over.ok) throw new Error(over.error.message);
    expect(itemOutcomeFields(over.value, context())?.workflow).toEqual({ kind: "builtin", id: "quick-change", version: "0badc0de" });
    expect(itemOutcomeFields(history(quickChange, ended("failed")), context())?.workflow).toMatchObject({ kind: "builtin", version: known.find((workflow) => workflow.id === "quick-change")!.version });
  });

  it("ends as checks_failed when the last attempt of a step that runs checks failed", () => {
    // Quick change with Commit by itself on: its step waits for the checks.
    const checked: WorkflowRecord = { ...quickChange, steps: quickChange.steps.map((s) => ({ ...s, doneWhen: "checks pass" as const, checks: { from: "repo" as const }, ifFailed: { action: "retry" as const } })) };
    const step = fix(checked);
    const item = history(checked, ...started(step), () => ({ type: "attempt_ended", stepId: step as never, attempt: 1, result: "failed" }), ended("failed"));
    expect(itemOutcomeFields(item, context())).toMatchObject({ outcome: "failed", reason: "checks_failed" });
  });

  it("ends as user_stopped when the engineer stopped the attempt, and as other for a failure with no cause", () => {
    const step = fix(quickChange);
    const stopped = history(quickChange, ...started(step), () => ({ type: "attempt_ended", stepId: step as never, attempt: 1, result: "stopped" }), ended("stopped"));
    expect(itemOutcomeFields(stopped, context())).toMatchObject({ outcome: "stopped", reason: "user_stopped" });
    expect(itemOutcomeFields(history(quickChange, ended("failed")), context())).toMatchObject({ outcome: "failed", reason: "other", endedAt: null, attempts: 0 });
    expect(itemOutcomeFields(history(quickChange, ended("stopped")), context())).toMatchObject({ outcome: "stopped", reason: "user_stopped" });
  });

  it("ends as setup_failed when the repo setup failed before the step began, and sends the word only", () => {
    const id = decisionId();
    const item = history(
      quickChange,
      () => ({
        type: "decision_opened",
        decisionId: id as never,
        kind: "run_failure",
        choices: [{ id: "retry_step", label: "Retry" }, { id: "stop", label: "Stop" }],
        setupFailed: { when: "start", command: "pnpm install --registry https://npm.northwind.example", ended: "failed", exitCode: 1, durationMs: 4000, lastLine: "ERR northwind-secret", checksNotRun: 0 },
      }),
      () => ({ type: "decision_resolved", decisionId: id as never, choice: "stop" }),
      ended("stopped"),
    );
    const fields = itemOutcomeFields(item, context());
    expect(fields).toMatchObject({ outcome: "stopped", reason: "setup_failed", endedAt: null });
    expect(JSON.stringify(fields)).not.toMatch(/northwind|pnpm/);
  });

  it("ends as setup_failed only while the setup question is the newest thing: an attempt that began after it decides instead", () => {
    const step = fix(quickChange);
    const id = decisionId();
    const item = history(
      quickChange,
      ...started(step),
      () => ({
        type: "decision_opened",
        decisionId: id as never,
        kind: "run_failure",
        stepId: step as never,
        choices: [{ id: "retry_step", label: "Retry" }, { id: "stop", label: "Stop" }],
        setupFailed: { when: "checks", command: "pnpm install", ended: "failed", durationMs: 1, lastLine: "", checksNotRun: 1 },
      }),
      () => ({ type: "decision_resolved", decisionId: id as never, choice: "retry_step" }),
      () => ({ type: "attempt_ended", stepId: step as never, attempt: 1, result: "stopped" }),
      ended("stopped"),
    );
    // Before checks: the attempt began, then the setup failed, so the question is the newest.
    expect(itemOutcomeFields(item, context())).toMatchObject({ reason: "setup_failed" });
    const later = history(
      quickChange,
      ...started(step),
      () => ({
        type: "decision_opened",
        decisionId: id as never,
        kind: "run_failure",
        stepId: step as never,
        choices: [{ id: "retry_step", label: "Retry" }, { id: "stop", label: "Stop" }],
        setupFailed: { when: "checks", command: "pnpm install", ended: "failed", durationMs: 1, lastLine: "", checksNotRun: 1 },
      }),
      () => ({ type: "decision_resolved", decisionId: id as never, choice: "retry_step" }),
      () => ({ type: "attempt_ended", stepId: step as never, attempt: 1, result: "failed" }),
      () => ({ type: "step_ended", stepId: step as never, result: "failed" }),
      () => ({ type: "step_started", stepId: step as never }),
      () => ({ type: "attempt_started", stepId: step as never, attempt: 2 }),
      () => ({ type: "attempt_ended", stepId: step as never, attempt: 2, result: "stopped" }),
      ended("stopped"),
    );
    expect(itemOutcomeFields(later, context())).toMatchObject({ reason: "user_stopped" });
  });

  it("is undefined for an item that has not ended, and for one whose own copy of the workflow does not load", () => {
    expect(itemOutcomeFields(history(quickChange), context())).toBeUndefined();
    const broken = history(quickChange, ended("failed"));
    expect(itemOutcomeFields({ ...broken, workflow: { ...broken.workflow, record: {} } }, context())).toBeUndefined();
  });
});
