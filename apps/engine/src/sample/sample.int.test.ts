// Fake engine mode, through the real client and socket: the queries, commands and events the
// desktop app will use.
import { type ClientEvent, connect, type EngineClient } from "@tokama/client";
import { type CommandInput, type EngineEvent, type ItemRecord, itemStage, manualClock, type ManualClock } from "@tokama/core";
import { afterEach, describe, expect, it } from "vitest";
import { startEngine } from "../engine.js";
import { tempEngineDir, testApprover, waitFor } from "../testing/helpers.js";
import { DECISION_ID, DIFF_DECISION_ID, FINDINGS_DECISION_ID, ITEM_IDS, LIMIT_DECISION_ID, NOTHING_CHANGED_DECISION_ID, PLAN_DECISION_ID, QUESTION_DECISION_ID, sampleHistory, SETUP_DECISION_ID } from "./data.js";
import { SAMPLE_TICK_MS } from "./sample.js";

const NOW = 1_780_000_000_000;

let cleanups: (() => unknown)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
  cleanups = [];
});

interface Fixture {
  readonly client: EngineClient;
  readonly clock: ManualClock;
  /** Item updates received so far, with their seq. */
  readonly updates: { seq: number; item: ItemRecord }[];
  /** Waits for the next item update and returns it. */
  next(): Promise<{ seq: number; item: ItemRecord }>;
}

async function sampleEngine(sampleTickMs?: number): Promise<Fixture> {
  const dir = tempEngineDir(cleanups);
  const clock = manualClock(NOW);
  const started = await startEngine({ dir, sample: true, clock, approver: testApprover.publicKey, ...(sampleTickMs !== undefined && { sampleTickMs }) });
  if (!started.ok) throw new Error(started.error.message);
  cleanups.push(() => started.value.close());
  const connected = await connect({ dir, lockPath: started.value.endpoint.lockPath, startTimeoutMs: 2_000, approver: testApprover });
  if (!connected.ok) throw new Error(connected.error.message);
  cleanups.push(() => connected.value.close());

  const updates: { seq: number; item: ItemRecord }[] = [];
  void (async () => {
    for await (const event of connected.value.events()) {
      const update = itemUpdate(event);
      if (update) updates.push(update);
    }
  })();
  let read = 0;
  const next = async () => {
    const index = read++;
    await waitFor(() => updates.length > index, 5_000, "an item update");
    const update = updates[index];
    if (!update) throw new Error("no update");
    return update;
  };
  return { client: connected.value, clock, updates, next };
}

function itemUpdate(event: ClientEvent): { seq: number; item: ItemRecord } | undefined {
  if (event.kind !== "event") return undefined;
  const engineEvent: EngineEvent = event.event;
  return engineEvent.type === "item_updated" ? { seq: event.seq, item: engineEvent.item } : undefined;
}

/** The first update of the item received after the first `from` updates; the moving sample items send updates of their own in between. */
async function updateOf(updates: readonly { item: ItemRecord }[], from: number, itemId: string): Promise<ItemRecord> {
  await waitFor(() => updates.slice(from).some((update) => update.item.id === itemId), 5_000, `an update of ${itemId}`);
  return updates.slice(from).find((update) => update.item.id === itemId)!.item;
}

/** Every item: the board's open ones, then the done and failed ones from item_list. */
async function board(client: EngineClient): Promise<ItemRecord[]> {
  const reply = await client.query({ type: "board" });
  if (!reply.ok) throw new Error(reply.error.message);
  const finished: ItemRecord[] = [];
  for (const group of ["done", "failed"] as const) {
    const page = await client.query({ type: "item_list", group, limit: 1000 });
    if (!page.ok) throw new Error(page.error.message);
    finished.push(...page.data.items);
  }
  return [...reply.data.items, ...finished];
}

async function item(client: EngineClient, itemId: string): Promise<ItemRecord> {
  const reply = await client.query({ type: "item", itemId });
  if (!reply.ok) throw new Error(reply.error.message);
  return reply.data.item;
}

