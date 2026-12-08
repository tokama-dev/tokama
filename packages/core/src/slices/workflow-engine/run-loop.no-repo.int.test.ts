import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { systemClock } from "../../kernel/clock/index.js";
import { createGit } from "../../kernel/git/index.js";
import { createProcessRunner } from "../../kernel/process/index.js";
import type { ProcessTable } from "../../kernel/process/leftover.js";
import { HostIdSchema, WorkflowRecordSchema, type AgentId, type ItemId, type StoredItem, type WorkflowRecord } from "../../kernel/schemas/index.js";
import type { Agent } from "../config/index.js";
import { ItemStore, openDecisions } from "../items/index.js";
import { scratchPath, scratchRootOf } from "../worktrees/index.js";
import { createRunLoop, type RunLoop, type RunLoopDeps } from "./index.js";
import { edits, fakeRuntime, hangs, says, type FakeRuntime } from "./testing/fake-runtime.js";

// Items with no repo: a scratch folder is the call's folder, nothing is committed, and Discard removes it.

const SLOW = { timeout: 60_000 };
const HOST = HostIdSchema.parse("host_0190a000-0000-7000-8000-000000000001");
const BOOT = Date.UTC(2026, 10, 1);
const table: ProcessTable = { list: async () => [], bootTime: () => BOOT, signalGroup: () => undefined };

let root: string;
let tokamaHome: string;
let scratchRoot: string;
let store: ItemStore;

const agent: Agent = { id: "analyst" as AgentId, name: "Analyst", cliId: "claude-code", model: "m", limits: { edit: true, shell: false, web: false }, role: "You are Analyst.", owner: { kind: "personal" } } as Agent;

/** A personal workflow with no `uses.repos`: it uses no repo. `doneWhen` and `finish` change per test. */
const noRepo = (doneWhen: "agent finishes" | "you approve" = "agent finishes", finish: readonly string[] = ["findings"]): WorkflowRecord =>
  WorkflowRecordSchema.parse({
    schemaVersion: 4,
    ref: "personal/notes",
    id: "notes",
    source: { kind: "personal" },
    name: "Notes",
    uses: { repos: { named: [] }, connections: [] },
    start: { needs: ["text"], askBeforeCloud: false, notify: false },
    finish,
    steps: [{ id: "look", name: "Look", agentId: "analyst", instructions: { text: "Look at the text." }, doneWhen, ifFailed: { action: "ask" }, maxAttempts: 1, data: "results", connections: [], sees: [] }],
  });

function engine(runtime: FakeRuntime, overrides: Partial<RunLoopDeps> = {}, withScratch = true): RunLoop {
  const runner = createProcessRunner({ parentEnv: { PATH: process.env["PATH"], HOME: root } });
  return createRunLoop({
    store,
    git: createGit({ runner }),
    runner,
    clock: systemClock,
    processes: table,
    repo: () => undefined,
    ...(withScratch && { scratchRoot }),
    agent: () => agent,
    runtime: () => runtime,
    guard: { turnCap: 150, repeatLimit: 6, idleMs: 0, silentMs: 0, toolSilentMs: 0, timeoutMs: 60_000 },
    recoveryGraceMs: 0,
    ...overrides,
  });
}

async function start(loop: RunLoop, workflow = noRepo()): Promise<ItemId> {
  const started = await loop.startItem({ workflow, text: "Why did checkout slow down?" });
  if (!started.ok) throw new Error(started.error.message);
  await loop.settled(started.value);
  return started.value;
}

