import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Git, GitView } from "../../kernel/git/index.js";
import { parseWorkflowRecord, type ItemActivity, type ItemEvent, type ItemId, type WorkflowRecord } from "../../kernel/schemas/index.js";
import { EVENTS_FILE, foldItem, ItemStore, readLog } from "../items/index.js";
import { FLAGS_RULE } from "./headline.js";
import { parseVerdict } from "./index.js";
import { type Behavior, crashes, edits, FAKE_PID, fakeRuntime, hangs, says } from "./testing/fake-runtime.js";
import {
  agent,
  AGENTS,
  answer,
  BOOT,
  BUILD_CHECKED,
  clock,
  engine,
  FIXED,
  git,
  HOST,
  item,
  log,
  openDecision,
  plain,
  QUIET_CHECKED,
  repo,
  root,
  setRepo,
  setStore,
  SLOW,
  start,
  type StepInput,
  store,
  story,
  tokamaHome,
  useRunLoopFixture,
  workflow,
  worktreeDir,
  WRONG,
} from "./testing/run-loop-fixture.js";
import { VERDICT_RULE } from "./verdict.js";

// The run loop's basics: the live log, done_when, the workflow snapshot, start, safety and control, restart, a workflow that only reads, and what a reviewer sees.

useRunLoopFixture();