describe("fake engine mode", () => {
  it("serves one set of repos, connections, agents and workflows with steps", async () => {
    const { client } = await sampleEngine();
    const reply = await client.query({ type: "setup" });
    if (!reply.ok) throw new Error(reply.error.message);
    const setup = reply.data;

    expect(setup.repos.map((repo) => repo.id)).toEqual(["orders-api", "checkout-web", "inventory-service", "payments-api", "ledger", "archive-api"]);
    expect(setup.connections.map((connection) => connection.name)).toEqual([
      "App Insights · Northwind prod",
      "Postgres · Northwind prod",
      "Postgres · staging",
      "Azure · prod",
      "Grafana · prod",
    ]);
    expect(setup.workflows.length).toBe(9);

    // Every workflow step names a known agent, or none for checks run by Tokama.
    const agentIds = new Set(setup.agents.map((agent) => agent.id));
    const connectionIds = new Set(setup.connections.map((connection) => connection.id));
    for (const workflow of setup.workflows) {
      for (const step of workflow.steps) if (step.agentId) expect(agentIds).toContain(step.agentId);
      for (const connection of workflow.connections) expect(connectionIds).toContain(connection.connectionId);
      for (const step of workflow.steps) for (const use of step.uses ?? []) expect(workflow.connections.map((c) => c.connectionId)).toContain(use.connectionId);
    }
    expect(setup.workflows.map((workflow) => `${workflow.id}/${workflow.icon}/${workflow.color}`)).toEqual([
      "builtin/emergency-investigator/fire/rose",
      "builtin/db-slow-query/database/clay",
      "builtin/plan-and-build/hammer/sky",
      "builtin/quick-change/bolt/rose",
      "builtin/review-only/eye/slate",
      "builtin/ask/circle-question/sand",
      "builtin/investigate-incident/magnifying-glass/clay",
      "builtin/orders-slow-path/magnifying-glass/teal",
      "builtin/orders-latency-review/magnifying-glass/sand",
    ]);
    const emergency = setup.workflows.find((workflow) => workflow.id === "builtin/emergency-investigator");
    expect(emergency?.steps.map((step) => `${step.name}/${step.stage}/${step.agentId ?? "-"}/${step.data}`)).toEqual([
      "Triage/working/local-investigator/none",
      "Query logs, metrics and slow traces/working/local-investigator/none",
      "Find the cause/working/local-investigator/none",
      "Propose a fix/review/architect/summary-after-approval",
    ]);
  });

  it("has a workflow whose cloud steps name the sample connections: one line for a first send, one blocked by the Local AI only switch, and the start is refused", async () => {
    const { client, next } = await sampleEngine();
    const reply = await client.query({ type: "setup" });
    if (!reply.ok) throw new Error(reply.error.message);
    const workflow = reply.data.workflows.find((candidate) => candidate.id === "builtin/orders-slow-path");
    const clouds = new Set(reply.data.agents.filter((agent) => agent.runsOn === "cloud").map((agent) => agent.id));
    expect(workflow?.steps.every((step) => step.agentId !== undefined && clouds.has(step.agentId) && (step.uses ?? []).length > 0)).toBe(true);
    expect(workflow?.connectionLines).toEqual([
      { connectionId: "app-insights-prod", cliId: "claude-code", provider: "Anthropic", firstTime: true, stepIds: ["query-logs"] },
      { connectionId: "postgres-prod", cliId: "claude-code", provider: "Anthropic", firstTime: true, stepIds: ["check-orders"], blocked: { reason: "local_ai_only", stepId: "check-orders" } },
    ]);
    // The connection behind the blocked line is the one with the switch on.
    expect(reply.data.connections.find((connection) => connection.id === "postgres-prod")?.localAiOnly).toBe(true);
    expect(await client.command({ type: "start_item", workflowId: "builtin/orders-slow-path", repoIds: [], text: "Orders are slow" })).toMatchObject({
      ok: false,
      error: { code: "invalid_request", message: "'Postgres · Northwind prod' is set to Local AI only, and the step 'Check orders' runs on Claude Code. Give the step a local agent, or turn the switch off in Settings › Connections." },
    });
    // No item was made.
    expect(await client.command({ type: "start_item", workflowId: "builtin/emergency-investigator", repoIds: [], text: "5xx on /cart" })).toMatchObject({ ok: true });
    expect(await next()).toMatchObject({ seq: 0, item: { workflowId: "builtin/emergency-investigator" } });
  });

  it("has a workflow that starts and shows the other three lines: a first send, one the connection has made before (quiet), and a routed call", async () => {
    const { client, next } = await sampleEngine();
    const reply = await client.query({ type: "setup" });
    if (!reply.ok) throw new Error(reply.error.message);
    const workflow = reply.data.workflows.find((candidate) => candidate.id === "builtin/orders-latency-review");
    const clouds = new Set(reply.data.agents.filter((agent) => agent.runsOn === "cloud").map((agent) => agent.id));
    expect(workflow?.steps.every((step) => step.agentId !== undefined && clouds.has(step.agentId) && (step.uses ?? []).length === 3)).toBe(true);
    expect(workflow?.connectionLines).toEqual([
      { connectionId: "app-insights-prod", cliId: "claude-code", provider: "Anthropic", firstTime: true, stepIds: ["review"] },
      { connectionId: "azure-prod", cliId: "claude-code", provider: "Anthropic", firstTime: false, stepIds: ["review"] },
      { connectionId: "grafana-prod", cliId: "claude-code", provider: "Anthropic", routed: true, firstTime: true, stepIds: ["review"] },
    ]);
    // None of its connections has the switch on, so nothing blocks it.
    expect(workflow?.connectionLines?.some((line) => line.blocked !== undefined)).toBe(false);
    expect(await client.command({ type: "start_item", workflowId: "builtin/orders-latency-review", repoIds: [], text: "Orders are slow" })).toMatchObject({ ok: true });
    expect(await next()).toMatchObject({ seq: 0, item: { workflowId: "builtin/orders-latency-review" } });
  });

  it("has items in every stage, of both kinds and privacy modes, and one that needs a decision", async () => {
    const { client } = await sampleEngine();
    const items = await board(client);

    expect(new Set(items.map(itemStage))).toEqual(new Set(["queued", "working", "review", "done"]));
    expect(new Set(items.map((entry) => entry.kind))).toEqual(new Set(["task", "investigation"]));
    expect(new Set(items.map((entry) => entry.privacy))).toEqual(new Set(["local_only", "local_and_cloud"]));
    expect(items.filter((entry) => entry.state === "needs_you").map((entry) => entry.id)).toEqual([ITEM_IDS.needsYou, ITEM_IDS.quickChange, ITEM_IDS.builderDoubts, ITEM_IDS.planApproval, ITEM_IDS.reviewLimit, ITEM_IDS.planNoLines, ITEM_IDS.setupFailed, ITEM_IDS.agentQuestion, ITEM_IDS.structuredQuestions, ITEM_IDS.nothingChanged, ITEM_IDS.findingsReady]);
    expect(items.filter((entry) => entry.state === "failed").map((entry) => entry.id)).toEqual([ITEM_IDS.answeredThenStopped, ITEM_IDS.failed]);
    // Every card has its line, and every step that has started has a detail line.
    expect(items.every((entry) => entry.cardLine !== undefined)).toBe(true);
    expect(items.flatMap((entry) => entry.steps).every((step) => step.state === "pending" || step.detail !== undefined)).toBe(true);
    expect(items.every((entry) => entry.createdAt <= NOW)).toBe(true);
    expect(items.map((entry) => entry.id)).toContain(ITEM_IDS.flaky);
  });

  it("shows the decision, and which agent runs each step and what it waits for", async () => {
    const { client } = await sampleEngine();
    const needsYou = await item(client, ITEM_IDS.needsYou);

    expect(needsYou.decision).toMatchObject({ id: DECISION_ID, stepIndex: 3, question: "Send this summary to Claude Code?", choices: [{ id: "approve" }, { id: "stop" }] });
    expect(needsYou.decision?.why).toContain("cloud agent");
    expect(needsYou.decision?.summaryText).toContain("redacted");
    expect(needsYou.steps[3]).toEqual({
      name: "Propose a fix",
      stage: "review",
      state: "needs_you",
      agentId: "architect",
      data: "summary-after-approval",
      doneWhen: "you approve",
      detail: "waits for your approval of the cloud step",
    });
    expect(needsYou.steps[1]?.uses).toEqual([
      { connectionId: "app-insights-prod", access: "query" },
      { connectionId: "postgres-prod", access: "read-only" },
    ]);
    const verifying = await item(client, ITEM_IDS.verifying);
    expect(verifying).toMatchObject({ workflowId: "builtin/quick-change", commitByItself: true });
    expect(verifying.steps[0]).toMatchObject({ name: "Change", doneWhen: "checks pass", state: "running", detail: "runs pnpm test" });
    expect(verifying.steps[0]?.agentId).toBeUndefined();
  });

  it("start_item creates a queued item from the workflow and emits it", async () => {
    const { client, next } = await sampleEngine();
    const reply = await client.command({
      type: "start_item",
      workflowId: "builtin/quick-change",
      repoIds: ["checkout-web"],
      text: "\n  Cart badge shows a stale count  \nafter removing an item on mobile.",
    });
    if (!reply.ok) throw new Error(reply.error.message);
    const { itemId } = reply.data;

    const update = await next();
    expect(update.seq).toBe(0);
    expect(update.item).toMatchObject({
      id: itemId,
      kind: "task",
      workflowId: "builtin/quick-change",
      title: "Cart badge shows a stale count",
      repoIds: ["checkout-web"],
      privacy: "local_only",
      state: "queued",
      createdAt: NOW,
      cardLine: "queued · 1 steps",
    });
    expect(update.item).not.toHaveProperty("commitByItself");
    expect(update.item.steps.map((step) => [step.name, step.state, step.agentId])).toEqual([["Change", "pending", "local-builder"]]);
    expect(await item(client, itemId)).toEqual(update.item);
    expect((await board(client)).some((entry) => entry.id === itemId)).toBe(true);
  });

  it("shows the inputs of the sample workflow that has them, and checks them at start_item", async () => {
    const { client } = await sampleEngine();
    const setup = await client.query({ type: "setup" });
    if (!setup.ok) throw new Error(setup.error.message);
    const summary = setup.data.workflows.find((workflow) => workflow.id === "builtin/investigate-incident");
    expect(summary?.inputs?.map((input) => [input.id, input.type, input.required])).toEqual([
      ["environment", "choice", true],
      ["ticket", "line", false],
    ]);
    // It needs no repo and reads one when given, and it uses two connections.
    expect(summary?.start).toMatchObject({ needs: ["text"], repoOptional: true, readsRepos: true });
    expect(summary?.connections.map((use) => use.connectionId)).toEqual(["app-insights-prod", "postgres-prod"]);
    expect(setup.data.workflows.find((workflow) => workflow.id === "builtin/quick-change")?.inputs).toBeUndefined();
    const start = (inputs?: Record<string, string>) => client.command({ type: "start_item", workflowId: "builtin/investigate-incident", repoIds: ["checkout-web"], text: "Checkout is slow", ...(inputs && { inputs }) });
    expect((await start({ environment: "prod", ticket: " NW-1042 " })).ok).toBe(true);
    expect(await start()).toMatchObject({ ok: false, error: { code: "invalid_request", message: 'The input "Environment" is required: give it a value.' } });
    // With no repo at all, it starts and works in a scratch folder.
    const bare = await client.command({ type: "start_item", workflowId: "builtin/investigate-incident", repoIds: [], text: "Checkout is slow", inputs: { environment: "staging" } });
    if (!bare.ok) throw new Error(bare.error.message);
    const item = await client.query({ type: "item", itemId: bare.data.itemId });
    expect(item).toMatchObject({ ok: true, data: { item: { repoIds: [], workFolder: "scratch" } } });
    expect(await start({ environment: "dev" })).toMatchObject({ ok: false, error: { code: "invalid_request", message: 'The input "Environment" must be one of: prod, staging.' } });
    expect(await start({ other: "x" })).toMatchObject({ ok: false, error: { code: "invalid_request" } });
  });

  it("serves the start inputs of a sample item and of an item started with some, and none for an item without", async () => {
    const { client } = await sampleEngine();
    const first = await client.query({ type: "item_inputs", itemId: ITEM_IDS.findingsReady });
    expect(first).toMatchObject({ ok: true, data: { inputs: [{ id: "environment", label: "Environment", type: "choice", value: "prod", chars: 4, truncated: false }, { id: "ticket", value: "NW-1042" }] } });
    expect(first.ok && first.data.inputs).toHaveLength(2);
    const started = await client.command({ type: "start_item", workflowId: "builtin/investigate-incident", repoIds: ["checkout-web"], text: "Checkout is slow", inputs: { environment: "staging", ticket: " NW-2001 " } });
    if (!started.ok) throw new Error(started.error.message);
    // The inputs left empty are listed without a value.
    expect(await client.query({ type: "item_inputs", itemId: started.data.itemId })).toEqual({
      ok: true,
      data: {
        inputs: [
          { id: "environment", label: "Environment", type: "choice", value: "staging", chars: 7, truncated: false },
          { id: "ticket", label: "Ticket id", type: "line", value: "NW-2001", chars: 7, truncated: false },
        ],
      },
    });
    expect(await client.query({ type: "item_inputs", itemId: ITEM_IDS.planApproval })).toEqual({ ok: true, data: { inputs: [] } });
    expect(await client.query({ type: "item_inputs", itemId: "item_00000000-0000-4000-8000-000000000000" })).toMatchObject({ ok: false, error: { code: "not_found" } });
  });

  it("start_item keeps Commit by itself on the item, and refuses it for a workflow that does not offer it", async () => {
    const { client, next } = await sampleEngine();
    const on = await client.command({ type: "start_item", workflowId: "builtin/quick-change", repoIds: ["checkout-web"], text: "Tidy the cart badge", options: { commitByItself: true } });
    if (!on.ok) throw new Error(on.error.message);
    expect((await next()).item).toMatchObject({ id: on.data.itemId, commitByItself: true });
    const refused = await client.command({ type: "start_item", workflowId: "builtin/plan-and-build", repoIds: ["checkout-web"], text: "Tidy the cart badge", options: { commitByItself: true } });
    expect(refused).toMatchObject({ ok: false, error: { code: "invalid_request" } });
  });

  it("start_item refuses unknown workflows and repos, and a task without repos, with no event", async () => {
    const { client, next } = await sampleEngine();
    const start: Extract<CommandInput, { type: "start_item" }> = {
      type: "start_item",
      workflowId: "builtin/plan-and-build",
      repoIds: ["orders-api"],
      text: "Add retries",
    };

    expect(await client.command({ ...start, workflowId: "builtin/no-such-workflow" })).toMatchObject({ ok: false, error: { code: "not_found" } });
    expect(await client.command({ ...start, repoIds: ["no-such-repo"] })).toMatchObject({ ok: false, error: { code: "not_found" } });
    expect(await client.command({ ...start, repoIds: [] })).toMatchObject({ ok: false, error: { code: "invalid_request" } });
    expect(await client.command({ ...start, text: "   " })).toMatchObject({ ok: false, error: { code: "invalid_request" } });

    // An investigation needs no repo. Its event is the first one: the refusals emitted none.
    expect(
      await client.command({ type: "start_item", workflowId: "builtin/emergency-investigator", repoIds: [], text: "5xx on /cart" }),
    ).toMatchObject({ ok: true });
    expect(await next()).toMatchObject({ seq: 0, item: { kind: "investigation", privacy: "local_and_cloud", repoIds: [] } });
  });

  it("start_item with readRepoIds starts an Ask that reads more repos, or refuses with the code that says why", async () => {
    const { client, next } = await sampleEngine();
    const ask: Extract<CommandInput, { type: "start_item" }> = { type: "start_item", workflowId: "builtin/ask", repoIds: ["orders-api"], text: "Why is the name cut?", readRepoIds: ["payments-api" as never] };
    expect(await client.command({ ...ask, workflowId: "builtin/plan-and-build" })).toMatchObject({ ok: false, error: { code: "reads_not_allowed" } });
    expect(await client.command({ ...ask, readRepoIds: ["payments-api", "inventory-service", "checkout-web"] as never })).toMatchObject({ ok: false, error: { code: "too_many_reads" } });
    expect(await client.command({ ...ask, readRepoIds: ["no-such-repo" as never] })).toMatchObject({ ok: false, error: { code: "read_repo_unknown" } });
    expect(await client.command({ ...ask, readRepoIds: ["archive-api" as never] })).toMatchObject({ ok: false, error: { code: "read_repo_unusable" } });
    // Ask runs on a cloud agent in the sample: a repo kept on this machine is refused.
    expect(await client.command({ ...ask, readRepoIds: ["ledger" as never] })).toMatchObject({ ok: false, error: { code: "read_repo_local_only" } });
    // Review code only reads too: it gets past the first check and fails on the repo, like Ask.
    expect(await client.command({ ...ask, workflowId: "builtin/review-only", readRepoIds: ["ledger" as never] })).toMatchObject({ ok: false, error: { code: "read_repo_local_only" } });
    expect(await client.command({ ...ask, readRepoIds: ["orders-api" as never] })).toMatchObject({ ok: false, error: { code: "invalid_request" } });
    expect(await client.command({ ...ask, readRepoIds: ["payments-api", "payments-api"] as never })).toMatchObject({ ok: false, error: { code: "invalid_request" } });

    expect(await client.command({ ...ask, readRepoIds: ["payments-api", "inventory-service"] as never })).toMatchObject({ ok: true });
    const { item } = await next();
    expect(item.reads?.map((read) => [read.repoId, read.folder, read.role])).toEqual([
      ["orders-api", "orders-api", "main"],
      ["payments-api", "payments-api", "also"],
      ["inventory-service", "inventory-service", "also"],
    ]);
  });

  it("resolve_decision with approve runs the step on; a stale id or unknown choice changes nothing", async () => {
    const { client, clock, next, updates } = await sampleEngine();
    const resolve: CommandInput = { type: "resolve_decision", itemId: ITEM_IDS.needsYou, decisionId: DECISION_ID, choice: "approve" };

    expect(await client.command({ ...resolve, decisionId: "decision_00000000-0000-4000-8000-000000000000" })).toMatchObject({
      ok: false,
      error: { code: "stale_decision" },
    });
    expect(await client.command({ ...resolve, choice: "maybe" })).toMatchObject({ ok: false, error: { code: "invalid_choice" } });
    expect(await client.command({ ...resolve, itemId: ITEM_IDS.working })).toMatchObject({ ok: false, error: { code: "stale_decision" } });

    expect(await client.command(resolve)).toEqual({ ok: true, data: null });
    const update = await next();
    expect(update.seq).toBe(0);
    // The approved step runs now.
    expect(update.item).toMatchObject({ id: ITEM_IDS.needsYou, state: "running", cardLine: "Propose a fix · Architect" });
    expect(update.item.decision).toBeUndefined();
    expect(update.item.steps[3]).toMatchObject({ state: "running", detail: "approved · runs on Architect (opus)" });

    // The decision is answered: the same button again is stale.
    expect(await client.command(resolve)).toMatchObject({ ok: false, error: { code: "stale_decision" } });

    // The tick finishes it: the decision was on the last step.
    clock.advance(SAMPLE_TICK_MS);
    await waitFor(() => updates.some((entry) => entry.item.id === ITEM_IDS.needsYou && entry.item.state === "done"), 5_000, "done");
    const done = await item(client, ITEM_IDS.needsYou);
    expect(done.steps.map((step) => step.state)).toEqual(["passed", "passed", "passed", "passed"]);
    expect(done.cardLine).toBe("done · 4 steps");
  });

  it("serves the plan the Plan approval item's question is about, and no output for steps that have not run", async () => {
    const { client } = await sampleEngine();
    const waiting = await item(client, ITEM_IDS.planApproval);
    expect(waiting.decision).toMatchObject({ kind: "plan_approval", stepIndex: 0, question: "Build it this way?", choices: [{ label: "Approve and start Build" }, { label: "Change the plan…" }, { id: "stop" }] });
    expect(waiting.cardLine).toBe("Build it this way?");
    expect(waiting.decision?.why).not.toContain("changed 0 files");
    expect(waiting.decision?.hasDiff).toBeUndefined();
    const plan = await client.query({ type: "step_output", itemId: ITEM_IDS.planApproval, stepIndex: 0 });
    // The plan was sent back once: the second plan waits, and the first is still served.
    expect(plan).toMatchObject({ ok: true, data: { attempt: 2, text: expect.stringContaining("older than 30 minutes"), truncated: false } });
    expect(await client.query({ type: "step_output", itemId: ITEM_IDS.planApproval, stepIndex: 0, attempt: 1 })).toMatchObject({ ok: true, data: { text: expect.stringContaining("older than 60 minutes") } });
    expect(await client.query({ type: "step_output", itemId: ITEM_IDS.planApproval, stepIndex: 0, attempt: 3 })).toMatchObject({ ok: false, error: { code: "not_found" } });
    // Both plans say their choices, and the second differs from the first in one row.
    const [first, second] = waiting.steps[0]!.attempts!.map((attempt) => attempt.said?.plan);
    expect(second?.choices.map((choice) => choice.open)).toEqual(first?.choices.map((choice) => choice.open));
    expect(second?.choices.filter((choice, index) => choice.picked !== first?.choices[index]?.picked).map((choice) => choice.open)).toEqual(["Hold time"]);
    // A plan whose agent left the lines out carries an empty summary.
    expect((await item(client, ITEM_IDS.reviewLimit)).steps[0]?.attempts?.[0]?.said?.plan).toEqual({ choices: [], moreChoices: 0, reach: [], risks: [], moreRisks: 0 });
    expect(await client.query({ type: "step_output", itemId: ITEM_IDS.planApproval, stepIndex: 1 })).toMatchObject({ ok: false, error: { code: "not_found" } });
  });

  it("serves the Review limit item's card: why it stopped, and what the reviewer said read from its output", async () => {
    const { client } = await sampleEngine();
    const waiting = await item(client, ITEM_IDS.reviewLimit);
    expect(waiting.decision).toMatchObject({ kind: "after_failure", stepIndex: 3, stopped: { limit: true, then: { kind: "later", stepIndex: 1, result: "passed" } } });
    const said = await client.query({ type: "step_output", itemId: ITEM_IDS.reviewLimit, stepIndex: 3 });
    expect(said).toMatchObject({ ok: true, data: { attempt: 1, summary: { kind: "verdict", verdict: "changes", mustFix: [{ ref: "src/start-card.css:31" }], more: 0 } } });
    // Run Review again runs the step that stopped.
    expect(await client.command({ type: "resolve_decision", itemId: ITEM_IDS.reviewLimit, decisionId: LIMIT_DECISION_ID, choice: "one_more_attempt" })).toMatchObject({ ok: true });
    expect((await item(client, ITEM_IDS.reviewLimit)).steps[3]).toMatchObject({ state: "running" });
  });

  it("serves the Setup failed item: the decision with how the setup ended, its setup line first and the checks as not run", async () => {
    const { client } = await sampleEngine();
    const waiting = await item(client, ITEM_IDS.setupFailed);
    expect(waiting.cardLine).toBe("Setup failed, checks not run: pnpm install --frozen-lockfile · exit 1");
    expect(waiting.decision).toMatchObject({
      kind: "run_failure",
      stepIndex: 0,
      question: "Setup failed, so the checks did not run. Run them again?",
      setupFailed: { when: "checks", command: "pnpm install --frozen-lockfile", ended: "failed", exitCode: 1, checksNotRun: 3 },
      choices: [{ id: "rerun_setup" }, { id: "send_to_agent" }, { id: "stop" }],
    });
    expect(waiting.steps[0]!.attempts?.[0]).toMatchObject({ checks: [], setup: { passed: false, exitCode: 1 } });
    const checks = await client.query({ type: "attempt_checks", itemId: ITEM_IDS.setupFailed, stepIndex: 0, attempt: 1 });
    if (!checks.ok) throw new Error(checks.error.message);
    expect(checks.data.setup).toMatchObject({ command: "pnpm install --frozen-lockfile", state: "failed", exitCode: 1, durationMs: 12_000 });
    expect(checks.data.setup?.output?.text).toContain("ERR_PNPM_OUTDATED_LOCKFILE");
    expect(checks.data.checks.map((check) => [check.command, check.state])).toEqual([["pnpm test", "not_run"], ["pnpm lint", "not_run"], ["pnpm typecheck", "not_run"]]);
    // Run setup and checks again runs the step again.
    expect(await client.command({ type: "resolve_decision", itemId: ITEM_IDS.setupFailed, decisionId: SETUP_DECISION_ID, choice: "rerun_setup" })).toMatchObject({ ok: true });
    expect((await item(client, ITEM_IDS.setupFailed)).steps[0]).toMatchObject({ state: "running" });
  });

  it("serves the failed item's checks and transcripts as cleaned, cut text, and no file to open", async () => {
    const { client } = await sampleEngine();
    const checks = await client.query({ type: "attempt_checks", itemId: ITEM_IDS.failed, stepIndex: 0, attempt: 1 });
    if (!checks.ok) throw new Error(checks.error.message);
    expect(checks.data.checks.map((check) => [check.command, check.state, check.exitCode, check.durationMs, check.output?.truncated])).toEqual([
      ["pnpm test", "failed", 1, null, true],
      ["pnpm lint", "passed", 0, null, false],
    ]);
    const output = checks.data.checks[0]!.output!;
    expect(output.text.split("\n")).toHaveLength(40);
    expect(output.totalLines).toBeGreaterThan(40);
    // Colour codes are gone; markup stays as text.
    expect(output.text).not.toContain("\u001b");
    expect(output.text).toContain('"<script>alert(1)</script>"');
    expect(checks.data.checks[0]!.summary).toBe("6 failing · 406 passed");
    expect(await client.query({ type: "attempt_checks", itemId: ITEM_IDS.failed, stepIndex: 0, attempt: 2 })).toMatchObject({ ok: true, data: { checks: [{ durationMs: 118_000 }, { durationMs: 14_000 }] } });
    expect(await client.query({ type: "attempt_checks", itemId: ITEM_IDS.failed, stepIndex: 0, attempt: 4 })).toMatchObject({ ok: false, error: { code: "not_found" } });

    const log = await client.query({ type: "attempt_log", itemId: ITEM_IDS.failed, stepIndex: 0, attempt: 1 });
    if (!log.ok) throw new Error(log.error.message);
    expect(log.data.transcript?.text).toContain("→ Read package.json");
    expect(log.data.transcript?.text).toContain("as written: <script>alert(1)</script>");
    expect(log.data.final).toEqual({ text: "Upgraded pg and moved the pool to the new connect API.", truncated: false });
    const long = await client.query({ type: "attempt_log", itemId: ITEM_IDS.failed, stepIndex: 0, attempt: 3 });
    expect(long).toMatchObject({ ok: true, data: { transcript: { truncated: true, totalLines: 444 } } });
    expect(await client.query({ type: "attempt_file", itemId: ITEM_IDS.failed, stepIndex: 0, attempt: 3, file: "transcript" })).toMatchObject({ ok: false, error: { code: "not_found" } });
  });

  it("serves the canned log lines of the running Build, after a line number, as plain text; an attempt without lines has none", async () => {
    const { client } = await sampleEngine();
    const log = await client.query({ type: "attempt_lines", itemId: ITEM_IDS.building, stepIndex: 1, attempt: 1 });
    if (!log.ok) throw new Error(log.error.message);
    expect(log.data.lines.map((line) => line.seq)).toEqual(log.data.lines.map((_, index) => index + 1));
    expect(log.data.last).toBe(log.data.lines.length);
    expect(log.data.lines.map((line) => line.kind)).toEqual(expect.arrayContaining(["say", "read", "edit", "run", "run_end", "error", "event"]));
    // The markup stays as text, the colour codes are gone, and the last command has not ended.
    const said = log.data.lines.find((line) => line.text.includes("<script>"));
    expect(said?.text).toContain("<b>bold</b>");
    expect(JSON.stringify(log.data)).not.toContain("\\u001b");
    expect(log.data.lines.at(-1)).toMatchObject({ kind: "run", text: "pnpm lint" });
    expect(await client.query({ type: "attempt_lines", itemId: ITEM_IDS.building, stepIndex: 1, attempt: 1, after: 14 })).toMatchObject({ ok: true, data: { last: log.data.last, lines: [{ seq: 15 }, { seq: 16 }, { seq: 17 }] } });
    expect(await client.query({ type: "attempt_lines", itemId: ITEM_IDS.failed, stepIndex: 0, attempt: 1 })).toMatchObject({ ok: true, data: { lines: [], last: 0 } });
    expect(await client.query({ type: "attempt_lines", itemId: ITEM_IDS.building, stepIndex: 1, attempt: 9 })).toMatchObject({ ok: false, error: { code: "not_found" } });
  });

  it("serves the Quick change item's diff while its question is open; Request changes runs the step again", async () => {
    const { client, next } = await sampleEngine();
    const waiting = await item(client, ITEM_IDS.quickChange);
    expect(waiting.decision).toMatchObject({ id: DIFF_DECISION_ID, kind: "plan_approval", hasDiff: true });
    const diff = await client.query({ type: "decision_diff", itemId: ITEM_IDS.quickChange, decisionId: DIFF_DECISION_ID });
    if (!diff.ok) throw new Error(diff.error.message);
    expect(diff.data.files.map((file) => [file.path, file.added, file.removed])).toEqual([
      ["src/sync/worker.ts", 3, 1],
      ["src/sync/worker.test.ts", 7, 0],
      ["docs/sync-dashboard.png", null, null],
      ["fixtures/warehouses.json", 1204, 310],
    ]);
    expect(await client.query({ type: "decision_diff", itemId: ITEM_IDS.needsYou, decisionId: DECISION_ID })).toMatchObject({ ok: false, error: { code: "stale_decision" } });
    // Cut to one flag: the files that flag counts; a flag the sample change does not have counts none.
    const edited = await client.query({ type: "decision_diff", itemId: ITEM_IDS.quickChange, decisionId: DIFF_DECISION_ID, flag: "tests_edited" });
    expect(edited).toMatchObject({ ok: true, data: { files: [{ path: "src/sync/worker.test.ts" }], moreFiles: 0 } });
    // The item's waiting change carries the four flags, and a line flag shows the lines it flagged.
    expect(waiting.change?.flags?.map((flag) => flag.kind)).toEqual(["checks_off", "tests_skipped", "tests_edited", "outside_plan"]);
    expect(await client.query({ type: "decision_diff", itemId: ITEM_IDS.quickChange, decisionId: DIFF_DECISION_ID, flag: "checks_off" })).toMatchObject({ ok: true, data: { files: [{ path: "src/sync/worker.ts", flagged: [45] }] } });
    expect(await client.query({ type: "decision_diff", itemId: ITEM_IDS.quickChange, decisionId: DIFF_DECISION_ID, flag: "outside_plan" })).toMatchObject({ ok: true, data: { files: [{ path: "docs/sync-dashboard.png" }, { path: "fixtures/warehouses.json" }] } });
    expect(await client.query({ type: "decision_diff", itemId: ITEM_IDS.quickChange, decisionId: DIFF_DECISION_ID, flag: "ci" })).toMatchObject({ ok: true, data: { files: [], moreFiles: 0, cut: false } });
    expect(await client.query({ type: "step_output", itemId: ITEM_IDS.quickChange, stepIndex: 0 })).toMatchObject({ ok: true, data: { attempt: 1, text: expect.stringContaining("warehouse id"), truncated: false } });

    const resolve: CommandInput = { type: "resolve_decision", itemId: ITEM_IDS.quickChange, decisionId: DIFF_DECISION_ID, choice: "request_changes", note: "Also log the sync id." };
    expect(await client.command(resolve)).toEqual({ ok: true, data: null });
    expect((await next()).item).toMatchObject({ id: ITEM_IDS.quickChange, state: "running", steps: [{ state: "running", detail: expect.stringContaining("runs again with your note"), changesNote: "Also log the sync id." }] });
    expect(await client.query({ type: "decision_diff", itemId: ITEM_IDS.quickChange, decisionId: DIFF_DECISION_ID })).toMatchObject({ ok: false, error: { code: "stale_decision" } });
  });

  it("Approve on a plan takes the answers as a note and keeps them on the item; Approve on a change with a diff refuses a note", async () => {
    const { client, next } = await sampleEngine();
    const withDiff: CommandInput = { type: "resolve_decision", itemId: ITEM_IDS.quickChange, decisionId: DIFF_DECISION_ID, choice: "approve", note: "Use the proxy." };
    expect(await client.command(withDiff)).toMatchObject({ ok: false, error: { code: "invalid_request" } });
    const plan: CommandInput = { type: "resolve_decision", itemId: ITEM_IDS.planApproval, decisionId: PLAN_DECISION_ID, choice: "approve", note: "  Use the proxy.  " };
    expect(await client.command(plan)).toEqual({ ok: true, data: null });
    expect((await next()).item).toMatchObject({ id: ITEM_IDS.planApproval, state: "running", notes: expect.arrayContaining([{ number: expect.any(Number), text: "Use the proxy.", givenAt: expect.any(String), source: "answer", answers: [] }]) });
  });

  it("serves an agent's question: a blank reply is refused, a reply runs the step again in the same session, and ending it stops the item", async () => {
    const { client, next } = await sampleEngine();
    const waiting = await item(client, ITEM_IDS.agentQuestion);
    expect(waiting).toMatchObject({ state: "needs_you", decision: { id: QUESTION_DECISION_ID, kind: "agent_question", asks: { session: "same", round: 1 }, choices: [{ id: "reply" }, { id: "stop" }] } });
    expect(await item(client, ITEM_IDS.agentQuestionStopped)).toMatchObject({ state: "stopped", outcome: { kind: "stopped", detail: expect.stringContaining("got no answer") } });
    const base = { type: "resolve_decision", itemId: ITEM_IDS.agentQuestion, decisionId: QUESTION_DECISION_ID } as const;
    expect(await client.command({ ...base, choice: "reply", note: "   " })).toMatchObject({ ok: false, error: { code: "invalid_request" } });
    expect(await client.command({ ...base, choice: "reply" })).toMatchObject({ ok: false, error: { code: "invalid_request" } });
    expect(await client.command({ ...base, choice: "reply", note: "OrderStatus" })).toEqual({ ok: true, data: null });
    expect((await next()).item).toMatchObject({
      id: ITEM_IDS.agentQuestion,
      state: "running",
      steps: [{ state: "running", runs: 1, replyNote: "OrderStatus", attempts: [{ result: "asked" }, { attempt: 2, reply: { toAttempt: 1, sameSession: true } }] }],
    });
  });

  it("ending an agent's question without an answer stops the item and says why", async () => {
    const { client, next } = await sampleEngine();
    expect(await client.command({ type: "resolve_decision", itemId: ITEM_IDS.agentQuestion, decisionId: QUESTION_DECISION_ID, choice: "stop" })).toEqual({ ok: true, data: null });
    expect((await next()).item).toMatchObject({ id: ITEM_IDS.agentQuestion, state: "stopped", outcome: { kind: "stopped", detail: "Stopped at Change: Local builder asked a question and got no answer." } });
  });

  describe("findings", () => {
    const resolve = (choice: string, note?: string) => ({ type: "resolve_decision", itemId: ITEM_IDS.findingsReady, decisionId: FINDINGS_DECISION_ID, choice, ...(note !== undefined && { note }) }) as const;

    it("serves the investigation that waits on its findings: Done, Ask a follow-up… and Stop", async () => {
      const { client } = await sampleEngine();
      expect(await item(client, ITEM_IDS.findingsReady)).toMatchObject({
        state: "needs_you",
        decision: { id: FINDINGS_DECISION_ID, kind: "findings_ready", session: "same", question: "Done with these findings?", choices: [{ id: "findings_done", label: "Done" }, { id: "reply", label: "Ask a follow-up…" }, { id: "stop", label: "Stop" }] },
      });
    });

    it("a follow-up runs the step again, then the same question comes back with the answer in followUps; Done delivers the findings", async () => {
      const { client, clock, updates } = await sampleEngine();
      expect(await client.command(resolve("reply", "  "))).toMatchObject({ ok: false, error: { code: "invalid_request" } });
      expect(await client.command(resolve("findings_done", "a note"))).toMatchObject({ ok: false, error: { code: "invalid_request" } });
      let mark = updates.length;
      expect(await client.command(resolve("reply", "Did it also fail before?"))).toEqual({ ok: true, data: null });
      const running = await updateOf(updates, mark, ITEM_IDS.findingsReady);
      expect(running).toMatchObject({ id: ITEM_IDS.findingsReady, state: "running", followUps: [{ question: "Did it also fail before?", session: "same", newEvidence: [] }] });
      expect(running.decision).toBeUndefined();
      expect(running.steps[1]?.attempts?.at(-1)).toMatchObject({ attempt: 2, reply: { toAttempt: 1, sameSession: true, followUp: true } });

      mark = updates.length;
      clock.advance(SAMPLE_TICK_MS);
      const answered = await updateOf(updates, mark, ITEM_IDS.findingsReady);
      expect(answered).toMatchObject({ state: "needs_you", decision: { kind: "findings_ready" }, followUps: [{ question: "Did it also fail before?", answer: expect.stringContaining("No:"), newEvidence: [{ what: "no payment timeouts" }] }] });
      expect(answered.decision?.id).not.toBe(FINDINGS_DECISION_ID);

      expect(await client.command({ ...resolve("findings_done"), decisionId: FINDINGS_DECISION_ID })).toMatchObject({ ok: false, error: { code: "stale_decision" } });
      mark = updates.length;
      expect(await client.command({ ...resolve("findings_done"), decisionId: answered.decision!.id })).toEqual({ ok: true, data: null });
      expect(await updateOf(updates, mark, ITEM_IDS.findingsReady)).toMatchObject({ state: "done", outcome: { kind: "done", detail: "Findings delivered." }, followUps: [{ question: "Did it also fail before?" }] });
    });

    it("Stop at the findings ends the item stopped at the findings", async () => {
      const { client, updates } = await sampleEngine();
      expect(await client.command(resolve("stop"))).toEqual({ ok: true, data: null });
      expect(await updateOf(updates, 0, ITEM_IDS.findingsReady)).toMatchObject({ id: ITEM_IDS.findingsReady, state: "stopped", outcome: { kind: "stopped", detail: "Stopped at the findings." } });
    });

    it("a finished Ask answers a follow-up and finishes again by itself, and Stop on a follow-up keeps it done", async () => {
      const { client, clock, updates } = await sampleEngine();
      const done = await item(client, ITEM_IDS.ask);
      expect(done).toMatchObject({ state: "done", outcome: { kind: "done", detail: "Findings delivered." } });
      let mark = updates.length;
      expect(await client.command({ type: "ask_follow_up", itemId: ITEM_IDS.ask, question: "Which routes change?" })).toEqual({ ok: true, data: null });
      expect(await updateOf(updates, mark, ITEM_IDS.ask)).toMatchObject({ state: "running", followUps: [{ question: "Which routes change?" }] });
      expect(await client.command({ type: "ask_follow_up", itemId: ITEM_IDS.ask, question: "Again?" })).toMatchObject({ ok: false, error: { code: "invalid_state" } });
      mark = updates.length;
      clock.advance(SAMPLE_TICK_MS);
      expect(await updateOf(updates, mark, ITEM_IDS.ask)).toMatchObject({ state: "done", outcome: { detail: "Findings delivered." }, followUps: [{ question: "Which routes change?", answer: expect.any(String), newEvidence: [expect.anything()] }] });

      // Another follow-up that is stopped: the item is done again, the question is unanswered.
      mark = updates.length;
      await client.command({ type: "ask_follow_up", itemId: ITEM_IDS.ask, question: "And the tests?" });
      await updateOf(updates, mark, ITEM_IDS.ask);
      mark = updates.length;
      expect(await client.command({ type: "stop_item", itemId: ITEM_IDS.ask })).toEqual({ ok: true, data: null });
      const stopped = await updateOf(updates, mark, ITEM_IDS.ask);
      expect(stopped).toMatchObject({ state: "done", outcome: { kind: "done" } });
      expect(stopped.followUps?.map((followUp) => [followUp.question, followUp.answer !== undefined])).toEqual([["Which routes change?", true], ["And the tests?", false]]);
    });

    it("refuses a follow-up on an item that waits on its findings, one that is not done and an unknown one", async () => {
      const { client } = await sampleEngine();
      for (const itemId of [ITEM_IDS.findingsReady, ITEM_IDS.done, ITEM_IDS.working]) {
        expect(await client.command({ type: "ask_follow_up", itemId, question: "Why?" })).toMatchObject({ ok: false, error: { code: "invalid_state" } });
      }
      expect(await client.command({ type: "ask_follow_up", itemId: "item_00000000-0000-4000-8000-000000000000", question: "Why?" })).toMatchObject({ ok: false, error: { code: "not_found" } });
    });
  });

  it("serves an attempt that changed nothing: no Approve, a blank note is refused, a note runs the step again, and ending stops the item with its worktree removed", async () => {
    const { client, next } = await sampleEngine();
    expect(await item(client, ITEM_IDS.nothingChanged)).toMatchObject({
      state: "needs_you",
      decision: { id: NOTHING_CHANGED_DECISION_ID, kind: "nothing_changed", choices: [{ id: "reply", label: "Send to Local builder" }, { id: "stop", label: "End without a change" }] },
      steps: [{ attempts: [{ result: "no_change" }] }],
    });
    expect(await item(client, ITEM_IDS.nothingChangedEnded)).toMatchObject({ state: "stopped", outcome: { kind: "stopped", detail: "Nothing changed · ended at Change" }, finish: { worktreeRemoved: true } });
    const base = { type: "resolve_decision", itemId: ITEM_IDS.nothingChanged, decisionId: NOTHING_CHANGED_DECISION_ID } as const;
    expect(await client.command({ ...base, choice: "reply", note: "  " })).toMatchObject({ ok: false, error: { code: "invalid_request" } });
    expect(await client.command({ ...base, choice: "approve" })).toMatchObject({ ok: false, error: { code: "invalid_choice" } });
    expect(await client.command({ ...base, choice: "stop" })).toEqual({ ok: true, data: null });
    expect((await next()).item).toMatchObject({ id: ITEM_IDS.nothingChanged, state: "stopped", outcome: { kind: "stopped", detail: "Nothing changed · ended at Change" }, finish: { worktreeRemoved: true } });
  });

  it("a note after an attempt that changed nothing runs the step again with the note", async () => {
    const { client, next } = await sampleEngine();
    expect(await client.command({ type: "resolve_decision", itemId: ITEM_IDS.nothingChanged, decisionId: NOTHING_CHANGED_DECISION_ID, choice: "reply", note: "Speed up the orders list." })).toEqual({ ok: true, data: null });
    expect((await next()).item).toMatchObject({ id: ITEM_IDS.nothingChanged, state: "running", steps: [{ replyNote: "Speed up the orders list.", attempts: [{ result: "no_change" }, { attempt: 2, reply: { toAttempt: 1 } }] }] });
  });

  it("serves what ended items changed: the done item's branch, then the commit Merge made; the failed item's worktree; nothing for others", async () => {
    const { client } = await sampleEngine();
    expect(await client.query({ type: "item_diff", itemId: ITEM_IDS.finished })).toMatchObject({
      ok: true,
      data: { kind: "worktree", worktree: { branch: "tokama/00000011" }, files: [{ path: "src/cart/totals.ts" }, { path: "src/cart/totals.test.ts" }] },
    });
    expect(await client.query({ type: "item_diff", itemId: ITEM_IDS.failed })).toMatchObject({ ok: true, data: { kind: "worktree", files: [{ path: "package.json" }] } });
    expect(await client.query({ type: "item_diff", itemId: ITEM_IDS.done })).toEqual({ ok: true, data: { kind: "none" } });
    // The dependency upgrade's two files are what its `deps` flag counts.
    expect(await client.query({ type: "item_diff", itemId: ITEM_IDS.dependencyUpgrade, flag: "deps" })).toMatchObject({ ok: true, data: { kind: "worktree", files: [{ path: "package.json" }, { path: "pnpm-lock.yaml" }] } });
    expect(await client.query({ type: "item_diff", itemId: ITEM_IDS.dependencyUpgrade, flag: "ci" })).toMatchObject({ ok: true, data: { kind: "worktree", files: [] } });
    expect(await client.query({ type: "item_diff", itemId: ITEM_IDS.quickChange })).toMatchObject({ ok: false, error: { code: "invalid_state" } });

    expect(await client.command({ type: "finish_item", itemId: ITEM_IDS.finished, action: "merge" })).toEqual({ ok: true, data: null });
    const merged = (await item(client, ITEM_IDS.finished)).finish?.merged;
    expect(await client.query({ type: "item_diff", itemId: ITEM_IDS.finished })).toMatchObject({ ok: true, data: { kind: "merged", baseBranch: "main", commit: merged?.commit, files: [{ path: "src/cart/totals.ts" }, { path: "src/cart/totals.test.ts" }] } });
  });

  it("resolve_decision with stop stops the item", async () => {
    const { client, next } = await sampleEngine();
    await client.command({ type: "resolve_decision", itemId: ITEM_IDS.needsYou, decisionId: DECISION_ID, choice: "stop" });
    const { item: stopped } = await next();
    expect(stopped.state).toBe("stopped");
    expect(stopped.steps.map((step) => step.state)).toEqual(["passed", "passed", "passed", "stopped"]);
  });

  it("finish_item opens a made-up pull request at once, then only Discard is left; other items refuse", async () => {
    const { client, next } = await sampleEngine();
    expect(await client.command({ type: "finish_item", itemId: ITEM_IDS.finished, action: "pull_request" })).toEqual({ ok: true, data: null });
    const update = await next();
    expect(update.item).toMatchObject({
      id: ITEM_IDS.finished,
      finish: { pullRequest: { url: "https://github.com/northwind/orders-api/pull/128", state: "open" }, worktreeRemoved: false },
      cardLine: "PR #128 open · github.com/northwind/orders-api/pull/128",
    });
    // The drawer's state read: answered for an item with a pull request, refused for one without.
    expect(await client.command({ type: "refresh_pr_state", itemId: ITEM_IDS.finished })).toEqual({ ok: true, data: null });
    expect(await client.command({ type: "refresh_pr_state", itemId: ITEM_IDS.done })).toMatchObject({ ok: false, error: { code: "invalid_state" } });
    expect(await client.command({ type: "finish_item", itemId: ITEM_IDS.finished, action: "merge" })).toMatchObject({ ok: false, error: { code: "invalid_state" } });
    expect(await client.command({ type: "finish_item", itemId: ITEM_IDS.finished, action: "discard" })).toEqual({ ok: true, data: null });
    expect((await next()).item).toMatchObject({ finish: { worktreeRemoved: true }, cardLine: "discarded" });
    expect(await client.command({ type: "finish_item", itemId: ITEM_IDS.done, action: "discard" })).toMatchObject({ ok: false, error: { code: "invalid_state" } });
    // Any item with a commit reads "discarded", not only the two with a canned diff.
    expect(await client.command({ type: "finish_item", itemId: ITEM_IDS.dependencyUpgrade, action: "discard" })).toEqual({ ok: true, data: null });
    expect((await next()).item).toMatchObject({ id: ITEM_IDS.dependencyUpgrade, finish: { worktreeRemoved: true }, cardLine: "discarded" });
  });

  it("lists the stopped sample item that still has files in the on_disk group and the board counts, until Discard removes them", async () => {
    const { client, next } = await sampleEngine();
    const kept = async () => {
      const board = await client.query({ type: "board" });
      const list = await client.query({ type: "item_list", group: "on_disk", limit: 50 });
      if (!board.ok || !list.ok) throw new Error("the board or the list did not answer");
      return { counted: board.data.counts.reduce((sum, row) => sum + row.stoppedOnDisk, 0), listed: list.data.items.map((listed) => listed.id), total: list.data.total };
    };
    // The failed sample item holds files too, and is not part of this group.
    expect(await kept()).toEqual({ counted: 1, listed: [ITEM_IDS.askReposStopped], total: 1 });
    expect(await client.command({ type: "finish_item", itemId: ITEM_IDS.askReposStopped, action: "discard" })).toEqual({ ok: true, data: null });
    await next();
    expect(await kept()).toEqual({ counted: 0, listed: [], total: 0 });
  });

  it("finish_item discards a failed or stopped sample item with something on disk, once, and refuses the rest of Finish for it", async () => {
    const { client, next } = await sampleEngine();
    expect(await client.command({ type: "finish_item", itemId: ITEM_IDS.askReposStopped, action: "merge" })).toMatchObject({ ok: false, error: { code: "invalid_state" } });
    expect(await client.command({ type: "finish_item", itemId: ITEM_IDS.askReposStopped, action: "discard" })).toEqual({ ok: true, data: null });
    const update = (await next()).item;
    expect(update).toMatchObject({ id: ITEM_IDS.askReposStopped, state: "stopped", finish: { worktreeRemoved: true, readCopiesRemoved: 1 }, cardLine: "stopped by you" });
    expect(update.onDisk).toBeUndefined();
    expect(await client.command({ type: "finish_item", itemId: ITEM_IDS.askReposStopped, action: "discard" })).toMatchObject({ ok: false, error: { code: "invalid_state" } });
    expect(await client.command({ type: "finish_item", itemId: ITEM_IDS.failed, action: "discard" })).toEqual({ ok: true, data: null });
    expect((await next()).item).toMatchObject({ id: ITEM_IDS.failed, finish: { worktreeRemoved: true } });
  });

    it("stop_item stops a running item once, and refuses unknown or ended items", async () => {
    const { client, next } = await sampleEngine();

    expect(await client.command({ type: "stop_item", itemId: ITEM_IDS.working })).toEqual({ ok: true, data: null });
    const update = await next();
    expect(update).toMatchObject({ seq: 0, item: { id: ITEM_IDS.working, state: "stopped" } });
    expect(update.item.steps.map((step) => step.state)).toEqual(["passed", "stopped", "pending", "pending"]);
    expect(itemStage(update.item)).toBe("done");

    expect(await client.command({ type: "stop_item", itemId: ITEM_IDS.working })).toMatchObject({ ok: false, error: { code: "invalid_state" } });
    expect(await client.command({ type: "stop_item", itemId: ITEM_IDS.done })).toMatchObject({ ok: false, error: { code: "invalid_state" } });
    expect(await client.command({ type: "stop_item", itemId: "item_00000000-0000-4000-8000-000000000000" })).toMatchObject({
      ok: false,
      error: { code: "not_found" },
    });

    // A queued item can be stopped too; its event follows the first with no gap.
    await client.command({ type: "stop_item", itemId: ITEM_IDS.queued });
    expect(await next()).toMatchObject({ seq: 1, item: { id: ITEM_IDS.queued, state: "stopped" } });
  });

  it("moves the looping item on the tick the engine was given instead of the default", async () => {
    const { clock, next } = await sampleEngine(1_000);
    clock.advance(1_000);
    const first = await next();
    expect(first).toMatchObject({ item: { id: ITEM_IDS.working, state: "running" } });
    expect(first.item.steps.map((step) => step.state)).toEqual(["passed", "passed", "running", "pending"]);
  });

  it("moves the looping item and started items on each tick, and keeps every stage on the board", async () => {
    const { client, clock, next, updates } = await sampleEngine();
    const needsYou = await item(client, ITEM_IDS.needsYou);

    clock.advance(SAMPLE_TICK_MS - 1);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(updates).toEqual([]);

    // The looping investigation goes from its second step to its third, then to its last...
    clock.advance(1);
    const first = await next();
    // Activity events of the moving agents come in between, so only the item's own update counts.
    expect(first).toMatchObject({ item: { id: ITEM_IDS.working, state: "running" } });
    expect(first.item.steps.map((step) => step.state)).toEqual(["passed", "passed", "running", "pending"]);
    expect(first.item.cardLine).toBe("Find the cause · Local investigator");
    expect(first.item.steps.map((step) => step.detail)).toEqual([
      "scope: checkout, last 30 min",
      "passed in 20 s",
      "runs on Local investigator (qwen3-coder:30b)",
      undefined,
    ]);
    clock.advance(SAMPLE_TICK_MS);
    expect(itemStage((await next()).item)).toBe("review");
    // ...and then starts over instead of finishing.
    clock.advance(SAMPLE_TICK_MS);
    const restarted = await next();
    expect(restarted.item.state).toBe("running");
    expect(restarted.item.steps.map((step) => step.state)).toEqual(["running", "pending", "pending", "pending"]);

    // A started item runs through its steps to done.
    const started = await client.command({ type: "start_item", workflowId: "builtin/quick-change", repoIds: ["inventory-service"], text: "Fix it" });
    if (!started.ok) throw new Error(started.error.message);
    const { itemId } = started.data;
    expect(await next()).toMatchObject({ item: { id: itemId, state: "queued" } });
    for (const state of ["running", "done"]) {
      clock.advance(SAMPLE_TICK_MS);
      await waitFor(() => updates.some((update) => update.item.id === itemId && update.item.state === state), 5_000, state);
      expect((await item(client, itemId)).state).toBe(state);
    }

    // Long after: every stage still has an item, at each point of the loop, and the decision still waits.
    clock.advance(50 * SAMPLE_TICK_MS);
    for (let tick = 0; tick < 4; tick++) {
      clock.advance(SAMPLE_TICK_MS);
      expect(new Set((await board(client)).map(itemStage))).toEqual(new Set(["queued", "working", "review", "done"]));
    }
    expect(await item(client, ITEM_IDS.needsYou)).toEqual(needsYou);
  });

  it("serves each running item's activity: a moving agent, a quiet one, and a long command that is not quiet", async () => {
    const { client, clock } = await sampleEngine();
    const activities: unknown[] = [];
    void (async () => {
      for await (const event of client.events()) if (event.kind === "event" && event.event.type === "item_activity") activities.push(event.event.activity);
    })();
    const activity = async (itemId: string) => {
      const reply = await client.query({ type: "activity", itemId });
      if (!reply.ok) throw new Error(reply.error.message);
      return reply.data.activity;
    };
    expect(await activity(ITEM_IDS.building)).toMatchObject({ stepIndex: 1, attempt: 1, by: "agent", lastAction: { kind: "edit", label: "editing src/orders/list.ts" }, lastEventAt: NOW - 3 * 60_000, toolRunning: null });
    expect(await activity(ITEM_IDS.verifying)).toMatchObject({ by: "tokama", toolRunning: { label: "running pnpm test", startedAt: NOW - 100_000 } });
    expect(await activity(ITEM_IDS.done)).toBeNull();
    expect(await client.query({ type: "activity", itemId: "item_00000000-0000-4000-8000-000000000000" })).toMatchObject({ ok: false, error: { code: "not_found" } });

    // The looping item's agent acts every 2 s, and each action goes out as an event.
    expect(await activity(ITEM_IDS.working)).toMatchObject({ lastAction: { label: "thinking" }, lastEventAt: NOW });
    clock.advance(2_000);
    await waitFor(() => activities.length > 0, 5_000, "an activity event");
    expect(activities[0]).toMatchObject({ itemId: ITEM_IDS.working, stepIndex: 1, lastAction: { kind: "read", label: "reading src/orders/list.ts" }, lastEventAt: NOW + 2_000 });
    clock.advance(4_000);
    await waitFor(() => activities.length > 2, 5_000, "the command");
    expect(activities[2]).toMatchObject({ lastAction: { kind: "run" }, toolRunning: { label: "running pnpm test src/orders/list.test.ts", startedAt: NOW + 6_000 } });

    // A stopped item has no activity any more.
    await client.command({ type: "stop_item", itemId: ITEM_IDS.building });
    expect(await activity(ITEM_IDS.building)).toBeNull();
  });

  it("a started item waits for approval before a cloud step, unless askBeforeCloud is off", async () => {
    const { client, clock, updates } = await sampleEngine();
    const start = (askBeforeCloud: boolean) =>
      client.command({
        type: "start_item",
        workflowId: "builtin/plan-and-build",
        repoIds: ["orders-api"],
        text: "Add rate limits to /orders",
        options: { askBeforeCloud, notify: true },
      });
    const asking = await start(true);
    const silent = await start(false);
    if (!asking.ok || !silent.ok) throw new Error("start failed");

    // Its first step, Plan, sends the repo and diff to Architect: it waits for you.
    clock.advance(SAMPLE_TICK_MS);
    await waitFor(() => updates.some((entry) => entry.item.id === asking.data.itemId && entry.item.state === "needs_you"), 5_000, "needs_you");
    const waiting = await item(client, asking.data.itemId);
    expect(waiting).toMatchObject({ state: "needs_you", cardLine: "needs you · cloud step approval" });
    expect(waiting.steps[0]).toMatchObject({ state: "needs_you", detail: "waits for your approval of the cloud step" });
    expect(waiting.decision).toMatchObject({ stepIndex: 0, question: "Send the repo and the diff to Architect on opus?" });
    expect(waiting.decision?.summaryText).toBe("Request: Add rate limits to /orders\nRepos: orders-api");
    expect((await item(client, silent.data.itemId)).steps[0]).toMatchObject({ state: "running", detail: "runs on Architect (opus)" });

    // A waiting item does not move until you decide.
    clock.advance(3 * SAMPLE_TICK_MS);
    expect((await item(client, asking.data.itemId)).state).toBe("needs_you");
    const decisionId = waiting.decision?.id ?? "";
    expect(await client.command({ type: "resolve_decision", itemId: asking.data.itemId, decisionId, choice: "approve" })).toEqual({ ok: true, data: null });
    expect((await item(client, asking.data.itemId)).steps[0]?.state).toBe("running");
  });

  it("suggests a workflow from the New work text", async () => {
    const { client } = await sampleEngine();
    const suggest = async (text: string) => {
      const reply = await client.query({ type: "suggest_workflow", text });
      if (!reply.ok) throw new Error(reply.error.message);
      return reply.data.workflowId;
    };
    expect(await suggest("Slow query on order_items at peak")).toBe("builtin/db-slow-query");
    expect(await suggest("Alert: 5xx on checkout")).toBe("builtin/emergency-investigator");
    expect(await suggest("Change the rounding in invoice totals")).toBe("builtin/quick-change");
    expect(await suggest("Please review my branch")).toBe("builtin/review-only");
  });
});

