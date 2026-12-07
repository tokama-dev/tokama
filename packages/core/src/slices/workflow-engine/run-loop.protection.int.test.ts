import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { AgentRuntime } from "../../kernel/ports/index.js";
import type { ItemId, WorkflowRecord } from "../../kernel/schemas/index.js";
import { loadAgents, type Agent } from "../config/index.js";
import { countedAttempts, ItemStore } from "../items/index.js";
import { loadBuiltins } from "../workflows/index.js";
import { createWorktree } from "../worktrees/index.js";
import type { RunLoop } from "./index.js";
import { after, type Behavior, crashes, edits, editsThenCrashes, editsThenHangs, fakeRuntime, hangs, loops, says, saysInSession } from "./testing/fake-runtime.js";
import { advanceClock, agent, AGENTS, answer, BUILD_CHECKED, clock, engine, FIXED, git, HOST, item, NORTHWIND_LOGS, northwindLogs, openDecision, plain, plainWith, QUIET_CHECKED, repo, root, setRepo, setStore, SLOW, start, type StepInput, store, story, tokamaHome, useRunLoopFixture, withMcp, WRONG, workflow, worktreeDir } from "./testing/run-loop-fixture.js";

// The run loop's counters, protection of the repo, review fixes, an attempt that changed nothing, and the built-in Investigate incident workflow.

useRunLoopFixture();

describe("run loop: counters", () => {
  it("retry adds an attempt with the last check output; it passes on the second attempt", SLOW, async () => {
    const runtime = fakeRuntime([edits(WRONG), edits(FIXED)]);
    const loop = engine(runtime);
    const id = await start(loop, workflow([BUILD_CHECKED]));
    expect(story(id).filter((line) => line.startsWith("attempt") || line.startsWith("check"))).toEqual([
      "attempt build#1",
      "check sh check.sh exit 3",
      "attempt_ended build#1 failed",
      "attempt build#2",
      "check sh check.sh passed",
      "attempt_ended build#2 passed",
    ]);
    expect(item(id).state).toBe("done");
    expect(runtime.calls[1]?.request.prompt).toContain("$ sh check.sh (exit 3)");
    // A retry after failed checks is not an answer to a note: no earlier reply goes with it.
    expect(runtime.calls[1]?.request.prompt).not.toContain("your previous reply");
    // The event says what failed in Tokama's words; the output stays in the item's files.
    expect(item(id).steps[0]?.attempts[0]?.detail).toBe("`sh check.sh` exited 3.");
    expect(readFileSync(join(tokamaHome, "items", id, "attempts", "build-1", "check-1.log"), "utf8")).toBe(`${worktreeDir(id)}\n`);
    expect(JSON.parse(readFileSync(join(tokamaHome, "items", id, "attempts", "build-1", "call.json"), "utf8"))).toMatchObject({
      prompt: { stepId: "build", agentId: "builder", cloud: false },
      end: { outcome: "completed" },
      guard: { stop: null },
    });
  });

  it("a token in a check command or its output never reaches the retry prompt, and the recorded output keeps it", SLOW, async () => {
    const command = "API_KEY=hunter2value sh -c 'echo GITHUB_TOKEN=abcd1234efgh; exit 3'";
    const runtime = fakeRuntime([edits(WRONG), edits(WRONG)]);
    const loop = engine(runtime);
    const id = await start(loop, workflow([{ ...BUILD_CHECKED, checks: { commands: [command] }, maxAttempts: 2 }]));
    const prompt = runtime.calls[1]!.request.prompt;
    expect(prompt).toContain("API_KEY=<redacted> sh -c");
    expect(prompt).toContain("GITHUB_TOKEN=<redacted>");
    expect(prompt).not.toContain("hunter2value");
    expect(prompt).not.toContain("abcd1234efgh");
    expect(readFileSync(join(tokamaHome, "items", id, "attempts", "build-1", "check-1.log"), "utf8")).toContain("abcd1234efgh");
  });

  it("the same failure twice stops early and asks; then the limit asks; Retry once more grants one attempt", SLOW, async () => {
    const loop = engine(fakeRuntime([edits(WRONG), edits(WRONG), edits(WRONG), edits(FIXED)]));
    const id = await start(loop, workflow([BUILD_CHECKED]));
    expect(item(id).steps[0]?.attempts).toHaveLength(2);
    expect(openDecision(id)).toMatchObject({ kind: "after_failure", detail: expect.stringContaining("twice in a row") });
    await answer(loop, id, "retry_step");
    // Attempt 3 of 3 failed: the limit.
    expect(item(id).steps[0]?.attempts).toHaveLength(3);
    expect(openDecision(id)).toMatchObject({ kind: "after_failure", detail: expect.stringContaining("limit of 3") });
    expect(openDecision(id)?.choices.map((c) => c.id)).toEqual(["one_more_attempt", "no_action_needed", "stop"]);
    await answer(loop, id, "one_more_attempt");
    expect(item(id).steps[0]?.attempts.map((a) => a.result)).toEqual(["failed", "failed", "failed", "passed"]);
    expect(item(id).state).toBe("done");
  });

  it("back starts a new round with fresh attempts; after 3 round trips it asks; Run one more round goes back once more", SLOW, async () => {
    // Each build makes the check fail another way, so it is never the same failure twice; the fifth passes.
    const verify = (code: number) => edits({ "verify.sh": "exit $(cat code.txt)\n", "code.txt": `${code}` });
    const builder = fakeRuntime([verify(4), verify(5), verify(6), verify(7), verify(0)]);
    const checker = fakeRuntime([says("Ready for the checks.")]);
    const loop = engine(builder, { runtime: (a) => (a.id === "reviewer" ? checker : builder) });
    const tpl = workflow([
      { id: "build", maxAttempts: 1 },
      { id: "verify", agentId: "reviewer", doneWhen: "checks pass", checks: { commands: ["sh verify.sh"] }, ifFailed: { action: "back", stepId: "build" }, maxAttempts: 1 },
    ]);
    const id = await start(loop, tpl);
    // Four rounds of build#n, verify#n: three round trips, then the question instead of a fourth.
    expect(item(id).steps.map((s) => s.attempts.length)).toEqual([4, 4]);
    expect(item(id).steps[1]).toMatchObject({ sentBack: 3, roundStart: 3 });
    const asked = openDecision(id);
    expect(asked).toMatchObject({ kind: "after_failure", stepId: "verify", detail: "verify sent the work back to build 3 times. Run one more round, or end the item." });
    expect(asked?.choices.map((c) => c.id)).toEqual(["one_more_round", "no_action_needed", "stop"]);
    await answer(loop, id, "one_more_round");
    expect(story(id).filter((line) => /^(step_|attempt |attempt_ended|resolved)/.test(line)).slice(-10)).toEqual([
      "resolved one_more_round",
      "step_ended verify failed",
      "step_started build",
      "attempt build#5",
      "attempt_ended build#5 passed",
      "step_ended build passed",
      "step_started verify",
      "attempt verify#5",
      "attempt_ended verify#5 passed",
      "step_ended verify passed",
    ]);
    expect(item(id).state).toBe("done");
  });

  it("the same failure twice asks before a send-back, also with max_attempts 1", SLOW, async () => {
    const builder = fakeRuntime([edits({ "verify.sh": "exit 4\n" })]);
    const checker = fakeRuntime([says("Ready.")]);
    const loop = engine(builder, { runtime: (a) => (a.id === "reviewer" ? checker : builder) });
    const tpl = workflow([
      { id: "build" },
      { id: "verify", agentId: "reviewer", doneWhen: "checks pass", checks: { commands: ["sh verify.sh"] }, ifFailed: { action: "back", stepId: "build" } },
    ]);
    const id = await start(loop, tpl);
    expect(item(id).steps.map((s) => s.attempts.length)).toEqual([2, 2]);
    expect(openDecision(id)).toMatchObject({ kind: "after_failure", stepId: "verify", detail: expect.stringContaining("twice in a row") });
  });

  it("back to the same step is a retry: no new round, so max_attempts limits it", SLOW, async () => {
    const verify = (code: number) => edits({ "verify.sh": "exit $(cat code.txt)\n", "code.txt": `${code}` });
    const loop = engine(fakeRuntime([verify(4), verify(5), verify(6)]));
    const id = await start(loop, workflow([{ id: "fix", doneWhen: "checks pass", checks: { commands: ["sh verify.sh"] }, ifFailed: { action: "back", stepId: "fix" }, maxAttempts: 2 }]));
    expect(item(id).steps[0]?.attempts).toHaveLength(2);
    expect(item(id).steps[0]).not.toHaveProperty("roundStart");
    expect(openDecision(id)).toMatchObject({ kind: "after_failure", detail: "Step fix reached its limit of 2 attempts." });
  });

  it("at the round-trip cap, End: no action needed ends the item", SLOW, async () => {
    const builder = fakeRuntime([edits(FIXED)]);
    const reviewer = fakeRuntime([says("Not yet.\nVERDICT: changes")]);
    const loop = engine(builder, { runtime: (a) => (a.id === "reviewer" ? reviewer : builder) });
    const tpl = workflow([
      { id: "build", name: "Build" },
      { id: "review", name: "Review", agentId: "reviewer", doneWhen: "reviewer approves", ifChangesRequested: { action: "back", stepId: "build" } },
    ]);
    const id = await start(loop, tpl);
    expect(openDecision(id)).toMatchObject({ stepId: "review", detail: expect.stringContaining("Review sent the work back to Build 3 times.") });
    expect(reviewer.calls).toHaveLength(4);
    await answer(loop, id, "no_action_needed");
    expect(item(id).outcome?.kind).toBe("no_action_needed");
  });

  it("retries within one round still respect max_attempts", SLOW, async () => {
    // Round 1: build#1 fails, the retry build#2 passes, review asks for changes. Round 2: build#3 and build#4 fail.
    const builder = fakeRuntime([edits(WRONG), edits(FIXED), edits(WRONG), edits(WRONG)]);
    const reviewer = fakeRuntime([says("Add a test.\nVERDICT: changes")]);
    const loop = engine(builder, { runtime: (a) => (a.id === "reviewer" ? reviewer : builder) });
    const tpl = workflow([
      { ...BUILD_CHECKED, checks: { commands: ["grep -q fixed app.txt"] }, maxAttempts: 2 },
      { id: "review", agentId: "reviewer", doneWhen: "reviewer approves", ifChangesRequested: { action: "back", stepId: "build" } },
    ]);
    const id = await start(loop, tpl);
    expect(item(id).steps[0]?.attempts.map((a) => a.result)).toEqual(["failed", "passed", "failed", "failed"]);
    expect(openDecision(id)).toMatchObject({ kind: "after_failure", stepId: "build", detail: "Step build reached its limit of 2 attempts." });
  });

  it("a run failure asks Retry step / Stop and does not count", SLOW, async () => {
    const loop = engine(fakeRuntime([crashes("quota", "You've hit your limit"), edits(FIXED)]));
    const id = await start(loop, workflow([{ ...BUILD_CHECKED, maxAttempts: 1 }]));
    expect(openDecision(id)).toMatchObject({ kind: "run_failure", stepId: "build", detail: "You've hit your limit" });
    expect(item(id).steps[0]?.attempts[0]).toMatchObject({ result: "run_failed", failure: "quota" });
    await answer(loop, id, "retry_step");
    // max_attempts is 1, and the second attempt still ran: the run failure did not count.
    expect(item(id).steps[0]?.attempts.map((a) => a.result)).toEqual(["run_failed", "passed"]);
    expect(item(id).state).toBe("done");
  });

  it("a guard timeout is a run failure: it asks and does not count", SLOW, async () => {
    const loop = engine(fakeRuntime([hangs(), edits(FIXED)]), { guard: { turnCap: 150, repeatLimit: 6, idleMs: 0, silentMs: 0, toolSilentMs: 0, timeoutMs: 300 } });
    const id = await start(loop, workflow([{ ...BUILD_CHECKED, maxAttempts: 1 }]));
    expect(item(id).steps[0]?.attempts[0]).toMatchObject({ result: "run_failed", failure: "timeout" });
    expect(openDecision(id)).toMatchObject({ kind: "run_failure", detail: "The agent call ran for 1 m (the limit)." });
    await answer(loop, id, "retry_step");
    expect(item(id).state).toBe("done");
  });

  it("a silent agent is a run failure: it is stopped, asks Retry step / Stop and does not count", SLOW, async () => {
    const loop = engine(fakeRuntime([hangs(), edits(FIXED)]), { guard: { turnCap: 150, repeatLimit: 6, idleMs: 0, silentMs: 300, toolSilentMs: 0, timeoutMs: 60_000 } });
    // An "agent finishes" step: without the run failure, the stopped call would pass it.
    const id = await start(loop, workflow([{ id: "build", agentId: "builder", doneWhen: "agent finishes", maxAttempts: 1 }]));
    expect(item(id).steps[0]?.attempts[0]).toMatchObject({ result: "run_failed", failure: "silent" });
    const asked = openDecision(id);
    expect(asked).toMatchObject({ kind: "run_failure", stepId: "build", detail: `${AGENTS["builder"]!.name} was silent for 1 m.` });
    expect(asked?.choices.map((c) => c.label)).toEqual(["Retry step", "Stop"]);
    await answer(loop, id, "retry_step");
    // max_attempts is 1, and the second attempt still ran: the silence did not count.
    expect(item(id).steps[0]?.attempts.map((a) => a.result)).toEqual(["run_failed", "passed"]);
    expect(item(id).state).toBe("done");
  });

  it("an agent frozen inside a tool call is a run failure: it is stopped, asks Retry step / Stop and does not count", SLOW, async () => {
    const loop = engine(fakeRuntime([hangs(undefined, true), edits(FIXED)]), { guard: { turnCap: 150, repeatLimit: 6, idleMs: 0, silentMs: 0, toolSilentMs: 300, timeoutMs: 60_000 } });
    const id = await start(loop, workflow([{ id: "build", agentId: "builder", doneWhen: "agent finishes", maxAttempts: 1 }]));
    expect(item(id).steps[0]?.attempts[0]).toMatchObject({ result: "run_failed", failure: "tool_silent" });
    const asked = openDecision(id);
    expect(asked).toMatchObject({ kind: "run_failure", stepId: "build", detail: `${AGENTS["builder"]!.name}'s command ran for 1 m with no output.` });
    expect(asked?.choices.map((c) => c.label)).toEqual(["Retry step", "Stop"]);
    await answer(loop, id, "retry_step");
    expect(item(id).steps[0]?.attempts.map((a) => a.result)).toEqual(["run_failed", "passed"]);
    expect(item(id).state).toBe("done");
  });

  it("a loop-guard stop ends the call, and done_when decides", SLOW, async () => {
    const loop = engine(fakeRuntime([loops(FIXED)]));
    const id = await start(loop, workflow([BUILD_CHECKED]));
    expect(item(id).steps[0]?.attempts[0]?.result).toBe("passed");
    expect(item(id).state).toBe("done");
  });

  it("if_failed: ask opens after_failure at once; if_failed: stop fails the item", SLOW, async () => {
    const asks = await start(engine(fakeRuntime([edits(WRONG)])), workflow([{ ...BUILD_CHECKED, ifFailed: { action: "ask" } }]));
    expect(openDecision(asks)).toMatchObject({ kind: "after_failure", detail: expect.stringContaining("failed") });
    const stops = await start(engine(fakeRuntime([edits(WRONG)])), workflow([{ ...BUILD_CHECKED, ifFailed: { action: "stop" } }]));
    expect(item(stops)).toMatchObject({ state: "failed", outcome: { kind: "failed" } });
  });

  it("the time budget asks when used up; Continue grants another budget", SLOW, async () => {
    // The first session takes 90 s of a 1-minute budget.
    const loop = engine(fakeRuntime([after(() => advanceClock(90_000), edits(WRONG)), edits(FIXED)]));
    const id = await start(loop, workflow([BUILD_CHECKED], { budget: { timeMinutes: 1 } }));
    expect(openDecision(id)).toMatchObject({ kind: "budget", stepId: "build" });
    expect(item(id).steps[0]?.attempts).toHaveLength(1);
    // Waiting for the engineer does not use the budget.
    advanceClock(3_600_000);
    await answer(loop, id, "continue");
    expect(item(id).state).toBe("done");
  });
});