const item = (id: ItemId): StoredItem => store.get(id)!;
const folderOf = (id: ItemId) => scratchPath(scratchRoot, id);

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "tokama-norepo-")));
  tokamaHome = join(root, ".tokama");
  scratchRoot = scratchRootOf(tokamaHome);
  mkdirSync(tokamaHome);
  store = ItemStore.open({ home: tokamaHome, hostId: HOST, clock: systemClock }).store;
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("an item with no repo", () => {
  it("runs its agent in a scratch folder beside the home folder, and ends with findings", SLOW, async () => {
    const runtime = fakeRuntime([says("Checkout waits on the cache.\nHEADLINE: Checkout waits on the cache.")]);
    const id = await start(engine(runtime));
    expect(item(id).outcome).toMatchObject({ kind: "done" });
    const call = runtime.calls[0]!.request;
    expect(call.cwd).toBe(folderOf(id));
    // Beside the home folder, never inside it: agents are denied inside the home folder.
    expect(call.cwd.startsWith(`${tokamaHome}/`)).toBe(false);
    expect(call.cwd.startsWith(tokamaHome)).toBe(true);
    expect(call).not.toHaveProperty("repoPath");
    expect(lstatSync(call.cwd).mode & 0o777).toBe(0o700);
    const done = item(id);
    expect(done.workFolder).toBe("scratch");
    expect(done.repoIds).toEqual([]);
    expect(done.worktrees).toEqual([]);
    expect(done.outcome).toMatchObject({ kind: "done", detail: "Findings delivered." });
    expect(done.outcome?.commits).toBeUndefined();
    expect(done.steps[0]!.attempts[0]!.said).toMatchObject({ headline: "Checkout waits on the cache." });
  });

  it("keeps the idle guard from stopping a scratch call: it has no file snapshot to judge idleness by", SLOW, async () => {
    const slow = async function* (call: { signal: AbortSignal }) {
      yield { type: "turn" as const };
      await new Promise((resolve) => setTimeout(resolve, 600));
      yield { type: "text" as const, text: "Slow but done.\nHEADLINE: Slow but done." };
      yield { type: "end" as const, outcome: call.signal.aborted ? ("aborted" as const) : ("completed" as const), usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
    };
    const id = await start(engine(fakeRuntime([slow]), { guard: { turnCap: 150, repeatLimit: 6, idleMs: 100, silentMs: 0, toolSilentMs: 0, timeoutMs: 60_000 } }));
    expect(item(id).outcome).toMatchObject({ kind: "done", detail: "Findings delivered." });
  });

  it("keeps the files an agent wrote until Discard, then leaves no folder", SLOW, async () => {
    const loop = engine(fakeRuntime([edits({ "notes/timeline.md": "12:01 spike\n" }, "Done.\nHEADLINE: Spike at 12:01.")]));
    const id = await start(loop);
    expect(readFileSync(join(folderOf(id), "notes", "timeline.md"), "utf8")).toBe("12:01 spike\n");
    expect(await loop.itemDiff(id)).toEqual({ ok: true, value: { kind: "none" } });
    expect(await loop.itemTreePath(id)).toEqual({ ok: true, value: { path: folderOf(id), where: "worktree" } });
    expect((await loop.finishItem(id, "merge")).ok).toBe(false);
    expect((await loop.finishItem(id, "pull_request")).ok).toBe(false);
    expect((await loop.finishItem(id, "discard")).ok).toBe(true);
    await loop.settled(id);
    expect(item(id).finish).toMatchObject({ worktreeRemoved: true });
    expect(existsSync(folderOf(id))).toBe(false);
    // A second Discard has nothing left to remove.
    expect(await loop.finishItem(id, "discard")).toMatchObject({ ok: false, error: { code: "invalid_state" } });
  });

  it("waits on you approve, and the question carries no tree", SLOW, async () => {
    const loop = engine(fakeRuntime([says("Draft ready.")]));
    const id = await start(loop, noRepo("you approve", ["document"]));
    expect(item(id).state).toBe("needs_you");
    const open = openDecisions(item(id));
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({ kind: "plan_approval", stepId: "look" });
    expect(open[0]!.tree).toBeUndefined();
    // No end without a Discard to follow it: "no action needed" is not offered, so it is refused.
    expect(open[0]!.choices.map((choice) => choice.id)).toEqual(["approve", "request_changes", "stop"]);
    expect((await loop.resolveDecision(id, open[0]!.id, "no_action_needed")).ok).toBe(false);
    expect((await loop.resolveDecision(id, open[0]!.id, "approve")).ok).toBe(true);
    await loop.settled(id);
    expect(item(id).outcome).toMatchObject({ kind: "done" });
    expect(item(id).worktrees).toEqual([]);
  });

  it("a findings workflow that waits on you approve asks about the findings and ends done on Done", SLOW, async () => {
    const loop = engine(fakeRuntime([says("Cache miss storm.\nHEADLINE: Cache miss storm.")]));
    const id = await start(loop, noRepo("you approve"));
    const open = openDecisions(item(id));
    expect(open[0]).toMatchObject({ kind: "findings_ready", stepId: "look" });
    expect((await loop.resolveDecision(id, open[0]!.id, "findings_done")).ok).toBe(true);
    await loop.settled(id);
    expect(item(id).outcome).toMatchObject({ kind: "done", detail: "Findings delivered." });
    // The item has no worktree to make again, so a follow-up after the end is refused.
    expect(await loop.askFollowUp(id, "And the second spike?")).toMatchObject({ ok: false, error: { code: "invalid_state" } });
  });

  it("stops: the folder stays, the item counts as still on disk, and Discard removes it", SLOW, async () => {
    let running!: () => void;
    const underWay = new Promise<void>((resolve) => (running = resolve));
    const loop = engine(fakeRuntime([hangs(() => running())]));
    const started = await loop.startItem({ workflow: noRepo(), text: "Why did checkout slow down?" });
    if (!started.ok) throw new Error(started.error.message);
    await underWay;
    writeFileSync(join(folderOf(started.value), "half.txt"), "partial\n");
    expect((await loop.stopItem(started.value)).ok).toBe(true);
    await loop.settled(started.value);
    expect(item(started.value).outcome?.kind).toBe("stopped");
    expect(existsSync(join(folderOf(started.value), "half.txt"))).toBe(true);
    expect((await loop.finishItem(started.value, "discard")).ok).toBe(true);
    await loop.settled(started.value);
    expect(existsSync(folderOf(started.value))).toBe(false);
  });

  it("refuses Discard while the item has not ended, and when the engine has no scratch folder set up", SLOW, async () => {
    let running!: () => void;
    const underWay = new Promise<void>((resolve) => (running = resolve));
    const loop = engine(fakeRuntime([hangs(() => running())]));
    const started = await loop.startItem({ workflow: noRepo(), text: "Why did checkout slow down?" });
    if (!started.ok) throw new Error(started.error.message);
    await underWay;
    expect(await loop.finishItem(started.value, "discard")).toMatchObject({ ok: false, error: { code: "invalid_state", message: "Only a done, stopped or failed item can be discarded." } });
    expect(existsSync(folderOf(started.value))).toBe(true);
    expect((await loop.stopItem(started.value)).ok).toBe(true);
    await loop.settled(started.value);
    await loop.close();
    const bare = engine(fakeRuntime([says("x")]), {}, false);
    await bare.ready;
    expect(await bare.finishItem(started.value, "discard")).toMatchObject({ ok: false, error: { code: "invalid_state", message: "This engine has no scratch folder set up." } });
    expect(existsSync(folderOf(started.value))).toBe(true);
  });

  it("goes on after a restart in the middle of a step, in the same folder", SLOW, async () => {
    let running!: () => void;
    const underWay = new Promise<void>((resolve) => (running = resolve));
    const first = engine(fakeRuntime([hangs(() => running())]));
    const started = await first.startItem({ workflow: noRepo(), text: "Why did checkout slow down?" });
    if (!started.ok) throw new Error(started.error.message);
    await underWay;
    writeFileSync(join(folderOf(started.value), "before.txt"), "kept\n");
    await first.close();
    // A new engine on the same store: the step was open, so it asks to retry; the folder is untouched.
    const second = engine(fakeRuntime([says("Found it.\nHEADLINE: Found it.")]));
    await second.ready;
    await second.settled(started.value);
    expect(existsSync(join(folderOf(started.value), "before.txt"))).toBe(true);
    const open = openDecisions(item(started.value));
    expect(open).toHaveLength(1);
    expect((await second.resolveDecision(started.value, open[0]!.id, "retry_step")).ok).toBe(true);
    await second.settled(started.value);
    expect(item(started.value).outcome?.kind).toBe("done");
    expect(existsSync(join(folderOf(started.value), "before.txt"))).toBe(true);
  });

  it("refuses to start when the workflow needs a repo, reads a repo, or asks to commit by itself", SLOW, async () => {
    const loop = engine(fakeRuntime([says("x")]));
    const needsRepo = WorkflowRecordSchema.parse({ ...noRepo(), uses: { repos: { picked: "edit", named: [] }, connections: [] }, start: { needs: ["text", "repo"], askBeforeCloud: false, notify: false }, finish: ["commit"] });
    expect(await loop.startItem({ workflow: needsRepo, text: "Fix it" })).toMatchObject({ ok: false, error: { code: "invalid_request", message: "Notes needs a repo." } });
    expect(await loop.startItem({ workflow: noRepo(), text: "Look", reads: [{ repoId: "orders-api" as never, baseBranch: "main", commit: "a".repeat(40) }] })).toMatchObject({ ok: false, error: { code: "reads_not_allowed" } });
    expect(await loop.startItem({ workflow: noRepo(), text: "Look", commitByItself: true })).toMatchObject({ ok: false, error: { code: "invalid_request" } });
    const fromRepo = WorkflowRecordSchema.parse({ ...noRepo(), ref: "orders-api/notes", source: { kind: "repo", repoId: "orders-api", file: ".tokama/workflows/notes.yaml" } });
    expect(await loop.startItem({ workflow: fromRepo, text: "Look" })).toMatchObject({ ok: false, error: { code: "invalid_request", message: "orders-api/notes belongs to repo orders-api and runs only there." } });
    const bare = engine(fakeRuntime([says("x")]), {}, false);
    expect(await bare.startItem({ workflow: noRepo(), text: "Look" })).toMatchObject({ ok: false, error: { code: "invalid_state" } });
  });

  it("a symlink in the place of the folder stops the item and nothing is written through it", SLOW, async () => {
    const outside = join(root, "elsewhere");
    mkdirSync(outside);
    mkdirSync(scratchRoot, { mode: 0o700 });
    const runtime = fakeRuntime([edits({ "leak.txt": "x" })]);
    const loop = engine(runtime);
    const created = store.create({ workflow: noRepo(), workFolder: "scratch", title: "Look", text: "Look", repoIds: [] });
    if (!created.ok) throw new Error(created.error.message);
    const { symlinkSync } = await import("node:fs");
    symlinkSync(outside, folderOf(created.value.id));
    await loop.ready;
    await loop.settled(created.value.id);
    expect(runtime.calls).toHaveLength(0);
    expect(existsSync(join(outside, "leak.txt"))).toBe(false);
    expect(item(created.value.id).state).not.toBe("done");
    expect(openDecisions(item(created.value.id))[0]).toMatchObject({ kind: "run_failure", detail: expect.stringContaining("Cannot make the item's scratch folder") });
    // Discard refuses to follow the link, and the folder it points to stays.
    expect(item(created.value.id).outcome).toBeUndefined();
    expect(await loop.finishItem(created.value.id, "discard")).toMatchObject({ ok: false, error: { code: "invalid_state" } });
  });

  describe("an agent's question", () => {
    const ASKING = "I cannot tell which service.\nHEADLINE: Need an answer.\nASK: Which service? | pick | orders-api | checkout-web";
    const FOUND = "Found it.\nHEADLINE: Found it.";

    it.each([
      ["agent finishes", noRepo("agent finishes")],
      ["you approve", noRepo("you approve", ["document"])],
      ["the findings step (agent finishes)", noRepo("agent finishes", ["findings"])],
      ["the findings step (you approve)", noRepo("you approve", ["findings"])],
    ])("is asked as a question with buttons on a step that is %s, and the reply runs the next call in the same folder", SLOW, async (_name, workflow) => {
      const runtime = fakeRuntime([says(ASKING), says(FOUND)]);
      const loop = engine(runtime);
      const id = await start(loop, workflow);
      expect(item(id).state).toBe("needs_you");
      const open = openDecisions(item(id));
      expect(open).toHaveLength(1);
      expect(open[0]).toMatchObject({ kind: "agent_question", stepId: "look", asks: { questions: [{ title: "Which service?", options: ["orders-api", "checkout-web"] }] } });
      expect(open[0]!.choices.map((choice) => choice.id)).toEqual(["reply", "stop"]);
      expect(runtime.calls[0]!.request.prompt).toContain("ASK:");
      // The question uses no attempt: this step allows one.
      expect((await loop.resolveDecision(id, open[0]!.id, "reply", "orders-api")).ok).toBe(true);
      await loop.settled(id);
      expect(runtime.calls).toHaveLength(2);
      expect(runtime.calls[1]!.request.cwd).toBe(folderOf(id));
      expect(runtime.calls[1]!.request.prompt).toContain("orders-api");
      expect(item(id).steps[0]!.attempts.map((attempt) => attempt.result)).toEqual(["asked", expect.stringMatching(/passed/)]);
    });

    it("ends the item as stopped when the question is left unanswered", SLOW, async () => {
      const loop = engine(fakeRuntime([says(ASKING)]));
      const id = await start(loop);
      expect((await loop.resolveDecision(id, openDecisions(item(id))[0]!.id, "stop")).ok).toBe(true);
      await loop.settled(id);
      expect(item(id).outcome?.kind).toBe("stopped");
    });
  });

  describe("no action needed", () => {
    it("is not offered at the attempt limit, so every ended item can be discarded", SLOW, async () => {
      const loop = engine(fakeRuntime([says("Draft ready.")]));
      const id = await start(loop, noRepo("you approve", ["document"]));
      const approval = openDecisions(item(id))[0]!;
      expect((await loop.resolveDecision(id, approval.id, "request_changes", "Shorter.")).ok).toBe(true);
      await loop.settled(id);
      const limit = openDecisions(item(id))[0]!;
      expect(limit).toMatchObject({ kind: "after_failure", stepId: "look" });
      expect(limit.choices.map((choice) => choice.id)).toEqual(["one_more_attempt", "stop"]);
      expect((await loop.resolveDecision(id, limit.id, "no_action_needed")).ok).toBe(false);
      expect((await loop.resolveDecision(id, limit.id, "stop")).ok).toBe(true);
      await loop.settled(id);
      expect((await loop.finishItem(id, "discard")).ok).toBe(true);
      await loop.settled(id);
      expect(existsSync(folderOf(id))).toBe(false);
    });

    it("is still discarded when an item that ended with it is on file", SLOW, async () => {
      const loop = engine(fakeRuntime([says("x")]));
      const created = store.create({ workflow: noRepo(), workFolder: "scratch", title: "Look", text: "Look", repoIds: [] });
      if (!created.ok) throw new Error(created.error.message);
      const id = created.value.id;
      mkdirSync(scratchRoot, { mode: 0o700 });
      mkdirSync(folderOf(id), { mode: 0o700 });
      store.append(id, [{ type: "item_ended", outcome: "no_action_needed", detail: "Ended: no action needed." }]);
      expect((await loop.finishItem(id, "discard")).ok).toBe(true);
      await loop.settled(id);
      expect(existsSync(folderOf(id))).toBe(false);
    });
  });

  describe("the scratch folder before each attempt", () => {
    const twice = (): WorkflowRecord => {
      const base = noRepo("you approve", ["document"]);
      return WorkflowRecordSchema.parse({ ...base, steps: [{ ...base.steps[0]!, maxAttempts: 2 }] });
    };

    it("makes a folder that was deleted since the last attempt again", SLOW, async () => {
      const runtime = fakeRuntime([says("Draft ready."), says("Shorter draft.")]);
      const loop = engine(runtime);
      const id = await start(loop, twice());
      rmSync(folderOf(id), { recursive: true });
      expect((await loop.resolveDecision(id, openDecisions(item(id))[0]!.id, "request_changes", "Shorter.")).ok).toBe(true);
      await loop.settled(id);
      expect(runtime.calls).toHaveLength(2);
      expect(runtime.calls[1]!.request.cwd).toBe(folderOf(id));
      expect(lstatSync(folderOf(id)).mode & 0o777).toBe(0o700);
      expect(openDecisions(item(id))[0]).toMatchObject({ kind: "plan_approval" });
    });

    it("refuses a link put in its place after the first attempt, and nothing is written through it", SLOW, async () => {
      const outside = join(root, "elsewhere");
      mkdirSync(outside);
      const runtime = fakeRuntime([says("Draft ready."), edits({ "leak.txt": "x" })]);
      const loop = engine(runtime);
      const id = await start(loop, twice());
      rmSync(folderOf(id), { recursive: true });
      symlinkSync(outside, folderOf(id));
      expect((await loop.resolveDecision(id, openDecisions(item(id))[0]!.id, "request_changes", "Shorter.")).ok).toBe(true);
      await loop.settled(id);
      expect(runtime.calls).toHaveLength(1);
      expect(existsSync(join(outside, "leak.txt"))).toBe(false);
      expect(openDecisions(item(id))[0]).toMatchObject({ kind: "run_failure", detail: expect.stringContaining("Cannot make the item's scratch folder") });
    });
  });

  it("an item stored before the change (no workFolder) opens as an item with a worktree", () => {
    const created = store.create({ workflow: noRepo(), title: "Old", text: "Old", repoIds: ["orders-api" as never] });
    if (!created.ok) throw new Error(created.error.message);
    expect(created.value.workFolder).toBeUndefined();
    const reopened = ItemStore.open({ home: tokamaHome, hostId: HOST, clock: systemClock }).store.get(created.value.id)!;
    expect(reopened.workFolder).toBeUndefined();
    expect(reopened.repoIds).toEqual(["orders-api"]);
  });
});