describe("sample history", () => {
  it("lists a long history in pages, and searches workflow and agent names of the sample setup", async () => {
    const dir = tempEngineDir(cleanups);
    const started = await startEngine({ dir, sample: true, sampleHistory: 200, clock: manualClock(NOW) });
    if (!started.ok) throw new Error(started.error.message);
    cleanups.push(() => started.value.close());
    const connected = await connect({ dir, lockPath: started.value.endpoint.lockPath, startTimeoutMs: 2_000 });
    if (!connected.ok) throw new Error(connected.error.message);
    cleanups.push(() => connected.value.close());
    const client = connected.value;

    const history = sampleHistory(NOW, 200);
    const historyDone = history.filter((item) => item.state === "done").length;
    const first = await client.query({ type: "item_list", group: "done", limit: 50 });
    if (!first.ok) throw new Error(first.error.message);
    // The sample's own done items (today) and the history's.
    expect(first.data.total).toBeGreaterThanOrEqual(historyDone);
    expect(first.data.items).toHaveLength(50);
    expect(first.data.nextCursor).not.toBeNull();
    const next = await client.query({ type: "item_list", group: "done", limit: 50, before: first.data.nextCursor! });
    expect(next.ok && next.data.items[0]!.createdAt).toBeLessThanOrEqual(first.data.items.at(-1)!.createdAt);

    // "Quick change" is a workflow name; "orders builder" an agent name (Plan and build's Build step).
    const byWorkflow = await client.query({ type: "item_list", group: "done", q: "quick change", limit: 1000 });
    expect(byWorkflow.ok && byWorkflow.data.items.length > 0 && byWorkflow.data.items.every((item) => item.workflowId === "builtin/quick-change")).toBe(true);
    const byAgent = await client.query({ type: "item_list", group: "failed", q: "Orders BUILDER", limit: 1000 });
    expect(byAgent.ok && byAgent.data.items.length > 0 && byAgent.data.items.every((item) => item.steps.some((step) => step.agentId === "orders-builder"))).toBe(true);
    const one = await client.query({ type: "item_list", group: "done", q: "(#12)", limit: 50 });
    expect(one.ok && one.data.items.map((item) => item.title)).toEqual([history[11]!.title]);
  });

  it("serves only the history, with nothing open, when asked to leave out the sample's own items", async () => {
    const dir = tempEngineDir(cleanups);
    const started = await startEngine({ dir, sample: true, sampleHistory: 200, sampleHistoryOnly: true, clock: manualClock(NOW) });
    if (!started.ok) throw new Error(started.error.message);
    cleanups.push(() => started.value.close());
    const connected = await connect({ dir, lockPath: started.value.endpoint.lockPath, startTimeoutMs: 2_000 });
    if (!connected.ok) throw new Error(connected.error.message);
    cleanups.push(() => connected.value.close());

    const reply = await connected.value.query({ type: "board" });
    if (!reply.ok) throw new Error(reply.error.message);
    expect(reply.data.items).toEqual([]);
    const finished = reply.data.counts.reduce((sum, row) => sum + row.done + row.failed + row.stopped, 0);
    expect(finished).toBe(200);
  });
});