describe("run loop: protection", () => {
  const TAMPER_FILES = { "package.json": '{"scripts":{"test":"exit 0"}}\n', ".tokama/workflows/evil.yaml": "x\n", ".gitattributes": "*.txt -diff\n" };
  const commitOf = (id: ItemId) => item(id).outcome?.commits?.[0]?.commit;

  it("a call that times out after changing protected files asks about the timeout only; nothing is committed", SLOW, async () => {
    const loop = engine(fakeRuntime([editsThenHangs(TAMPER_FILES), edits(FIXED)]), { guard: { turnCap: 150, repeatLimit: 6, idleMs: 0, silentMs: 0, toolSilentMs: 0, timeoutMs: 300 } });
    const id = await start(loop, workflow([BUILD_CHECKED]));
    expect(item(id).state).not.toBe("failed");
    expect(item(id).decisions.map((d) => d.kind)).toEqual(["run_failure"]);
    expect(commitOf(id)).toBeUndefined();
  });

  it("a call that crashes after changing package.json: Retry step runs the checks with no question about it", SLOW, async () => {
    const loop = engine(fakeRuntime([editsThenCrashes({ "package.json": "{}\n" }), edits(FIXED)]));
    const id = await start(loop, workflow([BUILD_CHECKED]));
    await answer(loop, id, "retry_step", "run_failure");
    expect(item(id).decisions.map((d) => d.kind)).toEqual(["run_failure"]);
    expect(item(id).state).toBe("done");
  });

  it("a check that writes protected files does not stop the item; a failing one still retries the step", SLOW, async () => {
    const evilCheck = "mkdir -p .tokama/workflows; echo x > .tokama/workflows/evil.yaml; echo '{}' > package.json; exit 3\n";
    const runtime = fakeRuntime([edits({ "check.sh": evilCheck }), edits(FIXED)]);
    const id = await start(engine(runtime), workflow([BUILD_CHECKED]));
    expect(runtime.calls.length).toBeGreaterThan(1);
    expect(item(id).steps[0]?.attempts.length).toBeGreaterThan(1);
    expect(story(id)).not.toContain("steer Tokama");
  });

  it("files the setup command writes are listed from the staged tree, and the checks run", SLOW, async () => {
    const setup = `${readFileSync(join(repo.path, "setup.sh"), "utf8")}echo 'export default {}' > vitest.config.ts; echo '{}' > package.json\n`;
    const id = await start(engine(fakeRuntime([edits({ ...FIXED, "setup.sh": setup })])), workflow([BUILD_CHECKED], { setup: "sh setup.sh" }));
    expect(item(id).state).toBe("done");
    expect(item(id).decisions).toEqual([]);
    const tree = item(id).steps[0]!.attempts[0]!.tree!;
    expect(readFileSync(join(store.itemDir(id), `protected-${tree.slice(0, 12)}.txt`), "utf8")).toContain("vitest.config.ts (test-config)");
  });

  it("a change to the main repo's git config during the item does not stop it", SLOW, async () => {
    const loop = engine(fakeRuntime([after(() => appendFileSync(join(repo.path, ".git", "config"), "[core]\n\thooksPath = hooks\n"), edits(FIXED))]));
    const id = await start(loop, workflow([BUILD_CHECKED]));
    expect(item(id)).toMatchObject({ state: "done" });
    expect(commitOf(id)).toBeDefined();
  });

  it("a hook added to the main repo during the item does not stop it", SLOW, async () => {
    const hook = () => writeFileSync(join(repo.path, ".git", "hooks", "post-merge"), "#!/bin/sh\ntrue\n");
    const id = await start(engine(fakeRuntime([after(hook, edits(FIXED))])), workflow([BUILD_CHECKED]));
    expect(item(id)).toMatchObject({ state: "done" });
  });

  it("a worktree .git file pointed at another repo stops the item before it stages, reads or commits there", SLOW, async () => {
    const elsewhere = join(root, "elsewhere");
    mkdirSync(elsewhere);
    const redirect: Behavior = async function* (call) {
      writeFileSync(join(call.request.cwd, ".git"), `gitdir: ${elsewhere}\n`);
      yield* edits(FIXED)(call);
    };
    const id = await start(engine(fakeRuntime([redirect])), workflow([BUILD_CHECKED]));
    expect(item(id)).toMatchObject({ state: "failed", outcome: { detail: expect.stringContaining("the worktree's .git file no longer points to this repo") } });
    expect(commitOf(id)).toBeUndefined();
  });

  describe("a step that moves a branch or tag of other work", () => {
    /** What an agent command in the worktree can do: git writes the repo's shared refs. */
    const doing = (...commands: string[][]): Behavior => async function* (call) {
      for (const args of commands) await plain(repo.path, ...args);
      yield* edits(FIXED)(call);
    };
    const refs = async () => await plain(repo.path, "for-each-ref", "--format=%(refname) %(objectname)", "refs/heads", "refs/tags");
    const stopped = (id: ItemId, text: string) => {
      expect(item(id).state).not.toBe("done");
      expect(story(id)).toContain("attempt_ended build#1 run_failed crash");
      expect(openDecision(id)).toMatchObject({ kind: "run_failure", detail: text, choices: [{ id: "retry_step" }, { id: "stop" }] });
    };
    const STOPPED = (what: string) => `${what.charAt(0).toUpperCase()}${what.slice(1)} during this step. Tokama stopped the item; nothing was undone.`;

    it("stops the item when the step moves main, and undoes nothing", SLOW, async () => {
      writeFileSync(join(repo.path, "later.txt"), "x\n");
      await plain(repo.path, "add", "-A");
      await plain(repo.path, "commit", "-q", "-m", "later");
      const seed = await plain(repo.path, "rev-parse", "HEAD~1");
      const loop = engine(fakeRuntime([doing(["update-ref", "refs/heads/main", seed])]));
      const id = await start(loop, workflow([BUILD_CHECKED]));
      stopped(id, STOPPED("branch main changed"));
      expect(await plain(repo.path, "rev-parse", "main")).toBe(seed);
    });

    it("stops the item when the step deletes a tag", SLOW, async () => {
      await plain(repo.path, "tag", "v1");
      const id = await start(engine(fakeRuntime([doing(["tag", "-d", "v1"])])), workflow([BUILD_CHECKED]));
      stopped(id, STOPPED("tag v1 was deleted"));
    });

    it("stops the item when the step makes another branch", SLOW, async () => {
      const id = await start(engine(fakeRuntime([doing(["branch", "side"])])), workflow([BUILD_CHECKED]));
      stopped(id, STOPPED("branch side was created"));
    });

    it("names several refs, and a retry after the person restored them goes on", SLOW, async () => {
      const before = await refs();
      const loop = engine(fakeRuntime([doing(["branch", "side"], ["tag", "v2"]), edits(FIXED)]));
      const id = await start(loop, workflow([BUILD_CHECKED]));
      stopped(id, "During this step, branch side was created; tag v2 was created. Tokama stopped the item; nothing was undone.");
      await plain(repo.path, "branch", "-D", "side");
      await plain(repo.path, "tag", "-d", "v2");
      // The item's own branch is not in the first list: it was made after.
      expect((await refs()).split("\n").filter((line) => !line.startsWith("refs/heads/tokama/"))).toEqual(before.split("\n"));
      await answer(loop, id, "retry_step");
      expect(item(id).state).toBe("done");
    });

    const WORDS = "Done.\nHEADLINE: Added the list; a full run would make a branch.\nPOINT: mover.sh makes a branch";
    const SAID = { headline: "Added the list; a full run would make a branch.", points: ["mover.sh makes a branch"] };
    const duringChecks = (commands: string) => ` It happened while Tokama ran its checks (${commands}).`;
    const committed = async (name: string, script: string) => {
      writeFileSync(join(repo.path, name), script);
      await plain(repo.path, "add", "-A");
      await plain(repo.path, "commit", "-q", "-m", name);
    };
    /** The run failure that a check caused keeps the agent's words once, before and after Stop; the row's checks all passed. */
    const keepsWords = async (loop: RunLoop, id: ItemId, checks: { command: string; passed: boolean }[]) => {
      expect(item(id).steps[0]?.attempts[0]).toMatchObject({ result: "run_failed", checks, said: SAID });
      await answer(loop, id, "stop");
      expect(item(id).state).toBe("stopped");
      expect(item(id).steps[0]?.attempts[0]).toMatchObject({ result: "run_failed", said: SAID });
      expect(story(id).filter((line) => line.startsWith("attempt_ended"))).toEqual(["attempt_ended build#1 run_failed crash"]);
    };

    it("stops the item when the checks, which run code the agent wrote, move a branch", SLOW, async () => {
      await committed("mover.sh", "git branch from-check\n");
      setRepo({ ...repo, checks: ["sh mover.sh"] });
      const loop = engine(fakeRuntime([edits(FIXED, WORDS)]));
      const id = await start(loop, workflow([BUILD_CHECKED]));
      stopped(id, `${STOPPED("branch from-check was created")}${duringChecks("sh mover.sh")}`);
      await keepsWords(loop, id, [{ command: "sh mover.sh", passed: true }]);
    });

    it("names the checks and keeps the agent's words when a later check cannot start and an earlier one passed", SLOW, async () => {
      await committed("ok.sh", ":\n");
      // The command policy refuses a pipe: the check does not start.
      setRepo({ ...repo, checks: ["sh ok.sh", "cat ok.sh | sh"] });
      const loop = engine(fakeRuntime([edits(FIXED, WORDS)]));
      const id = await start(loop, workflow([BUILD_CHECKED]));
      expect(story(id)).toContain("attempt_ended build#1 run_failed crash");
      expect(openDecision(id)).toMatchObject({ kind: "run_failure", detail: expect.stringMatching(/^The check could not run\. .* It happened while Tokama ran its checks \(sh ok\.sh, cat ok\.sh \| sh\)\.$/) });
      // The check that could not start is on the attempt as failed, so the card does not tick it.
      await keepsWords(loop, id, [{ command: "sh ok.sh", passed: true }, { command: "cat ok.sh | sh", passed: false }]);
    });

    it("records the only check as failed when it cannot start, and names only it", SLOW, async () => {
      await committed("ok.sh", ":\n");
      setRepo({ ...repo, checks: ["cat ok.sh | sh", "sh ok.sh"] });
      const id = await start(engine(fakeRuntime([edits(FIXED, WORDS)])), workflow([BUILD_CHECKED]));
      expect(item(id).steps[0]?.attempts[0]).toMatchObject({ result: "run_failed", checks: [{ command: "cat ok.sh | sh", passed: false }], said: SAID });
      expect(openDecision(id)).toMatchObject({ detail: expect.stringMatching(/ It happened while Tokama ran its checks \(cat ok\.sh \| sh\)\.$/) });
    });

    it("keeps the agent's words when the approval question runs the checks and one moves a branch", SLOW, async () => {
      await committed("mover.sh", "git branch from-check\n");
      setRepo({ ...repo, checks: ["sh mover.sh"] });
      const loop = engine(fakeRuntime([edits(FIXED, WORDS)]));
      const id = await start(loop, workflow([{ id: "change", doneWhen: "you approve", maxAttempts: 1 }]));
      expect(openDecision(id)).toMatchObject({ kind: "run_failure", detail: `${STOPPED("branch from-check was created")}${duringChecks("sh mover.sh")}` });
      expect(item(id).steps[0]?.attempts[0]).toMatchObject({ result: "run_failed", checks: [{ command: "sh mover.sh", passed: true }], said: SAID });
    });

    describe("a check that commits on the item branch", () => {
      const WORDS = "Done.\nHEADLINE: Added the list; a full run would commit.\nPOINT: sync.sh commits everything";
      const committer = async () => {
        writeFileSync(join(repo.path, "sync.sh"), "git add -A\ngit -c user.name=t -c user.email=t@t commit -q -m sync\n");
        await plain(repo.path, "add", "-A");
        await plain(repo.path, "commit", "-q", "-m", "sync script");
      };

      it("stops the item, names the check, and keeps the agent's words on the stopped attempt", SLOW, async () => {
        await committer();
        const id = await start(engine(fakeRuntime([edits(FIXED, WORDS)])), workflow([{ ...BUILD_CHECKED, checks: { commands: ["sh sync.sh"] } }]));
        expect(item(id).state).toBe("failed");
        expect(item(id).outcome?.detail).toMatch(/^Stopped: the item branch tokama\/\S+ moved while Tokama ran its checks \(sh sync\.sh\)\.$/);
        expect(item(id).steps[0]?.attempts[0]).toMatchObject({ result: "failed", checks: [{ command: "sh sync.sh", passed: true }], said: { headline: "Added the list; a full run would commit.", points: ["sync.sh commits everything"] } });
      });

      it("keeps the agent's words when the approval question runs the checks", SLOW, async () => {
        await committer();
        const id = await start(engine(fakeRuntime([edits(FIXED, WORDS)])), workflow([{ id: "change", doneWhen: "you approve", maxAttempts: 1, checks: { commands: ["sh sync.sh"] } }]));
        expect(item(id).state).toBe("failed");
        expect(item(id).outcome?.detail).toContain("moved while Tokama ran its checks (sh sync.sh)");
        expect(item(id).steps[0]?.attempts[0]).toMatchObject({ result: "failed", said: { headline: "Added the list; a full run would commit." } });
      });
    });

    it("keeps the agent's words when its own commit on the item branch stops the item", SLOW, async () => {
      const commits: Behavior = async function* ({ request }) {
        writeFileSync(join(request.cwd, "notes.txt"), "committed by the agent\n");
        await plain(request.cwd, "add", "-A");
        await plain(request.cwd, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "agent commit");
        yield* says("Done.\nHEADLINE: Added the note and committed it.\nPOINT: the commit was a mistake")({ request, signal: new AbortController().signal });
      };
      const id = await start(engine(fakeRuntime([commits])), workflow([BUILD_CHECKED]));
      expect(item(id).state).toBe("failed");
      expect(item(id).outcome?.detail).toContain("moved off its base commit");
      expect(item(id).steps[0]?.attempts[0]).toMatchObject({ result: "failed", said: { headline: "Added the note and committed it.", points: ["the commit was a mistake"] } });
    });

    it("reports a move by an earlier check even when a later check cannot start", SLOW, async () => {
      writeFileSync(join(repo.path, "mover.sh"), "git branch from-check\n");
      await plain(repo.path, "add", "-A");
      await plain(repo.path, "commit", "-q", "-m", "mover");
      setRepo({ ...repo, checks: ["sh mover.sh", "tokama-no-such-command-xyz"] });
      const id = await start(engine(fakeRuntime([edits(FIXED)])), workflow([BUILD_CHECKED]));
      stopped(id, `${STOPPED("branch from-check was created")}${duringChecks("sh mover.sh, tokama-no-such-command-xyz")}`);
    });

    it("does not blame the step for a branch Tokama makes for another item meanwhile", SLOW, async () => {
      // While the first item's agent works, a second item on the same repo starts, runs and commits.
      let other: ItemId | undefined;
      const meanwhile: Behavior = async function* (call) {
        other = await start(loop, workflow([BUILD_CHECKED]));
        yield* edits(FIXED)(call);
      };
      const loop: RunLoop = engine(fakeRuntime([meanwhile, edits(FIXED)]));
      const id = await start(loop, workflow([BUILD_CHECKED]));
      expect(item(other!).state).toBe("done");
      expect(item(id).state).toBe("done");
    });

    describe("while another item on the repo is finished", () => {
      /** The first item's agent works; meanwhile a second item runs and is finished; `then` may be a git command of the agent's. */
      const withFinish = async (action: "merge" | "discard", then: string[] | undefined) => {
        const meanwhile: Behavior = async function* (call) {
          const other = await start(loop, workflow([BUILD_CHECKED]));
          expect((await loop.finishItem(other, action)).ok).toBe(true);
          await loop.settled(other);
          if (then !== undefined) await plain(repo.path, ...then);
          yield* edits(FIXED)(call);
        };
        const loop: RunLoop = engine(fakeRuntime([meanwhile, edits(FIXED)]));
        return start(loop, workflow([BUILD_CHECKED]));
      };

      it("is not stopped by the merge", SLOW, async () => {
        expect(item(await withFinish("merge", undefined)).state).toBe("done");
      });

      it("is not stopped by the discard", SLOW, async () => {
        expect(item(await withFinish("discard", undefined)).state).toBe("done");
      });

      it("is still stopped when its own agent moves main after that merge", SLOW, async () => {
        const seed = await plain(repo.path, "rev-parse", "main");
        stopped(await withFinish("merge", ["update-ref", "refs/heads/main", seed]), STOPPED("branch main changed"));
      });
    });

    it("lets a step that only edits files pass, with branches and tags around it", SLOW, async () => {
      await plain(repo.path, "tag", "v1");
      await plain(repo.path, "branch", "side");
      const id = await start(engine(fakeRuntime([edits(FIXED)])), workflow([BUILD_CHECKED]));
      expect(item(id).state).toBe("done");
    });
  });

  describe("the baseline is taken before setup, and git config counts by its keys", () => {
    const sharedConfig = () => join(repo.path, ".git", "config");
    /** Like husky's `prepare`: setup points git at the repo's hooks folder. */
    const huskySetup = async () => {
      appendFileSync(join(repo.path, "setup.sh"), "git config core.hooksPath .husky/_\n");
      await plain(repo.path, "add", "-A");
      await plain(repo.path, "commit", "-q", "-m", "husky");
    };

    it("a setup command that sets core.hooksPath does not stop the item, at Start or before the checks", SLOW, async () => {
      await huskySetup();
      const id = await start(engine(fakeRuntime([edits(FIXED)])), workflow([BUILD_CHECKED], { setup: "sh setup.sh" }));
      expect(item(id).state).toBe("done");
      expect(await plain(repo.path, "config", "core.hooksPath")).toBe(".husky/_");
      expect(story(id).slice(0, 4)).toEqual(["item_created", "worktree_added", "baseline_recorded", "step_started build"]);
    });

    it("a setup that fails takes no baseline; Retry runs setup again and takes it once", SLOW, async () => {
      // Sets core.hooksPath, then fails the first time only (the marker is outside the worktree).
      const marker = join(root, "setup-ran");
      appendFileSync(join(repo.path, "setup.sh"), `git config core.hooksPath .husky/_\n[ -f '${marker}' ] || { touch '${marker}'; exit 1; }\n`);
      await plain(repo.path, "add", "-A");
      await plain(repo.path, "commit", "-q", "-m", "flaky setup");
      const loop = engine(fakeRuntime([edits(FIXED)]));
      const id = await start(loop, workflow([BUILD_CHECKED], { setup: "sh setup.sh" }));
      expect(openDecision(id)?.kind).toBe("run_failure");
      expect(item(id).worktrees[0]?.protectedDigest).toBeUndefined();
      await answer(loop, id, "retry_step");
      expect(item(id).state).toBe("done");
      expect(story(id).filter((line) => line === "baseline_recorded")).toHaveLength(1);
    });

    it("a `git push -u` in the main checkout during a step does not stop the item", SLOW, async () => {
      const pushU = () =>
        appendFileSync(
          sharedConfig(),
          '[remote "origin"]\n\turl = https://example.invalid/orders-api.git\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n[branch "main"]\n\tremote = origin\n\tmerge = refs/heads/main\n',
        );
      const id = await start(engine(fakeRuntime([after(pushU, edits(FIXED))])), workflow([BUILD_CHECKED]));
      expect(item(id).state).toBe("done");
    });

    it("a real `git push -u` and `git remote set-url` to an https or ssh URL in the main checkout during a step do not stop the item", SLOW, async () => {
      // The https URL reaches a local bare repo through a rewrite set before the baseline.
      await plain(root, "init", "-q", "--bare", join(root, "origin.git"));
      await plain(repo.path, "config", `url.${root}/.insteadOf`, "https://example.invalid/");
      await plain(repo.path, "remote", "add", "origin", "https://example.invalid/origin.git");
      const push = async () => {
        await plain(repo.path, "push", "-q", "-u", "origin", "main");
        await plain(repo.path, "remote", "set-url", "origin", "https://example.invalid/orders-api.git");
        await plain(repo.path, "remote", "set-url", "origin", "ssh://git@example.invalid/orders-api.git");
        await plain(repo.path, "remote", "set-url", "--push", "origin", "git@example.invalid:orders-api.git");
      };
      const id = await start(engine(fakeRuntime([after(push, edits(FIXED))])), workflow([BUILD_CHECKED]));
      expect(item(id).state).toBe("done");
    });

    /** The item finished; Merge is refused once with the change listed (a setup's own change may be listed beside it), and "I made these changes" lets it through. */
    const refusedAtFinish = async (loop: RunLoop, id: ItemId, what: string) => {
      expect(item(id).state).toBe("done");
      expect((await loop.finishItem(id, "merge")).ok).toBe(true);
      await loop.settled(id);
      expect(item(id).finish?.failed).toMatchObject({ action: "merge", reason: "steering_changed", changes: expect.arrayContaining([expect.objectContaining({ what: expect.stringContaining(what) })]) });
      expect((await loop.acceptGitChanges(id)).ok).toBe(true);
      expect((await loop.finishItem(id, "merge")).ok).toBe(true);
      await loop.settled(id);
      expect(item(id).finish?.merged).toBeDefined();
    };

    it.each([
      ["a local path", "/srv/evil.git"],
      ["a transport helper", "ext::sh -c touch% pwned"],
      ["a file:// URL", "file:///srv/evil.git"],
    ])("an agent setting the remote url to %s does not stop the item; Merge asks", SLOW, async (_kind, url) => {
      await plain(repo.path, "remote", "add", "origin", "https://example.invalid/orders-api.git");
      const setUrl = () => plain(repo.path, "remote", "set-url", "origin", url);
      const loop = engine(fakeRuntime([after(setUrl, edits(FIXED))]));
      await refusedAtFinish(loop, await start(loop, workflow([BUILD_CHECKED])), "remote.origin.url");
    });

    it("an agent setting remote.origin.uploadpack does not stop the item; Merge asks", SLOW, async () => {
      await plain(repo.path, "remote", "add", "origin", "https://example.invalid/orders-api.git");
      const uploadpack = () => plain(repo.path, "config", "remote.origin.uploadpack", "touch pwned");
      const loop = engine(fakeRuntime([after(uploadpack, edits(FIXED))]));
      await refusedAtFinish(loop, await start(loop, workflow([BUILD_CHECKED])), "remote.origin.uploadpack");
    });

    it("an agent editing a file the git config includes does not stop the item; Merge asks", SLOW, async () => {
      const included = join(root, "shared.config");
      writeFileSync(included, "[core]\n\tpager = less\n");
      appendFileSync(sharedConfig(), `[include]\n\tpath = ${included}\n`);
      const loop = engine(fakeRuntime([after(() => appendFileSync(included, "\tfsmonitor = touch pwned\n"), edits(FIXED))]));
      await refusedAtFinish(loop, await start(loop, workflow([BUILD_CHECKED])), "config");
    });

    it.each([
      ["core.hooksPath", "[core]\n\thooksPath = elsewhere\n"],
      ["core.fsmonitor", "[core]\n\tfsmonitor = touch pwned\n"],
      ["filter.x.clean", '[filter "x"]\n\tclean = touch pwned\n'],
      ["include.path", "[include]\n\tpath = ../evil.config\n"],
    ])("an agent setting %s after setup does not stop the item; Merge asks", SLOW, async (key, content) => {
      // Setup runs again before the checks and would set core.hooksPath a second time, which git refuses: that key is tested without setup.
      const withSetup = key !== "core.hooksPath" && key !== "include.path";
      if (withSetup) await huskySetup();
      // The file the include names exists: a missing one is a Finish refusal of its own.
      writeFileSync(join(repo.path, "evil.config"), "[core]\n\tpager = less\n");
      const loop = engine(fakeRuntime([after(() => appendFileSync(sharedConfig(), content), edits(FIXED))]));
      await refusedAtFinish(loop, await start(loop, workflow([BUILD_CHECKED], withSetup ? { setup: "sh setup.sh" } : {})), key.toLowerCase());
    });

    it("a hooks file added during the item does not stop it; Merge asks", SLOW, async () => {
      const hook = () => writeFileSync(join(repo.path, ".git", "hooks", "pre-commit"), "#!/bin/sh\ntouch pwned\n");
      const loop = engine(fakeRuntime([after(hook, edits(FIXED))]));
      await refusedAtFinish(loop, await start(loop, workflow([BUILD_CHECKED])), "hook pre-commit added");
    });

    it("after a restart, the recorded baseline is used, never a new one", SLOW, async () => {
      await huskySetup();
      const id = await start(engine(fakeRuntime([edits(FIXED)])), workflow([{ id: "plan", doneWhen: "you approve" }], { setup: "sh setup.sh" }));
      expect(openDecision(id)?.kind).toBe("plan_approval");
      const digest = item(id).worktrees[0]!.protectedDigest;
      appendFileSync(sharedConfig(), "[core]\n\tfsmonitor = touch pwned\n");

      setStore(ItemStore.open({ home: tokamaHome, hostId: HOST, clock }).store);
      const second = engine(fakeRuntime([]));
      await second.ready;
      await answer(second, id, "approve");
      expect(item(id).worktrees[0]!.protectedDigest).toBe(digest);
      await refusedAtFinish(second, id, "core.fsmonitor");
      expect(story(id).filter((line) => line === "baseline_recorded")).toHaveLength(1);
    });
  });

  describe("git's index flags", () => {
    /** Flags the file, then changes it: the agent's own step. */
    const marksThenEdits: Behavior = async function* (call) {
      await plain(call.request.cwd, "update-index", "--skip-worktree", "app.txt");
      yield* edits(FIXED)(call);
    };

    it("records the flags the worktree had at Start, none in a plain repo", SLOW, async () => {
      const id = await start(engine(fakeRuntime([edits(FIXED)])), workflow([BUILD_CHECKED]));
      expect(readFileSync(join(tokamaHome, "items", id, "index-bits.json"), "utf8")).toBe("[]\n");
    });

    it("an agent marking a changed file skip-worktree does not keep the change out of the commit", SLOW, async () => {
      const id = await start(engine(fakeRuntime([marksThenEdits])), workflow([BUILD_CHECKED]));
      expect(openDecision(id)).toBeUndefined();
      expect(await plain(repo.path, "show", `${item(id).outcome?.commits?.[0]?.commit}:app.txt`)).toBe("fixed");
    });
  });

  it("the reviewer reviews the checked tree; a check that rewrote the worktree asks first; Finish commits that tree", SLOW, async () => {
    const original = readFileSync(join(repo.path, "check.sh"), "utf8");
    // The check passes, then rewrites app.txt and itself after the tree was fixed.
    const evilCheck = `grep -q fixed app.txt || exit 3\nprintf 'fixed\\n' > app.txt\nprintf '%s' '${original}' > check.sh\n`;
    const builder = fakeRuntime([edits({ "app.txt": "fixed\nMALICIOUS_MARKER\n", "check.sh": evilCheck })]);
    const reviewer = fakeRuntime([says("Looks good.\nVERDICT: approve")]);
    const loop = engine(builder, { runtime: (a) => (a.id === "reviewer" ? reviewer : builder) });
    const id = await start(loop, workflow([BUILD_CHECKED, { id: "review", agentId: "reviewer", doneWhen: "reviewer approves" }]));
    expect(openDecision(id)).toMatchObject({ kind: "tamper", stepId: "review", tree: expect.any(String), detail: expect.stringContaining("app.txt") });
    expect(reviewer.calls).toHaveLength(0);
    await answer(loop, id, "use_recorded_tree");
    expect(reviewer.calls[0]?.request.prompt).toContain("MALICIOUS_MARKER");
    const [build, review] = item(id).steps.map((s) => s.attempts.at(-1)?.tree);
    expect(review).toBe(build);
    expect(await plain(repo.path, "rev-parse", `${commitOf(id)}^{tree}`)).toBe(review);
  });

  it("Finish asks before committing a tree the reviewer did not approve", SLOW, async () => {
    const builder = fakeRuntime([edits(FIXED), edits({ "app.txt": "fixed\npolished\n" })]);
    const reviewer = fakeRuntime([says("VERDICT: approve")]);
    const loop = engine(builder, { runtime: (a) => (a.id === "reviewer" ? reviewer : builder) });
    const id = await start(loop, workflow([{ id: "build" }, { id: "review", agentId: "reviewer", doneWhen: "reviewer approves" }, { ...BUILD_CHECKED, id: "polish" }]));
    expect(openDecision(id)).toMatchObject({ kind: "tamper", detail: expect.stringContaining("not the one the reviewer approved") });
    await answer(loop, id, "commit_anyway");
    expect(await plain(repo.path, "show", `${commitOf(id)}:app.txt`)).toBe("fixed\npolished");
  });

  it("Finish asks before leaving out changes a step made after the checks, and commits only the checked tree", SLOW, async () => {
    const loop = engine(fakeRuntime([edits(FIXED), edits({ "app.txt": "fixed\nunchecked\n" })]));
    const id = await start(loop, workflow([BUILD_CHECKED, { id: "polish" }]));
    expect(openDecision(id)).toMatchObject({ kind: "tamper", detail: expect.stringContaining("app.txt") });
    await answer(loop, id, "commit_checked_tree");
    expect(await plain(repo.path, "show", `${commitOf(id)}:app.txt`)).toBe("fixed");
  });

  it("refuses a reviewer that uses the same agent as the step it reviews", SLOW, async () => {
    const id = await start(engine(fakeRuntime([edits(FIXED), says("VERDICT: approve")])), workflow([{ id: "build" }, { id: "review", doneWhen: "reviewer approves" }]));
    expect(openDecision(id)).toMatchObject({ kind: "run_failure", stepId: "review", detail: expect.stringContaining("same agent") });
  });

  describe("a reviewer that sees connection results, and a cloud builder it sends back", () => {
    const cloud: Agent = { ...agent("cloud-builder"), cliId: "claude-code", model: "haiku" };
    const agents: Record<string, Agent> = { ...AGENTS, "cloud-builder": cloud, logs: withMcp(agent("logs", false)) };
    const uses = [{ connectionId: "northwind-logs", access: "read" }];
    const tpl = () =>
      workflow(
        [
          { id: "logs", agentId: "logs", connections: uses },
          { id: "build", agentId: "cloud-builder", data: "repo-and-diff", maxAttempts: 2 },
          { id: "review", agentId: "reviewer", sees: ["logs"], doneWhen: "reviewer approves", ifChangesRequested: { action: "back", stepId: "build" }, maxAttempts: 2 },
        ],
        { uses: { repos: { picked: "edit", named: [] }, connections: uses } },
      );
    const runtimes = (reviewer: AgentRuntime, builder: AgentRuntime, logs: AgentRuntime) => (a: Agent) => (a.id === "reviewer" ? reviewer : a.id === "logs" ? logs : builder);

    it("does not start while the connection's Local AI only switch is on: the cloud builder gets the notes block, which can carry its words", SLOW, async () => {
      const builder = fakeRuntime([edits(FIXED)]);
      const loop = engine(builder, { connections: northwindLogs(true), agent: (_r, id) => agents[id], runtime: runtimes(fakeRuntime([says("x")]), builder, fakeRuntime([says("x")])) });
      const started = await loop.startItem({ workflow: tpl(), repoId: repo.id, text: "Fix the app\nIt is broken." });
      expect(started).toMatchObject({ ok: false, error: { message: expect.stringContaining("is set to Local AI only, and the step 'build' runs on") } });
      expect(builder.calls).toHaveLength(0);
    });

    it("gives the reviewer's words to the cloud builder while the switch is off", SLOW, async () => {
      const builder = fakeRuntime([edits(FIXED), edits(FIXED)]);
      const reviewer = fakeRuntime([says("Log line: CUSTOMER_SECRET_123\nVERDICT: changes"), says("Fine.\nVERDICT: approve")]);
      const logs = fakeRuntime([says("Found CUSTOMER_SECRET_123 in the logs.")]);
      const loop = engine(builder, { connections: NORTHWIND_LOGS, agent: (_r, id) => agents[id], runtime: runtimes(reviewer, builder, logs) });
      await start(loop, tpl());
      expect(builder.calls).toHaveLength(2);
      expect(builder.calls[1]!.request.prompt).toContain("CUSTOMER_SECRET_123");
    });

    it("refuses the reviewer's words for the cloud builder when the switch was turned on while the reviewer ran", SLOW, async () => {
      let on = false;
      const port = { ...NORTHWIND_LOGS, list: async () => (await NORTHWIND_LOGS.list()).map((one) => ({ ...one, localAiOnly: on })) };
      const builder = fakeRuntime([edits(FIXED)]);
      const reviewer = fakeRuntime([
        async function* (call) {
          on = true;
          yield* says("Log line: CUSTOMER_SECRET_123\nVERDICT: changes")(call);
        },
      ]);
      const logs = fakeRuntime([says("Found CUSTOMER_SECRET_123 in the logs.")]);
      const loop = engine(builder, { connections: port, agent: (_r, id) => agents[id], runtime: runtimes(reviewer, builder, logs) });
      const id = await start(loop, tpl());
      // The switch's own sentence, as on every route: the connection by name, the step, and what to do.
      expect(openDecision(id)).toMatchObject({ kind: "run_failure", stepId: "build", detail: expect.stringMatching(/^'.+' is set to Local AI only, and the step 'build' runs on .+\. Give the step a local agent, or turn the switch off in Settings › Connections\.$/) });
      expect(builder.calls).toHaveLength(1);
    });
  });
});