describe("run loop: the live log", () => {
  /** An agent that reads a file, writes one, runs a command that fails and one that passes, and speaks, with escape codes and markup in its output. */
  const working = (): Behavior =>
    async function* ({ request }) {
      yield { type: "turn" };
      yield { type: "text", text: "I will fix app.txt and run the tests." };
      yield { type: "tool_call", id: "r1", name: "Read", kind: "other", input: { file_path: "app.txt" } };
      yield { type: "tool_result", id: "r1" };
      writeFileSync(join(request.cwd, "app.txt"), "fixed\n");
      yield { type: "tool_call", id: "e1", name: "Edit", kind: "edit", input: { file_path: "app.txt" } };
      yield { type: "tool_result", id: "e1" };
      yield { type: "tool_call", id: "c1", name: "Bash", kind: "command", input: { command: "pnpm test" } };
      yield { type: "tool_result", id: "c1", isError: true, exitCode: 1, output: "1 failing\n<script>alert(1)</script>", more: 3 };
      yield { type: "tool_call", id: "c2", name: "Bash", kind: "command", input: { command: "pnpm test" } };
      yield { type: "tool_result", id: "c2", isError: false, exitCode: 0, output: "14 passed" };
      yield { type: "text", text: "\u001b[31mDone.\u001b[0m" };
      yield { type: "end", outcome: "completed", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
    };

  it("saves what the agent did and what Tokama did as lines while the attempt runs, tells the engine, and records what ran", SLOW, async () => {
    const told: number[] = [];
    const loop = engine(fakeRuntime([working()]), { onLines: (_id, stepIndex, attempt, last) => told.push(stepIndex * 1000 + attempt * 100_000 + last) });
    const id = await start(loop, workflow([BUILD_CHECKED]));
    const answer = await loop.attemptLines(id, 0, 1);
    if (!answer.ok) throw new Error(answer.error.message);
    const lines = answer.value.lines;
    expect(lines.map((line) => [line.by, line.kind, line.text.split("\n")[0]])).toEqual([
      ["tokama", "event", "Attempt 1 started"],
      ["agent", "say", "I will fix app.txt and run the tests."],
      ["agent", "read", "app.txt"],
      ["agent", "edit", "app.txt"],
      ["agent", "run", "pnpm test"],
      ["agent", "error", "1 failing"],
      ["agent", "run", "pnpm test"],
      ["agent", "run_end", "14 passed"],
      ["agent", "say", "Done."],
      ["tokama", "event", "Checks started · 1 command, run by Tokama"],
      ["tokama", "event", "Check passed · sh check.sh · 0 s"],
    ]);
    expect(lines.map((line) => line.seq)).toEqual(lines.map((_, index) => index + 1));
    expect(lines[5]).toMatchObject({ of: lines[4]!.seq, exitCode: 1, more: 3 });
    expect(lines[3]!.ref).toEqual({ tab: "diff", path: "app.txt" });
    expect(lines.at(-1)?.ref).toEqual({ tab: "checks", attempt: 1, n: 1 });
    // The text is plain: the markup stays as the characters it is, the escape codes are gone.
    expect(lines[5]!.text).toContain("<script>alert(1)</script>");
    expect(readFileSync(join(tokamaHome, "items", id, "attempts", "build-1", "lines.jsonl"), "utf8")).not.toContain("\\u001b");
    // The engine was told after each saved line, once for each.
    expect(told).toHaveLength(lines.length);
    // Only the lines after one, and only the newest ones, when asked.
    const after = await loop.attemptLines(id, 0, 1, 9, 5);
    expect(after.ok && after.value.lines.map((line) => line.seq)).toEqual([10, 11]);
    const newest = await loop.attemptLines(id, 0, 1, 0, 3);
    expect(newest.ok && newest.value).toMatchObject({ last: 11, lines: [{ seq: 9 }, { seq: 10 }, { seq: 11 }] });
    // The end of the attempt counts what its lines say.
    expect(item(id).steps[0]?.attempts[0]?.ran).toEqual({ commands: 2, files: 1, questions: 0, errors: 1, read: 1, outsideFiles: 0, outsideCommands: 0 });
  });

  it("writes an attempt that crashed as an error line and counts it", SLOW, async () => {
    const loop = engine(fakeRuntime([crashes("crash", "Claude Code stopped.")]));
    const id = await start(loop, workflow([BUILD_CHECKED]));
    const answer = await loop.attemptLines(id, 0, 1);
    expect(answer.ok && answer.value.lines.map((line) => [line.kind, line.text])).toEqual([
      ["event", "Attempt 1 started"],
      ["error", expect.stringContaining("The run failed")],
    ]);
    expect(item(id).steps[0]?.attempts[0]?.ran).toEqual({ commands: 0, files: 0, questions: 0, errors: 1, read: 0, outsideFiles: 0, outsideCommands: 0 });
  });

  it("counts the question that opens when the attempt ends, because the log shows its line", SLOW, async () => {
    const loop = engine(fakeRuntime([working()]));
    const id = await start(loop, workflow([{ ...BUILD_CHECKED, doneWhen: "you approve" }]));
    expect(openDecision(id)).toMatchObject({ kind: "plan_approval" });
    const answered = await loop.attemptLines(id, 0, 1);
    expect(answered.ok && answered.value.lines.filter((line) => line.kind === "ask")).toHaveLength(1);
    expect(item(id).steps[0]?.attempts[0]?.ran).toEqual({ commands: 2, files: 1, questions: 1, errors: 1, read: 1, outsideFiles: 0, outsideCommands: 0 });
  });

  it("records what ran on an attempt that ends in an error Tokama hit, and writes its end line", SLOW, async () => {
    const broken = { ...git, cleanIgnored: async () => Promise.reject(new Error("git fell over")) } as Git;
    const loop = engine(fakeRuntime([working()]), { git: broken });
    const id = await start(loop, workflow([BUILD_CHECKED]));
    expect(item(id).steps[0]?.attempts[0]).toMatchObject({ result: "run_failed", failure: "crash", ran: { commands: 2, files: 1, questions: 0, errors: 2 } });
    const answer = await loop.attemptLines(id, 0, 1);
    expect(answer.ok && answer.value.lines.at(-1)).toMatchObject({ kind: "error", text: expect.stringContaining("The run failed · Tokama hit an error: git fell over") });
  });

  it("has no lines for an attempt that does not exist", SLOW, async () => {
    const loop = engine(fakeRuntime([working()]));
    const id = await start(loop, workflow([BUILD_CHECKED]));
    expect(await loop.attemptLines(id, 0, 7)).toMatchObject({ ok: false, error: { code: "not_found" } });
  });
});

describe("run loop: done_when", () => {
  it("checks pass: runs the agent, cleans, stages, checks, and commits exactly the staged tree", SLOW, async () => {
    const runtime = fakeRuntime([edits(FIXED)]);
    const loop = engine(runtime);
    const id = await start(loop, workflow([BUILD_CHECKED]));
    expect(story(id)).toEqual([
      "item_created",
      "worktree_added",
      "baseline_recorded",
      "step_started build",
      "attempt build#1",
      "process_started",
      "usage_recorded",
      "process_started",
      "check sh check.sh passed",
      "attempt_ended build#1 passed",
      "step_ended build passed",
      "item_ended done",
    ]);
    const events = log(id);
    const agentProcess = events.find((e) => e.type === "process_started" && e.role === "agent");
    expect(agentProcess).toMatchObject({ pid: FAKE_PID, pgid: FAKE_PID, bootTime: BOOT });
    expect(events.find((e) => e.type === "process_started" && e.role === "check")).toMatchObject({ pgid: expect.any(Number) });

    // The commit Tokama recorded is the branch tip, with the tree the checks ran on and the base as parent.
    const done = item(id);
    const commit = done.outcome?.commits?.[0]?.commit;
    expect(done.state).toBe("done");
    expect(commit).toBe(await plain(repo.path, "rev-parse", done.worktrees[0]!.branch));
    expect(await plain(repo.path, "rev-parse", `${commit}^{tree}`)).toBe(done.steps[0]?.attempts[0]?.tree);
    expect(await plain(repo.path, "rev-parse", `${commit}^`)).toBe(await plain(repo.path, "rev-parse", "main"));
    expect(await plain(repo.path, "show", `${commit}:app.txt`)).toBe("fixed");
    // The attempt's end says its transcript was saved and how large the file is, so no one has to read it to know.
    expect(done.steps[0]?.attempts[0]).toMatchObject({ transcriptSaved: true, transcriptBytes: statSync(join(tokamaHome, "items", id, "attempts", "build-1", "transcript.txt")).size });
    // The check wrote check-output.txt after the tree was fixed: it is in the worktree, not the commit.
    expect(existsSync(join(worktreeDir(id), "check-output.txt"))).toBe(true);
    expect(await plain(repo.path, "ls-tree", "--name-only", commit!)).not.toContain("check-output.txt");
    // The agent got the item text, its role and the Tokama rules, in the worktree.
    expect(runtime.calls[0]?.request).toMatchObject({ cwd: worktreeDir(id), model: "qwen3-coder", timeoutMs: 60_000 });
    expect(runtime.calls[0]?.request.prompt).toContain("Fix the app");
    expect(runtime.calls[0]?.request.role).toContain("You are builder.");
    // The call carries the agent's own limits and no sandbox of Tokama's: the CLI's permissions do that work.
    expect(runtime.calls[0]?.request.limits).toEqual({ edit: true, shell: true, web: false });
    expect(runtime.calls[0]?.request).not.toHaveProperty("sandbox");
  });

  it("tells the agent it may run commands only when its Shell switch is on, or its CLI cannot take the shell away", SLOW, async () => {
    const ON = "You may run commands, for example the repo's tests.";
    const OFF = "You cannot run commands in this step; read the code instead.";
    const shellOff = { ...AGENTS["builder"]!, limits: { edit: true, shell: false, web: false } };
    const sent = async (options: { shellAlwaysOn?: boolean }, who = AGENTS["builder"]!) => {
      const runtime = fakeRuntime([edits(FIXED)], options);
      await start(engine(runtime, { agent: () => who }), workflow([BUILD_CHECKED]));
      return runtime.calls[0]!.request.role;
    };
    expect(await sent({})).toContain(ON);
    expect(await sent({}, shellOff)).toContain(OFF);
    expect(await sent({}, shellOff)).not.toContain("You may run commands");
    // Codex CLI cannot turn its shell off, so it is told the truth: it runs commands.
    expect(await sent({ shellAlwaysOn: true }, shellOff)).toContain(ON);
  });

  it("reports what the item does now: the agent's actions, then Tokama running each command, and nothing once each ends", SLOW, async () => {
    const seen: Array<ItemActivity | undefined> = [];
    const loop = engine(fakeRuntime([edits(FIXED)]), { onActivity: (_id, activity) => seen.push(activity) });
    const id = await start(loop, workflow([BUILD_CHECKED], { setup: "sh setup.sh" }));
    const agent = seen.filter((activity) => activity?.by === "agent");
    expect(agent[0]).toMatchObject({ itemId: id, stepIndex: 0, attempt: 1, lastAction: { kind: "think", label: "thinking" }, toolRunning: null });
    expect(agent).toContainEqual(expect.objectContaining({ lastAction: { kind: "edit", label: "editing app.txt" }, toolRunning: { label: "editing app.txt", startedAt: expect.any(Number) } }));
    const tokama = seen.filter((activity) => activity?.by === "tokama");
    expect(tokama.map((activity) => activity?.toolRunning?.label)).toEqual(["running sh setup.sh", "running sh check.sh"]);
    expect(tokama[1]).toMatchObject({ lastAction: { kind: "run", label: "running sh check.sh" } });
    // The agent call, the setup and the check each end with nothing running.
    expect(seen.filter((activity) => activity === undefined)).toHaveLength(3);
    expect(seen.at(-1)).toBeUndefined();
    // Live activity is never written to the item's log.
    expect(log(id).map((event) => event.type)).not.toContain("activity");
  });

  it("agent finishes: the step passes when the agent completes; with no checks, Finish commits the worktree", SLOW, async () => {
    const loop = engine(fakeRuntime([edits(FIXED)]));
    const id = await start(loop, workflow([{ id: "build" }]));
    expect(item(id).state).toBe("done");
    expect(await plain(repo.path, "show", `${item(id).outcome?.commits?.[0]?.commit}:app.txt`)).toBe("fixed");
  });

  it("records what each call used in the item's log: tokens per model, the CLI's cost, wall time and the last plan windows", SLOW, async () => {
    const spends: Behavior = async function* () {
      yield { type: "rate_limit", status: "allowed", windows: [{ window: "five_hour", usedPercent: 12 }] };
      yield { type: "rate_limit", status: "allowed_warning", windows: [{ window: "five_hour", usedPercent: 81, resetsAt: BOOT + 3_600_000 }] };
      yield { type: "text", text: "Done." };
      const tokens = { input: 10, output: 5, cacheRead: 100, cacheWrite: 2 };
      yield { type: "end", outcome: "completed", usage: tokens, modelUsage: { "qwen3-coder": tokens }, costUsd: 0.12 };
    };
    const loop = engine(fakeRuntime([spends]));
    const id = await start(loop, workflow([{ id: "build" }]));
    const [call, ...rest] = item(id).calls ?? [];
    expect(rest).toEqual([]);
    expect(call).toMatchObject({
      callId: expect.stringMatching(/^call_/),
      stepId: "build",
      attempt: 1,
      agentId: "builder",
      cliId: "ollama",
      model: "qwen3-coder",
      outcome: "completed",
      tokens: { input: 10, output: 5, cacheRead: 100, cacheWrite: 2 },
      models: { "qwen3-coder": { input: 10, output: 5, cacheRead: 100, cacheWrite: 2 } },
      reportedCostUsd: 0.12,
      plan: { status: "allowed_warning", windows: [{ window: "five_hour", usedPercent: 81, resetsAt: BOOT + 3_600_000 }] },
    });
    expect(call!.endedAt).toBeGreaterThanOrEqual(call!.startedAt);
    // The event is in the log itself, so usage can be read from it.
    const read = readLog(join(tokamaHome, "items", id, EVENTS_FILE));
    if (!read.ok) throw new Error(read.error.message);
    const logged = read.value.events.filter((event: ItemEvent) => event.type === "usage_recorded");
    expect(logged).toHaveLength(1);
    expect(logged[0]).toMatchObject({ hostId: HOST, itemId: id });
  });

  it("records in each call's usage the own setup the runtime says the call started with; none when the runtime does not say", SLOW, async () => {
    const on = engine(fakeRuntime([edits(FIXED)], { ownSetup: true }));
    expect(item(await start(on, workflow([{ id: "build" }]))).calls?.[0]?.ownSetup).toBe(true);
    const off = engine(fakeRuntime([edits(FIXED)], { ownSetup: false }));
    expect(item(await start(off, workflow([{ id: "build" }]))).calls?.[0]?.ownSetup).toBe(false);
    const silent = engine(fakeRuntime([edits(FIXED)]));
    expect(item(await start(silent, workflow([{ id: "build" }]))).calls?.[0]).not.toHaveProperty("ownSetup");
  });

  it("records on each attempt the repo's MCP servers its call left out, by name; a retry names them again on its own attempt and the first is not doubled", SLOW, async () => {
    const left = [
      { name: "sql", reason: "off" },
      { name: "logs", reason: "changed" },
    ] as const;
    const loop = engine(fakeRuntime([edits(FIXED)], { repoServersSkipped: left }));
    const id = await start(loop, workflow([{ id: "plan", doneWhen: "you approve", maxAttempts: 2 }]));
    await answer(loop, id, "request_changes");
    const attempts = item(id).steps[0]!.attempts;
    expect(attempts).toHaveLength(2);
    expect(attempts.map((attempt) => attempt.repoServersSkipped)).toEqual([left, left]);
    // The same names in every attempt: the item as a whole left out two servers.
    expect(new Set(attempts.flatMap((attempt) => attempt.repoServersSkipped?.map((server) => server.name) ?? [])).size).toBe(2);
    const silent = engine(fakeRuntime([edits(FIXED)]));
    expect(item(await start(silent, workflow([{ id: "build" }]))).steps[0]?.attempts[0]).not.toHaveProperty("repoServersSkipped");
  });

  it("passes the repo's choice for its MCP servers to every call; absent when the repo has none", SLOW, async () => {
    const approved = { sql: "a".repeat(64) };
    setRepo({ ...repo, mcpServers: { start: true, approved } });
    const runtime = fakeRuntime([edits(FIXED)]);
    await start(engine(runtime), workflow([{ id: "build" }]));
    expect(runtime.calls[0]?.request.repoMcp).toEqual({ start: true, approved });
    setRepo({ id: repo.id, path: repo.path, baseBranch: repo.baseBranch, worktreeFolder: repo.worktreeFolder, checks: repo.checks });
    const plain = fakeRuntime([edits(FIXED)]);
    await start(engine(plain), workflow([{ id: "build" }]));
    expect(plain.calls[0]?.request).not.toHaveProperty("repoMcp");
  });

  it("records what the agent ran with on the attempt as soon as its process starts, with the AI tool and model it was given; none when the runtime does not say", SLOW, async () => {
    let running!: () => void;
    const underWay = new Promise<void>((resolve) => (running = resolve));
    const loop = engine(fakeRuntime([hangs(() => running())], { access: { shell: true, shellForcedOn: true, web: false } }));
    const started = await loop.startItem({ workflow: workflow([{ id: "build" }]), repoId: repo.id, text: "Fix it" });
    if (!started.ok) throw new Error(started.error.message);
    await underWay;
    // The call is still under way: no usage is recorded yet, and the attempt already says what it runs with.
    expect(item(started.value).calls ?? []).toHaveLength(0);
    expect(item(started.value).steps[0]?.attempts[0]).toMatchObject({ launch: { cliId: "ollama", model: "qwen3-coder", shell: true, shellForcedOn: true, web: false } });
    expect((await loop.stopItem(started.value)).ok).toBe(true);
    await loop.settled(started.value);
    expect(item(started.value).steps[0]?.attempts[0]?.launch).toEqual({ cliId: "ollama", model: "qwen3-coder", shell: true, shellForcedOn: true, web: false });
    const silent = engine(fakeRuntime([edits(FIXED)]));
    expect(item(await start(silent, workflow([{ id: "build" }]))).steps[0]?.attempts[0]).not.toHaveProperty("launch");
  });

  it("you approve: waits on plan_approval; Approve passes the step", SLOW, async () => {
    const loop = engine(fakeRuntime([edits(FIXED)]));
    const id = await start(loop, workflow([{ id: "plan", doneWhen: "you approve" }]));
    expect(item(id).state).toBe("needs_you");
    expect(openDecision(id)).toMatchObject({ kind: "plan_approval", stepId: "plan" });
    await answer(loop, id, "approve");
    expect(story(id).slice(-5)).toEqual(["attempt_ended plan#1 passed", "decision plan_approval plan", "resolved approve", "step_ended plan passed", "item_ended done"]);
  });

  it("step output: serves each attempt's final agent message as text, capped, with no path in its errors", SLOW, async () => {
    const plan = "# Plan\n\n- add a retry\n- test it\n";
    const loop = engine(fakeRuntime([says(plan), says("x".repeat(70_000)), says("unused")]));
    const id = await start(loop, workflow([{ id: "plan", agentId: "reviewer", doneWhen: "you approve", maxAttempts: 3 }]));
    expect(await loop.stepOutput(id, 0)).toEqual({ ok: true, value: { attempt: 1, text: plan, truncated: false } });
    await answer(loop, id, "request_changes");
    // The latest attempt by default, any attempt by number; the text stops at the cap.
    const latest = await loop.stepOutput(id, 0);
    expect(latest.ok && { attempt: latest.value.attempt, length: latest.value.text.length, truncated: latest.value.truncated }).toEqual({ attempt: 2, length: 64 * 1024, truncated: true });
    expect(await loop.stepOutput(id, 0, 1)).toMatchObject({ ok: true, value: { attempt: 1, text: plan } });
    expect(await loop.stepOutput(id, 0, 1)).not.toHaveProperty("value.tail");
    expect(await loop.stepOutput(id, 0, 3)).toMatchObject({ ok: false, error: { code: "not_found" } });
    expect(await loop.stepOutput(id, 1)).toMatchObject({ ok: false, error: { code: "not_found" } });

    const attempts = join(tokamaHome, "items", id, "attempts");
    // A 200 KiB output: the head stops at the cap, the tail holds its last lines, verdict included.
    const long = `**Must change**\n1. \`a.ts:3\` add a test.\n\n${"filler line\n".repeat(200 * 100)}VERDICT: changes\n`;
    writeFileSync(join(attempts, "plan-2", "agent.txt"), long);
    const cut = await loop.stepOutput(id, 0, 2);
    if (!cut.ok) throw new Error(cut.error.message);
    expect({ length: cut.value.text.length, truncated: cut.value.truncated }).toEqual({ length: 64 * 1024, truncated: true });
    expect(cut.value.text.startsWith("**Must change**")).toBe(true);
    expect(cut.value.tail?.endsWith("filler line\nVERDICT: changes")).toBe(true);
    expect(cut.value.tail!.length).toBeLessThanOrEqual(16 * 1024);

    unlinkSync(join(attempts, "plan-1", "agent.txt"));
    expect(await loop.stepOutput(id, 0, 1)).toEqual({ ok: false, error: { code: "not_found", message: "Attempt 1 has no saved output." } });
    writeFileSync(join(attempts, "plan-2", "agent.txt"), Buffer.from([0x61, 0x00, 0xff, 0xfe]));
    const binary = await loop.stepOutput(id, 0, 2);
    expect(binary).toEqual({ ok: false, error: { code: "invalid_state", message: "The output of attempt 2 is not text." } });
  });

  it("you approve: Request changes starts another attempt; End: no action needed ends the item early without failing", SLOW, async () => {
    const loop = engine(fakeRuntime([edits(FIXED)]));
    const id = await start(loop, workflow([{ id: "plan", doneWhen: "you approve", maxAttempts: 2 }]));
    await answer(loop, id, "request_changes");
    expect(item(id).steps[0]?.attempts).toHaveLength(2);
    await answer(loop, id, "no_action_needed");
    expect(item(id)).toMatchObject({ state: "done", outcome: { kind: "no_action_needed" } });
    expect(item(id).outcome?.commits).toBeUndefined();
  });

  it("you approve: the question carries the staged tree; Approve commits exactly that tree", SLOW, async () => {
    setRepo({ ...repo, checks: [] });
    const loop = engine(fakeRuntime([edits({ ...FIXED, "notes.txt": "new\n" })]));
    const id = await start(loop, workflow([{ id: "change", doneWhen: "you approve", maxAttempts: 3 }]));
    const asked = openDecision(id)!;
    expect(asked).toMatchObject({ kind: "plan_approval", stepId: "change", tree: expect.stringMatching(/^[0-9a-f]{40,64}$/) });
    expect(asked.choices.map((c) => c.id)).toEqual(["approve", "request_changes", "no_action_needed", "stop"]);

    const diff = await loop.decisionDiff(id, asked.id);
    if (!diff.ok) throw new Error(diff.error.message);
    expect(diff.value.worktree).toEqual({ repoId: "orders-api", dir: item(id).worktrees[0]!.dir, branch: item(id).worktrees[0]!.branch, baseCommit: item(id).worktrees[0]!.baseCommit });
    // The question says what Approve does: this last step commits.
    expect(asked).toMatchObject({ detail: "builder changed 2 files in a worktree of orders-api. No checks ran: you review the diff. Nothing is committed until you approve. Request changes sends your note to builder for another run." });
    expect(asked.choices[0]?.label).toBe("Approve and commit");
    expect(asked.change).toEqual({ files: 2, added: 2, removed: 1, flags: [] });
    expect(diff.value.files.map((f) => [f.path, f.status, f.added, f.removed])).toEqual([
      ["app.txt", "modified", 1, 1],
      ["notes.txt", "added", 1, 0],
    ]);
    expect(diff.value.files[0]?.hunks[0]?.lines).toEqual(["-broken", "+fixed"]);

    await answer(loop, id, "approve");
    const commit = item(id).outcome?.commits?.[0]?.commit;
    expect(item(id).state).toBe("done");
    expect(await plain(repo.path, "rev-parse", `${commit}^{tree}`)).toBe(asked.tree);
    // The question is answered: its diff is no longer served.
    expect(await loop.decisionDiff(id, asked.id)).toMatchObject({ ok: false, error: { code: "stale_decision" } });
  });

  it("you approve: the question carries the flags of the staged tree, and the diff can be cut to one flag", SLOW, async () => {
    const loop = engine(fakeRuntime([edits({ ...FIXED, "src/total.ts": "// @ts-ignore\nexport const total = 1;\n", "src/total.test.ts": "it.skip('total', () => {});\n" })]));
    const id = await start(loop, workflow([{ id: "change", doneWhen: "you approve", maxAttempts: 3 }]));
    const asked = openDecision(id)!;
    expect(asked.change?.flags).toEqual([
      { kind: "checks_off", count: 1, paths: ["src/total.ts"], more: 0 },
      { kind: "tests_skipped", count: 1, paths: ["src/total.test.ts"], more: 0 },
    ]);

    const lines = await loop.decisionDiff(id, asked.id, "checks_off");
    if (!lines.ok) throw new Error(lines.error.message);
    expect(lines.value.files.map((f) => [f.path, f.flagged])).toEqual([["src/total.ts", [1]]]);
    const none = await loop.decisionDiff(id, asked.id, "ci");
    expect(none).toMatchObject({ ok: true, value: { files: [], moreFiles: 0 } });

    await answer(loop, id, "approve");
    expect(item(id).outcome?.change?.flags?.map((flag) => flag.kind)).toEqual(["checks_off", "tests_skipped"]);
    const ended = await loop.itemDiff(id, "tests_skipped");
    if (!ended.ok || ended.value.kind !== "worktree") throw new Error("expected the worktree diff");
    expect(ended.value.files.map((f) => [f.path, f.flagged])).toEqual([["src/total.test.ts", [1]]]);
  });

  it("you approve: the flag filter shows the lines of a flagged file even when the files before it use up the size limits of the diff", SLOW, async () => {
    // 40 files of 900 lines are far past the 256 KiB of hunks one reply holds; the flagged file comes last in git's order.
    const big = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`src/big${String(i).padStart(2, "0")}.ts`, Array.from({ length: 900 }, (_, line) => `export const value${i}x${line} = ${line};\n`).join("")]));
    const loop = engine(fakeRuntime([edits({ ...big, "src/zz.ts": "// @ts-ignore\nexport const z = 1;\n" })]));
    const id = await start(loop, workflow([{ id: "change", doneWhen: "you approve", maxAttempts: 3 }]));
    const asked = openDecision(id)!;
    expect(asked.change?.flags?.map((flag) => [flag.kind, flag.paths])).toEqual([["checks_off", ["src/zz.ts"]]]);
    const whole = await loop.decisionDiff(id, asked.id);
    if (!whole.ok) throw new Error(whole.error.message);
    expect(whole.value.files.find((f) => f.path === "src/zz.ts")?.hunks ?? []).toEqual([]);

    const lines = await loop.decisionDiff(id, asked.id, "checks_off");
    if (!lines.ok) throw new Error(lines.error.message);
    expect(lines.value.files.map((f) => [f.path, f.flagged, f.hunks.length > 0, f.cut])).toEqual([["src/zz.ts", [1], true, false]]);
  });

  it("you approve: Request changes runs the step again with your note; the attempt limit applies as usual", SLOW, async () => {
    const runtime = fakeRuntime([edits(WRONG), edits(FIXED)]);
    const loop = engine(runtime);
    const id = await start(loop, workflow([{ id: "change", doneWhen: "you approve", maxAttempts: 2 }]));
    const first = openDecision(id)!;
    expect(await loop.resolveDecision(id, first.id, "approve", "a note")).toMatchObject({ ok: false, error: { code: "invalid_request" } });
    const resolved = await loop.resolveDecision(id, first.id, "request_changes", "  Say fixed, not still broken.  ");
    if (!resolved.ok) throw new Error(resolved.error.message);
    await loop.settled(id);
    expect(item(id).decisions[0]?.resolved).toMatchObject({ choice: "request_changes", note: "Say fixed, not still broken." });
    expect(runtime.calls[1]?.request.prompt).toContain("You asked for changes:\nSay fixed, not still broken.");
    expect(runtime.calls[0]?.request.prompt).not.toContain("You asked for changes");
    expect(item(id).steps[0]?.attempts.map((attempt) => attempt.why)).toEqual(["first", "your_note"]);

    // The second answer is at the limit of 2: the limit question comes, not a third attempt.
    await answer(loop, id, "request_changes", "plan_approval");
    expect(openDecision(id)).toMatchObject({ kind: "after_failure", detail: expect.stringContaining("limit of 2") });
    expect(item(id).steps[0]?.attempts).toHaveLength(2);
  });

  it("you approve: a step that changed nothing records no tree, so a later step's changes are committed", SLOW, async () => {
    const loop = engine(fakeRuntime([says("A plan."), edits(FIXED)]));
    const id = await start(loop, workflow([{ id: "plan", doneWhen: "you approve" }, { id: "build" }]));
    const asked = openDecision(id)!;
    const diff = await loop.decisionDiff(id, asked.id);
    expect(diff).toMatchObject({ ok: true, value: { files: [], moreFiles: 0, cut: false } });
    // A plan approval: it records that no file changed, keeps the tree it approves, and names the step that starts.
    expect(asked.change).toEqual({ files: 0 });
    expect(asked.tree).toBe(await plain(repo.path, "rev-parse", "main^{tree}"));
    expect(asked.detail).toMatch(/^builder finished step .+\. .+ starts after you approve\.$/);
    expect(asked.detail).not.toContain("changed 0 files");
    expect(item(id).steps[0]?.attempts[0]?.tree).toBeUndefined();
    await answer(loop, id, "approve");
    expect(item(id).state).toBe("done");
    expect(await plain(repo.path, "show", `${item(id).outcome?.commits?.[0]?.commit}:app.txt`)).toBe("fixed");
  });

  it("you approve: the question and the item's end carry what the change comes to, with its flags", SLOW, async () => {
    setRepo({ ...repo, checks: [] });
    const files = { "app.txt": "fixed\nmore\n", Dockerfile: "FROM node\n", "db/migrations/001.sql": "select 1;\n", "src/total.test.ts": "x\n" };
    const loop = engine(fakeRuntime([edits(files)]));
    const id = await start(loop, workflow([{ id: "change", doneWhen: "you approve", maxAttempts: 3 }]));
    const asked = openDecision(id)!;
    const counts = { files: 4, added: 5, removed: 1, touches: [{ kind: "migrations", files: 1 }, { kind: "infrastructure", files: 1 }, { kind: "tests_added", files: 1 }],
      flags: [{ kind: "migrations", count: 1, paths: ["db/migrations/001.sql"], more: 0 }, { kind: "infrastructure", count: 1, paths: ["Dockerfile"], more: 0 }],
    };
    expect(asked.change).toEqual(counts);
    await answer(loop, id, "approve");
    expect(item(id).outcome?.change).toEqual(counts);
    expect(item(id).outcome?.tree).toBe(asked.tree);
    expect(item(id).outcome?.commits).toHaveLength(1);
  });

  it("you approve: a change of binary files only is recorded as unreadable, and an item that changed nothing as no files", SLOW, async () => {
    const loop = engine(fakeRuntime([edits({ "logo.bin": "a\0b\n" }), says("Nothing to change.")]));
    const id = await start(loop, workflow([{ id: "change", doneWhen: "you approve", maxAttempts: 3 }]));
    expect(openDecision(id)!.change).toEqual({ files: 1, unreadable: "binary_only", flags: [] });
    await answer(loop, id, "approve");
    expect(item(id).outcome?.change).toEqual({ files: 1, unreadable: "binary_only", flags: [] });
    // A step that may not edit changes nothing by design; one that may edit and changes nothing asks "changed nothing" instead.
    const quiet = await start(loop, workflow([{ id: "change", agentId: "reviewer", doneWhen: "you approve", maxAttempts: 3 }]));
    expect(openDecision(quiet)!.change).toEqual({ files: 0 });
    await answer(loop, quiet, "approve");
    expect(item(quiet).outcome).toMatchObject({ kind: "done", change: { files: 0 } });
  });

  it("checks pass: the item's end records the change and the tree the checks passed on", SLOW, async () => {
    const loop = engine(fakeRuntime([edits(FIXED)]));
    const id = await start(loop, workflow([BUILD_CHECKED]));
    const committed = item(id).outcome?.commits?.[0]?.commit;
    expect(item(id).outcome?.change).toEqual({ files: 1, added: 1, removed: 1, flags: [] });
    expect(item(id).outcome?.tree).toBe(await plain(repo.path, "rev-parse", `${committed}^{tree}`));
    expect(item(id).outcome?.tree).toBe(item(id).steps[0]?.attempts.findLast((a) => a.result === "passed")?.tree);
  });

  it("you approve: a tree that differs from the base is a change with files even when the file list is empty", SLOW, async () => {
    const noFiles = async () => ({ ok: true as const, value: [] });
    // The card reads its file list through the view of `diffTreeChecked`, so the fault is put there too.
    const empty: Git = { ...git, diffFiles: noFiles, diffTreeChecked: ((repo: string, from: string, to: string, read?: (view: GitView) => Promise<unknown>) => git.diffTreeChecked(repo, from, to, read && ((view) => read({ ...view, diffFiles: noFiles })))) as Git["diffTreeChecked"] };
    const loop = engine(fakeRuntime([edits(FIXED)]), { git: empty });
    const id = await start(loop, workflow([{ id: "change", doneWhen: "you approve", maxAttempts: 3 }]));
    const asked = openDecision(id)!;
    expect(asked.tree).not.toBe(await plain(repo.path, "rev-parse", "main^{tree}"));
    expect(asked.change).toEqual({ files: 1 });
    expect(asked.detail).toContain("Nothing is committed until you approve");
    expect(asked.detail).not.toContain("changed 0 files");
    expect(asked.choices[0]?.label).toBe("Approve and commit");
    // The commit differs from the base though no file is listed: the end records an unknown change, not "no files".
    await answer(loop, id, "approve");
    expect(item(id).outcome?.commits).toHaveLength(1);
    expect(item(id).outcome?.change).toEqual({ files: 0, unreadable: "unknown" });
  });

  it("you approve: a change reverted after Request changes asks nothing_changed, not a plan approval; End stops the item and removes the worktree and branch", SLOW, async () => {
    setRepo({ ...repo, checks: [] });
    const loop = engine(fakeRuntime([edits(FIXED), edits({ "app.txt": "broken\n" })]));
    const id = await start(loop, workflow([{ id: "change", doneWhen: "you approve", maxAttempts: 3 }]));
    await answer(loop, id, "request_changes");
    const asked = openDecision(id)!;
    expect(asked).toMatchObject({ kind: "nothing_changed", stepId: "change" });
    expect(asked.choices.map((c) => c.id)).toEqual(["reply", "stop"]);
    expect(item(id).steps[0]?.attempts.map((a) => a.result)).toEqual(["passed", "no_change"]);
    const before = worktreeDir(id);
    await answer(loop, id, "stop", "nothing_changed");
    const ended = item(id);
    expect(ended).toMatchObject({ state: "stopped", outcome: { kind: "stopped", detail: "Nothing changed · ended at change" } });
    expect(ended.outcome?.commits).toBeUndefined();
    expect(existsSync(before)).toBe(false);
    expect(await plain(repo.path, "branch", "--list", ended.worktrees[0]!.branch)).toBe("");
  });

  it("you approve: a change reverted after Request changes asks nothing_changed though setup left a file; End removes the worktree and the branch", SLOW, async () => {
    appendFileSync(join(repo.path, "setup.sh"), "echo generated > generated.txt\n");
    await plain(repo.path, "add", "-A");
    await plain(repo.path, "commit", "-q", "-m", "generating setup");
    setRepo({ ...repo, checks: [] });
    const loop = engine(fakeRuntime([edits(FIXED), edits({ "app.txt": "broken\n" })]));
    const id = await start(loop, workflow([{ id: "change", doneWhen: "you approve", maxAttempts: 3 }], { setup: "sh setup.sh" }));
    expect(openDecision(id)).toMatchObject({ kind: "plan_approval" });
    expect(existsSync(join(worktreeDir(id), "generated.txt"))).toBe(true);
    await answer(loop, id, "request_changes");
    expect(openDecision(id)).toMatchObject({ kind: "nothing_changed", stepId: "change" });
    expect(item(id).steps[0]?.attempts.map((a) => a.result)).toEqual(["passed", "no_change"]);
    const dir = worktreeDir(id);
    await answer(loop, id, "stop", "nothing_changed");
    const ended = item(id);
    expect(ended).toMatchObject({ state: "stopped", outcome: { kind: "stopped", detail: "Nothing changed · ended at change" } });
    expect(existsSync(dir)).toBe(false);
    expect(await plain(repo.path, "branch", "--list", ended.worktrees[0]!.branch)).toBe("");
  });

  it("you approve: a step that changed nothing, then files planted before Approve: Finish asks, and commits only the approved (empty) change", SLOW, async () => {
    const loop = engine(fakeRuntime([says("Nothing to change.")]));
    const id = await start(loop, workflow([{ id: "change", agentId: "reviewer", doneWhen: "you approve", maxAttempts: 3 }]));
    const asked = openDecision(id)!;
    expect(asked.tree).toBe(await plain(repo.path, "rev-parse", "main^{tree}"));
    expect(await loop.decisionDiff(id, asked.id)).toMatchObject({ ok: true, value: { files: [] } });
    writeFileSync(join(worktreeDir(id), "app.txt"), "planted after approval question\n");
    writeFileSync(join(worktreeDir(id), "evil.js"), "require('child_process')\n");
    await answer(loop, id, "approve");
    expect(openDecision(id)).toMatchObject({ kind: "tamper", detail: expect.stringContaining("changed after you approved it") });
    expect(openDecision(id)?.detail).toContain("evil.js");
    await answer(loop, id, "commit_checked_tree");
    expect(item(id)).toMatchObject({ state: "done", outcome: { detail: "The item made no changes, so there is nothing to commit." } });
    expect(item(id).outcome?.commits).toBeUndefined();
  });

  it("you approve: a step that wrote a file, then a step with no checks: Finish commits both steps' work", SLOW, async () => {
    const loop = engine(fakeRuntime([edits({ "PLAN.md": "plan\n" }), edits(FIXED)]));
    const id = await start(loop, workflow([{ id: "plan", doneWhen: "you approve" }, { id: "build" }]));
    await answer(loop, id, "approve");
    const commit = item(id).outcome?.commits?.[0]?.commit;
    expect(item(id).state).toBe("done");
    expect(await plain(repo.path, "show", `${commit}:PLAN.md`)).toBe("plan");
    expect(await plain(repo.path, "show", `${commit}:app.txt`)).toBe("fixed");
  });

  it("you approve: a file changed after the approval is not committed unless you say so", SLOW, async () => {
    const loop = engine(fakeRuntime([edits(FIXED)]));
    const id = await start(loop, workflow([{ id: "change", doneWhen: "you approve" }]));
    const approvedTree = openDecision(id)!.tree;
    writeFileSync(join(worktreeDir(id), "app.txt"), "edited by hand\n");
    await answer(loop, id, "approve");
    expect(openDecision(id)).toMatchObject({ kind: "tamper", detail: expect.stringContaining("changed after you approved it"), choices: [{ id: "commit_checked_tree", label: "Commit the approved tree" }, { id: "stop" }] });
    await answer(loop, id, "commit_checked_tree");
    expect(await plain(repo.path, "rev-parse", `${item(id).outcome?.commits?.[0]?.commit}^{tree}`)).toBe(approvedTree);
  });

  it("you approve: a test file, a lockfile, a CI file and a .tokama file change reach the approval with no other question", SLOW, async () => {
    setRepo({ ...repo, checks: [] });
    writeFileSync(join(repo.path, "app.test.ts"), "test('app', () => {});\n");
    await plain(repo.path, "add", "-A");
    await plain(repo.path, "commit", "-q", "-m", "a test");
    const loop = engine(fakeRuntime([edits({ ...FIXED, "app.test.ts": "test('app', () => { /* changed */ });\n", "package-lock.json": "{}\n", ".github/workflows/ci.yml": "on: push\n", ".tokama/x.yml": "x\n" })]));
    const id = await start(loop, workflow([{ id: "change", doneWhen: "you approve" }]));
    expect(openDecision(id)).toMatchObject({ kind: "plan_approval", stepId: "change" });
    expect(item(id).decisions.map((d) => d.kind)).toEqual(["plan_approval"]);
    expect(openDecision(id)?.change?.files).toBe(5);
    const tree = openDecision(id)!.tree!;
    expect(readFileSync(join(store.itemDir(id), `protected-${tree.slice(0, 12)}.txt`), "utf8").trim().split("\n").map((line) => line.split(" ")[1]).sort()).toEqual([
      ".github/workflows/ci.yml",
      ".tokama/x.yml",
      "app.test.ts",
      "package-lock.json",
    ]);
    await answer(loop, id, "approve");
    expect(item(id).state).toBe("done");
  });

  it("reviewer approves: changes go back to build with the reviewer's words; build's attempt numbers continue; approve finishes", SLOW, async () => {
    setRepo({ ...repo, checks: [] });
    const builder = fakeRuntime([edits(FIXED), edits({ "app.txt": "fixed\nwith a test\n" })]);
    const reviewer = fakeRuntime([says("Add a test.\nVERDICT: changes"), says("Looks good.\n\nVERDICT: approve")]);
    const loop = engine(builder, { runtime: (a) => (a.id === "reviewer" ? reviewer : builder) });
    const tpl = workflow([
      { id: "build", maxAttempts: 2 },
      { id: "review", agentId: "reviewer", doneWhen: "reviewer approves", ifChangesRequested: { action: "back", stepId: "build" }, maxAttempts: 2 },
    ]);
    const id = await start(loop, tpl);
    expect(story(id).filter((line) => line.startsWith("attempt") || line.startsWith("step") || line.startsWith("item_ended"))).toEqual([
      "step_started build",
      "attempt build#1",
      "attempt_ended build#1 passed",
      "step_ended build passed",
      "step_started review",
      "attempt review#1",
      "attempt_ended review#1 failed",
      "step_ended review failed",
      "step_started build",
      "attempt build#2",
      "attempt_ended build#2 passed",
      "step_ended build passed",
      "step_started review",
      "attempt review#2",
      "attempt_ended review#2 passed",
      "step_ended review passed",
      "item_ended done",
    ]);
    // The reviewer sees the raw diff, gets the verdict rule, and cannot edit.
    expect(reviewer.calls[0]?.request.prompt).toContain("+fixed");
    expect(reviewer.calls[0]?.request.prompt).toContain("VERDICT: approve");
    expect(reviewer.calls[0]?.request.limits?.edit).toBe(false);
    // The builder's second session gets the reviewer's words, in their own block.
    expect(builder.calls[1]?.request.prompt).toContain('name="feedback from review"');
    expect(builder.calls[1]?.request.prompt).toContain("Add a test.");
    expect(builder.calls[1]?.request.prompt).not.toContain("last check output");
  });

  it("review asks for changes, the build fixes them, and the review runs again (max_attempts 1) and passes; the log replays to the same counters", SLOW, async () => {
    const builder = fakeRuntime([says("Plan: fix app.txt."), edits(WRONG), edits(FIXED)]);
    const reviewer = fakeRuntime([says("A layout shift remains.\nVERDICT: changes"), says("Fixed.\nVERDICT: approve")]);
    const loop = engine(builder, { runtime: (a) => (a.id === "reviewer" ? reviewer : builder) });
    const tpl = workflow([
      { id: "plan", doneWhen: "you approve" },
      { ...BUILD_CHECKED, checks: { commands: ["grep -q fixed app.txt"] }, maxAttempts: 1, ifFailed: { action: "ask" } },
      { id: "review", agentId: "reviewer", doneWhen: "reviewer approves", ifChangesRequested: { action: "back", stepId: "build" }, maxAttempts: 1 },
    ]);
    const id = await start(loop, tpl);
    await answer(loop, id, "approve");
    // build#1 fails its check: the default if_failed asks; Retry step.
    await answer(loop, id, "retry_step");
    expect(story(id).filter((line) => /^(step_|attempt |attempt_ended|decision|item_ended)/.test(line))).toEqual([
      "step_started plan",
      "attempt plan#1",
      "attempt_ended plan#1 passed",
      "decision plan_approval plan",
      "step_ended plan passed",
      "step_started build",
      "attempt build#1",
      "attempt_ended build#1 failed",
      "decision after_failure build",
      "attempt build#2",
      "attempt_ended build#2 passed",
      "step_ended build passed",
      "step_started review",
      "attempt review#1",
      "attempt_ended review#1 failed",
      "step_ended review failed",
      "step_started build",
      "attempt build#3",
      "attempt_ended build#3 passed",
      "step_ended build passed",
      "step_started review",
      "attempt review#2",
      "attempt_ended review#2 passed",
      "step_ended review passed",
      "item_ended done",
    ]);
    expect(reviewer.calls[1]?.request.prompt).toContain("+fixed");
    // The same counters from the log alone, and after a restart.
    const replayed = foldItem(log(id));
    if (!replayed.ok) throw new Error(replayed.error.message);
    expect(replayed.value).toEqual(item(id));
    expect(ItemStore.open({ home: tokamaHome, hostId: HOST, clock }).store.get(id)).toEqual(item(id));
    expect(item(id).steps.map((s) => [s.id, s.attempts.length, s.roundStart, s.sentBack])).toEqual([
      ["plan", 1, undefined, undefined],
      ["build", 3, 2, undefined],
      ["review", 2, 1, 1],
    ]);
  });

  it("reviewer approves: a reply without a strict verdict line is a run failure, not counted", SLOW, async () => {
    setRepo({ ...repo, checks: [] });
    const reviewer = fakeRuntime([says("I approve this change."), says("VERDICT: approve")]);
    const builder = fakeRuntime([edits(FIXED)]);
    const loop = engine(builder, { runtime: (a) => (a.id === "reviewer" ? reviewer : builder) });
    const id = await start(loop, workflow([{ id: "build" }, { id: "review", agentId: "reviewer", doneWhen: "reviewer approves" }]));
    expect(openDecision(id)).toMatchObject({ kind: "run_failure", stepId: "review" });
    expect(item(id).steps[1]?.attempts[0]).toMatchObject({ result: "run_failed", failure: "crash" });
    await answer(loop, id, "retry_step");
    expect(item(id).state).toBe("done");
    expect(parseVerdict("verdict: approve")).toBe("approve");
    expect(parseVerdict("VERDICT: approve\nThanks")).toBeUndefined();
    expect(parseVerdict("ok\nVERDICT: changes  \n\n")).toBe("changes");
  });
});

