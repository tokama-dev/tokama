import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { Git } from "../../kernel/git/index.js";
import type { AgentRuntime } from "../../kernel/ports/index.js";
import { err } from "../../kernel/result/index.js";
import { createProcessRunner, posixOrphanTable } from "../../kernel/process/index.js";
import type { ItemId } from "../../kernel/schemas/index.js";
import { countedAttempts, openDecisions } from "../items/index.js";
import type { RunLoop } from "./index.js";
import * as RULES from "./testing/rules-text.js";
import { after, type Behavior, crashes, edits, editsThenCutLine, editsThenLeavesRunning, editsThenStoppedProcesses, fakeRuntime, hangs, refusesSession, says, saysInSession } from "./testing/fake-runtime.js";
import {
  advanceClock,
  answer,
  BUILD_CHECKED,
  engine,
  FIXED,
  git,
  item,
  log,
  openDecision,
  plain,
  plainWith,
  QUIET_CHECKED,
  repo,
  root,
  setRepo,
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

// What a step leaves running, the questions an agent asks, follow-ups about findings and a git that does not know who commits.

useRunLoopFixture();

describe("run loop: processes a step left running", () => {
  const isAlive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "EPERM" ? false : (error as NodeJS.ErrnoException).code !== "ESRCH";
    }
  };
  const until = async (condition: () => boolean, what: string) => {
    for (let waited = 0; !condition(); waited += 20) {
      if (waited > 10_000) throw new Error(`timed out waiting for ${what}`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };

  /**
   * A check that starts a detached child (its own session, so no group kill reaches it) which
   * appends to `late.txt` outside the worktree until it is stopped, and leaves it running.
   */
  const DETACH = () => {
    const late = join(root, "late.txt");
    const writer = `const fs = require("fs"); setInterval(() => fs.appendFileSync(${JSON.stringify(late)}, "x"), 50); setTimeout(() => process.exit(), 20000);`;
    return `
      const { spawn } = require("child_process");
      const fs = require("fs");
      const child = spawn(process.execPath, ["-e", ${JSON.stringify(writer)}], { detached: true, stdio: "ignore" });
      child.unref();
      fs.writeFileSync(${JSON.stringify(late + ".pid")}, String(child.pid));
      const timer = setInterval(() => {
        if (fs.existsSync(${JSON.stringify(late)})) { clearInterval(timer); process.exit(0); }
      }, 10);
    `;
  };
  const DETACHING_CHECK: StepInput = { ...BUILD_CHECKED, checks: { commands: ["node detach.js", "sh check.sh"] }, maxAttempts: 1 };
  const lateSize = () => statSync(join(root, "late.txt")).size;
  const childPid = () => Number(readFileSync(join(root, "late.txt.pid"), "utf8"));
  const killChild = () => {
    try {
      process.kill(childPid(), "SIGKILL");
    } catch {
      // never started, or gone
    }
  };

  it("stops a detached child of a check before the next check and the commit, and the step passes", SLOW, async () => {
    const swept = createProcessRunner({ parentEnv: { PATH: process.env["PATH"], HOME: join(root, "home") }, killGraceMs: 200, watchMs: 50 });
    const loop = engine(fakeRuntime([edits({ ...FIXED, "detach.js": DETACH() })]), { runner: swept });
    try {
      const id = await start(loop, workflow([DETACHING_CHECK]));
      expect(story(id)).toContain("check node detach.js passed");
      expect(item(id).state).toBe("done");
      await until(() => !isAlive(childPid()), "the detached child to stop");
      const size = lateSize();
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(lateSize()).toBe(size);
    } finally {
      killChild();
    }
  });

  it("makes a child that survives a run failure before the next check starts", SLOW, async () => {
    // Signals do nothing here, so the child cannot be stopped.
    const unstoppable = createProcessRunner({
      parentEnv: { PATH: process.env["PATH"], HOME: join(root, "home") },
      killGraceMs: 100,
      watchMs: 50,
      orphans: { ...posixOrphanTable, signalPid: () => undefined },
    });
    const loop = engine(fakeRuntime([edits({ ...FIXED, "detach.js": DETACH() })]), { runner: unstoppable });
    try {
      const id = await start(loop, workflow([DETACHING_CHECK]));
      const pid = childPid();
      expect(story(id)).toContain("attempt_ended build#1 run_failed crash");
      expect(story(id)).toContain("decision run_failure build");
      // Only the check that left the process is recorded, as failed, and only it is named.
      expect(story(id).filter((line) => line.startsWith("check "))).toEqual(["check node detach.js exit 0"]);
      expect(openDecision(id)).toMatchObject({ kind: "run_failure", detail: `A process this step started is still running (pid ${pid}) and could change the files. It happened while Tokama ran its checks (node detach.js).` });
      // The second check never started: it would have written this file.
      expect(existsSync(join(worktreeDir(id), "check-output.txt"))).toBe(false);
      expect(item(id).state).not.toBe("done");
    } finally {
      killChild();
    }
  });

  it("keeps the agent's words once, and names the checks, when a later check leaves a process and an earlier one passed", SLOW, async () => {
    const unstoppable = createProcessRunner({
      parentEnv: { PATH: process.env["PATH"], HOME: join(root, "home") },
      killGraceMs: 100,
      watchMs: 50,
      orphans: { ...posixOrphanTable, signalPid: () => undefined },
    });
    const words = "Done.\nHEADLINE: Added the detach script.\nPOINT: it leaves a child running";
    const said = { headline: "Added the detach script.", points: ["it leaves a child running"] };
    const loop = engine(fakeRuntime([edits({ ...FIXED, "detach.js": DETACH() }, words)]), { runner: unstoppable });
    try {
      const id = await start(loop, workflow([{ ...BUILD_CHECKED, checks: { commands: ["sh check.sh", "node detach.js"] }, maxAttempts: 1 }]));
      expect(openDecision(id)).toMatchObject({ kind: "run_failure", detail: expect.stringMatching(/ It happened while Tokama ran its checks \(sh check\.sh, node detach\.js\)\.$/) });
      expect(item(id).steps[0]?.attempts[0]).toMatchObject({ result: "run_failed", checks: [{ command: "sh check.sh", passed: true }, { command: "node detach.js", passed: false }], said });
      await answer(loop, id, "stop");
      expect(item(id).steps[0]?.attempts[0]).toMatchObject({ result: "run_failed", said });
      expect(story(id).filter((line) => line.startsWith("attempt_ended"))).toEqual(["attempt_ended build#1 run_failed crash"]);
    } finally {
      killChild();
    }
  });

  it("records the only check as failed when it leaves a process on a rework, after an attempt whose check passed", SLOW, async () => {
    const unstoppable = createProcessRunner({
      parentEnv: { PATH: process.env["PATH"], HOME: join(root, "home") },
      killGraceMs: 100,
      watchMs: 50,
      orphans: { ...posixOrphanTable, signalPid: () => undefined },
    });
    // The script exits at once the first time it runs and leaves a child the second time.
    const flag = join(root, "detach-ran");
    const script = `if (!require("fs").existsSync(${JSON.stringify(flag)})) { require("fs").writeFileSync(${JSON.stringify(flag)}, "1"); process.exit(0); }\n${DETACH()}`;
    const builder = fakeRuntime([edits({ ...FIXED, "detach.js": script }), edits({ "app.txt": "fixed\nwith a test\n" })]);
    const reviewer = fakeRuntime([says("Add a test.\nHEADLINE: A test is missing.\nVERDICT: changes")]);
    const loop = engine(builder, { runtime: (a) => (a.id === "reviewer" ? reviewer : builder), runner: unstoppable });
    try {
      const id = await start(
        loop,
        workflow([
          { ...BUILD_CHECKED, checks: { commands: ["node detach.js"] }, maxAttempts: 2 },
          { id: "review", agentId: "reviewer", doneWhen: "reviewer approves", ifChangesRequested: { action: "back", stepId: "build" }, maxAttempts: 2 },
        ]),
      );
      const [first, second] = item(id).steps[0]?.attempts ?? [];
      expect(first).toMatchObject({ result: "passed", checks: [{ command: "node detach.js", passed: true }] });
      expect(second).toMatchObject({ result: "run_failed", checks: [{ command: "node detach.js", passed: false }] });
      expect(openDecision(id)).toMatchObject({ kind: "run_failure", detail: expect.stringMatching(/ It happened while Tokama ran its checks \(node detach\.js\)\.$/) });
    } finally {
      killChild();
    }
  });

  it("fails closed as a run failure when the process list cannot be read to check a command", SLOW, async () => {
    const blind = createProcessRunner({
      parentEnv: { PATH: process.env["PATH"], HOME: join(root, "home") },
      killGraceMs: 100,
      orphans: { ...posixOrphanTable, marked: () => Promise.reject(new Error("ps: fork failed")) },
    });
    const loop = engine(fakeRuntime([edits(FIXED)]), { runner: blind });
    const id = await start(loop, workflow([BUILD_CHECKED]));
    expect(story(id)).toContain("attempt_ended build#1 run_failed crash");
    expect(story(id)).toContain("decision run_failure build");
    expect(story(id).filter((line) => line.startsWith("check "))).toEqual(["check sh check.sh exit 0"]);
    expect(openDecision(id)).toMatchObject({ kind: "run_failure", detail: "Tokama could not check whether this step left a process running (ps: fork failed). It happened while Tokama ran its checks (sh check.sh)." });
    expect(item(id).state).not.toBe("done");
  });

  it("a run that fails after the agent call records no tree or change, and the retry is counted against the base commit, not that run", SLOW, async () => {
    let blind = true;
    const flaky = createProcessRunner({
      parentEnv: { PATH: process.env["PATH"], HOME: join(root, "home") },
      killGraceMs: 100,
      orphans: { ...posixOrphanTable, marked: (...args) => (blind ? Promise.reject(new Error("ps: fork failed")) : posixOrphanTable.marked(...args)) },
    });
    const loop = engine(fakeRuntime([edits(FIXED), edits({ ...FIXED, "extra.txt": "more\n" })]), { runner: flaky });
    const id = await start(loop, workflow([QUIET_CHECKED]));
    expect(item(id).steps[0]?.attempts[0]).toMatchObject({ result: "run_failed" });
    blind = false;
    await answer(loop, id, "retry_step");
    const [failed, retried] = item(id).steps[0]!.attempts;
    expect(failed?.endTree).toBeUndefined();
    expect(failed?.delta).toBeUndefined();
    expect(retried).toMatchObject({ why: "first", result: "passed" });
    // Two files against the base commit; against the failed run it would have been one.
    expect(retried?.delta).toMatchObject({ files: 2 });
  });

  it("writes one log line when a sweep stopped processes", SLOW, async () => {
    const logged: string[] = [];
    const swept = createProcessRunner({ parentEnv: { PATH: process.env["PATH"], HOME: join(root, "home") }, killGraceMs: 200, watchMs: 50 });
    const loop = engine(fakeRuntime([edits({ ...FIXED, "detach.js": DETACH() })]), { runner: swept, log: (line) => logged.push(line) });
    try {
      await start(loop, workflow([{ ...DETACHING_CHECK, checks: { commands: ["node detach.js"] } }]));
      expect(logged.filter((line) => line.includes("left running"))).toEqual([expect.stringMatching(/: Stopped 1 process this step left running$/)]);
    } finally {
      killChild();
    }
  });

  describe("the item's log says what was stopped", () => {
    const stoppedOf = (id: ItemId) => log(id).filter((event) => event.type === "processes_stopped");

    it("records the agent's call, the setup at Start, the setup before the checks and a check, each with its own command", SLOW, async () => {
      // The setup and a check each leave a detached child; the repo carries the script so setup finds it in the worktree.
      writeFileSync(join(repo.path, "detach.js"), DETACH());
      await plain(repo.path, "add", "-A");
      await plain(repo.path, "commit", "-q", "-m", "detaching setup");
      const swept = createProcessRunner({ parentEnv: { PATH: process.env["PATH"], HOME: join(root, "home") }, killGraceMs: 200, watchMs: 50 });
      const loop = engine(fakeRuntime([editsThenStoppedProcesses(FIXED, 2, ["java", "node"])]), { runner: swept });
      try {
        const id = await start(loop, workflow([DETACHING_CHECK], { setup: "node detach.js" }));
        expect(item(id).state).toBe("done");
        const events = stoppedOf(id);
        expect(events.map((event) => [event.during, event.command])).toEqual([
          ["setup", "node detach.js"],
          ["agent", undefined],
          ["setup", "node detach.js"],
          ["check", "node detach.js"],
        ]);
        expect(events.every((event) => event.stepId === "build" && event.attempt === 1)).toBe(true);
        expect(events[1]).toMatchObject({ count: 2, names: ["java", "node"] });
        expect(events[0]).toMatchObject({ count: 1, names: ["node"] });
        // The setup at Start came before any attempt: it still reaches attempt 1, and every entry comes before attempt_ended.
        const types = log(id).map((event) => event.type);
        expect(types.indexOf("processes_stopped")).toBeLessThan(types.indexOf("attempt_started"));
        expect(types.lastIndexOf("processes_stopped")).toBeLessThan(types.indexOf("attempt_ended"));
        expect(item(id).steps[0]?.attempts[0]?.stopped?.map((entry) => entry.during)).toEqual(["setup", "agent", "setup", "check"]);
        expect(item(id).steps[0]).not.toHaveProperty("stoppedAtStart");
      } finally {
        killChild();
      }
    });

    it("writes nothing when nothing was stopped", SLOW, async () => {
      const id = await start(engine(fakeRuntime([edits(FIXED)])), workflow([BUILD_CHECKED], { setup: "sh setup.sh" }));
      expect(item(id).state).toBe("done");
      expect(stoppedOf(id)).toEqual([]);
    });

    it("a call that stopped processes and left one running still fails the step as before, and says what was stopped", SLOW, async () => {
      const left: Behavior = async function* ({ request }) {
        writeFileSync(join(request.cwd, "app.txt"), "fixed\n");
        yield { type: "end", outcome: "completed", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, leftRunning: [4321], stoppedRunning: 1, stoppedNames: ["node"] };
      };
      const id = await start(engine(fakeRuntime([left])), workflow([BUILD_CHECKED]));
      expect(story(id)).toContain("attempt_ended build#1 run_failed crash");
      expect(item(id).steps[0]?.attempts[0]?.stopped).toEqual([expect.objectContaining({ during: "agent", count: 1, names: ["node"] })]);
    });
  });

  describe("extra environment variables of the agent call", () => {
    it("records their names, and only names, on the attempt that ended after the call", SLOW, async () => {
      const id = await start(engine(fakeRuntime([edits(FIXED)], { envNames: ["AZURE_CONFIG_DIR", "KUBECONFIG"] })), workflow([BUILD_CHECKED]));
      expect(item(id).state).toBe("done");
      expect(log(id).filter((event) => event.type === "attempt_ended")).toEqual([expect.objectContaining({ result: "passed", passedEnv: ["AZURE_CONFIG_DIR", "KUBECONFIG"] })]);
      expect(item(id).steps[0]?.attempts[0]?.passedEnv).toEqual(["AZURE_CONFIG_DIR", "KUBECONFIG"]);
    });

    it("leaves a call without any out of the record", SLOW, async () => {
      const id = await start(engine(fakeRuntime([edits(FIXED)])), workflow([BUILD_CHECKED]));
      expect(item(id).steps[0]?.attempts[0]).not.toHaveProperty("passedEnv");
    });
  });

  describe("a line of the agent's output was cut", () => {
    it("records outputCut on the attempt that ended after a call that reported it", SLOW, async () => {
      const loop = engine(fakeRuntime([editsThenCutLine(FIXED)]));
      const id = await start(loop, workflow([BUILD_CHECKED]));
      expect(item(id).state).toBe("done");
      expect(log(id).filter((event) => event.type === "attempt_ended")).toEqual([expect.objectContaining({ result: "passed", outputCut: true })]);
      expect(item(id).steps[0]?.attempts[0]?.outputCut).toBe(true);
      // The Log tab says it too, as one line of Tokama's.
      const answer = await loop.attemptLines(id, 0, 1);
      if (!answer.ok) throw new Error(answer.error.message);
      expect(answer.value.lines.filter((line) => line.by === "tokama" && line.text.startsWith("A line of the agent's output was longer than Tokama reads"))).toHaveLength(1);
    });

    it("records it on an attempt whose run failed too, and leaves a normal run without it", SLOW, async () => {
      const left: Behavior = async function* ({ request }) {
        writeFileSync(join(request.cwd, "app.txt"), "fixed\n");
        yield { type: "end", outcome: "failed", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, error: "the CLI crashed", errorKind: "crash", outputCut: true };
      };
      const failed = await start(engine(fakeRuntime([left])), workflow([BUILD_CHECKED]));
      expect(item(failed).steps[0]?.attempts[0]).toMatchObject({ result: "run_failed", outputCut: true });
      const normal = await start(engine(fakeRuntime([edits(FIXED)])), workflow([BUILD_CHECKED]));
      expect(item(normal).steps[0]?.attempts[0]).not.toHaveProperty("outputCut");
    });
  });

  it("makes a call that ended with a process still running a run failure before staging", SLOW, async () => {
    const loop = engine(fakeRuntime([editsThenLeavesRunning(FIXED, [4321])]));
    const id = await start(loop, workflow([BUILD_CHECKED]));
    expect(story(id)).toContain("attempt_ended build#1 run_failed crash");
    expect(story(id)).toContain("decision run_failure build");
    expect(story(id).filter((line) => line.startsWith("check "))).toEqual([]);
    expect(openDecision(id)).toMatchObject({ kind: "run_failure", detail: "A process this step started is still running (pid 4321) and could change the files." });
    // The check would have written this file.
    expect(existsSync(join(worktreeDir(id), "check-output.txt"))).toBe(false);
  });

  it("leaves a normal run alone", SLOW, async () => {
    const loop = engine(fakeRuntime([edits(FIXED)]));
    const id = await start(loop, workflow([BUILD_CHECKED]));
    expect(story(id)).toContain("check sh check.sh passed");
    expect(item(id).state).toBe("done");
  });
});

describe("run loop: questions that ride on an approval", () => {
  const PLAN_STEPS = [{ id: "plan", doneWhen: "you approve" }, { id: "build" }] as const;
  const PLAN_TEXT = "The plan.\nHEADLINE: Fetch the weather.\nCHOICE: Weather source | Unsure: Open-Meteo | the page calls it\nREACH: files | src/weather.js\nREACH: deps | none\nREACH: services | api.open-meteo.com\nREACH: secrets | none\nRISK: Visitors' IPs go to Open-Meteo. | 1";
  const QUESTIONS = "ASK: What should the sky show? | multi | Sun* | Clouds* | Snow\nASK: Where is the display? | text | Rotterdam*";
  let current: RunLoop;

  it("a plan with questions opens its approval with them: the attempt passes, no question stops the step", SLOW, async () => {
    current = engine(fakeRuntime([says(`${PLAN_TEXT}\n${QUESTIONS}`)]));
    const id = await start(current, workflow([...PLAN_STEPS]));
    expect(openDecision(id)).toMatchObject({ kind: "plan_approval", stepId: "plan" });
    expect(story(id)).not.toContain("decision agent_question plan");
    const said = item(id).steps[0]?.attempts[0]?.said;
    expect(item(id).steps[0]?.attempts[0]).toMatchObject({ result: "passed" });
    expect(said?.asks?.questions.map((q) => [q.type, q.title])).toEqual([["multi", "What should the sky show?"], ["text", "Where is the display?"]]);
    expect(said?.plan?.riskLinks).toEqual([{ risk: 0, choice: 0 }]);
    // The questions are then the plan's, and the next step is given the answers as a note with Approve.
    const resolved = await current.resolveDecision(id, openDecision(id)!.id, "approve", 'My answers to the questions the plan left open.\n- "Where is the display?": no pick. My answer: Delft');
    expect(resolved.ok).toBe(true);
  });

  it("a plan that wrote questions and no plan lines still stops the step as a question", SLOW, async () => {
    current = engine(fakeRuntime([says(`Too vague.\nHEADLINE: Need answers.\n${QUESTIONS}`)]));
    const id = await start(current, workflow([...PLAN_STEPS]));
    expect(openDecision(id)).toMatchObject({ kind: "agent_question", asks: { questions: [{ type: "multi" }, { type: "text" }] } });
    expect(item(id).steps[0]?.attempts[0]).toMatchObject({ result: "asked" });
  });

  it("REACH lines that say none do not count as a plan: the question still stops the step", SLOW, async () => {
    const none = ["files", "deps", "services", "secrets"].map((kind) => `REACH: ${kind} | none`).join("\n");
    current = engine(fakeRuntime([says(`Too vague.\nHEADLINE: Need answers.\n${none}\n${QUESTIONS}`)]));
    const id = await start(current, workflow([...PLAN_STEPS]));
    expect(openDecision(id)).toMatchObject({ kind: "agent_question" });
  });

  it("a Builder's doubts about its change ride on the commit approval", SLOW, async () => {
    current = engine(fakeRuntime([edits(FIXED, `Done.\nHEADLINE: Fixed it.\nASK: Keep the old name too? | pick | Yes | No*`)]));
    const id = await start(current, workflow([{ id: "change", doneWhen: "you approve", maxAttempts: 3 }]));
    expect(openDecision(id)).toMatchObject({ kind: "plan_approval", stepId: "change", tree: expect.stringMatching(/^[0-9a-f]{40,64}$/) });
    expect(item(id).steps[0]?.attempts[0]?.said?.asks?.questions).toEqual([{ title: "Keep the old name too?", type: "pick", options: ["Yes", "No"], picks: [1] }]);
  });

  it("questions in a reply that writes lines the step does not decide on are ignored, and a malformed line never fails the step", SLOW, async () => {
    current = engine(fakeRuntime([edits(FIXED, "Done.\nHEADLINE: Fixed it.\nASK: | | |\nASK: Which? | pick")]));
    const id = await start(current, workflow([BUILD_CHECKED]));
    expect(item(id)).toMatchObject({ state: "done" });
    expect(item(id).steps[0]?.attempts[0]?.said).not.toHaveProperty("asks");
  });

  it("a malformed line on a plan becomes a free-text question and the approval still opens", SLOW, async () => {
    current = engine(fakeRuntime([says(`${PLAN_TEXT}\nASK: Keep it for an hour, maybe?`)]));
    const id = await start(current, workflow([...PLAN_STEPS]));
    expect(openDecision(id)).toMatchObject({ kind: "plan_approval" });
    expect(item(id).steps[0]?.attempts[0]?.said?.asks?.questions).toEqual([{ title: "Keep it for an hour, maybe?", type: "text", options: [], picks: [], unread: true }]);
  });
});

describe("run loop: an agent's question", () => {
  const ASKING = "I cannot tell which parser.\nHEADLINE: Need an answer.\nASK: Which parser? | pick | lib | tools";
  const BUILD = () => workflow([BUILD_CHECKED]);
  let current: RunLoop;
  const started = async (runtime: AgentRuntime, tpl = BUILD()): Promise<ItemId> => {
    current = engine(runtime);
    return start(current, tpl);
  };
  /** Answers the open question with the reply choice and waits for the loop. */
  const reply = async (id: ItemId, note: string): Promise<void> => {
    const resolved = await current.resolveDecision(id, openDecision(id)!.id, "reply", note);
    if (!resolved.ok) throw new Error(resolved.error.message);
    await current.settled(id);
  };

  it("ends the attempt as asked with no check and no retry, opens the question, and does not use an attempt", SLOW, async () => {
    const runtime = fakeRuntime([says(ASKING)]);
    const id = await started(runtime);
    expect(story(id)).toEqual(["item_created", "worktree_added", "baseline_recorded", "step_started build", "attempt build#1", "process_started", "usage_recorded", "attempt_ended build#1 asked", "decision agent_question build"]);
    const asked = openDecision(id)!;
    expect(asked).toMatchObject({ kind: "agent_question", stepId: "build", asks: { questions: [{ title: "Which parser?", type: "pick", options: ["lib", "tools"], picks: [] }], moreQuestions: 0, session: "new", round: 1 } });
    expect(asked.choices).toEqual([
      { id: "reply", label: "Send to builder" },
      { id: "stop", label: "End without answering" },
    ]);
    expect(item(id).state).toBe("needs_you");
    expect(item(id).steps[0]?.attempts[0]).toMatchObject({ result: "asked", said: { asks: { questions: [{ title: "Which parser?" }] } } });
    expect(runtime.calls).toHaveLength(1);
    expect(runtime.calls[0]?.request.prompt).toContain(RULES.ASK);
  });

  it("ignores the lines when the agent changed a file: the step goes on as usual", SLOW, async () => {
    const id = await started(fakeRuntime([edits(FIXED, ASKING)]));
    expect(story(id)).not.toContain("decision agent_question build");
    expect(item(id)).toMatchObject({ state: "done" });
    expect(item(id).steps[0]?.attempts[0]).toMatchObject({ result: "passed" });
    expect(item(id).steps[0]?.attempts[0]?.said).not.toHaveProperty("asks");
  });

  it("is not read from a reviewer's reply", SLOW, async () => {
    setRepo({ ...repo, checks: [] });
    const builder = fakeRuntime([edits(FIXED)]);
    const reviewer = fakeRuntime([says("Fine.\nHEADLINE: ok\nASK: why?\nVERDICT: approve")]);
    const id = await start(engine(builder, { runtime: (a) => (a.id === "reviewer" ? reviewer : builder) }), workflow([{ id: "build" }, { id: "review", agentId: "reviewer", doneWhen: "reviewer approves", ifChangesRequested: { action: "ask" } }]));
    expect(story(id)).not.toContain("decision agent_question review");
    expect(reviewer.calls[0]?.request.prompt).not.toContain("ASK:");
  });

  it("reads an ASK line even when the agent left the HEADLINE line out", SLOW, async () => {
    const id = await started(fakeRuntime([says("Too vague to act on.\n\nASK: Which endpoint? | pick | /orders")]));
    expect(openDecision(id)).toMatchObject({ kind: "agent_question", asks: { questions: [{ title: "Which endpoint?", options: ["/orders"] }] } });
  });

  it("a reply continues the session of the asking attempt on a CLI that resumes: the answer and the rules, not the first prompt again", SLOW, async () => {
    const runtime = fakeRuntime([saysInSession(ASKING, "sess-1"), edits(FIXED)], { resumes: true });
    const id = await started(runtime);
    expect(openDecision(id)?.asks?.session).toBe("same");
    expect(item(id).steps[0]?.attempts[0]?.sessionId).toBe("sess-1");
    await reply(id, "Use lib.");
    expect(runtime.calls).toHaveLength(2);
    expect(runtime.calls[1]?.request.resume).toEqual({ sessionId: "sess-1" });
    // The answer is a note too: the resumed session gets it numbered, with the rule for its line.
    expect(runtime.calls[1]?.request.prompt).toBe(`The engineer answered your question:\nUse lib.\nThe engineer's notes on this item, numbered:\nNote 1 (given at build):\nUse lib.\n${RULES.HEADLINE + RULES.NOTES + RULES.ASK}\n`);
    // The answer is why it ran: not "first", though no attempt counted before it, and the rules still ask for this run only.
    expect(item(id).steps[0]?.attempts.map((attempt) => attempt.why)).toEqual(["first", "your_answer"]);
    expect(item(id).steps[0]?.attempts[1]).toMatchObject({ result: "passed", reply: { toAttempt: 1, sameSession: true } });
    expect(item(id).state).toBe("done");
    // The first call never asked to continue anything.
    expect(runtime.calls[0]?.request).not.toHaveProperty("resume");
  });

  it("a reply with several answers reaches the next prompt whole, not cut at the length of a note", SLOW, async () => {
    const runtime = fakeRuntime([saysInSession(ASKING, "sess-1"), edits(FIXED)], { resumes: true });
    const id = await started(runtime);
    const answers = Array.from({ length: 6 }, (_, at) => `- "Question ${at + 1}": keep your pick`).join("\n");
    const long = `My answers to your questions. Go on with them:\n${answers}\n- "Last": you suggested "a". My answer: ${"word ".repeat(150)}END-OF-ANSWERS`;
    expect(long.length).toBeGreaterThan(600);
    await reply(id, long);
    const prompt = runtime.calls[1]!.request.prompt;
    expect(prompt).toContain("Note 1 (given at build):\n" + long);
  });

  it("a token in an earlier note is scrubbed from the notes the resumed session gets", SLOW, async () => {
    const runtime = fakeRuntime([saysInSession(ASKING, "sess-1"), saysInSession(ASKING, "sess-2"), edits(FIXED)], { resumes: true });
    const id = await started(runtime);
    await reply(id, "Use lib, token=abc123def456 reads it.");
    await reply(id, "Use tools.");
    expect(runtime.calls).toHaveLength(3);
    const prompt = runtime.calls[2]!.request.prompt;
    expect(prompt).toContain("Note 1 (given at build):\nUse lib, token=<redacted> reads it.");
    expect(prompt).not.toContain("abc123def456");
  });

  it("on a CLI that cannot resume, a reply starts a new session with the question and the answer as data", SLOW, async () => {
    const runtime = fakeRuntime([saysInSession(ASKING, "sess-1"), edits(FIXED)]);
    const id = await started(runtime);
    expect(openDecision(id)?.asks?.session).toBe("new");
    await reply(id, "Use lib.");
    const second = runtime.calls[1]!.request;
    expect(second).not.toHaveProperty("resume");
    expect(second.prompt).toContain("Fix the app");
    expect(second.prompt).toMatch(/name="your question"[^]*ASK: Which parser\? \| pick \| lib \| tools[^]*Your reply:\nI cannot tell which parser\./);
    expect(second.prompt).toMatch(/name="the engineer's answer"[^]*\nUse lib\.\n/);
    expect(item(id).steps[0]?.attempts[1]).toMatchObject({ result: "passed", reply: { toAttempt: 1, sameSession: false } });
  });

  it("a refused resume falls back once to a new session that is told the question and the answer", SLOW, async () => {
    const runtime = fakeRuntime([saysInSession(ASKING, "sess-1"), refusesSession(), edits(FIXED)], { resumes: true });
    const id = await started(runtime);
    await reply(id, "Use lib.");
    expect(runtime.calls).toHaveLength(3);
    expect(runtime.calls[1]?.request.resume).toEqual({ sessionId: "sess-1" });
    expect(runtime.calls[2]?.request).not.toHaveProperty("resume");
    expect(runtime.calls[2]?.request.prompt).toContain('name="the engineer\'s answer"');
    expect(item(id).steps[0]?.attempts[1]).toMatchObject({ result: "passed", reply: { toAttempt: 1, sameSession: false } });
    expect(item(id).state).toBe("done");
  });

  it("a resume that is refused and then fails again is a run failure, not a second fallback", SLOW, async () => {
    const runtime = fakeRuntime([saysInSession(ASKING, "sess-1"), refusesSession(), refusesSession("the CLI crashed")], { resumes: true });
    const id = await started(runtime);
    await reply(id, "Use lib.");
    expect(runtime.calls).toHaveLength(3);
    expect(item(id).steps[0]?.attempts[1]).toMatchObject({ result: "run_failed" });
  });

  it("a reply attempt that fails to run keeps the answer for the retry, and a first call that used tools is not run again as a refused resume", SLOW, async () => {
    const runtime = fakeRuntime([saysInSession(ASKING, "sess-1"), crashes("crash"), edits(FIXED)]);
    const id = await started(runtime);
    await reply(id, "Use lib.");
    expect(openDecision(id)).toMatchObject({ kind: "run_failure" });
    await answer(current, id, "retry_step", "run_failure");
    expect(runtime.calls[2]?.request.prompt).toMatch(/name="the engineer's answer"[^]*\nUse lib\.\n/);
    expect(item(id).state).toBe("done");

    const usesToolThenCrashes: Behavior = async function* () {
      yield { type: "tool_call", id: "sh-1", name: "Bash", kind: "command", input: { command: "ls" } };
      yield { type: "end", outcome: "failed", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, error: "the CLI crashed", errorKind: "crash" };
    };
    const tools = fakeRuntime([saysInSession(ASKING, "sess-1"), usesToolThenCrashes, edits(FIXED)], { resumes: true });
    const second = await started(tools);
    await reply(second, "Use lib.");
    // The failed call had written a file: it is no refused resume, so no second call ran on its own.
    expect(tools.calls).toHaveLength(2);
    expect(openDecision(second)).toMatchObject({ kind: "run_failure" });
  });

  it("asks again on every round: each round opens a question with its number, and the card keeps both choices", SLOW, async () => {
    const runtime = fakeRuntime([says(ASKING), says(ASKING), says(ASKING), says(ASKING), edits(FIXED)]);
    const id = await started(runtime);
    for (const round of [1, 2, 3, 4]) {
      expect(openDecision(id)).toMatchObject({ kind: "agent_question", asks: { round } });
      expect(openDecision(id)?.choices.map((c) => c.id)).toEqual(["reply", "stop"]);
      await reply(id, `Answer ${round}.`);
    }
    expect(item(id).state).toBe("done");
    // Every call, the later ones too, was told the rule; no attempt was used up.
    expect(runtime.calls.every((call) => call.request.prompt.includes(RULES.ASK))).toBe(true);
    expect(item(id).steps[0]?.attempts.map((a) => a.result)).toEqual(["asked", "asked", "asked", "asked", "passed"]);
  });

  it("a retry after failed checks is a new session that still knows the question and the answer", SLOW, async () => {
    const runtime = fakeRuntime([saysInSession(ASKING, "sess-1"), edits(WRONG), edits(FIXED)], { resumes: true });
    const id = await started(runtime);
    await reply(id, "Use lib.");
    expect(item(id).steps[0]?.attempts.map((a) => a.result)).toEqual(["asked", "failed", "passed"]);
    // The answer is why the second attempt ran; the failed checks are why the third did.
    expect(item(id).steps[0]?.attempts.map((a) => a.why)).toEqual(["first", "your_answer", "checks_failed"]);
    // The reply attempt was a resume of the asking attempt's session: only the answer.
    expect(runtime.calls[1]?.request.prompt).not.toContain("Fix the app");
    const retry = runtime.calls[2]!.request;
    expect(retry).not.toHaveProperty("resume");
    expect(retry.prompt).toMatch(/name="your question"[^]*ASK: Which parser\? \| pick \| lib \| tools/);
    expect(retry.prompt).toMatch(/name="the engineer's answer"[^]*\nUse lib\.\n/);
    expect(item(id).state).toBe("done");
  });

  it("every new session of the step gets all question and answer pairs, oldest first", SLOW, async () => {
    const second = "Still unclear.\nHEADLINE: Need another answer.\nASK: Which folder? | pick | src";
    const runtime = fakeRuntime([says(ASKING), says(second), edits(FIXED)]);
    const id = await started(runtime);
    await reply(id, "Use lib.");
    await reply(id, "Use src.");
    const third = runtime.calls[2]!.request.prompt;
    expect(third).toMatch(/name="your question 1"[^]*ASK: Which parser\?[^]*name="the engineer's answer 1"[^]*\nUse lib\.\n[^]*name="your question 2"[^]*ASK: Which folder\?[^]*name="the engineer's answer 2"[^]*\nUse src\.\n/);
    // The second call had only the first pair.
    expect(runtime.calls[1]!.request.prompt).toContain('name="the engineer\'s answer"');
    expect(runtime.calls[1]!.request.prompt).not.toContain("Use src.");
    expect(item(id).state).toBe("done");
  });

  it("the live log has the question and the answer as lines, and what the attempt ran counts the question once", SLOW, async () => {
    const runtime = fakeRuntime([saysInSession(ASKING, "sess-1"), edits(FIXED)], { resumes: true });
    const id = await started(runtime);
    const texts = async (attempt: number) => {
      const answer = await current.attemptLines(id, 0, attempt);
      if (!answer.ok) throw new Error(answer.error.message);
      return answer.value.lines.map((line) => [line.by, line.kind, line.text]);
    };
    expect(await texts(1)).toEqual(expect.arrayContaining([["tokama", "ask", "builder asks: Which parser?"]]));
    expect(item(id).steps[0]?.attempts[0]?.ran?.questions).toBe(1);
    await reply(id, "Use lib.");
    expect(await texts(1)).toEqual(expect.arrayContaining([["tokama", "event", "You answered · “Use lib.”"]]));
    expect(await texts(2)).toEqual(expect.arrayContaining([["tokama", "event", "Attempt 2 started · your answer · same session"]]));
    // The asking attempt's count did not change with the answer; the reply attempt asked nothing.
    expect(item(id).steps[0]?.attempts.map((a) => a.ran?.questions)).toEqual([1, 0]);
  });

  it("the call.json of a continued session holds what was sent (the message), not the prompt that was built and not sent", SLOW, async () => {
    const runtime = fakeRuntime([saysInSession(ASKING, "sess-1"), edits(FIXED)], { resumes: true });
    const id = await started(runtime);
    await reply(id, `Use lib, see ${homedir()}/notes.txt.`);
    // The message goes through the same path scrub as a prompt's inputs.
    expect(runtime.calls[1]?.request.prompt).toContain("see ~/notes.txt.");
    const call = JSON.parse(readFileSync(join(tokamaHome, "items", id, "attempts", "build-2", "call.json"), "utf8")) as Record<string, unknown>;
    expect(call).toHaveProperty("resumed");
    expect(call).not.toHaveProperty("prompt");
  });

  it("End without answering stops the item with a plain reason, never done, and removes the empty worktree", SLOW, async () => {
    const id = await started(fakeRuntime([says(ASKING)]));
    const before = worktreeDir(id);
    await answer(current, id, "stop", "agent_question");
    const ended = item(id);
    expect(ended).toMatchObject({ state: "stopped", outcome: { kind: "stopped", detail: "Stopped at build: builder asked a question and got no answer." } });
    expect(story(id)).not.toContain("item_ended done");
    expect(existsSync(before)).toBe(false);
    expect(await plain(repo.path, "branch", "--list", ended.worktrees[0]!.branch)).toBe("");
  });

  it("a blank reply is refused and the question stays open; a note is not taken by the other choice", SLOW, async () => {
    const id = await started(fakeRuntime([says(ASKING)]));
    const asked = openDecision(id)!;
    expect(await current.resolveDecision(id, asked.id, "reply", "  \n")).toMatchObject({ ok: false, error: { code: "invalid_request" } });
    expect(await current.resolveDecision(id, asked.id, "stop", "a note")).toMatchObject({ ok: false, error: { code: "invalid_request" } });
    expect(openDecision(id)?.id).toBe(asked.id);
  });
});

describe("run loop: a follow-up about findings", () => {
  const REPORT = "Report.\nHEADLINE: The deploy broke totals.\nEVIDENCE: src/total.ts:12 | the rounding";
  const FOUND = "Found.\nHEADLINE: Rounding drops cents.\nEVIDENCE: src/total.ts:12 | the rounding\nEVIDENCE: deploy log | one deploy at 14:05\nNEXT: Revert it.";
  const ANSWERED = "No.\nHEADLINE: Nothing failed before 14:05.\nEVIDENCE: src/total.ts:12 | the rounding\nEVIDENCE: error log 13:00 to 14:05 | no errors\nNEXT: Revert it.";
  const READ = { uses: { repos: { picked: "read", named: [] }, connections: [] }, finish: ["findings"] };
  /** Investigate and Challenge: Challenge waits for you on the findings, and has three attempts. */
  const investigation = () => workflow([{ id: "investigate" }, { id: "challenge", doneWhen: "you approve", maxAttempts: 3 }], READ);
  /** Ask: one step that ends by itself. */
  const ask = () => workflow([{ id: "answer" }], READ);
  const ask1 = (loop: RunLoop, id: ItemId, question: string) => loop.resolveDecision(id, openDecision(id)!.id, "reply", question);

  it("continues the session of the findings on a CLI that resumes: the question and the rules, not the first prompt again", SLOW, async () => {
    const runtime = fakeRuntime([saysInSession(REPORT, "s1"), saysInSession(FOUND, "s2"), saysInSession(ANSWERED, "s3")], { resumes: true });
    const loop = engine(runtime);
    const id = await start(loop, investigation());
    expect(openDecision(id)).toMatchObject({ kind: "findings_ready", session: "same" });
    expect(item(id).steps[1]?.attempts[0]?.sessionId).toBe("s2");
    await ask1(loop, id, "Did anything fail earlier?");
    await loop.settled(id);
    expect(runtime.calls[2]?.request.resume).toEqual({ sessionId: "s2" });
    expect(runtime.calls[2]?.request.prompt).toBe(`The engineer asks a follow-up question about your findings:\nDid anything fail earlier?\n${RULES.HEADLINE}${RULES.FINDINGS}\nThe engineer asked a follow-up question about your findings. Answer that question only: do not repeat the whole work, and do not edit the repo's files.\nThen write the headline block again for the findings as they stand now: keep every evidence line that still holds and add the ones you found for this answer.\nA line you keep without running it again keeps the mark it had. A line you ran again to answer this question starts with "checked again:". A line you ran for the first time starts with "checked:".\n${RULES.ASK}\n`);
    expect(item(id).steps[1]?.attempts[1]).toMatchObject({ result: "passed", reply: { toAttempt: 1, sameSession: true, followUp: true } });
    expect(openDecision(id)).toMatchObject({ kind: "findings_ready", session: "same" });
  });

  it("uses no attempt: three follow-ups on a step with three attempts never reach its limit", SLOW, async () => {
    const runtime = fakeRuntime([says(REPORT), says(FOUND), says(ANSWERED), says(ANSWERED), says(ANSWERED), says(ANSWERED)]);
    const loop = engine(runtime);
    const id = await start(loop, investigation());
    for (const question of ["One?", "Two?", "Three?", "Four?"]) {
      await ask1(loop, id, question);
      await loop.settled(id);
      expect(openDecision(id)).toMatchObject({ kind: "findings_ready" });
    }
    const challenge = item(id).steps[1]!;
    expect(challenge.attempts).toHaveLength(5);
    expect(countedAttempts(challenge)).toBe(1);
    expect(item(id).decisions.filter((d) => d.kind === "after_failure")).toEqual([]);
    expect(runtime.calls).toHaveLength(6);
    await answer(loop, id, "findings_done");
    expect(item(id).outcome).toMatchObject({ kind: "done", detail: "Findings delivered." });
  });

  it("ends an Ask by itself, and a follow-up on it runs the step again without ever waiting on Needs you", SLOW, async () => {
    const states: string[] = [];
    store.subscribe((changed) => states.push(changed.state));
    const runtime = fakeRuntime([says(FOUND), says(ANSWERED)]);
    const loop = engine(runtime);
    const id = await start(loop, ask());
    expect(item(id)).toMatchObject({ state: "done", outcome: { kind: "done", detail: "Findings delivered." } });
    expect(existsSync(worktreeDir(id))).toBe(false);
    states.length = 0;

    const asked = await loop.askFollowUp(id, "Since when?");
    expect(asked.ok).toBe(true);
    await loop.settled(id);
    expect(runtime.calls).toHaveLength(2);
    expect(runtime.calls[1]?.request.prompt).toContain("Follow-up question: Since when?");
    expect(runtime.calls[1]?.request.prompt).toContain("You delivered these findings.");
    // The item is running while the agent answers, and finishes again by itself.
    expect(states).not.toContain("needs_you");
    expect(states).toContain("running");
    expect(item(id)).toMatchObject({ state: "done", outcome: { kind: "done", detail: "Findings delivered." } });
    expect(item(id).steps[0]?.attempts.map((a) => [a.result, a.reply?.followUp])).toEqual([["passed", undefined], ["passed", true]]);
    expect(countedAttempts(item(id).steps[0]!)).toBe(1);
    expect(openDecisions(item(id))).toEqual([]);
    // The worktree came back at the recorded base commit for the answer, and went again.
    expect(existsSync(worktreeDir(id))).toBe(false);
    expect(item(id).finish?.worktreeRemoved).toBe(true);

    // It can be asked again, and it answers from the same code.
    expect((await loop.askFollowUp(id, "And before?")).ok).toBe(true);
    await loop.settled(id);
    expect(item(id).steps[0]?.attempts).toHaveLength(3);
    expect(item(id).state).toBe("done");
  });

  it("a follow-up on a finished Ask that cannot run ends delivered again, with the question unanswered", SLOW, async () => {
    const runtime = fakeRuntime([says(FOUND), crashes("crash", "the call failed")]);
    const loop = engine(runtime);
    const id = await start(loop, ask());
    await loop.askFollowUp(id, "Since when?");
    await loop.settled(id);
    expect(item(id)).toMatchObject({ state: "done", outcome: { kind: "done" } });
    expect(openDecisions(item(id))).toEqual([]);
    expect(item(id).steps[0]?.attempts.map((a) => a.result)).toEqual(["passed", "run_failed"]);
    expect(story(id).filter((line) => line.startsWith("decision"))).toEqual(["decision findings_ready answer"]);
  });

  it("Stop during a follow-up on a finished Ask keeps the delivered findings: done, the question unanswered", SLOW, async () => {
    let running!: () => void;
    const underWay = new Promise<void>((resolve) => (running = resolve));
    const loop = engine(fakeRuntime([says(FOUND), hangs(() => running())]));
    const id = await start(loop, ask());
    expect((await loop.askFollowUp(id, "Since when?")).ok).toBe(true);
    await underWay;
    expect(item(id).state).toBe("running");
    expect((await loop.stopItem(id)).ok).toBe(true);
    await loop.settled(id);
    expect(item(id)).toMatchObject({ state: "done", outcome: { kind: "done", detail: "Findings delivered." } });
    expect(item(id).steps[0]?.attempts.map((a) => a.result)).toEqual(["passed", "stopped"]);
    expect(openDecisions(item(id))).toEqual([]);
    expect(existsSync(worktreeDir(id))).toBe(false);
    // The findings are still those of the first attempt.
    expect(item(id).steps[0]?.attempts[0]?.said?.findings).toBeDefined();
  });

  it("an engine restart in the middle of a follow-up on a finished Ask ends delivered again, with the question unanswered", SLOW, async () => {
    let running!: () => void;
    const underWay = new Promise<void>((resolve) => (running = resolve));
    const first = engine(fakeRuntime([says(FOUND), hangs(() => running())]));
    const id = await start(first, ask());
    await first.askFollowUp(id, "Since when?");
    await underWay;
    await first.close();
    expect(item(id).state).toBe("running");

    const second = engine(fakeRuntime([]));
    await second.ready;
    await second.settled(id);
    expect(item(id)).toMatchObject({ state: "done", outcome: { kind: "done", detail: "Findings delivered." } });
    expect(item(id).steps[0]?.attempts.map((a) => [a.result, a.failure])).toEqual([["passed", undefined], ["run_failed", "engine_restart"]]);
    expect(openDecisions(item(id))).toEqual([]);
    expect(existsSync(worktreeDir(id))).toBe(false);
  });

  it("ignores an ASK line in the answer to a follow-up on a finished item", SLOW, async () => {
    const runtime = fakeRuntime([says(FOUND), says("Which one?\nHEADLINE: Need more.\nASK: Which deploy?")]);
    const loop = engine(runtime);
    const id = await start(loop, ask());
    await loop.askFollowUp(id, "Since when?");
    await loop.settled(id);
    expect(openDecisions(item(id)).map((d) => [d.kind, d.detail])).toEqual([]);
    expect(item(id).state).toBe("done");
    expect(item(id).decisions.filter((d) => d.kind === "agent_question")).toEqual([]);
  });

  it("refuses a follow-up on an item that is not a finished findings item, or that waits on its findings", SLOW, async () => {
    const loop = engine(fakeRuntime([says(REPORT), says(FOUND), edits(FIXED)]));
    const waiting = await start(loop, investigation());
    expect((await loop.askFollowUp(waiting, "Why?")).ok).toBe(false);
    const built = await start(loop, workflow([{ id: "build" }]));
    expect(await loop.askFollowUp(built, "Why?")).toMatchObject({ ok: false, error: { code: "invalid_state" } });
    expect(await loop.askFollowUp(built, "  ")).toMatchObject({ ok: false, error: { code: "invalid_request" } });
    const missing = await loop.askFollowUp("item-000000000000000000000000" as ItemId, "Why?");
    expect(missing.ok).toBe(false);
  });

  it("refuses a follow-up on a done item of a workflow that also commits or opens a pull request, and keeps its record", SLOW, async () => {
    const loop = engine(fakeRuntime([says(FOUND)]));
    const id = await start(loop, workflow([{ id: "answer" }], { ...READ, finish: ["commit", "findings"] }));
    expect(item(id).state).toBe("done");
    const before = item(id);
    expect(await loop.askFollowUp(id, "Why?")).toMatchObject({ ok: false, error: { code: "invalid_state" } });
    expect(item(id)).toEqual(before);
    expect(item(id).worktrees[0]?.branch).toBeDefined();
    expect(await plain(repo.path, "branch", "--list", item(id).worktrees[0]!.branch)).toBe("");
  });

  it("Stop, then ask again: the next question is answered and no attempt is used, with one attempt allowed or three", SLOW, async () => {
    for (const maxAttempts of [1, 3]) {
      let running!: () => void;
      const underWay = new Promise<void>((resolve) => (running = resolve));
      const runtime = fakeRuntime([says(FOUND), hangs(() => running()), says(ANSWERED)]);
      const loop = engine(runtime);
      const id = await start(loop, workflow([{ id: "answer", maxAttempts }], READ));
      await loop.askFollowUp(id, "Q1?");
      await underWay;
      await loop.stopItem(id);
      await loop.settled(id);
      expect(item(id).state).toBe("done");
      expect((await loop.askFollowUp(id, "Q2?")).ok).toBe(true);
      await loop.settled(id);
      expect(item(id)).toMatchObject({ state: "done", outcome: { kind: "done", detail: "Findings delivered." } });
      expect(item(id).steps[0]?.attempts.map((a) => a.result)).toEqual(["passed", "stopped", "passed"]);
      expect(runtime.calls[2]?.request.prompt).toContain("Q2?");
      expect(runtime.calls[2]?.request.prompt).not.toContain("Q1?");
      expect(item(id).decisions.filter((d) => d.kind === "after_failure")).toEqual([]);
      expect(item(id).steps[0]?.attempts[0]?.said?.findings).toBeDefined();
    }
  });

  it("a follow-up that did not run is not asked again: the next question is the one the agent gets, and each attempt names its own", SLOW, async () => {
    const runtime = fakeRuntime([says(FOUND), crashes("crash", "the call failed"), says(ANSWERED)]);
    const loop = engine(runtime);
    const id = await start(loop, ask());
    await loop.askFollowUp(id, "Q1?");
    await loop.settled(id);
    await loop.askFollowUp(id, "Q2?");
    await loop.settled(id);
    expect(runtime.calls[2]?.request.prompt).toContain("Q2?");
    expect(runtime.calls[2]?.request.prompt).not.toContain("Q1?");
    const noteOf = (n: number) => item(id).decisions.find((d) => d.id === item(id).steps[0]?.attempts[n]?.reply?.decisionId)?.resolved?.note;
    expect([noteOf(1), noteOf(2)]).toEqual(["Q1?", "Q2?"]);
    expect(item(id).steps[0]?.attempts.map((a) => a.result)).toEqual(["passed", "run_failed", "passed"]);
  });

  it("an engine restart in the middle of the first follow-up, then another question: the second is the one answered", SLOW, async () => {
    let running!: () => void;
    const underWay = new Promise<void>((resolve) => (running = resolve));
    const first = engine(fakeRuntime([says(FOUND), hangs(() => running())]));
    const id = await start(first, ask());
    await first.askFollowUp(id, "Q1?");
    await underWay;
    await first.close();
    const runtime = fakeRuntime([says(ANSWERED)]);
    const second = engine(runtime);
    await second.ready;
    await second.settled(id);
    expect((await second.askFollowUp(id, "Q2?")).ok).toBe(true);
    await second.settled(id);
    expect(runtime.calls[0]?.request.prompt).toContain("Q2?");
    expect(runtime.calls[0]?.request.prompt).not.toContain("Q1?");
  });

  it("a refused session keeps the attempt a follow-up: it uses no attempt and its question stays listed", SLOW, async () => {
    const runtime = fakeRuntime([saysInSession(FOUND, "s1"), refusesSession(), says(ANSWERED)], { resumes: true });
    const loop = engine(runtime);
    const id = await start(loop, workflow([{ id: "answer", maxAttempts: 1 }], READ));
    await loop.askFollowUp(id, "Q1?");
    await loop.settled(id);
    expect(item(id).steps[0]?.attempts[1]).toMatchObject({ result: "passed", reply: { toAttempt: 1, sameSession: false, followUp: true } });
    expect(countedAttempts(item(id).steps[0]!)).toBe(1);
    expect(item(id).state).toBe("done");
  });

  it("a finished item whose time budget is spent still takes a follow-up and ends delivered again", SLOW, async () => {
    // The first run used more than the budget: the time of the item is over.
    const runtime = fakeRuntime([after(() => advanceClock(5 * 60_000), says(FOUND)), says(ANSWERED)]);
    const loop = engine(runtime);
    const id = await start(loop, { ...ask(), budget: { timeMinutes: 1 } });
    expect(item(id).state).toBe("done");
    expect((await loop.askFollowUp(id, "Q?")).ok).toBe(true);
    await loop.settled(id);
    expect(item(id)).toMatchObject({ state: "done", outcome: { kind: "done", detail: "Findings delivered." } });
    expect(item(id).decisions.filter((d) => d.kind === "budget")).toEqual([]);
  });

  it("a follow-up on the waiting card of an investigation whose time budget is spent opens the budget card, and Continue sends the question", SLOW, async () => {
    // The work itself took 5 minutes; the time spent waiting on the card does not count toward the budget.
    const runtime = fakeRuntime([says(REPORT), after(() => advanceClock(5 * 60_000), says(FOUND)), says(ANSWERED)]);
    const loop = engine(runtime);
    const id = await start(loop, { ...investigation(), budget: { timeMinutes: 1 } });
    expect(openDecision(id)).toMatchObject({ kind: "findings_ready" });
    await ask1(loop, id, "Q?");
    await loop.settled(id);
    expect(item(id).state).toBe("needs_you");
    expect(openDecision(id)).toMatchObject({ kind: "budget" });
    expect(runtime.calls).toHaveLength(2);
    await answer(loop, id, "continue");
    await loop.settled(id);
    expect(runtime.calls).toHaveLength(3);
    expect(runtime.calls[2]?.request.prompt).toContain("Q?");
    expect(openDecision(id)).toMatchObject({ kind: "findings_ready" });
  });

  it("makes the branch of the item again inside the ref ledger: another item that is running in the repo is not stopped", SLOW, async () => {
    let following: ItemId | undefined;
    const meanwhile: Behavior = async function* (call) {
      expect((await loop.askFollowUp(finished!, "Q?")).ok).toBe(true);
      following = finished;
      yield* edits(FIXED)(call);
    };
    // The follow-up keeps running (and its branch exists) while the Build item's agent call ends and its refs are checked.
    const runtime = fakeRuntime([says(FOUND), meanwhile, hangs(() => undefined)]);
    const loop: RunLoop = engine(runtime);
    const finished = await start(loop, ask());
    const id = await start(loop, workflow([BUILD_CHECKED]));
    expect(following).toBe(finished);
    expect(item(id).state).toBe("done");
    expect(item(finished).state).toBe("running");
    expect(await plain(repo.path, "branch", "--list", item(finished).worktrees[0]!.branch)).not.toBe("");
    await loop.stopItem(finished);
    await loop.settled(finished);
    expect(item(finished)).toMatchObject({ state: "done", outcome: { kind: "done" } });
  });

  it("removes the worktree and branch it made again when the write of the question is refused", SLOW, async () => {
    const runtime = fakeRuntime([says(FOUND)]);
    const loop = engine(runtime);
    const id = await start(loop, ask());
    const before = item(id);
    vi.spyOn(store, "append").mockReturnValueOnce(err({ code: "other_host", message: "refused" }) as never);
    expect(await loop.askFollowUp(id, "Q?")).toMatchObject({ ok: false, error: { code: "invalid_state" } });
    expect(existsSync(worktreeDir(id))).toBe(false);
    expect(await plain(repo.path, "branch", "--list", item(id).worktrees[0]!.branch)).toBe("");
    expect(item(id)).toEqual(before);
    expect(runtime.calls).toHaveLength(1);
  });

  it("refuses to make the worktree again when its folder is not inside the repo's current worktree folder", SLOW, async () => {
    const runtime = fakeRuntime([says(FOUND)]);
    const loop = engine(runtime);
    const id = await start(loop, ask());
    setRepo({ ...repo, worktreeFolder: ".tokama/elsewhere" });
    expect(await loop.askFollowUp(id, "Q?")).toMatchObject({ ok: false, error: { code: "invalid_state" } });
    expect(existsSync(worktreeDir(id))).toBe(false);
    expect(await plain(repo.path, "branch", "--list", item(id).worktrees[0]!.branch)).toBe("");
    expect(runtime.calls).toHaveLength(1);
  });
});

describe("run loop: git does not know who commits", () => {
  // The fixture's own git ignores the developer's config; the engine's git reads the empty HOME of the test.
  const NO_GLOBAL = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  const config = (...args: string[]) => plainWith(NO_GLOBAL, repo.path, "config", ...args);
  /** A fresh machine: no name, no email, and no guessing one from the host name (as Linux has no domain to guess from). */
  async function forgetWho(): Promise<void> {
    await config("--unset", "user.name");
    await config("--unset", "user.email");
    await config("user.useConfigOnly", "true");
  }
  const knowWho = async () => {
    await config("user.name", "Test");
    await config("user.email", "test@example.com");
  };
  const APPROVED = workflow([{ id: "build", doneWhen: "you approve" }]);

  it("git var names the problem in git's own words", SLOW, async () => {
    expect((await git.identity(repo.path)).ok).toBe(true);
    await forgetWho();
    const who = await git.identity(repo.path);
    expect(who.ok).toBe(false);
    expect(!who.ok && who.error.message).toMatch(/identity unknown/i);
  });

  it("does not start a workflow that commits, and says how to fix it; a workflow that reads starts", SLOW, async () => {
    await forgetWho();
    const loop = engine(fakeRuntime([says("It rounds down.\nHEADLINE: It rounds down.")]));
    const refused = await loop.startItem({ workflow: APPROVED, repoId: repo.id, text: "Fix the app" });
    expect(refused).toEqual({
      ok: false,
      error: {
        code: "invalid_request",
        message: `git doesn't know who you are, so Quick fix could not commit. Run git config --global user.name "Your Name" and git config --global user.email "you@example.com", then start it again.`,
      },
    });
    expect(store.list()).toEqual([]);
    const reads = await loop.startItem({ workflow: workflow([{ id: "answer" }], { uses: { repos: { picked: "read", named: [] }, connections: [] }, finish: ["findings"] }), repoId: repo.id, text: "Why?" });
    expect(reads.ok).toBe(true);
    if (reads.ok) await loop.settled(reads.value);
    await knowWho();
    expect((await loop.startItem({ workflow: APPROVED, repoId: repo.id, text: "Fix the app" })).ok).toBe(true);
    await loop.close();
  });

  it("also refuses an editing workflow whose finish words do not say commit, as finish() commits for it too", SLOW, async () => {
    await forgetWho();
    const loop = engine(fakeRuntime([edits(FIXED)]));
    const refused = await loop.startItem({ workflow: workflow([{ id: "build", doneWhen: "you approve" }], { finish: ["pull-request"] }), repoId: repo.id, text: "Fix the app" });
    expect(refused).toMatchObject({ ok: false, error: { code: "invalid_request", message: expect.stringContaining("git doesn't know who you are") } });
    expect(store.list()).toEqual([]);
    await loop.close();
  });

  it("a commit that fails after the approval asks in plain words, keeps the diff, and Commit again commits with no agent run", SLOW, async () => {
    const runtime = fakeRuntime([edits(FIXED)]);
    const loop = engine(runtime);
    const id = await start(loop, APPROVED);
    expect(openDecision(id)).toMatchObject({ kind: "plan_approval" });
    // The machine loses its identity between Start and the approval.
    await forgetWho();
    await answer(loop, id, "approve");

    expect(item(id).state).toBe("needs_you");
    const asked = openDecision(id)!;
    expect(asked).toMatchObject({ kind: "commit_failure", choices: [{ id: "commit_again", label: "Commit again" }, { id: "stop" }] });
    expect(asked.stepId).toBeUndefined();
    expect(asked.detail).toBe(`Couldn't commit: git doesn't know who you are.\nRun git config --global user.name "Your Name" and git config --global user.email "you@example.com", then choose Commit again.`);
    expect(asked.detail).not.toMatch(/Please tell me|fatal|\*\*\*/);
    expect(story(id).slice(-2)).toEqual(["step_ended build passed", "decision commit_failure"]);
    expect(story(id)).not.toContain("decision run_failure");
    expect(story(id)).not.toContain("item_ended failed");
    // The Diff tab keeps the change that was approved.
    const diff = await loop.decisionDiff(id, asked.id);
    expect(diff.ok && diff.value.files.map((file) => file.path)).toEqual(["app.txt", "check-output.txt"]);
    expect(await plain(repo.path, "rev-list", "--count", "main")).toBe("1");

    // The engineer sets who they are; Commit again commits the same tree.
    await knowWho();
    await answer(loop, id, "commit_again");
    const done = item(id);
    expect(done.state).toBe("done");
    expect(done.outcome?.commits).toHaveLength(1);
    expect(runtime.calls).toHaveLength(1);
    expect(await plain(repo.path, "show", `${done.outcome!.commits![0]!.commit}:app.txt`)).toBe("fixed");
  });

  it("Commit again with the identity still missing asks again, and Stop ends the item as stopped", SLOW, async () => {
    const loop = engine(fakeRuntime([edits(FIXED)]));
    const id = await start(loop, APPROVED);
    await forgetWho();
    await answer(loop, id, "approve");
    await answer(loop, id, "commit_again");
    expect(item(id).decisions.filter((d) => d.kind === "commit_failure")).toHaveLength(2);
    expect(openDecision(id)).toMatchObject({ kind: "commit_failure" });
    await answer(loop, id, "stop");
    expect(item(id).state).toBe("stopped");
  });

  it("another git failure is told in one plain line, not as git's raw text", SLOW, async () => {
    const failing: Git = { ...git, commitTree: async () => err({ reason: "failed", args: ["commit-tree"], exitCode: 128, message: "fatal: unable to write the object\nsecond line of git's text" }) };
    const loop = engine(fakeRuntime([edits(FIXED)]), { git: failing });
    const id = await start(loop, APPROVED);
    await answer(loop, id, "approve");
    const asked = openDecision(id)!;
    expect(asked.kind).toBe("commit_failure");
    const [first, rest] = asked.detail!.split("\n");
    expect(first).toBe("Couldn't commit: unable to write the object");
    expect(rest).toBe("Fix that, then choose Commit again, or stop.");
  });
});