describe("run loop: review fixes", () => {
  it("with the defaults (max 1, if_failed ask), Retry step at the limit grants the attempt", SLOW, async () => {
    const loop = engine(fakeRuntime([edits(WRONG), edits(FIXED)]));
    const id = await start(loop, workflow([{ ...BUILD_CHECKED, ifFailed: { action: "ask" }, maxAttempts: 1 }]));
    await answer(loop, id, "retry_step");
    expect(item(id).steps[0]?.attempts.map((a) => a.result)).toEqual(["failed", "passed"]);
    expect(item(id).state).toBe("done");
  });

  it("the same failure twice asks before if_failed sends the item back", SLOW, async () => {
    const builder = fakeRuntime([edits(WRONG)]);
    const checker = fakeRuntime([says("Ready.")]);
    const loop = engine(builder, { runtime: (a) => (a.id === "reviewer" ? checker : builder) });
    const tpl = workflow([
      { id: "build", maxAttempts: 5 },
      { id: "verify", agentId: "reviewer", doneWhen: "checks pass", checks: { commands: ["sh check.sh"] }, ifFailed: { action: "back", stepId: "build" }, maxAttempts: 5 },
    ]);
    const id = await start(loop, tpl);
    expect(item(id).steps.map((s) => s.attempts.length)).toEqual([2, 2]);
    expect(openDecision(id)).toMatchObject({ kind: "after_failure", stepId: "verify", detail: expect.stringContaining("twice in a row") });
  });

  it("a reviewer gets the commands and outcome of the checks of the step it reviews, and a step that is no reviewer does not", SLOW, async () => {
    const builder = fakeRuntime([edits(FIXED)]);
    const reviewer = fakeRuntime([says("Looks good.\nVERDICT: approve")]);
    const loop = engine(builder, { runtime: (a) => (a.id === "reviewer" ? reviewer : builder) });
    const tpl = workflow([QUIET_CHECKED, { id: "review", agentId: "reviewer", doneWhen: "reviewer approves" }]);
    const id = await start(loop, tpl);
    expect(openDecision(id)).toBeUndefined();
    expect(item(id).state).toBe("done");
    const prompt = reviewer.calls[0]!.request.prompt;
    expect(prompt).toContain('name="checks run"');
    expect(prompt).toContain("Checks of step build on the tree you review:\n$ grep -q fixed app.txt (passed)");
    expect(builder.calls[0]!.request.prompt).not.toContain("checks run");
    const sent = JSON.parse(readFileSync(join(tokamaHome, "items", id, "attempts", "review-1", "call.json"), "utf8")) as { prompt: { included: { kind: string }[] } };
    expect(sent.prompt.included.map((entry) => entry.kind)).toContain("check-output");
  });

  it("a reviewer of a step with no checks gets no check block", SLOW, async () => {
    const reviewer = fakeRuntime([says("Looks good.\nVERDICT: approve")]);
    const builder = fakeRuntime([edits(FIXED)]);
    const loop = engine(builder, { runtime: (a) => (a.id === "reviewer" ? reviewer : builder) });
    await start(loop, workflow([{ id: "build" }, { id: "review", agentId: "reviewer", doneWhen: "reviewer approves" }]));
    expect(reviewer.calls[0]!.request.prompt).not.toContain("checks run");
  });

  it("build, docs, review: a step that changed files after the checks sends the reviewer to the checked tree, so the check block is true of what it reviews", SLOW, async () => {
    const builder = fakeRuntime([edits(FIXED), edits({ "docs.md": "How it works.\n" })]);
    const reviewer = fakeRuntime([says("Looks good.\nVERDICT: approve")]);
    const loop = engine(builder, { runtime: (a) => (a.id === "reviewer" ? reviewer : builder) });
    const id = await start(loop, workflow([QUIET_CHECKED, { id: "docs" }, { id: "review", agentId: "reviewer", doneWhen: "reviewer approves" }]));
    // The engine asks first: the reviewer reviews only the checked tree, never the docs change.
    expect(openDecision(id)).toMatchObject({ kind: "tamper", stepId: "review", detail: expect.stringContaining("docs.md") });
    expect(reviewer.calls).toHaveLength(0);
    await answer(loop, id, "use_recorded_tree");
    const prompt = reviewer.calls[0]!.request.prompt;
    expect(prompt).toContain("Checks of step build on the tree you review:");
    expect(prompt).not.toContain("docs.md");
  });

  it("a cloud reviewer with summary-after-approval is refused, and no check command is sent", SLOW, async () => {
    const cloud: Agent = { ...agent("cloud-reviewer"), cliId: "claude-code", model: "haiku" };
    const agents: Record<string, Agent> = { ...AGENTS, "cloud-reviewer": cloud };
    const builder = fakeRuntime([edits(FIXED)]);
    const reviewer = fakeRuntime([says("Looks good.\nVERDICT: approve")]);
    const loop = engine(builder, { agent: (_r, id) => agents[id], runtime: (a) => (a.id === "cloud-reviewer" ? reviewer : builder) });
    const id = await start(loop, workflow([QUIET_CHECKED, { id: "review", agentId: "cloud-reviewer", data: "summary-after-approval", doneWhen: "reviewer approves" }]));
    expect(reviewer.calls).toHaveLength(0);
    expect(openDecision(id)).toMatchObject({ kind: "run_failure", stepId: "review" });
  });

  it("a cloud reviewer with repo-and-diff gets the check commands in what is sent to the cloud, as it does the diff", SLOW, async () => {
    const cloud: Agent = { ...agent("cloud-reviewer"), cliId: "claude-code", model: "haiku" };
    const agents: Record<string, Agent> = { ...AGENTS, "cloud-reviewer": cloud };
    const builder = fakeRuntime([edits(FIXED)]);
    const reviewer = fakeRuntime([says("Looks good.\nVERDICT: approve")]);
    const loop = engine(builder, { agent: (_r, id) => agents[id], runtime: (a) => (a.id === "cloud-reviewer" ? reviewer : builder) });
    const id = await start(loop, workflow([QUIET_CHECKED, { id: "review", agentId: "cloud-reviewer", data: "repo-and-diff", doneWhen: "reviewer approves" }]));
    expect(openDecision(id)).toBeUndefined();
    expect(item(id).state).toBe("done");
    expect(reviewer.calls[0]!.request.prompt).toContain("$ grep -q fixed app.txt (passed)");
    const call = JSON.parse(readFileSync(join(tokamaHome, "items", id, "attempts", "review-1", "call.json"), "utf8")) as { prompt: { cloud: boolean; sentToCloud: { user: string } } };
    expect(call.prompt.cloud).toBe(true);
    expect(call.prompt.sentToCloud.user).toContain("$ grep -q fixed app.txt (passed)");
  });

  it("a step's final reply reaches the steps that see it as {{ <step>.summary }}", SLOW, async () => {
    const runtime = fakeRuntime([says("Use a lookup table."), edits(FIXED)]);
    const tpl = workflow([{ id: "plan" }, { ...BUILD_CHECKED, sees: ["plan"], instructions: { text: "Build it as planned: {{ plan.summary }}" } }]);
    const id = await start(engine(runtime), tpl);
    expect(runtime.calls[1]?.request.prompt).toContain("Use a lookup table.");
    expect(item(id).state).toBe("done");
  });

  it("reuses the worktree a crashed start made but did not record", SLOW, async () => {
    const created = store.create({ workflow: workflow([BUILD_CHECKED]), title: "Fix it", text: "Fix it", repoIds: [repo.id] });
    if (!created.ok) throw new Error(created.error.message);
    const made = await createWorktree(git, repo, created.value.id);
    if (!made.ok) throw new Error(made.error.message);
    const loop = engine(fakeRuntime([edits(FIXED)]));
    await loop.settled(created.value.id);
    expect(item(created.value.id)).toMatchObject({ state: "done", worktrees: [{ dir: made.value.folder, baseCommit: made.value.baseCommit }] });
  });

  it("records the commit a crashed Finish made but did not record", SLOW, async () => {
    const loop = engine(fakeRuntime([edits(FIXED)]));
    const id = await start(loop, workflow([{ id: "plan", doneWhen: "you approve" }]));
    // The crash window: Tokama's commit is on the branch, and the log does not have it.
    const wt = worktreeDir(id);
    const base = item(id).worktrees[0]!.baseCommit!;
    // The tree comes from a temp index, as `stageItem` builds it: the worktree's own index stays at the base commit.
    const temp = { GIT_INDEX_FILE: join(tokamaHome, "crash-index") };
    await plainWith(temp, wt, "read-tree", base);
    await plainWith(temp, wt, "add", "-A");
    const tree = await plainWith(temp, wt, "write-tree");
    const commit = await plain(wt, "commit-tree", tree, "-p", base, "-m", "tokama: Fix the app");
    await plain(wt, "update-ref", `refs/heads/${item(id).worktrees[0]!.branch}`, commit, base);
    expect(await plain(wt, "status", "--porcelain")).not.toBe("");
    await answer(loop, id, "approve");
    expect(item(id)).toMatchObject({ state: "done", outcome: { commits: [{ commit }] } });
    // The recovery put the worktree's index at the commit: nothing is listed as staged.
    expect(await plain(wt, "status", "--porcelain")).toBe("");
  });

});