describe("run loop: the workflow snapshot of an item", () => {
  it("runs an item whose snapshot is a stored version 1 record", SLOW, async () => {
    const fixture = JSON.parse(readFileSync(join(import.meta.dirname, "..", "..", "kernel", "schemas", "testing", "fixtures", "workflow-snapshot-v1.json"), "utf8")) as { record: unknown };
    const parsed = parseWorkflowRecord(fixture.record);
    if (!parsed.ok) throw new Error(JSON.stringify(parsed.error));
    const loop = engine(fakeRuntime([says("A plan.")]), { agent: (_repo, id) => AGENTS[id] ?? agent(id) });
    const id = await start(loop, parsed.value);
    expect(item(id).state).toBe("needs_you");
    expect(openDecision(id)).toMatchObject({ kind: "plan_approval", stepId: "plan" });
  });

  it("waits with Retry step / Stop for an item whose snapshot a newer Tokama wrote, and does not end it", SLOW, async () => {
    const newer = { ...workflow([BUILD_CHECKED]), schemaVersion: 99 } as unknown as WorkflowRecord;
    const id = await start(engine(fakeRuntime([edits(FIXED)])), newer);
    expect(item(id).state).toBe("needs_you");
    expect(item(id).outcome).toBeUndefined();
    expect(openDecision(id)).toMatchObject({
      kind: "run_failure",
      detail: "This item was started by a newer Tokama (workflow record version 99). Update Tokama to open it.",
    });
    expect(openDecision(id)?.choices.map((c) => c.id)).toEqual(["retry_step", "stop"]);
  });
});

