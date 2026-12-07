import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { systemClock } from "../../kernel/clock/index.js";
import { createGit } from "../../kernel/git/index.js";
import { createProcessRunner } from "../../kernel/process/index.js";
import type { ProcessTable } from "../../kernel/process/leftover.js";
import { HostIdSchema, WorkflowRecordSchema, type AgentId, type AiCliId, type ItemId, type StoredItem, type WorkflowRecord } from "../../kernel/schemas/index.js";
import type { Agent } from "../config/index.js";
import { ItemStore } from "../items/index.js";
import { scratchRootOf } from "../worktrees/index.js";
import { createRunLoop, type RunLoop } from "./index.js";
import { fakeRuntime, says, type FakeRuntime } from "./testing/fake-runtime.js";

// The inputs a workflow asks for at Start: checked before an item is made, kept in its log, and
// given to each step that names one as a data block of its own.

const SLOW = { timeout: 60_000 };
const HOST = HostIdSchema.parse("host_0190a000-0000-7000-8000-000000000001");
const BOOT = Date.UTC(2026, 10, 1);
const table: ProcessTable = { list: async () => [], bootTime: () => BOOT, signalGroup: () => undefined };

let root: string;
let tokamaHome: string;
let store: ItemStore;

const agentOn = (cliId: AiCliId): Agent => ({ id: "analyst" as AgentId, name: "Analyst", cliId, model: "m", limits: { edit: true, shell: false, web: false }, role: "You are Analyst.", owner: { kind: "personal" } }) as Agent;

const INPUTS = [
  { id: "environment", label: "Environment", type: "choice", options: ["prod", "staging"], required: true },
  { id: "ticket", label: "Ticket id", type: "line", required: false },
  { id: "alert", label: "Alert", type: "text", required: true },
];

/** A workflow with no repo and three inputs; the first step names the alert and the environment, the second only the environment. */
const workflow = (inputs: unknown[] = INPUTS): WorkflowRecord =>
  WorkflowRecordSchema.parse({
    schemaVersion: 4,
    ref: "personal/incident",
    id: "incident",
    source: { kind: "personal" },
    name: "Incident",
    uses: { repos: { named: [] }, connections: [] },
    start: { needs: ["text"], askBeforeCloud: false, notify: false },
    inputs,
    finish: ["findings"],
    steps: [
      { id: "gather", name: "Gather", agentId: "analyst", instructions: { text: "Read {{ inputs.alert }} from {{ inputs.environment }}." }, doneWhen: "agent finishes", ifFailed: { action: "ask" }, maxAttempts: 1, data: "results", connections: [], sees: [] },
      { id: "write", name: "Write", agentId: "analyst", instructions: { text: "Write up what happened in {{ inputs.environment }}. Ticket: {{ inputs.ticket }}." }, doneWhen: "agent finishes", ifFailed: { action: "ask" }, maxAttempts: 1, data: "results", connections: [], sees: [] },
    ],
  });

function engine(runtime: FakeRuntime, cliId: AiCliId = "claude-code"): RunLoop {
  const runner = createProcessRunner({ parentEnv: { PATH: process.env["PATH"], HOME: root } });
  return createRunLoop({
    store,
    git: createGit({ runner }),
    runner,
    clock: systemClock,
    processes: table,
    repo: () => undefined,
    scratchRoot: scratchRootOf(tokamaHome),
    agent: () => agentOn(cliId),
    runtime: () => runtime,
    guard: { turnCap: 150, repeatLimit: 6, idleMs: 0, silentMs: 0, toolSilentMs: 0, timeoutMs: 60_000 },
    recoveryGraceMs: 0,
  });
}

const GIVEN = { environment: "prod", alert: "p95 1.8s on /orders\nsecond line", ticket: "  NW-1042  " };
const item = (id: ItemId): StoredItem => store.get(id)!;