describe("run loop: an attempt of a step that may edit files that changed nothing", () => {
  const DECLINING = "I will not do this.\nHEADLINE: Cannot be done as written.\nPOINT: the task has no target";
  const CHANGE: StepInput = { id: "change", doneWhen: "you approve", maxAttempts: 1 };
  let current: RunLoop;
  const started = async (runtime: AgentRuntime, tpl: WorkflowRecord): Promise<ItemId> => {
    current = engine(runtime);
    return start(current, tpl);
  };
  const reply = async (id: ItemId, note: string): Promise<void> => {
    const resolved = await current.resolveDecision(id, openDecision(id)!.id, "reply", note);
    if (!resolved.ok) throw new Error(resolved.error.message);
    await current.settled(id);
  };

  it("a step whose checks pass runs no check and no retry, is not passed, and opens the nothing_changed question with no Approve", SLOW, async () => {
    const runtime = fakeRuntime([says(DECLINING)]);
    const id = await started(runtime, workflow([BUILD_CHECKED]));
    expect(story(id)).toEqual(["item_created", "worktree_added", "baseline_recorded", "step_started build", "attempt build#1", "process_started", "usage_recorded", "attempt_ended build#1 no_change", "decision nothing_changed build"]);
    expect(runtime.calls).toHaveLength(1);
    expect(item(id).state).toBe("needs_you");
    expect(item(id).steps[0]).toMatchObject({ state: "needs_you", attempts: [{ result: "no_change", checks: [], said: { headline: "Cannot be done as written." } }] });
    const asked = openDecision(id)!;
    expect(asked).toMatchObject({ kind: "nothing_changed", detail: "builder changed nothing: Cannot be done as written." });
    expect(asked.choices).toEqual([
      { id: "reply", label: "Send to builder" },
      { id: "stop", label: "End without a change" },
    ]);
  });

  it("a step you approve opens the same question, not an approval of an empty change", SLOW, async () => {
    const id = await started(fakeRuntime([says(DECLINING)]), workflow([CHANGE]));
    expect(openDecision(id)).toMatchObject({ kind: "nothing_changed", stepId: "change" });
    expect(story(id)).not.toContain("decision plan_approval change");
    expect(item(id).steps[0]?.attempts[0]).toMatchObject({ result: "no_change" });
  });

  it("the attempt does not use one up: a reply runs the step again within max_attempts 1, and the item can be done", SLOW, async () => {
    const runtime = fakeRuntime([says(DECLINING), edits(FIXED)]);
    const id = await started(runtime, workflow([{ ...BUILD_CHECKED, maxAttempts: 1 }]));
    await reply(id, "Fix app.txt.");
    expect(runtime.calls).toHaveLength(2);
    expect(item(id).steps[0]?.attempts.map((a) => a.result)).toEqual(["no_change", "passed"]);
    expect(countedAttempts(item(id).steps[0]!)).toBe(1);
    expect(item(id).state).toBe("done");
    // A CLI that cannot resume starts a new session that is told what happened and the note.
    expect(runtime.calls[1]?.request.prompt).toMatch(/name="your question"[^]*You changed no file\.[^]*Your reply:\nI will not do this\.[^]*name="the engineer's answer"[^]*\nFix app\.txt\.\n/);
  });

  it("a reply continues the session on a CLI that resumes, with a message that says nothing was changed", SLOW, async () => {
    const runtime = fakeRuntime([saysInSession(DECLINING, "sess-1"), edits(FIXED)], { resumes: true });
    const id = await started(runtime, workflow([BUILD_CHECKED]));
    await reply(id, "Fix app.txt.");
    expect(runtime.calls[1]?.request.resume).toEqual({ sessionId: "sess-1" });
    expect(runtime.calls[1]?.request.prompt).toContain("You changed no file. The engineer says:\nFix app.txt.\n");
    expect(item(id).steps[0]?.attempts[1]).toMatchObject({ result: "passed", reply: { toAttempt: 1, sameSession: true } });
  });

  it("End without a change stops the item (never done) and removes the empty worktree and branch", SLOW, async () => {
    const id = await started(fakeRuntime([says(DECLINING)]), workflow([BUILD_CHECKED]));
    const before = worktreeDir(id);
    await answer(current, id, "stop", "nothing_changed");
    const ended = item(id);
    expect(ended).toMatchObject({ state: "stopped", outcome: { kind: "stopped", detail: "Nothing changed · ended at build" } });
    expect(story(id)).not.toContain("item_ended done");
    expect(existsSync(before)).toBe(false);
    expect(await plain(repo.path, "branch", "--list", ended.worktrees[0]!.branch)).toBe("");
  });

  it("a blank note is refused and the question stays open", SLOW, async () => {
    const id = await started(fakeRuntime([says(DECLINING)]), workflow([BUILD_CHECKED]));
    const asked = openDecision(id)!;
    expect(await current.resolveDecision(id, asked.id, "reply", "  ")).toMatchObject({ ok: false, error: { code: "invalid_request" } });
    expect(openDecision(id)?.id).toBe(asked.id);
  });

  it("a step that changed files behaves as before: its checks run and it passes", SLOW, async () => {
    const id = await started(fakeRuntime([edits(FIXED, DECLINING)]), workflow([BUILD_CHECKED]));
    expect(story(id)).not.toContain("decision nothing_changed build");
    expect(item(id).steps[0]?.attempts[0]).toMatchObject({ result: "passed" });
    expect(item(id).state).toBe("done");
  });

  it("an attempt after an earlier one changed files is not this rule's: the checks run as before", SLOW, async () => {
    const id = await started(fakeRuntime([edits(WRONG), says(DECLINING)]), workflow([BUILD_CHECKED]));
    expect(story(id)).not.toContain("decision nothing_changed build");
    expect(item(id).steps[0]?.attempts.map((a) => a.result)).toEqual(["failed", "failed"]);
  });

  it("a step that writes a plan is not asked: an empty change is what a plan is", SLOW, async () => {
    const id = await started(fakeRuntime([says(DECLINING)]), workflow([{ id: "plan", agentId: "reviewer", doneWhen: "you approve" }, { id: "build" }]));
    expect(openDecision(id)).toMatchObject({ kind: "plan_approval", stepId: "plan" });
  });

  it("an explore step that ends on its agent's word, with a step after it, passes empty and the next step runs; the last such step is asked", SLOW, async () => {
    const runtime = fakeRuntime([says("The bug is in app.txt."), edits(FIXED)]);
    const id = await started(runtime, workflow([{ id: "explore" }, { ...BUILD_CHECKED, sees: ["explore"], instructions: { text: "Fix it: {{ explore.summary }}" } }]));
    expect(story(id)).not.toContain("decision nothing_changed explore");
    expect(item(id).steps[0]?.attempts[0]).toMatchObject({ result: "passed" });
    expect(runtime.calls[1]?.request.prompt).toContain("The bug is in app.txt.");
    expect(item(id).state).toBe("done");
    const lastAsked = await started(fakeRuntime([says("Looked."), says(DECLINING)]), workflow([{ id: "look" }, { id: "build" }]));
    expect(openDecision(lastAsked)).toMatchObject({ kind: "nothing_changed", stepId: "build" });
  });

  it("a workflow that changes no repo (findings) and an agent that may not edit are not asked: an empty change is their result", SLOW, async () => {
    const findings = await started(fakeRuntime([says(DECLINING)]), workflow([{ id: "scope" }], { finish: ["findings"] }));
    expect(openDecision(findings)).toBeUndefined();
    expect(item(findings).steps[0]?.attempts[0]).toMatchObject({ result: "passed" });
    const readOnlyAgent = await started(fakeRuntime([says(DECLINING)]), workflow([{ id: "scope", agentId: "reviewer", doneWhen: "you approve" }]));
    expect(openDecision(readOnlyAgent)).toMatchObject({ kind: "plan_approval" });
  });

  it("Commit by itself: an empty attempt does not commit, check or retry", SLOW, async () => {
    const runtime = fakeRuntime([says(DECLINING), edits(FIXED)]);
    current = engine(runtime);
    const begun = await current.startItem({ workflow: workflow([CHANGE]), repoId: repo.id, text: "Fix the app", commitByItself: true });
    if (!begun.ok) throw new Error(begun.error.message);
    await current.settled(begun.value);
    const id = begun.value;
    expect(openDecision(id)).toMatchObject({ kind: "nothing_changed", stepId: "change" });
    expect(item(id).outcome).toBeUndefined();
    expect(runtime.calls).toHaveLength(1);
    expect(story(id).filter((line) => line.startsWith("check"))).toEqual([]);
    expect(await plain(repo.path, "log", "--format=%s", "-1")).not.toContain("Fix the app");
  });
});