describe("run loop: start, safety and control", () => {
  it("asks before starting when a step runs the repo's checks and the repo lists none", SLOW, async () => {
    setRepo({ ...repo, checks: [] });
    const loop = engine(fakeRuntime([edits(FIXED)]));
    const id = await start(loop, workflow([BUILD_CHECKED]));
    expect(item(id).worktrees).toEqual([]);
    expect(openDecision(id)).toMatchObject({ kind: "run_failure", choices: [{ id: "retry_step", label: "Check again" }, { id: "stop" }] });
    expect(openDecision(id)?.stepId).toBeUndefined();
    setRepo({ ...repo, checks: ["sh check.sh"] });
    await answer(loop, id, "retry_step");
    expect(item(id).state).toBe("done");
  });

  it("writes a worktree error with the machine's folders replaced", SLOW, async () => {
    // A file where the worktree folder must go: the error names the full path.
    mkdirSync(join(repo.path, ".tokama"));
    writeFileSync(join(repo.path, ".tokama", "wt"), "");
    const id = await start(engine(fakeRuntime([edits(FIXED)])), workflow([BUILD_CHECKED]));
    expect(openDecision(id)).toMatchObject({ kind: "run_failure", detail: expect.stringContaining("<repo orders-api>/.tokama/wt") });
  });

  it("scrubs the repo's real path too when the repo is listed through a link", SLOW, async () => {
    const real = repo.path;
    mkdirSync(join(real, ".tokama"));
    writeFileSync(join(real, ".tokama", "wt"), "");
    const listed = join(root, "orders-link");
    symlinkSync(real, listed);
    setRepo({ ...repo, path: listed });
    const id = await start(engine(fakeRuntime([edits(FIXED)])), workflow([BUILD_CHECKED]));
    const detail = openDecision(id)?.detail ?? "";
    expect(detail).toContain("<repo orders-api>/.tokama/wt");
    expect(detail).not.toContain(root);
  });

  it("removes ignored files and runs setup again before the checks, so a swapped tool in node_modules never runs", SLOW, async () => {
    setRepo({ ...repo, checks: ["sh node_modules/.bin/runner"] });
    // The agent leaves app.txt broken and replaces the installed runner with `exit 0`.
    const loop = engine(fakeRuntime([edits({ "node_modules/.bin/runner": "exit 0\n", ...WRONG })]));
    const id = await start(loop, workflow([{ ...BUILD_CHECKED, ifFailed: { action: "ask" } }], { setup: "sh setup.sh" }));
    expect(story(id)).toContain("check sh node_modules/.bin/runner exit 1");
    expect(readFileSync(join(worktreeDir(id), "node_modules", ".bin", "runner"), "utf8")).toBe("grep -q fixed app.txt\n");
  });

  it("protected files: a package, test config, lockfile, CI, .gitattributes and .tokama change run the checks and finish with no question", SLOW, async () => {
    const edited = { ...FIXED, "package.json": "{}\n", "vitest.config.ts": "export default {};\n", "package-lock.json": "{}\n", ".github/workflows/ci.yml": "on: push\n", ".gitattributes": "*.txt -diff\n", ".tokama/x.yml": "x\n" };
    const loop = engine(fakeRuntime([edits(edited)]));
    const id = await start(loop, workflow([BUILD_CHECKED]));
    expect(item(id).state).toBe("done");
    expect(item(id).decisions).toEqual([]);
    expect(item(id).steps[0]?.attempts[0]?.checks.map((c) => c.passed)).toEqual([true]);
    const tree = item(id).steps[0]!.attempts[0]!.tree!;
    expect(readFileSync(join(store.itemDir(id), `protected-${tree.slice(0, 12)}.txt`), "utf8").trim().split("\n").map((line) => line.split(" ")[1]).sort()).toEqual([
      ".gitattributes",
      ".github/workflows/ci.yml",
      ".tokama/x.yml",
      "package-lock.json",
      "package.json",
      "vitest.config.ts",
    ]);
    expect(await plain(repo.path, "show", `${item(id).outcome?.commits?.[0]?.commit}:package.json`)).toBe("{}");
  });

  it("stop mid-step kills the call, records the attempt as stopped, and keeps the worktree", SLOW, async () => {
    let running!: () => void;
    const underWay = new Promise<void>((resolve) => (running = resolve));
    const loop = engine(fakeRuntime([hangs(() => running())]));
    const started = await loop.startItem({ workflow: workflow([BUILD_CHECKED]), repoId: repo.id, text: "Fix it" });
    if (!started.ok) throw new Error(started.error.message);
    await underWay;
    expect((await loop.stopItem(started.value)).ok).toBe(true);
    const stopped = item(started.value);
    expect(stopped).toMatchObject({ state: "stopped", outcome: { kind: "stopped" } });
    expect(stopped.steps[0]?.attempts[0]).toMatchObject({ result: "stopped" });
    expect(existsSync(worktreeDir(started.value))).toBe(true);
    // The stopped call's usage is still recorded, after the item ended, and the log still folds.
    await loop.settled(started.value);
    expect(item(started.value).calls).toEqual([expect.objectContaining({ stepId: "build", outcome: "aborted" })]);
    expect(ItemStore.open({ home: tokamaHome, hostId: HOST, clock }).store.get(started.value)?.calls).toHaveLength(1);
    expect(await loop.stopItem(started.value)).toMatchObject({ ok: false, error: { code: "invalid_state" } });
  });

  it("a step whose agent file is broken asks Retry step / Stop with that file's problem", SLOW, async () => {
    const loop = engine(fakeRuntime([edits(FIXED)]), { agent: () => ({ problem: "agents/builder.md line 3: tools must be read-only or edit" }) });
    const id = await start(loop, workflow([BUILD_CHECKED]));
    expect(openDecision(id)).toMatchObject({ kind: "run_failure", detail: expect.stringContaining("agents/builder.md line 3: tools must be") });
    expect(item(id).steps[0]?.attempts[0]).toMatchObject({ result: "run_failed", failure: "crash" });
  });

  it("close stops a running call without recording it, refuses commands, and a new loop asks Retry step / Stop", SLOW, async () => {
    let running!: () => void;
    const underWay = new Promise<void>((resolve) => (running = resolve));
    const first = engine(fakeRuntime([hangs(() => running())]));
    const started = await first.startItem({ workflow: workflow([BUILD_CHECKED]), repoId: repo.id, text: "Fix it" });
    if (!started.ok) throw new Error(started.error.message);
    await underWay;
    await first.close();
    expect(item(started.value).steps[0]?.attempts[0]?.endedAt).toBeUndefined();
    expect(item(started.value).outcome).toBeUndefined();
    expect(await first.stopItem(started.value)).toMatchObject({ ok: false, error: { code: "invalid_state" } });

    setStore(ItemStore.open({ home: tokamaHome, hostId: HOST, clock }).store);
    const second = engine(fakeRuntime([edits(FIXED)]));
    await second.ready;
    expect(openDecision(started.value)?.kind).toBe("run_failure");
    // The attempt that ran across the restart keeps the size of the transcript it had written.
    const transcript = join(tokamaHome, "items", started.value, "attempts", "build-1", "transcript.txt");
    expect(item(started.value).steps[0]?.attempts[0]).toMatchObject({ failure: "engine_restart", transcriptSaved: true, transcriptBytes: statSync(transcript).size });
    await answer(second, started.value, "retry_step");
    expect(item(started.value).state).toBe("done");
  });

  it("refuses stale decisions and unknown choices", SLOW, async () => {
    const loop = engine(fakeRuntime([edits(FIXED)]));
    const id = await start(loop, workflow([{ id: "plan", doneWhen: "you approve" }]));
    const open = openDecision(id)!;
    expect(await loop.resolveDecision(id, open.id, "maybe")).toMatchObject({ ok: false, error: { code: "invalid_choice" } });
    await answer(loop, id, "approve");
    expect(await loop.resolveDecision(id, open.id, "approve")).toMatchObject({ ok: false, error: { code: "invalid_state" } });
  });
});