async function started(loop: RunLoop, inputs: Record<string, string> | undefined, flow = workflow()) {
  const result = await loop.startItem({ workflow: flow, text: "Checkout is slow.", ...(inputs !== undefined && { inputs }) });
  if (result.ok) await loop.settled(result.value);
  return result;
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "tokama-inputs-")));
  tokamaHome = join(root, ".tokama");
  mkdirSync(tokamaHome);
  store = ItemStore.open({ home: tokamaHome, hostId: HOST, clock: systemClock }).store;
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("starting an item with inputs", () => {
  it.each<AiCliId>(["claude-code", "codex-cli"])("gives each step that names an input the input as its own data block, on %s", SLOW, async (cliId) => {
    const runtime = fakeRuntime([says("Gathered.\nHEADLINE: Gathered."), says("Written.\nHEADLINE: Written.")]);
    const result = await started(engine(runtime, cliId), GIVEN);
    if (!result.ok) throw new Error(result.error.message);
    expect(item(result.value).outcome).toMatchObject({ kind: "done" });
    const [gather, write] = runtime.calls.map((call) => call.request.prompt);
    const mark = /mark ([0-9a-f]{32})/.exec(gather!)![1]!;
    expect(gather).toContain(`<<<tokama-data name="inputs.alert" mark="${mark}"\np95 1.8s on /orders\nsecond line\ntokama-data-end mark="${mark}">>>`);
    expect(gather).toContain(`<<<tokama-data name="inputs.environment" mark="${mark}"\nprod\ntokama-data-end mark="${mark}">>>`);
    // The step names no ticket, so it does not get it.
    expect(gather).not.toContain("NW-1042");
    const writeMark = /mark ([0-9a-f]{32})/.exec(write!)![1]!;
    expect(write).toContain(`<<<tokama-data name="inputs.environment" mark="${writeMark}"\nprod\ntokama-data-end mark="${writeMark}">>>`);
    expect(write).toContain(`<<<tokama-data name="inputs.ticket" mark="${writeMark}"\nNW-1042\ntokama-data-end mark="${writeMark}">>>`);
    expect(write).not.toContain("p95 1.8s");
    // Never spliced into the sentence of the instructions.
    expect(gather).not.toContain("Read p95");
    expect(gather).not.toContain("from prod.");
  });

  it("keeps the values in the first line of the item's log, with a one-line value trimmed, and in the stored item", SLOW, async () => {
    const runtime = fakeRuntime([says("Done.\nHEADLINE: Done.")]);
    const result = await started(engine(runtime), GIVEN);
    if (!result.ok) throw new Error(result.error.message);
    const kept = { environment: "prod", alert: "p95 1.8s on /orders\nsecond line", ticket: "NW-1042" };
    expect(item(result.value).inputs).toEqual(kept);
    const first = JSON.parse(readFileSync(join(store.itemDir(result.value), "events.jsonl"), "utf8").split("\n")[0]!) as { type: string; inputs: unknown; text: string };
    expect(first).toMatchObject({ type: "item_created", text: "Checkout is slow.", inputs: kept });
    // An engine that starts again reads them back.
    expect(ItemStore.open({ home: tokamaHome, hostId: HOST, clock: systemClock }).store.get(result.value)?.inputs).toEqual(kept);
  });

  it("gives an optional input that was left empty an empty block that says so, and keeps no value for it", SLOW, async () => {
    const runtime = fakeRuntime([says("Gathered.\nHEADLINE: Gathered."), says("Written.\nHEADLINE: Written.")]);
    const result = await started(engine(runtime), { environment: "staging", alert: "Disk full", ticket: "   " });
    if (!result.ok) throw new Error(result.error.message);
    expect(item(result.value).inputs).toEqual({ environment: "staging", alert: "Disk full" });
    const write = runtime.calls[1]!.request.prompt;
    expect(write).toMatch(/<<<tokama-data name="inputs.ticket" mark="[0-9a-f]{32}" note="\(not given\)"\ntokama-data-end/);
  });

  it("makes no item and calls no agent for a refusal, and the message names the input", SLOW, async () => {
    const runtime = fakeRuntime([says("never")]);
    const loop = engine(runtime);
    const refused = async (inputs: Record<string, string> | undefined) => {
      const result = await started(loop, inputs);
      if (result.ok) throw new Error("expected a refusal");
      expect(result.error.code).toBe("invalid_request");
      return result.error.message;
    };
    expect(await refused({ alert: "x" })).toBe('The input "Environment" is required: give it a value.');
    expect(await refused({ environment: "prod", alert: "  " })).toBe('The input "Alert" is required: give it a value.');
    expect(await refused(undefined)).toBe('The input "Environment" is required: give it a value.');
    expect(await refused({ environment: "dev", alert: "x" })).toBe('The input "Environment" must be one of: prod, staging.');
    expect(await refused({ environment: "prod", alert: "x", other: "x" })).toBe('This workflow has no input "other". Its inputs are environment, ticket, alert.');
    expect(await refused({ environment: "prod", alert: "x", ticket: "a\nb" })).toBe('The input "Ticket id" must be one line with no control characters.');
    expect(await refused({ environment: "prod", alert: "x", ticket: "t".repeat(201) })).toBe('The input "Ticket id" is longer than 200 characters.');
    expect(await refused({ environment: "prod", alert: "a".repeat(64 * 1024 + 1) })).toBe('The input "Alert" is longer than 64 KiB.');
    expect(await refused({ environment: "prod", alert: "a\u0000b" })).toContain('The input "Alert" has a control character on line 1');
    expect(store.list()).toEqual([]);
    expect(runtime.calls).toHaveLength(0);
  });

  it("takes the largest values it allows, ten inputs of 64 KiB, and runs on them", SLOW, async () => {
    const many = Array.from({ length: 10 }, (_, i) => ({ id: `part-${i}`, label: `Part ${i}`, type: "text", required: true }));
    const flow = workflow(many);
    const refs = many.map((input) => `{{ inputs.${input.id} }}`).join(" ");
    const big = WorkflowRecordSchema.parse({ ...flow, steps: [{ ...flow.steps[0]!, instructions: { text: `Read ${refs}.` } }] });
    const values = Object.fromEntries(many.map((input, i) => [input.id, `${i}`.repeat(64 * 1024)]));
    const runtime = fakeRuntime([says("Done.\nHEADLINE: Done.")]);
    const result = await started(engine(runtime), values, big);
    if (!result.ok) throw new Error(result.error.message);
    expect(item(result.value).outcome).toMatchObject({ kind: "done" });
    expect(item(result.value).inputs).toEqual(values);
    expect(runtime.calls[0]!.request.prompt.length).toBeGreaterThan(640 * 1024);
  });

  it("leaves a workflow with no inputs exactly as it was: no field in the log, and values for it are refused", SLOW, async () => {
    const plain = WorkflowRecordSchema.parse({ ...workflow([]), steps: [{ ...workflow().steps[0]!, instructions: { text: "Look at the text." } }] });
    const runtime = fakeRuntime([says("Done.\nHEADLINE: Done.")]);
    const result = await started(engine(runtime), undefined, plain);
    if (!result.ok) throw new Error(result.error.message);
    expect(item(result.value).inputs).toBeUndefined();
    expect(readFileSync(join(store.itemDir(result.value), "events.jsonl"), "utf8").split("\n")[0]).not.toContain('"inputs":{');
    expect(runtime.calls[0]!.request.prompt).not.toContain("inputs.");
    const refused = await started(engine(runtime), { ticket: "NW-1" }, plain);
    expect(refused.ok ? "" : refused.error.message).toBe('This workflow has no input "ticket". This workflow takes no inputs.');
  });
});