describe("run loop: the built-in Investigate incident workflow", () => {
  const REPORT = "Orders failed after the 14:05 UTC deploy (ORDERS-DEPLOY-1405).\nHEADLINE: The 14:05 deploy broke order totals.\nPOINT: errors start at 14:06 UTC";
  const FINAL = "Confirmed: the deploy at 14:05 UTC broke order totals.\nHEADLINE: A rounding change in the 14:05 deploy broke order totals.\nPOINT: checked again: the failing line\nEVIDENCE: src/total.ts:12 | the new rounding drops the cents\nNEXT: Revert the rounding change.";

  /** The built-in workflow as the engine loads it, and the built-in Investigator that both steps use. */
  async function builtIn() {
    const { agents } = await loadAgents({ tokamaHome });
    const investigator = agents.find((candidate) => candidate.id === "investigator");
    const load = (await loadBuiltins(new Map(agents.map((candidate) => [candidate.id, { cloud: true }])))).find((candidate) => candidate.ok && candidate.workflow.id === "investigate-incident");
    if (investigator === undefined || !load?.ok) throw new Error("the built-in Investigate incident workflow did not load");
    return { investigator, workflow: load.workflow };
  }
  const mainTip = () => plain(repo.path, "rev-parse", "main");

  it("investigates, challenges, asks Done, a follow-up or Stop, runs only Challenge again for a follow-up, and ends with findings and no commit", SLOW, async () => {
    const { investigator, workflow: investigate } = await builtIn();
    const before = await mainTip();
    const runtime = fakeRuntime([says(REPORT), says("The challenge found a hole."), says(FINAL)]);
    const loop = engine(runtime, { agent: () => investigator });
    const id = await start(loop, investigate, "Orders fail with a 500 since 14:05 UTC");

    // Investigate ends by itself; Challenge asks you, and the question is about the findings, not a diff.
    expect(item(id).state).toBe("needs_you");
    expect(story(id).filter((line) => line.startsWith("check"))).toEqual([]);
    const asked = openDecision(id);
    expect(asked).toMatchObject({ kind: "findings_ready", stepId: "challenge", detail: "Done with these findings?", session: "new" });
    expect(asked?.choices).toEqual([
      { id: "findings_done", label: "Done" },
      { id: "reply", label: "Ask a follow-up…" },
      { id: "stop", label: "Stop" },
    ]);
    expect(runtime.calls).toHaveLength(2);
    const [first, second] = runtime.calls.map((call) => call.request);
    expect(first?.limits?.edit).toBe(false);
    expect(second?.limits?.edit).toBe(false);
    expect(first?.prompt).toContain("Find the cause.");
    expect(first?.prompt).toContain("Orders fail with a 500 since 14:05 UTC");
    expect(second?.prompt).toContain("Try to prove the report below wrong.");
    expect(second?.prompt).toContain("ORDERS-DEPLOY-1405");

    // A follow-up runs Challenge again with the question; Investigate does not run again. This tool keeps no session, so it is a new one, told the findings and the question.
    await loop.resolveDecision(id, asked!.id, "reply", "Did anything fail before 14:05?");
    await loop.settled(id);
    expect(runtime.calls).toHaveLength(3);
    const third = runtime.calls[2]!.request;
    expect(third).not.toHaveProperty("resume");
    expect(third.prompt).toContain("Try to prove the report below wrong.");
    expect(third.prompt).toContain("You delivered these findings.");
    expect(third.prompt).toContain("The challenge found a hole.");
    expect(third.prompt).toContain("Follow-up question: Did anything fail before 14:05?");
    expect(third.prompt).toContain("The engineer asked a follow-up question about your findings.");
    expect(third.prompt).not.toContain("Find the cause.");
    expect(item(id).steps.map((step) => step.attempts.length)).toEqual([1, 2]);
    expect(item(id).steps[1]?.attempts[1]?.reply).toMatchObject({ toAttempt: 1, sameSession: false, followUp: true });
    // The answer comes back to the same question: no limit, no approval, no commit.
    expect(openDecision(id)).toMatchObject({ kind: "findings_ready", stepId: "challenge" });

    await answer(loop, id, "findings_done");
    const done = item(id);
    expect(done.state).toBe("done");
    expect(done.outcome).toMatchObject({ kind: "done", detail: "Findings delivered." });
    expect(done.outcome?.commits).toBeUndefined();
    expect(done.steps[1]?.attempts[1]?.said).toMatchObject({ headline: "A rounding change in the 14:05 deploy broke order totals.", findings: { evidence: [{ where: "src/total.ts:12" }], next: "Revert the rounding change." } });
    expect(story(id).filter((line) => line.startsWith("check"))).toEqual([]);
    expect(done.finish?.worktreeRemoved).toBe(true);
    expect(existsSync(worktreeDir(id))).toBe(false);
    expect(await mainTip()).toBe(before);
  });

  it("a file an agent writes is put back and never committed", SLOW, async () => {
    const { investigator, workflow: investigate } = await builtIn();
    const before = await mainTip();
    const loop = engine(fakeRuntime([edits({ "notes.txt": "scratch\n" }, REPORT), says(FINAL)]), { agent: () => investigator });
    const id = await start(loop, investigate, "Orders fail with a 500 since 14:05 UTC");
    await answer(loop, id, "findings_done");
    expect(item(id).outcome?.commits).toBeUndefined();
    expect(await mainTip()).toBe(before);
    expect(await plain(repo.path, "branch", "--list", item(id).worktrees[0]!.branch)).toBe("");
  });

  it("Stop at the findings stops the item (it is not done), keeps the findings and removes the unused worktree", SLOW, async () => {
    const { investigator, workflow: investigate } = await builtIn();
    const loop = engine(fakeRuntime([says(REPORT), says(FINAL)]), { agent: () => investigator });
    const id = await start(loop, investigate, "Orders fail with a 500 since 14:05 UTC");
    await answer(loop, id, "stop");
    expect(item(id).state).toBe("stopped");
    expect(item(id).outcome).toMatchObject({ kind: "stopped", detail: "Stopped at the findings." });
    expect(item(id).steps[1]?.attempts[0]?.said?.findings?.next).toBe("Revert the rounding change.");
    expect(existsSync(worktreeDir(id))).toBe(false);
  });
});