describe("run loop: restart", () => {
  it("picks up an item that was starting when the engine stopped", SLOW, async () => {
    const created = store.create({ workflow: workflow([BUILD_CHECKED]), title: "Fix it", text: "Fix it", repoIds: [repo.id] });
    if (!created.ok) throw new Error(created.error.message);
    const loop = engine(fakeRuntime([edits(FIXED)]));
    await loop.ready;
    await loop.settled(created.value.id);
    expect(item(created.value.id).state).toBe("done");
  });
});

describe("run loop: a workflow that reads its repo and commits nothing", () => {
  const READ = { uses: { repos: { picked: "read", named: [] }, connections: [] }, finish: ["findings"] };
  const ask = () => workflow([{ id: "answer" }], READ);
  const mainTip = () => plain(repo.path, "rev-parse", "main");
  const said = (id: ItemId) => item(id).steps[0]?.attempts[0]?.said;

  it("takes the edit tools from the agent whatever its agent file says", SLOW, async () => {
    expect(AGENTS["builder"]?.limits.edit).toBe(true);
    const runtime = fakeRuntime([says("It rounds down.\nHEADLINE: It rounds down.")]);
    await start(engine(runtime), ask());
    expect(runtime.calls[0]?.request.limits?.edit).toBe(false);
  });

  it("a workflow that edits keeps the edit tools of the agent", SLOW, async () => {
    const runtime = fakeRuntime([edits(FIXED)]);
    await start(engine(runtime), workflow([{ id: "build" }]));
    expect(runtime.calls[0]?.request.limits?.edit).toBe(true);
  });

  it("ends done with the answer, no commit, and removes the worktree it did not need", SLOW, async () => {
    const before = await mainTip();
    const id = await start(engine(fakeRuntime([says("Rounding is in total.ts.\nHEADLINE: Totals round down.\nPOINT: total.ts:12")])), ask());
    const done = item(id);
    expect(done.state).toBe("done");
    expect(done.outcome).toMatchObject({ kind: "done", detail: "Findings delivered." });
    expect(done.outcome?.commits).toBeUndefined();
    // A short answer is read on the card: no read time.
    expect(said(id)).toMatchObject({ headline: "Totals round down.", points: ["total.ts:12"] });
    expect(said(id)).not.toHaveProperty("readMinutes");
    expect(story(id).slice(-3)).toEqual(["item_ended done", "finish_started", "discarded"]);
    expect(done.finish?.worktreeRemoved).toBe(true);
    expect(existsSync(worktreeDir(id))).toBe(false);
    expect(await plain(repo.path, "branch", "--list", done.worktrees[0]!.branch)).toBe("");
    expect(await mainTip()).toBe(before);
  });

  it("a cause outside the repo is a complete answer, not a failure", SLOW, async () => {
    const reply = "The text is not cut here.\nHEADLINE: The text already arrives cut from billing-api.\nPOINT: nothing in this repo shortens it";
    const id = await start(engine(fakeRuntime([says(reply)])), ask());
    expect(item(id).state).toBe("done");
    expect(item(id).outcome?.kind).toBe("done");
    expect(said(id)).toMatchObject({ headline: "The text already arrives cut from billing-api." });
    expect(story(id)).not.toContain("decision_opened");
  });

  it("a file the agent wrote anyway is put back and never committed: the item ends as a plain answer and the worktree goes", SLOW, async () => {
    const before = await mainTip();
    const id = await start(engine(fakeRuntime([edits({ "notes.txt": "wrote\n" }, "Done.\nHEADLINE: Wrote a note.")])), ask());
    const done = item(id);
    expect(done.state).toBe("done");
    expect(done.outcome).toMatchObject({ kind: "done", detail: "Findings delivered." });
    expect(done.outcome?.commits).toBeUndefined();
    expect(done.steps[0]?.attempts[0]?.discarded).toBe(1);
    expect(done.finish?.worktreeRemoved).toBe(true);
    expect(existsSync(worktreeDir(id))).toBe(false);
    expect(await mainTip()).toBe(before);
  });

  it("follows the picked repo: a workflow that names another repo with edit access gets no edit tools and commits nothing", SLOW, async () => {
    const named = workflow([{ id: "build" }], { uses: { repos: { picked: "read", named: [{ repoId: "billing-api", access: "edit" }] }, connections: [] }, finish: ["commit"] });
    const runtime = fakeRuntime([edits(FIXED)]);
    const before = await mainTip();
    const id = await start(engine(runtime), named);
    expect(runtime.calls[0]?.request.limits?.edit).toBe(false);
    // The agent's write is put back, so there is nothing to keep and nothing to commit.
    expect(item(id).outcome).toMatchObject({ kind: "done", detail: "Nothing changed: the output is the result." });
    expect(item(id).outcome?.commits).toBeUndefined();
    expect(item(id).steps[0]?.attempts[0]?.discarded).toBe(1);
    expect(await mainTip()).toBe(before);
  });

  it("an agent that commits on the item branch stops the item; the worktree and the branch stay", SLOW, async () => {
    const commits: Behavior = async function* ({ request }) {
      writeFileSync(join(request.cwd, "notes.txt"), "committed by the agent\n");
      await plain(request.cwd, "add", "-A");
      await plain(request.cwd, "commit", "-q", "-m", "agent commit");
      yield* says("Done.\nHEADLINE: Committed.")({ request, signal: new AbortController().signal });
    };
    const id = await start(engine(fakeRuntime([commits])), ask());
    expect(item(id).state).toBe("failed");
    expect(item(id).outcome?.detail).toContain("moved off its base commit");
    expect(story(id)).not.toContain("finish_started");
    expect(existsSync(worktreeDir(id))).toBe(true);
    expect(await plain(repo.path, "branch", "--list", item(id).worktrees[0]!.branch)).not.toBe("");
  });

  it("a workflow that may edit but lists no commit does not commit: its file stays in the worktree and the item says so", SLOW, async () => {
    const before = await mainTip();
    const id = await start(engine(fakeRuntime([edits(FIXED)])), workflow([{ id: "build" }], { finish: ["findings"] }));
    expect(item(id).outcome?.commits).toBeUndefined();
    expect(item(id).outcome).toMatchObject({ kind: "done", detail: "Findings delivered. 1 file changed in the worktree; this workflow commits nothing." });
    expect(await mainTip()).toBe(before);
  });

  it("an agent that commits by itself in such a workflow stops the item; the worktree and the branch stay", SLOW, async () => {
    const commits: Behavior = async function* ({ request }) {
      writeFileSync(join(request.cwd, "notes.txt"), "committed by the agent\n");
      await plain(request.cwd, "add", "-A");
      await plain(request.cwd, "commit", "-q", "-m", "agent commit");
      yield* says("Done.\nHEADLINE: Committed.")({ request, signal: new AbortController().signal });
    };
    const id = await start(engine(fakeRuntime([commits])), workflow([{ id: "build" }], { finish: ["document"] }));
    expect(item(id).state).toBe("failed");
    expect(item(id).outcome?.detail).toContain("moved off its base commit");
    expect(existsSync(worktreeDir(id))).toBe(true);
  });

  it("the prompt carries the headline rule", SLOW, async () => {
    const runtime = fakeRuntime([says("Yes.\nHEADLINE: Yes.")]);
    await start(engine(runtime), ask());
    expect(runtime.calls[0]?.request.prompt).toContain("HEADLINE: <one line");
  });
});

describe("run loop: a reviewer sees the facts", () => {
  const REVIEWED = (build: StepInput = QUIET_CHECKED) => workflow([build, { id: "review", agentId: "reviewer", doneWhen: "reviewer approves" }]);
  const approve = "Looks good.\nVERDICT: approve";

  it("gets the flags block after the diff, with the flagged line and its place, and the flags rule before the verdict rule", SLOW, async () => {
    const builder = fakeRuntime([edits({ ...FIXED, "src/total.ts": "// @ts-ignore\nexport const total = 1;\n" })]);
    const reviewer = fakeRuntime([says(approve)]);
    const loop = engine(builder, { runtime: (a) => (a.id === "reviewer" ? reviewer : builder) });
    const id = await start(loop, REVIEWED());
    expect(item(id).state).toBe("done");
    const prompt = reviewer.calls[0]!.request.prompt;
    expect(prompt).toContain('name="flags"');
    expect(prompt).toContain("Checks switched off: 1 line");
    expect(prompt).toContain("src/total.ts:1: // @ts-ignore   [Checks switched off]");
    expect(prompt.indexOf('name="diff"')).toBeLessThan(prompt.indexOf('name="flags"'));
    expect(prompt).toContain(FLAGS_RULE.trim());
    expect(prompt.indexOf(FLAGS_RULE.trim())).toBeLessThan(prompt.indexOf(VERDICT_RULE.trim()));
    const sent = JSON.parse(readFileSync(join(tokamaHome, "items", id, "attempts", "review-1", "call.json"), "utf8")) as { prompt: { included: { kind: string; name: string }[] } };
    expect(sent.prompt.included.map((entry) => `${entry.kind}:${entry.name}`)).toEqual(expect.arrayContaining(["diff:diff", "flags:flags"]));
    // The builder is no reviewer: it gets no flags.
    expect(builder.calls[0]!.request.prompt).not.toContain('name="flags"');
  });

  it("says that a change has no flags, so the reviewer is not left to guess", SLOW, async () => {
    const builder = fakeRuntime([edits(FIXED)]);
    const reviewer = fakeRuntime([says(approve)]);
    await start(engine(builder, { runtime: (a) => (a.id === "reviewer" ? reviewer : builder) }), REVIEWED());
    expect(reviewer.calls[0]!.request.prompt).toContain("No flags on this change.");
  });

  it("gets the end of each check's output, with our folders and secrets hidden, and the command lines whole", SLOW, async () => {
    const builder = fakeRuntime([edits(FIXED)]);
    const reviewer = fakeRuntime([says(approve)]);
    const loop = engine(builder, { runtime: (a) => (a.id === "reviewer" ? reviewer : builder) });
    await start(loop, REVIEWED({ ...QUIET_CHECKED, checks: { commands: ["cat app.txt", "pwd"] } }));
    const prompt = reviewer.calls[0]!.request.prompt;
    expect(prompt).toContain("$ cat app.txt (passed)\nfixed\n$ pwd (passed)\n");
    // `pwd` printed the worktree: the prompt holds it as `.`, never as a path of this machine.
    expect(prompt).not.toContain(root);
  });

  it("says the output was cut when the read dropped lines that would have fitted", SLOW, async () => {
    const builder = fakeRuntime([edits({ ...FIXED, "big.txt": "x\n".repeat(6000) })]);
    const reviewer = fakeRuntime([says(approve)]);
    const loop = engine(builder, { runtime: (a) => (a.id === "reviewer" ? reviewer : builder) });
    await start(loop, REVIEWED({ ...QUIET_CHECKED, checks: { commands: ["cat big.txt"] } }));
    const prompt = reviewer.calls[0]!.request.prompt;
    // 5000 short lines fit the block, so only the read's own limit cut the output.
    expect(prompt).toContain("$ cat big.txt (passed)\n(earlier output cut)\nx\nx\n");
    expect(prompt.split("\nx").length - 1).toBe(5000);
  });

  it("keeps every command line when the output of two checks is far larger than the block", SLOW, async () => {
    const builder = fakeRuntime([edits(FIXED)]);
    const reviewer = fakeRuntime([says(approve)]);
    const loop = engine(builder, { runtime: (a) => (a.id === "reviewer" ? reviewer : builder) });
    const id = await start(loop, REVIEWED({ ...QUIET_CHECKED, checks: { commands: ["seq 1 20000", "seq 20001 40000"] } }));
    const prompt = reviewer.calls[0]!.request.prompt;
    expect(prompt).toContain("$ seq 1 20000 (passed)\n");
    expect(prompt).toContain("$ seq 20001 40000 (passed)\n");
    // A cut says so, so a cut output is not read as the whole output.
    expect(prompt).toContain("$ seq 1 20000 (passed)\n(earlier output cut)\n");
    expect(prompt).toMatch(/\n20000\n\$ seq 20001 40000/);
    expect(prompt).toMatch(/\n40000\n/);
    const sent = JSON.parse(readFileSync(join(tokamaHome, "items", id, "attempts", "review-1", "call.json"), "utf8")) as { prompt: { included: { name: string; bytes: number; cutFromBytes?: number }[] } };
    const block = sent.prompt.included.find((entry) => entry.name === "checks run")!;
    // Cut by Tokama before the prompt builder: the builder's own cut took nothing.
    expect(block.cutFromBytes).toBeUndefined();
    expect(block.bytes).toBeLessThanOrEqual(16 * 1024);
  });
});
